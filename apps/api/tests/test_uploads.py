"""Upload API: streaming, multi-file, validation and limits — with real video files."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

from fastapi.testclient import TestClient

from tests.conftest import upload


def test_single_upload_extracts_metadata(client: TestClient, media: dict[str, Path]) -> None:
    body = upload(client, media["talk"])
    assert body["accepted"] == 1 and body["rejected"] == 0
    u = body["uploads"][0]
    assert u["status"] == "accepted" and u["uploadId"].startswith("upl_")
    assert u["sizeBytes"] == media["talk"].stat().st_size
    m = u["media"]
    assert m["video"]["width"] == 1280 and m["video"]["height"] == 720 and m["video"]["fps"] == 30
    assert m["hasAudio"] is True and m["durationMs"] > 3900
    assert u["warnings"] == []


def test_multiple_files_with_mixed_results(client: TestClient, media: dict[str, Path]) -> None:
    body = upload(client, media["talk"], media["vertical"], media["webm"], media["corrupt"], media["text"], media["audio_only"], media["txt_ext"], media["short"])
    by_name = {u["filename"]: u for u in body["uploads"]}
    assert body["accepted"] == 3 and body["rejected"] == 5
    assert by_name["vertical-noaudio.mov"]["warnings"][0].startswith("NO_AUDIO")
    assert by_name["broken.mp4"]["error"]["code"] == "UNSUPPORTED_FILE_TYPE"  # failed the signature check
    assert by_name["notes.mp4"]["error"]["code"] == "UNSUPPORTED_FILE_TYPE"
    assert by_name["podcast-audio.mp4"]["error"]["code"] == "NO_VIDEO_STREAM"
    assert by_name["readme.txt"]["error"]["code"] == "UNSUPPORTED_FILE_TYPE"
    assert by_name["blink.mp4"]["error"]["code"] == "MEDIA_TOO_SHORT"
    for u in body["uploads"]:
        if u["status"] == "rejected":
            assert u["uploadId"] is None


def test_rejected_files_leave_nothing_on_disk(client: TestClient, media: dict[str, Path]) -> None:
    upload(client, media["corrupt"], media["fake_header"], media["audio_only"])
    uploads_dir = client.app.state.library.uploads  # type: ignore[attr-defined]
    assert list(uploads_dir.iterdir()) == []


def test_file_size_limit(make_client: Callable[..., TestClient], media: dict[str, Path]) -> None:
    c = make_client(max_upload_bytes=500_000)
    body = upload(c, media["talk"], media["webm"])
    by_name = {u["filename"]: u for u in body["uploads"]}
    assert by_name["talk.mp4"]["error"]["code"] == "FILE_TOO_LARGE"
    assert by_name["clip.webm"]["status"] == "accepted"


def test_request_too_large_is_refused_before_reading(make_client: Callable[..., TestClient]) -> None:
    c = make_client(max_upload_bytes=1000, max_files_per_request=1)
    r = c.post("/api/uploads", content=b"x" * 5000, headers={"content-type": "multipart/form-data; boundary=zz"})
    assert r.status_code == 413 and r.json()["error"]["code"] == "FILE_TOO_LARGE"


def test_too_many_files(make_client: Callable[..., TestClient], media: dict[str, Path]) -> None:
    c = make_client(max_files_per_request=2)
    files = [("files", (f"v{i}.mp4", media["talk"].read_bytes(), "video/mp4")) for i in range(3)]
    r = c.post("/api/uploads", files=files)
    assert r.status_code == 400 and r.json()["error"]["code"] == "TOO_MANY_FILES"


def test_not_multipart_and_no_files(client: TestClient) -> None:
    r = client.post("/api/uploads", json={"x": 1})
    assert r.status_code == 400 and r.json()["error"]["code"] == "INVALID_CONTENT_TYPE"
    r = client.post("/api/uploads", data={"name": "only a field"}, files={"dummy": (None, "x")})
    assert r.status_code == 400 and r.json()["error"]["code"] == "NO_FILES"


def test_filename_is_sanitised(client: TestClient, media: dict[str, Path]) -> None:
    r = client.post("/api/uploads", files=[("files", ("../../etc/evil\x07name.mp4", media["talk"].read_bytes(), "video/mp4"))])
    u = r.json()["uploads"][0]
    assert u["filename"] == "evilname.mp4" and u["status"] == "accepted"
    lib = client.app.state.library  # type: ignore[attr-defined]
    stored = list(lib.uploads.rglob("*.mp4"))
    assert len(stored) == 1 and stored[0].name == "source.mp4" and stored[0].is_relative_to(lib.root)


def test_disk_guard(make_client: Callable[..., TestClient], media: dict[str, Path]) -> None:
    c = make_client(min_free_bytes=10**18)
    r = c.post("/api/uploads", files=[("files", ("a.mp4", media["talk"].read_bytes(), "video/mp4"))])
    assert r.status_code == 507 and r.json()["error"]["code"] == "DISK_LOW"


def test_discard_upload(client: TestClient, media: dict[str, Path]) -> None:
    uid = upload(client, media["talk"])["uploads"][0]["uploadId"]
    assert client.delete(f"/api/uploads/{uid}").status_code == 204
    r = client.post("/api/projects", json={"uploadId": uid})
    assert r.status_code == 409 and r.json()["error"]["code"] == "UPLOAD_NOT_USABLE"
