from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse

from clipforge.api import deps
from clipforge.core.errors import NotFound
from clipforge.db.session import read_session
from clipforge.services.projects import asset
from clipforge.storage.library import Library

router = APIRouter(tags=["media"])


@router.get("/media/{asset_id}", summary="Stream a media asset (supports HTTP Range for video seeking)", response_class=FileResponse)
def get_media(asset_id: str, lib: Annotated[Library, Depends(deps.library)]) -> FileResponse:
    with read_session() as s:
        a = asset(s, asset_id)
        path = lib.abs(a.rel_path)
        mime = a.mime
        immutable = a.kind != "source"
    if not path.exists():
        raise NotFound("The file for this asset is missing from the library.", code="ASSET_MISSING")
    headers = {
        "Cache-Control": "private, max-age=31536000, immutable" if immutable else "private, max-age=0",
        # localhost:3000 and localhost:8000 are the same site; other sites can't embed library media.
        "Cross-Origin-Resource-Policy": "same-site",
    }
    return FileResponse(path, media_type=mime, headers=headers)
