"""Response/request models. JSON is camelCase to match the frontend's types (apps/web/src/lib/types.ts)."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel


def camelize(value: Any) -> Any:
    """Recursively camelCase dict keys (for free-form metadata like ffprobe output)."""
    if isinstance(value, dict):
        return {to_camel(k) if isinstance(k, str) else k: camelize(v) for k, v in value.items()}
    if isinstance(value, list):
        return [camelize(v) for v in value]
    return value


class Model(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, from_attributes=True)


class ErrorInfo(Model):
    code: str
    message: str
    retryable: bool = False


class ClipSettingsIn(Model):
    target_duration_s: Literal[15, 30, 60, 90] = 30
    max_clips: int = Field(10, ge=1, le=30)
    aspect: Literal["9:16", "1:1", "16:9"] = "9:16"
    caption_style: Literal["bold-pop", "clean", "karaoke", "minimal"] = "bold-pop"
    language: Literal["auto", "en", "hi", "es", "de", "fr"] = "auto"
    quality: Literal["fast", "quality"] = "fast"
    auto_render_top: int = Field(3, ge=0, le=10)


class UploadOut(Model):
    upload_id: str | None
    filename: str
    size_bytes: int
    status: Literal["accepted", "rejected"]
    error: ErrorInfo | None = None
    warnings: list[str] = []
    media: dict[str, Any] | None = None
    duplicate_of: dict[str, str] | None = None


class UploadBatchOut(Model):
    uploads: list[UploadOut]
    accepted: int
    rejected: int


class YouTubeSourceIn(Model):
    type: Literal["youtube"]
    url: str = Field(..., min_length=1, max_length=2048)


class CreateProjectIn(Model):
    """Exactly one of `upload_id` (an accepted upload) or `source` (a YouTube URL)."""

    upload_id: str | None = None
    source: YouTubeSourceIn | None = None
    name: str | None = Field(None, max_length=200)
    settings: ClipSettingsIn = ClipSettingsIn()


class InspectYouTubeIn(Model):
    url: str = Field(..., min_length=1, max_length=2048)


class YouTubeInspectOut(Model):
    video_id: str
    url: str
    title: str
    channel: str | None
    channel_url: str | None
    duration_ms: int | None
    upload_date: str | None
    live_status: str
    availability: str | None
    age_limit: int
    view_count: int | None
    chapters: int
    description: str | None
    thumbnail_url: str | None  # served locally by the API
    format_label: str | None
    width: int | None
    height: int | None
    fps: float | None
    estimated_bytes: int | None
    eligible: bool
    ineligible: ErrorInfo | None = None
    warnings: list[str] = []
    duplicate_of: dict[str, str] | None = None


class StageOut(Model):
    key: str
    label: str
    state: Literal["pending", "running", "done", "failed", "skipped"]
    progress: float
    message: str | None = None
    started_at: int | None = None
    finished_at: int | None = None


class ThumbnailOut(Model):
    id: str
    url: str
    t_ms: int | None
    width: int | None
    height: int | None


class JobOut(Model):
    id: str
    project_id: str | None
    project_name: str | None = None
    type: str
    status: Literal["queued", "preparing", "processing", "completed", "failed", "cancelled"]
    stage: str | None
    resource_class: str = "ffmpeg"
    priority: int
    progress: float
    message: str | None
    attempts: int
    max_attempts: int
    cancel_requested: bool
    created_at: int
    started_at: int | None
    finished_at: int | None
    updated_at: int
    run_after: int
    error: ErrorInfo | None = None


class ProjectOut(Model):
    id: str
    name: str
    source_type: str
    source_url: str | None = None
    external_id: str | None = None
    source_meta: dict[str, Any] | None = None
    file_name: str | None = None
    channel: str | None = None
    status: Literal["queued", "processing", "ready", "failed", "cancelled"]
    current_stage: str | None
    stages: list[StageOut]
    duration_ms: int
    resolution: str
    width: int | None
    height: int | None
    fps: float
    has_audio: bool | None
    language: str
    clip_count: int = 0
    created_at: int
    updated_at: int
    settings: dict[str, Any]
    storage_bytes: int
    hue: int
    error: ErrorInfo | None = None
    warnings: list[str] = []
    media: dict[str, Any] | None = None
    poster_url: str | None = None
    source_video_url: str | None = None
    thumbnails: list[ThumbnailOut] = []
    job: JobOut | None = None


class EventOut(Model):
    id: int
    ts: int
    level: str
    kind: str
    stage: str | None
    message: str
    job_id: str


class WorkerSlotOut(Model):
    resource_class: str
    busy: int
    total: int


class JobListOut(Model):
    jobs: list[JobOut]
    slots: list[WorkerSlotOut]
    workers_online: int


class SourceCheckIn(Model):
    source_type: Literal["youtube", "hls", "rtmp", "rtmp_listen"] | None = None  # detected from the URL if omitted
    url: str | None = Field(None, max_length=4096)


class SourceCheckOut(Model):
    ok: bool
    source_type: str
    source_label: str
    url: str
    title: str | None = None
    channel: str | None = None
    is_live: bool | None = None
    video: dict[str, Any] | None = None
    audio: dict[str, Any] | None = None
    warnings: list[str] = []


class CreateRecordingIn(Model):
    source_type: Literal["youtube", "hls", "rtmp", "rtmp_listen"] | None = None
    url: str | None = Field(None, max_length=4096)
    title: str | None = Field(None, max_length=200)
    max_duration_s: int | None = Field(None, ge=10, le=6 * 3600)
    auto_convert: bool = True
    keep_segments: bool | None = None
    settings: ClipSettingsIn = ClipSettingsIn()
    retain_mode: Literal["full", "buffer"] = "full"  # buffer = rolling buffer of the last `ai.bufferS`
    ai: LiveAIConfigIn | None = None  # present + enabled → live clip detection runs alongside


class LiveAIConfigIn(Model):
    """Live clip detection options. Omitted fields use the server defaults."""

    enabled: bool = True
    min_clip_s: int | None = Field(None, ge=5, le=120)
    max_clip_s: int | None = Field(None, ge=10, le=180)
    detection_interval_s: int | None = Field(None, ge=15, le=900)
    max_candidates: int | None = Field(None, ge=1, le=50)
    auto_render: bool | None = None
    buffer_s: int | None = Field(None, ge=10, le=6 * 3600)  # server enforces ≥ 5 min
    aspect: Literal["9:16", "1:1", "16:9"] | None = None

    def overrides(self) -> dict[str, Any]:
        return {k: v for k, v in self.model_dump(by_alias=True).items() if k != "enabled" and v is not None}


class LiveAIStateOut(Model):
    recording_id: str
    available: bool  # the server allows live AI (setting + model loadable)
    enabled: bool
    status: str  # off | starting | listening | transcribing | analyzing | catching_up | done | disabled | failed
    config: dict[str, Any]
    retain_mode: str
    transcribed_until_ms: int = 0
    analyzed_until_ms: int = 0
    live_edge_ms: int = 0
    lag_ms: int = 0
    skipped_ms: int = 0
    chunks: int = 0
    words: int = 0
    language: str | None = None
    rtf: float | None = None
    model: str | None = None
    scorer: str | None = None
    last_analysis_at: int | None = None
    buffer_start_ms: int = 0  # oldest timeline position still on disk
    buffer_bytes: int = 0  # size of the rolling window on disk
    pinned_bytes: int = 0  # older segments kept for pending clips
    candidates: int = 0
    error: str | None = None
    job_id: str | None = None
    job_status: str | None = None


class TranscriptChunkOut(Model):
    idx: int
    start_ms: int
    end_ms: int
    text: str


class TranscriptOut(Model):
    recording_id: str
    chunks: list[TranscriptChunkOut]
    transcribed_until_ms: int


class ClipOut(Model):
    id: str
    recording_id: str | None
    recording_title: str | None = None
    origin: str
    status: Literal["candidate", "rendering", "rendered", "discarded", "expired", "failed"]
    start_ms: int
    end_ms: int
    duration_ms: int
    title: str
    hook: str | None
    reason: str | None
    score: float
    breakdown: dict[str, Any]
    transcript: str | None
    aspect: str
    available: bool  # its media is still on disk (renderable)
    file_url: str | None
    thumbnail_url: str | None
    captions_url: str | None
    size_bytes: int | None
    render_job_id: str | None
    render_progress: float | None = None
    error: str | None
    detected_at_ms: int | None
    created_at: int
    updated_at: int
    rendered_at: int | None


class MarkMomentIn(Model):
    duration_s: int = Field(30, ge=5, le=180)
    title: str | None = Field(None, max_length=200)
    render: bool = False


class UpdateClipIn(Model):
    title: str | None = Field(None, max_length=200)
    start_ms: int | None = Field(None, ge=0)
    end_ms: int | None = Field(None, ge=1)
    aspect: Literal["9:16", "1:1", "16:9"] | None = None


class ConvertRecordingIn(Model):
    name: str | None = Field(None, max_length=200)
    settings: ClipSettingsIn | None = None


class RecordingOut(Model):
    id: str
    title: str
    source_type: str
    source_label: str
    source_url: str | None
    status: Literal["queued", "connecting", "waiting", "recording", "reconnecting", "stopping", "finalizing", "completed", "failed", "cancelled"]
    stop_requested: bool
    stop_reason: str | None
    duration_ms: int
    elapsed_ms: int | None
    size_bytes: int
    bitrate_kbps: int | None
    segment_count: int
    reconnects: int
    max_duration_s: int
    auto_convert: bool
    keep_segments: bool
    retain_mode: str = "full"
    ai_enabled: bool = False
    ingest: dict[str, Any] | None = None  # rtmp_listen: where to point OBS
    source_info: dict[str, Any] | None = None
    media: dict[str, Any] | None = None
    warnings: list[str] = []
    error: ErrorInfo | None = None
    job_id: str | None
    job_status: str | None
    job_message: str | None
    project_id: str | None
    project_status: str | None
    file_url: str | None
    started_at: int | None
    stopped_at: int | None
    last_data_at: int | None
    created_at: int
    updated_at: int


class HealthCheckOut(Model):
    name: str
    status: Literal["ok", "warn", "error"]
    detail: str
    hint: str | None = None


class HealthOut(Model):
    status: Literal["ok", "warn", "error"]
    checks: list[HealthCheckOut]
    version: str


CreateRecordingIn.model_rebuild()
