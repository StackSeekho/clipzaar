"""Job handlers. Every source type gets its media into `projects/<id>/source/`, then
runs the same analysis stages:

    ingest_upload    preparing · ingest    move the upload into the project
    import_youtube   preparing · download  yt-dlp download (resumable)
    ──────────────── shared ─────────────────────────────────────────────
                     preparing · probe       ffprobe metadata extraction + validation
                     processing · thumbnails poster frame + thumbnail strip

Every step is idempotent so a retried or reclaimed job can safely run again.
"""

from __future__ import annotations

import hashlib
import mimetypes
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import delete, select

from clipforge.core.errors import DiskLow, UnsupportedMedia
from clipforge.core.util import new_id, now_ms
from clipforge.db.models import MediaAsset, Project, Upload
from clipforge.db.session import read_session, write_session
from clipforge.jobs.worker import Handler, JobContext
from clipforge.media import ffmpeg, youtube
from clipforge.media.probe import probe, validate
from clipforge.storage.library import atomic_move, remove_tree


@dataclass(frozen=True)
class StageSpec:
    key: str
    label: str
    lo: float  # share of overall job progress
    hi: float


PIPELINES: dict[str, list[StageSpec]] = {
    "ingest_upload": [StageSpec("ingest", "Import", 0.0, 0.12), StageSpec("probe", "Extract metadata", 0.12, 0.3), StageSpec("thumbnails", "Thumbnails", 0.3, 1.0)],
    "import_youtube": [StageSpec("download", "Download", 0.0, 0.75), StageSpec("probe", "Extract metadata", 0.75, 0.82), StageSpec("thumbnails", "Thumbnails", 0.82, 1.0)],
    "ingest_recording": [StageSpec("ingest", "Import recording", 0.0, 0.12), StageSpec("probe", "Extract metadata", 0.12, 0.3), StageSpec("thumbnails", "Thumbnails", 0.3, 1.0)],
}


def _sha256(path: Path, chunk: int = 4 * 1024 * 1024) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def _load(project_id: str) -> tuple[Project, MediaAsset | None]:
    with read_session() as s:
        project = s.get(Project, project_id)
        if project is None or project.deleted_at:
            raise UnsupportedMedia("The project was deleted.", code="PROJECT_DELETED")
        source = s.execute(select(MediaAsset).where(MediaAsset.project_id == project_id, MediaAsset.kind == "source")).scalar_one_or_none()
        return project, source


def _register_source(project_id: str, path: Path, sha256: str | None, ctx: JobContext) -> None:
    with write_session() as s:
        s.add(
            MediaAsset(
                id=new_id("ast"),
                project_id=project_id,
                kind="source",
                rel_path=ctx.library.rel(path),
                mime=mimetypes.guess_type(path.name)[0] or "video/mp4",
                size_bytes=path.stat().st_size,
                sha256=sha256,
                created_at=now_ms(),
            )
        )


def _existing_source(ctx: JobContext, source: MediaAsset | None) -> Path | None:
    if source is None:
        return None
    path = ctx.library.abs(source.rel_path)
    if not path.exists():
        raise UnsupportedMedia("The source video is missing from the library.", code="SOURCE_MISSING")
    return path


# -- source stages ----------------------------------------------------------------


def ingest_upload(ctx: JobContext) -> dict[str, Any]:
    lib = ctx.library
    project_id = ctx.job.project_id
    assert project_id, "ingest_upload requires a project"
    stages = PIPELINES["ingest_upload"]

    ctx.stage("ingest", "Importing source file", progress=0.02)
    project, source = _load(project_id)
    source_path = _existing_source(ctx, source)
    if source_path is None:
        with read_session() as s:
            upload = s.get(Upload, project.upload_id) if project.upload_id else None
        if upload is None:
            raise UnsupportedMedia("The uploaded file for this project no longer exists.", code="SOURCE_MISSING")
        dst = lib.source_dir(project_id) / f"source{Path(upload.rel_path).suffix.lower()}"
        src = lib.abs(upload.rel_path)
        if src.exists():
            atomic_move(src, dst)
        if not dst.exists():
            raise UnsupportedMedia("The uploaded file is missing from the library (was it deleted?).", code="SOURCE_MISSING")
        _register_source(project_id, dst, upload.sha256, ctx)
        with write_session() as s:
            up = s.get(Upload, upload.id)
            if up:
                up.rel_path, up.status = lib.rel(dst), "consumed"
        source_path = dst
    ctx.progress(stages[0].hi - 0.02, "Source imported", force=True)
    return analyze(ctx, project_id, source_path, stages[1], stages[2])


def import_youtube(ctx: JobContext) -> dict[str, Any]:
    settings, lib = ctx.settings, ctx.library
    project_id = ctx.job.project_id
    assert project_id, "import_youtube requires a project"
    stages = PIPELINES["import_youtube"]
    dl = stages[0]

    project, source = _load(project_id)
    meta = project.source_meta or {}
    label = meta.get("format_label") or "video"
    ctx.stage("download", f"Connecting to YouTube ({label})", progress=0.01)

    source_path = _existing_source(ctx, source)
    if source_path is None:
        estimated = meta.get("estimated_bytes")
        if estimated:
            try:
                lib.ensure_free(int(estimated * 1.15), settings.min_free_bytes)
            except DiskLow as e:
                raise DiskLow(e.message, details=e.details, retryable=False) from None
        work = lib.project_dir(project_id) / "download"  # kept across attempts so yt-dlp can resume .part files

        def on_progress(frac: float, p: youtube.DownloadProgress) -> None:
            if p.phase == "merging":
                msg = "Merging video and audio"
            else:
                done = _mb(p.downloaded)
                total = f" of {_mb(p.total)}" if p.total else ""
                speed = f" · {_mb(p.speed)}/s" if p.speed else ""
                eta = f" · {_eta(p.eta)} left" if p.eta else ""
                part = f" · stream {p.stream}/{p.streams}" if p.streams > 1 else ""
                msg = f"Downloading {label} · {done}{total}{speed}{eta}{part}"
            ctx.progress(dl.lo + (dl.hi - dl.lo - 0.03) * frac, msg)

        downloaded = youtube.download(
            project.source_url or "",
            work,
            cmd=_ytdlp_cmd(ctx),
            estimated_bytes=estimated,
            streams=int(meta.get("streams") or 2),
            on_progress=on_progress,
            is_cancelled=ctx.is_cancelled,
            timeout_s=settings.youtube_download_timeout_s,
            stall_s=settings.youtube_stall_s,
        )
        ctx.progress(dl.hi - 0.02, "Verifying download", force=True)
        dst = lib.source_dir(project_id) / f"source{downloaded.suffix.lower()}"
        atomic_move(downloaded, dst)
        _register_source(project_id, dst, _sha256(dst), ctx)
        remove_tree(work)
        source_path = dst
    ctx.progress(dl.hi, "Download complete", force=True)
    return analyze(ctx, project_id, source_path, stages[1], stages[2])


def _ytdlp_cmd(ctx: JobContext) -> list[str]:
    s = ctx.settings
    return youtube.base_command(s.ytdlp_cmd, s.ytdlp_js_runtime, s.ffmpeg_bin)


def _mb(n: float | int | None) -> str:
    n = float(n or 0)
    return f"{n / 1024**3:.2f} GB" if n >= 1024**3 else f"{n / 1024**2:.1f} MB"


def _eta(seconds: float | None) -> str:
    s = int(seconds or 0)
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"


# -- shared analysis ------------------------------------------------------------------


def analyze(ctx: JobContext, project_id: str, source_path: Path, probe_stage: StageSpec, thumb_stage: StageSpec) -> dict[str, Any]:
    settings, lib = ctx.settings, ctx.library

    ctx.stage("probe", "Reading streams with ffprobe", progress=probe_stage.lo)
    info = probe(source_path, ffprobe_bin=settings.ffprobe_bin, timeout_s=settings.probe_timeout_s)
    warnings = validate(info, min_duration_s=settings.min_duration_s, max_duration_s=settings.max_duration_s, max_dimension=settings.max_dimension)
    with write_session() as s:
        p = s.get(Project, project_id)
        assert p is not None
        source_warnings = [w for w in (p.warnings or []) if w.split(":")[0] in ("RECORDED_LIVESTREAM", "UNLISTED", "UNKNOWN_DURATION")]
        p.media = info.to_dict()
        p.duration_ms = info.duration_ms
        p.width, p.height = info.video.width, info.video.height
        p.fps = info.video.fps
        p.has_audio = info.has_audio
        p.size_bytes = info.size_bytes
        p.warnings = source_warnings + warnings
        p.updated_at = now_ms()
    for w in warnings:
        ctx.log(f"warning: {w}")
    ctx.progress(probe_stage.hi - 0.01, f"{info.video.width}×{info.video.height} · {info.video.fps:g} fps · {info.duration_ms / 1000:.1f}s", force=True)

    ctx.stage("thumbnails", "Generating thumbnails", status="processing", progress=thumb_stage.lo)
    thumbs_dir = lib.thumbs_dir(project_id)
    times = ffmpeg.thumbnail_times(info.duration_ms, settings.thumbnail_count)
    frames: list[tuple[str, Path, int, int]] = [("poster", thumbs_dir / "poster.jpg", ffmpeg.poster_time(info.duration_ms), settings.poster_width)]
    frames += [("thumbnail", thumbs_dir / f"thumb_{i:02d}.jpg", t, settings.thumbnail_width) for i, t in enumerate(times)]

    produced: list[MediaAsset] = []
    span = thumb_stage.hi - thumb_stage.lo - 0.02
    for i, (kind, path, t_ms, width) in enumerate(frames):
        ctx.check_cancelled()
        ffmpeg.extract_frame(settings.ffmpeg_bin, source_path, path, t_ms, width, is_cancelled=ctx.is_cancelled)
        w, h = _jpeg_size(path)
        produced.append(
            MediaAsset(id=new_id("ast"), project_id=project_id, kind=kind, rel_path=lib.rel(path), mime="image/jpeg", size_bytes=path.stat().st_size, width=w, height=h, t_ms=t_ms, created_at=now_ms())
        )
        ctx.progress(thumb_stage.lo + span * (i + 1) / len(frames), f"Thumbnail {i + 1} of {len(frames)}")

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


def live_record(ctx: JobContext) -> dict[str, Any]:
    from clipforge.core.errors import ClipForgeError, JobSuspended
    from clipforge.db.models import Recording
    from clipforge.live.recorder import Recorder, update_recording

    rid = ctx.job.payload["recording_id"]
    try:
        return Recorder(ctx, rid).run()
    except JobSuspended:
        raise
    except Exception as e:
        with read_session() as s:
            rec = s.get(Recording, rid)
            done = rec is not None and rec.status in ("completed", "cancelled")
        if not done:
            code = e.code if isinstance(e, ClipForgeError) else "INTERNAL"
            message = e.message if isinstance(e, ClipForgeError) else f"Unexpected error: {e!r}"
            update_recording(rid, status="failed", last_error_code=code, last_error=message, recorder_pid=None)
        raise


def ingest_recording(ctx: JobContext) -> dict[str, Any]:
    """A finished live recording → project source, then the shared analysis stages."""
    from clipforge.db.models import Recording

    lib = ctx.library
    project_id = ctx.job.project_id
    assert project_id, "ingest_recording requires a project"
    stages = PIPELINES["ingest_recording"]
    ctx.stage("ingest", "Importing the recording", progress=0.02)
    _, source = _load(project_id)
    source_path = _existing_source(ctx, source)
    if source_path is None:
        with read_session() as s:
            rec = s.get(Recording, ctx.job.payload["recording_id"])
        if rec is None or not rec.final_rel_path:
            raise UnsupportedMedia("The recording file no longer exists.", code="SOURCE_MISSING")
        src = lib.abs(rec.final_rel_path)
        dst = lib.source_dir(project_id) / f"source{src.suffix.lower()}"
        if src.exists():
            atomic_move(src, dst)
        if not dst.exists():
            raise UnsupportedMedia("The recording file is missing from the library.", code="SOURCE_MISSING")
        _register_source(project_id, dst, _sha256(dst), ctx)
        with write_session() as s:
            r = s.get(Recording, rec.id)
            if r:
                r.final_rel_path = lib.rel(dst)  # the recording now points at the project's copy
        source_path = dst
    ctx.progress(stages[0].hi - 0.02, "Recording imported", force=True)
    return analyze(ctx, project_id, source_path, stages[1], stages[2])


def live_ai(ctx: JobContext) -> dict[str, Any]:
    """Live clip detection alongside a recording (Phase 4B). See live_ai/session.py."""
    from clipforge.core.errors import ClipForgeError, JobCancelled, JobSuspended
    from clipforge.live_ai.session import LiveAISession, update_state

    rid = ctx.job.payload["recording_id"]
    try:
        return LiveAISession(ctx, rid).run()
    except (JobSuspended, JobCancelled):
        raise
    except Exception as e:
        message = e.message if isinstance(e, ClipForgeError) else f"Unexpected error: {e!r}"
        update_state(rid, status="failed", error=message)
        raise


def render_clip(ctx: JobContext) -> dict[str, Any]:
    from clipforge.live_ai.render import render_clip as run

    return run(ctx)


HANDLERS: dict[str, Handler] = {
    "ingest_upload": ingest_upload,
    "import_youtube": import_youtube,
    "live_record": live_record,
    "ingest_recording": ingest_recording,
    "live_ai": live_ai,
    "render_clip": render_clip,
}
