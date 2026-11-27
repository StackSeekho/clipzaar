# ClipForge AI — Architecture & Implementation Plan

> Phase 0 deliverable. No code yet. These documents are the source of truth for
> the MVP and the expansion path after it. (Repository: `clipzaar`. Product/package name: **ClipForge**, Python package `clipforge`.)

ClipForge is a **local-first AI video clipping app for macOS**. It turns long videos into short, captioned, vertical clips. It takes three kinds of input:

1. **YouTube URLs**: regular videos, older videos, and *recorded* (ended) livestreams.
2. **Live streams**: capture a stream while it runs and suggest clips as it goes.
3. **Local uploads**: video files from the user's disk.

Everything runs on the user's Mac. It uses no paid APIs, no hosted inference, and no telemetry.

## Document index

| # | Document | What it answers |
|---|----------|-----------------|
| 01 | [System Architecture](01-system-architecture.md) | Processes, the tools that run locally, data flow, and key decisions |
| 02 | [Folder Structure](02-folder-structure.md) | Repo layout and the data directory layout |
| 03 | [Frontend Modules](03-frontend-modules.md) | Next.js routes, feature modules, state, and the API client |
| 04 | [Backend Modules](04-backend-modules.md) | FastAPI package layout, layering, and module duties |
| 05 | [Database Schema](05-database-schema.md) | SQLite tables, indexes, and migration policy |
| 06 | [Video Processing Pipeline](06-video-processing-pipeline.md) | Each step from ingest to exported MP4 |
| 07 | [Job Processing Architecture](07-job-processing.md) | SQLite-backed queue, workers, leases, retries, and cancel |
| 08 | [AI Clip-Scoring Algorithm](08-clip-scoring-algorithm.md) | Candidate generation, rule-based scores, LLM rubric, and selection |
| 09 | [Daily Quota System](09-daily-quota-system.md) | Metrics, the reserve/commit ledger, and enforcement |
| 10 | [Live-Stream Architecture](10-live-stream-architecture.md) | Capture, rolling analysis, latency, and lag handling |
| 11 | [Storage Management](11-storage-management.md) | Layout, retention, garbage collection, and disk guards |
| 12 | [Security Considerations](12-security.md) | Threat model and the controls for it |
| 13 | [Error-Handling Strategy](13-error-handling.md) | Error types, retries, fallbacks, and how errors reach the UI |
| 14 | [Testing Strategy](14-testing-strategy.md) | Unit, integration, e2e, golden, and benchmark tests |
| 15 | [Implementation Milestones](15-implementation-milestones.md) | Phases, exit criteria, and the MVP cut line |

### Implementation notes

| Document | Contents |
|----------|----------|
| [API Reference](api.md) | Every endpoint in the implemented API, with request/response examples, error codes and statuses |
| [Phase 4A Live Recording](phase-4a-live-recording.md) | Live stream capture: sources, recorder, reliability and recovery, configuration, **detailed testing guide** |
| [Phase 4B Live AI](phase-4b-live-ai.md) | Live clip detection: chunked transcription, scoring, rolling buffer, background rendering, configuration, **testing guide** |
| [Phase 3 Implementation](phase-3-implementation.md) | YouTube import: eligibility and access policy, download, progress, resume, errors, real-video test results |
| [Phase 2 Implementation](phase-2-implementation.md) | How to run it, backend layout, upload flow, job pipeline, failure handling, frontend integration, changes from this design, tests |

## Guiding principles

1. **Local only.** Every model and binary runs on the user's machine. The only network traffic is fetching the source video (YouTube or a live stream) and the one-time model downloads.
2. **Free and open source.** We use FFmpeg, yt-dlp, faster-whisper, Ollama, OpenCV, MediaPipe, PySceneDetect, SQLite, FastAPI, and Next.js.
3. **Boring infrastructure.** No Redis, Celery, Docker, or Postgres in the MVP. SQLite is both the database and the job queue. Each piece has a clear interface, so we can swap in something heavier later.
4. **Resumable and idempotent.** Each pipeline stage is its own job. Its outputs are saved to disk and recorded in the database, so a crash or retry continues from the last finished stage.
5. **Degrade, don't die.** If Ollama is down, scoring falls back to rule-based scores only. If no face is detected, the clip uses a center crop. If scene detection fails, cuts follow the transcript.
6. **Respect the hardware.** Memory-heavy models (Whisper and the LLM) never run at the same time. A live session takes priority over batch work.
7. **The MVP stays small; growth points are planned.** Interfaces such as `Transcriber`, `LLMClient`, `SourceProvider`, and `JobQueue` mark where things will grow later. We don't build the extra versions until they're needed.

## Key decisions (summary)

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Job queue | Table in SQLite with leases and a polling worker | No extra service to run; survives crashes; enough for one machine |
| Pipeline model | One job per stage, with the next stage queued on success | Each stage gets its own retry, resource limits, and progress |
| Realtime updates | Server-Sent Events (SSE) | Updates only flow one way; simpler than WebSockets |
| Frontend ↔ API | Browser calls FastAPI directly at `127.0.0.1:8000`; CORS allows only the web origin | Avoids SSE buffering and Range-request problems in the Next.js proxy |
| ORM / migrations | SQLAlchemy 2.0 + Alembic | Mature tools; a path to Postgres later if we ever go multi-user |
| Python tooling | `uv`, Python 3.11 or 3.12 (whichever all wheels support, MediaPipe in particular) | Fast, reproducible lockfile |
| JS tooling | `pnpm`, Next.js App Router, TypeScript strict | — |
| API types | TypeScript types generated from FastAPI's OpenAPI via `openapi-typescript` | One source of truth for the contract |
| Video download | `yt-dlp` (as a pinned Python dependency) | Open source; handles VODs and finished livestreams |
| Transcription | `faster-whisper` (CTranslate2, CPU int8 on Apple Silicon) behind a `Transcriber` interface | Matches the stated preference; `mlx-whisper` can be added later as an optional backend |
| LLM | Ollama at `127.0.0.1:11434` with JSON-schema structured output | Local, free, easy to switch models |
| Encoding | `h264_videotoolbox` (hardware), falling back to `libx264` | Fast exports on a Mac |
| Captions | Generated ASS subtitles, burned in with the libass `subtitles` filter | Word-by-word highlight styles without a custom renderer |
