# 11 — Storage Management

## 1. Principles

* **One root** (`CLIPFORGE_HOME`) for everything ClipForge owns. Exports go to a separate, user-visible directory (`CLIPFORGE_EXPORT_DIR`), and **ClipForge never deletes exports**.
* **Every file is registered** in `media_assets`, with a `kind` and a `retention` class. A file on disk with no row is an orphan and gets collected. A row with no file is reported and repaired.
* **IDs, not paths.** The database stores paths relative to the root. All paths are built by `storage.paths` from IDs, and anything that resolves outside the root is refused.
* **Atomic writes.** Write to `tmp/` on the **same volume**, `fsync`, then `os.replace` into place. Readers never see a partial file.

## 2. Size model (rough, per hour of 1080p source)

| Item | Size | Retention class | Default lifetime |
|------|------|-----------------|------------------|
| Source (YouTube 1080p H.264) | 1.5–3 GB | `durable` | Until the project is deleted, or **source auto-purge** after 30 days once all wanted clips are rendered (setting; off by default) |
| Proxy 480p | 150–250 MB | `disposable` | 14 days after the last project access (regenerated when needed) |
| `audio.wav` 16 kHz mono | ~115 MB | `disposable` | Deleted when the `score` stage succeeds |
| Frame samples / temp | varies | `tmp` | Deleted when the job ends |
| Artifacts (transcript, scenes, features, candidates) | < 20 MB | `durable` | With the project |
| Renders (30 s, 1080×1920) | 15–30 MB each | `durable` | With the project |
| Live segments | 2–2.7 GB/h | `disposable` (ring) / `pinned` | `retain_minutes` ring buffer, see [10](10-live-stream-architecture.md) |
| Whisper and MediaPipe models | 0.5–3 GB | `durable` | Until removed in Settings |
| Ollama models | Managed by Ollama (`~/.ollama`) | — | Not ours; shown read-only |

## 3. Disk-space guards

> **Phase 2 status:** the hard floor is configurable and defaults to **2 GB**, with health warnings below 10 GB (`CLIPFORGE_MIN_FREE_BYTES`, `CLIPFORGE_WARN_FREE_BYTES`). Library layout so far: `uploads/<id>/`, `projects/<id>/{source,thumbs}/`, `tmp/<job_id>/`, `db/`.

Checked with `shutil.disk_usage(CLIPFORGE_HOME)`:

| Threshold (configurable) | Default | Behavior |
|---|---|---|
| **Soft** | 20 GB free | UI warning banner. GC runs right away. |
| **Hard** | 8 GB free | New projects and renders are refused with `DISK_LOW` (507). Running jobs go on. Live eviction gets aggressive. |
| **Critical** | 2 GB free | Running ffmpeg-class jobs pause at their next check. Live capture stops cleanly. |

**Pre-flight estimate**: before a project is queued, `estimate_bytes(source_duration, height)` (source plus proxy plus audio, ×1.2) must fit within `free − hard threshold`. Otherwise `DISK_INSUFFICIENT` comes back with the number needed.

**Optional total cap**: `max_library_gb` (default unset). When set, the oldest `disposable` assets go first, then the user is asked to delete projects.

## 4. Garbage collection (`gc` job, resource class `system`)

Runs at worker startup, every 6 hours, and when the soft threshold is crossed. Steps:

1. **tmp sweep**: remove `tmp/*` entries older than 1 h that belong to no running job.
2. **Expired disposables**: `media_assets WHERE retention='disposable' AND expires_at < now`. Delete the file, then the row.
3. **Soft-deleted projects**: `deleted_at < now − 24 h` (an undo window). Delete the project directory recursively (checked to be inside the root), then cascade-delete the rows.
4. **Live ring eviction**: for sessions that have ended, apply the retention rules. Active sessions evict in their own loop.
5. **Orphan scan** (weekly): walk `projects/` and `live/`. Files with no `media_assets` row and older than 24 h get moved to `trash/` for 7 days, then deleted. Rows with no file are marked `missing` in `media_assets`. The UI offers regeneration where possible (proxy, renders).
6. **Event and ledger compaction**: trim `job_events` older than 7 days (except `error` level, kept 30 days).
7. Run `PRAGMA wal_checkpoint(TRUNCATE)` now and then, and `VACUUM` monthly when idle.

Each run logs what it reclaimed, and `GET /api/system/storage` shows usage by `kind`, the last GC result, and a "clean now" action.

## 5. External volumes and moving the library

* `CLIPFORGE_HOME` may live on an external disk (e.g. `/Volumes/...`). On startup and before each job, the API and worker check for a **marker file** `.clipforge-home` (with a library UUID) at the root. If it's missing because the volume isn't mounted, the API reports `LIBRARY_UNAVAILABLE`, the worker claims nothing, and **no directories are recreated**. That avoids silently writing a new empty library onto the boot disk.
* Moving the library means moving the directory and updating `CLIPFORGE_HOME`. It works because all database paths are relative.
* `tmp/` must be on the same volume as the library so `os.replace` stays atomic.
* Spotlight and Time Machine: we add a `.metadata_never_index` file in `work/` and `live/`, and suggest excluding `work/` and `live/` from Time Machine (doctor hint). We don't change system settings ourselves.

## 6. Deletion semantics

| User action | Effect |
|---|---|
| Delete clip | Soft delete. Its renders are deleted with it at GC. Exported copies stay. |
| Delete project | Soft delete, with a 24 h undo. Then all of its files and rows are removed. |
| "Free up space" in a project | Delete the source, proxy, and audio while keeping artifacts and renders. Re-editing then needs the source again, and the project is marked `source_purged`. |
| Remove model | Delete it from `models/` (confirmed in the UI). It's downloaded again when next used. |
