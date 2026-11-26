# 04 — Backend Modules (FastAPI + Python)

## 1. Layering

```
api (routers, schemas)  ─┐
                         ├─▶ services ─▶ db.repositories ─▶ SQLite
jobs.handlers ───────────┘        │
        │                         └─▶ storage, quota
        └─▶ pipeline.* (stages) ─▶ integrations.* ─▶ ffmpeg / yt-dlp / whisper / ollama / mediapipe
```

* **Dependencies point one way.** `pipeline` and `integrations` don't know about the database or HTTP.
* **Services own transactions.** One unit of work per service call: `with uow() as tx:`.
* Everything is synchronous Python except the HTTP layer. FastAPI routes that touch SQLite are `def` (they run in the threadpool). SSE endpoints are `async` and poll the database in a thread.

## 2. Module reference

### `clipforge.config`
`Settings` (pydantic-settings), read from env and `.env`: `CLIPFORGE_HOME`, `CLIPFORGE_EXPORT_DIR`, `API_HOST=127.0.0.1`, `API_PORT=8000`, `WEB_ORIGINS`, `OLLAMA_URL`, `OLLAMA_MODEL`, `WHISPER_MODEL`, `WHISPER_COMPUTE_TYPE=int8`, worker limits per resource class, disk thresholds, max upload size, and allowed source hosts. User-editable runtime settings (defaults and quotas) live in the database `settings` table and override defaults from the file.

### `clipforge.core`
* `errors.py`: the `ClipForgeError` hierarchy with `code`, `retryable`, and `user_message` (see [13](13-error-handling.md)).
* `ids.py`: ULIDs for every entity (sortable by time, safe in URLs and paths).
* `logging.py`: structured JSON logs; a contextvar sets `job_id`/`project_id` on every log line.
* `clock.py`: a clock that can be faked in tests (used for quota days and leases).
* `events.py`: `emit(job_id, stage, progress, message, level)` writes to `job_events`.

### `clipforge.db`
* `session.py`: the engine with `PRAGMA journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`, `synchronous=NORMAL`. The `uow()` context manager. `BEGIN IMMEDIATE` for writes that must not race (claiming jobs, reserving quota).
* `models/`: SQLAlchemy 2.0 typed models (see [05](05-database-schema.md)).
* `repositories/`: one per aggregate (`ProjectRepo`, `JobRepo`, `ClipRepo`, `QuotaRepo`, …). Queries live here and nowhere else.
* `migrations/`: Alembic; run automatically on API startup (`clipforge migrate` to run by hand).

### `clipforge.api`
| Router | Endpoints (prefix `/api`) |
|--------|---------------------------|
| `system` | `GET /system/health`, `GET /system/doctor`, `GET /system/models`, `GET /system/storage` |
| `sources` | `POST /sources/inspect` (yt-dlp metadata only, no download) |
| `uploads` | `POST /uploads` (streamed multipart → `source/`), returns `upload_id` |
| `projects` | `POST /projects`, `GET /projects`, `GET /projects/{id}`, `DELETE /projects/{id}`, `POST /projects/{id}/retry`, `POST /projects/{id}/cancel`, `GET /projects/{id}/events` (SSE), `GET /projects/{id}/transcript`, `GET /projects/{id}/waveform` |
| `clips` | `GET /projects/{id}/clips`, `POST /projects/{id}/clips` (manual), `GET/PATCH/DELETE /clips/{id}`, `POST /clips/{id}/feedback`, `POST /clips/{id}/render`, `POST /clips/{id}/export` |
| `renders` | `GET /renders/{id}` |
| `jobs` | `GET /jobs`, `GET /jobs/{id}`, `POST /jobs/{id}/cancel`, `POST /jobs/{id}/retry`, `GET /jobs/events` (SSE, global) |
| `live` | `POST /live/sessions`, `GET /live/sessions/{id}`, `POST /live/sessions/{id}/stop`, `POST /live/sessions/{id}/mark`, `GET /live/sessions/{id}/events` (SSE), `POST /live/sessions/{id}/suggestions/{sid}/accept` |
| `quota` | `GET /quota/today`, `GET/PUT /quota/policies` |
| `settings` | `GET/PUT /settings` |
| `media` | `GET /media/{asset_id}` (Range, the right content type, `Cache-Control: private`) |

Cross-cutting pieces: the error-handler middleware (turns exceptions into the error envelope), the Host/Origin guard (see [12](12-security.md)), a request ID, and CORS.

### `clipforge.services`
* `ProjectService`: creates a project from a source spec, picks the pipeline plan, queues the first stage, handles retry/cancel/delete (soft delete, then GC).
* `ClipService`: list and edit clips, manual clips from transcript spans, recording feedback, queuing render/export jobs.
* `QuotaService`: `check`, `reserve`, `commit`, `release`, `usage_today` (see [09](09-daily-quota-system.md)).
* `StorageService`: path resolution, asset registration, disk-space checks, usage stats (see [11](11-storage-management.md)).
* `LiveService`: start/stop sessions, mark moments, accept suggestions.
* `SettingsService`: merges file defaults with database overrides; validates.

### `clipforge.jobs`
* `queue.py`: `SqliteJobQueue`: `enqueue`, `claim`, `heartbeat`, `complete`, `fail`, `cancel`, `requeue_expired`.
* `registry.py`: maps `job.type` to its handler and declares each type's `resource_class`, `max_attempts`, timeout, and the next stage in the pipeline plan.
* `worker.py`: the loop, per-class slots, a heartbeat thread, graceful shutdown on SIGTERM.
* `handlers/`: one module per job type. Each loads inputs from the database and storage, calls the `pipeline` stage, saves outputs, and returns the result (see [07](07-job-processing.md)).
* `context.py`: `JobContext`, passed to stages: `progress(p, msg)`, `check_cancelled()`, `workdir`, `logger`, and a subprocess runner that ties ffmpeg's life to the job's.

### `clipforge.pipeline` (stage implementations)
| Package | Key functions |
|---------|---------------|
| `ingest` | `youtube.download(url, dest, ctx)`, `upload.finalize(tmp, dest)`, `local_path.import_(path, dest, mode=copy\|reference)` |
| `media` | `probe(path) -> MediaInfo`, `make_proxy(src, dst)`, `extract_audio(src, dst, sr=16000)`, `thumbnail(src, t, dst)`, `waveform_peaks(wav)` |
| `transcribe` | `Transcriber` protocol; `FasterWhisperTranscriber.transcribe(wav, lang, ctx) -> Transcript` (segments + words) |
| `analysis` | `scenes.detect(proxy) -> list[Scene]`, `audio.features(wav) -> AudioFeatures` (RMS loudness, silences, peaks) |
| `scoring` | `candidates.generate(...)`, `heuristics.score(...)`, `llm.video_brief(...)`, `llm.rate(...)`, `select.nms_top_n(...)`, `refine.snap_boundaries(...)` (see [08](08-clip-scoring-algorithm.md)) |
| `reframe` | `Reframer` protocol; `FaceTrackReframer.plan(video, start, end, aspect) -> CropPath`; `CenterReframer` |
| `captions` | `build_ass(words, style, canvas) -> str`; style presets from `assets/caption_styles/*.json` |
| `render` | `render_clip(src, start, end, crop_path, ass, preset, dst, ctx)`: builds the ffmpeg filter graph |

### `clipforge.live`
`CaptureSupervisor` (yt-dlp → ffmpeg segmenter, restart with backoff), `SegmentWatcher` (follows the segment list CSV), `RollingTranscriber`, `RollingAnalyzer`, `MomentMarker`. See [10](10-live-stream-architecture.md).

### `clipforge.integrations`
Thin, typed wrappers. **These are the only places subprocesses are spawned or external runtimes called.**
* `ffmpeg.py`: `run(args, ctx, timeout)`. Starts the process in its own process group (so cancel can kill the group), parses `-progress pipe:1` into progress callbacks, and keeps the last 200 lines of stderr for error reports.
* `ffprobe.py`: JSON probe.
* `ytdlp.py`: metadata extraction and download with allowed extractors, rate limit, and retries. Only argument lists are passed (`--` before the URL).
* `ollama.py`: `chat(model, messages, schema, options)`, with timeouts, a health check, `list_models()`, and JSON validation through Pydantic.
* `whisper.py`: lazy model singleton per (model, compute_type) inside the worker process.
* `mediapipe_face.py`: creates the detector from a checksummed `.tflite` file.

### `clipforge.storage`
`paths.py` (builds every path from IDs and refuses anything that resolves outside `CLIPFORGE_HOME`), `atomic.py` (write to `tmp/` then `os.replace`), `gc.py` (retention and orphan sweeps).

## 3. Key Python dependencies (pinned in `uv.lock`)

`fastapi`, `uvicorn[standard]`, `pydantic`/`pydantic-settings`, `sqlalchemy>=2`, `alembic`, `python-multipart`, `sse-starlette`, `httpx`, `yt-dlp`, `faster-whisper`, `opencv-python-headless`, `mediapipe`, `scenedetect`, `numpy`, `python-ulid`, `structlog`. Dev: `pytest`, `pytest-timeout`, `hypothesis`, `ruff`, `mypy`.

System binaries (installed with Homebrew and checked by doctor): `ffmpeg` (with libass and videotoolbox), `ollama`.
