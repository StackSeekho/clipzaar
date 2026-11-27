"""Recording management: validate, start, stop, convert to project, delete, serialize."""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from clipforge.api.schemas import ClipSettingsIn, ErrorInfo, LiveAIConfigIn, LiveAIStateOut, RecordingOut, SourceCheckOut, camelize
from clipforge.config import Settings
from clipforge.core.errors import InvalidInput, InvalidState, NotFound
from clipforge.core.util import new_id, now_ms
from clipforge.db.models import Clip, Job, LiveAIState, Project, Recording
from clipforge.jobs import queue
from clipforge.live.recorder import ACTIVE_STATUSES
from clipforge.live.sources import SOURCES, detect_type, free_port, get_source, new_stream_key
from clipforge.storage.library import Library, remove_tree


def validate_source(settings: Settings, source_type: str | None, url: str | None) -> SourceCheckOut:
    st = source_type or detect_type(url or "")
    src = get_source(st, settings)
    if st != "rtmp_listen" and not (url or "").strip():
        raise InvalidInput("Enter a stream URL.", code="INVALID_URL")
    check = src.validate(url or "")
    return SourceCheckOut(
        ok=check.ok,
        source_type=check.source_type,
        source_label=SOURCES[st].label,
        url=check.url,
        title=check.title,
        channel=check.channel,
        is_live=check.is_live,
        video=camelize(check.video),
        audio=camelize(check.audio),
        warnings=check.warnings,
    )


def create_recording(
    s: Session,
    settings: Settings,
    lib: Library,
    *,
    source_type: str,
    url: str | None,
    title: str | None,
    max_duration_s: int | None,
    auto_convert: bool,
    keep_segments: bool | None,
    clip_settings: ClipSettingsIn,
    check: SourceCheckOut | None,
    retain_mode: str = "full",
    ai: LiveAIConfigIn | None = None,
) -> Recording:
    src = get_source(source_type, settings)
    from clipforge.live_ai.config import LiveAIConfig

    ai_on = bool(ai and ai.enabled)
    if ai_on and not settings.live_ai_enabled:
        raise InvalidState("Live clip detection is turned off on this server (CLIPFORGE_LIVE_AI_ENABLED=false).", code="LIVE_AI_DISABLED")
    ai_config = LiveAIConfig.build(settings.live_ai_defaults, ai.overrides() if ai else None).to_dict()
    rid = new_id("rec")
    ts = now_ms()
    key = port = None
    if source_type == "rtmp_listen":
        taken = set(s.execute(select(Recording.listen_port).where(Recording.status.in_(ACTIVE_STATUSES), Recording.listen_port.is_not(None))).scalars())
        port = free_port(settings, taken)
        key = new_stream_key()
        normalized = ""
    else:
        normalized = src.normalize(url or "")
    limit = min(max_duration_s or settings.live_max_duration_s, settings.live_max_duration_s)
    rec = Recording(
        id=rid,
        title=(title or (check.title if check else None) or SOURCES[source_type].label).strip()[:200],
        source_type=source_type,
        source_url=normalized,
        stream_key=key,
        listen_port=port,
        status="queued",
        rel_dir=f"recordings/{rid}",
        max_duration_s=limit,
        auto_convert=auto_convert,
        keep_segments=settings.live_keep_segments if keep_segments is None else keep_segments,
        clip_settings=clip_settings.model_dump(by_alias=True),
        source_info=check.model_dump(by_alias=True) if check else None,
        retain_mode=retain_mode,
        ai_enabled=ai_on,
        ai_config=ai_config,
        warnings=[w for w in (check.warnings if check else []) if not w.startswith("PORT:")],
        created_at=ts,
        updated_at=ts,
    )
    (lib.root / rec.rel_dir / "segments").mkdir(parents=True, exist_ok=True)
    s.add(rec)
    s.flush()
    job = queue.enqueue(s, type="live_record", project_id=None, payload={"recording_id": rid}, priority=100, max_attempts=10)
    rec.job_id = job.id
    if ai_on:
        _start_ai(s, rec)
    return rec


# -- live AI -------------------------------------------------------------------------------
def _ai_job(s: Session, rec: Recording) -> Job | None:
    st = s.get(LiveAIState, rec.id)
    return s.get(Job, st.job_id) if st and st.job_id else None


def _start_ai(s: Session, rec: Recording) -> None:
    job = _ai_job(s, rec)
    if job and job.status not in queue.TERMINAL:
        return
    job = queue.enqueue(s, type="live_ai", project_id=None, payload={"recording_id": rec.id}, priority=90, max_attempts=5)
    st = s.get(LiveAIState, rec.id)
    if st is None:
        st = LiveAIState(recording_id=rec.id, status="starting", transcribed_until_ms=0, analyzed_until_ms=0, chunks=0, words=0, lag_ms=0, skipped_ms=0, updated_at=now_ms())
        s.add(st)
    st.job_id, st.status, st.error, st.updated_at = job.id, "starting", None, now_ms()


def update_ai(s: Session, settings: Settings, rec: Recording, body: LiveAIConfigIn) -> None:
    """Turn live clip detection on/off or change its options while recording."""
    from clipforge.live_ai.config import LiveAIConfig

    merged = {**(rec.ai_config or {}), **body.overrides()}
    rec.ai_config = LiveAIConfig.build(settings.live_ai_defaults, merged).to_dict()
    if body.enabled and not rec.ai_enabled:
        if not settings.live_ai_enabled:
            raise InvalidState("Live clip detection is turned off on this server.", code="LIVE_AI_DISABLED")
        if rec.status not in ACTIVE_STATUSES:
            raise InvalidState("Live clip detection can only be turned on while recording.", code="NOT_RECORDING")
        rec.ai_enabled = True
        _start_ai(s, rec)
    elif not body.enabled and rec.ai_enabled:
        rec.ai_enabled = False
        job = _ai_job(s, rec)
        if job and job.status not in queue.TERMINAL:
            queue.request_cancel(s, job)
    rec.updated_at = now_ms()


def ai_state_out(s: Session, settings: Settings, lib: Library, rec: Recording) -> LiveAIStateOut:
    from clipforge.live_ai.buffer import complete_segments, live_edge_ms
    from clipforge.live_ai.config import LiveAIConfig

    st = s.get(LiveAIState, rec.id)
    job = s.get(Job, st.job_id) if st and st.job_id else None
    segs = complete_segments(lib, rec.id)
    # Same definition as the cap: the AI's suggestions that are pending, rendering or rendered.
    candidates = s.execute(select(Clip.id).where(Clip.recording_id == rec.id, Clip.origin == "live_ai", Clip.status.in_(("candidate", "rendering", "rendered")))).scalars().all()
    # The rolling window = the trailing run of consecutive segments; older survivors are
    # segments pinned by pending clips.
    window = segs[:]
    for i in range(len(segs) - 1, 0, -1):
        if segs[i].idx != segs[i - 1].idx + 1:
            window = segs[i:]
            break
    status = st.status if st else "off"
    if not rec.ai_enabled and status not in ("done",):
        status = "off" if not st else "disabled"
    error = st.error if st else None
    if job and job.status == "failed":
        status, error = "failed", job.error_message or error
    return LiveAIStateOut(
        recording_id=rec.id,
        available=settings.live_ai_enabled,
        enabled=rec.ai_enabled,
        status=status,
        config=LiveAIConfig.build(settings.live_ai_defaults, rec.ai_config).to_dict(),
        retain_mode=rec.retain_mode,
        transcribed_until_ms=st.transcribed_until_ms if st else 0,
        analyzed_until_ms=st.analyzed_until_ms if st else 0,
        live_edge_ms=live_edge_ms(segs),
        lag_ms=max(0, live_edge_ms(segs) - st.transcribed_until_ms) if st and status not in ("done", "off", "disabled") else 0,
        skipped_ms=st.skipped_ms if st else 0,
        chunks=st.chunks if st else 0,
        words=st.words if st else 0,
        language=st.language if st else None,
        rtf=st.rtf if st else None,
        model=st.model if st else None,
        scorer=st.scorer if st else None,
        last_analysis_at=st.last_analysis_at if st else None,
        buffer_start_ms=window[0].start_ms if window else 0,
        buffer_bytes=sum(_size(x.path) for x in window),
        pinned_bytes=sum(_size(x.path) for x in segs if x not in window),
        candidates=len(candidates),
        error=error,
        job_id=job.id if job else None,
        job_status=job.status if job else None,
    )


def get_recording(s: Session, rid: str) -> Recording:
    rec = s.get(Recording, rid)
    if rec is None or rec.deleted_at:
        raise NotFound("Recording not found.")
    return rec


def list_recordings(s: Session) -> list[Recording]:
    return list(s.execute(select(Recording).where(Recording.deleted_at.is_(None)).order_by(Recording.created_at.desc()).limit(200)).scalars())


def stop(s: Session, rec: Recording) -> None:
    """Graceful stop: the recorder closes the open segment and finalizes what was captured."""
    if rec.status not in ACTIVE_STATUSES:
        raise InvalidState(f"The recording is already {rec.status}.", code="NOT_RECORDING")
    rec.stop_requested = True
    rec.updated_at = now_ms()
    job = s.get(Job, rec.job_id) if rec.job_id else None
    if rec.status == "queued" and job and job.status == "queued":
        # Never started: nothing to keep.
        queue.request_cancel(s, job)
        rec.status, rec.stop_reason, rec.stopped_at = "cancelled", "user", now_ms()
    elif rec.status != "finalizing":
        rec.status = "stopping"
    if job and job.status in queue.ACTIVE:
        queue.add_event(s, job, "Stop requested — finishing the current segment", kind="status")


def retry_finalize(s: Session, rec: Recording) -> None:
    """Re-run finalization for a failed recording that still has its segments."""
    if rec.status != "failed" or not rec.segment_count:
        raise InvalidState("Only failed recordings with captured segments can be finalized again.")
    rec.status, rec.stop_requested = "finalizing", True
    job = s.get(Job, rec.job_id) if rec.job_id else None
    if job and job.status in ("failed", "cancelled"):
        queue.requeue_for_retry(s, job)
    else:
        rec.job_id = queue.enqueue(s, type="live_record", project_id=None, payload={"recording_id": rec.id}, priority=100, max_attempts=10).id


def convert_recording(s: Session, settings: Settings, rec: Recording, *, name: str | None, clip_settings: ClipSettingsIn | None = None) -> Project:
    if rec.status != "completed" or not rec.final_rel_path:
        raise InvalidState("Only completed recordings can be turned into projects.", code="RECORDING_NOT_COMPLETE")
    if rec.project_id:
        existing = s.get(Project, rec.project_id)
        if existing and not existing.deleted_at:
            raise InvalidState("This recording already has a project.", code="ALREADY_CONVERTED", details={"project_id": rec.project_id})
    ts = now_ms()
    media = rec.media or {}
    video = media.get("video") or {}
    project = Project(
        id=new_id("prj"),
        name=(name or rec.title).strip()[:200] or "Live recording",
        source_type="live",
        source_url=rec.source_url if rec.source_type in ("youtube", "hls") else None,
        external_id=rec.id,
        source_meta={"recording_id": rec.id, "source_type": rec.source_type, "title": rec.title, "reconnects": rec.reconnects, "stop_reason": rec.stop_reason, "recorded_at": rec.started_at},
        status="queued",
        settings=(clip_settings.model_dump(by_alias=True) if clip_settings else rec.clip_settings) or ClipSettingsIn().model_dump(by_alias=True),
        media=media or None,
        duration_ms=rec.duration_ms,
        width=video.get("width"),
        height=video.get("height"),
        fps=video.get("fps"),
        has_audio=media.get("has_audio"),
        size_bytes=rec.size_bytes,
        warnings=list(rec.warnings or []),
        created_at=ts,
        updated_at=ts,
    )
    s.add(project)
    s.flush()
    rec.project_id = project.id
    rec.updated_at = ts
    queue.enqueue(s, type="ingest_recording", project_id=project.id, payload={"recording_id": rec.id}, max_attempts=settings.job_max_attempts)
    return project


def delete(s: Session, lib: Library, rec: Recording) -> None:
    if rec.status in ACTIVE_STATUSES:
        raise InvalidState("Stop the recording before deleting it.", code="RECORDING_ACTIVE")
    if rec.ai_enabled:
        rec.ai_enabled = False
        job = _ai_job(s, rec)
        if job and job.status not in queue.TERMINAL:
            queue.request_cancel(s, job)
    for c in s.execute(select(Clip).where(Clip.recording_id == rec.id, Clip.status.in_(("candidate", "failed")))).scalars():
        c.status, c.error, c.updated_at = "expired", "The recording was deleted.", now_ms()
    rec.deleted_at = rec.updated_at = now_ms()
    # A converted recording's MP4 has moved into its project; only scratch files remain here.
    remove_tree(lib.root / rec.rel_dir)


def recording_out(s: Session, settings: Settings, rec: Recording) -> RecordingOut:
    job = s.get(Job, rec.job_id) if rec.job_id else None
    project = s.get(Project, rec.project_id) if rec.project_id else None
    ingest = None
    if rec.source_type == "rtmp_listen" and rec.listen_port:
        ingest = {"server": f"rtmp://{settings.live_rtmp_host}:{rec.listen_port}/live", "streamKey": rec.stream_key, "url": f"rtmp://{settings.live_rtmp_host}:{rec.listen_port}/live/{rec.stream_key}"}
    display_url = rec.source_url
    if rec.source_type == "rtmp" and rec.source_url:
        from clipforge.live.sources import _redact

        display_url = _redact(rec.source_url)
    elapsed = None
    if rec.started_at and rec.status in ACTIVE_STATUSES:
        elapsed = now_ms() - rec.started_at
    has_file = bool(rec.final_rel_path)
    return RecordingOut(
        id=rec.id,
        title=rec.title,
        source_type=rec.source_type,
        source_label=SOURCES[rec.source_type].label if rec.source_type in SOURCES else rec.source_type,
        source_url=display_url or None,
        status=rec.status,  # type: ignore[arg-type]
        stop_requested=rec.stop_requested,
        stop_reason=rec.stop_reason,
        duration_ms=rec.duration_ms,
        elapsed_ms=elapsed,
        size_bytes=rec.size_bytes,
        bitrate_kbps=rec.bitrate_kbps,
        segment_count=rec.segment_count,
        reconnects=rec.reconnects,
        max_duration_s=rec.max_duration_s,
        auto_convert=rec.auto_convert,
        keep_segments=rec.keep_segments,
        retain_mode=rec.retain_mode,
        ai_enabled=rec.ai_enabled,
        ingest=ingest,
        source_info=rec.source_info,
        media=camelize(rec.media),
        warnings=list(rec.warnings or []),
        error=ErrorInfo(code=rec.last_error_code, message=rec.last_error or "", retryable=False) if rec.last_error_code and rec.status in ("failed", "reconnecting", "connecting") else None,
        job_id=rec.job_id,
        job_status=job.status if job else None,
        job_message=job.message if job else None,
        project_id=rec.project_id if project and not project.deleted_at else None,
        project_status=project.status if project and not project.deleted_at else None,
        file_url=f"/api/recordings/{rec.id}/file" if has_file else None,
        started_at=rec.started_at,
        stopped_at=rec.stopped_at,
        last_data_at=rec.last_data_at,
        created_at=rec.created_at,
        updated_at=rec.updated_at,
    )


def _size(p: Any) -> int:
    try:
        return int(p.stat().st_size)
    except OSError:
        return 0


def recording_file(s: Session, lib: Library, rec: Recording) -> Any:
    """The final MP4: in the recording folder, or the project's source after conversion."""
    if not rec.final_rel_path:
        raise NotFound("This recording has no finished file yet.", code="FILE_NOT_READY")
    path = lib.abs(rec.final_rel_path)
    if not path.exists():
        raise NotFound("The recording file is missing from the library.", code="ASSET_MISSING")
    return path
