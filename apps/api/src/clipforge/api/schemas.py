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


class HealthCheckOut(Model):
    name: str
    status: Literal["ok", "warn", "error"]
    detail: str
    hint: str | None = None


class HealthOut(Model):
    status: Literal["ok", "warn", "error"]
    checks: list[HealthCheckOut]
    version: str
