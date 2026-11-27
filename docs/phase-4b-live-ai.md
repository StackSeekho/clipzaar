# Phase 4B — Live AI Clip Detection

While a stream records, ClipForge transcribes it on this Mac, finds clip-worthy moments,
and can render them in the background. Everything runs locally: faster-whisper for speech,
a heuristic scorer, and an optional local LLM (Ollama on `127.0.0.1`). Nothing is sent to a
cloud service. Live AI is a separate module and job type, so it can be turned off per
recording or globally without affecting recording.

## 1. Module layout (`apps/api/src/clipforge/live_ai/`)

| File | Responsibility |
|---|---|
| `config.py` | `LiveAIConfig`: the user's options with bounds (min/max clip length, detection interval, max candidates, auto-render, buffer length, aspect) |
| `buffer.py` | **Rolling video buffer** view: only *complete* segments (listed in FFmpeg's CSV, on disk, not evicted). `covering()` returns the segments for a range, or `None` if any part is missing, evicted, or crosses a reconnect |
| `audio.py` | **Rolling audio buffer**: decodes a time range of segments to 16 kHz mono PCM in memory (≈1.9 MB per 30 s, no temp WAVs), plus RMS energy per 500 ms |
| `transcriber.py` | faster-whisper model manager: lazy load, one model per process, one inference at a time, unloads after 5 min idle, offline once downloaded |
| `session.py` | The `live_ai` job: chunked transcription, overlap merge, detection passes, lag handling, resumable state |
| `scoring.py` | **Transcript analysis**: sentences → candidate windows within [min, max] → 7-feature heuristic score → NMS in time and content |
| `llm.py` | Optional re-ranking of the top 3 candidates with a local Ollama model (loopback only; skipped if not running) |
| `render.py` | The `render_clip` job: cut from segments (or the finished MP4), crop to aspect, H.264/AAC + soft captions, thumbnail |
| `../live/retention.py` | **Buffer retention**: rolling-buffer eviction while recording; segment clean-up after finalize / when live AI ends |

## 2. How it runs

```
recorder (live_record job)                      live AI (live_ai job, own worker slot)
FFmpeg → 10 s .ts segments ──CSV every 2 s──▶  complete segments ─▶ 30 s audio chunk (+4 s overlap)
   │                                                                   │ faster-whisper (VAD, word timestamps)
   │ buffer mode: evict > bufferS                                       ▼
   │ (never: pinned clips / untranscribed audio)              committed words (transcript_chunks)
   ▼                                                                   │ every detectionIntervalS
stop → finalize → MP4                                 sentences → candidates → score → NMS → clips
                                                                        │ autoRender
                                                              render_clip jobs (general slots)
```

1. **Chunk-based transcription.** The session takes 30 s of audio from complete,
   contiguous segments. Each chunk's audio starts 4 s early (the overlap), so words cut at
   the boundary are heard whole.
2. **Overlap merge.** Whisper's timestamps drift at audio edges, so a pure time cut drops
   or duplicates words. The new chunk's words are aligned with the previous chunk's last
   committed words (up to a 5-word match near the boundary), and the chunk continues after
   the match. If nothing aligns, it falls back to the time cut. A chunk commits only words
   that start before `end − overlap/2`; the next chunk re-hears the rest.
   - Measured on the test script, the merged chunked transcript matches a single-pass
     transcript.
   - Feeding previous text back in as Whisper's `initial_prompt` made `tiny` drop and
     garble words, so the prompt isn't used.
3. **Timestamp tracking.**
   - Every word, chunk and clip uses the **recording timeline** (segment `start_ms`), so a
     clip maps 1:1 to media while live and after finalization.
   - Clip words are stored relative to the clip start, for captions.
4. **Detection** runs every `detectionIntervalS` over the last 4 minutes of transcript:
   1. Split into sentences (break on `.?!` or a gap of more than 0.9 s).
   2. Build every sentence-aligned window between `minClipS` and `maxClipS`, without a
      dead-air gap over 3 s.
   3. Score each window 0–100 on 7 explainable features, stored in `breakdown`:
      - hook (0.24)
      - completeness (0.18)
      - energy (0.14)
      - duration fit (0.14)
      - pace (0.10)
      - density (0.10)
      - dead air (0.10)
   4. If Ollama is running, re-rank the top 3 (0.4 heuristic + 0.6 LLM).
   5. Greedy NMS: drop a window that overlaps a better one or an existing clip by more than
      50% in time, or by more than 60% in word trigrams (repeated intros, replays).
5. **Candidate moments → clips.** A candidate becomes a `clips` row only if `covering()`
   finds all of its video on disk. That is the guarantee that **no clip is created from
   incomplete or unavailable segments**.
   - At most `maxCandidates` AI suggestions are kept (pending, rendering or rendered).
   - When the cap is full, a new moment must beat the weakest *pending* suggestion by
     5 points to replace it.
   - Moments **you** mark never count toward the cap and are never replaced.
6. **Background rendering.**
   - `render_clip` runs on the general worker slots, so it never blocks recording or
     transcription.
   - It cuts from the covering segments while live, or from the MP4 in full mode after
     finalize.
   - Output: center crop to the aspect, `libx264 veryfast crf 21`, AAC 128k, faststart.
     Captions are written as `captions.srt` and embedded as a `mov_text` track (burned-in
     styled captions come with the Phase 5 renderer).
   - If the media is gone, the clip is marked `expired` instead of rendering.
7. **Falling behind.** If transcription falls more than `live_ai_max_lag_s` (300 s) behind
   the live edge, it skips ahead and records `skippedMs`, so suggestions stay near live.
   - On an M-series CPU, `tiny` runs about 20–30× faster than real time. `base` is slower
     (not measured here), but should still be comfortably real-time on that hardware.
   - Reconnect gaps are skipped automatically: a chunk never crosses a discontinuity.
8. **Resumable.**
   - `live_ai_state` keeps `transcribed_until_ms` / `analyzed_until_ms`. After a crash or
     restart, the job resumes where it stopped and reloads the merge tail from the last
     chunk.
   - Graceful shutdown suspends the job, the same way as recording.
9. **End.** When the recording is completed, failed or cancelled and everything is
   transcribed, a final detection pass runs, state becomes `done`, and unneeded segments
   are deleted.

## 3. Buffer limits, memory and disk

| Resource | How it's bounded |
|---|---|
| Disk, `retainMode="buffer"` | The recorder evicts segments older than `bufferS` behind the live edge every 10 s. Kept: segments of `candidate`/`rendering` clips (at most `maxCandidates × maxClipS`) and audio not yet transcribed (bounded by the 300 s lag skip). The final MP4 is the last `bufferS` only (`RING_BUFFER` warning). |
| Disk, `retainMode="full"` | Segments stay until finalize and until live AI ends, then are deleted (unless `keepSegments`). Pending clips render from the MP4. |
| Pinned segments after the stream | Released when the clip is rendered, discarded or deleted (clean-up runs on each). |
| Memory | One Whisper model per process (`tiny` ≈ 150 MB, `base` ≈ 300 MB RAM in int8); one inference at a time (lock); unloaded after `whisper_unload_idle_s` by maintenance, without blocking the supervisor. Audio chunks are 1.9 MB and freed after each chunk. Detection reads only a 4-minute transcript window. |
| CPU | Live AI has its own slot (`live_ai_max_concurrent=1`), separate from recording slots (stream copy, near-zero CPU) and general slots (renders). `whisper_threads=4`. |

## 4. Turning it off (modularity)

- **Per recording:**
  - Leave "Find clips while recording" off when starting.
  - Or `PATCH /api/recordings/{id}/ai {"enabled": false}` at any time. The `live_ai` job
    is cancelled; recording continues untouched. It can be turned back on (with new
    options) while still recording.
  - Cancelling the live AI job in the Queue does the same.
- **Globally:** `CLIPFORGE_LIVE_AI_ENABLED=false`.
  - No AI worker slot is started.
  - Requests that enable AI get `409 LIVE_AI_DISABLED`.
  - Recording works exactly as in Phase 4A.
- Nothing in the recorder imports Whisper. The only coupling is two calls: rolling-buffer
  eviction (buffer mode) and segment clean-up (which waits while live AI is active).

## 5. API (details in [api.md](api.md#live-ai-phase-4b))

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/recordings` | New fields: `retainMode` (`full` / `buffer`) and `ai` `{enabled, minClipS, maxClipS, detectionIntervalS, maxCandidates, autoRender, bufferS, aspect}` |
| `GET` / `PATCH` | `/api/recordings/{id}/ai` | Status, lag, words, real-time factor, buffer size, options · turn on/off, change options |
| `GET` | `/api/recordings/{id}/transcript` | Rolling transcript chunks |
| `GET` / `POST` | `/api/recordings/{id}/clips` | Moments of this recording · mark the last N seconds (`{durationS, title?, render?}`) |
| `GET` | `/api/clips?recordingId=&status=` | All live clips |
| `GET` / `PATCH` / `DELETE` | `/api/clips/{id}` | Details with score breakdown · rename / trim (within available media) / aspect · delete |
| `POST` | `/api/clips/{id}/render` · `/discard` · `/restore` | Render in background · dismiss (frees its segments) · restore (or `expired`) |
| `GET` | `/api/clips/{id}/file` · `/thumbnail` · `/captions[?format=vtt]` | MP4 (Range), JPEG, SRT/WebVTT |

`GET /api/system/health` now reports the speech model (downloaded or loaded), the optional
local LLM, and caption mode. `GET /api/jobs` reports an `ml` slot.

## 6. Frontend

- **New live recording**: a "Live clip detection" card.
  - On/off.
  - Shortest and longest clip, max candidates.
  - Detection frequency, clip shape.
  - Auto-render.
  - Whole recording vs rolling buffer, with buffer length and a disk estimate.
  - Inline validation that matches the server's bounds.
- **Recording page**: the live AI panel.
  - Status, model, real-time factor.
  - Behind-live, words transcribed, suggestions / cap, buffer size, and what's held for
    clips.
  - On/off and auto-render switches while recording.
  - "Clip what just happened" (last 15/30/60 s).
  - Auto-scrolling live transcript.
  - Moments list: score, reason, quote, render progress, play (with captions), MP4
    download, dismiss / restore / delete.
- **Clips**: a "From live streams" row with rendered live clips. Project clips (Phase 5)
  are still a preview.
- **Queue**: `live_ai` and `render_clip` job labels and an ML slot.

## 7. Configuration (`CLIPFORGE_…`)

| Setting | Default | Notes |
|---|---|---|
| `LIVE_AI_ENABLED` | `true` | Master switch |
| `LIVE_AI_MAX_CONCURRENT` | `1` | Simultaneous live AI sessions |
| `WHISPER_MODEL` | `base` | `tiny` · `base` · `small` · `medium` · `large-v3-turbo` (dev `.env` uses `tiny`) |
| `WHISPER_DEVICE` / `WHISPER_COMPUTE_TYPE` / `WHISPER_THREADS` | `cpu` / `int8` / `4` | |
| `WHISPER_UNLOAD_IDLE_S` | `300` | Free model RAM when idle |
| `MODELS_PATH` | `<library>/models` | Where models are downloaded |
| `LIVE_AI_CHUNK_S` / `LIVE_AI_CHUNK_OVERLAP_S` | `30` / `4` | |
| `LIVE_AI_ANALYSIS_WINDOW_S` | `240` | Transcript window per detection pass |
| `LIVE_AI_MAX_LAG_S` | `300` | Skip ahead beyond this |
| `LIVE_AI_MIN_SCORE` | `55` | Candidates below this are ignored |
| `OLLAMA_URL` / `OLLAMA_MODEL` | `http://127.0.0.1:11434` / `qwen2.5:3b-instruct` | Optional; non-loopback URLs are ignored |

Per-recording defaults (`live_ai_defaults`):
- `minClipS` 15, `maxClipS` 60
- `detectionIntervalS` 60
- `maxCandidates` 10
- `autoRender` false
- `bufferS` 1800
- `aspect` 9:16

Bounds:
- min 5–120 s, max 10–180 s, min < max
- interval 15–900 s
- candidates 1–50
- buffer 5 min – 6 h and ≥ 4 × max clip

**Models download once.** The first live AI session downloads the Whisper model from
Hugging Face:
- `tiny` is about 75 MB, `base` about 145 MB.
- Pre-fetch with `uv run clipforge models pull base`.
- After that it loads with `local_files_only`, so there are no update checks and no
  network access.

## 8. Testing guide

Use only streams you own or may record. All tests below generate their own stream: macOS
`say` speech plus an FFmpeg test pattern.

### 8.1 Automated tests

```bash
cd apps/api && uv run pytest tests/test_live_ai.py -v      # ~3 min; whisper tiny on CPU
```

| Test | What it proves |
|---|---|
| `test_detects_and_renders_clips_from_a_speech_stream` | Speech HLS → recording + live AI. Transcript contains the script, with no duplicated boundary words. 1–3 clips within [5, 20] s, non-overlapping, auto-rendered. MP4 is 9:16 H.264 + AAC + `mov_text`, duration matches. Thumbnail and SRT served. Segments cleaned after AI ends. A user-marked moment survives the cap. A candidate still renders from the finished MP4. |
| `test_rolling_buffer_live` | Real-time stream, `bufferS=40`: transcription keeps up (lag under 30 s). Old segments are evicted while recording; a pinned (candidate) clip keeps its segments; a discarded clip's media is evicted, so restoring marks it `expired` and render is refused; trimming into evicted video is refused. The pinned clip renders while live. Final MP4 is the rolling window (`RING_BUFFER`). |
| `test_live_ai_can_be_disabled` | Global off → `409 LIVE_AI_DISABLED`, recording unaffected. Per-recording off and on mid-recording. Invalid options → `INVALID_AI_CONFIG`. Can't enable after the recording ended. |
| Unit tests | Config bounds · scoring and NMS · text dedupe · overlap merge (drift, no duplicates or losses) · buffer coverage (gaps, reconnects, evicted head) · SRT captions |

Tests download nothing if `data/models/whisper` already has `tiny`. Override the location
with `CLIPFORGE_TEST_MODELS=/path`.

### 8.2 Manual test — speech pushed into the OBS ingest (no OBS needed)

1. Make a test video you own:

   ```bash
   say -r 170 -o talk.aiff "Here's the biggest mistake new streamers make. Why does that matter? Because nobody stays if the opening is boring. So here is the trick. Start with a question your viewers actually care about."
   ```

   ```bash
   ffmpeg -f lavfi -i testsrc2=s=1280x720:r=30 -i talk.aiff -map 0:v -map 1:a -shortest -c:v libx264 -g 60 -pix_fmt yuv420p -c:a aac talk.mp4
   ```

2. In the app: **New project → Live stream → OBS / local stream**.
3. Under **Live clip detection**, set shortest 8 s, longest 25 s, and turn on
   **Render suggestions automatically**. Optionally pick **Rolling buffer**. Click
   **Start recording**.
4. Copy the stream key (Show), then push the video, looped 3×:

   ```bash
   ffmpeg -re -stream_loop 2 -i talk.mp4 -c copy -f flv rtmp://127.0.0.1:1935/live/<stream key>
   ```

5. Watch the recording page:
   - Within about 40 s, *Live transcript* fills in, about 10–15 s behind live.
   - **Behind live** stays low.
   - Status cycles between **Listening**, **Transcribing** and **Finding moments**.
   - About every minute, **Moments** gain scored suggestions, which render
     (progress bar → **Ready**).
   - Click a thumbnail to play it with captions, or **MP4** to download.
6. Press **Last 15s**: a "Marked" moment appears; **Render** it.
7. **Stop recording**:
   - Live AI shows **Finished**.
   - The buffer shows "segments cleaned up".
   - **Clips → From live streams** lists the rendered clips.

Verified result on this machine: a 2:18 stream gave 411 words and 10 rendered moments
(scores 70–92). The live AI was 12 s behind live, with `tiny` about 19–25× faster than
real time.

### 8.3 Manual test — turning it off

- During a recording, flip **Live clip detection** off on the recording page:
  - The Queue shows the live AI job cancelled.
  - The recording timer keeps going.
  - Flip it back on: it resumes from where it stopped.
- Set `CLIPFORGE_LIVE_AI_ENABLED=false` in `apps/api/.env` and restart the API:
  - The form shows the option disabled.
  - Recording works as in Phase 4A.
  - Health shows "Live AI turned off".

### 8.4 Manual test — rolling buffer

Start with **Rolling buffer, 10 minutes** and stream more than 12 minutes (for example,
loop `talk.mp4` 20×). Check:
- Disk stays flat: **Rolling buffer** about 10 min. Check
  `ls data/recordings/<id>/segments | wc -l`; it is about 60 plus segments held for
  pending moments.
- A suggestion left pending keeps its video (**+ N MB held for clips**).
- Dismiss it and wait: once its video leaves the buffer, **Restore** shows it as
  **Expired**, and it can't be rendered.
- After stopping, the recording notes say *only the last 10 min were kept*.

### 8.5 Recovery

Kill the API with `kill -9` while live AI runs, then start it again:
- The recording resumes (Phase 4A behaviour).
- Live AI resumes from `transcribedUntilMs` with no duplicated transcript.

## 9. Limitations and what's next

- **Heuristic ranking by default.** Ollama is optional and isn't installed on this
  machine, so the LLM path is implemented but only exercised when Ollama runs. The
  heuristics reward hooks, complete sentences and energy; they don't understand visuals.
- **Center crop only.** No face/subject tracking (Phase 5 reframing). Captions are soft
  subtitles, not burned-in styled captions, because the local FFmpeg build has no
  libass/drawtext.
- **Speech-driven.** A stream without speech (music, gameplay with no commentary) yields
  no suggestions. "Clip what just happened" still works.
- **Latency.** Clips use only complete 10 s segments, so the newest moment is about 10–40 s
  behind live (segment length + chunk length + detection interval).
- **Not included (Phase 5):** project-level (non-live) clip generation, reframing,
  styled captions and the clip editor.
