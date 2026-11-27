"""Buffer retention: which recording segments may be deleted, and when.

* retain_mode="full"   — every segment is kept until the recording is finalized (and, if
  live AI runs, until it has finished); afterwards the joined MP4 is the source of truth.
* retain_mode="buffer" — a rolling buffer: while recording, segments older than
  `bufferS` behind the live edge are evicted, so disk use stays ~constant for any
  stream length. Never evicted: segments a candidate/rendering clip needs, and audio the
  live AI hasn't transcribed yet (it skips ahead when it lags, so this is bounded).
"""

from __future__ import annotations

import logging
from collections.abc import Callable

from sqlalchemy import select

from clipforge.config import Settings
from clipforge.db.models import Clip, LiveAIState, Recording, RecordingSegment
from clipforge.db.session import read_session, write_session
from clipforge.storage.library import Library

log = logging.getLogger(__name__)
PIN_STATUSES = ("candidate", "rendering")
TERMINAL = ("completed", "failed", "cancelled")


def pinned_ranges(recording_id: str) -> list[tuple[int, int]]:
    with read_session() as s:
        rows = s.execute(select(Clip.start_ms, Clip.end_ms).where(Clip.recording_id == recording_id, Clip.status.in_(PIN_STATUSES))).all()
    return [(int(a), int(b)) for a, b in rows]


def ai_active(recording_id: str) -> bool:
    with read_session() as s:
        rec = s.get(Recording, recording_id)
        st = s.get(LiveAIState, recording_id)
        return bool(rec and rec.ai_enabled and st and st.status not in ("done", "disabled", "failed"))


def _evict(lib: Library, recording_id: str, keep: Callable[[RecordingSegment], bool]) -> tuple[int, int]:
    freed = count = 0
    with write_session() as s:
        rows = s.execute(select(RecordingSegment).where(RecordingSegment.recording_id == recording_id, RecordingSegment.evicted.is_(False))).scalars().all()
        for seg in rows:
            if keep(seg):
                continue
            path = lib.abs(seg.rel_path)
            try:
                freed += path.stat().st_size
            except OSError:
                pass
            path.unlink(missing_ok=True)
            seg.evicted = True
            count += 1
    return count, freed


def evict_rolling(settings: Settings, lib: Library, rec: Recording, live_edge_ms: int) -> tuple[int, int]:
    """Called by the recorder while recording in buffer mode. Returns (segments, bytes) freed."""
    if rec.retain_mode != "buffer":
        return 0, 0
    from clipforge.live_ai.config import LiveAIConfig

    cfg = LiveAIConfig.build(settings.live_ai_defaults, rec.ai_config)
    cutoff = live_edge_ms - cfg.bufferS * 1000
    if cutoff <= 0:
        return 0, 0
    pins = pinned_ranges(rec.id)
    transcribed = None
    if rec.ai_enabled and settings.live_ai_enabled:
        with read_session() as s:
            st = s.get(LiveAIState, rec.id)
            transcribed = st.transcribed_until_ms if st and st.status not in ("done", "disabled", "failed") else None
        if transcribed is None and settings.live_ai_enabled:
            transcribed = 0 if _ai_pending(rec.id) else None

    def keep(seg: RecordingSegment) -> bool:
        end = seg.start_ms + seg.duration_ms
        if end > cutoff:
            return True
        if transcribed is not None and end > transcribed:
            return True  # live AI hasn't heard it yet
        return any(seg.start_ms < b and end > a for a, b in pins)

    count, freed = _evict(lib, rec.id, keep)
    if count:
        log.info("rolling buffer: evicted %d segment(s), %.1f MB from %s", count, freed / 1024**2, rec.id)
    return count, freed


def _ai_pending(recording_id: str) -> bool:
    """AI enabled but its job hasn't created state yet: hold everything until it starts."""
    with read_session() as s:
        return s.get(LiveAIState, recording_id) is None


def cleanup_segments(settings: Settings, lib: Library, recording_id: str) -> int:
    """After the recording is finalized and live AI is done: drop segments nothing needs.

    Full mode → the MP4 covers everything, so all segments go (unless keep_segments).
    Buffer mode → keep those pinned by candidate/rendering clips; they go once the clip
    is rendered, discarded or deleted (this runs again then)."""
    with read_session() as s:
        rec = s.get(Recording, recording_id)
    if rec is None or rec.status not in TERMINAL or rec.keep_segments or ai_active(recording_id):
        return 0
    if rec.status == "failed":
        return 0  # keep everything so finalization can be retried
    pins = pinned_ranges(recording_id) if rec.retain_mode == "buffer" or not rec.final_rel_path else []

    def keep(seg: RecordingSegment) -> bool:
        end = seg.start_ms + seg.duration_ms
        return any(seg.start_ms < b and end > a for a, b in pins)

    count, _ = _evict(lib, recording_id, keep)
    if not pins:
        rec_dir = lib.abs(rec.rel_dir)
        for c in rec_dir.glob("list_*.csv"):
            c.unlink(missing_ok=True)
    return count


def cleanup_after_ai(settings: Settings, lib: Library, recording_id: str) -> int:
    return cleanup_segments(settings, lib, recording_id)
