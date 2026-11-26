from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from clipforge.core.errors import Forbidden
from clipforge.storage.library import Library


def test_state_changes_require_client_header(client: TestClient) -> None:
    r = client.post("/api/projects", json={"uploadId": "x"}, headers={"X-ClipForge-Client": ""})
    # an empty header still counts as present; drop it entirely:
    r = TestClient(client.app).post("/api/projects", json={"uploadId": "x"})
    assert r.status_code == 403 and r.json()["error"]["code"] == "MISSING_CLIENT_HEADER"


def test_foreign_origin_and_host_are_rejected(client: TestClient) -> None:
    r = client.get("/api/projects", headers={"Origin": "https://evil.example"})
    assert r.status_code == 403 and r.json()["error"]["code"] == "FORBIDDEN_ORIGIN"
    r = client.get("/api/projects", headers={"Host": "rebind.attacker.example"})
    assert r.status_code == 403 and r.json()["error"]["code"] == "FORBIDDEN_HOST"
    r = client.get("/api/projects", headers={"Origin": "http://localhost:3000"})
    assert r.status_code == 200 and r.headers["access-control-allow-origin"] == "http://localhost:3000"


def test_cors_preflight_for_web_app(client: TestClient) -> None:
    r = client.options("/api/uploads", headers={"Origin": "http://localhost:3000", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-clipforge-client"})
    assert r.status_code == 200 and "x-clipforge-client" in r.headers["access-control-allow-headers"].lower()


def test_library_paths_cannot_escape(tmp_path: Path) -> None:
    lib = Library(tmp_path.resolve())
    lib.init()
    with pytest.raises(Forbidden):
        lib.abs("../outside.txt")
    with pytest.raises(Forbidden):
        lib.project_dir("../../etc")
    assert lib.abs("projects/x").is_relative_to(lib.root)


def test_error_envelope_shape(client: TestClient) -> None:
    body = client.get("/api/projects/nope").json()
    assert set(body["error"]) == {"code", "message", "retryable", "details", "requestId"}
