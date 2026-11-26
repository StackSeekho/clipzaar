# 13 — Error-Handling Strategy

## 1. Principles

1. **Every failure has a stable code.** Codes are the contract between backend, frontend, logs, and tests. Messages can change; codes can't.
2. **Classify at the boundary.** Exceptions from integrations (ffmpeg exit codes, yt-dlp messages, Ollama HTTP errors) are mapped to `ClipForgeError` subclasses in `integrations/`. Code further in never parses stderr.
3. **Retry only what can recover.** Each error is marked `retryable` or not. The job system acts on that flag ([07](07-job-processing.md) §5).
4. **Fall back before failing.** For optional quality features (LLM, face tracking, scene detection) we fall back and flag it. Only essential stages (ingest, probe, transcribe, render) fail the pipeline.
5. **Every user-facing error says what to do next.** Retry, a fix command, a settings link, or "contact": every error code maps to an action.

## 2. Error hierarchy

```python
class ClipForgeError(Exception):
    code: str            # e.g. "FFMPEG_FAILED"
    retryable: bool
    http_status: int     # for API responses
    user_message: str    # safe, actionable
    details: dict        # structured, safe to show (no paths outside the library, no secrets)
```

| Category | Codes | Retryable | HTTP |
|----------|-------|-----------|------|
| Validation | `INVALID_INPUT`, `INVALID_URL`, `UNSUPPORTED_SOURCE_HOST`, `PATH_NOT_ALLOWED`, `FILE_TOO_LARGE` | no | 400/413 |
| Source | `SOURCE_UNAVAILABLE` (private/removed/geo/members-only), `SOURCE_IS_LIVE`, `SOURCE_UPCOMING`, `SOURCE_MISSING`, `DOWNLOAD_FAILED` (network), `DOWNLOAD_THROTTLED` | only DOWNLOAD_* | 422/502 |
| Media | `UNSUPPORTED_MEDIA`, `NO_AUDIO_STREAM`, `NO_VIDEO_STREAM`, `MEDIA_TOO_LONG`, `MEDIA_CORRUPT` | no | 422 |
| Tools | `TOOL_MISSING` (ffmpeg/yt-dlp), `TOOL_OUTDATED`, `FFMPEG_FAILED`, `FFMPEG_KILLED` (OOM/signal) | FFMPEG_* once | 500/503 |
| Models | `MODEL_MISSING`, `TRANSCRIBE_FAILED`, `OLLAMA_UNAVAILABLE`, `OLLAMA_MODEL_MISSING`, `LLM_INVALID_OUTPUT`, `LLM_TIMEOUT` | OLLAMA_*, LLM_TIMEOUT | 503 |
| Resources | `DISK_LOW`, `DISK_INSUFFICIENT`, `DISK_FULL`, `LIBRARY_UNAVAILABLE`, `QUOTA_EXCEEDED`, `MEMORY_PRESSURE` | DISK_*: after GC; QUOTA: no | 507/429/503 |
| Jobs | `JOB_CANCELLED`, `JOB_TIMEOUT`, `WORKER_LOST` | TIMEOUT once, WORKER_LOST yes | — |
| Live | `LIVE_STREAM_ENDED` (normal), `LIVE_CAPTURE_STALLED`, `LIVE_RECONNECT_EXHAUSTED` | stalled: yes (supervisor) | — |
| Internal | `INTERNAL` (unexpected exception) | yes once | 500 |

### Mapping examples
* yt-dlp: `"Private video"`, `"Video unavailable"`, `"members-only"`, `"Sign in to confirm your age"` → `SOURCE_UNAVAILABLE` with a `reason` detail. `"HTTP Error 429"` → `DOWNLOAD_THROTTLED` (retry with longer backoff). Connection reset → `DOWNLOAD_FAILED`.
* ffmpeg: exit with `Invalid data found` → `MEDIA_CORRUPT`. Killed by SIGKILL/SIGTERM without a cancel request → `FFMPEG_KILLED`. Any other non-zero → `FFMPEG_FAILED`, with the last 50 stderr lines in `error_detail_json` (logs and diagnostics only, not the user message).
* Ollama: connection refused → `OLLAMA_UNAVAILABLE`. 404 for a model → `OLLAMA_MODEL_MISSING` (the action shows `ollama pull <model>`). Schema validation failure after 1 retry → `LLM_INVALID_OUTPUT`, which is handled **per candidate** (fallback), not as a job failure.

## 3. Fallback matrix

| Stage | Failure | Fallback | Flag shown in UI |
|-------|---------|----------|---------------|
| score | Ollama unavailable or model missing | Heuristic-only scoring (α=0), titles from the first sentence | "AI ranking unavailable — Re-score" |
| score | LLM invalid output for one candidate | Use heuristic `h` for that candidate | in the breakdown |
| analyze | Scene detection fails | No scene snapping; `visual_change`=0.5 | small notice |
| analyze | Audio features fail | energy/dead-air features = 0.5 neutral | small notice |
| reframe | MediaPipe init or detection fails | `CenterReframer` | "Center crop used" |
| render | `h264_videotoolbox` unavailable or errors | `libx264` | none (logged) |
| render | `sendcmd` crop not supported | OpenCV frame-pipe renderer | none (logged) |
| transcribe | `large-*` model runs out of memory | Retry once with the next smaller model if `auto_downgrade` is on | "Transcribed with <model>" |
| live | Lag too high | Backpressure ladder ([10](10-live-stream-architecture.md) §9) | lag meter |

Fallbacks are recorded in `projects.settings_json.degraded[]` and in each clip's `score_breakdown_json`, so results can be explained and redone.

## 4. API error envelope

```json
{
  "error": {
    "code": "QUOTA_EXCEEDED",
    "message": "Daily limit for source minutes reached (240/240).",
    "retryable": false,
    "details": { "metric": "source_minutes", "resets_at": "2026-11-27T00:00:00+05:30" },
    "request_id": "01JD…"
  }
}
```

* Pydantic validation errors → `INVALID_INPUT` with `details.fields`.
* Unexpected exceptions → `INTERNAL`, with a generic message. The full traceback is logged with the `request_id`.
* Error responses never include stack traces or paths outside the library.

## 5. Frontend handling

* `ApiError` is typed by `code`. The `errorActions` map turns codes into UI: messages, buttons (Retry, Open Settings, Copy fix command, Free up space), and links.
* Query errors show an inline `ErrorState` inside that panel. Mutation errors show a toast plus an inline message. Errors in failed jobs show in `PipelineTracker` with the failed stage and a Retry button.
* SSE disconnects reconnect with backoff, and the UI shows "Reconnecting…" after 5 s. `GET /system/health` returning down shows a global banner ("Backend not running — start with `make dev`").
* Each feature has its own React error boundary, so a render bug in one panel doesn't take down the page.

## 6. Logging & diagnostics

* Structured JSON logs (`structlog`), one file per process, rotated (10 MB × 5). Each line has `ts, level, process, request_id | job_id, project_id, stage, event, …`.
* Levels: `info` for state changes, `debug` for tool command lines (with paths shortened) and timings, `warn` for fallbacks, `error` for failures.
* **Diagnostics bundle**: `clipforge doctor --bundle` creates a zip with the doctor report, the last 2,000 log lines, the schema version, settings (with nothing sensitive), and job rows for a chosen project. The user can attach it to a bug report. It holds **no media or transcripts**.

## 7. Startup failure modes

| Situation | Behavior |
|-----------|----------|
| ffmpeg or ffprobe missing | API starts, health is `degraded`. Project creation returns `TOOL_MISSING` with the `brew install ffmpeg` hint. |
| Ollama not running | Health shows a warning. Projects run with heuristic-only scoring (shown before submit). |
| Library volume not mounted | `LIBRARY_UNAVAILABLE`. The UI shows a full-page blocking state, and the worker doesn't claim jobs. |
| Database migration fails | API refuses to start and logs the clear reason. A database backup is taken automatically **before** every migration (`db/backups/clipforge-{ts}.db`, 5 kept). |
