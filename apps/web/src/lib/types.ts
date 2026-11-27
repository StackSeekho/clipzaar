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
  | "thumbnails"
  | "download"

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
  // Real backend (Phase 2+)
  width?: number | null
  height?: number | null
  hasAudio?: boolean | null
  warnings?: string[]
  media?: MediaInfo | null
  posterUrl?: string | null
  sourceVideoUrl?: string | null
  thumbnails?: Thumbnail[]
  job?: Job | null
  externalId?: string | null
  sourceMeta?: SourceMeta | null
}

export interface Thumbnail {
  id: string
  url: string
  tMs: number | null
  width: number | null
  height: number | null
}

/** ffprobe-derived metadata (apps/api clipforge.media.probe.MediaInfo, camelCased). */
export interface MediaInfo {
  container: string
  formatLongName: string | null
  durationMs: number
  sizeBytes: number
  bitRate: number | null
  hasAudio: boolean
  video: {
    codec: string
    profile: string | null
    pixFmt: string | null
    codedWidth: number
    codedHeight: number
    width: number
    height: number
    rotation: number
    fps: number
    avgFps: number
    vfr: boolean
    bitRate: number | null
    colorTransfer: string | null
    hdr: boolean
  }
  audio: { index: number; codec: string; channels: number; channelLayout: string | null; sampleRate: number; bitRate: number | null; language: string | null }[]
}

export interface UploadResult {
  uploadId: string | null
  filename: string
  sizeBytes: number
  status: "accepted" | "rejected"
  error: { code: string; message: string } | null
  warnings: string[]
  media: MediaInfo | null
  duplicateOf: { project_id: string; name: string } | null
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

export type JobStatus = "queued" | "preparing" | "processing" | "completed" | "failed" | "cancelled"
export type ResourceClass = "io" | "ffmpeg" | "ml" | "cv" | "live" | "system"
export type JobType = StageKey | "export" | "live_capture" | "gc" | "ingest_upload" | "import_youtube" | "live_record" | "ingest_recording" | "live_ai" | "render_clip"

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
  startedAt?: number | null
  finishedAt?: number | null
  error?: ApiErrorInfo | null
  stage?: string | null
  cancelRequested?: boolean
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
  key: string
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
  channel: string | null
  durationMs: number | null
  uploadDate: string | null
  liveStatus: "not_live" | "was_live" | "is_live" | "is_upcoming" | "post_live"
  chapters: number
  hue: number
  // Real backend (Phase 3)
  channelUrl?: string | null
  availability?: string | null
  ageLimit?: number
  viewCount?: number | null
  description?: string | null
  thumbnailUrl?: string | null
  formatLabel?: string | null
  width?: number | null
  height?: number | null
  estimatedBytes?: number | null
  eligible?: boolean
  ineligible?: { code: string; message: string } | null
  warnings?: string[]
  duplicateOf?: { project_id: string; name: string } | null
}

export interface SourceMeta {
  recordingId?: string
  reconnects?: number
  recordedAt?: number | null
  videoId?: string
  title?: string
  channel?: string | null
  channelUrl?: string | null
  uploadDate?: string | null
  liveStatus?: string
  availability?: string | null
  viewCount?: number | null
  chapters?: number
  formatLabel?: string | null
  estimatedBytes?: number | null
  description?: string | null
}

export interface DashboardSummary {
  projectsTotal: number
  clipsReady: number
  processingNow: number
  minutesToday: number
  minutesLimit: number
}

// -- Live recordings (Phase 4A) ----------------------------------------------------

export type RecordingSourceType = "youtube" | "hls" | "rtmp" | "rtmp_listen"
export type RecordingStatus = "queued" | "connecting" | "waiting" | "recording" | "reconnecting" | "stopping" | "finalizing" | "completed" | "failed" | "cancelled"

export interface SourceCheck {
  ok: boolean
  sourceType: RecordingSourceType
  sourceLabel: string
  url: string
  title: string | null
  channel: string | null
  isLive: boolean | null
  video: { codec?: string; width?: number; height?: number; fps?: number } | null
  audio: { codec?: string; channels?: number; sampleRate?: number } | null
  warnings: string[]
}

export interface Recording {
  id: string
  title: string
  sourceType: RecordingSourceType
  sourceLabel: string
  sourceUrl: string | null
  status: RecordingStatus
  stopRequested: boolean
  stopReason: "user" | "source_ended" | "max_duration" | "disk_low" | "connection_lost" | null
  durationMs: number
  elapsedMs: number | null
  sizeBytes: number
  bitrateKbps: number | null
  segmentCount: number
  reconnects: number
  maxDurationS: number
  autoConvert: boolean
  keepSegments: boolean
  retainMode: RetainMode
  aiEnabled: boolean
  ingest: { server: string; streamKey: string; url: string } | null
  sourceInfo: SourceCheck | null
  media: MediaInfo | null
  warnings: string[]
  error: { code: string; message: string } | null
  jobId: string | null
  jobStatus: JobStatus | null
  jobMessage: string | null
  projectId: string | null
  projectStatus: ProjectStatus | null
  fileUrl: string | null
  startedAt: number | null
  stoppedAt: number | null
  lastDataAt: number | null
  createdAt: number
  updatedAt: number
}

export interface CreateRecordingInput {
  sourceType?: RecordingSourceType
  url?: string
  title?: string
  maxDurationS?: number
  autoConvert: boolean
  keepSegments?: boolean
  settings: ClipSettings
  retainMode?: RetainMode
  ai?: LiveAIConfigInput | null
}

// -- Live AI clip detection (Phase 4B) ---------------------------------------------------

export type RetainMode = "full" | "buffer"

export interface LiveAIConfig {
  minClipS: number
  maxClipS: number
  detectionIntervalS: number
  maxCandidates: number
  autoRender: boolean
  bufferS: number
  aspect: AspectPreset
}

export type LiveAIConfigInput = Partial<LiveAIConfig> & { enabled?: boolean }

export type LiveAIStatus = "off" | "starting" | "listening" | "transcribing" | "analyzing" | "catching_up" | "done" | "disabled" | "failed"

export interface LiveAIState {
  recordingId: string
  available: boolean
  enabled: boolean
  status: LiveAIStatus
  config: LiveAIConfig
  retainMode: RetainMode
  transcribedUntilMs: number
  analyzedUntilMs: number
  liveEdgeMs: number
  lagMs: number
  skippedMs: number
  chunks: number
  words: number
  language: string | null
  rtf: number | null
  model: string | null
  scorer: string | null
  lastAnalysisAt: number | null
  bufferStartMs: number
  bufferBytes: number
  pinnedBytes: number
  candidates: number
  error: string | null
  jobId: string | null
  jobStatus: JobStatus | null
}

export interface LiveTranscriptChunk {
  idx: number
  startMs: number
  endMs: number
  text: string
}

export type LiveClipStatus = "candidate" | "rendering" | "rendered" | "discarded" | "expired" | "failed"

export interface LiveClip {
  id: string
  recordingId: string | null
  recordingTitle: string | null
  origin: "live_ai" | "live_mark"
  status: LiveClipStatus
  startMs: number
  endMs: number
  durationMs: number
  title: string
  hook: string | null
  reason: string | null
  score: number
  breakdown: { features?: Record<string, number>; weights?: Record<string, number>; scorer?: string }
  transcript: string | null
  aspect: AspectPreset
  available: boolean
  fileUrl: string | null
  thumbnailUrl: string | null
  captionsUrl: string | null
  sizeBytes: number | null
  renderJobId: string | null
  renderProgress: number | null
  error: string | null
  detectedAtMs: number | null
  createdAt: number
  updatedAt: number
  renderedAt: number | null
}
