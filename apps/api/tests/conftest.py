"""Shared fixtures. Test media is generated with the real ffmpeg binary (no downloads)."""

from __future__ import annotations

import os
import subprocess
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from clipforge.api.app import bootstrap, create_app
from clipforge.config import Settings

HEADERS = {"X-ClipForge-Client": "pytest"}


def ff(*args: str) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *args], check=True)


@pytest.fixture(scope="session")
def media(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    d = tmp_path_factory.mktemp("media")
    out = {
        "talk": d / "talk.mp4",
        "vertical": d / "vertical-noaudio.mov",
        "rotated": d / "phone-rotated.mp4",
        "ntsc": d / "ntsc.mkv",
        "webm": d / "clip.webm",
        "audio_only": d / "podcast-audio.mp4",
        "short": d / "blink.mp4",
        "corrupt": d / "broken.mp4",
        "fake_header": d / "fake.mp4",
        "text": d / "notes.mp4",
        "txt_ext": d / "readme.txt",
    }
    ff(
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=1280x720:r=30:d=4",
        "-f",
        "lavfi",
        "-i",
        "sine=f=440:d=4",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        str(out["talk"]),
    )
    ff("-f", "lavfi", "-i", "testsrc2=s=720x1280:r=25:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(out["vertical"]))
    ff("-display_rotation", "90", "-i", str(out["talk"]), "-c", "copy", str(out["rotated"]))
    ff(
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=640x360:r=30000/1001:d=3",
        "-f",
        "lavfi",
        "-i",
        "sine=f=220:d=3",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        str(out["ntsc"]),
    )
    ff(
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=320x240:r=24:d=2",
        "-f",
        "lavfi",
        "-i",
        "sine=f=330:d=2",
        "-c:v",
        "libvpx-vp9",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-b:v",
        "200k",
        "-c:a",
        "libopus",
        "-shortest",
        str(out["webm"]),
    )
    ff("-f", "lavfi", "-i", "sine=f=440:d=3", "-c:a", "aac", str(out["audio_only"]))
    ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=0.4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(out["short"]))
    out["corrupt"].write_bytes(os.urandom(200_000))
    out["fake_header"].write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + os.urandom(100_000))
    out["text"].write_text("this is not a video\n" * 500)
    out["txt_ext"].write_text("hello")
    return out


def make_settings(home: Path, **overrides: object) -> Settings:
    base: dict[str, object] = dict(
        home=home,
        embedded_worker=True,
        worker_concurrency=2,
        poll_interval_s=0.05,
        heartbeat_s=1,
        lease_s=5,
        retry_base_s=0.2,
        retry_cap_s=1.0,
        gc_interval_s=3600,
        min_free_bytes=0,
        thumbnail_count=4,
    )
    base.update(overrides)
    return Settings(**base)  # type: ignore[arg-type]


@pytest.fixture
def make_client(tmp_path: Path) -> Iterator[Callable[..., TestClient]]:
    clients: list[TestClient] = []

    def _make(**overrides: object) -> TestClient:
        settings = make_settings(tmp_path / f"lib{len(clients)}", **overrides)
        client = TestClient(create_app(settings), headers=HEADERS)
        client.__enter__()
        clients.append(client)
        return client

    yield _make
    for c in reversed(clients):
        c.__exit__(None, None, None)


@pytest.fixture
def client(make_client: Callable[..., TestClient]) -> TestClient:
    return make_client()


@pytest.fixture
def db(tmp_path: Path) -> Settings:
    """Library + migrated database without an app/worker (for queue unit tests)."""
    settings = make_settings(tmp_path / "lib", embedded_worker=False)
    bootstrap(settings)
    return settings


def upload(client: TestClient, *paths: Path) -> dict:
    files = [("files", (p.name, p.open("rb"), "application/octet-stream")) for p in paths]
    try:
        r = client.post("/api/uploads", files=files)
    finally:
        for _, (_, fh, _) in files:
            fh.close()
    assert r.status_code == 201, r.text
    return r.json()


def wait_for(fn: Callable[[], object], timeout: float = 20, interval: float = 0.1) -> object:
    deadline = time.monotonic() + timeout
    last: object = None
    while time.monotonic() < deadline:
        last = fn()
        if last:
            return last
        time.sleep(interval)
    raise AssertionError(f"condition not met within {timeout}s (last={last!r})")


def wait_project(client: TestClient, project_id: str, statuses: tuple[str, ...] = ("ready", "failed", "cancelled"), timeout: float = 30) -> dict:
    def _check() -> dict | None:
        p = client.get(f"/api/projects/{project_id}").json()
        return p if p["status"] in statuses else None

    return wait_for(_check, timeout)  # type: ignore[return-value]
