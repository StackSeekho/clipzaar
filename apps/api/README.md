# ClipForge API (Phase 2)

FastAPI + SQLite + FFmpeg backend: video upload and validation, metadata extraction, thumbnails, projects, and a reliable local job queue.

```bash
brew install uv ffmpeg
cp .env.example .env              # dev library in ../../data
uv run clipforge serve --reload   # http://localhost:8000 · docs at /api/docs
uv run clipforge doctor           # check ffmpeg/ffprobe/db/worker/disk
uv run pytest                     # 51 tests against real ffmpeg-generated videos
uv run ruff check src tests
```

- Endpoint reference: [`docs/api.md`](../../docs/api.md)
- Implementation notes: [`docs/phase-2-implementation.md`](../../docs/phase-2-implementation.md)
