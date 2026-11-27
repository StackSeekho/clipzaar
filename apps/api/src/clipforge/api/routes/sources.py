from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse

from clipforge.api import deps
from clipforge.api.schemas import ErrorInfo, InspectYouTubeIn, YouTubeInspectOut
from clipforge.config import Settings
from clipforge.core.errors import NotFound
from clipforge.services import youtube_sources
from clipforge.storage.library import Library

router = APIRouter(tags=["sources"])


@router.post(
    "/sources/youtube/inspect",
    response_model=YouTubeInspectOut,
    summary="Validate a YouTube URL and read its metadata (no download)",
    description=(
        "Runs `yt-dlp --dump-single-json --skip-download`. Returns title, channel, duration, thumbnail, live status and "
        "the quality that would be downloaded, plus `eligible` and, if not eligible, why (private, members-only, age-restricted, "
        "DRM, live now, too long…). Unreadable videos fail with the same codes as an error response."
    ),
)
def inspect_youtube(body: InspectYouTubeIn, settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> YouTubeInspectOut:
    info = youtube_sources.inspect(body.url, settings, lib, fresh=True)
    has_thumb = youtube_sources.thumb_cache_path(lib, info.video_id).exists()
    return YouTubeInspectOut(
        video_id=info.video_id,
        url=info.url,
        title=info.title,
        channel=info.channel,
        channel_url=info.channel_url,
        duration_ms=info.duration_ms,
        upload_date=info.upload_date,
        live_status=info.live_status,
        availability=info.availability,
        age_limit=info.age_limit,
        view_count=info.view_count,
        chapters=info.chapters,
        description=info.description,
        thumbnail_url=f"/api/sources/youtube/{info.video_id}/thumbnail" if has_thumb else None,
        format_label=info.format_label,
        width=info.width,
        height=info.height,
        fps=info.fps,
        estimated_bytes=info.estimated_bytes,
        eligible=info.eligible,
        ineligible=ErrorInfo(code=info.ineligible_code, message=info.ineligible_message or "") if not info.eligible and info.ineligible_code else None,
        warnings=info.warnings,
        duplicate_of=youtube_sources.duplicate_of(info.video_id),
    )


@router.get("/sources/youtube/{video_id}/thumbnail", summary="YouTube thumbnail fetched during inspection, served locally", response_class=FileResponse)
def youtube_thumbnail(video_id: str, lib: Annotated[Library, Depends(deps.library)]) -> FileResponse:
    try:
        path = youtube_sources.thumb_cache_path(lib, video_id)
    except ValueError:
        raise NotFound("Thumbnail not found.") from None
    if not path.exists():
        raise NotFound("Thumbnail not found.")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400", "Cross-Origin-Resource-Policy": "same-site"})
