"""Rolling audio buffer: decode a time range of the segment buffer to 16 kHz mono PCM.

Audio is streamed from FFmpeg straight into memory (no temp WAV files on disk); a 30 s
chunk is ~1.9 MB of float32. Energy (RMS dBFS per 500 ms) is computed from the same buffer.
"""

from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path

import numpy as np

from clipforge.core.errors import ToolFailed
from clipforge.live_ai.buffer import Seg, write_concat

SR = 16000


def decode_range(ffmpeg_bin: str, segs: list[Seg], start_ms: int, end_ms: int, tmp_dir: Path) -> np.ndarray:
    tmp_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", suffix=".ffconcat", dir=tmp_dir, delete=False) as f:
        listing = Path(f.name)
    try:
        write_concat(segs, listing)
        offset = max(0, start_ms - segs[0].start_ms) / 1000
        dur = (end_ms - start_ms) / 1000
        args = [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(listing),
            "-ss",
            f"{offset:.3f}",
            "-t",
            f"{dur:.3f}",
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(SR),
            "-f",
            "f32le",
            "-",
        ]
        proc = subprocess.run(args, capture_output=True, timeout=max(30, dur * 2), check=False)
    finally:
        listing.unlink(missing_ok=True)
    if proc.returncode != 0:
        raise ToolFailed("Couldn't read audio from the recording buffer.", code="AUDIO_DECODE_FAILED", details={"stderr": proc.stderr.decode(errors="replace")[-500:]})
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def energy_db(audio: np.ndarray, step_ms: int = 500) -> list[float]:
    n = int(SR * step_ms / 1000)
    if audio.size < n:
        return []
    frames = audio[: audio.size - audio.size % n].reshape(-1, n)
    rms = np.sqrt(np.mean(np.square(frames, dtype=np.float64), axis=1))
    return [round(float(20 * np.log10(max(r, 1e-6))), 1) for r in rms]
