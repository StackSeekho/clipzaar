"""Worker: N job slots + a supervisor thread (leases, cancellation, reaper, GC).

Runs embedded in the API process (default for development) or standalone via
`clipforge worker`. Both can run at once: claiming is atomic and lease-based.
"""

from __future__ import annotations

import logging
import os
import socket
import threading
import time
import traceback
from collections.abc import Callable
from dataclasses import dataclass, field

from clipforge.config import Settings
from clipforge.core.errors import ClipForgeError, JobCancelled, JobSuspended
from clipforge.core.util import now_ms
from clipforge.db.models import Job
from clipforge.db.models import Worker as WorkerRow
from clipforge.db.session import write_session
from clipforge.jobs import queue
from clipforge.storage.library import Library, remove_tree

log = logging.getLogger(__name__)


@dataclass
class JobContext:
    """What a handler gets: progress reporting, cancellation, a scratch dir."""

    job: Job
    worker_id: str
    settings: Settings
    library: Library
    _cancel: threading.Event = field(default_factory=threading.Event)
    #: Set when the worker is shutting down; long-running handlers (recordings) should
    #: wind down and raise JobSuspended so the job resumes on the next start.
    shutdown: threading.Event = field(default_factory=threading.Event)
    _last_report: float = 0.0

    @property
    def tmp(self):  # noqa: ANN201 - Path
        path = self.library.job_tmp(self.job.id)
        path.mkdir(parents=True, exist_ok=True)
        return path

    def is_cancelled(self) -> bool:
        return self._cancel.is_set()

    def check_cancelled(self) -> None:
        if self._cancel.is_set():
            raise JobCancelled("Cancelled by user")

    def stage(self, stage: str, message: str, *, status: str | None = None, progress: float | None = None) -> None:
        self.check_cancelled()
        queue.report(self.job.id, self.worker_id, status=status, stage=stage, message=message, progress=progress)
        self.job.stage = stage
        if status:
            self.job.status = status

    def progress(self, value: float, message: str | None = None, *, force: bool = False) -> None:
        """Throttled to ~3 writes/s so progress never floods SQLite."""
        self.check_cancelled()
        now = time.monotonic()
        if not force and now - self._last_report < 0.33:
            return
        self._last_report = now
        queue.report(self.job.id, self.worker_id, progress=value, message=message)

    def log(self, message: str) -> None:
        queue.report(self.job.id, self.worker_id, event=message)


Handler = Callable[[JobContext], dict | None]

#: Job types that run on the dedicated live-recording slots.
LIVE_TYPES: tuple[str, ...] = ("live_record",)
#: Live AI (transcription) gets its own slots so it never blocks recording or general jobs.
AI_TYPES: tuple[str, ...] = ("live_ai",)


class Worker:
    def __init__(self, settings: Settings, library: Library, handlers: dict[str, Handler], *, concurrency: int | None = None, maintenance: Callable[[], None] | None = None):
        self.settings = settings
        self.library = library
        self.handlers = handlers
        self.concurrency = concurrency or settings.worker_concurrency
        self.maintenance = maintenance
        self.id = f"{socket.gethostname().split('.')[0]}-{os.getpid()}-{os.urandom(2).hex()}"
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []
        self._running: dict[str, JobContext] = {}
        self._lock = threading.Lock()

    # -- lifecycle --------------------------------------------------------------------
    def start(self) -> None:
        ts = now_ms()
        with write_session() as s:
            s.merge(WorkerRow(id=self.id, pid=os.getpid(), concurrency=self.concurrency, started_at=ts, last_seen_at=ts, stopped_at=None))
        queue.reap_expired()
        live = self.settings.live_max_concurrent
        ai = self.settings.live_ai_max_concurrent if self.settings.live_ai_enabled else 0
        self._threads = [threading.Thread(target=self._slot, kwargs={"exclude": LIVE_TYPES + AI_TYPES}, name=f"cf-slot-{i}", daemon=True) for i in range(self.concurrency)]
        self._threads += [threading.Thread(target=self._slot, kwargs={"only": LIVE_TYPES}, name=f"cf-live-{i}", daemon=True) for i in range(live)]
        self._threads += [threading.Thread(target=self._slot, kwargs={"only": AI_TYPES}, name=f"cf-ai-{i}", daemon=True) for i in range(ai)]
        self._threads.append(threading.Thread(target=self._supervise, name="cf-supervisor", daemon=True))
        for t in self._threads:
            t.start()
        log.info("worker %s started with %d slot(s)", self.id, self.concurrency)

    def stop(self, timeout: float = 20.0) -> None:
        """Stop claiming; give running jobs `timeout` seconds, then leave them for the reaper."""
        self._stop.set()
        with self._lock:
            for ctx in self._running.values():
                ctx.shutdown.set()
        deadline = time.monotonic() + timeout
        for t in self._threads:
            t.join(timeout=max(0.1, deadline - time.monotonic()))
        try:
            with write_session() as s:
                row = s.get(WorkerRow, self.id)
                if row:
                    row.stopped_at = now_ms()
        except Exception:  # noqa: BLE001 - shutdown best effort
            log.exception("could not record worker stop")
        log.info("worker %s stopped", self.id)

    @property
    def busy(self) -> int:
        with self._lock:
            return len(self._running)

    # -- threads ------------------------------------------------------------------------
    def _slot(self, only: tuple[str, ...] | None = None, exclude: tuple[str, ...] | None = None) -> None:
        idle = self.settings.poll_interval_s
        while not self._stop.is_set():
            try:
                job = queue.claim(self.id, self.settings.lease_s, only_types=only, exclude_types=exclude)
            except Exception:  # noqa: BLE001 - DB busy etc.; keep the slot alive
                log.exception("claim failed")
                job = None
            if job is None:
                self._stop.wait(idle)
                idle = min(idle * 1.5, 3.0)
                continue
            idle = self.settings.poll_interval_s
            self._execute(job)

    def _execute(self, job: Job) -> None:
        ctx = JobContext(job=job, worker_id=self.id, settings=self.settings, library=self.library)
        with self._lock:
            self._running[job.id] = ctx
        handler = self.handlers.get(job.type)
        try:
            if handler is None:
                raise ClipForgeError(f"No handler for job type {job.type!r}", code="UNKNOWN_JOB_TYPE", retryable=False)
            result = handler(ctx)
            ctx.check_cancelled()
            queue.complete(job.id, self.id, result=result or {}, message="Completed")
        except JobSuspended as suspended:
            message = suspended.message
            self._safe(lambda: queue.suspend(job.id, self.id, message))
        except JobCancelled:
            self._safe(lambda: queue.mark_cancelled(job.id, self.id))
        except queue.LeaseLost:
            log.warning("lost lease on %s; abandoning", job.id)
        except ClipForgeError as err:
            log.warning("job %s failed: %s %s", job.id, err.code, err.message)
            detail = str(err.details.get("stderr") or err.details or "") or None
            self._record_failure(job.id, err.code, err.message, err.retryable, detail)
        except Exception as err:  # noqa: BLE001 - unexpected bug: retry, keep traceback
            log.exception("job %s crashed", job.id)
            self._record_failure(job.id, "INTERNAL", f"Unexpected error: {err!r}", True, traceback.format_exc()[-4000:])
        finally:
            with self._lock:
                self._running.pop(job.id, None)
            remove_tree(self.library.tmp / job.id)

    def _supervise(self) -> None:
        """Every second: propagate cancellation. Every heartbeat_s: extend leases, write the
        worker heartbeat, reap expired leases. Every gc_interval_s: maintenance (GC)."""
        last_beat = last_gc = 0.0
        while not self._stop.wait(1.0):
            try:
                with self._lock:
                    running = dict(self._running)
                now = time.monotonic()
                if now - last_beat >= self.settings.heartbeat_s:
                    last_beat = now
                    flagged = queue.heartbeat(list(running), self.id, self.settings.lease_s)
                    with write_session() as s:
                        row = s.get(WorkerRow, self.id)
                        if row:
                            row.last_seen_at = now_ms()
                    queue.reap_expired()
                else:
                    flagged = queue.cancel_flags(list(running))
                for job_id in flagged:
                    if job_id in running:
                        running[job_id]._cancel.set()
                if self.maintenance and now - last_gc >= self.settings.gc_interval_s:
                    last_gc = now
                    self.maintenance()
            except Exception:  # noqa: BLE001
                log.exception("supervisor tick failed")

    def _record_failure(self, job_id: str, code: str, message: str, retryable: bool, detail: str | None) -> None:
        self._safe(lambda: queue.fail(job_id, self.id, code=code, message=message, retryable=retryable, detail=detail, base_s=self.settings.retry_base_s, cap_s=self.settings.retry_cap_s))

    @staticmethod
    def _safe(fn: Callable[[], object]) -> None:
        try:
            fn()
        except queue.LeaseLost:
            pass
        except Exception:  # noqa: BLE001
            log.exception("could not record job outcome")
