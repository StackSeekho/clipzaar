# 06 — Video Processing Pipeline

## 1. Stage graph (VOD: YouTube, upload, local path)

```mermaid
flowchart TD
    A[ingest] --> B[probe]
    B --> C[prepare_media<br/>proxy + audio + thumbs + waveform]
    C --> D[transcribe]
    C --> E[analyze<br/>scenes + audio features]
    D --> F[score<br/>candidates → heuristics → LLM → select]
    E --> F
    F --> G1[reframe clip 1]
    F --> G2[reframe clip N]
    G1 --> H1[render clip 1]
    G2 --> H2[render clip N]
```

* `transcribe` (resource class `ml`) and `analyze` (class `cv`) both depend only on `prepare_media`, so they **run in parallel**. `score` waits for both. This is the only join in the MVP (see [07](07-job-processing.md) §5).
* By default, reframe and render run **only for the top N selected clips** (`auto_render_top=3`, configurable). The other selected clips show proxy previews and render when the user asks.
* Each stage writes its outputs as files under `projects/{id}/artifacts|work` and records them in `media_assets`. A stage is skipped when its `idempotency_key` (stage + hash of inputs + settings version) matches a successful job whose outputs still exist.

## 2. Stages in detail

### 2.1 `ingest` (class `io`)

| Source | Action |
|--------|--------|
| **YouTube** | 1. `yt-dlp` metadata pass (`--dump-single-json --no-playlist`). Check `is_live == False` and `live_status ∈ {not_live, was_live, post_live*}`. A video still live or upcoming is rejected with `SOURCE_IS_LIVE` and the UI offers live capture. Private, members-only, age-gated, and DRM content is rejected with `SOURCE_UNAVAILABLE` (we never bypass access controls). 2. Download with format `bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080]/b`, `--merge-output-format mp4`, `--no-playlist`, `--retries 5 --fragment-retries 10`, `--concurrent-fragments 4`, progress from `--progress-template`. Long recorded livestreams (many hours) work the same way; download progress shows bytes and fragments. 3. Save the chosen info JSON subset (title, channel, chapters, duration, upload date). |
| **Upload** | The API has already streamed the file to `tmp/` while hashing it with SHA-256. Ingest moves it into `source/` atomically. If the hash matches an existing source, the user is offered dedup. |
| **Local path** | Path is checked against allowed roots (see [12](12-security.md)). Mode `copy` (default) or `reference` (no copy, for very large files; marked as volatile, so if the file disappears we fail with `SOURCE_MISSING`). |

Quota: `source_minutes` is reserved here, from the metadata duration (YouTube) or the probed duration (uploads, done inline before queuing).

### 2.2 `probe` (class `ffmpeg`)

`ffprobe -v error -show_streams -show_format -of json`. We check for at least one video stream and one audio stream (audio-only and video-only fail with clear codes), that duration ≤ `max_source_hours` (default 6 h), and whether the dimensions are sane. We also detect: rotation metadata, VFR (`r_frame_rate` ≠ `avg_frame_rate`), HDR (color transfer `smpte2084`/`arib-std-b67`, tone mapped in renders), and interlacing. Results go to `projects`.

### 2.3 `prepare_media` (class `ffmpeg`)

One ffmpeg invocation per output, run one after another, each with progress:

1. **Audio for ASR**: `-vn -ac 1 -ar 16000 -c:a pcm_s16le work/audio.wav`.
2. **Proxy**: 480p-wide (short side 480), CFR at 30 fps, H.264 `h264_videotoolbox` (fallback `libx264 -preset veryfast -crf 28`), GOP = 1 s (`-g 30`) for precise seeking, AAC 96k, `+faststart`. Used for UI playback, scene detection, and face analysis. **Final renders always use the original.**
3. **Thumbnails**: poster frame at 10% of duration.
4. **Waveform peaks**: computed from `audio.wav` with numpy (about 50 peaks per second), stored as `artifacts/waveform.json`.

### 2.4 `transcribe` (class `ml`)

* `FasterWhisperTranscriber` with `model=settings.whisper_model` (e.g. `small` or `large-v3-turbo`), `device="cpu"`, `compute_type="int8"`, `cpu_threads` = performance cores, `vad_filter=True` (Silero VAD built into faster-whisper), `word_timestamps=True`, `beam_size=5` (quality) or 1 (fast), `condition_on_previous_text=False` (fewer repetition loops on long audio), language auto-detected or fixed by the user.
* Progress = last segment end / duration, since `segments` is a generator.
* **Long audio**: faster-whisper streams through the whole file. Cancellation is checked between segments. For files over 2 h we also checkpoint segments to `artifacts/transcript.partial.jsonl` every 60 s, so a retry continues from the last checkpoint (seek with `clip_timestamps`).
* Post-processing: merge Whisper segments into **sentences** (split on terminal punctuation, merge pieces under 1.5 s), drop hallucinated repeats (the same n-gram over 3 times in a row, a classic Whisper failure) and segments with `no_speech_prob > 0.6 and avg_logprob < -1`, normalize word timings (monotonic, clamped to the segment).
* Outputs: `artifacts/transcript.json` (complete, with words), `transcript_segments` rows, and FTS index rows.

### 2.5 `analyze` (class `cv`)

* **Scenes**: PySceneDetect `detect(proxy, AdaptiveDetector(min_scene_len=15))` with `downscale` auto. Output `scenes` rows plus `artifacts/scenes.json`. On failure: warn and continue with no scenes.
* **Audio features** (numpy on `audio.wav`): RMS in dBFS per 250 ms window; a z-score against the video's median; **silence intervals** (< −40 dBFS for ≥ 400 ms, tuned by percentile for quiet recordings); **energy peaks** (local maxima > +1.5σ, which catch laughter, shouting, and applause). Output `artifacts/audio_features.npz`.

### 2.6 `score` (class `ml`)

The full algorithm is in [08](08-clip-scoring-algorithm.md). In short: video brief (LLM) → candidate windows aligned to sentences → heuristic features → keep the top K → LLM rubric rating → combined score → NMS + top N → snap boundaries. Writes `clips` rows (status `selected`) and `artifacts/candidates.json`, then fans out `reframe` jobs for the top `auto_render_top` clips.

### 2.7 `reframe` (class `cv`, per clip)

Produces a **crop path**: a series of `(t_ms, cx, cy, w, h)` keyframes for the target aspect ratio.

1. Sample frames from the **proxy** over `[start, end]` at 8 fps with OpenCV (seek once, read in order).
2. Run MediaPipe `FaceDetector` (BlazeFace short-range, min confidence 0.5) on each sampled frame.
3. **Subject selection per shot.** Within each scene (scene cuts reset tracking), group detections into tracks by IoU. The primary track is the one with the most `area × presence × centrality`. With two or more faces of similar size, choose the face whose mouth region moves most (frame-diff energy inside the lower half of the box). That's a cheap active-speaker heuristic; real speaker tracking can replace it later.
4. **Smoothing.** Apply a one-euro filter on cx/cy, then a dead zone (ignore moves under 4% of frame width), then a velocity limit (≤ 15% of frame width per second). At a scene cut, jump straight to the new target with no easing. This gives the steady, slow-panning look of good AI reframes.
5. **Fallbacks.** Shots with no face → keep the last known position within the same shot, otherwise use the center crop. If more than 60% of frames have no face, the whole clip uses `CenterReframer`. A wide two-person shot where both faces don't fit → center crop (optional future "split screen" layout).
6. Scale coordinates to the original resolution. Write `clips/{id}/reframe.json` and an ffmpeg `sendcmd` script.

For 16:9 output (no crop), reframe is skipped.

### 2.8 `render` (class `ffmpeg`, per clip and preset)

1. **Captions**: `build_ass(words in [start,end], style, canvas=1080×1920)`. Words are grouped into chunks of 1–3 words (≤ 18 characters per line, ≤ 2 lines), with a chunk break at pauses over 300 ms. The current word is highlighted using ASS `\k` karaoke or per-word override tags. The bundled open-license font (e.g. Inter/Montserrat, OFL) goes in `assets/fonts`, passed through `fontsdir`. Placement is in the lower third, inside the 9:16 safe zone (staying clear of platform UI). User word edits from `caption_overrides_json` are applied first.
2. **Filter graph** (original source, accurate seek: `-ss` before `-i` for speed, plus a small decode pre-roll; times are snapped to frames):
   ```
   [0:v] sendcmd=f=crop.cmd, crop=w=CW:h=CH:x=X0:y=Y0,
         scale=1080:1920:flags=lanczos, setsar=1,
         (zscale/tonemap if HDR),
         subtitles=captions.ass:fontsdir=assets/fonts [v];
   [0:a] loudnorm=I=-14:TP=-1.5:LRA=11, aresample=48000 [a]
   ```
   `crop` accepts runtime commands for `x`/`y`, which `sendcmd` sends at 10 Hz from the smoothed path. If a build lacks that support (doctor checks), we fall back to an OpenCV frame pipe: read, crop, and write raw frames to ffmpeg stdin. That's slower but works everywhere.
3. Encode: `h264_videotoolbox -b:v 8M -maxrate 12M -profile:v high`, falling back to `libx264 -preset medium -crf 20`, 30/60 fps to match the source, AAC 192k, `-movflags +faststart`.
4. Make the thumbnail and register the `render` asset. `params_hash` dedups identical re-renders.
5. **Export** (separate small job): copy or hard-link to `CLIPFORGE_EXPORT_DIR/{project-name}/{rank:02d}-{slug(title)}.mp4` and write a sidecar `.txt` with the title, hook, and source timestamp.

## 3. Pipeline plans

| Plan | Stages |
|------|--------|
| `vod_full` (default) | ingest → probe → prepare_media → {transcribe ‖ analyze} → score → reframe×N → render×N |
| `vod_analyze_only` | stops after `score`; the user renders by hand |
| `manual_clip` | (project already analyzed) reframe → render for one clip |
| `live` | see [10](10-live-stream-architecture.md) |
| `live_postprocess` | concat segments → probe → prepare_media → … (`vod_full` on the stitched recording) |

## 4. Performance targets (16 GB M-series, 60-min 1080p source, `small` whisper)

| Stage | Target |
|-------|--------|
| ingest (YouTube) | network bound |
| prepare_media | < 2 min |
| transcribe | < 8 min (RTF ≤ 0.13) |
| analyze | < 3 min (runs in parallel with transcribe) |
| score (K=40 LLM calls, 7–8B Q4) | < 5 min |
| reframe + render per 30 s clip | < 40 s |
| **Total, 60 min source → 3 rendered clips** | **≈ 15–20 min** |

These numbers are checked in Phase 4/5 by the benchmark suite. Regressions over 20% fail the benchmark job.
