"""ORM models — the Phase 2 subset of docs/05-database-schema.md (+ `uploads`, `workers`).

Times are integer Unix ms (`*_at`) and integer media ms (`*_ms`). Paths are relative
to the library root.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import JSON, Boolean, Float, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


class Base(DeclarativeBase):
    type_annotation_map = {dict[str, Any]: JSON, list[Any]: JSON}


class Upload(Base):
    """A file received by POST /api/uploads that is not (yet) attached to a project."""

    __tablename__ = "uploads"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    original_filename: Mapped[str] = mapped_column(String(512))
    rel_path: Mapped[str] = mapped_column(String(1024))
    size_bytes: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(16))  # accepted | rejected | consumed | expired
    error_code: Mapped[str | None] = mapped_column(String(64))
    error_message: Mapped[str | None] = mapped_column(Text)
    probe: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    project_id: Mapped[str | None] = mapped_column(String(40))
    created_at: Mapped[int] = mapped_column(Integer)
    expires_at: Mapped[int] = mapped_column(Integer)

    __table_args__ = (Index("ix_uploads_status_expires", "status", "expires_at"), Index("ix_uploads_sha256", "sha256"))


class Project(Base):
    __tablename__ = "projects"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    source_type: Mapped[str] = mapped_column(String(16))  # upload | youtube | live
    source_url: Mapped[str | None] = mapped_column(String(2048))
    external_id: Mapped[str | None] = mapped_column(String(64))  # e.g. YouTube video id
    source_meta: Mapped[dict[str, Any] | None] = mapped_column(JSON)  # title, channel, upload date, live status… from the source
    original_filename: Mapped[str | None] = mapped_column(String(512))
    upload_id: Mapped[str | None] = mapped_column(String(40))
    status: Mapped[str] = mapped_column(String(16))  # queued | processing | ready | failed | cancelled
    current_stage: Mapped[str | None] = mapped_column(String(32))
    settings: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    media: Mapped[dict[str, Any] | None] = mapped_column(JSON)  # full extracted metadata
    duration_ms: Mapped[int | None] = mapped_column(Integer)
    width: Mapped[int | None] = mapped_column(Integer)
    height: Mapped[int | None] = mapped_column(Integer)
    fps: Mapped[float | None] = mapped_column(Float)
    has_audio: Mapped[bool | None] = mapped_column(Boolean)
    size_bytes: Mapped[int | None] = mapped_column(Integer)
    warnings: Mapped[list[Any]] = mapped_column(JSON, default=list)
    error_code: Mapped[str | None] = mapped_column(String(64))
    error_message: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[int] = mapped_column(Integer)
    deleted_at: Mapped[int | None] = mapped_column(Integer)
    purged_at: Mapped[int | None] = mapped_column(Integer)

    assets: Mapped[list[MediaAsset]] = relationship(back_populates="project", cascade="all, delete-orphan", order_by="MediaAsset.created_at")
    jobs: Mapped[list[Job]] = relationship(back_populates="project", cascade="all, delete-orphan", order_by="Job.created_at")

    __table_args__ = (Index("ix_projects_created", "created_at"), Index("ix_projects_status", "status"), Index("ix_projects_external", "source_type", "external_id"))


class MediaAsset(Base):
    __tablename__ = "media_assets"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(24))  # source | poster | thumbnail | source_thumbnail
    rel_path: Mapped[str] = mapped_column(String(1024), unique=True)
    mime: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(Integer)
    width: Mapped[int | None] = mapped_column(Integer)
    height: Mapped[int | None] = mapped_column(Integer)
    t_ms: Mapped[int | None] = mapped_column(Integer)  # timestamp of a thumbnail frame
    sha256: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[int] = mapped_column(Integer)

    project: Mapped[Project] = relationship(back_populates="assets")

    __table_args__ = (Index("ix_assets_project_kind", "project_id", "kind"),)


class Job(Base):
    __tablename__ = "jobs"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    project_id: Mapped[str | None] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    type: Mapped[str] = mapped_column(String(32))
    # queued | preparing | processing | completed | failed | cancelled
    status: Mapped[str] = mapped_column(String(16))
    stage: Mapped[str | None] = mapped_column(String(32))
    progress: Mapped[float] = mapped_column(Float, default=0.0)
    message: Mapped[str | None] = mapped_column(Text)
    priority: Mapped[int] = mapped_column(Integer, default=10)
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    max_attempts: Mapped[int] = mapped_column(Integer, default=3)
    run_after: Mapped[int] = mapped_column(Integer, default=0)
    lease_owner: Mapped[str | None] = mapped_column(String(64))
    lease_expires_at: Mapped[int | None] = mapped_column(Integer)
    cancel_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    error_code: Mapped[str | None] = mapped_column(String(64))
    error_message: Mapped[str | None] = mapped_column(Text)
    error_detail: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[int] = mapped_column(Integer)
    started_at: Mapped[int | None] = mapped_column(Integer)
    finished_at: Mapped[int | None] = mapped_column(Integer)
    updated_at: Mapped[int] = mapped_column(Integer)

    project: Mapped[Project | None] = relationship(back_populates="jobs")

    __table_args__ = (
        Index("ix_jobs_claim", "status", "run_after", "priority", "created_at"),
        Index("ix_jobs_lease", "status", "lease_expires_at"),
        Index("ix_jobs_project", "project_id", "created_at"),
    )


class JobEvent(Base):
    """Append-only log; the autoincrement id is the polling cursor."""

    __tablename__ = "job_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"))
    project_id: Mapped[str | None] = mapped_column(String(40))
    ts: Mapped[int] = mapped_column(Integer)
    level: Mapped[str] = mapped_column(String(8))  # info | warn | error
    kind: Mapped[str] = mapped_column(String(16))  # status | stage | progress | log
    stage: Mapped[str | None] = mapped_column(String(32))
    message: Mapped[str] = mapped_column(Text)

    __table_args__ = (Index("ix_events_project", "project_id", "id"), Index("ix_events_job", "job_id", "id"))


class Recording(Base):
    """A live stream capture (Phase 4A). Becomes a project when converted."""

    __tablename__ = "recordings"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    title: Mapped[str] = mapped_column(String(200))
    source_type: Mapped[str] = mapped_column(String(16))  # youtube | hls | rtmp | rtmp_listen
    source_url: Mapped[str] = mapped_column(String(2048))  # never includes a stream key for rtmp_listen
    stream_key: Mapped[str | None] = mapped_column(String(64))
    listen_port: Mapped[int | None] = mapped_column(Integer)
    # queued | connecting | waiting | recording | reconnecting | stopping | finalizing | completed | failed | cancelled
    status: Mapped[str] = mapped_column(String(16))
    stop_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    stop_reason: Mapped[str | None] = mapped_column(String(32))  # user | source_ended | max_duration | disk_low | connection_lost
    job_id: Mapped[str | None] = mapped_column(String(40))
    project_id: Mapped[str | None] = mapped_column(String(40))
    rel_dir: Mapped[str] = mapped_column(String(1024))
    final_rel_path: Mapped[str | None] = mapped_column(String(1024))
    duration_ms: Mapped[int] = mapped_column(Integer, default=0)
    size_bytes: Mapped[int] = mapped_column(Integer, default=0)
    bitrate_kbps: Mapped[int | None] = mapped_column(Integer)
    segment_count: Mapped[int] = mapped_column(Integer, default=0)
    reconnects: Mapped[int] = mapped_column(Integer, default=0)
    max_duration_s: Mapped[int] = mapped_column(Integer)
    auto_convert: Mapped[bool] = mapped_column(Boolean, default=True)
    keep_segments: Mapped[bool] = mapped_column(Boolean, default=False)
    retain_mode: Mapped[str] = mapped_column(String(8), default="full")  # full | buffer (rolling: keep only bufferS)
    ai_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    ai_config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    clip_settings: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    source_info: Mapped[dict[str, Any] | None] = mapped_column(JSON)  # what validation found (title, codecs, …)
    media: Mapped[dict[str, Any] | None] = mapped_column(JSON)  # ffprobe of the final file
    warnings: Mapped[list[Any]] = mapped_column(JSON, default=list)
    last_error_code: Mapped[str | None] = mapped_column(String(64))
    last_error: Mapped[str | None] = mapped_column(Text)
    recorder_pid: Mapped[int | None] = mapped_column(Integer)  # ffmpeg pid, to kill orphans after a crash
    started_at: Mapped[int | None] = mapped_column(Integer)
    last_data_at: Mapped[int | None] = mapped_column(Integer)
    stopped_at: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[int] = mapped_column(Integer)
    deleted_at: Mapped[int | None] = mapped_column(Integer)

    segments: Mapped[list[RecordingSegment]] = relationship(back_populates="recording", cascade="all, delete-orphan", order_by="RecordingSegment.idx")

    __table_args__ = (Index("ix_recordings_created", "created_at"), Index("ix_recordings_status", "status"))


class RecordingSegment(Base):
    __tablename__ = "recording_segments"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    recording_id: Mapped[str] = mapped_column(ForeignKey("recordings.id", ondelete="CASCADE"))
    idx: Mapped[int] = mapped_column(Integer)
    rel_path: Mapped[str] = mapped_column(String(1024))
    start_ms: Mapped[int] = mapped_column(Integer)  # position in the recording timeline
    duration_ms: Mapped[int] = mapped_column(Integer)
    size_bytes: Mapped[int] = mapped_column(Integer)
    discontinuity: Mapped[bool] = mapped_column(Boolean, default=False)  # first segment after a reconnect
    evicted: Mapped[bool] = mapped_column(Boolean, default=False)  # deleted by the rolling buffer
    created_at: Mapped[int] = mapped_column(Integer)

    recording: Mapped[Recording] = relationship(back_populates="segments")

    __table_args__ = (Index("ux_segments_rec_idx", "recording_id", "idx", unique=True),)


class LiveAIState(Base):
    """Progress of live clip detection for one recording (resumable after crashes)."""

    __tablename__ = "live_ai_state"

    recording_id: Mapped[str] = mapped_column(ForeignKey("recordings.id", ondelete="CASCADE"), primary_key=True)
    status: Mapped[str] = mapped_column(String(16))  # idle | starting | listening | transcribing | analyzing | catching_up | done | disabled | failed
    job_id: Mapped[str | None] = mapped_column(String(40))
    transcribed_until_ms: Mapped[int] = mapped_column(Integer, default=0)
    analyzed_until_ms: Mapped[int] = mapped_column(Integer, default=0)
    chunks: Mapped[int] = mapped_column(Integer, default=0)
    words: Mapped[int] = mapped_column(Integer, default=0)
    language: Mapped[str | None] = mapped_column(String(8))
    lag_ms: Mapped[int] = mapped_column(Integer, default=0)
    skipped_ms: Mapped[int] = mapped_column(Integer, default=0)  # audio skipped to keep up with live
    last_analysis_at: Mapped[int | None] = mapped_column(Integer)
    rtf: Mapped[float | None] = mapped_column(Float)  # transcription real-time factor
    model: Mapped[str | None] = mapped_column(String(64))
    scorer: Mapped[str | None] = mapped_column(String(64))
    error: Mapped[str | None] = mapped_column(Text)
    updated_at: Mapped[int] = mapped_column(Integer)


class TranscriptChunk(Base):
    __tablename__ = "transcript_chunks"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    recording_id: Mapped[str] = mapped_column(ForeignKey("recordings.id", ondelete="CASCADE"))
    idx: Mapped[int] = mapped_column(Integer)
    start_ms: Mapped[int] = mapped_column(Integer)  # committed span on the recording timeline
    end_ms: Mapped[int] = mapped_column(Integer)
    text: Mapped[str] = mapped_column(Text)
    words: Mapped[list[Any]] = mapped_column(JSON, default=list)  # [[word, start_ms, end_ms, prob], …] absolute
    energy: Mapped[list[Any]] = mapped_column(JSON, default=list)  # RMS dBFS per 500 ms
    created_at: Mapped[int] = mapped_column(Integer)

    __table_args__ = (Index("ux_chunks_rec_idx", "recording_id", "idx", unique=True), Index("ix_chunks_rec_start", "recording_id", "start_ms"))


class Clip(Base):
    """A detected (or marked) moment. Live clips reference a recording timeline."""

    __tablename__ = "clips"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    recording_id: Mapped[str | None] = mapped_column(ForeignKey("recordings.id", ondelete="CASCADE"))
    project_id: Mapped[str | None] = mapped_column(String(40))
    origin: Mapped[str] = mapped_column(String(16))  # live_ai | live_mark
    # candidate | rendering | rendered | discarded | expired | failed
    status: Mapped[str] = mapped_column(String(16))
    start_ms: Mapped[int] = mapped_column(Integer)
    end_ms: Mapped[int] = mapped_column(Integer)
    title: Mapped[str] = mapped_column(String(200))
    hook: Mapped[str | None] = mapped_column(Text)
    reason: Mapped[str | None] = mapped_column(Text)
    score: Mapped[float] = mapped_column(Float)
    breakdown: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    transcript: Mapped[str | None] = mapped_column(Text)
    words: Mapped[list[Any]] = mapped_column(JSON, default=list)  # relative to start_ms
    aspect: Mapped[str] = mapped_column(String(8), default="9:16")
    render_rel_path: Mapped[str | None] = mapped_column(String(1024))
    thumb_rel_path: Mapped[str | None] = mapped_column(String(1024))
    captions_rel_path: Mapped[str | None] = mapped_column(String(1024))
    size_bytes: Mapped[int | None] = mapped_column(Integer)
    render_job_id: Mapped[str | None] = mapped_column(String(40))
    error: Mapped[str | None] = mapped_column(Text)
    detected_at_ms: Mapped[int | None] = mapped_column(Integer)  # live edge when detected (for latency)
    created_at: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[int] = mapped_column(Integer)
    rendered_at: Mapped[int | None] = mapped_column(Integer)

    __table_args__ = (Index("ix_clips_rec", "recording_id", "start_ms"), Index("ix_clips_status", "status"))


class Worker(Base):
    """Heartbeat row per worker process; used by /api/system/health."""

    __tablename__ = "workers"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    pid: Mapped[int] = mapped_column(Integer)
    concurrency: Mapped[int] = mapped_column(Integer)
    started_at: Mapped[int] = mapped_column(Integer)
    last_seen_at: Mapped[int] = mapped_column(Integer)
    stopped_at: Mapped[int | None] = mapped_column(Integer)
