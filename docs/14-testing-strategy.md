# 14 — Testing Strategy

## 1. Test pyramid

| Layer | Tooling | Scope | Runs |
|-------|---------|-------|------|
| **Unit** (Python) | pytest, hypothesis | Pure logic: candidate generation, heuristic features, NMS, boundary snapping, score combination, quota math, ASS generation and escaping, path/URL validation, crop smoothing, sentence merging, overlap merge for live | every commit, < 30 s |
| **Unit** (TS) | Vitest + React Testing Library | API client error mapping, SSE hook reconnect, formatters, editor store, key components | every commit |
| **Integration** (Python) | pytest + real ffmpeg + temp `CLIPFORGE_HOME` | Integrations with real binaries on tiny fixtures; job queue with a real SQLite file; API endpoints via `httpx` and the TestClient; stage handlers end to end | every commit (marked `integration`), < 3 min |
| **Model tests** | pytest markers `whisper`, `ollama`, `mediapipe` | Real faster-whisper `tiny`, real MediaPipe, real Ollama with a small model | local + nightly; skipped if the tool is missing |
| **E2E** | Playwright | UI flows against API + worker in **fake-pipeline mode** (stub stages give canned outputs fast) | PRs touching web or API |
| **Golden / regression** | pytest + JSON snapshots | Scoring ranking on fixed transcripts; caption ASS output; ffmpeg argv construction | every commit |
| **Benchmarks** | `pytest-benchmark` + custom runner | Real-time factor of each stage on reference media | nightly / before release |
| **Quality eval** | custom harness | Clip-ranking quality on a labeled set | when scoring changes |

## 2. Fixtures (generated, not downloaded)

`scripts/make-fixtures.sh` builds small, deterministic media with only local tools, so the repo stays small and there are no licensing worries:

* **Speech**: macOS `say -v Samantha -o speech.aiff "<script>"` with a scripted "podcast" containing known hooks, questions, and pauses. Mixed with ffmpeg `lavfi` `testsrc2` video. Gives a 60–120 s clip whose transcript and features we know.
* **Faces**: a short clip made from a few CC0 portrait images (committed, < 500 KB) panned across a 1920×1080 canvas with ffmpeg `overlay` expressions, so the face position is known per frame. This tests the reframe tracking error.
* **Scenes**: concatenating colors and patterns with hard cuts at known timestamps.
* **Edge cases**: audio-only, video-only, VFR, rotated (phone), HDR-tagged, a truncated or corrupt file, 0-second, very long (generated on the fly, 3 h of `anullsrc` with a black frame, made with `-c copy` loops), unicode filenames.
* **Live**: an ffmpeg loop serving a fixture as **local HLS** (`-re -stream_loop -1 … -f hls`) over a test HTTP server on 127.0.0.1, with the "allow local streams" test flag. This simulates live capture, stalls (pause the server), and reconnects.

Golden transcripts (`fixtures/transcripts/*.json`) let scoring tests run without whisper.

## 3. Key test suites

### Job queue (`tests/integration/test_queue.py`)
* Concurrent claim from 4 threads → no job claimed twice (property test over random schedules).
* Lease expiry → reaper requeues. Attempts go up, and `max_attempts` is respected.
* Chaining is atomic: a simulated crash after the handler returns but before commit → the job is re-run and the next stage is queued exactly once (idempotency key).
* Join: `transcribe` and `analyze` finish in either order → exactly one `score`.
* Cancel during an ffmpeg subprocess → the process group is killed within 6 s, the job is `cancelled`, and the quota is released.
* Sleep simulation (fake clock jump) → the worker re-claims its own job or the reaper retries it.

### Quota (`tests/unit/test_quota.py`)
* Reserve/commit/release state machine. Concurrent reservations don't overshoot. Day boundary in a non-UTC timezone. Commit with an actual amount above the estimate. Reconciler fixes entries orphaned by crashes. `-1` unlimited.

### Scoring (`tests/unit/scoring/*`)
* Candidates respect the duration bounds and sentence alignment, and contain no gaps over 3 s.
* Feature unit tests with hand-made inputs (e.g. a question opener → `hook` > a connector opener).
* NMS never returns clips with IoU over the threshold. Diversity buckets hold.
* **Golden ranking**: the fixed transcript plus recorded LLM responses (Ollama mocked with `respx` from a cassette) → the top 5 order matches the snapshot. A change requires updating the snapshot on purpose, with a note in the PR.
* Hypothesis: random transcripts → no exceptions, all scores in [0, 100], boundaries stay inside the media.

### LLM contract
* Schema validation rejects malformed responses. The retry-then-fallback path works. Prompt-injection strings in the transcript don't change the parsed output shape.
* With the `ollama` marker: the real model returns valid JSON for 20 sample excerpts (≥ 95% first-try validity, or the model is rejected as the default).

### Render
* argv builder snapshots (fallback choices, escaping).
* Integration: render a 5 s fixture to 9:16 → ffprobe checks 1080×1920, duration ±1 frame, audio present, loudness about −14 LUFS (±1.5), captions present (sample a frame where a caption should show and check non-background pixels in the caption box).
* Reframe accuracy on the face fixture: mean error between the crop center and the true face center < 6% of frame width. The crop never leaves the frame.

### API & security
* Error envelope shape for every error category. Host, Origin, and custom-header guards. Traversal attempts on upload filenames and local-path imports. SSRF IP blocks. Range requests on `/media`.

### E2E (Playwright, fake-pipeline mode)
1. Upload fixture → progress through every stage → clip grid shows N clips → open the editor → trim → re-render → export.
2. YouTube URL → inspect preview (mocked inspect endpoint) → live-video warning path.
3. Quota exceeded → clear error with the limit and reset time.
4. Backend down → global banner. Recovery.
5. Live session against the local HLS fixture (real capture, fake transcription) → Mark moment → clip appears.

## 4. Quality evaluation harness (`apps/api/eval/`)

* A **labeled set** of 10–20 videos the developer has rights to (their own content or CC-licensed), with 5–10 human-marked "good clip" spans each. Stored as span JSON. Media is referenced by path and **not committed**.
* Metrics: **Precision@5** and **Precision@10** (a hit means a predicted clip overlaps a labeled span with IoU ≥ 0.5), **nDCG@10**, boundary error (ms), and the share of clips that start on a connector.
* Used to choose the default Ollama model, whisper model, weights, and α in Phase 4, and to stop scoring changes from making things worse. Results go in `eval/results/{scoring_version}.json`.

## 5. Benchmarks

Reference machine profile recorded with every result (chip, RAM, macOS, ffmpeg version). Measured: download excluded; prepare_media, transcribe RTF for each whisper model, analyze, score (per LLM call), reframe and render per 30 s clip, live lag under steady state. Targets are in [06](06-video-processing-pipeline.md) §4 and [10](10-live-stream-architecture.md) §8.

## 6. CI

* GitHub Actions on `macos-14` (Apple Silicon): `uv sync`, `ruff`, `mypy --strict` (on `pipeline/`, `jobs/`, `services/`), pytest unit and integration (ffmpeg via Homebrew, cached), `pnpm lint`, `tsc --noEmit`, Vitest, Playwright e2e in fake-pipeline mode, a check that the OpenAPI types are fresh, `pip-audit`, and `bandit`.
* Model tests (`whisper`, `mediapipe`; `ollama` with a small model) run **nightly** with cached models.
* Coverage targets: ≥ 85% for `pipeline/scoring`, `jobs/`, `quota/`, `storage/`; ≥ 70% overall. Coverage isn't a gate for `integrations/`, which is covered by integration tests.
