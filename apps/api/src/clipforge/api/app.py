"""FastAPI application factory."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from clipforge import __version__
from clipforge.api.routes import clips, jobs, media, projects, recordings, sources, system, uploads
from clipforge.api.security import LocalOnlyMiddleware
from clipforge.config import Settings, get_settings
from clipforge.core.errors import ClipForgeError
from clipforge.core.util import setup_logging
from clipforge.db import migrate
from clipforge.db.session import init_engine
from clipforge.jobs.handlers import HANDLERS
from clipforge.jobs.worker import Worker
from clipforge.services.maintenance import run_maintenance
from clipforge.storage.library import Library

log = logging.getLogger(__name__)


def bootstrap(settings: Settings) -> Library:
    """Shared by the API and the standalone worker: library dirs, migrations, engine."""
    setup_logging()
    lib = Library(settings.root)
    lib.init()
    migrate.upgrade(settings.db_path)
    init_engine(settings.db_path)
    return lib


def make_worker(settings: Settings, lib: Library) -> Worker:
    return Worker(settings, lib, HANDLERS, maintenance=lambda: run_maintenance(settings, lib))


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        lib = bootstrap(settings)
        app.state.settings = settings
        app.state.library = lib
        run_maintenance(settings, lib)
        worker = None
        if settings.embedded_worker:
            worker = make_worker(settings, lib)
            worker.start()
        app.state.worker = worker
        log.info("ClipForge API ready · library %s · embedded worker %s", lib.root, "on" if worker else "off")
        try:
            yield
        finally:
            if worker:
                worker.stop()

    app = FastAPI(title="ClipForge API", version=__version__, lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)

    @app.exception_handler(ClipForgeError)
    async def _clipforge_error(request: Request, exc: ClipForgeError) -> JSONResponse:
        return JSONResponse(
            {"error": {"code": exc.code, "message": exc.message, "retryable": exc.retryable, "details": exc.details, "requestId": getattr(request.state, "request_id", None)}},
            status_code=exc.http_status,
        )

    @app.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        fields = [{"loc": ".".join(str(p) for p in e["loc"]), "message": e["msg"]} for e in exc.errors()]
        return JSONResponse(
            {"error": {"code": "INVALID_INPUT", "message": "The request is invalid.", "retryable": False, "details": {"fields": fields}, "requestId": getattr(request.state, "request_id", None)}},
            status_code=422,
        )

    @app.exception_handler(Exception)
    async def _unexpected(request: Request, exc: Exception) -> JSONResponse:
        log.exception("unhandled error on %s %s", request.method, request.url.path)
        return JSONResponse(
            {"error": {"code": "INTERNAL", "message": "Something went wrong on the ClipForge backend.", "retryable": True, "details": {}, "requestId": getattr(request.state, "request_id", None)}},
            status_code=500,
        )

    # Middleware order: CORS must wrap the local-only guard so preflights get CORS headers.
    app.add_middleware(LocalOnlyMiddleware, origins=settings.web_origins, require_client_header=settings.require_client_header)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.web_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "DELETE"],
        allow_headers=["content-type", "x-clipforge-client", "range"],
        expose_headers=["content-range", "accept-ranges", "content-length", "x-request-id"],
        max_age=600,
    )

    for module in (system, uploads, sources, recordings, clips, projects, jobs, media):
        app.include_router(module.router, prefix="/api")
    return app
