"""The `live_ai` job: live clip detection for one recording.

    complete segments ──▶ 30 s audio chunks (4 s overlap) ──▶ faster-whisper ──▶ committed words
                                                                     │ every `detectionIntervalS`
                                     candidates ◀── score + NMS ◀────┘ (last `analysis_window_s`)
                                         │ autoRender
                                         └──▶ render_clip jobs (background, general slots)

* Timestamps are on the recording timeline (segment start_ms), so clips map 1:1 to media.
* Only complete, contiguous segments are transcribed or clipped (see buffer.py).
* Overlap merge: a chunk commits words that start in [t, end − overlap/2); the next chunk
  starts its audio `overlap` earlier, so words cut at an edge are recognised whole once.
* Falling behind: further than `live_ai_max_lag_s` from the live edge → skip ahead (the
  skipped span is recorded) so suggestions stay near live instead of drifting.
* State lives in `live_ai_state`; the job resumes exactly where it left off after a crash
  or shutdown, and can be turned off without touching the recording.
"""

from __future__ import annotations

import logging
import re
import time
from typing import Any

from sqlalchemy import select

from clipforge.core.errors import JobSuspended
from clipforge.core.util import new_id, now_ms
from clipforge.db.models import Clip, LiveAIState, Recording, TranscriptChunk
from clipforge.db.session import read_session, write_session
from clipforge.jobs import queue
from clipforge.jobs.worker import JobContext
from clipforge.live_ai import audio, llm, scoring, transcriber
from clipforge.live_ai.buffer import Seg, complete_segments, contiguous_end, covering, live_edge_ms
from clipforge.live_ai.config import LiveAIConfig

log = logging.getLogger(__name__)
TERMINAL_RECORDING = ("completed", "failed", "cancelled")
ACTIVE_CLIP = ("candidate", "rendering", "rendered")


def ensure_state(recording_id: str, job_id: str | None = None) -> LiveAIState:
    with write_session() as s:
        st = s.get(LiveAIState, recording_id)
        if st is None:
            st = LiveAIState(recording_id=recording_id, status="starting", updated_at=now_ms())
            s.add(st)
        if job_id:
            st.job_id = job_id
        s.flush()
        s.expunge(st)
        return st


def update_state(recording_id: str, **fields: Any) -> None:
    with write_session() as s:
        st = s.get(LiveAIState, recording_id)
        if st:
            for k, v in fields.items():
                setattr(st, k, v)
            st.updated_at = now_ms()


class LiveAISession:
    def __init__(self, ctx: JobContext, recording_id: str):
        self.ctx, self.s, self.lib, self.id = ctx, ctx.settings, ctx.library, recording_id
        self.state = ensure_state(recording_id, ctx.job.id)
        self._last_analysis = 0.0
        self._last_report = 0.0
        self._tail_words: list[list[Any]] | None = None
        self.scorer = "heuristic-v1"

    # -- main loop -----------------------------------------------------------------
    def run(self) -> dict[str, Any]:
        chunk_ms = self.s.live_ai_chunk_s * 1000
        while True:
            rec = self._recording()
            cfg = LiveAIConfig.build(self.s.live_ai_defaults, rec.ai_config)
            if not self.s.live_ai_enabled or not rec.ai_enabled or rec.deleted_at:
                update_state(self.id, status="disabled")
                return {"status": "disabled"}
            if self.ctx.shutdown.is_set():
                update_state(self.id, status="starting")
                raise JobSuspended("ClipForge is shutting down — live clip detection resumes when it starts again")
            if self.ctx.is_cancelled():
                with write_session() as s:
                    r = s.get(Recording, self.id)
                    if r:
                        r.ai_enabled = False
                update_state(self.id, status="disabled")
                return {"status": "disabled"}

            segs = complete_segments(self.lib, self.id)
            edge = live_edge_ms(segs)
            done = rec.status in TERMINAL_RECORDING
            st = self._state()
            t = st.transcribed_until_ms
            if segs and t < segs[0].start_ms:
                t = segs[0].start_ms  # older audio was evicted by the rolling buffer
            lag = max(0, edge - t)

            if not done and lag > self.s.live_ai_max_lag_s * 1000:
                jump = edge - chunk_ms
                self.ctx.log(f"Live AI is {lag // 1000}s behind — skipping {(jump - t) // 1000}s to stay near live")
                update_state(self.id, transcribed_until_ms=jump, skipped_ms=st.skipped_ms + (jump - t), status="catching_up")
                continue

            cont_end = contiguous_end(segs, t)
            if cont_end <= t:
                nxt = next((x for x in segs if x.start_ms > t), None)
                if nxt and (nxt.discontinuity or nxt.start_ms > t):
                    update_state(self.id, transcribed_until_ms=nxt.start_ms)  # jump over a reconnect gap
                    continue
            available = cont_end - t
            gap_ahead = cont_end < edge
            if available >= chunk_ms or ((done or gap_ahead) and available >= 1500):
                end = min(t + chunk_ms, cont_end)
                last = end >= cont_end and (done or gap_ahead)
                self._transcribe(segs, t, end, last=last, lag_ms=edge - end)
                continue

            due = time.monotonic() - self._last_analysis >= cfg.detectionIntervalS
            pending = st.analyzed_until_ms < st.transcribed_until_ms
            if pending and (due or done):
                self._analyze(cfg, segs, edge)
                continue
            if done and not pending and available < 1500:
                return self._finish(rec)
            self._report("listening", f"Listening · {st.words} words transcribed · {lag // 1000}s behind live")
            self._sleep(1.0)

    # -- transcription --------------------------------------------------------------
    def _transcribe(self, segs: list[Seg], t: int, end: int, *, last: bool, lag_ms: int) -> None:
        overlap = self.s.live_ai_chunk_overlap_s * 1000
        start = t
        if t > 0 and covering(segs, t - overlap, end):
            start = t - overlap
        cov = covering(segs, start, end)
        if cov is None:
            update_state(self.id, transcribed_until_ms=end)  # cannot happen for contiguous ranges; never loop
            return
        self._report("transcribing", f"Transcribing {_mmss(start)}–{_mmss(end)}", force=True)
        pcm = audio.decode_range(self.s.ffmpeg_bin, cov, start, end, self.ctx.tmp)
        energy = audio.energy_db(pcm)
        st = self._state()
        # No initial_prompt: feeding the previous text back in makes small models hallucinate
        # (measured: it dropped and garbled words); the overlap merge handles continuity.
        result = transcriber.transcribe(self.s, pcm, language=st.language)
        commit_end = end if last else max(t + 1, end - overlap // 2)
        heard = [[w.w, start + w.s, start + w.e, w.p] for w in result.words]
        words = merge_words(self._tail(t), heard, t, commit_end)
        self._tail_words = words[-12:] or self._tail_words
        text = " ".join(w[0] for w in words)
        with write_session() as s:
            s.add(
                TranscriptChunk(
                    recording_id=self.id,
                    idx=st.chunks,
                    start_ms=t,
                    end_ms=commit_end,
                    text=text,
                    words=words,
                    energy=[[start + i * 500, v] for i, v in enumerate(energy)],
                    created_at=now_ms(),
                )
            )
            row = s.get(LiveAIState, self.id)
            assert row is not None
            row.transcribed_until_ms = commit_end
            row.chunks += 1
            row.words += len(words)
            row.language = row.language or result.language
            row.rtf = round(result.seconds / max(0.5, (end - start) / 1000), 3)
            row.lag_ms = max(0, lag_ms)
            row.model = f"faster-whisper {self.s.whisper_model}"
            row.status = "transcribing"
            row.updated_at = now_ms()
        del pcm

    def _tail(self, t: int) -> list[list[Any]]:
        """Last committed words (from memory, or the DB after a restart)."""
        if self._tail_words is None:
            with read_session() as s:
                ch = s.execute(select(TranscriptChunk).where(TranscriptChunk.recording_id == self.id).order_by(TranscriptChunk.idx.desc()).limit(1)).scalar_one_or_none()
            self._tail_words = list(ch.words[-12:]) if ch and ch.end_ms == t else []
        return self._tail_words

    # -- detection ------------------------------------------------------------------
    def _analyze(self, cfg: LiveAIConfig, segs: list[Seg], edge: int) -> None:
        self._last_analysis = time.monotonic()
        st = self._state()
        until = st.transcribed_until_ms
        window_start = max(0, until - self.s.live_ai_analysis_window_s * 1000, edge - cfg.bufferS * 1000)
        self._report("analyzing", "Looking for clip-worthy moments", force=True)
        with read_session() as s:
            chunks = s.execute(select(TranscriptChunk).where(TranscriptChunk.recording_id == self.id, TranscriptChunk.end_ms > window_start).order_by(TranscriptChunk.idx)).scalars().all()
            existing = s.execute(select(Clip).where(Clip.recording_id == self.id, Clip.status != "expired")).scalars().all()
        words: list[scoring.WordT] = [(w[0], int(w[1]), int(w[2]), float(w[3])) for ch in chunks for w in ch.words if w[1] >= window_start]
        energy = {int(e[0]): float(e[1]) for ch in chunks for e in ch.energy}

        target = int(min(max((cfg.minClipS + cfg.maxClipS) / 2, cfg.minClipS), 45) * 1000)
        cands = scoring.generate(scoring.sentences(words), cfg.minClipS * 1000, cfg.maxClipS * 1000)
        cands = [scoring.score(c, energy=energy, target_ms=target) for c in cands if covering(segs, c.start_ms, c.end_ms)]
        self.scorer = llm.rerank(self.s, cands)

        # The cap is on the AI's own suggestions; moments the user marked never count and are never replaced.
        active = [c for c in existing if c.origin == "live_ai" and c.status in ACTIVE_CLIP]
        capacity = cfg.maxCandidates - len(active)
        taken = [(c.start_ms, c.end_ms) for c in existing]
        texts = [c.transcript or "" for c in existing if c.status != "expired"]
        new = scoring.select(cands, taken, limit=max(capacity, 1), min_score=self.s.live_ai_min_score, existing_texts=texts)
        created: list[str] = []
        with write_session() as s:
            if capacity <= 0 and new:
                worst = min((c for c in active if c.status == "candidate"), key=lambda c: c.score, default=None)
                if worst is None or new[0].score <= worst.score + 5:
                    new = []
                else:
                    w = s.get(Clip, worst.id)
                    if w:
                        w.status, w.error, w.updated_at = "discarded", "Replaced by a higher-scoring moment (candidate limit reached).", now_ms()
                    new = new[:1]
            for c in new:
                cid = new_id("clp")
                s.add(
                    Clip(
                        id=cid,
                        recording_id=self.id,
                        origin="live_ai",
                        status="candidate",
                        start_ms=c.start_ms,
                        end_ms=c.end_ms,
                        title=c.title,
                        hook=c.hook,
                        reason=c.reason,
                        score=c.score,
                        breakdown={"features": c.features, "weights": scoring.WEIGHTS, "scorer": self.scorer},
                        transcript=c.text,
                        words=[[w[0], w[1] - c.start_ms, w[2] - c.start_ms] for w in c.words],
                        aspect=cfg.aspect,
                        detected_at_ms=edge,
                        created_at=now_ms(),
                        updated_at=now_ms(),
                    )
                )
                created.append(cid)
            row = s.get(LiveAIState, self.id)
            if row:
                row.analyzed_until_ms, row.last_analysis_at, row.scorer, row.status = until, now_ms(), self.scorer, "listening"
        for c in new[: len(created)]:
            self.ctx.log(f"Found a moment at {_mmss(c.start_ms)}–{_mmss(c.end_ms)}: “{c.title}” (score {c.score:.0f})")
        if cfg.autoRender and created:
            from clipforge.services.clips import request_render

            with write_session() as s:
                for cid in created:
                    request_render(s, cid)
        self._expire_unavailable(segs)

    def _expire_unavailable(self, segs: list[Seg]) -> None:
        """Candidates whose media left the rolling buffer can no longer be rendered."""
        rec = self._recording()
        if rec.retain_mode != "buffer":
            return
        with write_session() as s:
            for c in s.execute(select(Clip).where(Clip.recording_id == self.id, Clip.status == "candidate")).scalars():
                if not covering(segs, c.start_ms, c.end_ms):
                    c.status, c.error, c.updated_at = "expired", "Its video left the rolling buffer before it was rendered.", now_ms()

    # -- end ------------------------------------------------------------------------------
    def _finish(self, rec: Recording) -> dict[str, Any]:
        st = self._state()
        update_state(self.id, status="done", lag_ms=0)
        from clipforge.live.retention import cleanup_after_ai

        cleanup_after_ai(self.s, self.lib, self.id)
        with read_session() as s:
            found = len(s.execute(select(Clip.id).where(Clip.recording_id == self.id, Clip.origin == "live_ai")).scalars().all())
        self.ctx.log(f"Live clip detection finished: {st.words} words, {found} moment(s) found")
        return {"words": st.words, "chunks": st.chunks, "clips": found, "scorer": self.scorer}

    # -- helpers --------------------------------------------------------------------------
    def _recording(self) -> Recording:
        with read_session() as s:
            rec = s.get(Recording, self.id)
            assert rec is not None
            return rec

    def _state(self) -> LiveAIState:
        with read_session() as s:
            st = s.get(LiveAIState, self.id)
            assert st is not None
            return st

    def _report(self, status: str, message: str, *, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._last_report < 2:
            return
        self._last_report = now
        update_state(self.id, status=status)
        try:
            queue.report(self.ctx.job.id, self.ctx.worker_id, status="processing", stage="live_ai", message=message)
        except queue.LeaseLost:
            raise

    def _sleep(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline and not self.ctx.shutdown.is_set():
            time.sleep(0.2)


def _norm(w: str) -> str:
    return re.sub(r"[^\w']", "", w.lower())


def merge_words(tail: list[list[Any]], heard: list[list[Any]], t: int, commit_end: int, *, window_ms: int = 6000) -> list[list[Any]]:
    """Words of a new chunk that weren't committed by the previous one.

    The chunk's audio starts `overlap` before `t`, so it re-hears the end of the previous
    chunk. Whisper's timestamps at audio edges drift by a few hundred ms, so a pure time cut
    at `t` drops or duplicates boundary words. Instead, align the re-heard words with the
    previous chunk's last committed words and continue right after the match; fall back
    to the time cut if nothing aligns (e.g. silence in the overlap)."""
    recent = [w for w in tail if w[1] >= t - window_ms]
    out: list[list[Any]] | None = None
    if recent:
        cand = [w for w in heard if w[1] < t + 1500]  # alignment happens in the overlap
        for m in range(min(len(recent), 5), 0, -1):
            key = [_norm(w[0]) for w in recent[-m:]]
            if m == 1 and len(key[0]) < 4:
                continue  # a single short word ("the", "a") is too ambiguous to align on
            for i in range(len(cand) - m + 1):
                if [_norm(w[0]) for w in cand[i : i + m]] == key and abs(cand[i][1] - recent[-m][1]) < 2000:
                    out = heard[i + m :]
                    break
            if out is not None:
                break
    if out is None:
        out = [w for w in heard if w[1] >= t - 150]
    floor = tail[-1][2] if tail else 0
    merged = []
    for w in out:
        if w[1] >= commit_end:
            break
        s = max(w[1], floor)
        merged.append([w[0], s, max(w[2], s + 1), w[3]])
        floor = s
    return merged


def _mmss(ms: int) -> str:
    s = ms // 1000
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"
