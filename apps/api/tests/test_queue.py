"""Queue semantics: atomic claims, leases, crash recovery, ownership guards."""

from __future__ import annotations

import threading
import time

import pytest
from sqlalchemy import select

from clipforge.config import Settings
from clipforge.db.models import Job, JobEvent
from clipforge.db.session import read_session, write_session
from clipforge.jobs import queue


def _enqueue(n: int, **kw: object) -> list[str]:
    with write_session() as s:
        return [queue.enqueue(s, type="noop", project_id=None, **kw).id for _ in range(n)]  # type: ignore[arg-type]


def test_concurrent_claims_never_double_claim(db: Settings) -> None:
    ids = set(_enqueue(40))
    claimed: list[str] = []
    lock = threading.Lock()

    def grab(worker: str) -> None:
        while True:
            job = queue.claim(worker, 30)
            if job is None:
                return
            with lock:
                claimed.append(job.id)

    threads = [threading.Thread(target=grab, args=(f"w{i}",)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(claimed) == 40 and set(claimed) == ids


def test_priority_and_run_after(db: Settings) -> None:
    low = _enqueue(1, priority=1)[0]
    high = _enqueue(1, priority=50)[0]
    later = _enqueue(1, priority=100)[0]
    with write_session() as s:
        s.get(Job, later).run_after = int(time.time() * 1000) + 60_000  # type: ignore[union-attr]
    assert queue.claim("w", 30).id == high  # type: ignore[union-attr]
    assert queue.claim("w", 30).id == low  # type: ignore[union-attr]
    assert queue.claim("w", 30) is None


def test_expired_lease_is_requeued_then_fails_when_exhausted(db: Settings) -> None:
    job_id = _enqueue(1, max_attempts=2)[0]
    for attempt in (1, 2):
        job = queue.claim("crashy", lease_s=0)
        assert job is not None and job.id == job_id and job.attempts == attempt
        time.sleep(0.01)
        assert queue.reap_expired() == 1
    with read_session() as s:
        job = s.get(Job, job_id)
        assert job is not None and job.status == "failed" and job.error_code == "WORKER_LOST"
        levels = [e.level for e in s.execute(select(JobEvent).where(JobEvent.job_id == job_id)).scalars()]
        assert "warn" in levels and "error" in levels


def test_stale_worker_cannot_overwrite_reclaimed_job(db: Settings) -> None:
    job_id = _enqueue(1)[0]
    queue.claim("old", lease_s=0)
    time.sleep(0.01)
    queue.reap_expired()
    assert queue.claim("new", lease_s=30).id == job_id  # type: ignore[union-attr]
    with pytest.raises(queue.LeaseLost):
        queue.complete(job_id, "old")
    with pytest.raises(queue.LeaseLost):
        queue.report(job_id, "old", progress=0.5)
    queue.complete(job_id, "new")
    with read_session() as s:
        assert s.get(Job, job_id).status == "completed"  # type: ignore[union-attr]


def test_heartbeat_extends_lease_and_reports_cancel(db: Settings) -> None:
    job_id = _enqueue(1)[0]
    queue.claim("w", lease_s=1)
    assert queue.heartbeat([job_id], "w", lease_s=60) == set()
    time.sleep(1.1)
    assert queue.reap_expired() == 0  # lease was extended
    with write_session() as s:
        assert queue.request_cancel(s, s.get(Job, job_id)) == "preparing"  # type: ignore[arg-type]
    assert queue.heartbeat([job_id], "w", lease_s=60) == {job_id}
    queue.mark_cancelled(job_id, "w")
    with read_session() as s:
        assert s.get(Job, job_id).status == "cancelled"  # type: ignore[union-attr]


def test_backoff_grows_and_is_capped() -> None:
    delays = [queue.backoff_ms(a, 5, 60) for a in (1, 2, 3, 6)]
    assert 4000 <= delays[0] <= 6000 and 8000 <= delays[1] <= 12000 and delays[3] <= 72000


def test_status_flow_on_success(db: Settings) -> None:
    job_id = _enqueue(1)[0]
    job = queue.claim("w", 30)
    assert job is not None and job.status == "preparing"
    queue.report(job_id, "w", status="processing", stage="thumbnails", progress=0.5, message="halfway")
    queue.complete(job_id, "w", result={"ok": True})
    with read_session() as s:
        j = s.get(Job, job_id)
        assert j is not None and j.status == "completed" and j.progress == 1 and j.result == {"ok": True} and j.lease_owner is None
