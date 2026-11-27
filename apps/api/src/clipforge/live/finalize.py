"""Turn a recording's segments into one MP4, then (optionally) a project + processing job.

Idempotent: re-running after a crash during finalization simply rebuilds the MP4.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

from sqlalchemy import select

from clipforge.core.errors import ClipForgeError
from clipforge.core.util import now_ms
from clipforge.db.models import Recording, RecordingSegment
from clipforge.db.session import read_session, write_session
from clipforge.jobs import queue
from clipforge.jobs.worker import JobContext
from clipforge.live.sources import SourceError
from clipforge.media import ffmpeg
from clipforge.media.probe import probe

log = logging.getLogger(__name__)


def _concat_list(paths: list[Path], dest: Path) -> None:
    lines = ["ffconcat version 1.0"]
    for p in paths:
        lines.append("file '" + str(p).replace("'", "'\\''") + "'")
    dest.write_text("\n".join(lines) + "\n")


def finalize(ctx: JobContext, recording_id: str) -> dict[str, Any]:
    s, lib = ctx.settings, ctx.library
    with read_session() as db:
        rec = db.get(Recording, recording_id)
        assert rec is not None
        segs = db.execute(select(RecordingSegment).where(RecordingSegment.recording_id == recording_id).order_by(RecordingSegment.idx)).scalars().all()
    rec_dir = lib.abs(rec.rel_dir)
    live = [x for x in segs if not x.evicted and lib.abs(x.rel_path).exists()]
    evicted_ms = 0
    if rec.retain_mode == "buffer" and live:
        # Rolling buffer: the MP4 is the last `bufferS` (older segments a pending clip still
        # needs stay on disk for that clip but aren't part of the file).
        from clipforge.live_ai.config import LiveAIConfig

        window = LiveAIConfig.build(s.live_ai_defaults, rec.ai_config).bufferS * 1000
        end = live[-1].start_ms + live[-1].duration_ms
        live = [x for x in live if x.start_ms + x.duration_ms > end - window]
        evicted_ms = live[0].start_ms
    paths = [lib.abs(x.rel_path) for x in live]

    if not paths:
        _set(
            recording_id,
            status="failed" if rec.stop_reason != "user" else "cancelled",
            last_error_code=rec.last_error_code or "NO_MEDIA",
            last_error=rec.last_error or "No media was received from the source.",
        )
        if rec.stop_reason == "user":
            return {"recording_id": recording_id, "segments": 0, "status": "cancelled"}
        raise SourceError(rec.last_error or "No media was received from the source.", code=rec.last_error_code or "NO_MEDIA")

    _report(ctx, 0.93, f"Joining {len(paths)} segments into one file")
    concat = rec_dir / "segments.ffconcat"
    _concat_list(paths, concat)
    out = rec_dir / "recording.mp4"
    tmp = rec_dir / "recording.partial.mp4"
    base = [s.ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", str(concat), "-map", "0:v:0?", "-map", "0:a:0?"]
    timeout = max(600, len(paths) * 10)
    try:
        ffmpeg.run([*base, "-c", "copy", "-fflags", "+genpts", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", str(tmp)], timeout_s=timeout)
        method = "copy"
    except ClipForgeError as e:
        # Rare: codec parameters changed mid-stream (e.g. after a reconnect). Re-encode to unify.
        log.warning("stream-copy join failed for %s (%s); re-encoding", recording_id, e.message)
        _report(ctx, 0.94, "Re-encoding to join segments with different formats")
        ffmpeg.run([*base, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(tmp)], timeout_s=timeout * 20)
        method = "reencode"
    os.replace(tmp, out)
    info = probe(out, ffprobe_bin=s.ffprobe_bin, timeout_s=s.probe_timeout_s)
    concat.unlink(missing_ok=True)

    warnings = list(rec.warnings or [])
    if rec.reconnects:
        warnings.append(f"RECONNECTED: The stream was interrupted {rec.reconnects} time(s); the recording has gaps at those points.")
    if method == "reencode":
        warnings.append("REENCODED: Segments had different formats and were re-encoded when joined.")
    if rec.stop_reason == "connection_lost":
        warnings.append("CONNECTION_LOST: The source stopped responding; everything received until then was saved.")
    if rec.stop_reason == "max_duration":
        warnings.append("MAX_DURATION: Recording stopped at the maximum duration.")
    if evicted_ms > 0:
        warnings.append(
            f"RING_BUFFER: Rolling buffer — only the last {(rec.duration_ms - evicted_ms) // 60000 or 1} min were kept; the first {evicted_ms // 60000} min were discarded while recording."
        )
    if rec.stop_reason == "disk_low":
        warnings.append("DISK_LOW: Recording stopped because the disk is nearly full.")

    _set(
        recording_id,
        status="completed",
        final_rel_path=lib.rel(out),
        media=info.to_dict(),
        duration_ms=info.duration_ms,
        size_bytes=out.stat().st_size,
        warnings=list(dict.fromkeys(warnings)),
        stopped_at=rec.stopped_at or now_ms(),
    )
    ctx.log(f"Recording saved: {info.duration_ms / 1000:.1f}s, {out.stat().st_size / 1024**2:.1f} MB ({method})")
    # Segments go now unless live AI still needs them (it cleans up when it finishes)
    # or a pending clip pins them (cleaned up once it's rendered or discarded).
    from clipforge.live.retention import cleanup_segments

    cleanup_segments(s, lib, recording_id)

    project_id = None
    if rec.auto_convert:
        from clipforge.services.recordings import convert_recording

        with write_session() as db:
            r = db.get(Recording, recording_id)
            assert r is not None
            if not r.project_id:
                project_id = convert_recording(db, s, r, name=None).id
        if project_id:
            ctx.log(f"Created project {project_id} from the recording")
    _report(ctx, 1.0, "Recording complete")
    return {"recording_id": recording_id, "duration_ms": info.duration_ms, "size_bytes": out.stat().st_size, "join": method, "project_id": project_id}


def _set(recording_id: str, **fields: Any) -> None:
    with write_session() as db:
        r = db.get(Recording, recording_id)
        if r:
            for k, v in fields.items():
                setattr(r, k, v)
            r.updated_at = now_ms()


def _report(ctx: JobContext, progress: float, message: str) -> None:
    try:
        queue.report(ctx.job.id, ctx.worker_id, progress=progress, message=message)
    except queue.LeaseLost:
        raise
