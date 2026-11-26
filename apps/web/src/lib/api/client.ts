/**
 * The single data-access surface for the UI. Phase 1 resolves every call
 * against the in-memory mock (lib/mock/db). Phase 2 replaces the bodies with
 * fetch calls to FastAPI while keeping these signatures.
 */
import * as db from "@/lib/mock/db"
import { getScenario } from "@/lib/mock/scenario"
import type {
  AppSettings,
  Clip,
  DashboardSummary,
  HealthCheck,
  Job,
  Project,
  ProjectEvent,
  StorageSummary,
  TranscriptSegment,
  UsageSummary,
  WorkerSlot,
  YouTubeInspectResult,
} from "@/lib/types"
import { hashString } from "@/lib/mock/random"
import { CHANNELS, PROJECT_NAMES } from "@/lib/mock/content"

export class ApiError extends Error {
  code: string
  retryable: boolean
  constructor(code: string, message: string, retryable = false) {
    super(message)
    this.name = "ApiError"
    this.code = code
    this.retryable = retryable
  }
}

export type { CreateProjectInput, LiveSuggestion, LiveTranscriptLine } from "@/lib/mock/db"

type Kind = "list" | "detail" | "mutation" | "poll"

async function call<T>(kind: Kind, fn: () => T, empty?: () => T): Promise<T> {
  const scenario = getScenario()
  const latency = scenario === "slow" ? 2200 : kind === "poll" ? 120 : kind === "mutation" ? 500 : 320
  await new Promise((r) => setTimeout(r, latency + Math.random() * 120))
  if (scenario === "error" && kind !== "mutation") {
    throw new ApiError("BACKEND_UNAVAILABLE", "Could not reach the ClipForge backend at 127.0.0.1:8000. Is `make dev` running?", true)
  }
  if (scenario === "empty" && empty) return empty()
  try {
    return fn()
  } catch (e) {
    if (e instanceof db.MockApiError) throw new ApiError(e.code, e.message, e.retryable)
    throw e
  }
}

function notFound(what: string): never {
  throw new ApiError("NOT_FOUND", `${what} was not found. It may have been deleted.`)
}

export const api = {
  dashboard: (): Promise<DashboardSummary> =>
    call(
      "list",
      () => {
        const projects = db.listProjects()
        const used = db.quotaUsed("source_minutes")
        return {
          projectsTotal: projects.length,
          clipsReady: db.listClips().filter((c) => c.status === "rendered" || c.status === "exported").length,
          processingNow: projects.filter((p) => p.status === "processing" || p.status === "live").length,
          minutesToday: used.committed + used.reserved,
          minutesLimit: db.getSettings().quotas.source_minutes,
        }
      },
      () => ({ projectsTotal: 0, clipsReady: 0, processingNow: 0, minutesToday: 0, minutesLimit: 400 }),
    ),

  listProjects: (): Promise<Project[]> => call("list", db.listProjects, () => []),

  getProject: (id: string): Promise<Project> =>
    call("poll", () => {
      const rec = db.getProjectRecord(id)
      if (!rec) notFound("Project")
      return db.materializeProject(rec)
    }, () => notFound("Project")),

  projectEvents: (id: string): Promise<ProjectEvent[]> =>
    call("poll", () => {
      const rec = db.getProjectRecord(id)
      if (!rec) notFound("Project")
      return db.eventsFor(db.materializeProject(rec))
    }, () => []),

  projectTranscript: (id: string): Promise<TranscriptSegment[]> =>
    call("detail", () => {
      const rec = db.getProjectRecord(id)
      if (!rec) notFound("Project")
      return db.transcriptFor(rec)
    }, () => []),

  createProject: (input: db.CreateProjectInput): Promise<Project> => call("mutation", () => db.createProject(input)),
  cancelProject: (id: string) => call("mutation", () => db.cancelProject(id)),
  retryProject: (id: string) => call("mutation", () => db.retryProject(id)),
  deleteProject: (id: string) => call("mutation", () => db.deleteProject(id)),

  listClips: (projectId?: string): Promise<Clip[]> => call("list", () => db.listClips(projectId), () => []),
  getClip: (id: string): Promise<Clip> =>
    call("detail", () => db.getClip(id) ?? notFound("Clip"), () => notFound("Clip")),
  updateClip: (id: string, patch: Parameters<typeof db.updateClip>[1]) => call("mutation", () => db.updateClip(id, patch)),
  renderClip: (id: string) => call("mutation", () => db.renderClip(id)),

  listJobs: (): Promise<{ jobs: Job[]; slots: WorkerSlot[] }> =>
    call(
      "poll",
      () => {
        const jobs = db.listJobs()
        return { jobs, slots: db.workerSlots(jobs) }
      },
      () => ({ jobs: [], slots: db.workerSlots([]) }),
    ),
  cancelJob: (job: Job) => call("mutation", () => job.projectId && db.cancelProject(job.projectId)),
  retryJob: (job: Job) => call("mutation", () => job.projectId && db.retryProject(job.projectId)),

  inspectYouTube: (url: string): Promise<YouTubeInspectResult> =>
    call("mutation", () => {
      const parsed = parseYouTubeUrl(url)
      if (!parsed) throw new ApiError("INVALID_URL", "That doesn't look like a YouTube video URL. Use a youtube.com/watch, youtu.be or /live/ link.")
      if (/private|unavailable/i.test(url))
        throw new ApiError("SOURCE_UNAVAILABLE", "This video is private, removed or members-only. ClipForge only processes publicly accessible videos.")
      const h = hashString(parsed.videoId)
      const liveStatus: YouTubeInspectResult["liveStatus"] = /upcoming|premiere/i.test(url)
        ? "is_upcoming"
        : parsed.isLivePath || /live/i.test(url)
          ? "is_live"
          : /stream/i.test(url) || h % 4 === 0
            ? "was_live"
            : "not_live"
      return {
        url: `https://www.youtube.com/watch?v=${parsed.videoId}`,
        videoId: parsed.videoId,
        title: PROJECT_NAMES[h % PROJECT_NAMES.length],
        channel: CHANNELS[h % CHANNELS.length],
        durationMs: liveStatus === "was_live" ? (90 + (h % 150)) * 60_000 : (8 + (h % 70)) * 60_000 + (h % 60) * 1000,
        uploadDate: new Date(Date.now() - (h % 900) * 86_400_000).toISOString().slice(0, 10),
        liveStatus,
        chapters: h % 3 === 0 ? 0 : 4 + (h % 9),
        hue: h % 360,
      }
    }),

  liveTranscript: (id: string) =>
    call("poll", () => {
      const rec = db.getProjectRecord(id)
      if (!rec) notFound("Live session")
      return db.liveTranscript(rec)
    }, () => []),
  liveSuggestions: (id: string) =>
    call("poll", () => {
      const rec = db.getProjectRecord(id)
      if (!rec) notFound("Live session")
      return db.liveSuggestions(rec)
    }, () => []),
  stopLive: (id: string) => call("mutation", () => db.stopLive(id)),
  markMoment: (id: string, secondsBack: number) => call("mutation", () => db.markMoment(id, secondsBack)),
  setSuggestion: (projectId: string, suggestionId: string, status: "accepted" | "dismissed") =>
    call("mutation", () => db.setSuggestionStatus(projectId, suggestionId, status)),

  usage: (): Promise<UsageSummary> =>
    call("list", () => {
      const settings = db.getSettings()
      const metric = (key: keyof AppSettings["quotas"], label: string, unit: string) => ({ key, label, unit, limit: settings.quotas[key], ...db.quotaUsed(key) })
      const midnight = new Date()
      midnight.setHours(24, 0, 0, 0)
      return {
        day: new Date().toISOString().slice(0, 10),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        resetsAt: midnight.getTime(),
        metrics: [
          metric("source_minutes", "Source minutes", "min"),
          metric("clips_rendered", "Clips rendered", "clips"),
          metric("live_minutes", "Live capture", "min"),
          metric("jobs_started", "Projects started", "projects"),
        ],
        ledger: db.ledgerToday(),
        history: db.usageHistory(),
      }
    }),

  storage: (): Promise<StorageSummary> => call("detail", db.storageSummary),
  health: (): Promise<HealthCheck[]> => call("detail", db.healthChecks),
  runGc: () => call("mutation", () => ({ reclaimedBytes: Math.round(1.1 * 1024 ** 3) })),

  getSettings: (): Promise<AppSettings> => call("detail", db.getSettings),
  saveSettings: (s: AppSettings): Promise<AppSettings> => call("mutation", () => db.saveSettings(s)),
}

export function parseYouTubeUrl(raw: string): { videoId: string; isLivePath: boolean } | null {
  let url: URL
  try {
    url = new URL(raw.trim().startsWith("http") ? raw.trim() : `https://${raw.trim()}`)
  } catch {
    return null
  }
  const host = url.hostname.replace(/^www\.|^m\./, "")
  if (host === "youtu.be") {
    const id = url.pathname.slice(1)
    return id ? { videoId: id, isLivePath: false } : null
  }
  if (host !== "youtube.com" && host !== "music.youtube.com") return null
  if (url.pathname === "/watch") {
    const id = url.searchParams.get("v")
    return id ? { videoId: id, isLivePath: false } : null
  }
  const m = url.pathname.match(/^\/(live|shorts|embed)\/([\w-]+)/)
  if (m) return { videoId: m[2], isLivePath: m[1] === "live" }
  return null
}
