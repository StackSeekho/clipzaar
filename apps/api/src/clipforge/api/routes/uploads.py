from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request

from clipforge.api import deps
from clipforge.api.schemas import ErrorInfo, UploadBatchOut, UploadOut, camelize
from clipforge.config import Settings
from clipforge.core.errors import InvalidState, NotFound
from clipforge.db.models import Upload
from clipforge.db.session import read_session, write_session
from clipforge.services import uploads as upload_service
from clipforge.storage.library import Library, remove_tree

router = APIRouter(tags=["uploads"])


@router.post(
    "/uploads",
    response_model=UploadBatchOut,
    status_code=201,
    summary="Upload one or more video files",
    description=(
        "multipart/form-data with one or more parts named `files`. Each file is streamed to the library, "
        "validated (extension, size, container signature, ffprobe) and returned as accepted or rejected. "
        "Accepted uploads are then turned into projects with POST /api/projects."
    ),
    openapi_extra={
        "requestBody": {
            "content": {"multipart/form-data": {"schema": {"type": "object", "properties": {"files": {"type": "array", "items": {"type": "string", "format": "binary"}}}}}},
            "required": True,
        }
    },
)
async def create_uploads(request: Request, settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> UploadBatchOut:
    results = await upload_service.receive(request, settings, lib)
    out = [
        UploadOut(
            upload_id=r.upload_id,
            filename=r.filename,
            size_bytes=r.size_bytes,
            status=r.status,  # type: ignore[arg-type]
            error=ErrorInfo(code=r.error_code, message=r.error_message or "") if r.error_code else None,
            warnings=r.warnings,
            media=camelize(r.probe),
            duplicate_of=r.duplicate_of,
        )
        for r in results
    ]
    accepted = sum(1 for r in out if r.status == "accepted")
    return UploadBatchOut(uploads=out, accepted=accepted, rejected=len(out) - accepted)


@router.get("/uploads/{upload_id}", response_model=UploadOut, summary="Get an upload")
def get_upload(upload_id: str) -> UploadOut:
    with read_session() as s:
        up = s.get(Upload, upload_id)
        if up is None:
            raise NotFound("Upload not found.")
        return UploadOut(upload_id=up.id, filename=up.original_filename, size_bytes=up.size_bytes, status="accepted" if up.status in ("accepted", "consumed") else "rejected", media=camelize(up.probe))


@router.delete("/uploads/{upload_id}", status_code=204, summary="Discard an upload that hasn't been turned into a project")
def delete_upload(upload_id: str, lib: Annotated[Library, Depends(deps.library)]) -> None:
    with write_session() as s:
        up = s.get(Upload, upload_id)
        if up is None:
            raise NotFound("Upload not found.")
        if up.status == "consumed" or up.project_id:
            raise InvalidState("This upload belongs to a project; delete the project instead.")
        up.status = "expired"
    remove_tree(lib.uploads / upload_id)
