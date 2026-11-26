# ClipForge AI — Web

Next.js 16 (App Router, Cache Components) + TypeScript + Tailwind v4 + shadcn/ui (Radix, Nova preset) + Lucide.
By default the app talks to the FastAPI backend in `apps/api` (projects, uploads, jobs, health, storage, usage). Features the backend doesn't have yet (YouTube, live, clips, settings) run on the in-memory mock and are marked *preview*. Set `NEXT_PUBLIC_DATA_MODE=mock` to run everything on the mock (see `.env.example`).

```bash
pnpm install
pnpm dev          # http://localhost:3000
pnpm lint && pnpm build
```

## Screens

| Route | Screen |
|---|---|
| `/` | Dashboard |
| `/new` | New project (source picker) |
| `/new/youtube` · `/new/live` · `/new/upload` | YouTube import · Live stream capture · Local upload |
| `/queue` | Processing queue (worker slots, jobs, retry/cancel) |
| `/projects` · `/projects/[id]` | Projects list · Project details (pipeline, transcript, activity, live panel) |
| `/clips` · `/clips/[id]/edit` | Clips gallery · Clip editor (preview, captions, reframe, AI score, export, trim timeline) |
| `/settings` | Settings (general, models, daily limits, storage, system check, developer) |
| `/usage` | Daily usage dashboard |

## Structure

```
src/
  app/(studio)/        routes; pages are thin wrappers around feature views
  features/<area>/     screen-level components (dashboard, ingest, projects, live, clips, editor, queue, settings, usage)
  components/ui/       shadcn/ui primitives (generated)
  components/common/   reusable app components: thumbnails, status badges, progress, empty/error states, QueryView
  components/layout/   sidebar, header, mock-scenario menu
  lib/types.ts         domain types mirroring docs/05-database-schema.md
  lib/api/client.ts    the ONLY data-access surface; picks http-client.ts (FastAPI) or mock-client.ts
  lib/api/queries.ts   TanStack Query hooks + mutations (polling stands in for SSE)
  lib/mock/            in-memory backend: seed data and a pipeline simulator that advances over time
```

## Mock data (mock mode and preview features)

- Projects move through the pipeline in real time (ingest → … → render); the live session keeps capturing.
- Creating projects, cancel/retry, rendering, marking live moments and the daily quota all work against the mock.
- State lives in memory and resets on a full page reload.
- **Mock scenario switcher** (flask icon in the header, or Settings → Developer): *Normal*, *Slow network*, *Empty library*, *Backend down* — use it to review loading, empty and error states on every screen.
- `public/mock/sample.mp4` is a generated FFmpeg test pattern used for previews.
