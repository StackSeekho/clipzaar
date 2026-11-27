from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query
from fastapi.responses import FileResponse
from sqlalchemy import select

from clipforge.api import deps
from clipforge.api.schemas import (
    ClipOut,
    ConvertRecordingIn,
    CreateRecordingIn,
    EventOut,
    LiveAIConfigIn,
    LiveAIStateOut,
    MarkMomentIn,
    ProjectOut,
    RecordingOut,
    SourceCheckIn,
    SourceCheckOut,
    TranscriptChunkOut,
    TranscriptOut,
)
from clipforge.config import Settings
from clipforge.db.models import JobEvent, LiveAIState, TranscriptChunk
from clipforge.db.session import read_session, write_session
from clipforge.live.sources import detect_type
from clipforge.services import clips as clip_svc
from clipforge.services import projects as project_svc
from clipforge.services import recordings as svc
from clipforge.storage.library import Library

router = APIRouter(tags=["recordings"])


@router.post("/recordings/validate", response_model=SourceCheckOut, summary="Check a live source before recording (no recording starts)")
def validate(body: SourceCheckIn, settings: Annotated[Settings, Depends(deps.settings)]) -> SourceCheckOut:
    return svc.validate_source(settings, body.source_type, body.url)


@router.post("/recordings", response_model=RecordingOut, status_code=201, summary="Validate a live source and start recording it")
def create(body: CreateRecordingIn, settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> RecordingOut:
    source_type = body.source_type or detect_type(body.url or "")
    # Validate outside the write transaction (network I/O); rtmp_listen has nothing to probe yet.
    check = svc.validate_source(settings, source_type, body.url)
    lib.ensure_free(512 * 1024 * 1024, settings.min_free_bytes)
    with write_session() as s:
        rec = svc.create_recording(
            s, settings, lib,
            source_type=source_type, url=body.url, title=body.title, max_duration_s=body.max_duration_s,
            auto_convert=body.auto_convert, keep_segments=body.keep_segments, clip_settings=body.settings, check=check,
            retain_mode=body.retain_mode, ai=body.ai,
        )  # fmt: skip
        rid = rec.id
    with read_session() as s:
        return svc.recording_out(s, settings, svc.get_recording(s, rid))


@router.get("/recordings", response_model=list[RecordingOut], summary="List recordings, newest first")
def list_all(settings: Annotated[Settings, Depends(deps.settings)]) -> list[RecordingOut]:
    with read_session() as s:
        return [svc.recording_out(s, settings, r) for r in svc.list_recordings(s)]


@router.get("/recordings/{rid}", response_model=RecordingOut, summary="Recording status, duration, size and progress")
def get(rid: str, settings: Annotated[Settings, Depends(deps.settings)]) -> RecordingOut:
    with read_session() as s:
        return svc.recording_out(s, settings, svc.get_recording(s, rid))


@router.post("/recordings/{rid}/stop", response_model=RecordingOut, summary="Stop recording gracefully and save what was captured")
def stop(rid: str, settings: Annotated[Settings, Depends(deps.settings)]) -> RecordingOut:
    with write_session() as s:
        svc.stop(s, svc.get_recording(s, rid))
    return get(rid, settings)


@router.post("/recordings/{rid}/finalize", response_model=RecordingOut, summary="Retry finalizing a failed recording from its segments")
def finalize_again(rid: str, settings: Annotated[Settings, Depends(deps.settings)]) -> RecordingOut:
    with write_session() as s:
        svc.retry_finalize(s, svc.get_recording(s, rid))
    return get(rid, settings)


@router.post("/recordings/{rid}/convert", response_model=ProjectOut, status_code=201, summary="Create a project + processing job from a completed recording")
def convert(rid: str, body: ConvertRecordingIn, settings: Annotated[Settings, Depends(deps.settings)]) -> ProjectOut:
    with write_session() as s:
        project_id = svc.convert_recording(s, settings, svc.get_recording(s, rid), name=body.name, clip_settings=body.settings).id
    with read_session() as s:
        return project_svc.project_out(s, project_svc.get_project(s, project_id))


@router.delete("/recordings/{rid}", status_code=204, summary="Delete a finished recording and its files (a converted project is kept)")
def delete(rid: str, lib: Annotated[Library, Depends(deps.library)]) -> None:
    with write_session() as s:
        svc.delete(s, lib, svc.get_recording(s, rid))


@router.get("/recordings/{rid}/events", response_model=list[EventOut], summary="Recording activity log, newest first")
def events(rid: str, after: Annotated[int, Query(ge=0)] = 0) -> list[EventOut]:
    with read_session() as s:
        rec = svc.get_recording(s, rid)
        if not rec.job_id:
            return []
        rows = s.execute(select(JobEvent).where(JobEvent.job_id == rec.job_id, JobEvent.id > after).order_by(JobEvent.id.desc()).limit(300)).scalars()
        return [EventOut(id=e.id, ts=e.ts, level=e.level, kind=e.kind, stage=e.stage, message=e.message, job_id=e.job_id) for e in rows]


@router.get("/recordings/{rid}/file", response_class=FileResponse, summary="The finished MP4 (HTTP Range supported)")
def file(rid: str, lib: Annotated[Library, Depends(deps.library)]) -> FileResponse:
    with read_session() as s:
        path = svc.recording_file(s, lib, svc.get_recording(s, rid))
    return FileResponse(path, media_type="video/mp4", headers={"Cache-Control": "private, max-age=0", "Cross-Origin-Resource-Policy": "same-site"})


# -- live AI (Phase 4B) -------------------------------------------------------------------
@router.get("/recordings/{rid}/ai", response_model=LiveAIStateOut, summary="Live clip detection status: lag, transcript progress, buffer, options")
def ai_state(rid: str, settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> LiveAIStateOut:
    with read_session() as s:
        return svc.ai_state_out(s, settings, lib, svc.get_recording(s, rid))


@router.patch("/recordings/{rid}/ai", response_model=LiveAIStateOut, summary="Turn live clip detection on/off or change its options")
def ai_update(rid: str, body: LiveAIConfigIn, settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> LiveAIStateOut:
    with write_session() as s:
        svc.update_ai(s, settings, svc.get_recording(s, rid), body)
    return ai_state(rid, settings, lib)


@router.get("/recordings/{rid}/transcript", response_model=TranscriptOut, summary="Rolling live transcript (newest last)")
def transcript(rid: str, after_ms: Annotated[int, Query(ge=0, alias="afterMs")] = 0, limit: Annotated[int, Query(ge=1, le=500)] = 60) -> TranscriptOut:
    with read_session() as s:
        svc.get_recording(s, rid)
        rows = list(s.execute(select(TranscriptChunk).where(TranscriptChunk.recording_id == rid, TranscriptChunk.end_ms > after_ms).order_by(TranscriptChunk.idx.desc()).limit(limit)).scalars())
        st = s.get(LiveAIState, rid)
        return TranscriptOut(
            recording_id=rid,
            chunks=[TranscriptChunkOut(idx=c.idx, start_ms=c.start_ms, end_ms=c.end_ms, text=c.text) for c in reversed(rows)],
            transcribed_until_ms=st.transcribed_until_ms if st else 0,
        )


@router.get("/recordings/{rid}/clips", response_model=list[ClipOut], summary="Clips found in (or marked on) this recording")
def recording_clips(rid: str, lib: Annotated[Library, Depends(deps.library)], include_discarded: Annotated[bool, Query(alias="includeDiscarded")] = False) -> list[ClipOut]:
    with read_session() as s:
        svc.get_recording(s, rid)
        statuses = None if include_discarded else ["candidate", "rendering", "rendered", "failed", "expired"]
        return clip_svc.clips_out(s, lib, clip_svc.list_clips(s, recording_id=rid, status=statuses))


@router.post("/recordings/{rid}/clips", response_model=ClipOut, status_code=201, summary="Mark a moment: clip the last N seconds that are on disk")
def mark(rid: str, body: MarkMomentIn, lib: Annotated[Library, Depends(deps.library)]) -> ClipOut:
    with write_session() as s:
        c = clip_svc.mark_moment(s, lib, svc.get_recording(s, rid), duration_s=body.duration_s, title=body.title)
        if body.render:
            clip_svc.request_render(s, c.id)
        cid = c.id
    with read_session() as s:
        return clip_svc.clip_out(s, lib, clip_svc.get_clip(s, cid))
