"""The live recorder: one `live_record` job = one recording.

    resolve source ─▶ FFmpeg (stream copy) ─▶ 10 s MPEG-TS segments + CSV index
         ▲                      │ exits / stalls / network drop
         └── backoff ◀──────────┘ (until stop, max duration, disk low, source ended,
                                   or no data for `live_reconnect_window_s`)
    stop ─▶ SIGINT (FFmpeg closes the segment cleanly) ─▶ concat ─▶ recording.mp4

Reliability properties
* Segments are written continuously, so a crash loses at most the open segment.
* Each FFmpeg run writes its own CSV (`list_NNN.csv`); on (re)start the segment table
  is rebuilt from all CSVs + any unlisted trailing file, so a recording resumes after a
  worker crash, kill -9 or laptop sleep. An orphaned FFmpeg from a dead worker is killed first.
* Graceful worker shutdown suspends the job (JobSuspended); it resumes on the next start.
* Data already captured is never discarded: if the source disappears for good, the
  recording is finalized with stop_reason=connection_lost instead of failing.
"""

from __future__ import annotations

import csv
import logging
import os
import re
import signal
import subprocess
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sqlalchemy import select

from clipforge.core.errors import ClipForgeError, JobSuspended
from clipforge.core.util import now_ms
from clipforge.db.models import Recording, RecordingSegment
from clipforge.db.session import read_session, write_session
from clipforge.jobs import queue
from clipforge.jobs.worker import JobContext
from clipforge.live.finalize import finalize
from clipforge.live.sources import LiveSource, ResolvedInput, SourceEnded, SourceError, get_source
from clipforge.media.probe import probe

log = logging.getLogger(__name__)
ACTIVE_STATUSES = ("queued", "connecting", "waiting", "recording", "reconnecting", "stopping", "finalizing")
SEG_RE = re.compile(r"seg_(\d{6})\.ts$")


@dataclass
class RunOutcome:
    reason: str  # stopped | shutdown | max_duration | disk_low | stalled | exited | no_data
    got_data: bool
    returncode: int | None
    stderr: str = ""


@dataclass
class _Progress:
    out_ms: int = 0
    total_size: int = 0
    bitrate_kbps: int | None = None
    changed_at: float = field(default_factory=time.monotonic)


def update_recording(rec_id: str, **fields: Any) -> None:
    with write_session() as s:
        rec = s.get(Recording, rec_id)
        if rec is None:
            return
        for k, v in fields.items():
            setattr(rec, k, v)
        rec.updated_at = now_ms()


class Recorder:
    def __init__(self, ctx: JobContext, recording_id: str):
        self.ctx = ctx
        self.s = ctx.settings
        self.lib = ctx.library
        self.id = recording_id
        with read_session() as s:
            rec = s.get(Recording, recording_id)
            if rec is None or rec.deleted_at:
                raise SourceError("The recording was deleted.", code="RECORDING_DELETED")
            self.rec = rec
        self.dir = self.lib.abs(rec.rel_dir)
        self.seg_dir = self.dir / "segments"
        self.seg_dir.mkdir(parents=True, exist_ok=True)
        self.source: LiveSource = get_source(rec.source_type, self.s)
        self.max_ms = rec.max_duration_s * 1000
        self.base_ms = 0
        self.next_idx = 1
        self.attempt = len(list(self.dir.glob("list_*.csv")))
        self._last_report = 0.0
        self._pending_disc = False  # the next segment ingested starts after a reconnect

    # -- public ------------------------------------------------------------------------
    def run(self) -> dict[str, Any]:
        self._kill_orphan()
        self._rebuild_segments()
        rec = self._reload()
        resumed = self.attempt > 0 and rec.status not in ("queued",)
        if resumed:
            self.ctx.log(f"Resuming recording after an interruption ({self.base_ms // 1000}s already captured)")
        if rec.stop_requested or rec.status == "finalizing":
            return self._finish(rec.stop_reason or "user")
        update_recording(self.id, started_at=rec.started_at or now_ms(), status="connecting")
        reason = self._loop(had_data_before=self.base_ms > 0)
        return self._finish(reason)

    # -- main loop --------------------------------------------------------------------
    def _loop(self, had_data_before: bool) -> str:
        failures = 0
        last_data = time.monotonic()
        ever_data = had_data_before
        last_error: tuple[str, str] | None = None
        listen = self.rec.source_type == "rtmp_listen"
        while True:
            rec = self._reload()
            if rec.stop_requested or self.ctx.is_cancelled():
                return "user"
            if self.ctx.shutdown.is_set():
                self._suspend()
            if self.base_ms >= self.max_ms:
                return "max_duration"
            if self._disk_low():
                return "disk_low"

            status = "waiting" if listen else ("reconnecting" if ever_data else "connecting")
            update_recording(self.id, status=status)
            self._report(stage="record", message=self._status_message(status), force=True)
            try:
                inp = self.source.resolve(rec.source_url, stream_key=rec.stream_key, port=rec.listen_port)
            except SourceEnded:
                return "source_ended"
            except ClipForgeError as e:
                last_error = (e.code, e.message)
                update_recording(self.id, last_error_code=e.code, last_error=e.message)
                self.ctx.log(f"Source unavailable: {e.code}: {e.message}")
                if not e.retryable and not ever_data:
                    raise
                if not e.retryable:
                    return "connection_lost"
                failures += 1
                if not self._wait_backoff(failures, last_data):
                    return "connection_lost" if ever_data else self._give_up(last_error)
                continue

            outcome = self._run_ffmpeg(inp, discontinuity=ever_data)
            if outcome.got_data:
                ever_data = True
                last_data = time.monotonic()
                failures = 0
            if outcome.reason == "shutdown":
                self._suspend()
            if outcome.reason in ("stopped", "max_duration", "disk_low"):
                return "user" if outcome.reason == "stopped" else outcome.reason
            # FFmpeg ended on its own or stalled.
            if outcome.reason == "exited" and outcome.returncode == 0 and self.source.ended_on_clean_exit() and ever_data:
                return "source_ended"
            if ever_data and self.source.has_ended(rec.source_url):
                return "source_ended"
            tail = outcome.stderr.strip().splitlines()[-1:] if outcome.stderr else []
            last_error = ("STREAM_INTERRUPTED" if outcome.reason != "stalled" else "STREAM_STALLED", tail[0][:300] if tail else f"FFmpeg {outcome.reason}")
            update_recording(self.id, last_error_code=last_error[0], last_error=last_error[1])
            if listen:
                # The publisher (OBS) disconnected: listen again right away; OBS reconnects on its own.
                if outcome.got_data:
                    self._bump_reconnects("Publisher disconnected — waiting for it to reconnect")
                continue
            if outcome.got_data:
                self._bump_reconnects(f"Stream interrupted ({last_error[1][:120]}) — reconnecting")
            failures += 1
            if not self._wait_backoff(failures, last_data):
                return "connection_lost" if ever_data else self._give_up(last_error)

    def _give_up(self, last_error: tuple[str, str] | None) -> str:
        code, message = last_error or ("SOURCE_UNREACHABLE", "No media was received from the source.")
        raise SourceError(f"No media was received before giving up: {message}", code=code if code.isupper() else "SOURCE_UNREACHABLE")

    def _wait_backoff(self, failures: int, last_data: float) -> bool:
        """Sleep before reconnecting; False when the reconnect window is used up."""
        if time.monotonic() - last_data > self.s.live_reconnect_window_s:
            return False
        delay = min(self.s.live_backoff_cap_s, 2 ** min(failures, 6))
        update_recording(self.id, status="reconnecting")
        self._report(progress=self._fraction(), message=f"Reconnecting in {delay}s (attempt {failures})", force=True)
        deadline = time.monotonic() + delay
        while time.monotonic() < deadline:
            if self.ctx.shutdown.is_set():
                self._suspend()
            if self._reload().stop_requested or self.ctx.is_cancelled():
                return True  # loop top handles the stop
            time.sleep(0.25)
        return True

    # -- ffmpeg ---------------------------------------------------------------------------
    def _run_ffmpeg(self, inp: ResolvedInput, *, discontinuity: bool) -> RunOutcome:
        self.attempt += 1
        csv_path = self.dir / f"list_{self.attempt:03d}.csv"
        args = [
            self.s.ffmpeg_bin, "-hide_banner", "-nostdin", "-loglevel", "warning", "-nostats", "-progress", "pipe:1",
            *inp.args,
            *[a for m in inp.maps for a in ("-map", m)], "-c", "copy", "-sn", "-dn",
            "-f", "segment", "-segment_time", str(self.s.live_segment_s), "-segment_format", "mpegts",
            "-reset_timestamps", "1", "-segment_start_number", str(self.next_idx),
            "-segment_list", str(csv_path), "-segment_list_type", "csv", "-segment_list_flags", "+live",
            str(self.seg_dir / "seg_%06d.ts"),
        ]  # fmt: skip
        run_base = self.base_ms  # timeline position where this FFmpeg run starts
        self._pending_disc = discontinuity
        proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        update_recording(self.id, recorder_pid=proc.pid)
        prog = _Progress()
        err_tail: deque[str] = deque(maxlen=30)
        block: dict[str, str] = {}

        def read_progress() -> None:
            assert proc.stdout is not None
            for raw in iter(proc.stdout.readline, b""):
                line = raw.decode(errors="replace").strip()
                if "=" not in line:
                    continue
                k, v = line.split("=", 1)
                block[k] = v
                if k == "progress":
                    try:
                        out_ms = int(block.get("out_time_us") or block.get("out_time_ms") or 0) // 1000
                    except ValueError:
                        out_ms = 0
                    if out_ms > prog.out_ms:
                        prog.out_ms, prog.changed_at = out_ms, time.monotonic()
                    try:
                        prog.total_size = int(block.get("total_size") or 0)
                    except ValueError:
                        pass
                    br = (block.get("bitrate") or "").replace("kbits/s", "").strip()
                    try:
                        prog.bitrate_kbps = int(float(br)) if br and br != "N/A" else prog.bitrate_kbps
                    except ValueError:
                        pass

        def read_err() -> None:
            assert proc.stderr is not None
            for raw in iter(proc.stderr.readline, b""):
                err_tail.append(raw.decode(errors="replace").rstrip())

        threads = [threading.Thread(target=read_progress, daemon=True), threading.Thread(target=read_err, daemon=True)]
        for t in threads:
            t.start()

        started = time.monotonic()
        reason: str | None = None
        last_db = last_disk = last_ingest = last_evict = 0.0
        buffer_mode = self.rec.retain_mode == "buffer"
        listen = self.rec.source_type == "rtmp_listen"
        while proc.poll() is None:
            time.sleep(0.25)
            now = time.monotonic()
            got = prog.out_ms > 0
            if self.ctx.shutdown.is_set():
                reason = "shutdown"
            elif now - last_db >= 1.0 and (self._reload().stop_requested or self.ctx.is_cancelled()):
                reason = "stopped"
            if reason is None and run_base + prog.out_ms >= self.max_ms:
                reason = "max_duration"
            if reason is None and now - last_disk >= 10:
                last_disk = now
                if self._disk_low():
                    reason = "disk_low"
            if reason is None and got and now - prog.changed_at > self.s.live_stall_s:
                reason = "stalled"
            if reason is None and not got and not listen and now - started > self.s.live_stall_s * 2:
                reason = "stalled"
            if reason:
                self._stop_process(proc, graceful=reason != "stalled")
                break
            if got and now - last_ingest >= 2.0:
                # Completed segments become visible to live AI / clipping within ~2 s.
                last_ingest = now
                self._ingest_csv(csv_path, adopt=False)
            if buffer_mode and now - last_evict >= 10:
                last_evict = now
                self._evict()
            if now - last_db >= 1.0:
                last_db = now
                if got:
                    self._live_update(prog, run_base)
                elif listen:
                    self._report(progress=self._fraction(), message=self._status_message("waiting"))
        proc.wait()
        for t in threads:
            t.join(timeout=2)
        update_recording(self.id, recorder_pid=None)
        self._ingest_csv(csv_path)
        got_data = prog.out_ms > 0 or self.base_ms > run_base
        return RunOutcome(reason or "exited", got_data, proc.returncode, "\n".join(err_tail))

    def _stop_process(self, proc: subprocess.Popen[bytes], *, graceful: bool) -> None:
        """SIGINT lets FFmpeg finish the open segment and the CSV entry; escalate if it hangs."""
        try:
            if graceful:
                os.killpg(proc.pid, signal.SIGINT)
                proc.wait(timeout=15)
                return
        except (ProcessLookupError, subprocess.TimeoutExpired):
            pass
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(proc.pid, sig)
                proc.wait(timeout=5)
                return
            except ProcessLookupError:
                return
            except subprocess.TimeoutExpired:
                continue

    def _evict(self) -> None:
        from clipforge.live.retention import evict_rolling

        try:
            evict_rolling(self.s, self.lib, self._reload(), self.base_ms)
        except Exception:  # noqa: BLE001 - retention must never stop a recording
            log.exception("rolling-buffer eviction failed for %s", self.id)

    def _live_update(self, prog: _Progress, run_base: int) -> None:
        duration = run_base + prog.out_ms
        size = self._segments_size()
        if not prog.bitrate_kbps and duration > 2000:
            # The segment muxer reports bitrate=N/A; derive it from what's on disk.
            prog.bitrate_kbps = int(size * 8 / (duration / 1000) / 1000)
        count = len(list(self.seg_dir.glob("seg_*.ts")))
        update_recording(self.id, status="recording", duration_ms=duration, size_bytes=size, bitrate_kbps=prog.bitrate_kbps, segment_count=count, last_data_at=now_ms())
        message = f"Recording · {_hms(duration)} · {_mb(size)}" + (f" · {prog.bitrate_kbps} kb/s" if prog.bitrate_kbps else "")
        if self.ctx.job.status != "processing":
            self.ctx.job.status = "processing"
            self._report(status="processing", progress=self._fraction(duration), message=message, force=True)
        else:
            self._report(progress=self._fraction(duration), message=message)

    # -- segments -------------------------------------------------------------------------
    def _ingest_csv(self, csv_path: Path, *, discontinuity: bool | None = None, adopt: bool = True) -> int:
        """Register segments FFmpeg has finished (listed in its CSV). With adopt=False (while
        FFmpeg is still running) unlisted files are left alone: one of them is still open."""
        if discontinuity is not None:
            self._pending_disc = discontinuity
        rows = _read_csv(csv_path)
        added = 0
        with write_session() as s:
            known = set(s.execute(select(RecordingSegment.idx).where(RecordingSegment.recording_id == self.id)).scalars())
            for name, start, end in rows:
                m = SEG_RE.search(name)
                if not m:
                    continue
                idx = int(m.group(1))
                path = self.seg_dir / name
                if idx in known or not path.exists():
                    continue
                dur = max(0, int(round((end - start) * 1000)))
                s.add(
                    RecordingSegment(
                        recording_id=self.id,
                        idx=idx,
                        rel_path=self.lib.rel(path),
                        start_ms=self.base_ms,
                        duration_ms=dur,
                        size_bytes=path.stat().st_size,
                        discontinuity=self._pending_disc,
                        created_at=now_ms(),
                    )
                )
                self._pending_disc = False
                self.base_ms += dur
                self.next_idx = max(self.next_idx, idx + 1)
                added += 1
        if not adopt:
            return added
        # Files FFmpeg wrote but never listed (hard kill): keep them if readable.
        added += self._adopt_unlisted(self._pending_disc)
        self._pending_disc = False
        self._refresh_totals()
        return added

    def _adopt_unlisted(self, discontinuity: bool) -> int:
        with read_session() as s:
            known = set(s.execute(select(RecordingSegment.idx).where(RecordingSegment.recording_id == self.id)).scalars())
        added = 0
        for path in sorted(self.seg_dir.glob("seg_*.ts")):
            m = SEG_RE.search(path.name)
            if not m or int(m.group(1)) in known or path.stat().st_size < 1024:
                continue
            try:
                dur = probe(path, ffprobe_bin=self.s.ffprobe_bin, timeout_s=20).duration_ms
            except ClipForgeError:
                path.unlink(missing_ok=True)  # unreadable partial segment
                continue
            idx = int(m.group(1))
            with write_session() as s:
                s.add(
                    RecordingSegment(
                        recording_id=self.id,
                        idx=idx,
                        rel_path=self.lib.rel(path),
                        start_ms=self.base_ms,
                        duration_ms=dur,
                        size_bytes=path.stat().st_size,
                        discontinuity=discontinuity and added == 0,
                        created_at=now_ms(),
                    )
                )
            self.base_ms += dur
            self.next_idx = max(self.next_idx, idx + 1)
            added += 1
        return added

    def _rebuild_segments(self) -> None:
        """Idempotent: make the DB match the CSVs/files on disk (after a crash)."""
        with read_session() as s:
            segs = s.execute(select(RecordingSegment).where(RecordingSegment.recording_id == self.id).order_by(RecordingSegment.idx)).scalars().all()
            self.base_ms = sum(x.duration_ms for x in segs)
            self.next_idx = (segs[-1].idx + 1) if segs else 1
        for csv_path in sorted(self.dir.glob("list_*.csv")):
            self._ingest_csv(csv_path, discontinuity=True)

    def _refresh_totals(self) -> None:
        with read_session() as s:
            segs = s.execute(select(RecordingSegment).where(RecordingSegment.recording_id == self.id)).scalars().all()
        live = [x for x in segs if not x.evicted]
        update_recording(self.id, duration_ms=sum(x.duration_ms for x in segs), size_bytes=sum(x.size_bytes for x in live), segment_count=len(live))

    def _segments_size(self) -> int:
        total = 0
        with os.scandir(self.seg_dir) as it:
            for e in it:
                if e.name.endswith(".ts"):
                    try:
                        total += e.stat().st_size
                    except OSError:
                        pass
        return total

    # -- helpers --------------------------------------------------------------------------
    def _report(self, *, stage: str | None = None, status: str | None = None, progress: float | None = None, message: str | None = None, force: bool = False) -> None:
        """Like JobContext.progress, but never raises on cancellation: for a recording,
        cancel means "stop and keep what was captured", which the loop handles."""
        now = time.monotonic()
        if not force and now - self._last_report < 0.5:
            return
        self._last_report = now
        queue.report(self.ctx.job.id, self.ctx.worker_id, stage=stage, status=status, progress=progress, message=message)

    def _reload(self) -> Recording:
        with read_session() as s:
            rec = s.get(Recording, self.id)
            assert rec is not None
            self.rec = rec
            return rec

    def _disk_low(self) -> bool:
        return self.lib.free_bytes() < self.s.min_free_bytes + 512 * 1024 * 1024

    def _bump_reconnects(self, message: str) -> None:
        with write_session() as s:
            rec = s.get(Recording, self.id)
            if rec:
                rec.reconnects += 1
                rec.updated_at = now_ms()
        self.ctx.log(message)

    def _suspend(self) -> None:
        update_recording(self.id, status="reconnecting", recorder_pid=None)
        raise JobSuspended("ClipForge is shutting down — the recording resumes when it starts again")

    def _kill_orphan(self) -> None:
        pid = self.rec.recorder_pid
        if not pid:
            return
        try:
            out = subprocess.run(["ps", "-p", str(pid), "-o", "comm="], capture_output=True, timeout=5, check=False)
        except (OSError, subprocess.TimeoutExpired):
            return
        if b"ffmpeg" not in out.stdout:
            return
        self.ctx.log(f"Stopping an orphaned FFmpeg (pid {pid}) from a previous worker")
        for sig in (signal.SIGINT, signal.SIGKILL):
            try:
                os.killpg(pid, sig)
            except ProcessLookupError:
                break
            time.sleep(3 if sig == signal.SIGINT else 0.5)
        update_recording(self.id, recorder_pid=None)

    def _fraction(self, duration: int | None = None) -> float:
        d = self.base_ms if duration is None else duration
        return min(0.9, d / self.max_ms) if self.max_ms else 0.0

    def _status_message(self, status: str) -> str:
        return {
            "connecting": "Connecting to the stream",
            "waiting": "Waiting for the stream — start streaming from OBS",
            "reconnecting": "Reconnecting to the stream",
        }.get(status, status)

    def _finish(self, reason: str) -> dict[str, Any]:
        update_recording(self.id, status="finalizing", stop_reason=reason, stopped_at=now_ms(), recorder_pid=None)
        self._report(stage="finalize", status="processing", progress=0.92, message=f"Finalizing recording ({reason.replace('_', ' ')})", force=True)
        return finalize(self.ctx, self.id)


def _read_csv(path: Path) -> list[tuple[str, float, float]]:
    if not path.exists():
        return []
    rows: list[tuple[str, float, float]] = []
    text = path.read_text(errors="replace")
    if not text.endswith("\n"):
        text = text[: text.rfind("\n") + 1]  # FFmpeg may be mid-write on the last line
    for row in csv.reader(text.splitlines()):
        if len(row) >= 3:
            try:
                rows.append((Path(row[0]).name, float(row[1]), float(row[2])))
            except ValueError:
                continue
    return rows


def _hms(ms: int) -> str:
    s = ms // 1000
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}"


def _mb(n: int) -> str:
    return f"{n / 1024**3:.2f} GB" if n >= 1024**3 else f"{n / 1024**2:.1f} MB"
