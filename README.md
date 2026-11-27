# Clipzaar · ClipForge AI

Turn long videos into short clips and reels — locally on your Mac, with free and open-source tools only.

```
apps/web   Next.js 16 + Tailwind + shadcn/ui studio UI
apps/api   FastAPI + SQLite + FFmpeg backend and job worker
docs/      architecture (Phase 0), API reference, implementation notes
```

## Run locally

```bash
brew install uv ffmpeg pnpm deno
cp apps/api/.env.example apps/api/.env
(cd apps/api && uv run clipforge serve --reload)   # API on :8000
pnpm --dir apps/web install && pnpm --dir apps/web dev   # UI on :3000
```

Open http://localhost:3000 → **New project** → upload videos, paste a YouTube link, or record a live stream.

Status: Phase 1 (UI), Phase 2 (upload and processing), Phase 3 (YouTube import), Phase 4A (live stream recording) and Phase 4B (live AI clip detection) are done. See [docs/README.md](docs/README.md).
