"""The `render_clip` job: cut one clip from the recording and encode a shareable MP4.

Source priority:
  1. the complete segments covering the clip (works while the stream is still live), or
  2. the finished recording file (retain_mode=full, after finalization; same timeline).
If neither covers the whole range, the clip is marked `expired` — never rendered from a
partial or missing segment.

Output (in <library>/clips/<id>/): clip.mp4 (H.264/AAC, faststart, cropped to the
aspect, with soft mov_text captions), captions.srt, thumb.jpg.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

from clipforge.core.errors import ClipForgeError, JobCancelled
from clipforge.core.util import now_ms
from clipforge.db.models import Clip, Recording
from clipforge.db.session import read_session, write_session
from clipforge.jobs.worker import JobContext
from clipforge.live_ai.buffer import complete_segments, covering, write_concat
from clipforge.media import ffmpeg
from clipforge.media.probe import probe

log = logging.getLogger(__name__)
TARGETS = {"9:16": (1080, 1920), "1:1": (1080, 1080), "16:9": (1920, 1080)}


def clip_dir(lib: Any, clip_id: str) -> Path:
    return lib.safe(lib.root / "clips" / clip_id)


def srt(words: list[list[Any]], *, max_words: int = 7, max_ms: int = 2800) -> str:
    """Short caption lines from word timings (relative ms)."""
    lines: list[tuple[int, int, str]] = []
    cur: list[list[Any]] = []
    for w in words:
        if cur and (len(cur) >= max_words or w[2] - cur[0][1] > max_ms or w[1] - cur[-1][2] > 700):
            lines.append((cur[0][1], cur[-1][2], " ".join(x[0] for x in cur)))
            cur = []
        cur.append(w)
        if str(w[0]).endswith((".", "?", "!")):
            lines.append((cur[0][1], cur[-1][2], " ".join(x[0] for x in cur)))
            cur = []
    if cur:
        lines.append((cur[0][1], cur[-1][2], " ".join(x[0] for x in cur)))

    def ts(ms: int) -> str:
        ms = max(0, int(ms))
        return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"

    out = []
    for i, (a, b, text) in enumerate(lines, 1):
        out.append(f"{i}\n{ts(a)} --> {ts(max(b, a + 400))}\n{text}\n")
    return "\n".join(out)


def _set(clip_id: str, **fields: Any) -> None:
    with write_session() as s:
        c = s.get(Clip, clip_id)
        if c:
            for k, v in fields.items():
                setattr(c, k, v)
            c.updated_at = now_ms()


def render_clip(ctx: JobContext) -> dict[str, Any]:
    lib, st = ctx.library, ctx.settings
    clip_id = ctx.job.payload["clip_id"]
    with read_session() as s:
        clip = s.get(Clip, clip_id)
        rec = s.get(Recording, clip.recording_id) if clip and clip.recording_id else None
    if clip is None or rec is None:
        return {"status": "missing"}
    if clip.status in ("discarded", "expired"):
        return {"status": clip.status}
    _set(clip_id, status="rendering", render_job_id=ctx.job.id, error=None)
    ctx.stage("render", "Preparing the clip", status="processing", progress=0.02)

    tmp = ctx.tmp
    segs = complete_segments(lib, rec.id)
    cov = covering(segs, clip.start_ms, clip.end_ms)
    if cov is not None:
        listing = tmp / "input.ffconcat"
        write_concat(cov, listing)
        src_args = ["-f", "concat", "-safe", "0", "-i", str(listing)]
        offset = (clip.start_ms - cov[0].start_ms) / 1000
    elif rec.retain_mode == "full" and rec.final_rel_path and lib.abs(rec.final_rel_path).exists() and clip.end_ms <= rec.duration_ms + 250:
        src_args = ["-i", str(lib.abs(rec.final_rel_path))]
        offset = clip.start_ms / 1000
    else:
        _set(clip_id, status="expired", error="The video for this moment is no longer available (it left the rolling buffer or was deleted).")
        ctx.log("Clip expired: its source segments are gone")
        return {"status": "expired"}

    out_dir = clip_dir(lib, clip_id)
    out_dir.mkdir(parents=True, exist_ok=True)
    dur = (clip.end_ms - clip.start_ms) / 1000
    captions = out_dir / "captions.srt"
    captions.write_text(srt(clip.words or []) or "")
    has_captions = captions.stat().st_size > 0

    tw, th = TARGETS.get(clip.aspect, TARGETS["9:16"])
    ar = tw / th
    vf = f"crop='min(iw,ih*{ar:.6f})':'min(ih,iw/{ar:.6f})',scale='min({tw},iw)':-2:flags=lanczos,setsar=1,format=yuv420p"
    partial = out_dir / "clip.partial.mp4"
    args = [
        st.ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-ss", f"{offset:.3f}", *src_args, *(["-i", str(captions)] if has_captions else []),
        "-t", f"{dur:.3f}",
        "-map", "0:v:0", "-map", "0:a:0?", *(["-map", "1:0"] if has_captions else []),
        "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-profile:v", "high", "-r", "30",
        "-c:a", "aac", "-b:a", "128k", "-ac", "2",
        *(["-c:s", "mov_text", "-metadata:s:s:0", "language=eng"] if has_captions else []),
        "-movflags", "+faststart", "-f", "mp4", str(partial),
    ]  # fmt: skip
    ctx.progress(0.1, f"Encoding a {dur:.0f}s {clip.aspect} clip", force=True)
    try:
        ffmpeg.run(args, timeout_s=max(120, dur * 20), is_cancelled=ctx.is_cancelled)
    except JobCancelled:
        _set(clip_id, status="candidate")
        partial.unlink(missing_ok=True)
        raise
    except ClipForgeError as e:
        partial.unlink(missing_ok=True)
        if not e.retryable or ctx.job.attempts >= ctx.job.max_attempts:
            _set(clip_id, status="failed", error=e.message)
        raise
    ctx.check_cancelled()
    final = out_dir / "clip.mp4"
    os.replace(partial, final)
    info = probe(final, ffprobe_bin=st.ffprobe_bin, timeout_s=st.probe_timeout_s)
    ctx.progress(0.85, "Making a thumbnail", force=True)
    thumb = out_dir / "thumb.jpg"
    ffmpeg.extract_frame(st.ffmpeg_bin, final, thumb, min(1500, info.duration_ms // 2), 480, is_cancelled=ctx.is_cancelled)
    _set(
        clip_id,
        status="rendered",
        render_rel_path=lib.rel(final),
        thumb_rel_path=lib.rel(thumb),
        captions_rel_path=lib.rel(captions) if has_captions else None,
        size_bytes=final.stat().st_size,
        rendered_at=now_ms(),
        error=None,
    )
    ctx.log(f"Rendered clip “{clip.title}” ({info.duration_ms / 1000:.1f}s, {final.stat().st_size / 1024**2:.1f} MB)")
    from clipforge.live.retention import cleanup_segments

    cleanup_segments(st, lib, rec.id)
    ctx.progress(1.0, "Clip ready", force=True)
    return {"clip_id": clip_id, "duration_ms": info.duration_ms, "size_bytes": final.stat().st_size}
