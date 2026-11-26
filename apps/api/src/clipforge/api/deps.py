from __future__ import annotations

from fastapi import Request

from clipforge.config import Settings
from clipforge.jobs.worker import Worker
from clipforge.storage.library import Library


def settings(request: Request) -> Settings:
    return request.app.state.settings


def library(request: Request) -> Library:
    return request.app.state.library


def worker(request: Request) -> Worker | None:
    return request.app.state.worker
