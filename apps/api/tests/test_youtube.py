"""YouTube import: URL validation, inspection, eligibility, error mapping, download job,
progress, retries/resume, cancellation — offline, via tests/fake_ytdlp.py."""

from __future__ import annotations

import sys
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from clipforge.core.errors import InvalidInput
from clipforge.media import youtube
from clipforge.services import youtube_sources
from tests.conftest import wait_for, wait_project

FAKE = str(Path(__file__).parent / "fake_ytdlp.py")


@pytest.fixture(autouse=True)
def _clear_cache() -> Iterator[None]:
    youtube_sources.clear_cache()
    yield
    youtube_sources.clear_cache()


@pytest.fixture
def yt(make_client: Callable[..., TestClient], media: dict[str, Path], monkeypatch: pytest.MonkeyPatch) -> Callable[..., TestClient]:
    monkeypatch.setenv("FAKE_YTDLP_SOURCE", str(media["talk"]))
    monkeypatch.setenv("FAKE_YTDLP_DELAY", "0.01")

    def _make(**overrides: object) -> TestClient:
        return make_client(**{"ytdlp_cmd": [sys.executable, FAKE], "ytdlp_js_runtime": "none", **overrides})

    return _make


def url(vid: str) -> str:
    return f"https://www.youtube.com/watch?v={vid}"


# -- URL parsing -------------------------------------------------------------


@pytest.mark.parametrize(
    "raw",
    [
        "https://www.youtube.com/watch?v=jNQXAC9IVRw",
        "https://youtube.com/watch?v=jNQXAC9IVRw&t=12s&list=PL123",
        "youtube.com/watch?v=jNQXAC9IVRw",
        "https://m.youtube.com/watch?v=jNQXAC9IVRw",
        "https://youtu.be/jNQXAC9IVRw?si=abc",
        "https://www.youtube.com/shorts/jNQXAC9IVRw",
        "https://www.youtube.com/live/jNQXAC9IVRw?feature=share",
        "https://www.youtube.com/embed/jNQXAC9IVRw",
        "https://www.youtube-nocookie.com/embed/jNQXAC9IVRw",
        "https://music.youtube.com/watch?v=jNQXAC9IVRw",
        "jNQXAC9IVRw",
    ],
)
def test_url_variants_normalise(raw: str) -> None:
    assert youtube.parse_url(raw) == ("jNQXAC9IVRw", "https://www.youtube.com/watch?v=jNQXAC9IVRw")


@pytest.mark.parametrize(
    ("raw", "code"),
    [
        ("", "INVALID_URL"),
        ("https://vimeo.com/12345", "UNSUPPORTED_SOURCE_HOST"),
        ("https://evil.com/watch?v=jNQXAC9IVRw", "UNSUPPORTED_SOURCE_HOST"),
        ("file:///etc/passwd", "UNSUPPORTED_SOURCE_HOST"),
        ("https://www.youtube.com/playlist?list=PL123", "NOT_A_VIDEO_URL"),
        ("https://www.youtube.com/@somechannel", "NOT_A_VIDEO_URL"),
        ("https://www.youtube.com/watch?v=short", "INVALID_URL"),
        ("https://www.youtube.com/watch?v=jNQXAC9IVRw;rm -rf", "INVALID_URL"),
    ],
)
def test_bad_urls(raw: str, code: str) -> None:
    with pytest.raises(InvalidInput) as e:
        youtube.parse_url(raw)
    assert e.value.code == code


@pytest.mark.parametrize(
    ("stderr", "code", "retryable"),
    [
        ("ERROR: [youtube] x: Private video. Sign in if you've been granted access", "VIDEO_PRIVATE", False),
        ("ERROR: [youtube] x: Join this channel to get access to members-only content", "VIDEO_RESTRICTED", False),
        ("ERROR: [youtube] x: Sign in to confirm your age", "AGE_RESTRICTED", False),
        ("ERROR: [youtube] x: Video unavailable", "VIDEO_UNAVAILABLE", False),
        ("ERROR: [youtube] x: This video is DRM protected", "DRM_PROTECTED", False),
        ("ERROR: [youtube] x: The uploader has not made this video available in your country", "GEO_RESTRICTED", False),
        ("ERROR: unable to download video data: HTTP Error 429: Too Many Requests", "RATE_LIMITED", True),
        ("ERROR: [youtube] x: Unable to download webpage: <urlopen error timed out>", "NETWORK_ERROR", True),
        ("ERROR: [youtube] x: Sign in to confirm you’re not a bot", "YOUTUBE_BOT_CHECK", False),
        ("ERROR: [youtube] x: This live event will begin in 3 hours", "SOURCE_UPCOMING", False),
        ("ERROR: something unexpected", "DOWNLOAD_FAILED", True),
    ],
)
def test_error_classification(stderr: str, code: str, retryable: bool) -> None:
    err = youtube.classify("WARNING: noise\n" + stderr)
    assert (err.code, err.retryable) == (code, retryable)


# -- inspect -----------------------------------------------------------------


def test_inspect_public_video(yt: Callable[..., TestClient]) -> None:
    c = yt()
    r = c.post("/api/sources/youtube/inspect", json={"url": "https://youtu.be/okVideo0001"})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["videoId"] == "okVideo0001" and d["url"] == url("okVideo0001")
    assert d["title"] == "Fake video okVideo0001" and d["channel"] == "Fake Channel"
    assert d["durationMs"] == 4000 and d["uploadDate"] == "2007-01-01" and d["chapters"] == 2
    assert d["formatLabel"] == "720p" and d["estimatedBytes"] == 2_800_000
    assert d["eligible"] is True and d["ineligible"] is None and d["duplicateOf"] is None


def test_recorded_livestream_is_eligible_with_warning(yt: Callable[..., TestClient]) -> None:
    d = yt().post("/api/sources/youtube/inspect", json={"url": url("recordedLv1")}).json()
    assert d["liveStatus"] == "was_live" and d["eligible"] is True
    assert any(w.startswith("RECORDED_LIVESTREAM") for w in d["warnings"])


@pytest.mark.parametrize(
    ("vid", "code"),
    [
        ("liveStream1", "SOURCE_IS_LIVE"),
        ("upcoming001", "SOURCE_UPCOMING"),
        ("postLive001", "SOURCE_PROCESSING"),
        ("drmVideo001", "DRM_PROTECTED"),
        ("tooLong0001", "MEDIA_TOO_LONG"),
        ("premiumOnly", "VIDEO_RESTRICTED"),
    ],
)
def test_ineligible_videos_are_described_not_downloaded(yt: Callable[..., TestClient], vid: str, code: str) -> None:
    c = yt()
    d = c.post("/api/sources/youtube/inspect", json={"url": url(vid)}).json()
    assert d["eligible"] is False and d["ineligible"]["code"] == code
    r = c.post("/api/projects", json={"source": {"type": "youtube", "url": url(vid)}})
    assert r.status_code == 422 and r.json()["error"]["code"] == code
    assert c.get("/api/projects").json() == []


@pytest.mark.parametrize(
    ("vid", "code", "status"),
    [
        ("privateVid1", "VIDEO_PRIVATE", 422),
        ("membersOnly", "VIDEO_RESTRICTED", 422),
        ("ageGated001", "AGE_RESTRICTED", 422),
        ("unavailabl1", "VIDEO_UNAVAILABLE", 422),
        ("geoBlocked1", "GEO_RESTRICTED", 422),
        ("networkErr1", "NETWORK_ERROR", 502),
        ("botCheck001", "YOUTUBE_BOT_CHECK", 429),
    ],
)
def test_inspect_errors(yt: Callable[..., TestClient], vid: str, code: str, status: int) -> None:
    r = yt().post("/api/sources/youtube/inspect", json={"url": url(vid)})
    assert r.status_code == status and r.json()["error"]["code"] == code
    assert "ytdlp" in r.json()["error"]["details"]


def test_inspect_rejects_bad_url_without_running_ytdlp(yt: Callable[..., TestClient]) -> None:
    r = yt(ytdlp_cmd=["/nonexistent/yt-dlp"]).post("/api/sources/youtube/inspect", json={"url": "https://vimeo.com/1"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "UNSUPPORTED_SOURCE_HOST"


# -- import job ----------------------------------------------------------------


def create(c: TestClient, vid: str, **body: object) -> dict:
    r = c.post("/api/projects", json={"source": {"type": "youtube", "url": url(vid)}, **body})
    assert r.status_code == 201, r.text
    return r.json()


def test_youtube_import_end_to_end(yt: Callable[..., TestClient]) -> None:
    c = yt()
    p = create(c, "okVideo0001", settings={"aspect": "1:1"})
    assert p["sourceType"] == "youtube" and p["externalId"] == "okVideo0001" and p["name"] == "Fake video okVideo0001"
    assert p["channel"] == "Fake Channel" and p["sourceMeta"]["uploadDate"] == "2007-01-01"
    assert [s["key"] for s in p["stages"]] == ["download", "probe", "thumbnails"]

    done = wait_project(c, p["id"])
    assert done["status"] == "ready", done
    assert [s["state"] for s in done["stages"]] == ["done", "done", "done"]
    assert done["resolution"] == "1280×720" and done["hasAudio"] is True  # real metadata from ffprobe, not YouTube's claim
    assert done["sourceVideoUrl"] and len(done["thumbnails"]) == 4 and done["posterUrl"]
    lib = c.app.state.library  # type: ignore[attr-defined]
    assert (lib.project_dir(p["id"]) / "source" / "source.mp4").exists()
    assert not (lib.project_dir(p["id"]) / "download").exists()  # scratch cleaned up
    messages = [e["message"] for e in c.get(f"/api/projects/{p['id']}/events").json()]
    assert any(m.startswith("Downloading") or "Connecting" in m for m in messages)

    dup = c.post("/api/sources/youtube/inspect", json={"url": url("okVideo0001")}).json()
    assert dup["duplicateOf"]["project_id"] == p["id"]


def test_download_progress_is_reported(yt: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_YTDLP_DELAY", "0.05")
    c = yt()
    p = create(c, "slowVideo01")
    seen: list[tuple[float, str]] = []

    def check() -> bool:
        cur = c.get(f"/api/projects/{p['id']}").json()
        st = cur["stages"][0]
        if st["state"] == "running" and st["message"] and st["message"].startswith("Downloading"):
            seen.append((st["progress"], st["message"]))
        return len({round(x, 4) for x, _ in seen}) >= 3  # three distinct progress values

    wait_for(check, timeout=20, interval=0.15)
    assert max(x for x, _ in seen) > min(x for x, _ in seen) >= 0
    assert "MB" in seen[-1][1] and "/s" in seen[-1][1] and "left" in seen[-1][1]
    c.post(f"/api/projects/{p['id']}/cancel")
    wait_project(c, p["id"], timeout=10)


def test_network_failure_retries_and_resumes(yt: Callable[..., TestClient]) -> None:
    c = yt()
    p = create(c, "flakyNet001")
    done = wait_project(c, p["id"], timeout=30)
    assert done["status"] == "ready" and done["job"]["attempts"] == 2
    events = [e["message"] for e in c.get(f"/api/projects/{p['id']}/events").json()]
    assert any("NETWORK_ERROR" in m and "retry 2/3" in m for m in events)


def test_resume_keeps_partial_download_between_attempts(yt: Callable[..., TestClient], tmp_path: Path) -> None:
    c = yt(job_max_attempts=1)
    lib = c.app.state.library  # type: ignore[attr-defined]
    p = create(c, "flakyNet001")
    failed = wait_project(c, p["id"])
    assert failed["status"] == "failed" and failed["error"]["code"] == "NETWORK_ERROR" and failed["error"]["retryable"] is True
    assert failed["stages"][0]["state"] == "failed"
    part = lib.project_dir(p["id"]) / "download" / "source.f136.mp4.part"
    assert part.exists()  # partial download survives the failure
    c.post(f"/api/projects/{p['id']}/retry")
    assert wait_project(c, p["id"])["status"] == "ready"


def test_permanent_download_failure_after_retries(yt: Callable[..., TestClient]) -> None:
    c = yt()
    p = create(c, "dlFails0001")
    failed = wait_project(c, p["id"], timeout=30)
    assert failed["status"] == "failed" and failed["job"]["attempts"] == 3
    assert failed["error"]["code"] == "DOWNLOAD_FAILED"


def test_cancel_kills_download_and_retry_works(yt: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_YTDLP_DELAY", "0.1")
    c = yt()
    p = create(c, "slowVideo01")
    wait_for(lambda: c.get(f"/api/projects/{p['id']}").json()["job"]["progress"] > 0.05, timeout=15)
    t0 = time.monotonic()
    c.post(f"/api/projects/{p['id']}/cancel")
    done = wait_project(c, p["id"], timeout=10)
    assert done["status"] == "cancelled" and time.monotonic() - t0 < 5
    monkeypatch.setenv("FAKE_YTDLP_DELAY", "0")
    assert c.post(f"/api/projects/{p['id']}/retry").status_code == 200
    assert wait_project(c, p["id"], timeout=30)["status"] == "ready"
    lib = c.app.state.library  # type: ignore[attr-defined]
    assert not any(lib.tmp.iterdir())


def test_inspection_is_cached_for_create(yt: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    c = yt()
    calls: list[str] = []
    real = youtube.inspect

    def counting(*a: object, **kw: object) -> youtube.Inspection:
        calls.append("x")
        return real(*a, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(youtube, "inspect", counting)
    c.post("/api/sources/youtube/inspect", json={"url": url("okVideo0001")})
    create(c, "okVideo0001")
    assert len(calls) == 1


def test_create_requires_exactly_one_source(yt: Callable[..., TestClient]) -> None:
    c = yt()
    r = c.post("/api/projects", json={})
    assert r.status_code == 400 and r.json()["error"]["code"] == "INVALID_INPUT"
    r = c.post("/api/projects", json={"uploadId": "upl_x", "source": {"type": "youtube", "url": url("okVideo0001")}})
    assert r.status_code == 400


def test_health_reports_ytdlp(yt: Callable[..., TestClient]) -> None:
    checks = {h["name"]: h for h in yt().get("/api/system/health").json()["checks"]}
    assert checks["yt-dlp"]["status"] == "ok" and checks["yt-dlp"]["detail"] == "2099.01.01-fake"
    assert checks["JS runtime"]["status"] == "warn"


def test_concurrent_imports(yt: Callable[..., TestClient]) -> None:
    c = yt()
    ids = [create(c, "okVideo0001")["id"]]
    youtube_sources.clear_cache()
    ids.append(create(c, "recordedLv1")["id"])
    results: list[str] = []
    threads = [threading.Thread(target=lambda i=i: results.append(wait_project(c, i)["status"])) for i in ids]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert results == ["ready", "ready"]
