# 01 — System Architecture

## 1. Overview

ClipForge runs as **four local processes**. All of them bind to the loopback interface only.

```mermaid
flowchart LR
    subgraph Browser["Browser (localhost:3000)"]
        UI[Next.js UI]
    end

    subgraph Mac["User's Mac (127.0.0.1 only)"]
        WEB["Next.js server<br/>:3000"]
        API["FastAPI API<br/>:8000"]
        WRK["Worker process<br/>(python -m clipforge.worker)"]
        OLL["Ollama<br/>:11434"]
        DB[("SQLite<br/>clipforge.db (WAL)")]
        FS[("Data dir<br/>media / artifacts / exports")]
        BIN["Local binaries<br/>ffmpeg · ffprobe · yt-dlp"]
        MOD["Local models<br/>whisper · mediapipe · LLM"]
    end

    NET(("Internet<br/>YouTube / live source<br/>(fetch video only)"))

    UI -- "HTML/JS" --> WEB
    UI -- "REST + SSE + media (Range)" --> API
    API <--> DB
    API <--> FS
    WRK <--> DB
    WRK <--> FS
    WRK --> BIN
    WRK --> MOD
    WRK -- "HTTP JSON" --> OLL
    BIN -- "yt-dlp / ffmpeg" --> NET
```

| Process | Responsibility | Holds no state about |
|---------|---------------|-------------------|
| **Next.js** (`apps/web`) | Serves the UI. Renders pages; data is fetched in the browser. | Jobs and media; it calls the API only |
| **FastAPI** (`apps/api`, `clipforge.main`) | REST API, SSE progress streams, uploads, media streaming with Range, validation, quota checks, and job queuing | Long-running work. **The API never runs heavy processing.** |
| **Worker** (`clipforge.worker`) | Claims jobs from SQLite and runs pipeline stages (ffmpeg, whisper, CV, LLM). Also runs live capture sessions. | HTTP requests |
| **Ollama** | Serves the local LLM | Anything in ClipForge (it doesn't use our DB) |

The API and the worker share the same Python package, the same SQLite file, and the same data directory. **SQLite is the only channel between them.** There is no socket or message bus between the processes.

## 2. Why this shape

* **API and worker are separate processes.** A whisper or ffmpeg job pinning the CPU must never slow down HTTP responses. A crash in a native library (MediaPipe, CTranslate2) kills only the worker. A supervisor restarts it, and the job's lease expires, so the job gets picked up again (see [07](07-job-processing.md)).
* **SQLite as the queue** means nothing else to install or run, and job state is written atomically with business state (for example, "transcript saved and next stage queued" happens in one transaction).
* **SSE** pushes progress from server to browser, which is all we need. Commands from the browser go over plain REST.
* **The browser calls FastAPI directly** rather than through a Next.js rewrite. That keeps `text/event-stream` from being buffered and keeps HTTP Range seeking working for `<video>`. CORS allows exactly `http://localhost:3000` / `http://127.0.0.1:3000`.

## 3. Local tool inventory

| Concern | Tool | How it is invoked |
|---------|------|-------------------|
| Probe / transcode / cut / encode / captions | FFmpeg + ffprobe (Homebrew; build must include `libass`, `videotoolbox`) | Subprocess with an argument list (never `shell=True`) |
| YouTube VOD & live fetch | yt-dlp (pinned Python dependency, called through its Python API or as a subprocess) | Subprocess, with allowed extractors only |
| Speech-to-text | faster-whisper (CTranslate2) | In the worker process, model kept loaded |
| LLM reasoning | Ollama (`/api/chat`, `format` = JSON schema) | HTTP to localhost |
| Shot boundaries | PySceneDetect (`AdaptiveDetector`) | In the worker, run on the low-res proxy |
| Face / subject detection | MediaPipe Tasks `FaceDetector` (BlazeFace) | In the worker, on frames sampled with OpenCV |
| Frame I/O, image ops | OpenCV (`opencv-python-headless`) | In the worker |
| Audio features | numpy on 16 kHz PCM extracted by ffmpeg | In the worker |
| Persistence | SQLite 3.35+ (WAL, `RETURNING`) via SQLAlchemy 2.0 | API and worker |

A `doctor` check (CLI command `clipforge doctor`, plus the `GET /api/system/health` endpoint) checks that each tool exists, its version, ffmpeg's filters and encoders, that Ollama is reachable and the configured model is pulled, that the whisper model is cached, and that there's enough free disk.

## 4. End-to-end data flow (VOD)

```mermaid
sequenceDiagram
    participant U as UI
    participant A as API
    participant D as SQLite
    participant W as Worker
    participant T as Tools (ffmpeg/whisper/ollama)

    U->>A: POST /api/projects {source: youtube|upload|path}
    A->>A: validate input, check disk, reserve quota
    A->>D: INSERT project, INSERT job(stage=ingest)
    A-->>U: 201 {project_id}
    U->>A: GET /api/projects/{id}/events (SSE)
    loop each stage
        W->>D: claim next queued job (lease)
        W->>T: run stage (download → probe → proxy → transcribe → analyze → score → reframe → render)
        W->>D: write outputs + job_events (progress)
        W->>D: mark succeeded + enqueue next stage (same txn)
        A-->>U: SSE progress / stage events
    end
    U->>A: GET /api/projects/{id}/clips
    U->>A: GET /api/media/{asset_id} (Range) → preview / download
```

## 5. Hardware assumptions & model tiers

Target: Apple Silicon (M1 or newer), macOS 14+. Intel Macs aren't targeted, though nothing in the design blocks them.

| RAM | Whisper (faster-whisper, int8 CPU) | Ollama model (Q4) | Notes |
|-----|-----------------------------------|-------------------|-------|
| 8 GB | `small` | ~3B instruct | Batch only; live capture shows a warning |
| 16 GB (baseline) | `small` (fast) / `large-v3-turbo` (quality) | 7–8B instruct | Whisper and the LLM never run at once |
| 32 GB+ | `large-v3-turbo` | 8–14B instruct | Can raise worker limits |

The exact default models are chosen in Phase 3/4 using the benchmark and eval harness ([14](14-testing-strategy.md)). Model names are only config values and never appear in code.

> faster-whisper runs on CPU on macOS (CTranslate2 has no Metal backend). That's acceptable: `small` int8 runs well faster than real time on M-series CPUs. The `Transcriber` interface leaves room to add `mlx-whisper` (open source, local, Metal-accelerated) later without changing the pipeline.

## 6. Extension points (built as interfaces, one implementation in the MVP)

| Interface | MVP implementation | Future |
|-----------|-------------------|--------|
| `SourceProvider` | `YouTubeProvider`, `UploadProvider`, `LocalPathProvider`, `LiveHlsProvider` | Twitch/Kick via streamlink, RTMP ingest from OBS, screen/camera capture (avfoundation) |
| `Transcriber` | `FasterWhisperTranscriber` | `MlxWhisperTranscriber`, speaker diarization (e.g. sherpa-onnx) |
| `LLMClient` | `OllamaClient` | llama.cpp server, other local runtimes |
| `ClipScorer` | `HybridScorer` (rules + LLM rerank) | LLM proposal pass, a ranking model learned from user feedback |
| `Reframer` | `FaceTrackReframer` (MediaPipe) with fallback `CenterReframer` | Following the active speaker, tracking objects or bodies |
| `JobQueue` | `SqliteJobQueue` | Redis/RQ if the app is ever hosted for many users |
| `Storage` | `LocalFileStorage` | Object storage (only relevant if hosted) |

## 7. Explicitly out of scope for MVP

* Multi-user accounts and authentication (the schema has a `user_id` column with one local user)
* Publishing to social platforms
* Remote access or LAN serving
* Desktop packaging (Tauri/Electron). The MVP runs with `make dev` or a launcher script.
* B-roll, AI voiceover, translation or dubbing
