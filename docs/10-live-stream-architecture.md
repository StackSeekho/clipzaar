# 10 — Live-Stream Processing Architecture

## 1. Scope

| Supported (live phase) | Later |
|---------------------|-------|
| YouTube live (public) via yt-dlp | Twitch/Kick via streamlink (open source) |
| Any direct HLS (`.m3u8`) URL the user provides | RTMP ingest from OBS (local `ffmpeg -listen 1`) |
| Manual "Mark moment" (replay buffer) | Screen or camera capture via avfoundation |
| Automatic live clip suggestions | Multi-stream sessions |
| Post-stream full processing of the recording | Streaming captions overlay |

**Finished** livestreams are not live: they go through the regular VOD pipeline ([06](06-video-processing-pipeline.md)). Private, members-only, or DRM-protected streams are not supported.

## 2. Component view

```mermaid
flowchart LR
    SRC((Live source)) --> YT[yt-dlp<br/>-o - live]
    YT -- MPEG-TS pipe --> FF[ffmpeg segmenter<br/>-c copy -f segment 10s]
    FF --> SEG[(segments/*.ts<br/>+ segments.csv)]
    SEG --> SW[SegmentWatcher]
    SW --> AX[Audio extract per chunk<br/>16 kHz wav]
    AX --> RT[RollingTranscriber<br/>faster-whisper, 30s chunks, 5s overlap]
    RT --> TB[(Rolling transcript<br/>transcript.jsonl + DB)]
    TB --> RA[RollingAnalyzer<br/>every 60s over last 3–5 min]
    RA --> SUG[(live_suggestions)]
    UI[UI: Mark moment] --> MM[MomentMarker]
    MM --> CL[(clips origin=live_mark)]
    SUG -- accept --> CL
    CL --> RJ[render job: concat segments → standard reframe/render]
    CAP[CaptureSupervisor] -. spawns / restarts .-> YT & FF
```

All components run inside **one long-lived `live_capture` job** (resource class `live`). It's the supervisor, and it runs the threads above. Rendering accepted clips uses the **standard** `reframe`/`render` jobs, with the stitched segments as input.

## 3. Capture

* **YouTube.** `yt-dlp -f "best[height<=1080]" --no-part --hls-use-mpegts -o - -- <url>`, piped to `ffmpeg -i pipe:0 -c copy -map 0 -f segment -segment_time 10 -segment_format mpegts -reset_timestamps 0 -segment_list segments.csv -segment_list_type csv segments/%06d.ts`.
  * `-c copy` costs no CPU. Segments split on keyframes, so their length varies around 10 s. The CSV gives each segment's **actual** start and end, which become `live_segments.start_ms/end_ms`.
  * Optional "start from beginning" (`--live-from-start`) when the stream's DVR allows it. Off by default.
* **Generic HLS.** `ffmpeg -i <m3u8>` straight into the same segmenter (no yt-dlp). The URL must pass the SSRF rules (see [12](12-security.md)).
* **Supervisor.**
  * Watches both processes and the segment arrival rate. No new segment for 30 s means a stall.
  * On exit or stall: status `reconnecting`, restart with backoff (2 s → 60 s, max 10 tries in 15 min). The first segment after a restart is flagged `discontinuity=1`, and the session timeline keeps going from the wall-clock gap.
  * yt-dlp says the stream ended (exit code plus "This live event has ended") → status `ended` with a normal stop.
  * User stop: SIGINT to ffmpeg (so the last segment closes cleanly), then terminate yt-dlp.

## 4. Rolling transcription

* The `SegmentWatcher` follows `segments.csv` and batches segments into **30 s chunks with 5 s overlap**.
* Each chunk: ffmpeg extracts 16 kHz mono wav from the concatenated `.ts` (concat protocol). Then faster-whisper (the same loaded model as batch, `vad_filter=True`, `word_timestamps=True`, `beam_size=1` for speed, language fixed after the first chunk is detected).
* **Overlap merge**: words in the overlap zone are taken from the newer chunk only when their midpoint is after `overlap_start + 2.5 s`. That keeps one copy of each word and avoids words clipped at chunk edges.
* Words are appended to `live/{sid}/transcript.jsonl` and to `transcript_segments` (marked as live), and `live_sessions.transcribed_until_ms` is updated. A `transcript` SSE event goes to the UI.

## 5. Rolling analysis (automatic suggestions)

* Every **60 s** (or after 60 s of new transcript), run `hybrid-v1` ([08](08-clip-scoring-algorithm.md)) on the **window** `[transcribed_until − window_seconds, transcribed_until]` (default window 180 s):
  * Only candidates that **end after the previous analysis point** are considered, so nothing is suggested twice.
  * Heuristic scoring as usual. Audio features are computed per chunk and cached.
  * The LLM rates at most **3 candidates per window** (the top heuristic ones after NMS) to keep `ml` time low. The video brief is replaced by a **rolling brief**, updated every 10 min from the recent transcript.
  * Candidates above `live_min_score` (default 60) become `live_suggestions` (status `new`) and are pushed over SSE.
* Suggestions **expire** when their segments leave the ring buffer without being accepted.

## 6. Mark moment (replay buffer)

`POST /live/sessions/{id}/mark {seconds_back: 30, seconds_forward: 0}` creates a clip at once with origin `live_mark`, bounds `[live_edge − back, live_edge + forward]`, snapped to sentence boundaries if the transcript has caught up (otherwise refined later). It **pins** the covering segments so eviction can't delete them. This works even when transcription is behind or auto-suggest is off. It's the most reliable live feature and the first one built.

## 7. Rendering live clips

* Accepting a suggestion or a mark creates a clip. Its render job:
  1. Concats the covering segments (`ffmpeg -f concat -safe 0 -i list.txt -c copy`) into `clips/{id}/source.ts`, trimmed with some margin.
  2. Runs the standard `reframe` and `render` on that file (time offsets converted from the session timeline to local time).
* Priority 50 (interactive), so it goes ahead of batch work.

## 8. Latency budget (16 GB M-series, `small` whisper)

| Step | Typical |
|------|---------|
| Source latency (YouTube HLS) | 5–20 s (outside our control) |
| Segment fill | 10 s |
| Chunk fill (30 s, triggered on segment arrival) | up to 30 s |
| Transcribe 30 s chunk | 3–6 s |
| Analysis cadence | up to 60 s |
| **Suggestion appears** | **≈ 1–2 min behind live** |
| Mark moment → clip exists | < 1 s (render takes about 30–40 s more) |

## 9. Backpressure (degrade under load)

`lag_ms = captured_until − transcribed_until` is computed continuously and shown in the UI.

| Lag | Action |
|-----|--------|
| < 60 s | normal |
| 60–180 s | skip the LLM in rolling analysis (heuristics only); pause batch `ml` jobs |
| 180–600 s | switch rolling transcription to a faster model (e.g. `base`) if configured; analysis every 3 min |
| > 600 s | stop auto-suggest; transcribe only around Mark-moment requests; warn the user. **Capture never stops because of lag.** |

Batch jobs are throttled as described in [07](07-job-processing.md) §2 (live priority mode).

## 10. Storage for live

* **Ring buffer**: segments older than `retain_minutes` (default 120) are deleted, **unless** they're `pinned` (used by a clip, mark, or pending suggestion) or the user turned on "keep full recording".
* Disk guard: if free space drops below the hard threshold, eviction becomes more aggressive (down to 15 min retained). If that isn't enough, capture stops with `DISK_FULL` (the stop is clean and keeps pinned segments).
* About 1080p30 at 4–6 Mbps → **about 2–2.7 GB/hour**. Warn at session start if the projected need (`retain_minutes` × bitrate) exceeds free space minus the threshold.

## 11. After the stream

On `ended`/stop, the UI offers **"Process full recording"** (if segments were kept). It concats the remaining segments, then runs the `live_postprocess` plan, which is the full VOD pipeline with batch-quality settings. Live clips already rendered are kept. New VOD-pass clips that overlap them (IoU > 0.5) are merged as duplicates.

## 12. Quota

`live_minutes` is reserved in 10-minute blocks ([09](09-daily-quota-system.md)). Post-processing the recording costs `source_minutes` like any VOD.
