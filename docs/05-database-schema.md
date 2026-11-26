# 05 — Database Schema (SQLite)

> **Phase 2 status:** `uploads`, `projects`, `media_assets`, `jobs`, `job_events` and `workers` are implemented (`apps/api/src/clipforge/db/models.py`). Job statuses are `queued · preparing · processing · completed · failed · cancelled`. The rest of the tables arrive with the phases that need them. See [phase-2-implementation.md](phase-2-implementation.md).

## 1. Conventions

* Primary keys are **ULID text** (`TEXT PRIMARY KEY`, 26 characters).
* Times: wall-clock timestamps are `INTEGER` Unix ms in UTC (`*_at`). Media timestamps are `INTEGER` ms from the start of the media (`start_ms`, `end_ms`). Floats are never used for time.
* Flexible or nested data goes in `TEXT` JSON columns (`*_json`), checked by Pydantic at the repository edge. Anything we filter on is a real column.
* Soft delete: `deleted_at` on user-facing aggregates. GC removes the files, then the rows.
* Pragmas: `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`, `synchronous=NORMAL`.
* Every table has `created_at`. Mutable tables also have `updated_at`.
* Migrations: Alembic only. Hand edits to the schema are not allowed. Big analysis payloads (full word-level transcripts, per-frame data) live in **artifact files**. The database keeps the summaries and indexes needed for querying.

## 2. Entity relationships

```mermaid
erDiagram
    users ||--o{ projects : owns
    projects ||--o{ media_assets : has
    projects ||--o| transcripts : has
    transcripts ||--o{ transcript_segments : has
    projects ||--o{ scenes : has
    projects ||--o{ clips : has
    clips ||--o{ renders : has
    renders }o--|| media_assets : output
    projects ||--o{ jobs : runs
    jobs ||--o{ job_events : logs
    projects ||--o| live_sessions : may_have
    live_sessions ||--o{ live_segments : has
    live_sessions ||--o{ live_suggestions : has
    users ||--o{ quota_policies : has
    users ||--o{ quota_ledger : has
    clips ||--o{ clip_feedback : has
```

## 3. Tables

### `users`
Only one row (`id='local'`) in the MVP. It exists so a multi-user version doesn't need a rewrite.
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| display_name | TEXT | |
| timezone | TEXT | IANA, e.g. `Asia/Kolkata`; used for quota days |
| created_at | INTEGER | |

### `projects`
One source video (or live session) and everything made from it.
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| user_id | TEXT FK users | |
| name | TEXT | defaults to the source title |
| source_type | TEXT | `youtube` \| `upload` \| `local_path` \| `live` |
| source_url | TEXT NULL | normalized URL for youtube/live |
| source_ref | TEXT NULL | upload_id or the absolute path for `local_path` in reference mode |
| source_meta_json | TEXT | yt-dlp info subset (title, channel, upload_date, chapters, was_live), original file name |
| status | TEXT | `draft` \| `queued` \| `processing` \| `ready` \| `failed` \| `cancelled` \| `live` |
| current_stage | TEXT NULL | |
| settings_json | TEXT | clip settings snapshot (target duration, count, aspect, caption preset, language, quality) |
| duration_ms | INTEGER NULL | |
| width, height | INTEGER NULL | |
| fps | REAL NULL | display only |
| language | TEXT NULL | detected or chosen |
| error_code | TEXT NULL | last failure |
| created_at, updated_at, deleted_at | INTEGER | |

Indexes: `(user_id, created_at DESC)`, `(status)`.

### `media_assets`
Every file ClipForge creates or owns.
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| project_id | TEXT FK | `ON DELETE CASCADE` |
| kind | TEXT | `source` \| `proxy` \| `audio` \| `thumbnail` \| `render` \| `live_segment` \| `artifact` |
| rel_path | TEXT UNIQUE | relative to `CLIPFORGE_HOME` |
| mime | TEXT | |
| size_bytes | INTEGER | |
| duration_ms | INTEGER NULL | |
| sha256 | TEXT NULL | sources and renders |
| retention | TEXT | `durable` \| `disposable` \| `pinned` |
| expires_at | INTEGER NULL | set by the retention policy |
| created_at | INTEGER | |

Indexes: `(project_id, kind)`, `(retention, expires_at)`.

### `transcripts`
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| project_id | TEXT FK UNIQUE | one current transcript per project |
| engine | TEXT | `faster-whisper` |
| model | TEXT | e.g. `small` |
| language | TEXT | |
| word_count | INTEGER | |
| artifact_asset_id | TEXT FK media_assets | full `transcript.json` with words |
| created_at | INTEGER | |

### `transcript_segments`
Sentence-level rows used for search and the transcript view. Word timings are kept in `words_json`, so we avoid a table with millions of word rows.
| column | type | notes |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | |
| transcript_id | TEXT FK | cascade |
| idx | INTEGER | order |
| start_ms, end_ms | INTEGER | |
| text | TEXT | |
| words_json | TEXT | `[{w, s, e, p}]` (word, start ms, end ms, probability) |
| avg_logprob | REAL | |

Indexes: `(transcript_id, start_ms)`. An FTS5 virtual table `transcript_fts(text)` over segments provides search.

### `scenes`
| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| project_id | TEXT FK | cascade |
| start_ms, end_ms | INTEGER | |
| cut_score | REAL | detector strength |

Index: `(project_id, start_ms)`.

### `clips`
Both candidates and the clips the user keeps. Candidates that don't pass pre-filtering stay in `candidates.json` and are **not** stored here.
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| project_id | TEXT FK | cascade |
| origin | TEXT | `ai` \| `manual` \| `live_suggestion` \| `live_mark` |
| status | TEXT | `candidate` \| `selected` \| `discarded` \| `rendered` \| `exported` |
| rank | INTEGER NULL | AI ranking at selection time |
| start_ms, end_ms | INTEGER | current (possibly user-edited) bounds |
| orig_start_ms, orig_end_ms | INTEGER | AI-proposed bounds |
| title | TEXT | |
| hook_text | TEXT NULL | |
| reason | TEXT NULL | LLM explanation |
| score_total | REAL | 0–100 |
| score_breakdown_json | TEXT | heuristic features, LLM rubric, weights, penalties |
| scoring_version | TEXT | e.g. `hybrid-v1` + prompt hash + model |
| caption_overrides_json | TEXT NULL | user word edits and style overrides |
| reframe_mode | TEXT | `auto` \| `center` \| `manual` |
| reframe_offset_json | TEXT NULL | manual x-offset |
| user_edited | INTEGER (bool) | |
| created_at, updated_at, deleted_at | INTEGER | |

Indexes: `(project_id, status, score_total DESC)`.

### `renders`
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| clip_id | TEXT FK | cascade |
| revision | INTEGER | goes up on each re-render |
| preset | TEXT | `vertical_1080x1920` \| `square_1080` \| `landscape_1920x1080` |
| caption_style | TEXT | preset ID |
| params_hash | TEXT | hash of (bounds, crop path, captions, preset) used to skip identical re-renders |
| status | TEXT | `queued` \| `running` \| `done` \| `failed` |
| output_asset_id | TEXT FK media_assets NULL | |
| exported_path | TEXT NULL | absolute path in the export dir (shown to the user only) |
| created_at, finished_at | INTEGER | |

Unique: `(clip_id, params_hash)`.

### `jobs`
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| project_id | TEXT FK NULL | NULL for system jobs (gc) |
| user_id | TEXT FK | |
| type | TEXT | `ingest`, `probe`, `prepare_media`, `transcribe`, `analyze`, `score`, `reframe`, `render`, `export`, `live_capture`, `live_analyze`, `gc` |
| status | TEXT | `queued` \| `running` \| `succeeded` \| `failed` \| `cancelled` |
| resource_class | TEXT | `io` \| `ffmpeg` \| `ml` \| `cv` \| `live` \| `system` |
| priority | INTEGER | higher runs first; live = 100, interactive render = 50, batch = 10, gc = 0 |
| payload_json | TEXT | handler input |
| result_json | TEXT NULL | handler output summary |
| progress | REAL | 0–1 |
| progress_message | TEXT NULL | |
| attempts | INTEGER | |
| max_attempts | INTEGER | |
| run_after | INTEGER | backoff scheduling |
| lease_owner | TEXT NULL | worker ID |
| lease_expires_at | INTEGER NULL | |
| cancel_requested | INTEGER (bool) | |
| parent_job_id | TEXT NULL | fan-out parent (e.g. score → N renders) |
| idempotency_key | TEXT UNIQUE NULL | e.g. `{project_id}:transcribe:{input_hash}` |
| error_code, error_message | TEXT NULL | |
| error_detail_json | TEXT NULL | stderr tail, traceback (logs only) |
| created_at, started_at, finished_at, updated_at | INTEGER | |

Indexes: `(status, resource_class, priority DESC, run_after, created_at)` (the claim query), `(project_id, created_at)`, `(status, lease_expires_at)`.

### `job_events`
Append-only. Feeds SSE and the logs drawer.
| column | type | notes |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | used as the SSE `id` (cursor) |
| job_id | TEXT FK | cascade |
| project_id | TEXT NULL | copied here for cheap per-project streams |
| ts | INTEGER | |
| level | TEXT | `debug` \| `info` \| `warn` \| `error` |
| kind | TEXT | `progress` \| `stage` \| `log` \| `status` |
| progress | REAL NULL | |
| message | TEXT | |
| data_json | TEXT NULL | |

Indexes: `(project_id, id)`, `(job_id, id)`. Progress events are throttled to at most 2 per second per job and trimmed after 7 days by GC.

### `live_sessions`
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| project_id | TEXT FK UNIQUE | |
| source_url | TEXT | |
| status | TEXT | `starting` \| `capturing` \| `reconnecting` \| `stopping` \| `ended` \| `failed` |
| segment_seconds | INTEGER | default 10 |
| window_seconds | INTEGER | analysis window, default 180 |
| retain_minutes | INTEGER | ring buffer, default 120 |
| auto_suggest | INTEGER (bool) | |
| started_at, ended_at | INTEGER | |
| captured_ms | INTEGER | |
| transcribed_until_ms | INTEGER | |
| analyzed_until_ms | INTEGER | |
| lag_ms | INTEGER | live edge minus transcribed edge |
| reconnects | INTEGER | |

### `live_segments`
| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| session_id | TEXT FK | cascade |
| idx | INTEGER | |
| rel_path | TEXT | |
| start_ms, end_ms | INTEGER | session timeline |
| discontinuity | INTEGER (bool) | first segment after a reconnect |
| transcribed | INTEGER (bool) | |
| pinned | INTEGER (bool) | used by a clip, so not evicted |

Unique: `(session_id, idx)`.

### `live_suggestions`
| column | type | notes |
|---|---|---|
| id | TEXT PK | |
| session_id | TEXT FK | |
| start_ms, end_ms | INTEGER | |
| score | REAL | |
| title, reason | TEXT | |
| status | TEXT | `new` \| `accepted` \| `dismissed` \| `expired` |
| clip_id | TEXT FK NULL | set on accept |
| created_at | INTEGER | |

### `quota_policies`
| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| user_id | TEXT FK | |
| metric | TEXT | `source_minutes`, `jobs_started`, `clips_rendered`, `live_minutes` |
| daily_limit | INTEGER | in units of the metric; `-1` = unlimited |
| updated_at | INTEGER | |

Unique: `(user_id, metric)`.

### `quota_ledger`
| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| user_id | TEXT FK | |
| metric | TEXT | |
| day | TEXT | `YYYY-MM-DD` in the user's timezone at reservation time |
| amount | INTEGER | |
| state | TEXT | `reserved` \| `committed` \| `released` |
| job_id | TEXT NULL | |
| project_id | TEXT NULL | |
| created_at, updated_at | INTEGER | |

Indexes: `(user_id, metric, day, state)`, `(job_id)`. See [09](09-daily-quota-system.md).

### `clip_feedback`
For tuning scoring later.
| column | type | notes |
|---|---|---|
| id | INTEGER PK | |
| clip_id | TEXT FK | |
| action | TEXT | `keep` \| `discard` \| `trim` \| `render` \| `export` \| `rating` |
| value_json | TEXT NULL | e.g. trim deltas or a 1–5 rating |
| created_at | INTEGER | |

### `settings`
| column | type | notes |
|---|---|---|
| key | TEXT PK | e.g. `defaults.clip`, `models.whisper`, `retention` |
| value_json | TEXT | |
| updated_at | INTEGER | |

## 4. Concurrency notes

* WAL lets the API read while the worker writes. Only one writer at a time, which is fine at our write rate (progress events are throttled).
* Write transactions must be short. No ffmpeg or model call ever runs inside an open transaction.
* Job claims and quota reservations use `BEGIN IMMEDIATE`, so two writers can't race to read then update the same rows.
