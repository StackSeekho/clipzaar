"""Live AI clip detection (Phase 4B), tested against streams we generate ourselves:
macOS `say` speech + an FFmpeg test pattern, served as a local HLS stream (finite or
real-time live). Uses the local faster-whisper `tiny` model on CPU (downloaded once).

Covers: chunked transcription, detection, clip creation only from available segments,
auto-render, mark-a-moment, rolling-buffer eviction with pinned clips, expiry of clips
whose media is gone, disabling live AI per recording and globally, and pure-function
units (config bounds, scoring, NMS, buffer coverage, captions)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from clipforge.live_ai import scoring
from clipforge.live_ai.buffer import Seg, contiguous_end, covering
from clipforge.live_ai.config import LiveAIConfig
from clipforge.live_ai.render import srt
from tests.conftest import wait_for
from tests.test_live import LIVE, LiveHls, rec, start, stop_and_wait, wait_rec

REPO = Path(__file__).resolve().parents[3]
MODELS = Path(os.environ.get("CLIPFORGE_TEST_MODELS", REPO / "data" / "models"))
SCRIPT = (
    "Here's the biggest mistake new streamers make. They never plan the first minute. "
    "Why does that matter? Because nobody stays if the opening is boring. "
    "So here is the trick. Start with a question your viewers actually care about. "
    "Then show them the answer within ten seconds. "
    "Honestly, this one change doubled my audience in three weeks. "
    "Listen, the second lesson is even more important. Keep every clip short and complete. "
)
AI = dict(
    whisper_model="tiny",
    models_path=MODELS,
    whisper_threads=4,
    live_ai_chunk_s=8,
    live_ai_chunk_overlap_s=2,
    live_ai_min_score=30.0,
    live_ai_max_concurrent=1,
)
needs_say = pytest.mark.skipif(shutil.which("say") is None, reason="macOS `say` generates the speech test stream")


# -- an owned speech stream ------------------------------------------------------------------
@pytest.fixture(scope="session")
def speech(tmp_path_factory: pytest.TempPathFactory) -> Path:
    if shutil.which("say") is None:
        pytest.skip("macOS `say` is needed to synthesize the speech stream")
    d = tmp_path_factory.mktemp("speech")
    aiff = d / "speech.aiff"
    subprocess.run(["say", "-r", "175", "-o", str(aiff), SCRIPT], check=True, timeout=60)
    return aiff


class SpeechHls(LiveHls):
    """LiveHls with speech audio instead of a sine tone (finite = VOD, else real-time loop)."""

    def __init__(self, root: Path, audio: Path, *, finite: bool):
        self.root, self.audio = root, audio
        self.root.mkdir(parents=True, exist_ok=True)
        from tests.test_live import _free_port

        self.port = _free_port()
        self.server = None
        args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]
        if not finite:
            args += ["-re"]
        args += ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30"]
        args += (["-i"] if finite else ["-stream_loop", "-1", "-i"]) + [str(audio)]
        args += ["-map", "0:v", "-map", "1:a", "-shortest"] if finite else ["-map", "0:v", "-map", "1:a"]
        args += ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "44100", "-f", "hls", "-hls_time", "1"]
        args += ["-hls_playlist_type", "vod"] if finite else ["-hls_list_size", "8", "-hls_flags", "delete_segments+omit_endlist"]
        args.append(str(root / "index.m3u8"))
        self.gen = subprocess.Popen(args, start_new_session=True)
        if finite:
            self.gen.wait(timeout=120)
        else:
            wait_for(lambda: (root / "index.m3u8").exists() and len(list(root.glob("*.ts"))) >= 3, timeout=20)
        self.start_server()


@pytest.fixture
def ai_client(make_client: Callable[..., TestClient]) -> Callable[..., TestClient]:
    def _make(**overrides: object) -> TestClient:
        return make_client(**{**LIVE, **AI, **overrides})

    return _make


@pytest.fixture
def short_buffer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(LiveAIConfig, "MIN_BUFFER_S", 10)


def ai_state(c: TestClient, rid: str) -> dict:
    return c.get(f"/api/recordings/{rid}/ai").json()


def wait_ai(c: TestClient, rid: str, cond: Callable[[dict], bool], timeout: float = 120) -> dict:
    deadline, last = time.monotonic() + timeout, None
    while time.monotonic() < deadline:
        last = ai_state(c, rid)
        if cond(last):
            return last
        time.sleep(0.5)
    raise AssertionError(f"live AI condition not met within {timeout}s: {last}")


def ffprobe(path: Path) -> dict:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)], capture_output=True, check=True)
    return json.loads(out.stdout)


# -- end to end ------------------------------------------------------------------------------
@needs_say
def test_detects_and_renders_clips_from_a_speech_stream(ai_client: Callable[..., TestClient], speech: Path, tmp_path: Path) -> None:
    stream = SpeechHls(tmp_path / "vod", speech, finite=True)
    try:
        c = ai_client()
        body = {"url": stream.url, "title": "Speech", "autoConvert": False, "ai": {"minClipS": 5, "maxClipS": 20, "detectionIntervalS": 15, "maxCandidates": 3, "autoRender": True, "aspect": "9:16"}}
        r = start(c, **body)
        rid = r["id"]
        assert r["aiEnabled"] is True and r["retainMode"] == "full"
        st = ai_state(c, rid)
        assert st["enabled"] and st["config"]["maxCandidates"] == 3 and st["status"] in ("starting", "listening", "transcribing")

        wait_rec(c, rid, lambda x: x["status"] == "completed", timeout=60)
        # A user-marked moment never counts toward (or gets replaced by) the AI's candidate cap.
        early = c.post(f"/api/recordings/{rid}/clips", json={"durationS": 6, "title": "mine"}).json()
        done = wait_ai(c, rid, lambda s: s["status"] == "done", timeout=180)
        assert done["words"] > 40 and done["chunks"] >= 3 and done["model"] == "faster-whisper tiny" and done["rtf"] is not None
        assert done["scorer"] == "heuristic-v1"  # no Ollama here: heuristics only

        text = " ".join(ch["text"] for ch in c.get(f"/api/recordings/{rid}/transcript").json()["chunks"]).lower()
        # whisper tiny is small: allow one miss, but the transcript must be the script
        found = [w for w in ("mistake", "streamers", "question", "viewers", "audience", "lesson") if w in text]
        assert len(found) >= 5, text
        # overlap merge: no word duplicated at chunk boundaries
        words = text.split()
        assert not any(words[i] == words[i + 1] == words[i + 2] for i in range(len(words) - 2)), text

        def ai_clips() -> list[dict] | None:
            cs = [x for x in c.get(f"/api/recordings/{rid}/clips").json() if x["origin"] == "live_ai"]
            return cs if cs and all(x["status"] == "rendered" for x in cs) else None

        clips = wait_for(ai_clips, timeout=120, interval=0.5)
        assert 1 <= len(clips) <= 3
        assert c.get(f"/api/clips/{early['id']}").json()["status"] == "candidate"
        for clip in clips:
            assert 5000 <= clip["durationMs"] <= 20500 and clip["score"] >= 30 and clip["breakdown"]["features"]["hook"] >= 0
            assert clip["origin"] == "live_ai" and clip["title"] and clip["transcript"] and clip["reason"]
        starts = sorted((x["startMs"], x["endMs"]) for x in clips)
        assert all(scoring.overlap_ratio(a, b) <= 0.5 for a, b in zip(starts, starts[1:], strict=False))  # NMS

        best = clips[0]
        lib = c.app.state.library  # type: ignore[attr-defined]
        f = c.get(best["fileUrl"], headers={"Range": "bytes=0-99"})
        assert f.status_code == 206
        mp4 = lib.root / "clips" / best["id"] / "clip.mp4"
        info = ffprobe(mp4)
        v = next(s for s in info["streams"] if s["codec_type"] == "video")
        assert abs(v["width"] / v["height"] - 9 / 16) < 0.02 and v["codec_name"] == "h264"
        assert any(s["codec_type"] == "audio" for s in info["streams"]) and any(s["codec_name"] == "mov_text" for s in info["streams"])
        assert abs(float(info["format"]["duration"]) * 1000 - best["durationMs"]) < 700
        assert c.get(best["thumbnailUrl"]).headers["content-type"] == "image/jpeg"
        assert "-->" in c.get(best["captionsUrl"]).text

        # Full mode: once live AI finished, segments were cleaned up (the MP4 has everything).
        assert not list((lib.root / "recordings" / rid / "segments").glob("*.ts"))
        # …and a candidate can still be rendered later from the finished MP4.
        marked = c.post(f"/api/recordings/{rid}/clips", json={"durationS": 8, "render": True})
        assert marked.status_code == 201, marked.text
        m = wait_for(lambda: (lambda x: x if x["status"] in ("rendered", "failed", "expired") else None)(c.get(f"/api/clips/{marked.json()['id']}").json()), timeout=60)
        assert m["status"] == "rendered" and m["origin"] == "live_mark", m

        listed = c.get("/api/clips", params={"recordingId": rid, "status": "rendered"}).json()
        assert {x["id"] for x in listed} >= {best["id"], m["id"]}
    finally:
        stream.close()


@needs_say
def test_rolling_buffer_live(ai_client: Callable[..., TestClient], speech: Path, tmp_path: Path, short_buffer: None) -> None:
    """Real-time stream: transcription keeps up, old segments are evicted, pinned clips
    keep theirs, an unpinned clip whose media left the buffer expires instead of rendering."""
    stream = SpeechHls(tmp_path / "live", speech, finite=False)
    try:
        # Detection is exercised elsewhere; here no auto-candidates (they'd pin random ranges),
        # so which segments survive is fully determined by the clips this test marks.
        c = ai_client(live_ai_min_score=101.0)
        body = {"url": stream.url, "autoConvert": False, "retainMode": "buffer", "ai": {"minClipS": 5, "maxClipS": 10, "detectionIntervalS": 15, "maxCandidates": 2, "bufferS": 40}}
        rid = start(c, **body)["id"]
        wait_rec(c, rid, lambda x: x["status"] == "recording" and x["durationMs"] >= 12000, timeout=40)
        first = wait_ai(c, rid, lambda s: s["words"] > 10, timeout=60)
        assert first["transcribedUntilMs"] > 0 and first["liveEdgeMs"] >= first["transcribedUntilMs"]

        # Mark a moment we then discard (unpinned → its segments can be evicted) …
        dropped = c.post(f"/api/recordings/{rid}/clips", json={"durationS": 6}).json()
        assert c.post(f"/api/clips/{dropped['id']}/discard").json()["status"] == "discarded"
        # … and, a little later (no shared segments), one we keep as a candidate: it pins its segments.
        wait_ai(c, rid, lambda s: s["liveEdgeMs"] >= dropped["endMs"] + 8000, timeout=30)
        pinned = c.post(f"/api/recordings/{rid}/clips", json={"durationS": 6, "title": "pin me"}).json()
        assert pinned["status"] == "candidate" and pinned["available"] and pinned["startMs"] >= dropped["endMs"]

        evicted = wait_ai(c, rid, lambda s: s["bufferStartMs"] >= dropped["endMs"], timeout=90)
        assert not c.get(f"/api/clips/{dropped['id']}").json()["available"]
        assert evicted["lagMs"] < 30000, evicted  # keeping up with live
        lib = c.app.state.library  # type: ignore[attr-defined]
        files = list((lib.root / "recordings" / rid / "segments").glob("*.ts"))
        # ~bufferS of 2 s segments plus the pinned ones, not the whole stream
        assert len(files) <= 40 / 2 + 8, len(files)
        assert c.get(f"/api/clips/{pinned['id']}").json()["available"] is True  # pinned survived

        # The discarded clip's media is gone → restoring it marks it expired; it can't render.
        restored = c.post(f"/api/clips/{dropped['id']}/restore").json()
        assert restored["status"] == "expired" and not restored["available"]
        assert c.post(f"/api/clips/{dropped['id']}/render").json()["error"]["code"] == "CLIP_NOT_RENDERABLE"
        # Trimming into the evicted range is refused.
        bad = c.patch(f"/api/clips/{pinned['id']}", json={"startMs": 0})
        assert bad.status_code == 400 and bad.json()["error"]["code"] == "RANGE_UNAVAILABLE"

        # The pinned candidate renders from the buffer while the stream is still live.
        rr = c.post(f"/api/clips/{pinned['id']}/render")
        assert rr.status_code == 202, rr.text
        try:
            done = wait_for(lambda: (lambda x: x if x["status"] in ("rendered", "failed", "expired") else None)(c.get(f"/api/clips/{pinned['id']}").json()), timeout=60)
        except AssertionError:
            job = c.get(f"/api/jobs/{rr.json()['renderJobId']}").json()
            raise AssertionError(f"{c.get(f'/api/clips/{pinned["id"]}').json()} {job}") from None
        assert done["status"] == "rendered", done

        final = stop_and_wait(c, rid, timeout=60)
        assert final["status"] == "completed"
        assert any(w.startswith("RING_BUFFER") for w in final["warnings"]), final["warnings"]
        assert final["durationMs"] <= 40000 + 6000  # the MP4 is the rolling window, not the whole stream
        end = wait_ai(c, rid, lambda s: s["status"] == "done", timeout=120)
        assert end["words"] > first["words"]
        assert not list((lib.root / "recordings" / rid / "segments").glob("*.ts"))  # nothing pinned any more
    finally:
        stream.close()


def test_live_ai_can_be_disabled(ai_client: Callable[..., TestClient], tmp_path: Path) -> None:
    hls = LiveHls(tmp_path / "hls")
    try:
        off = ai_client(live_ai_enabled=False)
        r = off.post("/api/recordings", json={"url": hls.url, "ai": {"enabled": True}})
        assert r.status_code == 409 and r.json()["error"]["code"] == "LIVE_AI_DISABLED"
        plain = start(off, url=hls.url, autoConvert=False)  # recording itself is unaffected
        assert plain["aiEnabled"] is False and ai_state(off, plain["id"])["status"] == "off"
        stop_and_wait(off, plain["id"])

        c = ai_client()
        rid = start(c, url=hls.url, autoConvert=False, ai={"minClipS": 5, "maxClipS": 20})["id"]
        wait_rec(c, rid, lambda x: x["status"] == "recording", timeout=30)
        wait_ai(c, rid, lambda s: s["status"] in ("listening", "transcribing") and s["jobStatus"] == "processing", timeout=60)
        st = c.patch(f"/api/recordings/{rid}/ai", json={"enabled": False}).json()
        assert st["enabled"] is False
        wait_ai(c, rid, lambda s: s["jobStatus"] in ("cancelled", "completed"), timeout=30)
        assert rec(c, rid)["status"] == "recording"  # recording continues
        # turn it back on mid-recording, with new options
        st = c.patch(f"/api/recordings/{rid}/ai", json={"enabled": True, "maxCandidates": 4}).json()
        assert st["enabled"] and st["config"]["maxCandidates"] == 4
        wait_ai(c, rid, lambda s: s["jobStatus"] == "processing", timeout=30)
        bad = c.patch(f"/api/recordings/{rid}/ai", json={"minClipS": 50, "maxClipS": 40})
        assert bad.status_code == 400 and bad.json()["error"]["code"] == "INVALID_AI_CONFIG"
        stop_and_wait(c, rid)
        wait_ai(c, rid, lambda s: s["status"] == "done", timeout=60)
        late = c.patch(f"/api/recordings/{rid}/ai", json={"enabled": False})
        assert late.status_code == 200
        assert c.patch(f"/api/recordings/{rid}/ai", json={"enabled": True}).json()["error"]["code"] == "NOT_RECORDING"
    finally:
        hls.close()


# -- units -------------------------------------------------------------------------------------
def test_config_bounds() -> None:
    d = {"minClipS": 15, "maxClipS": 60, "detectionIntervalS": 60, "maxCandidates": 10, "autoRender": False, "bufferS": 1800, "aspect": "9:16"}
    assert LiveAIConfig.build(d, {"maxClipS": 90}).maxClipS == 90
    assert LiveAIConfig.build(d, {"unknown": 1, "aspect": None}).aspect == "9:16"
    for bad in ({"minClipS": 60, "maxClipS": 30}, {"detectionIntervalS": 5}, {"maxCandidates": 0}, {"bufferS": 100}, {"bufferS": 300, "maxClipS": 120}, {"aspect": "4:3"}):
        with pytest.raises(Exception) as e:
            LiveAIConfig.build(d, bad)
        assert getattr(e.value, "code", "") == "INVALID_AI_CONFIG", bad


def _words(text: str, start: int = 0, step: int = 400) -> list[scoring.WordT]:
    return [(w, start + i * step, start + i * step + 300, 0.9) for i, w in enumerate(text.split())]


def test_scoring_and_selection() -> None:
    hooky = _words("Why do most streams fail? Nobody plans the first minute. Here's the fix you need. Ask one question and answer it fast.")
    dull = _words("and um so yeah like we were kind of you know doing the thing and then uh it was basically fine okay", start=60_000)
    sents = scoring.sentences(hooky + dull)
    assert sents[0].text.endswith("?") and len(sents) >= 4
    cands = scoring.generate(sents, 5_000, 20_000)
    assert cands and all(5_000 <= c.duration_ms <= 20_000 for c in cands)
    scored = [scoring.score(c, energy={}, target_ms=12_000) for c in cands]
    best = max(scored, key=lambda c: c.score)
    assert best.start_ms == 0 and best.features["hook"] > 0.5 and best.title.startswith("Why do most streams fail")
    d = scoring.score(scoring.Candidate(dull[0][1], dull[-1][2], dull), energy={}, target_ms=12_000)
    assert d.score < best.score and d.features["hook"] < best.features["hook"]
    picked = scoring.select(scored, [], limit=5, min_score=0)
    spans = [(c.start_ms, c.end_ms) for c in picked]
    assert all(scoring.overlap_ratio(a, b) <= 0.5 for i, a in enumerate(spans) for b in spans[i + 1 :])
    assert not scoring.select(scored, [(0, 90_000)], limit=5, min_score=0)  # all overlap an existing clip
    assert not scoring.select(scored, [], limit=5, min_score=101)


def test_text_dedupe() -> None:
    a = _words("Start with a question your viewers actually care about. Then show them the answer.")
    b = _words("Start with a question your viewers actually care about. Then show them the answer fast.", start=120_000)
    other = _words("Consistency beats quality, so stream on the same days every week.", start=240_000)
    cands = [scoring.score(scoring.Candidate(w[0][1], w[-1][2], w), energy={}, target_ms=6_000) for w in (a, b, other)]
    picked = scoring.select(cands, [], limit=5, min_score=0)
    assert len(picked) == 2 and {p.start_ms for p in picked} >= {240_000}  # the repeat was dropped
    assert not scoring.select(cands[1:2], [], limit=5, min_score=0, existing_texts=[cands[0].text])
    assert scoring.text_similarity("one two three four", "five six seven eight") == 0


def test_buffer_coverage_rules(tmp_path: Path) -> None:
    p = tmp_path / "x.ts"
    segs = [Seg(1, p, 0, 2000, False), Seg(2, p, 2000, 4000, False), Seg(3, p, 4000, 6000, True), Seg(5, p, 8000, 10000, False)]
    assert covering(segs, 500, 3500) == segs[:2]
    assert covering(segs, 1000, 5000) is None  # reconnect (discontinuity) inside
    assert covering(segs, 4500, 9000) is None  # segment 4 missing
    assert covering(segs, 8000, 10000) == segs[3:]
    assert covering(segs, 10000, 12000) is None  # not recorded yet
    assert covering(segs[1:], 0, 3000) is None  # evicted head
    assert contiguous_end(segs, 0) == 4000 and contiguous_end(segs, 4000) == 6000


def test_overlap_merge() -> None:
    from clipforge.live_ai.session import merge_words

    tail = [["because", 9000, 9300, 1], ["nobody", 9400, 9700, 1], ["stays", 9800, 9950, 1]]
    # the new chunk re-hears the overlap with drifted timestamps (stays ends after t=10000)
    heard = [["nobody", 9300, 9650, 1], ["stays", 9900, 10150, 1], ["if", 10200, 10300, 1], ["the", 10350, 10400, 1], ["opening", 10450, 10900, 1], ["is", 17900, 18000, 1]]
    got = merge_words(tail, heard, 10000, 17000)
    assert [w[0] for w in got] == ["if", "the", "opening"]  # nothing duplicated, nothing lost; "is" is past commit_end
    # a boundary word whisper places slightly *before* t is kept when aligned
    heard2 = [["stays", 9750, 9900, 1], ["if", 9910, 9990, 1], ["boring", 10100, 10500, 1]]
    assert [w[0] for w in merge_words(tail, heard2, 10000, 17000)] == ["if", "boring"]
    # nothing to align on → time cut; timestamps never go backwards
    got3 = merge_words(tail, [["hello", 9990, 10200, 1], ["world", 10300, 10600, 1]], 10000, 17000)
    assert [w[0] for w in got3] == ["hello", "world"] and got3[0][1] >= 9950
    assert [w[0] for w in merge_words([], heard, 10000, 17000)] == ["stays", "if", "the", "opening"]  # time cut keeps words within 150 ms of t


def test_captions_srt() -> None:
    words = [[w, i * 300, i * 300 + 250] for i, w in enumerate(["Hello", "there.", "This", "is", "a", "short", "caption", "test", "for", "clips", "today."])]
    out = srt(words)
    assert out.startswith("1\n00:00:00,000 --> ") and "Hello there." in out.split("\n\n")[0]
    assert all(len(block.split("\n")[2].split()) <= 7 for block in out.strip().split("\n\n"))


@pytest.fixture(autouse=True, scope="module")
def _models_dir() -> Iterator[None]:
    MODELS.mkdir(parents=True, exist_ok=True)
    yield
