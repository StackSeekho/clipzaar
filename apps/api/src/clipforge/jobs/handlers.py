"""Job handlers. Phase 2 has one pipeline: `ingest_upload`.

    preparing  · ingest      move the upload into the project's source folder
    preparing  · probe       ffprobe metadata extraction + validation
    processing · thumbnails  poster frame + evenly spaced thumbnail strip

Every step is idempotent so a retried or reclaimed job can safely run again.
"""

from __future__ import annotations

import hashlib
import mimetypes
from pathlib import Path
from typing import Any

from sqlalchemy import delete, select

from clipforge.core.errors import UnsupportedMedia
from clipforge.core.util import new_id, now_ms
from clipforge.db.models import MediaAsset, Project, Upload
from clipforge.db.session import read_session, write_session
from clipforge.jobs.worker import Handler, JobContext
from clipforge.media import ffmpeg
from clipforge.media.probe import probe, validate
from clipforge.storage.library import atomic_move

PIPELINE: list[tuple[str, str]] = [("ingest", "Import"), ("probe", "Extract metadata"), ("thumbnails", "Thumbnails")]


def _sha256(path: Path, chunk: int = 4 * 1024 * 1024) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def ingest_upload(ctx: JobContext) -> dict[str, Any]:
    settings, lib = ctx.settings, ctx.library
    project_id = ctx.job.project_id
    assert project_id, "ingest_upload requires a project"

    # 1 · ingest ------------------------------------------------------------------
    ctx.stage("ingest", "Importing source file", progress=0.02)
    with read_session() as s:
        project = s.get(Project, project_id)
        if project is None or project.deleted_at:
            raise UnsupportedMedia("The project was deleted.", code="PROJECT_DELETED")
        upload = s.get(Upload, project.upload_id) if project.upload_id else None
        source = s.execute(select(MediaAsset).where(MediaAsset.project_id == project_id, MediaAsset.kind == "source")).scalar_one_or_none()

    if source is None:
        if upload is None:
            raise UnsupportedMedia("The uploaded file for this project no longer exists.", code="SOURCE_MISSING")
        ext = Path(upload.rel_path).suffix.lower()
        dst = lib.source_dir(project_id) / f"source{ext}"
        src = lib.abs(upload.rel_path)
        if src.exists():
            atomic_move(src, dst)
        if not dst.exists():
            raise UnsupportedMedia("The uploaded file is missing from the library (was it deleted?).", code="SOURCE_MISSING")
        with write_session() as s:
            s.add(
                MediaAsset(
                    id=new_id("ast"),
                    project_id=project_id,
                    kind="source",
                    rel_path=lib.rel(dst),
                    mime=mimetypes.guess_type(dst.name)[0] or "video/mp4",
                    size_bytes=dst.stat().st_size,
                    sha256=upload.sha256,
                    created_at=now_ms(),
                )
            )
            up = s.get(Upload, upload.id)
            if up:
                up.rel_path = lib.rel(dst)
                up.status = "consumed"
        source_path = dst
    else:
        source_path = lib.abs(source.rel_path)
        if not source_path.exists():
            raise UnsupportedMedia("The source video is missing from the library.", code="SOURCE_MISSING")
    ctx.progress(0.1, "Source imported", force=True)

    # 2 · probe -------------------------------------------------------------------
    ctx.stage("probe", "Reading streams with ffprobe", progress=0.12)
    info = probe(source_path, ffprobe_bin=settings.ffprobe_bin, timeout_s=settings.probe_timeout_s)
    warnings = validate(info, min_duration_s=settings.min_duration_s, max_duration_s=settings.max_duration_s, max_dimension=settings.max_dimension)
    with write_session() as s:
        p = s.get(Project, project_id)
        assert p is not None
        p.media = info.to_dict()
        p.duration_ms = info.duration_ms
        p.width, p.height = info.video.width, info.video.height
        p.fps = info.video.fps
        p.has_audio = info.has_audio
        p.size_bytes = info.size_bytes
        p.warnings = warnings
        p.updated_at = now_ms()
    for w in warnings:
        ctx.log(f"warning: {w}")
    ctx.progress(0.25, f"{info.video.width}×{info.video.height} · {info.video.fps:g} fps · {info.duration_ms / 1000:.1f}s", force=True)

    # 3 · thumbnails -------------------------------------------------------------
    ctx.stage("thumbnails", "Generating thumbnails", status="processing", progress=0.3)
    thumbs_dir = lib.thumbs_dir(project_id)
    times = ffmpeg.thumbnail_times(info.duration_ms, settings.thumbnail_count)
    frames: list[tuple[str, Path, int, int]] = [("poster", thumbs_dir / "poster.jpg", ffmpeg.poster_time(info.duration_ms), settings.poster_width)]
    frames += [("thumbnail", thumbs_dir / f"thumb_{i:02d}.jpg", t, settings.thumbnail_width) for i, t in enumerate(times)]

    produced: list[MediaAsset] = []
    for i, (kind, path, t_ms, width) in enumerate(frames):
        ctx.check_cancelled()
        ffmpeg.extract_frame(settings.ffmpeg_bin, source_path, path, t_ms, width, is_cancelled=ctx.is_cancelled)
        w, h = _jpeg_size(path)
        produced.append(
            MediaAsset(id=new_id("ast"), project_id=project_id, kind=kind, rel_path=lib.rel(path), mime="image/jpeg", size_bytes=path.stat().st_size, width=w, height=h, t_ms=t_ms, created_at=now_ms())
        )
        ctx.progress(0.3 + 0.68 * (i + 1) / len(frames), f"Thumbnail {i + 1} of {len(frames)}")

    with write_session() as s:
        # Replace thumbnails from earlier attempts.
        s.execute(delete(MediaAsset).where(MediaAsset.project_id == project_id, MediaAsset.kind.in_(("poster", "thumbnail"))))
        s.add_all(produced)

    return {
        "duration_ms": info.duration_ms,
        "width": info.video.width,
        "height": info.video.height,
        "fps": info.video.fps,
        "has_audio": info.has_audio,
        "thumbnails": len(produced),
        "warnings": warnings,
    }


def _jpeg_size(path: Path) -> tuple[int | None, int | None]:
    """Read width/height from a JPEG SOF marker without an imaging library."""
    data = path.read_bytes()
    i = 2
    while i + 9 < len(data):
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker in (0xC0, 0xC1, 0xC2):
            return int.from_bytes(data[i + 7 : i + 9], "big"), int.from_bytes(data[i + 5 : i + 7], "big")
        i += 2 + int.from_bytes(data[i + 2 : i + 4], "big")
    return None, None


HANDLERS: dict[str, Handler] = {"ingest_upload": ingest_upload}
