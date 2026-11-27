from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select

from clipforge.api import deps
from clipforge.api.schemas import EventOut, JobListOut, JobOut, WorkerSlotOut
from clipforge.config import Settings
from clipforge.core.errors import InvalidState, NotFound
from clipforge.core.util import now_ms
from clipforge.db.models import Job, JobEvent, Project
from clipforge.db.models import Worker as WorkerRow
from clipforge.db.session import read_session, write_session
from clipforge.jobs import queue
from clipforge.jobs.worker import AI_TYPES, LIVE_TYPES
from clipforge.services.projects import job_out

router = APIRouter(tags=["jobs"])
Status = Literal["queued", "preparing", "processing", "completed", "failed", "cancelled"]


@router.get("/jobs", response_model=JobListOut, summary="List jobs and worker capacity")
def list_jobs(
    settings: Annotated[Settings, Depends(deps.settings)],
    status: Annotated[list[Status] | None, Query()] = None,
    project_id: str | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
) -> JobListOut:
    with read_session() as s:
        q = select(Job, Project.name).outerjoin(Project, Project.id == Job.project_id).where((Project.deleted_at.is_(None)) | (Job.project_id.is_(None)))
        if status:
            q = q.where(Job.status.in_(status))
        if project_id:
            q = q.where(Job.project_id == project_id)
        rows = s.execute(q.order_by(Job.created_at.desc()).limit(limit)).all()
        jobs = [job_out(j, name) for j, name in rows]
        cutoff = now_ms() - max(30, settings.heartbeat_s * 3) * 1000
        online = s.execute(select(WorkerRow).where(WorkerRow.stopped_at.is_(None), WorkerRow.last_seen_at >= cutoff)).scalars().all()
        busy_types = s.execute(select(Job.type).where(Job.status.in_(queue.ACTIVE))).scalars().all()
    total = sum(w.concurrency for w in online)
    live_total = settings.live_max_concurrent * len(online)
    live_busy = sum(1 for t in busy_types if t in LIVE_TYPES)
    ai_total = (settings.live_ai_max_concurrent if settings.live_ai_enabled else 0) * len(online)
    ai_busy = sum(1 for t in busy_types if t in AI_TYPES)
    general_busy = len(busy_types) - live_busy - ai_busy
    slots = [
        WorkerSlotOut(resource_class="ffmpeg", busy=min(general_busy, total), total=total),
        WorkerSlotOut(resource_class="live", busy=min(live_busy, live_total), total=live_total),
        WorkerSlotOut(resource_class="ml", busy=min(ai_busy, ai_total), total=ai_total),
    ]
    return JobListOut(jobs=jobs, slots=slots, workers_online=len(online))


def _get(s, job_id: str) -> Job:  # type: ignore[no-untyped-def]
    job = s.get(Job, job_id)
    if job is None:
        raise NotFound("Job not found.")
    return job


@router.get("/jobs/{job_id}", response_model=JobOut, summary="Get one job")
def get_job(job_id: str) -> JobOut:
    with read_session() as s:
        job = _get(s, job_id)
        project = s.get(Project, job.project_id) if job.project_id else None
        return job_out(job, project.name if project else None)


@router.post("/jobs/{job_id}/cancel", response_model=JobOut, summary="Cancel a queued or running job")
def cancel_job(job_id: str) -> JobOut:
    with write_session() as s:
        job = _get(s, job_id)
        if job.status in queue.TERMINAL:
            raise InvalidState(f"The job is already {job.status}.")
        if job.type == "live_record":
            # Cancelling a recording job = stop gracefully and keep what was captured.
            from clipforge.services import recordings as rec_svc

            rec_svc.stop(s, rec_svc.get_recording(s, job.payload["recording_id"]))
        else:
            queue.request_cancel(s, job)
    return get_job(job_id)


@router.post("/jobs/{job_id}/retry", response_model=JobOut, summary="Retry a failed or cancelled job")
def retry_job(job_id: str) -> JobOut:
    with write_session() as s:
        job = _get(s, job_id)
        if job.status not in ("failed", "cancelled"):
            raise InvalidState("Only failed or cancelled jobs can be retried.")
        project = s.get(Project, job.project_id) if job.project_id else None
        if project and project.deleted_at:
            raise InvalidState("The project was deleted.")
        queue.requeue_for_retry(s, job)
    return get_job(job_id)


@router.get("/jobs/{job_id}/events", response_model=list[EventOut], summary="Job event log, newest first")
def job_events(job_id: str, after: Annotated[int, Query(ge=0)] = 0) -> list[EventOut]:
    with read_session() as s:
        _get(s, job_id)
        rows = s.execute(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.id > after).order_by(JobEvent.id.desc()).limit(500)).scalars()
        return [EventOut(id=e.id, ts=e.ts, level=e.level, kind=e.kind, stage=e.stage, message=e.message, job_id=e.job_id) for e in rows]
