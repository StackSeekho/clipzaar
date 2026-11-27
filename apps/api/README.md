# ClipForge API

FastAPI + SQLite + FFmpeg + yt-dlp backend: video upload and YouTube import, validation, metadata extraction, thumbnails, projects, and a reliable local job queue.

```bash
brew install uv ffmpeg deno   # deno: JS runtime yt-dlp needs for YouTube
cp .env.example .env              # dev library in ../../data
uv run clipforge serve --reload   # http://localhost:8000 · docs at /api/docs
uv run clipforge doctor           # check ffmpeg/ffprobe/db/worker/disk
uv run pytest                     # 133 tests (real ffmpeg media and live streams, whisper tiny; offline fake yt-dlp)
uv run ruff check src tests
```

- Endpoint reference: [`docs/api.md`](../../docs/api.md)
- Implementation notes: [`docs/phase-2-implementation.md`](../../docs/phase-2-implementation.md), [`docs/phase-3-implementation.md`](../../docs/phase-3-implementation.md), [`docs/phase-4a-live-recording.md`](../../docs/phase-4a-live-recording.md), [`docs/phase-4b-live-ai.md`](../../docs/phase-4b-live-ai.md)
