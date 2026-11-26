# 03 — Frontend Modules (Next.js + TypeScript + Tailwind)

## 1. Principles

* **Most of the app renders in the browser.** Next.js App Router gives us routing, layouts, and tooling. Nearly all data is local, live, and changing, so pages are client components that fetch data with TanStack Query. Server components are used only for static shells.
* **Server state lives in TanStack Query.** Local UI state uses React state. The clip editor's timeline uses a small Zustand store. No Redux.
* **SSE updates the query cache.** Job progress events update cached queries directly, so the UI doesn't need to poll.
* **Typed contract.** All calls go through `lib/api/client.ts`, which is typed by types generated from OpenAPI.
* Tailwind with a small set of our own primitives (Radix UI underneath for accessibility: dialog, popover, slider, tabs). No heavy component kit.

## 2. Routes

| Route | Purpose |
|-------|---------|
| `/` | Dashboard: recent projects, active jobs, quota meter, storage meter, system health badge |
| `/new` | Source picker with three tabs: **YouTube URL**, **Upload file**, **Live stream**. Also clip settings (target length, count, aspect, caption style, language). |
| `/projects` | Project list with filters (status, source type) |
| `/projects/[id]` | Project overview: source info, pipeline stage tracker, logs drawer, retry/cancel |
| `/projects/[id]/clips` | Ranked clip grid: preview, score breakdown, title, keep/discard, bulk render/export |
| `/projects/[id]/transcript` | Searchable transcript; select a span to make a manual clip |
| `/clips/[id]/edit` | Clip editor: trim, caption text and style, aspect/reframe preview, re-render |
| `/live/[sessionId]` | Live dashboard: capture status, lag meter, rolling transcript, live suggestions, **Mark moment** |
| `/jobs` | Global job queue: running, queued, failed; retry/cancel |
| `/settings` | Models (whisper/Ollama), default clip settings, quotas, storage and retention, system doctor |

## 3. Feature modules (`src/features/*`)

Each module owns its components, hooks, and query keys, and exports a small public `index.ts`.

### `ingest`
* `YouTubeUrlForm`: checks the URL on the client (youtube.com/youtu.be patterns), then calls `POST /api/sources/inspect` to get a metadata preview: title, duration, thumbnail, `is_live`, `was_live`, availability. It shows a warning for upcoming or currently live URLs and offers "Capture live instead".
* `UploadDropzone`: drag-and-drop or file picker. It streams to `POST /api/uploads` with progress via `XMLHttpRequest.upload.onprogress`, and checks size and extension on the client before sending (the server checks again with ffprobe). The MVP uses a single streamed request. Chunked, resumable upload comes later.
* `LiveStreamForm`: URL plus options (segment length, analysis window, auto-suggest on/off, max duration).
* `ClipSettingsPanel`: shared by all three sources: target duration (15/30/60/90 s), max clips, aspect presets, caption preset, language (auto or fixed), quality preset (fast/quality → whisper model).

### `projects`
* `ProjectList`, `ProjectCard`, `ProjectHeader`
* `PipelineTracker`: one step per stage (ingest → probe → proxy → transcribe → analyze → score → reframe → render), each with a state (queued/running/done/failed/skipped), progress %, and elapsed time
* `JobLogDrawer`: streams `job_events`

### `clips`
* `ClipGrid` / `ClipCard`: thumbnail, hover-to-play on the proxy, score badge, title, duration
* `ScoreBreakdown`: chart of the heuristic features and LLM rubric, plus the LLM's "why"
* `ClipActions`: keep/discard (logged as feedback), render, export, duplicate, open editor

### `editor`
* `VideoPlayer`: wraps `<video>`. Plays the proxy for scrubbing and the rendered clip for the final preview. Supports keyboard shortcuts.
* `Timeline`: waveform (peaks JSON from the API), scene-cut markers, transcript word markers, draggable in/out handles that snap to word and silence boundaries
* `CaptionEditor`: edit words (timings kept), presets, font size/position, highlight color
* `ReframePreview`: overlay showing the crop rectangle across time; switch between face-track, center, and manual offset
* `RenderPanel`: preset (9:16 1080×1920, 1:1, 16:9), re-render, render history
* Store: `useEditorStore` (Zustand) for in/out points, playhead, unsaved edits. Saved with `PATCH /api/clips/{id}`.

### `live`
* `LiveStatusBar`: capture state, elapsed time, lag (seconds behind live), dropped segments
* `RollingTranscript`: virtualized list that appends from SSE
* `LiveSuggestionFeed`: suggested clips with Accept (queue a render) or Dismiss
* `MarkMomentButton`: one click captures the last N seconds (default 30) as a clip (works like a replay buffer)
* Stop / Stop & post-process controls

### `jobs`
* `JobTable`, `JobRow`, `RetryButton`, `CancelButton`

### `settings`
* `ModelSettings`: shows installed Ollama models from `GET /api/system/models`, the whisper model choice, and a "test model" button
* `QuotaSettings`: daily limits with current usage
* `StorageSettings`: usage by category, retention windows, "clean now", data dir location
* `DoctorPanel`: result of each health check, with fix hints (e.g. `brew install ffmpeg`, `ollama pull <model>`)

## 4. Shared infrastructure (`src/lib`, `src/components`)

* `lib/api/client.ts`: a `fetch` wrapper. Sets the base URL from `NEXT_PUBLIC_API_URL` (default `http://127.0.0.1:8000`), sends the `X-ClipForge-Client` header (see [12](12-security.md)), parses JSON, and turns the error envelope into a typed `ApiError {code, message, retryable, details}`.
* `lib/api/sse.ts`: `useEventStream(url, handlers)` built on `EventSource`. Reconnects with backoff and sends `Last-Event-ID` so missed events are replayed.
* `lib/api/queries.ts`: query key factory, e.g. `qk.project(id)`, `qk.clips(projectId)`.
* `components/`: `Button`, `Dialog`, `Toast`, `Progress`, `Badge`, `EmptyState`, `ErrorState`, `Meter`, `Skeleton`.
* `app/error.tsx` and an error boundary per feature, so one failing panel doesn't blank the page.

## 5. Media playback

* Proxies and renders are served by `GET /api/media/{asset_id}` with HTTP Range support, so `<video>` can seek.
* Thumbnails are static JPGs. Waveform peaks come from `GET /api/projects/{id}/waveform`, a downsampled JSON array, drawn on a `<canvas>`.
* The frontend never sees file system paths, only asset IDs.

## 6. Accessibility & UX baseline

Everything works with the keyboard (editor shortcuts: J/K/L, I/O for in/out, space to play). The UI respects `prefers-reduced-motion`. Long operations always show stage, percent, and ETA when known. Every error state has a retry or fix action.
