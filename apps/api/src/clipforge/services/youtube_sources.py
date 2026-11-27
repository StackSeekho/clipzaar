"""YouTube source inspection with a short-lived cache, so "inspect → create project"
doesn't hit YouTube twice, and the thumbnail is fetched once and served locally
(the browser never loads images from YouTube directly)."""

from __future__ import annotations

import shutil
import threading
import time
from pathlib import Path

from sqlalchemy import select

from clipforge.config import Settings
from clipforge.db.models import Project
from clipforge.db.session import read_session
from clipforge.media import youtube
from clipforge.storage.library import Library

_cache: dict[str, tuple[float, youtube.Inspection]] = {}
_lock = threading.Lock()


def thumb_cache_path(lib: Library, video_id: str) -> Path:
    if not youtube.VIDEO_ID.match(video_id):
        raise ValueError("bad video id")
    return lib.root / "cache" / "youtube" / f"{video_id}.jpg"


def inspect(url: str, settings: Settings, lib: Library, *, fresh: bool = False) -> youtube.Inspection:
    video_id, _ = youtube.parse_url(url)
    now = time.monotonic()
    with _lock:
        hit = _cache.get(video_id)
    if hit and not fresh and now - hit[0] < settings.youtube_inspect_cache_s:
        return hit[1]
    cmd = youtube.base_command(settings.ytdlp_cmd, settings.ytdlp_js_runtime, settings.ffmpeg_bin)
    info = youtube.inspect(url, cmd=cmd, timeout_s=settings.youtube_inspect_timeout_s, max_duration_s=settings.max_duration_s)
    dest = thumb_cache_path(lib, info.video_id)
    if not dest.exists():
        # Best listed thumbnail first; hqdefault exists for virtually every video (old ones lack maxres).
        candidates = [u for u in (info.thumbnail_url, f"https://i.ytimg.com/vi/{info.video_id}/hqdefault.jpg") if u]
        for candidate in dict.fromkeys(candidates):
            if youtube.fetch_thumbnail(candidate, dest, ffmpeg_bin=settings.ffmpeg_bin):
                break
    with _lock:
        _cache[video_id] = (now, info)
        for k in [k for k, (t, _) in _cache.items() if now - t > settings.youtube_inspect_cache_s]:
            _cache.pop(k, None)
    return info


def duplicate_of(video_id: str) -> dict[str, str] | None:
    with read_session() as s:
        p = s.execute(select(Project).where(Project.source_type == "youtube", Project.external_id == video_id, Project.deleted_at.is_(None)).order_by(Project.created_at.desc())).scalars().first()
        return {"project_id": p.id, "name": p.name} if p else None


def copy_thumbnail(lib: Library, video_id: str, dest: Path) -> bool:
    src = thumb_cache_path(lib, video_id)
    if not src.exists():
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dest)
    return True


def clear_cache() -> None:
    with _lock:
        _cache.clear()
