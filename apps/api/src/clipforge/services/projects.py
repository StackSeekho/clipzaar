"""Projects: creation from uploads, listing, cancel/retry/delete, serialization."""

from __future__ import annotations

import zlib
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from clipforge.api.schemas import ClipSettingsIn, ErrorInfo, EventOut, JobOut, ProjectOut, StageOut, ThumbnailOut, camelize
from clipforge.config import Settings
from clipforge.core.errors import InvalidState, NotFound
from clipforge.core.util import new_id, now_ms
from clipforge.db.models import Job, JobEvent, MediaAsset, Project, Upload
from clipforge.jobs import queue
from clipforge.jobs.handlers import PIPELINES
from clipforge.media.youtube import YouTubeError
from clipforge.services import youtube_sources
from clipforge.storage.library import Library

RETRYABLE_CODES = {
    "FFMPEG_FAILED",
    "FFMPEG_KILLED",
    "FFMPEG_TIMEOUT",
    "WORKER_LOST",
    "INTERNAL",
    "DISK_LOW",
    "PROBE_TIMEOUT",
    "NETWORK_ERROR",
    "NETWORK_STALLED",
    "RATE_LIMITED",
    "DOWNLOAD_FAILED",
    "PROCESS_TIMEOUT",
}


def media_url(asset_id: str) -> str:
    return f"/api/media/{asset_id}"


def create_from_upload(s: Session, settings: Settings, upload_id: str, name: str | None, clip_settings: ClipSettingsIn) -> Project:
    upload = s.get(Upload, upload_id)
    if upload is None:
        raise NotFound("That upload doesn't exist or has expired.", code="UPLOAD_NOT_FOUND")
    if upload.status == "consumed" or upload.project_id:
        raise InvalidState("That upload is already attached to a project.", code="UPLOAD_ALREADY_USED", details={"project_id": upload.project_id})
    if upload.status != "accepted":
        raise InvalidState(f"That upload is {upload.status} and can't be used.", code="UPLOAD_NOT_USABLE")

    ts = now_ms()
    probe = upload.probe or {}
    video = probe.get("video") or {}
    project = Project(
        id=new_id("prj"),
        name=(name or Path(upload.original_filename).stem.replace("_", " ").replace("-", " ")).strip()[:200] or "Untitled video",
        source_type="upload",
        original_filename=upload.original_filename,
        upload_id=upload.id,
        status="queued",
        settings=clip_settings.model_dump(by_alias=True),
        media=probe or None,
        duration_ms=probe.get("duration_ms"),
        width=video.get("width"),
        height=video.get("height"),
        fps=video.get("fps"),
        has_audio=probe.get("has_audio"),
        size_bytes=upload.size_bytes,
        warnings=[],
        created_at=ts,
        updated_at=ts,
    )
    s.add(project)
    upload.project_id = project.id
    s.flush()
    queue.enqueue(s, type="ingest_upload", project_id=project.id, payload={"upload_id": upload.id}, max_attempts=settings.job_max_attempts)
    return project


def create_from_youtube(s: Session, settings: Settings, lib: Library, url: str, name: str | None, clip_settings: ClipSettingsIn) -> Project:
    """Re-check eligibility (cached inspection), then create the project and queue the import."""
    info = youtube_sources.inspect(url, settings, lib)
    if not info.eligible:
        raise YouTubeError(info.ineligible_message or "This video can't be imported.", code=info.ineligible_code or "NOT_ELIGIBLE")
    ts = now_ms()
    meta = info.to_dict()
    meta["streams"] = 2  # bv*+ba is the common case; only used to label progress
    project = Project(
        id=new_id("prj"),
        name=(name or info.title).strip()[:200] or "YouTube video",
        source_type="youtube",
        source_url=info.url,
        external_id=info.video_id,
        source_meta=meta,
        status="queued",
        settings=clip_settings.model_dump(by_alias=True),
        duration_ms=info.duration_ms,
        width=info.width,
        height=info.height,
        fps=info.fps,
        size_bytes=info.estimated_bytes,
        warnings=list(info.warnings),
        created_at=ts,
        updated_at=ts,
    )
    s.add(project)
    s.flush()
    thumb = lib.thumbs_dir(project.id) / "youtube.jpg"
    if youtube_sources.copy_thumbnail(lib, info.video_id, thumb):
        s.add(MediaAsset(id=new_id("ast"), project_id=project.id, kind="source_thumbnail", rel_path=lib.rel(thumb), mime="image/jpeg", size_bytes=thumb.stat().st_size, created_at=ts))
    queue.enqueue(s, type="import_youtube", project_id=project.id, payload={"url": info.url, "video_id": info.video_id}, max_attempts=settings.job_max_attempts)
    return project


def get_project(s: Session, project_id: str) -> Project:
    p = s.get(Project, project_id, options=[selectinload(Project.assets), selectinload(Project.jobs)])
    if p is None or p.deleted_at:
        raise NotFound("Project not found.")
    return p


def list_projects(s: Session, limit: int = 200) -> list[Project]:
    return list(
        s.execute(select(Project).where(Project.deleted_at.is_(None)).options(selectinload(Project.assets), selectinload(Project.jobs)).order_by(Project.created_at.desc()).limit(limit)).scalars()
    )


def latest_job(p: Project) -> Job | None:
    return p.jobs[-1] if p.jobs else None


def cancel(s: Session, p: Project) -> str:
    job = latest_job(p)
    if job is None or job.status in queue.TERMINAL:
        raise InvalidState("Nothing is running for this project.", code="NOTHING_TO_CANCEL")
    return queue.request_cancel(s, job)


def retry(s: Session, p: Project) -> Job:
    job = latest_job(p)
    if job is None or job.status not in ("failed", "cancelled"):
        raise InvalidState("Only failed or cancelled projects can be retried.")
    queue.requeue_for_retry(s, job)
    return job


def delete(s: Session, p: Project) -> None:
    job = latest_job(p)
    if job and job.status not in queue.TERMINAL:
        queue.request_cancel(s, job)
    p.deleted_at = p.updated_at = now_ms()


# -- serialization ---------------------------------------------------------------


def job_out(job: Job, project_name: str | None = None) -> JobOut:
    return JobOut(
        id=job.id,
        project_id=job.project_id,
        project_name=project_name,
        type=job.type,
        resource_class="live" if job.type == "live_record" else "ffmpeg",
        status=job.status,  # type: ignore[arg-type]
        stage=job.stage,
        priority=job.priority,
        progress=job.progress,
        message=job.message,
        attempts=job.attempts,
        max_attempts=job.max_attempts,
        cancel_requested=job.cancel_requested,
        created_at=job.created_at,
        started_at=job.started_at,
        finished_at=job.finished_at,
        updated_at=job.updated_at,
        run_after=job.run_after,
        error=ErrorInfo(code=job.error_code, message=job.error_message or "", retryable=job.error_code in RETRYABLE_CODES) if job.error_code and job.status in ("failed", "queued") else None,
    )


def _stages(s: Session, job: Job | None, source_type: str) -> list[StageOut]:
    specs = PIPELINES[job.type] if job and job.type in PIPELINES else PIPELINES["import_youtube" if source_type == "youtube" else "ingest_upload"]
    keys = [st.key for st in specs]
    if job is None:
        return [StageOut(key=st.key, label=st.label, state="pending", progress=0) for st in specs]
    # Stage start times come from the job's event log (kind="stage").
    starts: dict[str, int] = {}
    for stage, ts in s.execute(select(JobEvent.stage, func.max(JobEvent.ts)).where(JobEvent.job_id == job.id, JobEvent.kind == "stage").group_by(JobEvent.stage)).all():
        if stage:
            starts[stage] = ts
    current = keys.index(job.stage) if job.stage in keys else -1
    out: list[StageOut] = []
    for i, st in enumerate(specs):
        nxt = keys[i + 1] if i + 1 < len(keys) else None
        finished = starts.get(nxt) if nxt else job.finished_at
        if job.status == "completed" or i < current:
            out.append(StageOut(key=st.key, label=st.label, state="done", progress=1, started_at=starts.get(st.key), finished_at=finished))
        elif i == current and job.status in ("preparing", "processing"):
            frac = max(0.0, min(1.0, (job.progress - st.lo) / (st.hi - st.lo)))
            out.append(StageOut(key=st.key, label=st.label, state="running", progress=frac, message=job.message, started_at=starts.get(st.key)))
        elif i == current and job.status == "queued" and job.error_code:
            out.append(StageOut(key=st.key, label=st.label, state="running", progress=0, message=job.message, started_at=starts.get(st.key)))
        elif i == current and job.status in ("failed", "cancelled"):
            out.append(StageOut(key=st.key, label=st.label, state="failed", progress=0, message=job.error_message or job.message, started_at=starts.get(st.key)))
        elif i == 0 and job.status in ("failed", "cancelled") and current == -1:
            out.append(StageOut(key=st.key, label=st.label, state="failed", progress=0, message=job.error_message or job.message))
        else:
            out.append(StageOut(key=st.key, label=st.label, state="pending", progress=0))
    return out


def project_out(s: Session, p: Project) -> ProjectOut:
    job = latest_job(p)
    source = next((a for a in p.assets if a.kind == "source"), None)
    poster = next((a for a in p.assets if a.kind == "poster"), None) or next((a for a in p.assets if a.kind == "source_thumbnail"), None)
    thumbs = sorted((a for a in p.assets if a.kind == "thumbnail"), key=lambda a: a.t_ms or 0)
    storage = sum(a.size_bytes for a in p.assets) or (p.size_bytes or 0)
    error = None
    if p.status == "failed" and p.error_code:
        error = ErrorInfo(code=p.error_code, message=p.error_message or "", retryable=p.error_code in RETRYABLE_CODES)
    lang = (p.settings or {}).get("language", "auto")
    return ProjectOut(
        id=p.id,
        name=p.name,
        source_type=p.source_type,
        source_url=p.source_url,
        channel=(p.source_meta or {}).get("channel"),
        external_id=p.external_id,
        source_meta=camelize(_public_meta(p.source_meta)),
        file_name=p.original_filename,
        status=p.status,  # type: ignore[arg-type]
        current_stage=p.current_stage,
        stages=_stages(s, job, p.source_type),
        duration_ms=p.duration_ms or 0,
        resolution=f"{p.width}×{p.height}" if p.width and p.height else "—",
        width=p.width,
        height=p.height,
        fps=round(p.fps or 0, 3),
        has_audio=p.has_audio,
        language=lang,
        created_at=p.created_at,
        updated_at=p.updated_at,
        settings=p.settings or {},
        storage_bytes=storage,
        hue=zlib.crc32(p.id.encode()) % 360,
        error=error,
        warnings=list(p.warnings or []),
        media=camelize(p.media),
        poster_url=media_url(poster.id) if poster else None,
        source_video_url=media_url(source.id) if source else None,
        thumbnails=[ThumbnailOut(id=a.id, url=media_url(a.id), t_ms=a.t_ms, width=a.width, height=a.height) for a in thumbs],
        job=job_out(job, p.name) if job else None,
    )


def events_out(s: Session, project_id: str, after: int = 0, limit: int = 200) -> list[EventOut]:
    rows = s.execute(select(JobEvent).where(JobEvent.project_id == project_id, JobEvent.id > after).order_by(JobEvent.id.desc()).limit(limit)).scalars()
    return [EventOut(id=e.id, ts=e.ts, level=e.level, kind=e.kind, stage=e.stage, message=e.message, job_id=e.job_id) for e in rows]


def asset(s: Session, asset_id: str) -> MediaAsset:
    a = s.get(MediaAsset, asset_id)
    if a is None:
        raise NotFound("Media not found.")
    p = s.get(Project, a.project_id)
    if p is None or p.deleted_at:
        raise NotFound("Media not found.")
    return a


def _public_meta(meta: dict | None) -> dict | None:
    if not meta:
        return None
    keep = (
        "video_id",
        "title",
        "channel",
        "channel_url",
        "upload_date",
        "live_status",
        "availability",
        "view_count",
        "chapters",
        "format_label",
        "estimated_bytes",
        "description",
        "recording_id",
        "source_type",
        "reconnects",
        "stop_reason",
        "recorded_at",
    )
    return {k: meta.get(k) for k in keep}
