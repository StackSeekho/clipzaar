"""Live clips: candidates found by live AI or marked by the user, and their renders."""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from clipforge.api.schemas import ClipOut
from clipforge.core.errors import InvalidInput, InvalidState, NotFound
from clipforge.core.util import new_id, now_ms
from clipforge.db.models import Clip, Job, Recording, TranscriptChunk
from clipforge.jobs import queue
from clipforge.live_ai.buffer import Seg, complete_segments, covering, live_edge_ms
from clipforge.storage.library import Library, remove_tree

RENDERABLE = ("candidate", "failed", "rendered")


def get_clip(s: Session, clip_id: str) -> Clip:
    c = s.get(Clip, clip_id)
    if c is None:
        raise NotFound("Clip not found.", code="CLIP_NOT_FOUND")
    return c


def list_clips(s: Session, *, recording_id: str | None = None, status: list[str] | None = None, limit: int = 200) -> list[Clip]:
    q = select(Clip)
    if recording_id:
        q = q.where(Clip.recording_id == recording_id)
    if status:
        q = q.where(Clip.status.in_(status))
    order = (Clip.start_ms.desc(),) if recording_id else (Clip.created_at.desc(),)
    return list(s.execute(q.order_by(*order).limit(limit)).scalars())


def media_available(lib: Library, rec: Recording | None, clip: Clip, segs: list[Seg] | None = None) -> bool:
    if clip.render_rel_path and lib.abs(clip.render_rel_path).exists():
        return True
    if rec is None:
        return False
    if covering(segs if segs is not None else complete_segments(lib, rec.id), clip.start_ms, clip.end_ms):
        return True
    return bool(rec.retain_mode == "full" and rec.final_rel_path and lib.abs(rec.final_rel_path).exists() and clip.end_ms <= rec.duration_ms + 250)


def request_render(s: Session, clip_id: str) -> Clip:
    c = get_clip(s, clip_id)
    if c.status == "rendering":
        return c
    if c.status not in RENDERABLE:
        raise InvalidState(f"A {c.status} clip can't be rendered.", code="CLIP_NOT_RENDERABLE")
    job = queue.enqueue(s, type="render_clip", project_id=None, payload={"clip_id": c.id}, priority=20, max_attempts=2)
    c.status, c.render_job_id, c.error, c.updated_at = "rendering", job.id, None, now_ms()
    return c


def discard(s: Session, clip_id: str) -> Clip:
    c = get_clip(s, clip_id)
    if c.status == "rendering" and c.render_job_id:
        job = s.get(Job, c.render_job_id)
        if job and job.status not in queue.TERMINAL:
            queue.request_cancel(s, job)
    c.status, c.updated_at = "discarded", now_ms()
    return c


def restore(s: Session, lib: Library, clip_id: str) -> Clip:
    c = get_clip(s, clip_id)
    if c.status != "discarded":
        raise InvalidState("Only discarded clips can be restored.")
    rec = s.get(Recording, c.recording_id) if c.recording_id else None
    if c.render_rel_path and lib.abs(c.render_rel_path).exists():
        c.status = "rendered"
    elif media_available(lib, rec, c):
        c.status = "candidate"
    else:
        c.status, c.error = "expired", "Its video is no longer available."
    c.updated_at = now_ms()
    return c


def update(s: Session, lib: Library, clip_id: str, *, title: str | None, start_ms: int | None, end_ms: int | None, aspect: str | None) -> Clip:
    c = get_clip(s, clip_id)
    if title is not None:
        c.title = title.strip()[:200] or c.title
    if aspect is not None:
        c.aspect = aspect
    if start_ms is not None or end_ms is not None:
        if c.status == "rendering":
            raise InvalidState("Wait for the render to finish before trimming.", code="CLIP_RENDERING")
        a, b = start_ms if start_ms is not None else c.start_ms, end_ms if end_ms is not None else c.end_ms
        if b - a < 3000 or b - a > 180_000:
            raise InvalidInput("A clip must be 3–180 seconds long.", code="INVALID_RANGE")
        rec = s.get(Recording, c.recording_id) if c.recording_id else None
        probe_clip = Clip(start_ms=a, end_ms=b)
        if not media_available(lib, rec, probe_clip):
            raise InvalidInput("That range isn't fully available in the recording buffer.", code="RANGE_UNAVAILABLE")
        c.start_ms, c.end_ms = a, b
        c.words, c.transcript = words_between(s, c.recording_id, a, b) if c.recording_id else ([], None)
        if c.status == "rendered":
            c.status = "candidate"  # the old render no longer matches
    c.updated_at = now_ms()
    return c


def words_between(s: Session, recording_id: str, a: int, b: int) -> tuple[list[list[Any]], str | None]:
    rows = s.execute(select(TranscriptChunk).where(TranscriptChunk.recording_id == recording_id, TranscriptChunk.end_ms > a, TranscriptChunk.start_ms < b).order_by(TranscriptChunk.idx)).scalars()
    words = [w for ch in rows for w in ch.words if a <= w[1] < b]
    rel = [[w[0], w[1] - a, min(w[2], b) - a] for w in words]
    return rel, (" ".join(w[0] for w in words) or None)


def mark_moment(s: Session, lib: Library, rec: Recording, *, duration_s: int, title: str | None) -> Clip:
    """'Clip that!' — the last N seconds that are fully on disk."""
    segs = complete_segments(lib, rec.id)
    edge = live_edge_ms(segs) if segs else (rec.duration_ms if rec.final_rel_path else 0)
    start = max(0, edge - duration_s * 1000)
    if segs:
        start = max(start, segs[0].start_ms)
    if edge - start < 3000:
        raise InvalidState("Not enough recorded video yet — wait a few seconds.", code="NOTHING_TO_CLIP")
    probe_clip = Clip(start_ms=start, end_ms=edge)
    if not media_available(lib, rec, probe_clip):
        # Shrink to the last contiguous run (a reconnect inside the window).
        run = [x for x in segs if covering(segs, x.start_ms, edge)]
        if not run:
            raise InvalidState("The last moments aren't available as one continuous piece of video.", code="RANGE_UNAVAILABLE")
        start = max(start, run[0].start_ms)
    words, text = words_between(s, rec.id, start, edge)
    ts = now_ms()
    c = Clip(
        id=new_id("clp"),
        recording_id=rec.id,
        origin="live_mark",
        status="candidate",
        start_ms=start,
        end_ms=edge,
        title=(title or "").strip()[:200] or f"Marked moment at {start // 60000}:{start // 1000 % 60:02d}",
        hook=None,
        reason="Marked by you.",
        score=0.0,
        breakdown={},
        transcript=text,
        words=words,
        aspect=(rec.ai_config or {}).get("aspect") or "9:16",
        detected_at_ms=edge,
        created_at=ts,
        updated_at=ts,
    )
    s.add(c)
    s.flush()
    return c


def delete(s: Session, lib: Library, clip_id: str) -> str | None:
    c = get_clip(s, clip_id)
    if c.status == "rendering" and c.render_job_id:
        job = s.get(Job, c.render_job_id)
        if job and job.status not in queue.TERMINAL:
            queue.request_cancel(s, job)
    rid = c.recording_id
    s.delete(c)
    remove_tree(lib.safe(lib.root / "clips" / clip_id))
    return rid


def clip_out(s: Session, lib: Library, c: Clip, *, rec: Recording | None = None, segs: list[Seg] | None = None) -> ClipOut:
    rec = rec or (s.get(Recording, c.recording_id) if c.recording_id else None)
    rendered = c.status == "rendered" and bool(c.render_rel_path)
    progress = None
    if c.status == "rendering" and c.render_job_id:
        job = s.get(Job, c.render_job_id)
        progress = job.progress if job else None
    available = c.status in ("rendered", "rendering") or (c.status in ("candidate", "failed", "discarded") and media_available(lib, rec, c, segs))
    return ClipOut(
        id=c.id,
        recording_id=c.recording_id,
        recording_title=rec.title if rec else None,
        origin=c.origin,
        status=c.status,  # type: ignore[arg-type]
        start_ms=c.start_ms,
        end_ms=c.end_ms,
        duration_ms=c.end_ms - c.start_ms,
        title=c.title,
        hook=c.hook,
        reason=c.reason,
        score=c.score,
        breakdown=c.breakdown or {},
        transcript=c.transcript,
        aspect=c.aspect,
        available=available,
        file_url=f"/api/clips/{c.id}/file" if rendered else None,
        thumbnail_url=f"/api/clips/{c.id}/thumbnail?v={c.rendered_at}" if rendered and c.thumb_rel_path else None,
        captions_url=f"/api/clips/{c.id}/captions" if rendered and c.captions_rel_path else None,
        size_bytes=c.size_bytes,
        render_job_id=c.render_job_id,
        render_progress=progress,
        error=c.error,
        detected_at_ms=c.detected_at_ms,
        created_at=c.created_at,
        updated_at=c.updated_at,
        rendered_at=c.rendered_at,
    )


def clips_out(s: Session, lib: Library, clips: list[Clip]) -> list[ClipOut]:
    """Batch serializer: one segment scan per recording."""
    recs: dict[str, Recording | None] = {}
    segs: dict[str, list[Seg]] = {}
    out = []
    for c in clips:
        rid = c.recording_id or ""
        if rid not in recs:
            recs[rid] = s.get(Recording, rid) if rid else None
            segs[rid] = complete_segments(lib, rid) if rid else []
        out.append(clip_out(s, lib, c, rec=recs[rid], segs=segs[rid]))
    return out
