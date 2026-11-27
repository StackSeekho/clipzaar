/**
 * FastAPI client (docs/api.md). Every request:
 *  - goes to NEXT_PUBLIC_API_URL (default http://localhost:8000 — same site as the web app,
 *    which media responses require via Cross-Origin-Resource-Policy: same-site)
 *  - sends X-ClipForge-Client, required on state-changing requests
 *  - maps the `{ error: { code, message, retryable } }` envelope to ApiError
 */
import type { CreateRecordingInput, LiveAIConfigInput, LiveAIState, LiveClip, LiveClipStatus, LiveTranscriptChunk, Recording, SourceCheck, DashboardSummary, HealthCheck, Job, Project, ProjectEvent, StorageSummary, UploadResult, UsageSummary, WorkerSlot, YouTubeInspectResult } from "@/lib/types"
import type { CreateProjectInput } from "@/lib/mock/db"
import { ApiError } from "./errors"

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000").replace(/\/$/, "")
const CLIENT_HEADER = { "X-ClipForge-Client": "web" }

/** Turn a backend-relative media path into an absolute URL. */
export function absoluteUrl(path?: string | null): string | null {
  if (!path) return null
  return path.startsWith("http") ? path : `${API_URL}${path}`
}

async function http<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: { ...CLIENT_HEADER, ...(init.body && !(init.body instanceof FormData) ? { "content-type": "application/json" } : {}), ...init.headers },
    })
  } catch {
    throw new ApiError("BACKEND_UNAVAILABLE", `Can't reach the ClipForge backend at ${API_URL}. Start it with \`uv run clipforge serve\` in apps/api.`, true)
  }
  if (res.status === 204) return undefined as T
  const text = await res.text()
  const body = text ? safeJson(text) : null
  if (!res.ok) {
    const e = (body as { error?: { code?: string; message?: string; retryable?: boolean } } | null)?.error
    throw new ApiError(e?.code ?? `HTTP_${res.status}`, e?.message ?? `The backend returned ${res.status}.`, e?.retryable ?? res.status >= 500)
  }
  return body as T
}

function hueOf(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360
  return h
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function normalizeProject(p: Project): Project {
  return {
    ...p,
    posterUrl: absoluteUrl(p.posterUrl),
    sourceVideoUrl: absoluteUrl(p.sourceVideoUrl),
    thumbnails: (p.thumbnails ?? []).map((t) => ({ ...t, url: absoluteUrl(t.url)! })),
  }
}

function normalizeRecording(r: Recording): Recording {
  return { ...r, fileUrl: absoluteUrl(r.fileUrl) }
}

function normalizeClip(c: LiveClip): LiveClip {
  return { ...c, fileUrl: absoluteUrl(c.fileUrl), thumbnailUrl: absoluteUrl(c.thumbnailUrl), captionsUrl: absoluteUrl(c.captionsUrl) }
}

const rid = (id: string) => `/api/recordings/${encodeURIComponent(id)}`
const cid = (id: string) => `/api/clips/${encodeURIComponent(id)}`

interface JobList {
  jobs: Job[]
  slots: WorkerSlot[]
  workersOnline: number
}

export const httpApi = {
  listProjects: async (): Promise<Project[]> => (await http<Project[]>("/api/projects")).map(normalizeProject),
  getProject: async (id: string): Promise<Project> => normalizeProject(await http<Project>(`/api/projects/${encodeURIComponent(id)}`)),
  projectEvents: (id: string) => http<ProjectEvent[]>(`/api/projects/${encodeURIComponent(id)}/events`),
  createProject: async (input: CreateProjectInput): Promise<Project> => {
    let source: Record<string, unknown>
    if (input.sourceType === "youtube" && input.sourceUrl) source = { source: { type: "youtube", url: input.sourceUrl } }
    else if (input.uploadId) source = { uploadId: input.uploadId }
    else throw new ApiError("NOT_AVAILABLE", "Live capture arrives in a later phase.")
    return normalizeProject(await http<Project>("/api/projects", { method: "POST", body: JSON.stringify({ ...source, name: input.name, settings: input.settings }) }))
  },

  /** Validate a YouTube URL and read its metadata with yt-dlp (no download). */
  inspectYouTube: async (url: string): Promise<YouTubeInspectResult> => {
    const r = await http<YouTubeInspectResult>("/api/sources/youtube/inspect", { method: "POST", body: JSON.stringify({ url }) })
    return { ...r, thumbnailUrl: absoluteUrl(r.thumbnailUrl), hue: hueOf(r.videoId) }
  },
  cancelProject: async (id: string) => {
    await http(`/api/projects/${encodeURIComponent(id)}/cancel`, { method: "POST" })
  },
  retryProject: async (id: string) => {
    await http(`/api/projects/${encodeURIComponent(id)}/retry`, { method: "POST" })
  },
  deleteProject: async (id: string) => {
    await http(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" })
  },

  listJobs: async (): Promise<{ jobs: Job[]; slots: WorkerSlot[] }> => {
    const r = await http<JobList>("/api/jobs")
    return { jobs: r.jobs, slots: r.slots }
  },
  cancelJob: async (job: Job) => {
    await http(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST" })
  },
  retryJob: async (job: Job) => {
    await http(`/api/jobs/${encodeURIComponent(job.id)}/retry`, { method: "POST" })
  },

  health: async (): Promise<HealthCheck[]> => (await http<{ checks: HealthCheck[] }>("/api/system/health")).checks,
  storage: () => http<StorageSummary>("/api/system/storage"),
  usage: () => http<UsageSummary>("/api/usage/today"),
  runGc: async () => ({ reclaimedBytes: 0 }),

  dashboard: async (): Promise<DashboardSummary> => {
    const [projects, usage] = await Promise.all([httpApi.listProjects(), httpApi.usage()])
    const minutes = usage.metrics.find((m) => m.key === "source_minutes")
    return {
      projectsTotal: projects.length,
      clipsReady: 0,
      processingNow: projects.filter((p) => p.status === "processing" || p.status === "queued").length,
      minutesToday: (minutes?.committed ?? 0) + (minutes?.reserved ?? 0),
      minutesLimit: minutes?.limit ?? 0,
    }
  },

  // Clip detection arrives in Phase 4: no clips exist yet.
  listClips: async () => [],
  projectTranscript: async () => [],

  /**
   * Upload one file with progress (XMLHttpRequest, because fetch has no upload progress).
   * Resolves with the server's validation result for that file.
   */
  uploadFile: (file: File, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<UploadResult> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      const form = new FormData()
      form.append("files", file, file.name)
      xhr.open("POST", `${API_URL}/api/uploads`)
      xhr.setRequestHeader("X-ClipForge-Client", "web")
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total)
      xhr.onload = () => {
        const body = safeJson(xhr.responseText) as { uploads?: UploadResult[]; error?: { code: string; message: string; retryable?: boolean } } | null
        if (xhr.status >= 200 && xhr.status < 300 && body?.uploads?.[0]) resolve(body.uploads[0])
        else reject(new ApiError(body?.error?.code ?? `HTTP_${xhr.status}`, body?.error?.message ?? "The upload failed.", body?.error?.retryable ?? xhr.status >= 500))
      }
      xhr.onerror = () => reject(new ApiError("BACKEND_UNAVAILABLE", `Can't reach the ClipForge backend at ${API_URL}.`, true))
      xhr.onabort = () => reject(new ApiError("UPLOAD_ABORTED", "Upload cancelled"))
      signal?.addEventListener("abort", () => xhr.abort(), { once: true })
      xhr.send(form)
    }),
  // -- live recordings ----------------------------------------------------------------
  validateLiveSource: (body: { sourceType?: string; url?: string }) => http<SourceCheck>("/api/recordings/validate", { method: "POST", body: JSON.stringify(body) }),
  listRecordings: async (): Promise<Recording[]> => (await http<Recording[]>("/api/recordings")).map(normalizeRecording),
  getRecording: async (id: string): Promise<Recording> => normalizeRecording(await http<Recording>(`/api/recordings/${encodeURIComponent(id)}`)),
  createRecording: async (input: CreateRecordingInput): Promise<Recording> => normalizeRecording(await http<Recording>("/api/recordings", { method: "POST", body: JSON.stringify(input) })),
  stopRecording: async (id: string) => normalizeRecording(await http<Recording>(`/api/recordings/${encodeURIComponent(id)}/stop`, { method: "POST" })),
  finalizeRecording: async (id: string) => normalizeRecording(await http<Recording>(`/api/recordings/${encodeURIComponent(id)}/finalize`, { method: "POST" })),
  convertRecording: async (id: string, name?: string) => normalizeProject(await http<Project>(`/api/recordings/${encodeURIComponent(id)}/convert`, { method: "POST", body: JSON.stringify({ name }) })),
  deleteRecording: async (id: string) => {
    await http(`/api/recordings/${encodeURIComponent(id)}`, { method: "DELETE" })
  },
  recordingEvents: (id: string) => http<ProjectEvent[]>(`/api/recordings/${encodeURIComponent(id)}/events`),

  // -- live AI (Phase 4B) -----------------------------------------------------------------
  liveAiState: (id: string) => http<LiveAIState>(`${rid(id)}/ai`),
  updateLiveAi: (id: string, body: LiveAIConfigInput) => http<LiveAIState>(`${rid(id)}/ai`, { method: "PATCH", body: JSON.stringify(body) }),
  recordingTranscript: async (id: string): Promise<LiveTranscriptChunk[]> => (await http<{ chunks: LiveTranscriptChunk[] }>(`${rid(id)}/transcript?limit=80`)).chunks,
  recordingClips: async (id: string, includeDiscarded = false): Promise<LiveClip[]> => (await http<LiveClip[]>(`${rid(id)}/clips?includeDiscarded=${includeDiscarded}`)).map(normalizeClip),
  markRecordingMoment: async (id: string, body: { durationS: number; title?: string; render?: boolean }) => normalizeClip(await http<LiveClip>(`${rid(id)}/clips`, { method: "POST", body: JSON.stringify(body) })),
  listLiveClips: async (status?: LiveClipStatus[]): Promise<LiveClip[]> => {
    const qs = (status ?? []).map((s) => `status=${s}`).join("&")
    return (await http<LiveClip[]>(`/api/clips${qs ? `?${qs}` : ""}`)).map(normalizeClip)
  },
  renderLiveClip: async (id: string) => normalizeClip(await http<LiveClip>(`${cid(id)}/render`, { method: "POST" })),
  discardLiveClip: async (id: string) => normalizeClip(await http<LiveClip>(`${cid(id)}/discard`, { method: "POST" })),
  restoreLiveClip: async (id: string) => normalizeClip(await http<LiveClip>(`${cid(id)}/restore`, { method: "POST" })),
  updateLiveClip: async (id: string, body: { title?: string; startMs?: number; endMs?: number; aspect?: string }) => normalizeClip(await http<LiveClip>(cid(id), { method: "PATCH", body: JSON.stringify(body) })),
  deleteLiveClip: async (id: string) => {
    await http(cid(id), { method: "DELETE" })
  },

  discardUpload: async (uploadId: string) => {
    await http(`/api/uploads/${encodeURIComponent(uploadId)}`, { method: "DELETE" })
  },
}
