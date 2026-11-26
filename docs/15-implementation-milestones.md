# 15 — Phase-wise Implementation Milestones

## MVP definition

> **MVP = Phases 1–5.** A user can give a YouTube URL (including a finished livestream) or upload a local file, and get back ranked, captioned, face-tracked 9:16 clips that they can preview and export. Everything runs locally, and the app degrades gracefully when Ollama is unavailable.

The **live-stream** source (Phase 7) is designed now (see [10](10-live-stream-architecture.md)) and the schema includes it from Phase 1, but it's built after the VOD pipeline is stable. That's because it reuses every VOD stage (transcription, scoring, reframe, render).

```mermaid
gantt
    dateFormat  X
    axisFormat  %s
    section MVP
    P1 Foundation            :p1, 0, 2
    P2 Ingest & media        :p2, after p1, 2
    P3 Transcription         :p3, after p2, 1
    P4 Clip discovery        :p4, after p3, 2
    P5 Reframe, captions, render :p5, after p4, 2
    section Post-MVP
    P6 Clip editor           :p6, after p5, 2
    P7 Live streams          :p7, after p6, 3
    P8 Hardening & packaging :p8, after p7, 2
```
*(Units are rough weeks for one developer and only show relative size.)*

---

## Phase 0 — Architecture (this deliverable) ✅
* The docs in `/docs`.
* **Exit:** architecture reviewed; open questions (below) answered or deferred.

## Phase 1 — Foundation
**Build**
* Monorepo layout ([02](02-folder-structure.md)), `Makefile`, `Procfile.dev`, `.env.example`, `scripts/dev.sh`.
* `apps/api`: `uv` project, config, structured logging, error envelope, Host/Origin/custom-header guards, `GET /system/health` and `clipforge doctor` (ffmpeg/ffprobe/yt-dlp/Ollama/disk checks).
* SQLite engine with pragmas, Alembic, **all tables from [05](05-database-schema.md)** (live tables included, so no schema churn later), a backup before each migration.
* Job system: `SqliteJobQueue`, worker loop with resource-class slots, heartbeat, reaper, cancel, retries with backoff, `job_events`, SSE endpoint. A `noop`/`sleep` demo job.
* `apps/web`: Next.js + Tailwind + TanStack Query, API client, generated OpenAPI types, SSE hook, layout, dashboard shell, `/jobs` page, health banner.
* CI pipeline skeleton.

**Exit criteria**
* `make setup && make dev` starts all three processes, and the dashboard shows doctor results.
* Queuing a demo job from the UI shows live progress. Killing the worker mid-job and restarting it finishes the job (lease recovery test passes).
* Queue concurrency and crash tests pass.

## Phase 2 — Ingest & media preparation
**Build**
* `StorageService` (paths, atomic writes, asset registry, disk guards, library marker).
* Sources: streamed upload, local-path import (allowed roots), YouTube `inspect` + download (VODs and finished livestreams; live and upcoming rejected cleanly).
* Stages: `ingest`, `probe`, `prepare_media` (audio wav, proxy, thumbnail, waveform), with plan chaining.
* Quota: `QuotaService`, ledger, `source_minutes` and `jobs_started` enforcement, `GET /quota/today`. Quota meter on the dashboard.
* UI: `/new` with all three tabs (Live tab says "coming soon" but its form is designed), project page with `PipelineTracker`, proxy playback via Range `/media`.
* Fixture generator script; integration tests on edge-case media.

**Exit:** a 1-hour YouTube VOD and a 2 GB upload both reach "media ready" with proxy playback. Bad media fails with the right codes. Cancel and retry work. Quota blocks over-limit submissions.

## Phase 3 — Transcription
**Build**
* `Transcriber` interface, `FasterWhisperTranscriber` (model kept loaded, VAD, word timestamps, progress, cancel, checkpointing for long audio), sentence merging, hallucination filter.
* Transcript storage (artifact + segments + FTS5), `GET /projects/{id}/transcript`, transcript view with search and click-to-seek.
* Model management: download on first use with progress, model choice in Settings.
* Benchmark whisper models on the reference machine and **pick the defaults**.

**Exit:** a 60-minute English podcast transcribes in under the target time ([06](06-video-processing-pipeline.md) §4) with accurate word timings (spot-checked). Hindi/Hinglish or other languages are auto-detected (note the quality, no target). A 3-hour source resumes after a kill.

## Phase 4 — Clip discovery (scoring)
**Build**
* `analyze` stage: PySceneDetect and audio features, running in parallel with transcribe (the join).
* Scoring `hybrid-v1` ([08](08-clip-scoring-algorithm.md)): video brief, candidates, heuristics, pre-filter, Ollama rubric (JSON schema), combine, NMS and diversity, boundary refinement, degraded heuristic-only mode.
* `OllamaClient` with health check and model list; model choice in Settings.
* Clip grid UI with score breakdown, keep/discard feedback, manual clip from a transcript selection.
* **Eval harness** and the labeled set. Tune weights and α, choose the default LLM.

**Exit:** clip list ready for a 60-minute source in about 15 min end to end (before rendering). Precision@5 at or above the bar set at the start of the phase (baseline: heuristic-only). With Ollama stopped, the project still finishes with the banner shown. Golden ranking tests pass.

## Phase 5 — Reframe, captions, render, export → **MVP complete**
**Build**
* `FaceTrackReframer` (MediaPipe, tracks, active-speaker heuristic, one-euro smoothing, scene resets) and `CenterReframer` fallback.
* ASS caption builder with 3–4 style presets and bundled OFL fonts.
* Renderer: `sendcmd` crop path, libass subtitles, loudnorm, HDR tonemap, videotoolbox → x264 fallback, OpenCV frame-pipe fallback. Presets 9:16, 1:1, 16:9.
* Auto-render the top N, render on demand, export to `~/Movies/ClipForge`, `clips_rendered` quota.
* GC job (tmp, disposables, soft deletes). Storage page.

**Exit:** the full flow (URL or upload → exported captioned 9:16 clips) works on the reference machine within the targets. Face-fixture tracking error is under 6%. Render validation tests pass. The security checklist for Phases 1–5 is reviewed. **Tag `v0.1.0`.**

---

## Phase 6 — Clip editor
* Timeline with waveform, scene and word markers, trim handles that snap to word and silence boundaries.
* Caption text and style editing, a reframe preview overlay, manual offset or center override.
* Re-render with `params_hash` dedup, render history, and a better before/after preview.
* **Exit:** a user can fix a clip's boundaries and captions and re-render in under 1 minute.

## Phase 7 — Live streams
Order matters, so we deliver the most reliable value first:
1. `CaptureSupervisor` (yt-dlp → ffmpeg segmenter), reconnects, the ring buffer, `live_minutes` quota.
2. **Mark moment**, plus rendering from segments.
3. Rolling transcription with overlap merge, the live dashboard, the lag meter.
4. Rolling analysis, suggestions, accept/dismiss, the backpressure ladder, live priority mode in the worker.
5. Post-stream "process full recording".
* Generic HLS URL support with SSRF guards. Simulated-live test harness.
* **Exit:** a 2-hour real or simulated stream with no crash. Lag stays under 120 s on the reference machine. Mark moment always produces a clip. A reconnect after a 30 s outage resumes capture.

## Phase 8 — Hardening & packaging
* Orphan scan, VACUUM, the diagnostics bundle, the full set of error-action mappings, and an accessibility pass.
* Performance work: tune parallelism and reuse the proxy decode across stages.
* One-command launcher (`clipforge up`, which starts all processes and opens the browser) and an optional launchd agent. Look into a desktop wrapper (Tauri) without committing to one yet.
* Feedback-driven weight tuning, per user (local).
* **Exit:** 1.0 release candidate. A one-week trial without needing to touch the files by hand.

## Phase 9+ — Future expansion (not scheduled)
* `hybrid-v2`: an LLM proposal pass. A learned ranker.
* `mlx-whisper` backend. Speaker diarization (sherpa-onnx). Multi-language hook lexicons.
* streamlink sources (Twitch/Kick), OBS RTMP ingest, screen capture.
* Layouts: split-screen two-speaker, gameplay plus facecam templates, B-roll from your own library.
* Batch queues (whole playlists), watch folders.
* Multi-user or hosted mode: Postgres, Redis/RQ behind the existing interfaces, and real auth. The quota system becomes plan-based.

---

## Open questions to settle early

| # | Question | Default assumption | Decide by |
|---|----------|--------------------|-----------|
| 1 | Primary content languages (English only vs. Hindi/Hinglish first-class)? | English first; others "best effort" through Whisper's multilingual models | Phase 3 |
| 2 | Default LLM (Qwen-family vs. Llama-family 7–8B) | Chosen by the eval harness | Phase 4 |
| 3 | Minimum supported hardware (8 GB?) | 16 GB baseline; 8 GB gets "fast" presets | Phase 3 |
| 4 | Is the daily quota on by default, or opt-in? | On, with generous defaults, editable | Phase 2 |
| 5 | Keep sources forever vs. auto-purge | Keep (auto-purge opt-in) | Phase 5 |
| 6 | Desktop wrapper (Tauri) for 1.0? | No; browser at localhost | Phase 8 |
