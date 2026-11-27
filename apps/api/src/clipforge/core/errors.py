"""Error taxonomy (docs/13-error-handling.md). Codes are a stable contract with the frontend."""

from __future__ import annotations

from typing import Any


class ClipForgeError(Exception):
    code = "INTERNAL"
    http_status = 500
    retryable = False

    def __init__(self, message: str, *, code: str | None = None, details: dict[str, Any] | None = None, retryable: bool | None = None, http_status: int | None = None):
        super().__init__(message)
        self.message = message
        if code:
            self.code = code
        if retryable is not None:
            self.retryable = retryable
        if http_status is not None:
            self.http_status = http_status
        self.details = details or {}


class InvalidInput(ClipForgeError):
    code = "INVALID_INPUT"
    http_status = 400


class NotFound(ClipForgeError):
    code = "NOT_FOUND"
    http_status = 404


class InvalidState(ClipForgeError):
    code = "INVALID_STATE"
    http_status = 409


class FileTooLarge(ClipForgeError):
    code = "FILE_TOO_LARGE"
    http_status = 413


class UnsupportedMedia(ClipForgeError):
    """The file is not a usable video. Never retryable."""

    code = "UNSUPPORTED_MEDIA"
    http_status = 422


class DiskLow(ClipForgeError):
    code = "DISK_LOW"
    http_status = 507
    retryable = True


class ToolMissing(ClipForgeError):
    code = "TOOL_MISSING"
    http_status = 503


class ToolFailed(ClipForgeError):
    """An external tool (ffmpeg/ffprobe) failed. Retryable once: usually transient (OOM, signal)."""

    code = "FFMPEG_FAILED"
    retryable = True


class JobCancelled(ClipForgeError):
    code = "JOB_CANCELLED"
    http_status = 409


class JobSuspended(ClipForgeError):
    """Raised by long-running handlers when the worker shuts down: requeue without failing."""

    code = "JOB_SUSPENDED"


class Forbidden(ClipForgeError):
    code = "FORBIDDEN"
    http_status = 403
