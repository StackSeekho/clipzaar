"""Project creation → job processing → status tracking, end to end with real files."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from clipforge.core.errors import ToolFailed, UnsupportedMedia
from clipforge.jobs import handlers
from clipforge.jobs.worker import JobContext
from tests.conftest import upload, wait_for, wait_project


def create(client: TestClient, path: Path, **body: object) -> dict:
    uid = upload(client, path)["uploads"][0]["uploadId"]
    r = client.post("/api/projects", json={"uploadId": uid, **body})
    assert r.status_code == 201, r.text
    return r.json()


def test_upload_to_ready_project(client: TestClient, media: dict[str, Path]) -> None:
    p = create(client, media["talk"], name="Founder talk", settings={"targetDurationS": 60, "aspect": "1:1"})
    assert p["status"] == "queued" and p["job"]["status"] == "queued" and p["name"] == "Founder talk"
    assert p["settings"]["targetDurationS"] == 60

    done = wait_project(client, p["id"])
    assert done["status"] == "ready", done
    assert done["job"]["status"] == "completed" and done["job"]["progress"] == 1
    assert [s["state"] for s in done["stages"]] == ["done", "done", "done"]
    assert done["resolution"] == "1280×720" and done["fps"] == 30 and done["hasAudio"] is True
    assert done["media"]["audio"][0]["codec"] == "aac"
    assert done["posterUrl"] and len(done["thumbnails"]) == 4
    assert all(t["width"] == 480 and t["height"] == 270 for t in done["thumbnails"])
    times = [t["tMs"] for t in done["thumbnails"]]
    assert times == sorted(times)

    poster = client.get(done["posterUrl"])
    assert poster.status_code == 200 and poster.headers["content-type"] == "image/jpeg" and poster.content[:2] == b"\xff\xd8"
    ranged = client.get(done["sourceVideoUrl"], headers={"Range": "bytes=0-99"})
    assert ranged.status_code == 206 and len(ranged.content) == 100 and ranged.headers["content-range"].startswith("bytes 0-99/")

    # the upload file moved into the project; nothing left in uploads/
    lib = client.app.state.library  # type: ignore[attr-defined]
    assert (lib.project_dir(p["id"]) / "source" / "source.mp4").exists()
    assert not any(lib.uploads.rglob("*.mp4"))

    events = client.get(f"/api/projects/{p['id']}/events").json()
    messages = [e["message"] for e in events]
    assert "Job queued" in messages and "Completed" in messages
    newest = events[0]["id"]
    assert client.get(f"/api/projects/{p['id']}/events", params={"after": newest}).json() == []


def test_vertical_rotated_and_webm(client: TestClient, media: dict[str, Path]) -> None:
    ids = [create(client, media[k])["id"] for k in ("vertical", "rotated", "webm")]
    results = [wait_project(client, i) for i in ids]
    assert [r["status"] for r in results] == ["ready", "ready", "ready"]
    vertical, rotated, webm = results
    assert vertical["resolution"] == "720×1280" and vertical["hasAudio"] is False
    assert any(w.startswith("NO_AUDIO") for w in vertical["warnings"])
    assert rotated["resolution"] == "720×1280"
    assert rotated["thumbnails"][0]["width"] < rotated["thumbnails"][0]["height"]  # thumbnails are upright
    assert webm["media"]["video"]["codec"] == "vp9"


def test_list_jobs_and_slots(client: TestClient, media: dict[str, Path]) -> None:
    p = create(client, media["talk"])
    wait_project(client, p["id"])
    body = client.get("/api/jobs").json()
    assert body["workersOnline"] == 1 and body["slots"][0]["total"] == 2
    job = body["jobs"][0]
    assert job["projectName"] == p["name"] and job["status"] == "completed" and job["attempts"] == 1
    assert client.get("/api/jobs", params={"status": "failed"}).json()["jobs"] == []
    assert client.get(f"/api/jobs/{job['id']}").json()["id"] == job["id"]
    assert len(client.get(f"/api/jobs/{job['id']}/events").json()) >= 5


def test_upload_cannot_be_used_twice_and_duplicates_are_flagged(client: TestClient, media: dict[str, Path]) -> None:
    uid = upload(client, media["talk"])["uploads"][0]["uploadId"]
    assert client.post("/api/projects", json={"uploadId": uid}).status_code == 201
    r = client.post("/api/projects", json={"uploadId": uid})
    assert r.status_code == 409 and r.json()["error"]["code"] == "UPLOAD_ALREADY_USED"
    again = upload(client, media["talk"])["uploads"][0]
    assert again["status"] == "accepted" and again["duplicateOf"]["name"] == "talk"


def test_validation_errors(client: TestClient) -> None:
    r = client.post("/api/projects", json={"uploadId": "upl_missing"})
    assert r.status_code == 404 and r.json()["error"]["code"] == "UPLOAD_NOT_FOUND"
    r = client.post("/api/projects", json={"uploadId": "x", "settings": {"targetDurationS": 45}})
    assert r.status_code == 422 and r.json()["error"]["code"] == "INVALID_INPUT"
    assert client.get("/api/projects/prj_nope").status_code == 404
    assert client.get("/api/media/ast_nope").status_code == 404


# --- failure, retry, cancellation ---------------------------------------------


@pytest.fixture
def patch_handler(monkeypatch: pytest.MonkeyPatch) -> Callable[[Callable[[JobContext], dict | None]], None]:
    def _patch(fn: Callable[[JobContext], dict | None]) -> None:
        monkeypatch.setitem(handlers.HANDLERS, "ingest_upload", fn)

    return _patch


def test_transient_failure_is_retried_automatically(client: TestClient, media: dict[str, Path], patch_handler) -> None:  # type: ignore[no-untyped-def]
    calls: list[int] = []
    real = handlers.ingest_upload

    def flaky(ctx: JobContext) -> dict | None:
        calls.append(ctx.job.attempts)
        if len(calls) < 2:
            raise ToolFailed("ffmpeg was killed by signal 9", code="FFMPEG_KILLED")
        return real(ctx)

    patch_handler(flaky)
    p = create(client, media["talk"])
    done = wait_project(client, p["id"])
    assert done["status"] == "ready" and done["job"]["attempts"] == 2 and calls == [1, 2]
    events = [e["message"] for e in client.get(f"/api/projects/{p['id']}/events").json()]
    assert any("FFMPEG_KILLED" in m and "retry 2/3" in m for m in events)


def test_retries_exhausted_then_manual_retry(client: TestClient, media: dict[str, Path], patch_handler) -> None:  # type: ignore[no-untyped-def]
    real = handlers.ingest_upload
    failing = {"on": True}

    def handler(ctx: JobContext) -> dict | None:
        if failing["on"]:
            raise ToolFailed("ffmpeg exited with code 1", code="FFMPEG_FAILED")
        return real(ctx)

    patch_handler(handler)
    p = create(client, media["talk"])
    failed = wait_project(client, p["id"])
    assert failed["status"] == "failed" and failed["job"]["attempts"] == 3
    assert failed["error"]["code"] == "FFMPEG_FAILED" and failed["error"]["retryable"] is True

    failing["on"] = False
    r = client.post(f"/api/projects/{p['id']}/retry")
    assert r.status_code == 200 and r.json()["status"] == "queued"
    done = wait_project(client, p["id"])
    assert done["status"] == "ready" and done["error"] is None


def test_permanent_failure_is_not_retried(client: TestClient, media: dict[str, Path], patch_handler) -> None:  # type: ignore[no-untyped-def]
    def handler(ctx: JobContext) -> dict | None:
        raise UnsupportedMedia("The video has no readable frame size.", code="MEDIA_CORRUPT")

    patch_handler(handler)
    p = create(client, media["talk"])
    failed = wait_project(client, p["id"])
    assert failed["status"] == "failed" and failed["job"]["attempts"] == 1
    assert failed["error"] == {"code": "MEDIA_CORRUPT", "message": "The video has no readable frame size.", "retryable": False}


def test_unexpected_exception_is_contained(client: TestClient, media: dict[str, Path], patch_handler) -> None:  # type: ignore[no-untyped-def]
    def handler(ctx: JobContext) -> dict | None:
        raise KeyError("boom")

    patch_handler(handler)
    p = create(client, media["talk"])
    failed = wait_project(client, p["id"])
    assert failed["status"] == "failed" and failed["error"]["code"] == "INTERNAL" and failed["job"]["attempts"] == 3
    # The API and worker keep working afterwards.
    assert client.get("/api/system/health").status_code == 200


def test_cancel_running_job(client: TestClient, media: dict[str, Path], patch_handler) -> None:  # type: ignore[no-untyped-def]
    started = threading.Event()

    def slow(ctx: JobContext) -> dict | None:
        ctx.stage("probe", "Working slowly")
        started.set()
        for _ in range(200):
            ctx.progress(0.2)
            time.sleep(0.05)
        return {}

    patch_handler(slow)
    p = create(client, media["talk"])
    assert started.wait(10)
    assert client.get(f"/api/projects/{p['id']}").json()["job"]["status"] == "preparing"
    r = client.post(f"/api/projects/{p['id']}/cancel")
    assert r.status_code == 200
    done = wait_project(client, p["id"], timeout=10)
    assert done["status"] == "cancelled" and done["job"]["status"] == "cancelled"
    assert client.post(f"/api/projects/{p['id']}/cancel").json()["error"]["code"] == "NOTHING_TO_CANCEL"


def test_cancel_kills_ffmpeg_subprocess(client: TestClient, media: dict[str, Path], patch_handler) -> None:  # type: ignore[no-untyped-def]
    from clipforge.media import ffmpeg

    started = threading.Event()

    def long_ffmpeg(ctx: JobContext) -> dict | None:
        ctx.stage("thumbnails", "Long encode", status="processing")
        started.set()
        ffmpeg.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=60", "-t", "600", "-f", "null", "-"], timeout_s=120, is_cancelled=ctx.is_cancelled)
        return {}

    patch_handler(long_ffmpeg)
    p = create(client, media["talk"])
    assert started.wait(10)
    t0 = time.monotonic()
    client.post(f"/api/projects/{p['id']}/cancel")
    done = wait_project(client, p["id"], timeout=15)
    assert done["status"] == "cancelled" and time.monotonic() - t0 < 8


def test_cancel_queued_job_without_worker(make_client: Callable[..., TestClient], media: dict[str, Path]) -> None:
    c = make_client(embedded_worker=False)
    p = create(c, media["talk"])
    r = c.post(f"/api/jobs/{p['job']['id']}/cancel")
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    assert c.get(f"/api/projects/{p['id']}").json()["status"] == "cancelled"
    health = {h["name"]: h for h in c.get("/api/system/health").json()["checks"]}
    assert health["Job worker"]["status"] == "error"


def test_delete_project_purges_files(client: TestClient, media: dict[str, Path]) -> None:
    from clipforge.services.maintenance import run_maintenance

    p = create(client, media["talk"])
    wait_project(client, p["id"])
    lib = client.app.state.library  # type: ignore[attr-defined]
    assert lib.project_dir(p["id"]).exists()
    assert client.delete(f"/api/projects/{p['id']}").status_code == 204
    assert client.get(f"/api/projects/{p['id']}").status_code == 404
    assert all(x["id"] != p["id"] for x in client.get("/api/projects").json())
    stats = run_maintenance(client.app.state.settings, lib)  # type: ignore[attr-defined]
    assert stats["projects_purged"] == 1 and not lib.project_dir(p["id"]).exists()


def test_missing_source_fails_cleanly(client: TestClient, media: dict[str, Path], patch_handler) -> None:  # type: ignore[no-untyped-def]
    lib = client.app.state.library  # type: ignore[attr-defined]
    real = handlers.ingest_upload

    def remove_then_run(ctx: JobContext) -> dict | None:
        for f in lib.uploads.rglob("source.*"):
            f.unlink()
        return real(ctx)

    patch_handler(remove_then_run)
    p = create(client, media["talk"])
    failed = wait_project(client, p["id"])
    assert failed["status"] == "failed" and failed["error"]["code"] == "SOURCE_MISSING"
    assert failed["stages"][0]["state"] == "failed"


def test_usage_and_storage(client: TestClient, media: dict[str, Path]) -> None:
    p = create(client, media["talk"])
    wait_project(client, p["id"])
    usage = client.get("/api/usage/today").json()
    metrics = {m["key"]: m for m in usage["metrics"]}
    assert metrics["jobs_started"]["committed"] == 1 and metrics["source_minutes"]["committed"] == 1
    assert len(usage["history"]) == 14
    storage = client.get("/api/system/storage").json()
    cats = {c["key"]: c["bytes"] for c in storage["categories"]}
    assert cats["sources"] == media["talk"].stat().st_size and cats["artifacts"] > 0


def test_worker_resumes_after_restart(make_client: Callable[..., TestClient], media: dict[str, Path]) -> None:
    """Jobs queued while no worker runs are processed once one starts — nothing is lost."""
    c = make_client(embedded_worker=False)
    p = create(c, media["talk"])
    settings = c.app.state.settings  # type: ignore[attr-defined]
    from clipforge.api.app import make_worker

    worker = make_worker(settings, c.app.state.library)  # type: ignore[attr-defined]
    worker.start()
    try:
        done = wait_project(c, p["id"])
        assert done["status"] == "ready"
    finally:
        worker.stop()
    wait_for(lambda: True)
