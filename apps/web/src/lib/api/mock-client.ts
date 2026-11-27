/**
 * In-memory mock implementation of the data-access surface (Phase 1).
 * Used when NEXT_PUBLIC_DATA_MODE=mock, and for features the backend doesn't
 * implement yet (YouTube, live, clips, settings).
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
import { ApiError } from "./errors"
import type { CreateRecordingInput, LiveAIConfigInput, LiveAIState, LiveClip, LiveClipStatus, LiveTranscriptChunk, Recording, SourceCheck, UploadResult } from "@/lib/types"

function unavailable(...args: unknown[]): never {
  void args
  throw new ApiError("NOT_AVAILABLE", "Live recording needs the ClipForge backend (NEXT_PUBLIC_DATA_MODE=api).")
}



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

export const mockApi = {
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

  /** Simulated streaming upload: ticks progress, reads duration/resolution in the browser. */
  uploadFile: async (file: File, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<UploadResult> => {
    const meta = await readVideoMetadata(file)
    for (let p = 0; p < 1; p += Math.max(0.04, Math.min(0.2, (150 * 1024 ** 2) / Math.max(file.size, 1)))) {
      if (signal?.aborted) throw new ApiError("UPLOAD_ABORTED", "Upload cancelled")
      onProgress(p)
      await new Promise((r) => setTimeout(r, 120))
    }
    onProgress(1)
    const accepted = Boolean(meta.durationMs)
    return {
      uploadId: accepted ? `upl_mock_${Date.now().toString(36)}` : null,
      filename: file.name,
      sizeBytes: file.size,
      status: accepted ? "accepted" : "rejected",
      error: accepted ? null : { code: "MEDIA_CORRUPT", message: `“${file.name}” couldn't be read as a video.` },
      warnings: [],
      media: accepted
        ? ({ container: "mp4", formatLongName: null, durationMs: meta.durationMs!, sizeBytes: file.size, bitRate: null, hasAudio: true, video: { codec: "h264", profile: null, pixFmt: null, codedWidth: meta.width ?? 0, codedHeight: meta.height ?? 0, width: meta.width ?? 0, height: meta.height ?? 0, rotation: 0, fps: 30, avgFps: 30, vfr: false, bitRate: null, colorTransfer: null, hdr: false }, audio: [] } as UploadResult["media"])
        : null,
      duplicateOf: null,
    }
  },
  discardUpload: async (uploadId: string): Promise<void> => void uploadId,

  // Live recordings need the real backend (NEXT_PUBLIC_DATA_MODE=api).
  validateLiveSource: async (b: { sourceType?: string; url?: string }): Promise<SourceCheck> => unavailable(b),
  listRecordings: async (): Promise<Recording[]> => [],
  getRecording: async (id: string): Promise<Recording> => unavailable(id),
  createRecording: async (i: CreateRecordingInput): Promise<Recording> => unavailable(i),
  stopRecording: async (id: string): Promise<Recording> => unavailable(id),
  finalizeRecording: async (id: string): Promise<Recording> => unavailable(id),
  convertRecording: async (id: string, name?: string): Promise<Project> => unavailable(id, name),
  deleteRecording: async (id: string): Promise<void> => unavailable(id),
  recordingEvents: async (id: string): Promise<ProjectEvent[]> => (void id, []),
  liveAiState: async (id: string): Promise<LiveAIState> => unavailable(id),
  updateLiveAi: async (id: string, b: LiveAIConfigInput): Promise<LiveAIState> => unavailable(id, b),
  recordingTranscript: async (id: string): Promise<LiveTranscriptChunk[]> => (void id, []),
  recordingClips: async (id: string, includeDiscarded = false): Promise<LiveClip[]> => (void id, void includeDiscarded, []),
  markRecordingMoment: async (id: string, b: { durationS: number; title?: string; render?: boolean }): Promise<LiveClip> => unavailable(id, b),
  listLiveClips: async (status?: LiveClipStatus[]): Promise<LiveClip[]> => (void status, []),
  renderLiveClip: async (id: string): Promise<LiveClip> => unavailable(id),
  discardLiveClip: async (id: string): Promise<LiveClip> => unavailable(id),
  restoreLiveClip: async (id: string): Promise<LiveClip> => unavailable(id),
  updateLiveClip: async (id: string, b: { title?: string; startMs?: number; endMs?: number; aspect?: string }): Promise<LiveClip> => unavailable(id, b),
  deleteLiveClip: async (id: string): Promise<void> => unavailable(id),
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

/** Reads duration and resolution in the browser (mock uploads only). */
export function readVideoMetadata(file: File): Promise<{ durationMs?: number; width?: number; height?: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const video = document.createElement("video")
    let done = false
    const finish = (r: { durationMs?: number; width?: number; height?: number }) => {
      if (done) return
      done = true
      URL.revokeObjectURL(url)
      resolve(r)
    }
    video.preload = "metadata"
    video.onloadedmetadata = () => finish({ durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined, width: video.videoWidth, height: video.videoHeight })
    video.onerror = () => finish({})
    setTimeout(() => finish({}), 4000)
    video.src = url
  })
}
