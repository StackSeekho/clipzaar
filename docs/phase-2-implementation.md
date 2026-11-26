# Phase 2 — Upload & Processing Infrastructure (implementation notes)

Phase 2 implements **local video upload, validation, metadata extraction, thumbnail generation, project and job creation, and reliable job tracking**, and connects them to the Phase 1 UI. No AI work happens yet: no transcription or clip detection.

Endpoint reference: **[api.md](api.md)**.

## 1. Running it

```bash
# one-time
brew install uv ffmpeg
cp apps/api/.env.example apps/api/.env          # dev library in ./data (gitignored)

# terminal 1 — API + embedded worker on :8000
cd apps/api && uv run clipforge serve --reload

# terminal 2 — web app on :3000
pnpm --dir apps/web dev
```

| Command (`cd apps/api`) | What it does |
|---|---|
| `uv run clipforge serve [--port N] [--reload]` | API. Also runs an embedded job worker unless `CLIPFORGE_EMBEDDED_WORKER=false`. |
| `uv run clipforge worker [--concurrency N]` | Standalone worker process. Can run alongside the API's worker. |
| `uv run clipforge doctor` | Prints the health checks; exits 1 if any check is an error. |
| `uv run clipforge migrate` | Applies database migrations (they also run automatically at startup). |
| `uv run pytest` | Backend test suite (generates real test videos with ffmpeg). |

Configuration: `apps/api/src/clipforge/config.py` (all settings, env prefix `CLIPFORGE_`). Frontend: `NEXT_PUBLIC_DATA_MODE=api|mock` and `NEXT_PUBLIC_API_URL` (see `apps/web/.env.example`).

## 2. Backend layout (`apps/api/src/clipforge`)

```
config.py               settings (pydantic-settings)
cli.py                  serve · worker · doctor · migrate
core/errors.py          ClipForgeError hierarchy: stable codes, HTTP status, retryable flag
core/util.py            ULID ids, ms clock, logging
db/models.py            uploads, projects, media_assets, jobs, job_events, workers
db/session.py           SQLite engine (WAL, FK, busy_timeout); write sessions use BEGIN IMMEDIATE
db/migrate.py           Alembic upgrade at startup, with a backup of the DB first (keeps 5)
db/migrations/          Alembic env + versions
storage/library.py      library layout, path-escape guard, disk checks, atomic moves
media/probe.py          ffprobe → MediaInfo (display size, fps/VFR, HDR, audio); validate()
media/ffmpeg.py         subprocess runner (process groups, cancel, timeout, stderr tail); frame extraction
services/uploads.py     streaming multipart parser → library; 4-step validation
services/projects.py    create from upload, cancel/retry/delete, serialization
services/maintenance.py expired uploads, purge deleted projects, stale tmp
jobs/queue.py           SQLite queue: enqueue · claim · report · heartbeat · complete · fail · cancel · reap
jobs/worker.py          worker slots + supervisor thread; JobContext for handlers
jobs/handlers.py        ingest_upload pipeline
api/app.py              app factory, lifespan, error handlers, middleware
api/security.py         Host / Origin / X-ClipForge-Client guard
api/routes/             uploads · projects · jobs · media · system
```

## 3. Upload flow

```mermaid
sequenceDiagram
    participant UI as Web (upload page)
    participant API as FastAPI
    participant FS as Library (disk)
    participant DB as SQLite
    participant W as Worker

    UI->>API: POST /api/uploads (multipart, XHR progress, 2 files in parallel)
    API->>FS: stream → uploads/<id>/source.<ext> (sha256, size limit, magic bytes)
    API->>API: ffprobe validate
    API->>DB: INSERT uploads (accepted)
    API-->>UI: per-file accepted/rejected + metadata
    UI->>API: POST /api/projects {uploadId, name, settings}
    API->>DB: INSERT project + job(queued) — one transaction
    W->>DB: claim (UPDATE … RETURNING) → preparing
    W->>FS: move upload → projects/<id>/source/  · ffprobe · thumbnails
    W->>DB: progress / stage / events … completed
    UI->>API: poll GET /api/projects/<id> (1.5 s while active)
```

* **Two steps, not one.** The upload validates the file and returns metadata, and `POST /api/projects` turns an accepted upload into a project. That lets the UI show per-file results and let the user rename each file before committing, and a rejected file never creates a project.
* The web app uploads each file in **its own request**, so it gets per-file progress and a failure only affects that file. The API also accepts many files in one request.

## 4. Job pipeline: `ingest_upload`

| Job status | Stage | Work | Progress |
|---|---|---|---|
| `preparing` | `ingest` | Move the upload into `projects/<id>/source/` (atomic rename on the same volume) and register the `source` asset | 0 → 0.10 |
| `preparing` | `probe` | Full ffprobe, `validate()`, store metadata and warnings on the project | 0.12 → 0.25 |
| `processing` | `thumbnails` | Poster (1280 px wide, at 10 % of the duration) plus 8 evenly spaced thumbnails (480 px, 5 %–95 %), using ffmpeg's `thumbnail` filter to avoid black or blurry frames | 0.30 → 0.98 |
| `completed` | — | Project → `ready` | 1.0 |

Each step is **idempotent**. The source is moved only if it isn't already in place. Thumbnails are written to `*.partial.jpg` and renamed into place, and their DB rows are replaced together, so a retried or reclaimed job can safely run again.

## 5. Reliability: how failures are handled

| Failure | What happens |
|---|---|
| Transient tool error (`FFMPEG_FAILED`, `FFMPEG_KILLED`, timeout) or unexpected exception (`INTERNAL`) | Job goes back to `queued` with exponential backoff (5 s → 300 s, ±20 % jitter), up to 3 attempts, then `failed`. Each retry is written to the activity log. |
| Permanent media error (`MEDIA_CORRUPT`, `SOURCE_MISSING`, …) | `failed` immediately, with a readable message. **Retry** is available. |
| Worker crash, `kill -9`, laptop sleep | The lease (60 s) isn't renewed. The reaper (runs every heartbeat and at startup) puts the job back in `queued`, or `failed` with `WORKER_LOST` once attempts are used up. |
| Zombie worker after its lease was taken over | Every worker write includes `lease_owner = me`, so its updates are rejected (`LeaseLost`) and it abandons the job. |
| User cancels | Queued: cancelled at once. Running: flagged. The supervisor checks every 1 s, the handler stops at its next checkpoint, and running ffmpeg is killed through its process group. |
| API restart with jobs queued | Nothing is lost: jobs live in SQLite, and the worker picks them up on start. |
| Client disconnects mid-upload | Partial files are deleted immediately. Leftover `*.partial` files are swept after 1 h. |
| Disk nearly full | Uploads are refused with `DISK_LOW` (507) below the 2 GB floor. Health warns below 10 GB. |
| Library on an unmounted external drive | Startup refuses with `LIBRARY_UNAVAILABLE`, rather than quietly creating an empty library on the boot disk. |
| Schema change | A database backup is taken automatically before every migration. |
| Backend down | The UI shows `BACKEND_UNAVAILABLE` with how to start it, polling continues, and the UI recovers on its own when the API is back. |

## 6. Frontend integration

* `src/lib/api/client.ts` chooses the implementation with `NEXT_PUBLIC_DATA_MODE`:
  * `api` (default): projects, uploads, jobs, health, storage and usage use FastAPI (`http-client.ts`).
  * `mock`: everything uses the Phase 1 in-memory mock (`mock-client.ts`).
* Features the backend doesn't have yet (**YouTube import, live capture, clips, settings**) stay on the mock in `api` mode. They're labelled with a *preview* notice, and YouTube/live creation is disabled.
* **Upload page**: multi-file drag and drop, browser pre-checks, two uploads at a time with XHR progress, per-file validation results with extracted metadata and warnings, rename, retry, remove (which discards the upload server-side), then "Create N projects".
* **Project page**: real poster, source video player (served with Range), a thumbnail strip that seeks the video, ffprobe metadata (codecs, fps/VFR, rotation, HDR, audio tracks), warnings, live pipeline progress, activity log, and cancel / retry / delete.
* **Queue**: real jobs, the new statuses (`queued`/`preparing`/`processing`/`completed`/`failed`/`cancelled`), worker slots, attempts, and retry/cancel.
* Status is tracked by polling (1.5 s while a project is active). The SSE stream in [07](07-job-processing.md) §7 is still planned. The response shapes already match, so switching to it only touches `queries.ts`.

## 7. Changes from the Phase 0 design

| Phase 0 design | Phase 2 implementation | Why |
|---|---|---|
| One job per pipeline stage | One `ingest_upload` job with internal stages | Three cheap stages don't need separate scheduling. The queue already supports chaining for Phase 3 (transcribe as its own `ml` job). |
| Job statuses `queued/running/succeeded/…` | `queued/preparing/processing/completed/failed/cancelled` | Required by the Phase 2 spec. Project statuses are unchanged. |
| Separate worker process | Embedded worker by default, plus `clipforge worker` | One command for development. Leases make both modes safe, even at the same time. |
| Hard disk floor 8 GB | 2 GB floor, warning below 10 GB | The development Mac had ~8 GB free; 8 GB would have blocked every upload. Configurable. |
| SSE progress | Polling | See §6. |
| — | New tables `uploads` and `workers` | Two-step upload flow; worker heartbeats for health checks. |

## 8. Testing

`apps/api/tests` has 51 tests. All media is **generated with the real ffmpeg binary** at session start: H.264/AAC MP4, portrait MOV without audio, a rotated phone clip (display-matrix 90°), 29.97 fps MKV, VP9/Opus WebM, audio-only, too short, random bytes, a fake `ftyp` header, and text renamed to `.mp4`.

| Suite | Covers |
|---|---|
| `test_probe.py` | Metadata extraction for every fixture; rotation, fractional fps, VFR/HDR/multi-audio detection; signature sniffing; validation limits |
| `test_uploads.py` | Single and multi-file uploads, mixed accept/reject, nothing left on disk after rejects, size limit, request-size and disk guards, too many files, malformed requests, filename sanitising, discarding |
| `test_projects.py` | Upload → ready end to end (metadata, 4 thumbnails, poster JPEG, Range 206), vertical/rotated/WebM, jobs listing and slots, duplicate detection, automatic retry of transient errors, retries exhausted → manual retry, permanent failure, unexpected exception, cancel (Python loop and a real ffmpeg process), cancel queued, no-worker health, delete + purge, missing source, usage/storage, worker started later |
| `test_queue.py` | 8 threads × 40 jobs with no double claims, priority and `run_after`, lease expiry → requeue → `WORKER_LOST`, stale-worker guard, heartbeat and cancel flags, backoff, status flow |
| `test_security.py` | Client header, Origin and Host guards, CORS preflight, library path escape, error envelope |

**Manual end-to-end check** (in the browser, against the running API): dropped 5 files at once (3 real videos including a 45 s 1080p60 file, a corrupt `.mp4`, a `.txt`). The 3 videos were accepted with correct metadata and the no-audio warning; the other 2 were rejected with clear reasons. Then: created 3 projects → watched the queue → all completed → posters, source playback and thumbnail seeking worked. Stopped the API: the UI showed a clear error. Restarted it: the UI recovered on its own with all data intact.

## 9. Not in Phase 2

YouTube download, live capture, transcription, scene and audio analysis, clip scoring, reframing, rendering, quota enforcement, settings persistence, and SSE.
