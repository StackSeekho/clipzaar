"""Live recording (Phase 4A) against sources we own: FFmpeg-generated HLS live streams
served locally, FFmpeg publishing to ClipForge's RTMP ingest, and a fake yt-dlp for
YouTube live. Covers start/stop, progress, reconnects, source end, max duration,
crash recovery (kill -9), graceful shutdown, conversion to projects and management."""

from __future__ import annotations

import functools
import http.server
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from tests.conftest import HEADERS, upload, wait_for, wait_project

FAKE = str(Path(__file__).parent / "fake_ytdlp.py")
LIVE = dict(
    live_allow_private_network=True, live_segment_s=2, live_stall_s=4, live_backoff_cap_s=1, live_reconnect_window_s=20, live_probe_timeout_s=10, live_max_concurrent=2, lease_s=5, heartbeat_s=1
)


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args: object) -> None:
        pass


class LiveHls:
    """An HLS live stream we own: FFmpeg generates it, a local HTTP server serves it."""

    def __init__(self, root: Path, *, finite_s: float | None = None):
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self.port = _free_port()
        self.finite_s = finite_s
        self.server: http.server.ThreadingHTTPServer | None = None
        args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]
        if finite_s is None:
            args += ["-re"]
        args += ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30", "-f", "lavfi", "-i", "sine=f=440"]
        if finite_s:
            args += ["-t", str(finite_s)]
        args += ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-f", "hls", "-hls_time", "1"]
        args += ["-hls_playlist_type", "vod"] if finite_s else ["-hls_list_size", "8", "-hls_flags", "delete_segments+omit_endlist"]
        args.append(str(root / "index.m3u8"))
        self.gen = subprocess.Popen(args, start_new_session=True)
        if finite_s:
            self.gen.wait(timeout=60)
        else:
            wait_for(lambda: (root / "index.m3u8").exists() and len(list(root.glob("*.ts"))) >= 3, timeout=20)
        self.start_server()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/index.m3u8"

    def start_server(self) -> None:
        handler = functools.partial(_Quiet, directory=str(self.root))
        http.server.ThreadingHTTPServer.allow_reuse_address = True
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", self.port), handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stop_server(self) -> None:
        if self.server:
            self.server.shutdown()
            self.server.server_close()
            self.server = None

    def close(self) -> None:
        self.stop_server()
        if self.gen.poll() is None:
            os.killpg(self.gen.pid, signal.SIGKILL)
            self.gen.wait()


@pytest.fixture
def hls(tmp_path: Path) -> Iterator[LiveHls]:
    stream = LiveHls(tmp_path / "hls")
    yield stream
    stream.close()


@pytest.fixture
def live(make_client: Callable[..., TestClient], media: dict[str, Path], monkeypatch: pytest.MonkeyPatch) -> Callable[..., TestClient]:
    monkeypatch.setenv("FAKE_YTDLP_SOURCE", str(media["talk"]))

    def _make(**overrides: object) -> TestClient:
        return make_client(**{**LIVE, "ytdlp_cmd": [sys.executable, FAKE], "ytdlp_js_runtime": "none", **overrides})

    return _make


def rec(c: TestClient, rid: str) -> dict:
    return c.get(f"/api/recordings/{rid}").json()


def wait_rec(c: TestClient, rid: str, cond: Callable[[dict], bool], timeout: float = 30) -> dict:
    def check() -> dict | None:
        r = rec(c, rid)
        return r if cond(r) else None

    return wait_for(check, timeout=timeout, interval=0.25)  # type: ignore[return-value]


def start(c: TestClient, **body: object) -> dict:
    r = c.post("/api/recordings", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def stop_and_wait(c: TestClient, rid: str, timeout: float = 40) -> dict:
    assert c.post(f"/api/recordings/{rid}/stop").status_code == 200
    return wait_rec(c, rid, lambda r: r["status"] in ("completed", "failed", "cancelled"), timeout)


# -- validation ---------------------------------------------------------------------


def test_validate_hls_source(live: Callable[..., TestClient], hls: LiveHls) -> None:
    r = live().post("/api/recordings/validate", json={"url": hls.url})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["ok"] and d["sourceType"] == "hls" and d["isLive"] is True
    assert d["video"]["codec"] == "h264" and d["video"]["width"] == 640 and d["audio"]["codec"] == "aac"


def test_validation_errors(live: Callable[..., TestClient], hls: LiveHls, tmp_path: Path) -> None:
    c = live()
    cases = [
        ({"url": "ftp://example.com/x.m3u8", "sourceType": "hls"}, "INVALID_URL"),
        ({"url": hls.url.replace("index.m3u8", "missing.m3u8")}, "SOURCE_NOT_FOUND"),
        ({"url": "http://nonexistent.invalid/live.m3u8"}, "SOURCE_UNREACHABLE"),
        ({"url": "rtmp://", "sourceType": "rtmp"}, "INVALID_URL"),
        ({"url": "https://www.youtube.com/watch?v=okVideo0001"}, "NOT_LIVE"),
        ({"url": "https://www.youtube.com/watch?v=upcoming001"}, "SOURCE_UPCOMING"),
        ({"url": "https://www.youtube.com/watch?v=privateVid1"}, "VIDEO_PRIVATE"),
        ({"url": "https://www.youtube.com/watch?v=membersOnly"}, "VIDEO_RESTRICTED"),
        ({"url": "x", "sourceType": "webcam"}, None),
    ]
    (hls.root / "notes.m3u8").write_text("this is not a playlist")
    cases.append(({"url": hls.url.replace("index", "notes")}, "NOT_A_STREAM"))
    for body, code in cases:
        r = c.post("/api/recordings/validate", json=body)
        assert r.status_code >= 400, (body, r.text)
        if code:
            assert r.json()["error"]["code"] == code, (body, r.json())
    blocked = live(live_allow_private_network=False).post("/api/recordings/validate", json={"url": hls.url})
    assert blocked.json()["error"]["code"] == "PRIVATE_NETWORK_BLOCKED"


def test_validate_youtube_live(live: Callable[..., TestClient], hls: LiveHls, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_YTDLP_LIVE_URL", hls.url)
    d = live().post("/api/recordings/validate", json={"url": "https://youtu.be/liveStream1"}).json()
    assert d["ok"] and d["sourceType"] == "youtube" and d["title"] == "Fake video liveStream1"


# -- recording lifecycle -----------------------------------------------------------------


def test_record_stop_finalize_and_convert(live: Callable[..., TestClient], hls: LiveHls) -> None:
    c = live()
    r = start(c, url=hls.url, title="My stream", settings={"aspect": "1:1"})
    assert r["status"] == "queued" and r["sourceType"] == "hls" and r["title"] == "My stream"
    rid = r["id"]
    running = wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] >= 5000 and x["sizeBytes"] > 0)
    assert running["segmentCount"] >= 1 and running["jobStatus"] == "processing" and running["elapsedMs"] > 0
    assert running["jobMessage"].startswith("Recording ·")

    done = stop_and_wait(c, rid)
    assert done["status"] == "completed" and done["stopReason"] == "user", done
    assert done["durationMs"] >= 5000 and done["media"]["video"]["width"] == 640 and done["media"]["hasAudio"]
    lib = c.app.state.library  # type: ignore[attr-defined]
    assert not list((lib.root / "recordings" / rid / "segments").glob("*.ts"))  # cleaned up

    # auto-convert → project processed by the normal pipeline
    assert done["projectId"]
    p = wait_project(c, done["projectId"])
    assert p["status"] == "ready" and p["sourceType"] == "live" and len(p["thumbnails"]) == 4 and p["settings"]["aspect"] == "1:1"
    assert [s["key"] for s in p["stages"]] == ["ingest", "probe", "thumbnails"]
    after = rec(c, rid)
    ranged = c.get(after["fileUrl"], headers={"Range": "bytes=0-99"})  # served from the project's copy
    assert ranged.status_code == 206 and len(ranged.content) == 100
    events = [e["message"] for e in c.get(f"/api/recordings/{rid}/events").json()]
    assert any("Recording saved" in m for m in events) and any("Created project" in m for m in events)


def test_manual_convert_and_management(live: Callable[..., TestClient], hls: LiveHls) -> None:
    c = live()
    rid = start(c, url=hls.url, autoConvert=False, keepSegments=True)["id"]
    wait_rec(c, rid, lambda x: x["durationMs"] >= 3000)
    assert c.delete(f"/api/recordings/{rid}").json()["error"]["code"] == "RECORDING_ACTIVE"
    done = stop_and_wait(c, rid)
    assert done["projectId"] is None and done["keepSegments"]
    lib = c.app.state.library  # type: ignore[attr-defined]
    assert list((lib.root / "recordings" / rid / "segments").glob("*.ts"))  # kept on request
    assert c.post(f"/api/recordings/{rid}/stop").json()["error"]["code"] == "NOT_RECORDING"

    r = c.post(f"/api/recordings/{rid}/convert", json={"name": "Converted later"})
    assert r.status_code == 201 and r.json()["name"] == "Converted later"
    pid = r.json()["id"]
    assert c.post(f"/api/recordings/{rid}/convert", json={}).json()["error"]["code"] == "ALREADY_CONVERTED"
    assert wait_project(c, pid)["status"] == "ready"
    listed = c.get("/api/recordings").json()
    assert [x["id"] for x in listed] == [rid]
    assert c.delete(f"/api/recordings/{rid}").status_code == 204
    assert c.get(f"/api/recordings/{rid}").status_code == 404
    assert c.get(f"/api/projects/{pid}").json()["status"] == "ready"  # the project keeps its own file


def test_reconnects_after_source_outage(live: Callable[..., TestClient], hls: LiveHls) -> None:
    c = live()
    rid = start(c, url=hls.url, autoConvert=False)["id"]
    before = wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] >= 4000)["durationMs"]
    hls.stop_server()
    wait_rec(c, rid, lambda x: x["status"] in ("reconnecting", "connecting"), timeout=30)
    time.sleep(2)
    hls.start_server()
    back = wait_rec(c, rid, lambda x: x["status"] == "recording" and x["reconnects"] >= 1 and x["durationMs"] > before + 2000, timeout=40)
    assert back["reconnects"] >= 1
    done = stop_and_wait(c, rid)
    assert done["status"] == "completed" and done["durationMs"] > before
    assert any(w.startswith("RECONNECTED") for w in done["warnings"])


def test_source_lost_for_good_keeps_what_was_recorded(live: Callable[..., TestClient], hls: LiveHls) -> None:
    c = live(live_reconnect_window_s=6)
    rid = start(c, url=hls.url, autoConvert=False)["id"]
    wait_rec(c, rid, lambda x: x["durationMs"] >= 4000)
    hls.close()
    done = wait_rec(c, rid, lambda x: x["status"] in ("completed", "failed"), timeout=60)
    assert done["status"] == "completed" and done["stopReason"] == "connection_lost"
    assert done["durationMs"] >= 4000 and any(w.startswith("CONNECTION_LOST") for w in done["warnings"])


def test_finite_stream_ends_on_its_own(live: Callable[..., TestClient], tmp_path: Path) -> None:
    vod = LiveHls(tmp_path / "vod", finite_s=6)
    try:
        c = live()
        rid = start(c, url=vod.url, autoConvert=False)["id"]
        done = wait_rec(c, rid, lambda x: x["status"] in ("completed", "failed"), timeout=40)
        assert done["status"] == "completed" and done["stopReason"] == "source_ended"
        assert 5000 <= done["durationMs"] <= 7500
    finally:
        vod.close()


def test_max_duration_stops_automatically(live: Callable[..., TestClient], hls: LiveHls) -> None:
    c = live()
    rid = start(c, url=hls.url, maxDurationS=10, autoConvert=False)["id"]
    done = wait_rec(c, rid, lambda x: x["status"] in ("completed", "failed"), timeout=45)
    assert done["status"] == "completed" and done["stopReason"] == "max_duration"
    assert 8000 <= done["durationMs"] <= 13000


def test_rtmp_local_ingest(live: Callable[..., TestClient], media: dict[str, Path]) -> None:
    c = live()
    r = start(c, sourceType="rtmp_listen", title="OBS")
    rid, ingest = r["id"], r["ingest"]
    assert ingest["server"].startswith("rtmp://127.0.0.1:") and ingest["streamKey"] and ingest["url"].endswith(ingest["streamKey"])
    wait_rec(c, rid, lambda x: x["status"] == "waiting", timeout=15)
    time.sleep(1)
    pub = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-re", "-i", str(media["talk"]), "-c", "copy", "-f", "flv", ingest["url"]], timeout=60, check=False)
    assert pub.returncode == 0
    after = wait_rec(c, rid, lambda x: x["status"] == "waiting" and x["durationMs"] >= 3000, timeout=20)
    assert after["reconnects"] >= 1  # publisher left; ClipForge listens again for OBS to come back
    done = stop_and_wait(c, rid)
    assert done["status"] == "completed" and done["durationMs"] >= 3000 and done["media"]["video"]["width"] == 1280


def test_youtube_live_recording(live: Callable[..., TestClient], hls: LiveHls, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_YTDLP_LIVE_URL", hls.url)
    c = live()
    rid = start(c, url="https://www.youtube.com/watch?v=liveStream1", autoConvert=False)["id"]
    wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] >= 3000)
    done = stop_and_wait(c, rid)
    assert done["status"] == "completed" and done["sourceType"] == "youtube" and done["title"] == "Fake video liveStream1"


def test_youtube_live_separate_audio_and_video(live: Callable[..., TestClient], hls: LiveHls, monkeypatch: pytest.MonkeyPatch) -> None:
    """YouTube live serves video-only and audio-only HLS; both inputs are recorded together."""
    monkeypatch.setenv("FAKE_YTDLP_LIVE_URL", hls.url)
    monkeypatch.setenv("FAKE_YTDLP_LIVE_AUDIO_URL", hls.url)
    c = live()
    rid = start(c, url="https://www.youtube.com/watch?v=liveStream1", autoConvert=False)["id"]
    wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] >= 3000)
    done = stop_and_wait(c, rid)
    assert done["status"] == "completed" and done["media"]["hasAudio"] and done["media"]["video"]["width"] == 640


def test_stop_before_start_cancels(live: Callable[..., TestClient], hls: LiveHls) -> None:
    c = live(embedded_worker=False)
    rid = start(c, url=hls.url)["id"]
    r = c.post(f"/api/recordings/{rid}/stop").json()
    assert r["status"] == "cancelled" and r["jobStatus"] == "cancelled"


def test_recordings_do_not_block_processing(live: Callable[..., TestClient], hls: LiveHls, media: dict[str, Path]) -> None:
    c = live(worker_concurrency=1, live_max_concurrent=2)
    rids = [start(c, url=hls.url, autoConvert=False)["id"] for _ in range(2)]
    for rid in rids:
        wait_rec(c, rid, lambda x: x["status"] == "recording")
    uid = upload(c, media["talk"])["uploads"][0]["uploadId"]
    pid = c.post("/api/projects", json={"uploadId": uid}).json()["id"]
    assert wait_project(c, pid, timeout=30)["status"] == "ready"  # general slot free despite two recordings
    slots = {s["resourceClass"]: s for s in c.get("/api/jobs").json()["slots"]}
    assert slots["live"]["busy"] == 2 and slots["live"]["total"] == 2
    for rid in rids:
        assert stop_and_wait(c, rid)["status"] == "completed"


def test_graceful_shutdown_suspends_and_resumes(live: Callable[..., TestClient], hls: LiveHls) -> None:
    from clipforge.api.app import make_worker

    c = live()
    rid = start(c, url=hls.url, autoConvert=False)["id"]
    before = wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] >= 4000)["durationMs"]
    worker = c.app.state.worker  # type: ignore[attr-defined]
    worker.stop(timeout=30)
    suspended = rec(c, rid)
    job = c.get(f"/api/jobs/{suspended['jobId']}").json()
    assert job["status"] == "queued" and job["attempts"] == 0  # not counted as a failure
    w2 = make_worker(c.app.state.settings, c.app.state.library)  # type: ignore[attr-defined]
    w2.start()
    try:
        wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] > before + 2000, timeout=40)
        done = stop_and_wait(c, rid)
        assert done["status"] == "completed" and done["durationMs"] > before
    finally:
        w2.stop()


def test_worker_crash_recovery_kill_9(live: Callable[..., TestClient], hls: LiveHls) -> None:
    """kill -9 the worker mid-recording: its FFmpeg is orphaned; the next worker kills the
    orphan, rebuilds the segment list from disk and keeps recording."""
    c = live(embedded_worker=False)
    settings = c.app.state.settings  # type: ignore[attr-defined]
    env = {
        **os.environ,
        "CLIPFORGE_HOME": str(settings.home),
        "CLIPFORGE_LIVE_ALLOW_PRIVATE_NETWORK": "true",
        "CLIPFORGE_LIVE_SEGMENT_S": "2",
        "CLIPFORGE_LIVE_STALL_S": "4",
        "CLIPFORGE_LIVE_BACKOFF_CAP_S": "1",
        "CLIPFORGE_LEASE_S": "4",
        "CLIPFORGE_HEARTBEAT_S": "1",
        "CLIPFORGE_POLL_INTERVAL_S": "0.1",
        "CLIPFORGE_MIN_FREE_BYTES": "0",
    }

    def spawn() -> subprocess.Popen[bytes]:
        return subprocess.Popen([sys.executable, "-m", "clipforge.cli", "worker"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    rid = start(c, url=hls.url, autoConvert=False)["id"]
    w1 = spawn()
    w2 = None
    try:
        r1 = wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] >= 4000, timeout=40)
        os.kill(w1.pid, signal.SIGKILL)
        w1.wait()
        w2 = spawn()
        resumed = wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] > r1["durationMs"] + 4000, timeout=60)
        assert resumed["status"] == "recording"
        events = [e["message"] for e in c.get(f"/api/recordings/{rid}/events").json()]
        assert any("Resuming recording" in m for m in events)
        assert any("orphaned FFmpeg" in m for m in events)
        done = stop_and_wait(c, rid, timeout=60)
        assert done["status"] == "completed" and done["durationMs"] > r1["durationMs"]
        # Only one FFmpeg wrote segments: indices are unique and contiguous enough to join.
        assert done["media"]["durationMs"] >= r1["durationMs"]
    finally:
        for w in (w1, w2):
            if w and w.poll() is None:
                w.send_signal(signal.SIGTERM)
                try:
                    w.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    w.kill()


def test_health_and_headers(live: Callable[..., TestClient]) -> None:
    c = live()
    assert TestClient(c.app).post("/api/recordings", json={"url": "x"}).status_code == 403  # client header required
    assert c.get("/api/recordings").json() == []
    assert HEADERS
