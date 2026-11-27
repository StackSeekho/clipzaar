# ClipForge API Reference (Phases 2–4A)

Base URL: `http://localhost:8000` (bound to `127.0.0.1`). Interactive docs: **`/api/docs`** (Swagger UI) and **`/api/openapi.json`**.

All JSON uses **camelCase**. Timestamps are Unix **milliseconds**, media positions are **ms from the start** of the video. IDs are prefixed ULIDs (`upl_…`, `prj_…`, `job_…`, `ast_…`).

## Conventions

### Required headers

| Header | When | Why |
|---|---|---|
| `X-ClipForge-Client: <any value>` | every `POST` / `PATCH` / `DELETE` | Blocks cross-site form posts and "simple" CSRF requests (see [12-security](12-security.md)) |
| `Host` must be `localhost` / `127.0.0.1` / `[::1]` | always | Defeats DNS rebinding |
| `Origin`, if sent, must be the web app (`http://localhost:3000`, `http://127.0.0.1:3000`) | always | Other sites can't drive the API |

### Error envelope

Every error response, whatever the status code, has this body:

```json
{
  "error": {
    "code": "UNSUPPORTED_FILE_TYPE",
    "message": "“notes.mp4” doesn't look like a video file …",
    "retryable": false,
    "details": {},
    "requestId": "f6e0f01a24fb"
  }
}
```

`code` is stable and safe to switch on; `message` is written for people. Every response carries `X-Request-Id`, which also appears in the server log.

| HTTP | Codes |
|---|---|
| 400 | `INVALID_CONTENT_TYPE`, `NO_FILES`, `TOO_MANY_FILES`, `MALFORMED_UPLOAD`, `UPLOAD_INTERRUPTED` |
| 403 | `FORBIDDEN_HOST`, `FORBIDDEN_ORIGIN`, `MISSING_CLIENT_HEADER`, `FORBIDDEN` (path escaped the library) |
| 404 | `NOT_FOUND`, `UPLOAD_NOT_FOUND`, `ASSET_MISSING` |
| 409 | `INVALID_STATE`, `UPLOAD_ALREADY_USED`, `UPLOAD_NOT_USABLE`, `NOTHING_TO_CANCEL` |
| 413 | `FILE_TOO_LARGE` (whole request over the limit; per-file overages are reported per file, see below) |
| 422 | `INVALID_INPUT` (body validation; `details.fields` lists the fields) |
| 500 | `INTERNAL` (`retryable: true`) |
| 503 | `TOOL_MISSING`, `LIBRARY_UNAVAILABLE` |
| 422 / 429 / 502 / 504 (YouTube) | see [YouTube errors](#youtube-errors) |
| 507 | `DISK_LOW` |

### Statuses

**Job** (`job.status`): `queued → preparing → processing → completed`, or `failed` / `cancelled`.

| Status | Meaning |
|---|---|
| `queued` | Waiting for a worker slot. Also the status while waiting to **retry** after a transient error (`runAfter` says when). |
| `preparing` | Claimed by a worker: importing/downloading the source and extracting metadata (`stage` = `ingest` or `download`, then `probe`). |
| `processing` | Generating outputs; in Phase 2 that's thumbnails (`stage` = `thumbnails`). |
| `completed` | Done. `progress` = 1. |
| `failed` | A permanent error, or retries ran out. `error` explains why. |
| `cancelled` | Cancelled by the user. |

**Project** (`project.status`) mirrors its latest job: `queued`, `processing` (job `preparing`/`processing`), `ready` (job `completed`), `failed`, `cancelled`.

---

## Uploads

### `POST /api/uploads`

Upload **one or more** videos as `multipart/form-data`, with each file in a part named `files`.

```bash
curl -X POST http://localhost:8000/api/uploads \
  -H "X-ClipForge-Client: curl" \
  -F "files=@talk.mp4" -F "files=@phone-clip.mov"
```

The body is **streamed** straight into the library (`uploads/<id>/source.<ext>`) and hashed (SHA-256) as it arrives. Nothing is spooled to the system temp folder. Each file is validated in order:

1. **Extension** must be on the allow-list (`.mp4 .mov .m4v .mkv .webm .ts .mts .avi`). Checked as soon as the part headers arrive.
2. **Size** must be ≤ `CLIPFORGE_MAX_UPLOAD_BYTES` (default 20 GB). Checked while streaming; an oversized file stops being written immediately.
3. **Signature**: the first 4 KiB must match a known container (ISO-BMFF `ftyp`, EBML, RIFF, MPEG-TS sync bytes).
4. **ffprobe**: the file needs a real video stream with a supported codec, a duration of 1 s–6 h, and dimensions ≤ 8192 px.

The whole request is refused up front (413 / 507) if `Content-Length` exceeds the limit or the free disk space. At most `CLIPFORGE_MAX_FILES_PER_REQUEST` (20) files are accepted per request.

**201 response.** Each file is accepted or rejected individually, so one bad file doesn't fail the batch:

```json
{
  "uploads": [
    {
      "uploadId": "upl_01m8c2xhaxznsaj9nscxbs3qgk",
      "filename": "talk.mp4",
      "sizeBytes": 2866007,
      "status": "accepted",
      "error": null,
      "warnings": [],
      "media": { "container": "mov,mp4,m4a,3gp,3g2,mj2", "durationMs": 8000, "video": { "codec": "h264", "width": 1280, "height": 720, "fps": 30.0, "…": "…" }, "audio": [ { "codec": "aac", "channels": 1, "sampleRate": 44100 } ], "hasAudio": true },
      "duplicateOf": null
    },
    {
      "uploadId": null,
      "filename": "notes.txt",
      "sizeBytes": 6,
      "status": "rejected",
      "error": { "code": "UNSUPPORTED_FILE_TYPE", "message": "“notes.txt” isn't a supported video type. …", "retryable": false },
      "warnings": [],
      "media": null,
      "duplicateOf": null
    }
  ],
  "accepted": 1,
  "rejected": 1
}
```

| Per-file `error.code` | Cause |
|---|---|
| `UNSUPPORTED_FILE_TYPE` | Extension not allowed, or contents aren't a video container |
| `FILE_TOO_LARGE` | Over the size limit |
| `EMPTY_FILE` | 0 bytes |
| `MEDIA_CORRUPT` | ffprobe couldn't read it |
| `NO_VIDEO_STREAM` | Audio-only file (or no video track) |
| `UNSUPPORTED_CONTAINER`, `UNSUPPORTED_CODEC` | Readable, but not a supported format |
| `MEDIA_TOO_SHORT`, `MEDIA_TOO_LONG`, `RESOLUTION_TOO_LARGE` | Outside the limits |

`warnings` don't block anything. Each starts with a code: `NO_AUDIO`, `VFR`, `HDR`, `MULTI_AUDIO`. `duplicateOf` is set when the same bytes (by SHA-256) already belong to a project.

Uploads that are never turned into a project are deleted after `CLIPFORGE_UPLOAD_TTL_S` (24 h).

### `GET /api/uploads/{uploadId}`
Returns the upload with its extracted `media`.

### `DELETE /api/uploads/{uploadId}` → 204
Discards an unused upload and its file. Returns `409 INVALID_STATE` if it already belongs to a project.

---

## YouTube sources

### `POST /api/sources/youtube/inspect`

Checks a link and reads the video's metadata with `yt-dlp --dump-single-json --skip-download`. **Nothing is downloaded.** Use it to show source information before the user commits.

```json
{ "url": "https://youtu.be/jNQXAC9IVRw" }
```

Accepted link forms: `youtube.com/watch?v=…` (extra parameters like `t`, `list` and `si` are ignored), `youtu.be/…`, `m.` / `music.` subdomains, `/shorts/…`, `/live/…`, `/embed/…`, `youtube-nocookie.com/embed/…`, or a bare 11-character video ID. Every form is normalized to `https://www.youtube.com/watch?v=<id>` before yt-dlp sees it.

**200**

```json
{
  "videoId": "jNQXAC9IVRw",
  "url": "https://www.youtube.com/watch?v=jNQXAC9IVRw",
  "title": "Me at the zoo",
  "channel": "jawed",
  "channelUrl": "https://www.youtube.com/channel/UC4QobU6STFB0P71PMvOGN5A",
  "durationMs": 19000,
  "uploadDate": "2005-04-24",
  "liveStatus": "not_live",
  "availability": "public",
  "ageLimit": 0,
  "viewCount": 449459176,
  "chapters": 0,
  "description": "The first video on YouTube…",
  "thumbnailUrl": "/api/sources/youtube/jNQXAC9IVRw/thumbnail",
  "formatLabel": "240p",
  "width": 320,
  "height": 240,
  "fps": 15,
  "estimatedBytes": 635110,
  "eligible": true,
  "ineligible": null,
  "warnings": [],
  "duplicateOf": null
}
```

* `liveStatus`: `not_live` · `was_live` (a recorded livestream, **eligible**) · `is_live` · `is_upcoming` · `post_live` (ended, but YouTube is still processing the recording).
* `eligible: false` comes with `ineligible: { code, message }`. Codes: `SOURCE_IS_LIVE`, `SOURCE_UPCOMING`, `SOURCE_PROCESSING`, `VIDEO_PRIVATE`, `VIDEO_RESTRICTED` (premium / subscriber / needs a signed-in account), `AGE_RESTRICTED`, `DRM_PROTECTED`, `MEDIA_TOO_LONG`.
* `formatLabel` and `estimatedBytes` describe what would actually be downloaded (≤ 1080p, H.264/AAC preferred).
* `warnings`: `RECORDED_LIVESTREAM`, `UNLISTED`, `UNKNOWN_DURATION`.
* `thumbnailUrl` is **served by ClipForge**. The image is fetched once from `i.ytimg.com` and cached in the library, so the browser never contacts YouTube.
* `duplicateOf` is set when a project from the same video already exists.

Results are cached for 15 minutes (`CLIPFORGE_YOUTUBE_INSPECT_CACHE_S`), so creating the project right afterwards doesn't call YouTube again.

### `GET /api/sources/youtube/{videoId}/thumbnail`
Returns the cached JPEG thumbnail, or 404.

### YouTube errors

Inspection and import failures use the standard error envelope. `details.ytdlp` carries yt-dlp's raw `ERROR:` line for diagnostics.

| Code | HTTP | Retryable | Meaning |
|---|---|---|---|
| `INVALID_URL` · `NOT_A_VIDEO_URL` · `UNSUPPORTED_SOURCE_HOST` | 400 | no | Bad link, a playlist or channel link, or a site other than YouTube |
| `VIDEO_PRIVATE` | 422 | no | Private video |
| `VIDEO_RESTRICTED` | 422 | no | Members-only, Premium, or purchase required |
| `AGE_RESTRICTED` | 422 | no | Needs a signed-in account |
| `GEO_RESTRICTED` | 422 | no | Not available in your region |
| `DRM_PROTECTED` | 422 | no | DRM; never circumvented |
| `VIDEO_UNAVAILABLE` | 422 | no | Removed, terminated, or doesn't exist |
| `SOURCE_UPCOMING` | 422 | no | Premiere or stream hasn't started |
| `FORMAT_UNAVAILABLE` | 422 | no | No downloadable format offered |
| `YOUTUBE_BOT_CHECK` | 429 | no | YouTube wants a sign-in to prove you're not a bot. ClipForge won't sign in or bypass it; try again later. |
| `RATE_LIMITED` | 429 | yes | HTTP 429 from YouTube |
| `NETWORK_ERROR` | 502 / 504 | yes | DNS, connection, TLS, or timeout problems |
| `NETWORK_STALLED` | — (job) | yes | A download made no progress for 120 s and was restarted |
| `DOWNLOAD_FAILED` | 502 | yes | Any other yt-dlp failure |
| `DISK_FULL` · `DISK_LOW` | 507 | no | Not enough space for the download |

---

## Live recordings

A recording captures a live stream to disk. FFmpeg stream-copies it (no re-encoding) into 10-second MPEG-TS segments, which are joined into one MP4 when the recording stops. Recordings run on **dedicated worker slots** (`CLIPFORGE_LIVE_MAX_CONCURRENT`, default 2), so they never block processing jobs.

| `sourceType` | Input | Notes |
|---|---|---|
| `youtube` | A YouTube watch/live URL that is **live now** | Resolved with yt-dlp to its HLS playlists (separate video and audio) on every (re)connect. Same access policy as YouTube import: private, members-only, age-restricted and DRM streams are refused. |
| `hls` | `http(s)://…m3u8` (or another HTTP stream FFmpeg reads) | Private, loopback and LAN addresses are blocked unless `CLIPFORGE_LIVE_ALLOW_PRIVATE_NETWORK=true` |
| `rtmp` | `rtmp://` or `rtmps://` pull from a server you control | Stream keys in the URL are masked (`••••`) in responses |
| `rtmp_listen` | No URL: ClipForge listens on `rtmp://127.0.0.1:<port>/live/<key>` | For OBS on this Mac. Loopback only, with a random stream key per recording. |

If `sourceType` is omitted, it's detected from the URL (YouTube host → `youtube`, `rtmp(s)://` → `rtmp`, anything else → `hls`).

**Recording statuses:** `queued → connecting` (or `waiting` for `rtmp_listen`) `→ recording ⇄ reconnecting → stopping → finalizing → completed`, or `failed` / `cancelled`.

**`stopReason`:** `user` · `source_ended` (the HLS playlist ended, or the YouTube event ended) · `max_duration` · `disk_low` · `connection_lost` (no data for `CLIPFORGE_LIVE_RECONNECT_WINDOW_S`, default 300 s). Everything captured is kept in every case.

### `POST /api/recordings/validate`
`{ "url": "https://…/index.m3u8", "sourceType": "hls" }` → `{ ok, sourceType, sourceLabel, url, title, channel, isLive, video: { codec, width, height, fps }, audio: { codec, channels, sampleRate }, warnings }`. Probes the source with ffprobe (or yt-dlp for YouTube). **Nothing is recorded.**

| Error code | Meaning |
|---|---|
| `INVALID_URL` · `INVALID_SOURCE_TYPE` | Malformed URL or unknown type |
| `PRIVATE_NETWORK_BLOCKED` | The host resolves to a private, loopback or LAN address |
| `SOURCE_UNREACHABLE` | DNS failure, timeout, or connection refused (retryable) |
| `SOURCE_NOT_FOUND` · `SOURCE_FORBIDDEN` | 404, or 401/403 |
| `NOT_A_STREAM` · `NO_VIDEO_STREAM` | Not media, or no video track |
| `NOT_LIVE` · `SOURCE_UPCOMING` | YouTube: a regular video, an ended stream, or not started yet |
| `VIDEO_PRIVATE` · `VIDEO_RESTRICTED` · `AGE_RESTRICTED` · … | Same as [YouTube errors](#youtube-errors) |
| `NO_FREE_PORT` | All local RTMP ingest ports (`CLIPFORGE_LIVE_RTMP_PORTS`) are busy |

### `POST /api/recordings` → 201
```json
{ "url": "https://example.com/live/index.m3u8", "title": "Friday stream", "maxDurationS": 7200, "autoConvert": true, "keepSegments": false, "settings": { "aspect": "9:16" } }
```
For OBS, send `{ "sourceType": "rtmp_listen", "title": "…" }`. The response's `ingest` object has `{ server, streamKey, url }` to paste into OBS.

The source is validated first (with the same errors as above), then a `live_record` job is queued at priority 100. `maxDurationS` is 10 s–6 h. `autoConvert` creates a project when the recording completes. `keepSegments` keeps the raw segments after joining.

### `GET /api/recordings` · `GET /api/recordings/{id}`

```json
{
  "id": "rec_01m8dyvgk476002cgp7tj5wewr", "title": "Test pattern stream (owned)",
  "sourceType": "rtmp_listen", "sourceLabel": "Local RTMP ingest (OBS)", "sourceUrl": null,
  "status": "recording", "stopRequested": false, "stopReason": null,
  "durationMs": 33145, "elapsedMs": 49012, "sizeBytes": 11152144, "bitrateKbps": 2756,
  "segmentCount": 4, "reconnects": 1, "maxDurationS": 7200,
  "autoConvert": true, "keepSegments": false,
  "ingest": { "server": "rtmp://127.0.0.1:1935/live", "streamKey": "…", "url": "rtmp://127.0.0.1:1935/live/…" },
  "warnings": [], "error": null,
  "jobId": "job_…", "jobStatus": "processing", "jobMessage": "Recording · 0:00:33 · 10.6 MB · 2756 kb/s",
  "projectId": null, "projectStatus": null, "fileUrl": null,
  "startedAt": 1795764891000, "stoppedAt": null, "lastDataAt": 1795764990000, "createdAt": 1795764890000, "updatedAt": 1795764990000
}
```

`durationMs` is media time actually captured. `elapsedMs` is wall-clock time since the start, so the difference is time spent disconnected. `sizeBytes` and `bitrateKbps` update about once a second while recording. When the recording is `completed`, `media` holds the ffprobe metadata of the final MP4 and `fileUrl` serves it. `warnings` can include `RECONNECTED`, `CONNECTION_LOST`, `MAX_DURATION`, `DISK_LOW` and `REENCODED`.

### `POST /api/recordings/{id}/stop`
Graceful stop. FFmpeg gets SIGINT, closes the open segment, and the recording is finalized. A recording that hasn't started yet is `cancelled` instead. Cancelling the `live_record` job through `/api/jobs/{id}/cancel` does the same thing.

### `POST /api/recordings/{id}/convert` → 201 project
`{ "name"?: "…", "settings"?: {…} }`. Creates a project (`sourceType: "live"`, `sourceMeta.recordingId`) and an `ingest_recording` job, which runs the same probe and thumbnail stages as uploads. Returns `409 ALREADY_CONVERTED` or `RECORDING_NOT_COMPLETE` when it doesn't apply.

### `POST /api/recordings/{id}/finalize`
For a `failed` recording that has segments: tries joining them again.

### `DELETE /api/recordings/{id}` → 204
Removes a finished recording and its files. Returns `409 RECORDING_ACTIVE` while it's recording. A converted project keeps its own copy of the video.

### `GET /api/recordings/{id}/events` · `GET /api/recordings/{id}/file`
The activity log (connects, reconnects, resumes, saves), and the finished MP4 (supports HTTP Range).

## Live AI (Phase 4B)

Live clip detection runs as a separate `live_ai` job next to the recording. It uses local
models only. See [phase-4b-live-ai.md](phase-4b-live-ai.md) for how it works.

### Starting a recording with live AI
`POST /api/recordings` accepts two more fields:
```json
{
  "url": "…", "retainMode": "buffer",
  "ai": { "enabled": true, "minClipS": 15, "maxClipS": 60, "detectionIntervalS": 60, "maxCandidates": 10, "autoRender": false, "bufferS": 1800, "aspect": "9:16" }
}
```
- Omitted `ai` fields use the server defaults.
- `retainMode: "buffer"` keeps only the last `bufferS` on disk while recording (the final MP4 is that window).
- Errors:
  - `400 INVALID_AI_CONFIG`: out of bounds. Bounds: min 5–120 s, max 10–180 s, min < max; interval 15–900 s; candidates 1–50; buffer 5 min–6 h and ≥ 4 × max.
  - `409 LIVE_AI_DISABLED`: `CLIPFORGE_LIVE_AI_ENABLED=false`.

Recordings now include `retainMode` and `aiEnabled`.

### `GET /api/recordings/{id}/ai`
```json
{
  "recordingId": "rec_…", "available": true, "enabled": true, "status": "listening",
  "config": { "minClipS": 8, "maxClipS": 25, "detectionIntervalS": 60, "maxCandidates": 10, "autoRender": true, "bufferS": 1800, "aspect": "9:16" },
  "retainMode": "buffer", "transcribedUntilMs": 98000, "analyzedUntilMs": 98000, "liveEdgeMs": 106000,
  "lagMs": 8000, "skippedMs": 0, "chunks": 4, "words": 283, "language": "en", "rtf": 0.04,
  "model": "faster-whisper tiny", "scorer": "heuristic-v1", "lastAnalysisAt": 1795771600000,
  "bufferStartMs": 0, "bufferBytes": 17305024, "pinnedBytes": 0, "candidates": 3,
  "error": null, "jobId": "job_…", "jobStatus": "processing"
}
```
- **`status`:** `off` · `starting` · `listening` · `transcribing` · `analyzing` · `catching_up` (skipped ahead after lagging more than `CLIPFORGE_LIVE_AI_MAX_LAG_S`) · `done` · `disabled` · `failed`.
- **`rtf`:** transcription time divided by audio time. Below 1 means faster than real time.
- **Buffer:** `bufferStartMs`/`bufferBytes` describe the rolling window on disk. `pinnedBytes` is older video held for pending clips.
- **`candidates`:** counts AI suggestions against `maxCandidates`.

### `PATCH /api/recordings/{id}/ai`
`{ "enabled": false }` turns detection off; the job is cancelled and the recording continues. `{ "enabled": true, "maxCandidates": 4 }` turns it back on or changes options while recording. Enabling after the recording ended returns `409 NOT_RECORDING`.

### `GET /api/recordings/{id}/transcript?afterMs=0&limit=60`
`{ recordingId, transcribedUntilMs, chunks: [{ idx, startMs, endMs, text }] }`, oldest first. Times are on the recording timeline.

### `GET /api/recordings/{id}/clips?includeDiscarded=false` · `POST /api/recordings/{id}/clips` → 201
- **GET** lists this recording's moments.
- **POST** `{ "durationS": 30, "title"?: "…", "render"?: true }` marks the last N seconds that are completely on disk (about 10 s behind live). The range shrinks to stay inside one continuous piece of video. Errors: `409 NOTHING_TO_CLIP` and `RANGE_UNAVAILABLE`.

### Clip object
```json
{
  "id": "clp_…", "recordingId": "rec_…", "recordingTitle": "Friday stream", "origin": "live_ai",
  "status": "rendered", "startMs": 31260, "endMs": 47440, "durationMs": 16180,
  "title": "What would you do in that situation?", "hook": "What would you do in that situation?",
  "reason": "Strong opening and complete thought.", "score": 92.0,
  "breakdown": { "features": { "hook": 1.0, "energy": 0.5, "pace": 1.0, "completeness": 1.0, "density": 0.98, "durationFit": 0.93, "deadAir": 1.0 }, "weights": { "hook": 0.24, "…": 0.1 }, "scorer": "heuristic-v1" },
  "transcript": "What would you do in that situation? I learned to always check …", "aspect": "9:16",
  "available": true, "fileUrl": "/api/clips/clp_…/file", "thumbnailUrl": "/api/clips/clp_…/thumbnail?v=…",
  "captionsUrl": "/api/clips/clp_…/captions", "sizeBytes": 1650000, "renderJobId": "job_…", "renderProgress": null,
  "error": null, "detectedAtMs": 60000, "createdAt": 1795771610000, "updatedAt": 1795771630000, "renderedAt": 1795771630000
}
```
- **`origin`:** `live_ai` (detected) or `live_mark` (marked by the user; never counts toward or gets replaced by the AI cap).
- **`status`:** `candidate` · `rendering` · `rendered` · `discarded` · `expired` (its video left the buffer or was deleted; it can't render) · `failed`.
- **`available`:** whether its media is still on disk.

### `GET /api/clips?recordingId=&status=rendered&status=candidate&limit=200` · `GET /api/clips/{id}`

### `PATCH /api/clips/{id}`
`{ "title"?, "startMs"?, "endMs"?, "aspect"? }`.
- Trimming must stay within available media, otherwise `400 RANGE_UNAVAILABLE`. A clip must be 3–180 s.
- A rendered clip that is trimmed returns to `candidate`.

### `POST /api/clips/{id}/render` → 202 · `/discard` · `/restore` · `DELETE /api/clips/{id}` → 204
- **Render** queues a `render_clip` job: H.264/AAC MP4 cropped to the aspect, soft captions, thumbnail. Errors: `409 CLIP_NOT_RENDERABLE` for expired or discarded clips.
- **Discard** releases the clip's rolling-buffer segments.
- **Restore** returns the clip to `candidate`/`rendered`, or `expired` if its video is gone.
- **Delete** removes the clip's files.

### `GET /api/clips/{id}/file` · `/thumbnail` · `/captions?format=srt|vtt`
The rendered MP4 (supports Range), the JPEG thumbnail, and captions as SRT or WebVTT (use WebVTT for `<track>`).

---

## Projects

### `POST /api/projects`

Creates a project and queues its processing job, in the same transaction. Send **exactly one** of `uploadId` (an accepted upload) or `source` (a YouTube URL):

```json
{ "source": { "type": "youtube", "url": "https://www.youtube.com/watch?v=YE7VzlLtp-4" }, "name": "Bunny clips" }
```

For YouTube, eligibility is checked again (using the cached inspection), and an ineligible video is refused with its code (422) before any project exists. The project starts with the YouTube thumbnail as its poster, and `sourceMeta` holds the title, channel, upload date, views, live status and format. The job type is `import_youtube`, with stages `download → probe → thumbnails`.

```json
{
  "uploadId": "upl_01m8c2xhaxznsaj9nscxbs3qgk",
  "name": "Founder talk",
  "settings": { "targetDurationS": 30, "maxClips": 10, "aspect": "9:16", "captionStyle": "bold-pop", "language": "auto", "quality": "fast", "autoRenderTop": 3 }
}
```

`name` defaults to the file name. `settings` and each of its fields are optional (defaults shown). Allowed values: `targetDurationS` 15/30/60/90 · `aspect` `9:16`/`1:1`/`16:9` · `captionStyle` `bold-pop`/`clean`/`karaoke`/`minimal` · `language` `auto`/`en`/`hi`/`es`/`de`/`fr` · `quality` `fast`/`quality`. The settings are stored now and used by later phases.

**201** returns the project with `status: "queued"`. Errors: `UPLOAD_NOT_FOUND` (404), `UPLOAD_ALREADY_USED` / `UPLOAD_NOT_USABLE` (409).

### `GET /api/projects`
All projects that haven't been deleted, newest first (max 200).

### `GET /api/projects/{projectId}`

```json
{
  "id": "prj_01m8c3r1zwm67z71hk58dr8g0n",
  "name": "vertical noaudio",
  "sourceType": "upload",
  "fileName": "vertical-noaudio.mov",
  "status": "ready",
  "currentStage": "thumbnails",
  "stages": [
    { "key": "ingest", "label": "Import", "state": "done", "progress": 1.0, "startedAt": 1795702917227, "finishedAt": 1795702917297 },
    { "key": "probe", "label": "Extract metadata", "state": "done", "progress": 1.0, "startedAt": 1795702917297, "finishedAt": 1795702918578 },
    { "key": "thumbnails", "label": "Thumbnails", "state": "done", "progress": 1.0, "startedAt": 1795702918578, "finishedAt": 1795702919985 }
  ],
  "durationMs": 5000,
  "resolution": "720×1280",
  "width": 720,
  "height": 1280,
  "fps": 25.0,
  "hasAudio": false,
  "warnings": ["NO_AUDIO: No audio track — transcription and AI clip detection won't be possible."],
  "media": {
    "container": "mov,mp4,m4a,3gp,3g2,mj2", "formatLongName": "QuickTime / MOV", "durationMs": 5000, "sizeBytes": 1597980, "bitRate": 2556768,
    "video": { "codec": "h264", "profile": "High", "pixFmt": "yuv420p", "codedWidth": 720, "codedHeight": 1280, "width": 720, "height": 1280, "rotation": 0, "fps": 25.0, "avgFps": 25.0, "vfr": false, "bitRate": 2553440, "colorTransfer": null, "hdr": false },
    "audio": [], "hasAudio": false
  },
  "posterUrl": "/api/media/ast_01m8c3r3nvk6f38d37n36tcm7c",
  "sourceVideoUrl": "/api/media/ast_01m8c3r240gbbbg9sdtrhdav75",
  "thumbnails": [ { "id": "ast_…", "url": "/api/media/ast_…", "tMs": 250, "width": 480, "height": 854 } ],
  "settings": { "targetDurationS": 30, "…": "…" },
  "storageBytes": 1888809,
  "error": null,
  "job": { "id": "job_…", "status": "completed", "stage": "thumbnails", "progress": 1.0, "attempts": 1, "maxAttempts": 3, "…": "…" },
  "createdAt": 1795702917116,
  "updatedAt": 1795702919987
}
```

* `width`/`height`/`resolution` are the **display** size: rotation metadata is applied, so a portrait phone video reads 720×1280 even when it's stored as 1280×720.
* `fps` is the average frame rate, rounded to 3 decimals (29.97 stays 29.97). `media.video.vfr` flags variable frame rate.
* `stages[].state`: `pending` · `running` (with `progress` 0–1 within the stage and a live `message`) · `done` · `failed`.
* `error` is set when `status` is `failed`: `{ code, message, retryable }`.

### `POST /api/projects/{projectId}/cancel`
A queued job is cancelled immediately. A running job is flagged, and the worker stops within ~1 s, killing any ffmpeg process. Returns the project. `409 NOTHING_TO_CANCEL` if nothing is running.

### `POST /api/projects/{projectId}/retry`
Re-queues a **failed** or **cancelled** project with a fresh attempt budget. Every step is idempotent, so completed work is safely redone. For YouTube imports, a partially downloaded file is **resumed**, not started over. `409 INVALID_STATE` otherwise.

### `DELETE /api/projects/{projectId}` → 204
Cancels any running job and hides the project immediately. Its files (source, thumbnails) are purged by the background maintenance pass once no job is using them.

### `GET /api/projects/{projectId}/events?after=<id>&limit=200`
Activity log, newest first: `{ id, ts, level: info|warn|error, kind: status|stage|log, stage, message, jobId }`. Poll with `after` set to the newest `id` you've seen to get only newer events.

---

## Jobs

### `GET /api/jobs?status=failed&status=queued&projectId=…&limit=200`

```json
{
  "jobs": [
    {
      "id": "job_01m8c3r23cc47c0ta4haj8nxp3", "projectId": "prj_…", "projectName": "keynote 1080p60",
      "type": "ingest_upload", "status": "processing", "stage": "thumbnails", "resourceClass": "ffmpeg",
      "priority": 10, "progress": 0.64, "message": "Thumbnail 5 of 9",
      "attempts": 1, "maxAttempts": 3, "cancelRequested": false, "runAfter": 0,
      "createdAt": 1795702917116, "startedAt": 1795702917227, "finishedAt": null, "updatedAt": 1795702918950,
      "error": null
    }
  ],
  "slots": [ { "resourceClass": "ffmpeg", "busy": 1, "total": 2 } ],
  "workersOnline": 1
}
```

`error` is also set on a `queued` job that's **waiting to retry**: it shows the last transient error.

### `GET /api/jobs/{jobId}` · `POST /api/jobs/{jobId}/cancel` · `POST /api/jobs/{jobId}/retry` · `GET /api/jobs/{jobId}/events`
These work the same as the project-level endpoints, scoped to one job.

---

## Media

### `GET /api/media/{assetId}`
Streams a source video, poster, or thumbnail. Supports **HTTP Range** (`206 Partial Content`), which `<video>` needs for seeking. Headers: `Cross-Origin-Resource-Policy: same-site` (pages on `localhost:3000` can embed it, other sites can't); thumbnails are `Cache-Control: private, immutable`. Returns 404 for deleted projects.

---

## System

### `GET /api/system/health`
`{ status: ok|warn|error, version, checks: [{ name, status, detail, hint }] }`. The checks: FFmpeg, ffprobe, Database (SQLite version, WAL), Job worker (online workers from their heartbeats), Disk space (warning below 10 GB free, error below the 2 GB hard floor), Library, AI models (not yet available). The same checks print from `uv run clipforge doctor`.

### `GET /api/system/storage`
`{ totalBytes, freeBytes, libraryPath, exportPath, categories: [{ key, label, bytes }] }`, with categories for sources, thumbnails, pending uploads, temporary files, and the database.

### `GET /api/usage/today`
Today's usage against the daily limits, plus 14 days of history. It's computed from projects, so in Phase 2 it's **informational only**; enforcement comes with the quota ledger ([09](09-daily-quota-system.md)).
