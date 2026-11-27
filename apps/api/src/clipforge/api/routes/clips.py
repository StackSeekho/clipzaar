"""Live clips (Phase 4B): list, render, discard/restore, trim, delete, and stream files."""

from __future__ import annotations

import re
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from fastapi.responses import FileResponse, Response

from clipforge.api import deps
from clipforge.api.schemas import ClipOut, UpdateClipIn
from clipforge.config import Settings
from clipforge.core.errors import NotFound
from clipforge.db.session import read_session, write_session
from clipforge.live.retention import cleanup_segments
from clipforge.services import clips as svc
from clipforge.storage.library import Library

router = APIRouter(tags=["clips"])
Status = Literal["candidate", "rendering", "rendered", "discarded", "expired", "failed"]


def _out(cid: str, lib: Library) -> ClipOut:
    with read_session() as s:
        return svc.clip_out(s, lib, svc.get_clip(s, cid))


@router.get("/clips", response_model=list[ClipOut], summary="Live clips, newest first (filter by recording and status)")
def list_all(
    lib: Annotated[Library, Depends(deps.library)],
    recording_id: Annotated[str | None, Query(alias="recordingId")] = None,
    status: Annotated[list[Status] | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
) -> list[ClipOut]:
    with read_session() as s:
        return svc.clips_out(s, lib, svc.list_clips(s, recording_id=recording_id, status=list(status) if status else None, limit=limit))


@router.get("/clips/{cid}", response_model=ClipOut, summary="One clip with its score breakdown and transcript")
def get(cid: str, lib: Annotated[Library, Depends(deps.library)]) -> ClipOut:
    return _out(cid, lib)


@router.patch("/clips/{cid}", response_model=ClipOut, summary="Rename, trim (within the available buffer) or change the aspect of a clip")
def update(cid: str, body: UpdateClipIn, lib: Annotated[Library, Depends(deps.library)]) -> ClipOut:
    with write_session() as s:
        svc.update(s, lib, cid, title=body.title, start_ms=body.start_ms, end_ms=body.end_ms, aspect=body.aspect)
    return _out(cid, lib)


@router.post("/clips/{cid}/render", response_model=ClipOut, status_code=202, summary="Render the clip in the background (H.264 MP4 + captions)")
def render(cid: str, lib: Annotated[Library, Depends(deps.library)]) -> ClipOut:
    with write_session() as s:
        svc.request_render(s, cid)
    return _out(cid, lib)


@router.post("/clips/{cid}/discard", response_model=ClipOut, summary="Dismiss a candidate (its buffer segments can then be freed)")
def discard(cid: str, settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> ClipOut:
    with write_session() as s:
        rid = svc.discard(s, cid).recording_id
    if rid:
        cleanup_segments(settings, lib, rid)
    return _out(cid, lib)


@router.post("/clips/{cid}/restore", response_model=ClipOut, summary="Bring back a discarded clip (if its video is still available)")
def restore(cid: str, lib: Annotated[Library, Depends(deps.library)]) -> ClipOut:
    with write_session() as s:
        svc.restore(s, lib, cid)
    return _out(cid, lib)


@router.delete("/clips/{cid}", status_code=204, summary="Delete a clip and its rendered files")
def delete(cid: str, settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> None:
    with write_session() as s:
        rid = svc.delete(s, lib, cid)
    if rid:
        cleanup_segments(settings, lib, rid)


def _file(cid: str, lib: Library, attr: str, mime: str, missing: str) -> FileResponse:
    with read_session() as s:
        c = svc.get_clip(s, cid)
        rel = getattr(c, attr)
        name = f"{c.title[:60].strip() or 'clip'}"
    if not rel or not lib.abs(rel).exists():
        raise NotFound(missing, code="FILE_NOT_READY")
    headers = {"Cache-Control": "private, max-age=0", "Cross-Origin-Resource-Policy": "same-site"}
    filename = None
    if attr == "render_rel_path":
        filename = "".join(ch for ch in name if ch.isalnum() or ch in " -_").strip() + ".mp4"
    return FileResponse(lib.abs(rel), media_type=mime, headers=headers, filename=filename, content_disposition_type="inline")


@router.get("/clips/{cid}/file", response_class=FileResponse, summary="The rendered MP4 (HTTP Range supported)")
def file(cid: str, lib: Annotated[Library, Depends(deps.library)]) -> FileResponse:
    return _file(cid, lib, "render_rel_path", "video/mp4", "This clip hasn't been rendered yet.")


@router.get("/clips/{cid}/thumbnail", response_class=FileResponse, summary="Clip thumbnail (JPEG)")
def thumbnail(cid: str, lib: Annotated[Library, Depends(deps.library)]) -> FileResponse:
    return _file(cid, lib, "thumb_rel_path", "image/jpeg", "No thumbnail yet.")


@router.get("/clips/{cid}/captions", summary="Captions as SRT (default) or WebVTT (?format=vtt, for <track>)")
def captions(cid: str, lib: Annotated[Library, Depends(deps.library)], format: Annotated[Literal["srt", "vtt"], Query()] = "srt") -> Response:  # noqa: A002
    if format == "srt":
        return _file(cid, lib, "captions_rel_path", "application/x-subrip", "No captions for this clip.")
    with read_session() as s:
        rel = svc.get_clip(s, cid).captions_rel_path
    if not rel or not lib.abs(rel).exists():
        raise NotFound("No captions for this clip.", code="FILE_NOT_READY")
    srt = lib.abs(rel).read_text()
    vtt = "WEBVTT\n\n" + re.sub(r"(\d\d:\d\d:\d\d),(\d\d\d)", r"\1.\2", srt)
    return Response(vtt, media_type="text/vtt", headers={"Cache-Control": "private, max-age=0", "Cross-Origin-Resource-Policy": "same-site"})
