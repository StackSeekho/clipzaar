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


class Worker(Base):
    """Heartbeat row per worker process; used by /api/system/health."""

    __tablename__ = "workers"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    pid: Mapped[int] = mapped_column(Integer)
    concurrency: Mapped[int] = mapped_column(Integer)
    started_at: Mapped[int] = mapped_column(Integer)
    last_seen_at: Mapped[int] = mapped_column(Integer)
    stopped_at: Mapped[int | None] = mapped_column(Integer)
