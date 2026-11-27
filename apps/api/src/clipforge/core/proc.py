"""Subprocess runner shared by ffmpeg and yt-dlp.

* argument lists only (never a shell)
* own process group, so cancel/timeout kills the whole tree (yt-dlp → ffmpeg merger)
* stdout lines streamed to a callback; stderr tail kept for error messages
* optional stall detection: no output for `stall_s` seconds → killed
"""

from __future__ import annotations

import os
import signal
import subprocess
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from clipforge.core.errors import JobCancelled, ToolFailed, ToolMissing


@dataclass
class ProcResult:
    returncode: int
    stdout_tail: list[str]
    stderr_tail: list[str]

    @property
    def stderr(self) -> str:
        return "\n".join(self.stderr_tail)


def run(
    args: list[str],
    *,
    timeout_s: float,
    is_cancelled: Callable[[], bool] | None = None,
    on_stdout: Callable[[str], None] | None = None,
    stall_s: float | None = None,
    env: dict[str, str] | None = None,
    poll_s: float = 0.25,
) -> ProcResult:
    try:
        proc = subprocess.Popen(
            args,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
            env={**os.environ, **(env or {})},
        )
    except FileNotFoundError as e:
        raise ToolMissing(f"{Path(args[0]).name} was not found.") from e

    out_tail: deque[str] = deque(maxlen=50)
    err_tail: deque[str] = deque(maxlen=60)
    last_output = [time.monotonic()]

    def _read(stream, tail: deque[str], callback: Callable[[str], None] | None) -> None:  # type: ignore[no-untyped-def]
        for raw in iter(stream.readline, b""):
            line = raw.decode(errors="replace").rstrip()
            last_output[0] = time.monotonic()
            tail.append(line)
            if callback:
                try:
                    callback(line)
                except Exception:  # noqa: BLE001 - a bad progress line must not kill the reader
                    pass

    readers = [
        threading.Thread(target=_read, args=(proc.stdout, out_tail, on_stdout), daemon=True),
        threading.Thread(target=_read, args=(proc.stderr, err_tail, None), daemon=True),
    ]
    for r in readers:
        r.start()

    started = time.monotonic()
    try:
        while True:
            try:
                proc.wait(timeout=poll_s)
                break
            except subprocess.TimeoutExpired:
                now = time.monotonic()
                if is_cancelled and is_cancelled():
                    kill(proc)
                    raise JobCancelled("Cancelled by user") from None
                if now - started >= timeout_s:
                    kill(proc)
                    raise ToolFailed(f"{Path(args[0]).name} timed out after {int(timeout_s)}s", code="PROCESS_TIMEOUT") from None
                if stall_s and now - last_output[0] >= stall_s:
                    kill(proc)
                    raise ToolFailed(f"No progress for {int(stall_s)}s — the connection seems to have stalled.", code="NETWORK_STALLED") from None
    finally:
        for r in readers:
            r.join(timeout=2)
    return ProcResult(proc.returncode, list(out_tail), list(err_tail))


def kill(proc: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=5)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
