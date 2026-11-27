"""SQLite-backed job queue (docs/07-job-processing.md).

Lifecycle::

    queued ──claim──▶ preparing ──▶ processing ──▶ completed
       ▲                 │              │
       │   retryable error (attempts left, backoff) ◀┘
       │                 ├──────────────┴──▶ failed     (permanent error / attempts exhausted)
       │                 └──────────────┴──▶ cancelled  (cancel_requested observed)
       └── lease expired (worker crashed / slept) — reaper

Every write that a worker makes is guarded by `lease_owner`, so a worker whose lease
expired (and whose job was re-claimed elsewhere) can never overwrite newer state.
"""

from __future__ import annotations

import logging
import random
from typing import Any

from sqlalchemy import select, text, update
from sqlalchemy.orm import Session

from clipforge.core.util import new_id, now_ms
from clipforge.db.models import Job, JobEvent, Project
from clipforge.db.session import write_session

log = logging.getLogger(__name__)

ACTIVE = ("preparing", "processing")
TERMINAL = ("completed", "failed", "cancelled")
PROJECT_STATUS = {"queued": "queued", "preparing": "processing", "processing": "processing", "completed": "ready", "failed": "failed", "cancelled": "cancelled"}


class LeaseLost(Exception):
    """This worker no longer owns the job (lease expired and was re-claimed)."""


def add_event(session: Session, job: Job, message: str, *, kind: str = "log", level: str = "info", stage: str | None = None) -> None:
    session.add(JobEvent(job_id=job.id, project_id=job.project_id, ts=now_ms(), level=level, kind=kind, stage=stage or job.stage, message=message))


def sync_project(session: Session, job: Job) -> None:
    """Mirror the job's state onto its project in the same transaction."""
    if not job.project_id:
        return
    project = session.get(Project, job.project_id)
    if project is None:
        return
    project.status = PROJECT_STATUS[job.status]
    project.current_stage = job.stage
    project.updated_at = now_ms()
    if job.status == "failed":
        project.error_code, project.error_message = job.error_code, job.error_message
    elif job.status in ("queued", "preparing", "processing", "completed"):
        project.error_code = project.error_message = None


def enqueue(session: Session, *, type: str, project_id: str | None, payload: dict[str, Any] | None = None, priority: int = 10, max_attempts: int = 3) -> Job:
    ts = now_ms()
    job = Job(
        id=new_id("job"),
        project_id=project_id,
        type=type,
        status="queued",
        stage=None,
        progress=0.0,
        priority=priority,
        payload=payload or {},
        attempts=0,
        max_attempts=max_attempts,
        run_after=0,
        cancel_requested=False,
        created_at=ts,
        updated_at=ts,
        message="Waiting for a free worker",
    )
    session.add(job)
    session.flush()
    add_event(session, job, "Job queued", kind="status")
    sync_project(session, job)
    return job


def claim(worker_id: str, lease_s: int, *, only_types: tuple[str, ...] | None = None, exclude_types: tuple[str, ...] | None = None) -> Job | None:
    """Atomically take the highest-priority runnable job. One UPDATE … RETURNING statement,
    so two workers can never claim the same row."""
    ts = now_ms()
    with write_session() as s:
        row = s.execute(
            text(
                f"""
                UPDATE jobs SET status = 'preparing', lease_owner = :w, lease_expires_at = :exp,
                       attempts = attempts + 1, started_at = COALESCE(started_at, :now), updated_at = :now,
                       message = 'Starting', error_code = NULL, error_message = NULL
                WHERE id = (
                    SELECT id FROM jobs
                    WHERE status = 'queued' AND run_after <= :now AND cancel_requested = 0 {_type_filter(only_types, exclude_types)}
                    ORDER BY priority DESC, created_at ASC LIMIT 1
                )
                RETURNING id
                """
            ),
            {"w": worker_id, "exp": ts + lease_s * 1000, "now": ts, **{f"t{i}": t for i, t in enumerate((only_types or ()) + (exclude_types or ()))}},
        ).first()
        if row is None:
            return None
        job = s.get(Job, row[0], populate_existing=True)
        assert job is not None
        add_event(s, job, f"Claimed by {worker_id} (attempt {job.attempts}/{job.max_attempts})", kind="status")
        sync_project(s, job)
        s.expunge(job)
        return job


def _type_filter(only: tuple[str, ...] | None, exclude: tuple[str, ...] | None) -> str:
    """Bound-parameter type filter (t0, t1, … in the order only_types then exclude_types)."""
    parts, i = [], 0
    if only:
        parts.append("AND type IN (" + ", ".join(f":t{i + k}" for k in range(len(only))) + ")")
        i += len(only)
    if exclude:
        parts.append("AND type NOT IN (" + ", ".join(f":t{i + k}" for k in range(len(exclude))) + ")")
    return " ".join(parts)


def suspend(job_id: str, worker_id: str, message: str) -> None:
    """Give the job back without spending an attempt (graceful worker shutdown)."""
    with write_session() as s:
        job = _owned(s, job_id, worker_id)
        job.status, job.run_after = "queued", 0
        job.attempts = max(0, job.attempts - 1)
        job.lease_owner = job.lease_expires_at = None
        job.message = message
        job.updated_at = now_ms()
        add_event(s, job, message, kind="status", level="warn")
        sync_project(s, job)


def _owned(s: Session, job_id: str, worker_id: str) -> Job:
    job = s.get(Job, job_id, populate_existing=True)
    if job is None or job.lease_owner != worker_id or job.status not in ACTIVE:
        raise LeaseLost(job_id)
    return job


def report(job_id: str, worker_id: str, *, status: str | None = None, stage: str | None = None, progress: float | None = None, message: str | None = None, event: str | None = None) -> None:
    with write_session() as s:
        job = _owned(s, job_id, worker_id)
        stage_changed = stage is not None and stage != job.stage
        if status:
            job.status = status
        if stage:
            job.stage = stage
        if progress is not None:
            job.progress = max(0.0, min(1.0, progress))
        if message is not None:
            job.message = message
        job.updated_at = now_ms()
        if stage_changed:
            add_event(s, job, message or f"Stage {stage}", kind="stage", stage=stage)
        elif event:
            add_event(s, job, event)
        if status or stage_changed:
            sync_project(s, job)


def heartbeat(job_ids: list[str], worker_id: str, lease_s: int) -> set[str]:
    """Extend leases; returns the ids whose cancellation was requested."""
    if not job_ids:
        return set()
    ts = now_ms()
    with write_session() as s:
        s.execute(update(Job).where(Job.id.in_(job_ids), Job.lease_owner == worker_id, Job.status.in_(ACTIVE)).values(lease_expires_at=ts + lease_s * 1000))
        rows = s.execute(select(Job.id).where(Job.id.in_(job_ids), Job.cancel_requested.is_(True))).scalars()
        return set(rows)


def cancel_flags(job_ids: list[str]) -> set[str]:
    if not job_ids:
        return set()
    with write_session() as s:
        return set(s.execute(select(Job.id).where(Job.id.in_(job_ids), Job.cancel_requested.is_(True))).scalars())


def complete(job_id: str, worker_id: str, result: dict[str, Any] | None = None, message: str = "Completed") -> None:
    with write_session() as s:
        job = _owned(s, job_id, worker_id)
        job.status = "completed"
        job.progress = 1.0
        job.result = result
        job.message = message
        job.finished_at = job.updated_at = now_ms()
        job.lease_owner = job.lease_expires_at = None
        add_event(s, job, message, kind="status")
        sync_project(s, job)


def backoff_ms(attempt: int, base_s: float, cap_s: float) -> int:
    delay = min(cap_s, base_s * 2 ** max(0, attempt - 1))
    return int(delay * random.uniform(0.8, 1.2) * 1000)


def fail(job_id: str, worker_id: str, *, code: str, message: str, retryable: bool, detail: str | None = None, base_s: float = 5, cap_s: float = 300) -> str:
    """Record a failure. Returns the resulting status ('queued' if it will be retried)."""
    with write_session() as s:
        job = _owned(s, job_id, worker_id)
        ts = now_ms()
        job.error_code, job.error_message, job.error_detail = code, message, detail
        job.lease_owner = job.lease_expires_at = None
        job.updated_at = ts
        if retryable and job.attempts < job.max_attempts and not job.cancel_requested:
            delay = backoff_ms(job.attempts, base_s, cap_s)
            job.status, job.run_after = "queued", ts + delay
            job.message = f"Retrying in {delay // 1000}s after: {message}"
            add_event(s, job, f"{code}: {message} — retry {job.attempts + 1}/{job.max_attempts} in {delay // 1000}s", kind="status", level="warn")
        else:
            job.status, job.finished_at = "failed", ts
            job.message = message
            add_event(s, job, f"{code}: {message}", kind="status", level="error")
        sync_project(s, job)
        return job.status


def mark_cancelled(job_id: str, worker_id: str) -> None:
    with write_session() as s:
        job = _owned(s, job_id, worker_id)
        _set_cancelled(s, job)


def _set_cancelled(s: Session, job: Job) -> None:
    job.status = "cancelled"
    job.message = "Cancelled by user"
    job.error_code, job.error_message = "JOB_CANCELLED", "Cancelled by user"
    job.finished_at = job.updated_at = now_ms()
    job.lease_owner = job.lease_expires_at = None
    add_event(s, job, "Cancelled by user", kind="status", level="warn")
    sync_project(s, job)


def request_cancel(s: Session, job: Job) -> str:
    """Queued jobs are cancelled immediately; running ones are flagged for the worker."""
    if job.status in TERMINAL:
        return job.status
    if job.status == "queued":
        job.cancel_requested = True
        _set_cancelled(s, job)
        return "cancelled"
    job.cancel_requested = True
    job.message = "Cancelling…"
    job.updated_at = now_ms()
    add_event(s, job, "Cancellation requested", kind="status", level="warn")
    return job.status


def requeue_for_retry(s: Session, job: Job) -> None:
    """Manual retry of a failed/cancelled job: fresh attempt budget, keeps history."""
    job.status = "queued"
    job.cancel_requested = False
    job.attempts = 0
    job.run_after = 0
    job.progress = 0.0
    job.stage = None
    job.message = "Waiting for a free worker"
    job.error_code = job.error_message = job.error_detail = None
    job.finished_at = None
    job.updated_at = now_ms()
    add_event(s, job, "Retry requested", kind="status")
    sync_project(s, job)


def reap_expired() -> int:
    """Requeue (or fail) jobs whose worker stopped heartbeating — crash, kill -9, laptop sleep."""
    ts = now_ms()
    count = 0
    with write_session() as s:
        jobs = s.execute(select(Job).where(Job.status.in_(ACTIVE), Job.lease_expires_at < ts)).scalars().all()
        for job in jobs:
            count += 1
            owner = job.lease_owner
            job.lease_owner = job.lease_expires_at = None
            job.updated_at = ts
            if job.cancel_requested:
                _set_cancelled(s, job)
            elif job.attempts < job.max_attempts:
                job.status, job.run_after = "queued", ts
                job.message = "Worker stopped responding — requeued"
                add_event(s, job, f"Lease of {owner} expired; requeued (attempt {job.attempts}/{job.max_attempts} used)", kind="status", level="warn")
            else:
                job.status, job.finished_at = "failed", ts
                job.error_code, job.error_message = "WORKER_LOST", "The worker stopped responding too many times."
                job.message = job.error_message
                add_event(s, job, "WORKER_LOST: attempts exhausted", kind="status", level="error")
            sync_project(s, job)
    if count:
        log.warning("reaped %d job(s) with expired leases", count)
    return count


__all__ = [
    "ACTIVE",
    "TERMINAL",
    "LeaseLost",
    "add_event",
    "claim",
    "complete",
    "enqueue",
    "fail",
    "heartbeat",
    "mark_cancelled",
    "new_id",
    "reap_expired",
    "report",
    "request_cancel",
    "requeue_for_retry",
]
