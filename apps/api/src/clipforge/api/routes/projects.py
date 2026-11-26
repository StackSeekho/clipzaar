from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from clipforge.api import deps
from clipforge.api.schemas import CreateProjectIn, EventOut, ProjectOut
from clipforge.config import Settings
from clipforge.db.session import read_session, write_session
from clipforge.services import projects as svc

router = APIRouter(tags=["projects"])


@router.get("/projects", response_model=list[ProjectOut], summary="List projects (newest first)")
def list_projects() -> list[ProjectOut]:
    with read_session() as s:
        return [svc.project_out(s, p) for p in svc.list_projects(s)]


@router.post("/projects", response_model=ProjectOut, status_code=201, summary="Create a project from an accepted upload and queue its processing job")
def create_project(body: CreateProjectIn, settings: Annotated[Settings, Depends(deps.settings)]) -> ProjectOut:
    with write_session() as s:
        project = svc.create_from_upload(s, settings, body.upload_id, body.name, body.settings)
        project_id = project.id
    with read_session() as s:
        return svc.project_out(s, svc.get_project(s, project_id))


@router.get("/projects/{project_id}", response_model=ProjectOut, summary="Get a project with its stages, metadata and thumbnails")
def get_project(project_id: str) -> ProjectOut:
    with read_session() as s:
        return svc.project_out(s, svc.get_project(s, project_id))


@router.post("/projects/{project_id}/cancel", response_model=ProjectOut, summary="Cancel processing")
def cancel_project(project_id: str) -> ProjectOut:
    with write_session() as s:
        svc.cancel(s, svc.get_project(s, project_id))
    with read_session() as s:
        return svc.project_out(s, svc.get_project(s, project_id))


@router.post("/projects/{project_id}/retry", response_model=ProjectOut, summary="Retry a failed or cancelled project")
def retry_project(project_id: str) -> ProjectOut:
    with write_session() as s:
        svc.retry(s, svc.get_project(s, project_id))
    with read_session() as s:
        return svc.project_out(s, svc.get_project(s, project_id))


@router.delete("/projects/{project_id}", status_code=204, summary="Delete a project (files are purged in the background)")
def delete_project(project_id: str) -> None:
    with write_session() as s:
        svc.delete(s, svc.get_project(s, project_id))


@router.get("/projects/{project_id}/events", response_model=list[EventOut], summary="Activity log, newest first; pass `after` to fetch only newer events")
def project_events(project_id: str, after: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=500)] = 200) -> list[EventOut]:
    with read_session() as s:
        svc.get_project(s, project_id)
        return svc.events_out(s, project_id, after, limit)
