# Phase 4A — Live Stream Recording

Phase 4A adds **reliable live stream capture**. It records a live source to local disk, survives interruptions, and turns finished recordings into normal processing projects. **No real-time AI clipping yet**: that's Phase 4B.

Endpoints: [api.md → Live recordings](api.md#live-recordings). The testing guide is in [§7](#7-testing-guide).

## 1. Module layout (`apps/api/src/clipforge/live/`)

| File | Responsibility |
|---|---|
| `sources.py` | One class per source type (`YouTubeLiveSource`, `HlsSource`, `RtmpSource`, `RtmpListenSource`). Each provides `normalize()`, `validate()` (probe, no recording), `resolve()` (the FFmpeg input arguments, re-run on every reconnect), and `has_ended()` / `ended_on_clean_exit()` to tell "the stream ended" apart from "the connection dropped". A new source type means one new class registered in `SOURCES`. |
| `recorder.py` | `Recorder`: the connect → record → reconnect loop, FFmpeg supervision, live counters, stop handling, crash resume, orphan cleanup |
| `finalize.py` | Joins the segments into `recording.mp4` (stream copy, with a re-encode fallback), probes it, cleans up, optionally creates the project |
| `../core/netguard.py` | SSRF guard: rejects private, loopback and link-local hosts unless allowed |
| `../services/recordings.py` | Create, stop, convert, delete, finalize again, serialization |
| `../api/routes/recordings.py` | HTTP API |
| `../jobs/handlers.py` | `live_record` (runs a `Recorder`) and `ingest_recording` (recording → project source, then the shared analysis stages) |

Data: tables `recordings` and `recording_segments` (migration `b596868ec18e`). Files live in `recordings/<id>/`: `segments/seg_NNNNNN.ts`, one `list_NNN.csv` per FFmpeg run, and `recording.mp4`.

## 2. How a recording runs

```
POST /api/recordings ──▶ validate source ──▶ recordings row + live_record job (priority 100)
                                                         │  dedicated "live" worker slot
   ┌──────────────── Recorder loop ───────────────────────┘
   │ resolve source (yt-dlp -g for YouTube; listen URL for OBS)
   │ ffmpeg -i … -map v -map a -c copy -f segment -segment_time 10 -segment_format mpegts
   │        -segment_list list_NNN.csv -segment_list_flags +live -progress pipe:1  seg_%06d.ts
   │   every 1 s: duration / size / bitrate / segments → DB (shown live in the UI)
   │   stop flag? → SIGINT (clean last segment) · max duration? · disk low? · no new media for 30 s? → kill
   │ FFmpeg exited → read its CSV → segments table
   │   playlist ENDLIST / YouTube event over → stop_reason=source_ended
   │   otherwise → reconnect with backoff 2, 4, 8 … ≤30 s, for up to 5 min without data
   └─▶ finalize: ffconcat of segments → recording.mp4 (+faststart) → ffprobe → completed
                 → auto-convert: project + ingest_recording job (probe + thumbnails, like uploads)
```

* **Stream copy**: no re-encoding while recording, so CPU use is close to zero and quality is untouched.
* **Segments** mean a crash or power loss costs at most the ~10 s segment that was open.
* **Separate audio and video**: YouTube live now serves video-only and audio-only HLS playlists. Both are resolved and recorded as two FFmpeg inputs (`-map 0:v:0 -map 1:a:0`).
* **Ending versus dropping**: FFmpeg exits with code 0 both when an HLS stream ends and when the server disappears. So "ended" is only decided from the source itself: `#EXT-X-ENDLIST` in the playlist, or yt-dlp reporting the YouTube event as no longer live. Anything else is treated as an interruption and reconnected.

## 3. Reliability and recovery

| Interruption | What happens |
|---|---|
| Network drop / server restart / CDN hiccup | FFmpeg retries HTTP on its own. If no new media arrives for `live_stall_s` (30 s), it's killed and the recorder reconnects with backoff. YouTube manifests are re-resolved, because they expire. The recording shows `reconnecting`, then `recording` again, the reconnect counter goes up, and the final file gets a `RECONNECTED` note. |
| Source gone for good | After `live_reconnect_window_s` (5 min) without data, the recording is **finalized with what was captured** (`stop_reason=connection_lost`). It is never thrown away. |
| OBS stops/restarts streaming (`rtmp_listen`) | ClipForge goes straight back to `waiting` on the same URL and key. When OBS reconnects, recording continues in the same file. |
| Worker crash / `kill -9` / power loss | The FFmpeg child keeps running as an orphan in its own session. The job's lease expires, and the next worker (after a restart) kills the orphan (its pid is stored in `recordings.recorder_pid`), rebuilds the segment list from the CSVs and any unlisted files on disk, and **resumes recording**. The activity log says "Resuming recording after an interruption". |
| Graceful shutdown (Ctrl+C, `--reload`, Mac shutdown) | The worker tells recorders to wind down. FFmpeg is stopped cleanly, and the job is **suspended**: requeued without spending an attempt. It resumes as soon as ClipForge starts again. |
| Disk nearly full | Recording stops at 2 GB + 0.5 GB free (`disk_low`) and is saved. Recording is also refused up front if there isn't 0.5 GB to spare. |
| Joining fails (codec changed mid-stream) | Falls back to re-encoding with libx264/AAC (`REENCODED` note). If finalization itself fails, the recording is `failed` but keeps its segments, and **Save captured segments** (`POST …/finalize`) retries. |
| Too many recordings at once | Each takes one live slot (default 2). More stay `queued`. Processing jobs have their own slots and are never blocked. |

## 4. Security and policy

* **Record only what you own or have permission to capture.** The UI says so. YouTube private, members-only, age-restricted and DRM streams are refused, as in Phase 3, and no cookies or logins are ever used.
* Stream URLs on private, loopback or LAN addresses are blocked by default (DNS-resolved, so a domain that rebinds to an internal address is caught too). Set `CLIPFORGE_LIVE_ALLOW_PRIVATE_NETWORK=true` to record devices you own on your network.
* Local RTMP ingest binds to **127.0.0.1 only**, with a random 16-character stream key per recording. Keys are shown only on the recording page (masked until you click "Show"). RTMP pull keys are masked in all API responses.
* FFmpeg gets argument lists only (never a shell). Source URLs are validated before use.

## 5. Frontend

* **New project → Live stream** (`/new/live`) has two modes:
  * **Stream link**: auto-detects YouTube live, HLS or RTMP. *Check source* shows title, channel, live badge, resolution, fps and codecs, or a specific error.
  * **OBS / local stream**: no URL needed.
  * Options for both: title, auto-stop (15 min–6 h), *Process when finished*, *Keep raw segments*, and clip settings for the project.
* **Recordings** (sidebar → `/recordings`): a list with status, duration, size, and result (or a project link).
* **Recording page** (`/recordings/[id]`):
  * a big live timer, file size, bitrate, segments, reconnects;
  * progress toward the auto-stop limit;
  * a reconnecting/failed banner with the reason;
  * for OBS, the server URL and stream key with copy buttons;
  * Stop & save (with confirmation);
  * when finished: the player, stop reason and notes, **Create project** / **Open project**, Delete;
  * the activity log.
* Queue: `live_record` and `ingest_recording` jobs, plus a separate **Live** slot meter.
* Projects made from recordings show "Live recording", linking back to the recording, and otherwise behave like any project.
* Mock mode (`NEXT_PUBLIC_DATA_MODE=mock`) still shows the Phase 1 design preview of live capture.

## 6. Configuration (`CLIPFORGE_…`)

| Setting | Default | Meaning |
|---|---|---|
| `LIVE_MAX_CONCURRENT` | 2 | Simultaneous recordings (dedicated worker slots) |
| `LIVE_SEGMENT_S` | 10 | Segment length (also the most a crash can lose) |
| `LIVE_MAX_DURATION_S` | 21600 | Hard cap per recording (6 h) |
| `LIVE_STALL_S` | 30 | No new media for this long → reconnect |
| `LIVE_RECONNECT_WINDOW_S` | 300 | Give up (and save) after this long without data |
| `LIVE_BACKOFF_CAP_S` | 30 | Longest wait between reconnect attempts |
| `LIVE_ALLOW_PRIVATE_NETWORK` | false | Allow `127.0.0.1`/LAN stream URLs |
| `LIVE_RTMP_PORTS` | 1935–1942 | Ports for local ingest |
| `LIVE_RTMP_LISTEN_TIMEOUT_S` | 600 | How long each listen cycle waits for OBS (then listens again) |
| `LIVE_KEEP_SEGMENTS` | false | Default for "Keep raw segments" |

---

## 7. Testing guide

### 7.1 Automated tests

```bash
cd apps/api
uv run pytest tests/test_live.py -v      # 17 live tests, ~3 min (real FFmpeg streams)
uv run pytest                             # whole suite (124 tests)
```

Every live test uses **sources we own**: FFmpeg generates a live HLS test pattern, served from `127.0.0.1` by an in-test HTTP server, or FFmpeg publishes to ClipForge's RTMP ingest. YouTube live goes through `tests/fake_ytdlp.py`.

| Test | Proves |
|---|---|
| `test_validate_hls_source` | Probing reports codec, resolution and audio |
| `test_validation_errors` | Bad scheme, 404, unresolvable host, bad RTMP URL, YouTube not-live/upcoming/private/members-only, unknown type, non-media, private network blocked |
| `test_validate_youtube_live` | YouTube live detection through yt-dlp |
| `test_record_stop_finalize_and_convert` | Live counters, graceful stop, a valid MP4, segments cleaned up, auto-convert → project ready with thumbnails, Range on the file, activity log |
| `test_manual_convert_and_management` | Can't delete while recording, keep segments, double-stop refused, manual convert, double-convert refused, delete keeps the project |
| `test_reconnects_after_source_outage` | HTTP server stopped and restarted mid-recording → `reconnecting` → `recording`, counter goes up, `RECONNECTED` note |
| `test_source_lost_for_good_keeps_what_was_recorded` | Source killed for good → saved with `connection_lost` |
| `test_finite_stream_ends_on_its_own` | A playlist with `ENDLIST` → `source_ended` automatically |
| `test_max_duration_stops_automatically` | 10 s cap → `max_duration` |
| `test_rtmp_local_ingest` | Waiting → FFmpeg publishes → recorded → publisher leaves → waiting again → stop |
| `test_youtube_live_recording` / `…_separate_audio_and_video` | YouTube live through yt-dlp `-g`, including separate audio and video playlists |
| `test_stop_before_start_cancels` | Stop while queued → `cancelled` |
| `test_recordings_do_not_block_processing` | Two recordings plus an upload processed at the same time on a 1-slot worker |
| `test_graceful_shutdown_suspends_and_resumes` | Worker stop → job requeued with no attempt spent → a new worker resumes |
| `test_worker_crash_recovery_kill_9` | `kill -9` of a real worker process mid-recording → the next worker kills the orphaned FFmpeg, rebuilds segments, resumes, and the final file covers both parts |

### 7.2 Manual test A — OBS, or FFmpeg as OBS (recommended first test)

Needs no network and no settings changes.

1. Start ClipForge: `cd apps/api && uv run clipforge serve --reload`, and `pnpm --dir apps/web dev`.
2. Open **http://localhost:3000/new/live** → **OBS / local stream** → title "OBS test" → **Start recording**.
3. On the recording page (status **Waiting for stream**), copy the **Server** and **Stream key**.
4. Either:
   * **OBS**: Settings → Stream → Service *Custom…* → paste the Server and Stream key → OK → **Start Streaming**; or
   * **Terminal** (a test pattern you own):
     ```bash
     ffmpeg -re -f lavfi -i testsrc2=s=1280x720:r=30 -f lavfi -i sine=f=440 -t 60 \
       -c:v libx264 -preset veryfast -tune zerolatency -g 60 -b:v 2500k -pix_fmt yuv420p \
       -c:a aac -f flv "rtmp://127.0.0.1:1935/live/<stream key>"
     ```
5. Expect, within about 2 s: status **Recording**, the timer counting, size growing (~0.35 MB/s at 2.5 Mb/s), a bitrate about 2.6–2.8 Mb/s, and the segment count going up every 10 s.
6. **Reconnect test**: stop streaming in OBS (or Ctrl+C the FFmpeg command). The status goes back to *Waiting for stream*. Start streaming again; recording continues and *Reconnects* becomes 1.
7. Click **Stop recording → Stop & save**. Within a few seconds: **Saved**, a player with the full recording, the note "interrupted 1 time(s)", and *Open project* (when *Process when finished* was on). The project is **Ready** with thumbnails.

### 7.3 Manual test B — HLS stream you own (reconnect and "stream ended")

1. Allow local streams for this test: add `CLIPFORGE_LIVE_ALLOW_PRIVATE_NETWORK=true` to `apps/api/.env` and restart the API.
2. Create a live HLS stream and serve it:
   ```bash
   mkdir -p /tmp/cf-hls && cd /tmp/cf-hls
   ffmpeg -re -f lavfi -i testsrc2=s=1280x720:r=30 -f lavfi -i sine=f=440 \
     -c:v libx264 -preset veryfast -g 30 -pix_fmt yuv420p -c:a aac \
     -f hls -hls_time 2 -hls_list_size 10 -hls_flags delete_segments+omit_endlist index.m3u8 &
   python3 -m http.server 8090 --bind 127.0.0.1
   ```
3. `/new/live` → Stream link → `http://127.0.0.1:8090/index.m3u8` → **Check source** (expect *HLS / HTTP stream*, 1280×720, H264 + AAC) → **Start recording**.
4. **Outage**: stop the `http.server` (Ctrl+C) for 20–60 s. Expect *Reconnecting* with the reason in a banner after about 30 s. Restart `python3 -m http.server 8090 --bind 127.0.0.1` and recording resumes; *Reconnects* goes up.
5. **Lost for good** (optional): stop both FFmpeg and the server. After about 5 minutes the recording saves itself with "The stream stopped responding".
6. **Stream ends**: record a finite playlist. Generate it with `-t 30 -hls_playlist_type vod` instead of the live flags. The recording ends by itself with "The stream ended".
7. Remove the `.env` line afterwards.

### 7.4 Manual test C — recovery from crashes and restarts

1. Start a recording (test A or B) and let it run for 30 s or more.
2. **Graceful restart**: stop the API with Ctrl+C and start it again. The activity log shows *ClipForge is shutting down…*, then *Resuming recording after an interruption (Ns already captured)*. With OBS, recording continues once OBS reconnects; HLS reconnects by itself.
3. **Hard crash**: run the worker separately so it can be killed:
   ```bash
   CLIPFORGE_EMBEDDED_WORKER=false uv run clipforge serve     # terminal 1
   uv run clipforge worker                                    # terminal 2
   ```
   Start an HLS recording, then `kill -9 <worker pid>` (`pgrep -f "clipforge worker"`). Start `uv run clipforge worker` again. Within about 60 s (the lease timeout) it logs *Stopping an orphaned FFmpeg* and *Resuming recording*. Stop and save: the file contains both parts.

### 7.5 Manual test D — YouTube live (only streams you own or may record)

1. Use **your own** YouTube live stream, or one whose owner allows recording.
2. `/new/live` → paste the watch or `/live/` URL → **Check source**: expect *YouTube live*, the title and channel, **Live**, and the resolution.
3. Start, then stop after a minute. The saved file has video and audio (YouTube serves them as separate streams, which ClipForge records together).
4. Policy checks: a regular video says "This is a regular video, not a live stream"; an ended stream points you to YouTube import; a private or members-only stream is refused.

### 7.6 What to look at

| Where | What |
|---|---|
| Recording page | Timer, size, bitrate, segments, reconnects, banners, stop reason, notes |
| Queue (`/queue`) | The *Live* slot meter; `live_record` job states (Preparing → Processing → Completed) |
| `GET /api/recordings/<id>` | Every field. `durationMs` vs `elapsedMs` shows time lost to disconnects. |
| `data/recordings/<id>/` | Segments and CSVs while recording; `recording.mp4` afterwards (moved into the project when converted) |
| API log | yt-dlp/FFmpeg errors, reconnects, resumes |

## 8. Not in Phase 4A

Real-time transcription, AI clip suggestions and "mark moment" during a live stream (Phase 4B); screen or camera capture; Twitch/Kick via streamlink; recording several streams into one project.
