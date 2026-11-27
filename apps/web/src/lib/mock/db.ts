/**
 * In-memory mock "backend". It simulates the pipeline described in
 * docs/06 and docs/07: projects progress through stages over wall-clock time,
 * jobs are derived from stage state, and the daily quota is enforced.
 *
 * State lives in module memory and resets on a full page reload.
 */
import type {
  AppSettings,
  ApiErrorInfo,
  Clip,
  ClipSettings,
  HealthCheck,
  Job,
  LiveInfo,
  Project,
  ProjectEvent,
  QuotaLedgerEntry,
  QuotaMetricKey,
  ResourceClass,
  SourceType,
  Stage,
  StageKey,
  StorageSummary,
  TranscriptSegment,
  UsageDay,
  Word,
  WorkerSlot,
} from "@/lib/types"
import { CLIP_TITLES, LIVE_LINES, REASONS, SENTENCES } from "./content"
import { between, hashString, pick, rngFor } from "./random"

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const GB = 1024 ** 3
const MB = 1024 ** 2

export const STAGE_DEFS: { key: StageKey; label: string; resource: ResourceClass; deps: StageKey[] }[] = [
  { key: "ingest", label: "Ingest", resource: "io", deps: [] },
  { key: "probe", label: "Probe", resource: "ffmpeg", deps: ["ingest"] },
  { key: "prepare_media", label: "Prepare media", resource: "ffmpeg", deps: ["probe"] },
  { key: "transcribe", label: "Transcribe", resource: "ml", deps: ["prepare_media"] },
  { key: "analyze", label: "Analyze", resource: "cv", deps: ["prepare_media"] },
  { key: "score", label: "Score clips", resource: "ml", deps: ["transcribe", "analyze"] },
  { key: "reframe", label: "Reframe", resource: "cv", deps: ["score"] },
  { key: "render", label: "Render", resource: "ffmpeg", deps: ["reframe"] },
]

const BASE_DURATIONS: Record<StageKey, number> = {
  ingest: 8 * SEC,
  probe: 2 * SEC,
  prepare_media: 7 * SEC,
  transcribe: 26 * SEC,
  analyze: 12 * SEC,
  score: 16 * SEC,
  reframe: 6 * SEC,
  render: 10 * SEC,
  thumbnails: 4 * SEC,
  download: 8 * SEC,
}

export const DEFAULT_CLIP_SETTINGS: ClipSettings = {
  targetDurationS: 30,
  maxClips: 10,
  aspect: "9:16",
  captionStyle: "bold-pop",
  language: "auto",
  quality: "fast",
  autoRenderTop: 3,
}

/* ------------------------------------------------------------------ */
/* Internal records                                                    */
/* ------------------------------------------------------------------ */

interface Simulation {
  startAt: number
  durations: Record<StageKey, number>
  /** Stages before this index are already complete. */
  fromIndex: number
}

interface ProjectRecord extends Omit<Project, "stages" | "status" | "updatedAt" | "live"> {
  staticStatus?: Project["status"]
  staticStages?: Stage[]
  sim?: Simulation
  cancelledAt?: number
  live?: { startedAt: number; endedAt?: number } & Omit<LiveInfo, "capturedMs" | "lagMs" | "status">
  deletedAt?: number
}

interface ClipRecord extends Omit<Clip, "renderProgress"> {
  renderStartedAt?: number
}

const loadTime = Date.now()

const state = {
  projects: [] as ProjectRecord[],
  clips: [] as ClipRecord[],
  ledger: [] as QuotaLedgerEntry[],
  suggestionStatus: new Map<string, "accepted" | "dismissed">(),
  ledgerSeq: 100,
  settings: null as unknown as AppSettings,
}

/* ------------------------------------------------------------------ */
/* Stage simulation                                                    */
/* ------------------------------------------------------------------ */

function schedule(sim: Simulation) {
  const windows = {} as Record<StageKey, { start: number; end: number }>
  STAGE_DEFS.forEach((def, i) => {
    if (i < sim.fromIndex) {
      windows[def.key] = { start: sim.startAt, end: sim.startAt }
      return
    }
    const start = def.deps.reduce((acc, d) => Math.max(acc, windows[d]?.end ?? sim.startAt), sim.startAt)
    windows[def.key] = { start, end: start + sim.durations[def.key] }
  })
  return windows
}

function stageMessage(key: StageKey, p: number, rec: ProjectRecord): string {
  const dur = rec.durationMs
  switch (key) {
    case "ingest":
      return rec.sourceType === "youtube"
        ? `Downloading 1080p · ${Math.round(p * 1240)} MB of 1.2 GB`
        : `Finalizing upload · ${Math.round(p * 100)}%`
    case "probe":
      return "Reading streams and metadata"
    case "prepare_media":
      return p < 0.5 ? "Extracting 16 kHz audio" : "Building 480p proxy"
    case "transcribe": {
      const done = Math.round(p * dur)
      return `Transcribed ${fmt(done)} of ${fmt(dur)}`
    }
    case "analyze":
      return p < 0.6 ? "Detecting scenes" : "Measuring audio energy"
    case "score": {
      const total = 40
      return p < 0.15 ? "Writing video brief" : `Rating candidate ${Math.max(1, Math.round(p * total))} of ${total}`
    }
    case "reframe":
      return "Tracking faces for 9:16 crop"
    case "render":
      return `Rendering clip ${Math.min(3, 1 + Math.floor(p * 3))} of 3`
    case "thumbnails":
      return "Generating thumbnails"
    case "download":
      return `Downloading · ${Math.round(p * 100)}%`
  }
}

function fmt(ms: number) {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, "0")
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`
}

function computeStages(rec: ProjectRecord, now: number): { stages: Stage[]; status: Project["status"]; updatedAt: number } {
  if (rec.staticStages) {
    return { stages: rec.staticStages, status: rec.staticStatus ?? "ready", updatedAt: rec.createdAt + 10 * MIN }
  }
  const sim = rec.sim
  if (!sim) {
    return {
      stages: STAGE_DEFS.map((d) => ({ key: d.key, label: d.label, state: "done", progress: 1 })),
      status: "ready",
      updatedAt: rec.createdAt,
    }
  }
  const effectiveNow = rec.cancelledAt ?? now
  const win = schedule(sim)
  let anyRunning = false
  let lastChange = sim.startAt
  const stages: Stage[] = STAGE_DEFS.map((def, i) => {
    const w = win[def.key]
    if (i < sim.fromIndex) return { key: def.key, label: def.label, state: "done", progress: 1 }
    if (effectiveNow < w.start) return { key: def.key, label: def.label, state: "pending", progress: 0 }
    if (effectiveNow >= w.end) {
      lastChange = Math.max(lastChange, w.end)
      return { key: def.key, label: def.label, state: "done", progress: 1, startedAt: w.start, finishedAt: w.end }
    }
    anyRunning = true
    const p = (effectiveNow - w.start) / (w.end - w.start)
    lastChange = effectiveNow
    if (rec.cancelledAt) {
      return { key: def.key, label: def.label, state: "failed", progress: p, message: "Cancelled by user", startedAt: w.start }
    }
    return { key: def.key, label: def.label, state: "running", progress: p, message: stageMessage(def.key, p, rec), startedAt: w.start }
  })

  if (rec.cancelledAt) return { stages, status: "cancelled", updatedAt: rec.cancelledAt }
  if (now < sim.startAt) return { stages, status: "queued", updatedAt: rec.createdAt }
  if (anyRunning) return { stages, status: "processing", updatedAt: lastChange }
  return { stages, status: "ready", updatedAt: lastChange }
}

function liveInfo(rec: ProjectRecord, now: number): LiveInfo | undefined {
  if (!rec.live) return undefined
  const end = rec.live.endedAt ?? now
  const capturedMs = end - rec.live.startedAt
  const lag = rec.live.endedAt ? 0 : 28 * SEC + Math.sin(now / 9000) * 14 * SEC + Math.sin(now / 2300) * 5 * SEC
  const reconnecting = !rec.live.endedAt && Math.floor(now / 1000) % 97 < 3
  return {
    status: rec.live.endedAt ? "ended" : reconnecting ? "reconnecting" : "capturing",
    capturedMs,
    lagMs: Math.max(4 * SEC, lag),
    reconnects: rec.live.reconnects,
    segmentSeconds: rec.live.segmentSeconds,
    windowSeconds: rec.live.windowSeconds,
    retainMinutes: rec.live.retainMinutes,
    autoSuggest: rec.live.autoSuggest,
  }
}

export function materializeProject(rec: ProjectRecord, now = Date.now()): Project {
  const { stages, status, updatedAt } = computeStages(rec, now)
  const live = liveInfo(rec, now)
  const projectStatus: Project["status"] = live ? (live.status === "ended" ? "ready" : "live") : status
  const clipCount = state.clips.filter((c) => c.projectId === rec.id && c.status !== "discarded").length
  return {
    id: rec.id,
    name: rec.name,
    sourceType: rec.sourceType,
    sourceUrl: rec.sourceUrl,
    fileName: rec.fileName,
    channel: rec.channel,
    durationMs: live ? live.capturedMs : rec.durationMs,
    resolution: rec.resolution,
    fps: rec.fps,
    language: rec.language,
    status: projectStatus,
    stages,
    clipCount: projectStatus === "ready" || projectStatus === "live" ? clipCount : 0,
    createdAt: rec.createdAt,
    updatedAt: live ? now : updatedAt,
    settings: rec.settings,
    storageBytes: rec.storageBytes,
    hue: rec.hue,
    error: projectStatus === "failed" ? rec.error : undefined,
    degraded: rec.degraded,
    live,
  }
}

/* ------------------------------------------------------------------ */
/* Generators                                                          */
/* ------------------------------------------------------------------ */

function makeWords(key: string, durationMs: number): Word[] {
  const rng = rngFor(`${key}:words`)
  const words: Word[] = []
  let t = 200
  let sentenceIdx = Math.floor(rng() * SENTENCES.length)
  while (t < durationMs - 600) {
    const sentence = SENTENCES[sentenceIdx % SENTENCES.length]
    sentenceIdx += 1 + Math.floor(rng() * 3)
    for (const w of sentence.split(" ")) {
      const len = 180 + w.length * 38 + rng() * 120
      if (t + len > durationMs - 300) break
      words.push({ w, s: Math.round(t), e: Math.round(t + len) })
      t += len + 40 + rng() * 60
    }
    t += 250 + rng() * 450 // pause between sentences
  }
  return words
}

function makeBreakdown(rng: () => number, score: number, withLlm: boolean): Clip["breakdown"] {
  const f = () => Math.min(1, Math.max(0.05, score / 100 + between(rng, -0.25, 0.2)))
  const heuristic = {
    hook: f(),
    energy: f(),
    pace: f(),
    completeness: f(),
    density: f(),
    durationFit: f(),
    deadAir: f(),
    visualChange: f(),
  }
  const r = () => Math.round(Math.min(10, Math.max(1, score / 10 + between(rng, -2, 1.5))))
  const llm = withLlm ? { hook: r(), standalone: r(), payoff: r(), emotion: r(), shareability: r() } : null
  const h = Object.values(heuristic).reduce((a, b) => a + b, 0) / 8
  const l = llm ? (llm.hook * 0.25 + llm.standalone * 0.25 + llm.payoff * 0.2 + llm.emotion * 0.15 + llm.shareability * 0.15) / 10 : null
  return { heuristic, llm, h, l, alpha: withLlm ? 0.6 : 0, version: withLlm ? "hybrid-v1+3fa9c2e1" : "hybrid-v1+heuristic" }
}

function makeClips(rec: ProjectRecord, count: number, opts: { renderedTop?: number; withLlm?: boolean; origin?: Clip["origin"] } = {}): ClipRecord[] {
  const rng = rngFor(`${rec.id}:clips`)
  const withLlm = opts.withLlm ?? true
  const target = rec.settings.targetDurationS * SEC
  const clips: ClipRecord[] = []
  const usableSpan = Math.max(rec.durationMs - target * 2, target)
  for (let i = 0; i < count; i++) {
    const dur = Math.round(Math.min(75 * SEC, Math.max(12 * SEC, target * between(rng, 0.7, 1.35))))
    const start = Math.round(((i + rng() * 0.8) / count) * usableSpan)
    const score = Math.round((96 - i * between(rng, 3, 6.5)) * 10) / 10
    const id = `${rec.id}_c${i + 1}`
    const status: Clip["status"] =
      i < (opts.renderedTop ?? 3) ? (i === 0 ? "exported" : "rendered") : i === count - 1 && count > 5 ? "discarded" : "selected"
    clips.push({
      id,
      projectId: rec.id,
      projectName: rec.name,
      origin: opts.origin ?? "ai",
      status,
      rank: i + 1,
      title: pick(rng, CLIP_TITLES),
      hook: pick(rng, SENTENCES),
      reason: withLlm ? pick(rng, REASONS) : "Heuristic-only ranking (local LLM was unavailable).",
      startMs: start,
      endMs: start + dur,
      score: Math.max(28, score),
      breakdown: makeBreakdown(rng, score, withLlm),
      aspect: rec.settings.aspect,
      captionStyle: rec.settings.captionStyle,
      hue: (rec.hue + i * 37) % 360,
      words: makeWords(id, dur),
      createdAt: rec.createdAt + 20 * MIN,
    })
  }
  return clips
}

function simFor(startAt: number, scale: number, fromIndex = 0): Simulation {
  const durations = {} as Record<StageKey, number>
  for (const def of STAGE_DEFS) durations[def.key] = Math.round(BASE_DURATIONS[def.key] * scale)
  return { startAt, durations, fromIndex }
}

function totalSimTime(sim: Simulation) {
  const win = schedule(sim)
  return Math.max(...Object.values(win).map((w) => w.end)) - sim.startAt
}

/* ------------------------------------------------------------------ */
/* Seed                                                                */
/* ------------------------------------------------------------------ */

function doneStages(): Stage[] {
  return STAGE_DEFS.map((d) => ({ key: d.key, label: d.label, state: "done", progress: 1 }))
}

function seed() {
  const now = loadTime
  const base = (over: Partial<ProjectRecord> & Pick<ProjectRecord, "id" | "name" | "sourceType" | "durationMs" | "hue">): ProjectRecord => ({
    resolution: "1920×1080",
    fps: 30,
    language: "en",
    createdAt: now - 2 * DAY,
    clipCount: 0,
    settings: { ...DEFAULT_CLIP_SETTINGS },
    storageBytes: Math.round((over.durationMs / HOUR) * 2.1 * GB),
    ...over,
  })

  const founder = base({
    id: "prj_founder142",
    name: "The Founder's Mindset — Ep. 142",
    sourceType: "youtube",
    sourceUrl: "https://www.youtube.com/watch?v=Fm142xQk9aA",
    channel: "Founder Stories",
    durationMs: 72 * MIN + 5 * SEC,
    hue: 268,
    createdAt: now - 3 * HOUR,
    staticStages: doneStages(),
    staticStatus: "ready",
  })

  const saas = base({
    id: "prj_saas30",
    name: "Building a SaaS in 30 Days — Day 12 Stream",
    sourceType: "youtube",
    sourceUrl: "https://www.youtube.com/watch?v=SaaS30d12Zt",
    channel: "Build in Public",
    durationMs: 2 * HOUR + 45 * MIN,
    hue: 200,
    createdAt: now - 6 * MIN,
  })
  // Long video: currently mid-transcription, will finish in ~6 minutes.
  saas.sim = simFor(now - 200 * SEC, 9)

  const interview = base({
    id: "prj_aihealth",
    name: "Interview: AI in Healthcare with Dr. Mehta",
    sourceType: "youtube",
    sourceUrl: "https://www.youtube.com/watch?v=AiHealth77q",
    channel: "Tech Talks Daily",
    durationMs: 48 * MIN,
    hue: 160,
    createdAt: now - 4 * MIN,
  })
  // Currently scoring, completes in about a minute.
  interview.sim = simFor(now - 82 * SEC, 1.8)

  const react = base({
    id: "prj_reactconf",
    name: "React Conf — Server Components Deep Dive",
    sourceType: "youtube",
    sourceUrl: "https://www.youtube.com/watch?v=RscDeep2026",
    channel: "Tech Talks Daily",
    durationMs: 38 * MIN,
    hue: 210,
    createdAt: now - 2 * MIN,
  })
  react.sim = simFor(now + 75 * SEC, 1.2)

  const launch = base({
    id: "prj_launchlive",
    name: "ClipForge Launch Livestream",
    sourceType: "live",
    sourceUrl: "https://www.youtube.com/watch?v=LaunchLiveNow",
    channel: "Creator Lab",
    durationMs: 0,
    hue: 330,
    createdAt: now - 47 * MIN,
    staticStages: [],
    staticStatus: "live",
    live: {
      startedAt: now - 47 * MIN,
      reconnects: 1,
      segmentSeconds: 10,
      windowSeconds: 180,
      retainMinutes: 120,
      autoSuggest: true,
    },
  })

  const offsite = base({
    id: "prj_offsite",
    name: "Team Offsite Keynote",
    sourceType: "upload",
    fileName: "offsite-keynote-final.mov",
    durationMs: 41 * MIN + 12 * SEC,
    resolution: "3840×2160",
    hue: 40,
    createdAt: now - 1 * DAY - 3 * HOUR,
    staticStages: doneStages(),
    staticStatus: "ready",
    degraded: ["heuristic_only"],
  })

  const cooking = base({
    id: "prj_cooking8",
    name: "Cooking with Priya — Ep. 8",
    sourceType: "upload",
    fileName: "cooking-ep8.mp4",
    durationMs: 26 * MIN + 40 * SEC,
    language: "hi",
    hue: 20,
    createdAt: now - 2 * DAY - 5 * HOUR,
    staticStages: doneStages(),
    staticStatus: "ready",
    settings: { ...DEFAULT_CLIP_SETTINGS, targetDurationS: 60 },
  })

  const gaming = base({
    id: "prj_gaming",
    name: "Ranked Grind — 6 Hour Marathon",
    sourceType: "youtube",
    sourceUrl: "https://www.youtube.com/watch?v=RankedGrind6",
    channel: "The Long Game",
    durationMs: 6 * HOUR + 12 * MIN,
    hue: 120,
    createdAt: now - 5 * HOUR,
    staticStatus: "failed",
    staticStages: STAGE_DEFS.map((d, i) =>
      i === 0
        ? { key: d.key, label: d.label, state: "failed", progress: 0.37, message: "Network connection reset after 3 retries" }
        : { key: d.key, label: d.label, state: "pending", progress: 0 },
    ),
    error: { code: "DOWNLOAD_FAILED", message: "The download was interrupted: connection reset by peer (attempt 3 of 4).", retryable: true },
  })

  const cancelled = base({
    id: "prj_weekly48",
    name: "Weekly Product Review #48",
    sourceType: "upload",
    fileName: "product-review-48.mp4",
    durationMs: 55 * MIN,
    hue: 290,
    createdAt: now - 1 * DAY - 7 * HOUR,
    staticStatus: "cancelled",
    staticStages: STAGE_DEFS.map((d, i) =>
      i < 3
        ? { key: d.key, label: d.label, state: "done", progress: 1 }
        : i === 3
          ? { key: d.key, label: d.label, state: "failed", progress: 0.52, message: "Cancelled by user" }
          : { key: d.key, label: d.label, state: "pending", progress: 0 },
    ),
  })

  state.projects = [launch, interview, saas, react, founder, gaming, offsite, cancelled, cooking]

  state.clips = [
    ...makeClips(founder, 10),
    ...makeClips(saas, 12),
    ...makeClips(interview, 8),
    ...makeClips(react, 7),
    ...makeClips(offsite, 6, { withLlm: false, renderedTop: 2 }),
    ...makeClips(cooking, 8, { renderedTop: 4 }),
    ...makeClips(launch, 3, { renderedTop: 1, origin: "live_mark" }),
  ]

  const ledger: Omit<QuotaLedgerEntry, "id">[] = [
    { metric: "jobs_started", amount: 1, state: "committed", projectName: founder.name, createdAt: founder.createdAt },
    { metric: "source_minutes", amount: 73, state: "committed", projectName: founder.name, createdAt: founder.createdAt },
    { metric: "clips_rendered", amount: 3, state: "committed", projectName: founder.name, createdAt: founder.createdAt + 18 * MIN },
    { metric: "jobs_started", amount: 1, state: "committed", projectName: gaming.name, createdAt: gaming.createdAt },
    { metric: "source_minutes", amount: 372, state: "released", projectName: gaming.name, createdAt: gaming.createdAt },
    { metric: "jobs_started", amount: 1, state: "committed", projectName: launch.name, createdAt: launch.createdAt },
    { metric: "live_minutes", amount: 50, state: "reserved", projectName: launch.name, createdAt: launch.createdAt },
    { metric: "clips_rendered", amount: 1, state: "committed", projectName: launch.name, createdAt: launch.createdAt + 20 * MIN },
    { metric: "jobs_started", amount: 1, state: "committed", projectName: saas.name, createdAt: saas.createdAt },
    { metric: "source_minutes", amount: 165, state: "reserved", projectName: saas.name, createdAt: saas.createdAt },
    { metric: "jobs_started", amount: 1, state: "committed", projectName: interview.name, createdAt: interview.createdAt },
    { metric: "source_minutes", amount: 48, state: "reserved", projectName: interview.name, createdAt: interview.createdAt },
    { metric: "jobs_started", amount: 1, state: "committed", projectName: react.name, createdAt: react.createdAt },
    { metric: "source_minutes", amount: 38, state: "reserved", projectName: react.name, createdAt: react.createdAt },
  ]
  state.ledger = ledger.map((e, i) => ({ ...e, id: i + 1 }))

  state.settings = {
    theme: "dark",
    libraryPath: "~/Library/Application Support/ClipForge",
    exportPath: "~/Movies/ClipForge",
    whisperModel: "small",
    ollamaModel: "qwen2.5:7b-instruct",
    ollamaUrl: "http://127.0.0.1:11434",
    defaults: { ...DEFAULT_CLIP_SETTINGS },
    quotas: { source_minutes: 400, jobs_started: 25, clips_rendered: 60, live_minutes: 180 },
    retention: { proxyDays: 14, liveRetainMinutes: 120, autoPurgeSources: false, softDiskGb: 20, hardDiskGb: 8 },
  }
}

seed()

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export class MockApiError extends Error implements ApiErrorInfo {
  code: string
  retryable: boolean
  constructor(code: string, message: string, retryable = false) {
    super(message)
    this.code = code
    this.retryable = retryable
  }
}

/* ------------------------------------------------------------------ */
/* Queries                                                             */
/* ------------------------------------------------------------------ */

const visible = (p: ProjectRecord) => !p.deletedAt

export function listProjects(): Project[] {
  const now = Date.now()
  return state.projects
    .filter(visible)
    .map((p) => materializeProject(p, now))
    .sort((a, b) => b.createdAt - a.createdAt)
}

export function getProjectRecord(id: string): ProjectRecord | undefined {
  return state.projects.find((p) => p.id === id && visible(p))
}

function clipVisible(c: ClipRecord, now: number) {
  const rec = getProjectRecord(c.projectId)
  if (!rec) return false
  const p = materializeProject(rec, now)
  return p.status === "ready" || p.status === "live"
}

function materializeClip(c: ClipRecord, now: number): Clip {
  if (c.status === "rendering" && c.renderStartedAt) {
    const p = (now - c.renderStartedAt) / (9 * SEC)
    if (p >= 1) {
      c.status = "rendered"
      c.renderStartedAt = undefined
    } else {
      return { ...c, renderProgress: p }
    }
  }
  return { ...c }
}

export function listClips(projectId?: string): Clip[] {
  const now = Date.now()
  return state.clips
    .filter((c) => (!projectId || c.projectId === projectId) && clipVisible(c, now))
    .map((c) => materializeClip(c, now))
    .sort((a, b) => (a.projectId === b.projectId ? a.rank - b.rank : b.score - a.score))
}

export function getClip(id: string): Clip | undefined {
  const c = state.clips.find((x) => x.id === id)
  if (!c || !getProjectRecord(c.projectId)) return undefined
  return materializeClip(c, Date.now())
}

export function getClipRecord(id: string) {
  return state.clips.find((x) => x.id === id)
}

export function listJobs(): Job[] {
  const now = Date.now()
  const jobs: Job[] = []
  for (const rec of state.projects.filter(visible)) {
    const p = materializeProject(rec, now)
    if (p.live && rec.live) {
      jobs.push({
        id: `${p.id}_live_capture`,
        projectId: p.id,
        projectName: p.name,
        type: "live_capture",
        status: p.live.status === "ended" ? "completed" : "processing",
        resourceClass: "live",
        priority: 100,
        progress: 0,
        message: p.live.status === "ended" ? "Capture ended" : `Capturing · ${fmt(p.live.capturedMs)} · ${Math.round(p.live.lagMs / 1000)}s behind live`,
        attempts: 1,
        maxAttempts: 1,
        createdAt: rec.live.startedAt,
        startedAt: rec.live.startedAt,
        finishedAt: rec.live.endedAt,
      })
      continue
    }
    let queuedEmitted = false
    for (const s of p.stages) {
      const def = STAGE_DEFS.find((d) => d.key === s.key)!
      const common = {
        id: `${p.id}_${s.key}`,
        projectId: p.id,
        projectName: p.name,
        type: s.key,
        resourceClass: def.resource,
        priority: 10,
        attempts: 1,
        maxAttempts: s.key === "ingest" ? 4 : 3,
        createdAt: s.startedAt ?? p.createdAt,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
      } as const
      if (s.state === "done") jobs.push({ ...common, status: "completed", progress: 1 })
      else if (s.state === "running") jobs.push({ ...common, status: s.key === "ingest" || s.key === "probe" ? "preparing" : "processing", progress: s.progress, message: s.message })
      else if (s.state === "failed")
        jobs.push({
          ...common,
          status: p.status === "cancelled" ? "cancelled" : "failed",
          progress: s.progress,
          message: s.message,
          attempts: p.status === "cancelled" ? 1 : 3,
          error: p.error,
        })
      else if (!queuedEmitted && (p.status === "queued" || p.status === "processing")) {
        const depsDone = def.deps.every((d) => p.stages.find((x) => x.key === d)?.state === "done")
        if (depsDone || p.status === "queued") {
          jobs.push({ ...common, status: "queued", progress: 0, message: p.status === "queued" ? "Waiting for a free worker slot" : "Waiting for dependencies" })
          queuedEmitted = p.status === "queued"
        }
      }
    }
  }
  for (const c of state.clips) {
    if (c.status === "rendering" && c.renderStartedAt) {
      const clip = materializeClip(c, now)
      if (clip.status === "rendering") {
        jobs.push({
          id: `${c.id}_render`,
          projectId: c.projectId,
          projectName: c.projectName,
          type: "render",
          status: "processing",
          resourceClass: "ffmpeg",
          priority: 50,
          progress: clip.renderProgress ?? 0,
          message: `Rendering “${c.title}”`,
          attempts: 1,
          maxAttempts: 3,
          createdAt: c.renderStartedAt,
          startedAt: c.renderStartedAt,
        })
      }
    }
  }
  jobs.push({
    id: "sys_gc",
    type: "gc",
    status: "completed",
    resourceClass: "system",
    priority: 0,
    progress: 1,
    message: "Reclaimed 2.4 GB (expired proxies, tmp files)",
    attempts: 1,
    maxAttempts: 1,
    createdAt: loadTime - 2 * HOUR,
    startedAt: loadTime - 2 * HOUR,
    finishedAt: loadTime - 2 * HOUR + 14 * SEC,
  })
  return jobs.sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt))
}

export function workerSlots(jobs: Job[]): WorkerSlot[] {
  const totals: Record<ResourceClass, number> = { io: 2, ffmpeg: 2, ml: 1, cv: 1, live: 1, system: 1 }
  return (Object.keys(totals) as ResourceClass[]).map((rc) => ({
    resourceClass: rc,
    total: totals[rc],
    busy: Math.min(totals[rc], jobs.filter((j) => (j.status === "preparing" || j.status === "processing") && j.resourceClass === rc).length),
  }))
}

export function transcriptFor(rec: ProjectRecord): TranscriptSegment[] {
  const rng = rngFor(`${rec.id}:transcript`)
  const segments: TranscriptSegment[] = []
  let t = 0
  const speakers = ["Host", "Guest"]
  const limit = Math.min(rec.durationMs || 10 * MIN, 30 * MIN)
  let i = 0
  while (t < limit && segments.length < 80) {
    const len = Math.round(between(rng, 4, 11) * SEC)
    const text = [pick(rng, SENTENCES), rng() > 0.5 ? pick(rng, SENTENCES) : ""].filter(Boolean).join(" ")
    segments.push({ startMs: t, endMs: t + len, speaker: speakers[i % 2], text })
    t += len + Math.round(between(rng, 0.2, 1.4) * SEC)
    if (rng() > 0.6) i++
  }
  return segments
}

export function eventsFor(p: Project): ProjectEvent[] {
  const events: ProjectEvent[] = []
  let id = 1
  events.push({ id: id++, ts: p.createdAt, level: "info", message: `Project created from ${sourceLabel(p.sourceType)}` })
  events.push({ id: id++, ts: p.createdAt + 50, level: "info", message: "Quota reserved and pipeline queued" })
  for (const s of p.stages) {
    if (s.startedAt) events.push({ id: id++, ts: s.startedAt, level: "info", stage: s.key, message: `${s.label} started` })
    if (s.state === "done" && s.finishedAt) events.push({ id: id++, ts: s.finishedAt, level: "info", stage: s.key, message: `${s.label} finished` })
    if (s.state === "running" && s.message) events.push({ id: id++, ts: Date.now(), level: "info", stage: s.key, message: s.message })
    if (s.state === "failed") events.push({ id: id++, ts: p.updatedAt, level: "error", stage: s.key, message: s.message ?? `${s.label} failed` })
  }
  if (p.degraded?.includes("heuristic_only"))
    events.push({ id: id++, ts: p.updatedAt, level: "warn", stage: "score", message: "Ollama unreachable — scored with heuristics only" })
  if (p.error) events.push({ id: id++, ts: p.updatedAt, level: "error", message: `${p.error.code}: ${p.error.message}` })
  return events.sort((a, b) => b.ts - a.ts)
}

function sourceLabel(s: SourceType) {
  return s === "youtube" ? "YouTube URL" : s === "live" ? "live stream" : "local upload"
}

/* ------------------------------------------------------------------ */
/* Live                                                                */
/* ------------------------------------------------------------------ */

export interface LiveTranscriptLine {
  id: number
  atMs: number
  text: string
}

export interface LiveSuggestion {
  id: string
  startMs: number
  endMs: number
  score: number
  title: string
  reason: string
  status: "new" | "accepted" | "dismissed"
  createdAt: number
}

export function liveTranscript(rec: ProjectRecord, now = Date.now()): LiveTranscriptLine[] {
  const info = liveInfo(rec, now)
  if (!info) return []
  const transcribedMs = info.capturedMs - info.lagMs
  const step = 7 * SEC
  const last = Math.floor(transcribedMs / step)
  const lines: LiveTranscriptLine[] = []
  for (let i = Math.max(0, last - 40); i <= last; i++) {
    lines.push({ id: i, atMs: i * step, text: LIVE_LINES[hashString(`${rec.id}:${i}`) % LIVE_LINES.length] })
  }
  return lines
}

export function liveSuggestions(rec: ProjectRecord, now = Date.now()): LiveSuggestion[] {
  const info = liveInfo(rec, now)
  if (!info) return []
  const every = 4 * MIN
  const count = Math.floor((info.capturedMs - info.lagMs) / every)
  const out: LiveSuggestion[] = []
  for (let i = Math.max(0, count - 8); i < count; i++) {
    const rng = rngFor(`${rec.id}:sugg:${i}`)
    const id = `${rec.id}_s${i}`
    const startMs = i * every + Math.round(between(rng, 0.2, 2.5) * MIN)
    out.push({
      id,
      startMs,
      endMs: startMs + Math.round(between(rng, 20, 45) * SEC),
      score: Math.round(between(rng, 61, 93)),
      title: pick(rng, CLIP_TITLES),
      reason: pick(rng, REASONS),
      status: state.suggestionStatus.get(id) ?? "new",
      createdAt: rec.live!.startedAt + (i + 1) * every,
    })
  }
  return out.reverse()
}

/* ------------------------------------------------------------------ */
/* Mutations                                                           */
/* ------------------------------------------------------------------ */

export interface CreateProjectInput {
  sourceType: SourceType
  /** Set for uploads: the id returned by POST /api/uploads. */
  uploadId?: string
  name: string
  sourceUrl?: string
  fileName?: string
  durationMs: number
  resolution?: string
  channel?: string
  hue?: number
  settings: ClipSettings
  live?: { segmentSeconds: number; windowSeconds: number; retainMinutes: number; autoSuggest: boolean }
}

export function quotaUsed(metric: QuotaMetricKey, now = Date.now()): { committed: number; reserved: number } {
  const dayStart = startOfDay(now)
  let committed = 0
  let reserved = 0
  for (const e of state.ledger) {
    if (e.metric !== metric || e.createdAt < dayStart) continue
    if (e.state === "committed") committed += e.amount
    if (e.state === "reserved") reserved += e.amount
  }
  return { committed, reserved }
}

function startOfDay(ts: number) {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function addLedger(entry: Omit<QuotaLedgerEntry, "id">) {
  state.ledger.push({ ...entry, id: ++state.ledgerSeq })
}

function assertQuota(metric: QuotaMetricKey, amount: number) {
  const limit = state.settings.quotas[metric]
  if (limit < 0) return
  const { committed, reserved } = quotaUsed(metric)
  if (committed + reserved + amount > limit) {
    const remaining = Math.max(0, limit - committed - reserved)
    throw new MockApiError(
      "QUOTA_EXCEEDED",
      `This needs ${amount} ${metric === "source_minutes" ? "source minutes" : metric.replace("_", " ")}, but only ${remaining} remain today (limit ${limit}). Raise the limit in Settings or try again after midnight.`,
    )
  }
}

export function createProject(input: CreateProjectInput): Project {
  const now = Date.now()
  const minutes = Math.ceil(input.durationMs / MIN)
  assertQuota("jobs_started", 1)
  if (input.sourceType !== "live") assertQuota("source_minutes", minutes)
  const id = `prj_${now.toString(36)}`
  const rec: ProjectRecord = {
    id,
    name: input.name,
    sourceType: input.sourceType,
    sourceUrl: input.sourceUrl,
    fileName: input.fileName,
    channel: input.channel,
    durationMs: input.durationMs,
    resolution: input.resolution ?? "1920×1080",
    fps: 30,
    language: input.settings.language === "auto" ? "en" : input.settings.language,
    clipCount: 0,
    createdAt: now,
    settings: input.settings,
    storageBytes: Math.round((Math.max(input.durationMs, 10 * MIN) / HOUR) * 2.1 * GB),
    hue: input.hue ?? hashString(id) % 360,
  }
  if (input.sourceType === "live") {
    rec.staticStages = []
    rec.staticStatus = "live"
    rec.live = { startedAt: now, reconnects: 0, ...(input.live ?? { segmentSeconds: 10, windowSeconds: 180, retainMinutes: 120, autoSuggest: true }) }
    addLedger({ metric: "live_minutes", amount: 10, state: "reserved", projectName: rec.name, createdAt: now })
  } else {
    rec.sim = simFor(now + 1200, input.settings.quality === "fast" ? 1 : 1.5)
    addLedger({ metric: "source_minutes", amount: minutes, state: "reserved", projectName: rec.name, createdAt: now })
    state.clips.push(...makeClips(rec, Math.min(input.settings.maxClips, 12), { renderedTop: input.settings.autoRenderTop }))
  }
  addLedger({ metric: "jobs_started", amount: 1, state: "committed", projectName: rec.name, createdAt: now })
  state.projects.push(rec)
  return materializeProject(rec, now)
}

export function cancelProject(id: string) {
  const rec = getProjectRecord(id)
  if (!rec) throw new MockApiError("NOT_FOUND", "Project not found")
  const p = materializeProject(rec)
  if (p.status !== "processing" && p.status !== "queued") throw new MockApiError("INVALID_STATE", "Only queued or processing projects can be cancelled")
  rec.cancelledAt = Date.now()
  releaseReservations(rec.name, "source_minutes")
}

function releaseReservations(projectName: string, metric: QuotaMetricKey) {
  for (const e of state.ledger) if (e.projectName === projectName && e.metric === metric && e.state === "reserved") e.state = "released"
}

export function retryProject(id: string) {
  const rec = getProjectRecord(id)
  if (!rec) throw new MockApiError("NOT_FOUND", "Project not found")
  const p = materializeProject(rec)
  if (p.status !== "failed" && p.status !== "cancelled") throw new MockApiError("INVALID_STATE", "Only failed or cancelled projects can be retried")
  const failedIdx = Math.max(0, p.stages.findIndex((s) => s.state === "failed"))
  const minutes = Math.ceil(rec.durationMs / MIN)
  assertQuota("source_minutes", minutes)
  addLedger({ metric: "source_minutes", amount: minutes, state: "reserved", projectName: rec.name, createdAt: Date.now() })
  rec.staticStages = undefined
  rec.staticStatus = undefined
  rec.cancelledAt = undefined
  rec.error = undefined
  rec.sim = simFor(Date.now() + 800, rec.durationMs > 3 * HOUR ? 3 : 1.2, failedIdx)
  if (!state.clips.some((c) => c.projectId === rec.id)) state.clips.push(...makeClips(rec, 10))
}

export function deleteProject(id: string) {
  const rec = getProjectRecord(id)
  if (!rec) throw new MockApiError("NOT_FOUND", "Project not found")
  rec.deletedAt = Date.now()
}

export function stopLive(id: string) {
  const rec = getProjectRecord(id)
  if (!rec?.live) throw new MockApiError("NOT_FOUND", "Live session not found")
  rec.live.endedAt = Date.now()
  for (const e of state.ledger) if (e.projectName === rec.name && e.metric === "live_minutes" && e.state === "reserved") e.state = "committed"
}

export function markMoment(id: string, secondsBack: number): Clip {
  const rec = getProjectRecord(id)
  if (!rec?.live) throw new MockApiError("NOT_FOUND", "Live session not found")
  const info = liveInfo(rec, Date.now())!
  const n = state.clips.filter((c) => c.projectId === id).length
  const clip = makeClips({ ...rec, id: `${rec.id}_m${n}`, durationMs: secondsBack * SEC * 2 }, 1, { renderedTop: 0, origin: "live_mark" })[0]
  const rec2: ClipRecord = {
    ...clip,
    id: `${rec.id}_mark${n + 1}`,
    projectId: rec.id,
    projectName: rec.name,
    title: `Marked moment at ${fmt(info.capturedMs)}`,
    startMs: Math.max(0, info.capturedMs - secondsBack * SEC),
    endMs: info.capturedMs,
    words: makeWords(`${rec.id}_mark${n + 1}`, secondsBack * SEC),
    rank: n + 1,
    status: "selected",
    createdAt: Date.now(),
  }
  state.clips.push(rec2)
  return { ...rec2 }
}

export function setSuggestionStatus(projectId: string, suggestionId: string, status: "accepted" | "dismissed") {
  state.suggestionStatus.set(suggestionId, status)
  if (status === "accepted") {
    const rec = getProjectRecord(projectId)
    const s = rec && liveSuggestions(rec).find((x) => x.id === suggestionId)
    if (rec && s) {
      const n = state.clips.filter((c) => c.projectId === projectId).length
      const base = makeClips({ ...rec, id: suggestionId }, 1, { renderedTop: 0, origin: "live_suggestion" })[0]
      state.clips.push({ ...base, id: `${suggestionId}_clip`, projectId, projectName: rec.name, title: s.title, reason: s.reason, score: s.score, startMs: s.startMs, endMs: s.endMs, words: makeWords(suggestionId, s.endMs - s.startMs), rank: n + 1, status: "rendering", renderStartedAt: Date.now(), createdAt: Date.now() })
    }
  }
}

export function updateClip(id: string, patch: Partial<Pick<Clip, "title" | "startMs" | "endMs" | "captionStyle" | "aspect" | "status" | "words">>): Clip {
  const c = getClipRecord(id)
  if (!c) throw new MockApiError("NOT_FOUND", "Clip not found")
  Object.assign(c, patch)
  return materializeClip(c, Date.now())
}

export function renderClip(id: string): Clip {
  const c = getClipRecord(id)
  if (!c) throw new MockApiError("NOT_FOUND", "Clip not found")
  assertQuota("clips_rendered", 1)
  c.status = "rendering"
  c.renderStartedAt = Date.now()
  addLedger({ metric: "clips_rendered", amount: 1, state: "committed", projectName: c.projectName, createdAt: Date.now() })
  return materializeClip(c, Date.now())
}

export function getSettings(): AppSettings {
  return structuredClone(state.settings)
}

export function saveSettings(next: AppSettings): AppSettings {
  state.settings = structuredClone(next)
  return getSettings()
}

/* ------------------------------------------------------------------ */
/* Usage, storage, health                                              */
/* ------------------------------------------------------------------ */

export function ledgerToday(): QuotaLedgerEntry[] {
  const dayStart = startOfDay(Date.now())
  return state.ledger.filter((e) => e.createdAt >= dayStart).sort((a, b) => b.createdAt - a.createdAt)
}

export function usageHistory(): UsageDay[] {
  const out: UsageDay[] = []
  const today = startOfDay(Date.now())
  for (let i = 13; i >= 0; i--) {
    const ts = today - i * DAY
    const rng = rngFor(`usage:${i}`)
    const weekend = [0, 6].includes(new Date(ts).getDay())
    const scale = weekend ? 0.35 : 1
    const day = new Date(ts).toISOString().slice(0, 10)
    if (i === 0) {
      out.push({
        day,
        source_minutes: quotaUsed("source_minutes").committed + quotaUsed("source_minutes").reserved,
        clips_rendered: quotaUsed("clips_rendered").committed,
        live_minutes: quotaUsed("live_minutes").committed + quotaUsed("live_minutes").reserved,
        jobs_started: quotaUsed("jobs_started").committed,
      })
    } else {
      out.push({
        day,
        source_minutes: Math.round(between(rng, 60, 330) * scale),
        clips_rendered: Math.round(between(rng, 6, 42) * scale),
        live_minutes: rng() > 0.6 ? Math.round(between(rng, 30, 150) * scale) : 0,
        jobs_started: Math.round(between(rng, 3, 14) * scale),
      })
    }
  }
  return out
}

export function storageSummary(): StorageSummary {
  const projects = state.projects.filter(visible)
  const sources = projects.reduce((a, p) => a + p.storageBytes, 0)
  const renders = state.clips.filter((c) => c.status === "rendered" || c.status === "exported").length * 22 * MB
  return {
    totalBytes: 494 * GB,
    freeBytes: 126 * GB,
    libraryPath: state.settings.libraryPath,
    exportPath: state.settings.exportPath,
    categories: [
      { key: "sources", label: "Source videos", bytes: sources },
      { key: "proxies", label: "Proxies & audio", bytes: Math.round(sources * 0.14) },
      { key: "renders", label: "Rendered clips", bytes: renders },
      { key: "live", label: "Live segments", bytes: Math.round(2.3 * GB) },
      { key: "artifacts", label: "Transcripts & analysis", bytes: 186 * MB },
      { key: "models", label: "Whisper & MediaPipe models", bytes: Math.round(1.6 * GB) },
    ],
    lastGcAt: loadTime - 2 * HOUR,
    lastGcReclaimedBytes: Math.round(2.4 * GB),
  }
}

export function healthChecks(): HealthCheck[] {
  return [
    { name: "FFmpeg", status: "ok", detail: "9.0.1 · libass, videotoolbox, sendcmd available" },
    { name: "ffprobe", status: "ok", detail: "9.0.1" },
    { name: "yt-dlp", status: "ok", detail: "2026.11.02 (pinned)" },
    { name: "Ollama", status: "ok", detail: `${state.settings.ollamaModel} loaded at 127.0.0.1:11434` },
    { name: "Whisper model", status: "ok", detail: `faster-whisper "${state.settings.whisperModel}" (int8, CPU) cached` },
    { name: "MediaPipe", status: "ok", detail: "blaze_face_short_range.tflite · checksum verified" },
    { name: "Disk space", status: "ok", detail: "126 GB free on library volume" },
    {
      name: "Time Machine",
      status: "warn",
      detail: "work/ and live/ folders are included in backups",
      hint: "tmutil addexclusion ~/Library/Application\\ Support/ClipForge/live",
    },
  ]
}

export function mockMeta() {
  return { loadTime, totalSimTime }
}
