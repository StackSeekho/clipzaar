# Phase 3 — YouTube Import (implementation notes)

Phase 3 adds **YouTube import** to the Phase 2 pipeline. A link is checked first (metadata, thumbnail, eligibility). Then the video is downloaded locally with yt-dlp, with live progress, cancel and resumable retries, and goes through **the same probe and thumbnail stages as uploaded files**. Transcription is not part of this phase.

Endpoints: [api.md → YouTube sources](api.md#youtube-sources).

## 1. Requirements

* `yt-dlp[default]` is a pinned Python dependency in `apps/api` (2026.11.23, including `yt-dlp-ejs`). It runs as `python -m yt_dlp` from the project venv, so its version is tied to the lockfile.
* **deno** (`brew install deno`): yt-dlp needs a JavaScript runtime for YouTube's player challenges. It is detected automatically (`CLIPFORGE_YTDLP_JS_RUNTIME=auto`). Without it, health shows a warning and some videos may fail or offer fewer formats. (Node 20 is too old for yt-dlp's solver.)
* FFmpeg (already required) merges the separate video and audio streams.

## 2. Flow

```mermaid
sequenceDiagram
    participant UI as Web (YouTube page)
    participant API as FastAPI
    participant Y as yt-dlp (subprocess)
    participant W as Worker

    UI->>API: POST /api/sources/youtube/inspect {url}
    API->>API: normalize URL (host allow-list, 11-char id)
    API->>Y: --dump-single-json --skip-download
    API->>API: eligibility rules · fetch thumbnail (i.ytimg.com) → cache
    API-->>UI: title, channel, duration, thumbnail, quality, size, eligible/why
    UI->>API: POST /api/projects {source:{type:"youtube", url}}
    API->>API: re-check (cached) · project + job(import_youtube) in one txn
    W->>Y: download → projects/<id>/download/ (progress JSON lines)
    W->>W: move → source/ · sha256 · ffprobe · thumbnails (shared with uploads)
```

## 3. Code

| File | Responsibility |
|---|---|
| `media/youtube.py` | URL parsing and normalization; the yt-dlp command (`--ignore-config --no-playlist --use-extractors youtube`, no cookies); `classify()` maps yt-dlp `ERROR:` lines to codes; `eligibility()`; thumbnail fetch (host allow-list, size cap, WebP→JPEG); `download()` with progress parsing |
| `core/proc.py` | Shared subprocess runner: process group, stdout line callback, stall detection, cancel/timeout kill. FFmpeg now uses it too. |
| `services/youtube_sources.py` | Inspection cache (15 min), thumbnail cache, duplicate lookup |
| `jobs/handlers.py` | `import_youtube` (download stage) and `ingest_upload` (import stage), both followed by the shared `analyze()` (probe + thumbnails). `PIPELINES` defines each job type's stages and progress ranges. |
| `api/routes/sources.py` | Inspect and thumbnail endpoints |
| migration `2843861bff74` | `projects.external_id` (video id, indexed) and `projects.source_meta` (JSON) |

## 4. Eligibility and access policy

ClipForge imports only videos **anyone can watch without signing in**. It never uses cookies or accounts, and never circumvents DRM or access controls.

| Situation | Result |
|---|---|
| Public or unlisted video, any age (e.g. 2005's "Me at the zoo") | Eligible |
| Recorded livestream (`was_live`) | Eligible, with a note that long streams take time |
| Live now / upcoming / just ended (`post_live`) | Not eligible yet, with a clear reason (live → "Capture live instead") |
| Private · members-only · Premium/purchase · needs sign-in · 18+ | Refused: `VIDEO_PRIVATE`, `VIDEO_RESTRICTED`, `AGE_RESTRICTED` |
| DRM formats | Refused: `DRM_PROTECTED` |
| Region-blocked · removed | Refused: `GEO_RESTRICTED`, `VIDEO_UNAVAILABLE` |
| YouTube bot check | Reported (`YOUTUBE_BOT_CHECK`), not retried automatically, never bypassed |
| Longer than 6 h | Refused: `MEDIA_TOO_LONG` |

## 5. Download, progress, reliability

* **Format**: best ≤ 1080p, preferring H.264/AAC (`-f "bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b" -S res:1080,vcodec:h264,acodec:aac`), merged into MP4 or MKV. When YouTube offers only VP9 at the top resolution (as with Big Buck Bunny), that's what is stored; ffprobe reports the real codec.
* **Progress**: yt-dlp prints a JSON progress line (`--progress-template "download:CFPROGRESS %(progress)j"`), which becomes a stage message like `Downloading 1080p · 61.0 MB of 119.8 MB · 45.6 MB/s · 0:01 left · stream 1/2`, then `Merging video and audio`. The download is 0–75 % of the job's progress, probe and thumbnails the rest.
* **Cancel**: the worker checks every second. yt-dlp and its ffmpeg merger are killed as one process group.
* **Resume**: partial files are kept in `projects/<id>/download/` across failures and cancels, and yt-dlp `--continue` picks them up on retry. The folder is removed after success, and with the project on delete.
* **Network errors** (`NETWORK_ERROR`, `RATE_LIMITED`, `NETWORK_STALLED` after 120 s without output, unknown `DOWNLOAD_FAILED`) retry automatically with backoff (up to 3 attempts), each continuing the partial download. Permanent problems fail immediately with a readable message, and **Retry** is always available.
* **Disk**: the estimated size × 1.15 plus the 2 GB floor is checked before downloading.
* After downloading, the file gets a SHA-256 hash and is probed like an upload, so the stored metadata (resolution, fps, codecs, audio) describes the **actual file**, not YouTube's claims.

## 6. Frontend

* **YouTube page**:
  * link check with accepted formats and real example links;
  * source preview: local thumbnail, title, channel link, duration, upload date, views, chapters, recorded-livestream badge, the quality and size that will be downloaded, an "Open on YouTube" link;
  * an "already imported" notice;
  * specific titles and icons for every error code, with **Try again** on retryable ones;
  * live-now redirect to live capture;
  * "Import & process" disabled for ineligible videos.
* **Project page**:
  * while downloading, the YouTube thumbnail with live download status;
  * afterwards, the same player, thumbnails and metadata as uploads;
  * the source card adds views, publish date and recorded-livestream type;
  * the pipeline shows **Download → Extract metadata → Thumbnails**.
* **Queue**: `import_youtube` jobs appear as "YouTube import".
* `PREVIEW_FEATURES.youtube` is now `false`; live capture, clips and settings remain previews.

## 7. Testing

**Automated** (`apps/api/tests/test_youtube.py`, 56 tests; 107 in the whole suite) runs offline against `tests/fake_ytdlp.py`. That script reproduces real yt-dlp output and YouTube's real error messages:

* every URL form, plus invalid, playlist, channel and other-host links;
* error classification for each code;
* inspect for public, recorded-livestream, live, upcoming, post-live, DRM, too-long and premium-only videos;
* inspect errors for private, members-only, age-gated, unavailable, geo-blocked, network and bot-check cases;
* the end-to-end import: real ffprobe metadata, thumbnails, scratch-folder cleanup, events, duplicate detection;
* live progress messages;
* network failure → automatic retry → resume;
* failure → kept partial → manual retry;
* a permanent download failure after 3 attempts;
* cancelling a running download (killed in under 5 s), then retry → ready;
* inspection cache reuse, request validation, the health check, two imports at once.

**Real YouTube, tested on this Mac:**

| Video | Result |
|---|---|
| "Me at the zoo" (2005, `jNQXAC9IVRw`) | Inspect with thumbnail and metadata → imported, 320×240 15 fps, 8 thumbnails |
| "Big Buck Bunny" (Blender, `YE7VzlLtp-4`, 1080p) | Live progress up to 45 MB/s → **cancelled at 37 %** (yt-dlp killed, 90 MB partial kept) → **retry resumed at 86 MB** → ready, 1920×1080 24 fps, VP9 + AAC. Imported a second time through the UI. |
| Recorded livestream ("ASEAN-India Summit replay", `Bx4Op9olxlg`) | `was_live`, eligible with a note → imported, 1280×720 30 fps H.264, about 18.6 min |
| `youtu.be/xxxxxxxxxxx` | `VIDEO_UNAVAILABLE` with a readable message |
| A playlist link | `NOT_A_VIDEO_URL` |

The large test imports were deleted afterwards to free disk space.

## 8. Not in Phase 3

Transcription, clip detection, live capture (the UI remains a preview), cookie or login-based access (deliberately never), and playlist/channel batch import.
