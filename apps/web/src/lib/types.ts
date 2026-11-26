/**
 * Domain types for the ClipForge frontend.
 * They mirror the backend schema in docs/05-database-schema.md so the mock
 * layer can be swapped for the real FastAPI client without touching screens.
 */

export type SourceType = "youtube" | "upload" | "live"

export type ProjectStatus =
  | "queued"
  | "processing"
  | "ready"
  | "failed"
  | "cancelled"
  | "live"

export type StageKey =
  | "ingest"
  | "probe"
  | "prepare_media"
  | "transcribe"
  | "analyze"
  | "score"
  | "reframe"
  | "render"

export type StageState = "pending" | "running" | "done" | "failed" | "skipped"

export interface Stage {
  key: StageKey
  label: string
  state: StageState
  progress: number // 0..1
  message?: string
  startedAt?: number
  finishedAt?: number
}

export type AspectPreset = "9:16" | "1:1" | "16:9"
export type CaptionStyleId = "bold-pop" | "clean" | "karaoke" | "minimal"
export type QualityPreset = "fast" | "quality"

export interface ClipSettings {
  targetDurationS: 15 | 30 | 60 | 90
  maxClips: number
  aspect: AspectPreset
  captionStyle: CaptionStyleId
  language: "auto" | "en" | "hi" | "es" | "de" | "fr"
  quality: QualityPreset
  autoRenderTop: number
}

export interface ApiErrorInfo {
  code: string
  message: string
  retryable: boolean
}

export interface LiveInfo {
  status: "starting" | "capturing" | "reconnecting" | "ended"
  capturedMs: number
  lagMs: number
  reconnects: number
  segmentSeconds: number
  windowSeconds: number
  retainMinutes: number
  autoSuggest: boolean
}

export interface Project {
  id: string
  name: string
  sourceType: SourceType
  sourceUrl?: string
  fileName?: string
  channel?: string
  durationMs: number
  resolution: string
  fps: number
  language: string
  status: ProjectStatus
  stages: Stage[]
  clipCount: number
  createdAt: number
  updatedAt: number
  settings: ClipSettings
  storageBytes: number
  hue: number // seeds the generated thumbnail
  error?: ApiErrorInfo
  degraded?: string[]
  live?: LiveInfo
}

export type ClipStatus = "selected" | "rendering" | "rendered" | "exported" | "discarded"
export type ClipOrigin = "ai" | "manual" | "live_suggestion" | "live_mark"

export interface Word {
  w: string
  s: number // ms relative to clip start
  e: number
}

export interface ScoreBreakdown {
  heuristic: Record<
    "hook" | "energy" | "pace" | "completeness" | "density" | "durationFit" | "deadAir" | "visualChange",
    number
  >
  llm: Record<"hook" | "standalone" | "payoff" | "emotion" | "shareability", number> | null
  h: number
  l: number | null
  alpha: number
  version: string
}

export interface Clip {
  id: string
  projectId: string
  projectName: string
  origin: ClipOrigin
  status: ClipStatus
  rank: number
  title: string
  hook: string
  reason: string
  startMs: number
  endMs: number
  score: number
  breakdown: ScoreBreakdown
  aspect: AspectPreset
  captionStyle: CaptionStyleId
  hue: number
  words: Word[]
  renderProgress?: number
  createdAt: number
}

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"
export type ResourceClass = "io" | "ffmpeg" | "ml" | "cv" | "live" | "system"
export type JobType = StageKey | "export" | "live_capture" | "gc"

export interface Job {
  id: string
  projectId?: string
  projectName?: string
  type: JobType
  status: JobStatus
  resourceClass: ResourceClass
  priority: number
  progress: number
  message?: string
  attempts: number
  maxAttempts: number
  createdAt: number
  startedAt?: number
  finishedAt?: number
  error?: ApiErrorInfo
}

export interface WorkerSlot {
  resourceClass: ResourceClass
  busy: number
  total: number
}

export interface TranscriptSegment {
  startMs: number
  endMs: number
  speaker?: string
  text: string
}

export interface ProjectEvent {
  id: number
  ts: number
  level: "info" | "warn" | "error"
  stage?: StageKey
  message: string
}

export type QuotaMetricKey = "source_minutes" | "jobs_started" | "clips_rendered" | "live_minutes"

export interface QuotaMetric {
  key: QuotaMetricKey
  label: string
  unit: string
  limit: number // -1 = unlimited
  committed: number
  reserved: number
}

export interface QuotaLedgerEntry {
  id: number
  metric: QuotaMetricKey
  amount: number
  state: "reserved" | "committed" | "released"
  projectName?: string
  createdAt: number
}

export interface UsageDay {
  day: string
  source_minutes: number
  clips_rendered: number
  live_minutes: number
  jobs_started: number
}

export interface UsageSummary {
  day: string
  timezone: string
  resetsAt: number
  metrics: QuotaMetric[]
  ledger: QuotaLedgerEntry[]
  history: UsageDay[]
}

export interface StorageCategory {
  key: "sources" | "proxies" | "renders" | "live" | "models" | "artifacts"
  label: string
  bytes: number
}

export interface StorageSummary {
  totalBytes: number
  freeBytes: number
  libraryPath: string
  exportPath: string
  categories: StorageCategory[]
  lastGcAt: number
  lastGcReclaimedBytes: number
}

export interface HealthCheck {
  name: string
  status: "ok" | "warn" | "error"
  detail: string
  hint?: string
}

export interface AppSettings {
  theme: "dark" | "light" | "system"
  libraryPath: string
  exportPath: string
  whisperModel: "tiny" | "base" | "small" | "medium" | "large-v3-turbo"
  ollamaModel: string
  ollamaUrl: string
  defaults: ClipSettings
  quotas: Record<QuotaMetricKey, number>
  retention: {
    proxyDays: number
    liveRetainMinutes: number
    autoPurgeSources: boolean
    softDiskGb: number
    hardDiskGb: number
  }
}

export interface YouTubeInspectResult {
  url: string
  videoId: string
  title: string
  channel: string
  durationMs: number
  uploadDate: string
  liveStatus: "not_live" | "was_live" | "is_live" | "is_upcoming"
  chapters: number
  hue: number
}

export interface DashboardSummary {
  projectsTotal: number
  clipsReady: number
  processingNow: number
  minutesToday: number
  minutesLimit: number
}
