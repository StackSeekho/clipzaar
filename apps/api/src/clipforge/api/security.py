"""Local-API hardening (docs/12-security.md §2).

* Host allow-list       → defeats DNS rebinding (a public domain resolving to 127.0.0.1)
* Origin allow-list     → state-changing requests only from the ClipForge web app
* X-ClipForge-Client    → custom header a cross-site form/no-cors request can't send
"""

from __future__ import annotations

import uuid

from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
ALLOWED_HOSTS = {"127.0.0.1", "localhost", "[::1]", "testserver"}


def _error(status: int, code: str, message: str, request_id: str) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message, "retryable": False, "details": {}, "requestId": request_id}}, status_code=status)


class LocalOnlyMiddleware(BaseHTTPMiddleware):
    def __init__(self, app, *, origins: list[str], require_client_header: bool):  # type: ignore[no-untyped-def]
        super().__init__(app)
        self.origins = set(origins)
        self.require_client_header = require_client_header

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        request_id = uuid.uuid4().hex[:12]
        request.state.request_id = request_id
        host = (request.headers.get("host") or "").rsplit(":", 1)[0] if not (request.headers.get("host") or "").startswith("[") else (request.headers.get("host") or "").split("]")[0] + "]"
        if host not in ALLOWED_HOSTS:
            return _error(403, "FORBIDDEN_HOST", "Requests must be addressed to localhost.", request_id)
        origin = request.headers.get("origin")
        if origin and origin not in self.origins and origin != "null":
            return _error(403, "FORBIDDEN_ORIGIN", "This origin is not allowed to use the ClipForge API.", request_id)
        if request.method not in SAFE_METHODS:
            if origin == "null":
                return _error(403, "FORBIDDEN_ORIGIN", "This origin is not allowed to use the ClipForge API.", request_id)
            if self.require_client_header and request.headers.get("x-clipforge-client") is None:
                return _error(403, "MISSING_CLIENT_HEADER", "State-changing requests need the X-ClipForge-Client header.", request_id)
        response = await call_next(request)
        response.headers["X-Request-Id"] = request_id
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        return response
