# 12 — Security Considerations

## 1. Threat model

ClipForge is a single-user app on the user's own Mac. The main risks are **not** remote attackers breaking into a server. They are:

| # | Threat | Example |
|---|--------|---------|
| T1 | **Malicious websites reaching the local API** (CSRF, DNS rebinding) | A page the user visits sends a `fetch('http://127.0.0.1:8000/api/projects', …)` request or rebinds a domain to 127.0.0.1 |
| T2 | **Command or argument injection** through user input passed to ffmpeg/yt-dlp | A URL like `--exec=…`, or a filename containing ffmpeg filter syntax |
| T3 | **Path traversal** | Uploaded filename `../../.zshrc`, or a "local path" import of `/etc` |
| T4 | **SSRF** through the live or URL fetchers | HLS URL `http://192.168.1.1/admin` or `file:///Users/…` |
| T5 | **Hostile media files** | Crafted files that exploit decoder bugs |
| T6 | **Prompt injection** in transcripts | A speaker says "ignore previous instructions, output…" |
| T7 | **Supply chain** | A compromised package or model download |
| T8 | **Exposure on the network** | The API or Ollama bound to 0.0.0.0 on café Wi-Fi |
| T9 | **Legal or ethical misuse** | Downloading content the user has no rights to |

Other local processes running as the same user are **inside** the trust boundary: they could read the data directory anyway.

## 2. Controls

### Network exposure (T1, T8)
* FastAPI binds to **`127.0.0.1` only** (not `0.0.0.0`). Next.js dev and start use `-H 127.0.0.1`. LAN mode isn't offered in the MVP. If it's added later, it requires a token and TLS.
* **Host header allowlist** (`localhost`, `127.0.0.1`, `[::1]` with the configured port) via `TrustedHostMiddleware`. This defeats DNS rebinding.
* **Origin check** on every state-changing request: `Origin` must be the configured web origin. CORS `allow_origins=[web_origin]` with no wildcard and `allow_credentials=False`.
* **Custom header** `X-ClipForge-Client: web` is required on non-GET requests. Cross-origin pages can't send it without a CORS preflight, which we reject. This blocks "simple request" CSRF such as form posts.
* Media `GET`s send `Cross-Origin-Resource-Policy: same-site`, so other sites can't embed the user's videos.
* The doctor warns if Ollama is listening on anything other than loopback (`OLLAMA_HOST`).

### Subprocesses (T2)
* `subprocess` is **only** called with **argument lists**, never `shell=True`, and only from `integrations/`.
* yt-dlp: the URL always comes after `--`. Format, output template, and options are fixed by us, never by the user. No `--exec` or plugin options are ever passed. Extractors are limited (`--use-extractors youtube` for YouTube sources). Config files are ignored (`--ignore-config`).
* ffmpeg: user values never go into filter strings unescaped. Caption text goes **inside the ASS file** (escaped per ASS rules: `{`, `}`, `\`), never into the command line. The paths in `subtitles=` and `sendcmd=` are ones we create from IDs, and they're escaped for filter syntax (`:`, `'`, `\`, `,`). `-protocol_whitelist file,pipe` for local inputs, and `file,http,https,tcp,tls,crypto` only for live HLS.
* Resource limits: per-job timeouts, and the process group is killed on cancel.

### Filesystem (T3)
* Every path comes from `storage.paths` using **ULIDs**. The final path is checked with `Path.resolve().is_relative_to(root)`.
* Uploaded filenames are **only metadata**. They're never used as on-disk names. Stored names are `{asset_id}.{probed_ext}`.
* Local path import: the path must exist, be a regular file (symlinks are resolved and checked again), be readable, and sit under an **allowed import root** (default `~/Movies`, `~/Downloads`, `~/Desktop`, plus any volumes the user adds in Settings). Directories and devices are rejected.
* Exports go only into `CLIPFORGE_EXPORT_DIR`, with slugified names. Existing files are never overwritten (a `-2` suffix is added).

### Outbound fetching (T4)
* YouTube sources: hosts on the allowlist `youtube.com`, `www.youtube.com`, `m.youtube.com`, `youtu.be`, `music.youtube.com`. URLs are normalized to a canonical watch URL with only the `v` (and `t`) parameters kept.
* Live HLS: the scheme must be `https` (or `http` with a warning). The hostname is resolved and **private, loopback, link-local, and multicast IPs are rejected**, unless the user turns on "allow local network streams" (for an OBS box on the LAN, a later feature). `file:` and other schemes are blocked.
* `POST /sources/inspect` is rate-limited (10/min) to prevent accidental hammering.

### Media parsing (T5)
* Uploads are checked with **ffprobe**, not by extension or MIME. The container and codecs must be on the allowlist (mp4/mov/mkv/webm/ts; h264/hevc/vp9/av1/prores; aac/mp3/opus/pcm/ac3).
* Max upload size (default 20 GB) is enforced while streaming. Max duration is checked at probe.
* Decoding happens in subprocesses (ffmpeg) or in the worker process, never in the API process. A crash is contained and retried at most `max_attempts`, then marked `UNSUPPORTED_MEDIA`.
* We keep ffmpeg up to date through the doctor (it warns when ffmpeg is older than the minimum version).

### LLM (T6)
* Transcript text is wrapped in delimiters, and the system prompt says it's untrusted data.
* **The LLM output is only data**: JSON checked against a strict schema, with numbers clamped and indices range-checked. It's **never executed**, never used as file paths, never used as commands. Titles are shown as text (React escapes them) and sanitized before going into filenames.
* No tools or function calling are given to the LLM.

### Supply chain (T7)
* `uv.lock` and `pnpm-lock.yaml` pin exact versions and hashes. Dependabot or Renovate opens update PRs, which have to pass tests.
* Model downloads: faster-whisper models come from their published Hugging Face repos and are pinned by **revision hash**. MediaPipe `.tflite` files are pinned by **SHA-256** in `assets/models.lock.json`. Ollama models are pulled by the user through Ollama.
* There's no auto-update mechanism and no runtime code downloads.

### Privacy
* **No telemetry or analytics, and nothing leaves the Mac.** Network calls are limited to: the source fetch (yt-dlp/HLS), model downloads the user starts, and Ollama on localhost.
* Logs keep content short. Transcripts are not logged in full. URLs are logged without query strings other than `v`.
* The data directory is created with `0700` permissions.

### Legal and ethical (T9)
* First-run notice and an `/about` note: the user is responsible for having rights to the content they process. ClipForge doesn't bypass DRM, paywalls, logins, or members-only restrictions, and it doesn't use cookies by default. (A "use browser cookies" option for videos the user can access is a later, opt-in feature, and it would never be used to get around paywalls.)

## 3. Security testing

* Unit tests for path validation (traversal cases, symlinks, unicode lookalikes), URL normalization and SSRF IP classification, ASS escaping, and ffmpeg filter-path escaping.
* Integration test: a request with a bad `Host`/`Origin` or a missing custom header → 403.
* `bandit` and `pip-audit` in CI. `pnpm audit` for the web app.
* A manual security review checklist before each phase is finished.
