"""The rolling video buffer = the recording's complete segments on disk.

Only segments FFmpeg has *finished* (listed in its CSV and present on disk, not evicted)
are ever used. A clip or transcript chunk must sit inside one contiguous run of
segments: never across a reconnect gap, never over a missing or evicted segment.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from sqlalchemy import select

from clipforge.db.models import RecordingSegment
from clipforge.db.session import read_session
from clipforge.storage.library import Library

GAP_TOLERANCE_MS = 120


@dataclass(frozen=True)
class Seg:
    idx: int
    path: Path
    start_ms: int
    end_ms: int
    discontinuity: bool


def complete_segments(lib: Library, recording_id: str) -> list[Seg]:
    with read_session() as s:
        rows = s.execute(select(RecordingSegment).where(RecordingSegment.recording_id == recording_id, RecordingSegment.evicted.is_(False)).order_by(RecordingSegment.idx)).scalars().all()
    out: list[Seg] = []
    for r in rows:
        p = lib.abs(r.rel_path)
        if p.exists():
            out.append(Seg(r.idx, p, r.start_ms, r.start_ms + r.duration_ms, r.discontinuity))
    return out


def live_edge_ms(segs: list[Seg]) -> int:
    return segs[-1].end_ms if segs else 0


def covering(segs: list[Seg], start_ms: int, end_ms: int) -> list[Seg] | None:
    """Contiguous, complete segments covering [start, end], or None if any part is missing."""
    if start_ms >= end_ms:
        return None
    chosen = [x for x in segs if x.end_ms > start_ms and x.start_ms < end_ms]
    if not chosen or chosen[0].start_ms > start_ms + GAP_TOLERANCE_MS or chosen[-1].end_ms < end_ms - GAP_TOLERANCE_MS:
        return None
    for a, b in zip(chosen, chosen[1:], strict=False):
        if b.idx != a.idx + 1 or abs(b.start_ms - a.end_ms) > GAP_TOLERANCE_MS or b.discontinuity:
            return None  # gap, missing segment, or a reconnect inside the range
    return chosen


def contiguous_end(segs: list[Seg], start_ms: int) -> int:
    """How far audio is continuous from start_ms (stops at a reconnect/gap)."""
    run = [x for x in segs if x.end_ms > start_ms]
    if not run:
        return start_ms
    end = run[0].end_ms
    for a, b in zip(run, run[1:], strict=False):
        if b.idx != a.idx + 1 or abs(b.start_ms - a.end_ms) > GAP_TOLERANCE_MS or b.discontinuity:
            break
        end = b.end_ms
    return end


def write_concat(segs: list[Seg], dest: Path) -> None:
    lines = ["ffconcat version 1.0"] + ["file '" + str(x.path).replace("'", "'\\''") + "'" for x in segs]
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text("\n".join(lines) + "\n")
