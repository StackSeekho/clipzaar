"""FFmpeg subprocess runner and thumbnail generation.

Subprocesses always get an argument list (never a shell), run in their own process
group so cancellation can kill the whole tree, and keep a tail of stderr for errors.
"""

from __future__ import annotations

import os
import signal
import subprocess
import threading
from collections import deque
from collections.abc import Callable
from pathlib import Path

from clipforge.core.errors import JobCancelled, ToolFailed, ToolMissing

CancelCheck = Callable[[], bool]


def run(args: list[str], *, timeout_s: float, is_cancelled: CancelCheck | None = None, poll_s: float = 0.25) -> None:
    """Run a tool, killing its process group on timeout or cancellation."""
    try:
        proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=True)
    except FileNotFoundError as e:
        raise ToolMissing(f"{args[0]} was not found. Install FFmpeg with `brew install ffmpeg`.") from e

    tail: deque[str] = deque(maxlen=40)

    def _drain() -> None:
        assert proc.stderr is not None
        for line in iter(proc.stderr.readline, b""):
            tail.append(line.decode(errors="replace").rstrip())

    reader = threading.Thread(target=_drain, daemon=True)
    reader.start()
    waited = 0.0
    try:
        while True:
            try:
                proc.wait(timeout=poll_s)
                break
            except subprocess.TimeoutExpired:
                waited += poll_s
                if is_cancelled and is_cancelled():
                    _kill(proc)
                    raise JobCancelled("Cancelled by user") from None
                if waited >= timeout_s:
                    _kill(proc)
                    raise ToolFailed(f"{Path(args[0]).name} timed out after {int(timeout_s)}s", code="FFMPEG_TIMEOUT") from None
    finally:
        reader.join(timeout=2)

    if proc.returncode != 0:
        killed = proc.returncode < 0
        raise ToolFailed(
            f"{Path(args[0]).name} {'was killed by signal ' + str(-proc.returncode) if killed else 'exited with code ' + str(proc.returncode)}",
            code="FFMPEG_KILLED" if killed else "FFMPEG_FAILED",
            details={"stderr": "\n".join(tail)[-2000:]},
        )


def _kill(proc: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=5)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()


def thumbnail_times(duration_ms: int, count: int) -> list[int]:
    """Evenly spaced frame times, skipping the first/last 5% (black frames, credits)."""
    if count <= 0 or duration_ms <= 0:
        return []
    start, end = duration_ms * 0.05, duration_ms * 0.95
    if count == 1:
        return [int((start + end) / 2)]
    step = (end - start) / (count - 1)
    return [int(start + i * step) for i in range(count)]


def poster_time(duration_ms: int) -> int:
    return int(min(duration_ms * 0.1, max(0, duration_ms - 500)))


def extract_frame(
    ffmpeg_bin: str,
    src: Path,
    dst: Path,
    t_ms: int,
    width: int,
    *,
    is_cancelled: CancelCheck | None = None,
    timeout_s: float = 60,
) -> None:
    """Write one JPEG frame at t_ms, scaled to `width` (keeps aspect, even height).

    Input seeking (-ss before -i) is fast; ffmpeg auto-rotates using the display matrix.
    The `thumbnail` filter picks the most representative frame from a short window,
    which avoids blurry or black frames.
    """
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(dst.stem + ".partial.jpg")
    args = [
        ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-ss", f"{t_ms / 1000:.3f}", "-i", str(src),
        "-map", "0:v:0", "-an", "-sn", "-dn",
        "-vf", f"thumbnail=12,scale='min({width},iw)':-2:flags=lanczos",
        "-frames:v", "1", "-q:v", "3", "-f", "image2", str(tmp),
    ]  # fmt: skip
    run(args, timeout_s=timeout_s, is_cancelled=is_cancelled)
    if not tmp.exists() or tmp.stat().st_size == 0:
        # Seeking past the last keyframe of a short/odd file: retry from the start.
        args[args.index("-ss") + 1] = "0"
        run(args, timeout_s=timeout_s, is_cancelled=is_cancelled)
    if not tmp.exists() or tmp.stat().st_size == 0:
        raise ToolFailed("ffmpeg produced no thumbnail frame", code="THUMBNAIL_FAILED", retryable=False)
    os.replace(tmp, dst)


def tool_version(binary: str) -> str | None:
    try:
        out = subprocess.run([binary, "-hide_banner", "-version"], capture_output=True, timeout=10, check=False)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    first = out.stdout.decode(errors="replace").splitlines()[:1]
    return first[0] if first else None
