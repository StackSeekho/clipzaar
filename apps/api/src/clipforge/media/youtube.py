"""YouTube import via yt-dlp (run as a subprocess from this venv).

Policy (docs/12-security.md): only publicly accessible videos. No cookies, no login,
no DRM circumvention. Private, members-only, premium, age-gated, geo-blocked and
DRM-protected videos are reported and refused, never worked around.
"""

from __future__ import annotations

import json
import re
import shutil
import ssl
import subprocess
import sys
import urllib.request
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from clipforge.core import proc
from clipforge.core.errors import ClipForgeError, InvalidInput, ToolFailed

VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtube-nocookie.com", "youtube-nocookie.com"}
THUMB_HOSTS = {"i.ytimg.com", "i1.ytimg.com", "i2.ytimg.com", "i3.ytimg.com", "i4.ytimg.com", "i9.ytimg.com", "img.youtube.com"}

# Prefer ≤1080p H.264 + AAC (plays everywhere and renders fast); fall back to anything ≤1080p, then best.
FORMAT = "bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b"
FORMAT_SORT = "res:1080,vcodec:h264,acodec:aac,ext:mp4:m4a"


class YouTubeError(ClipForgeError):
    http_status = 422


# -- URLs ----------------------------------------------------------------------


def parse_url(raw: str) -> tuple[str, str]:
    """Return (video_id, canonical_url) or raise InvalidInput with a helpful message."""
    text = (raw or "").strip()
    if not text:
        raise InvalidInput("Paste a YouTube link.", code="INVALID_URL")
    if len(text) > 2048:
        raise InvalidInput("That link is too long.", code="INVALID_URL")
    if VIDEO_ID.match(text):
        vid = text
    else:
        u = urlparse(text if "://" in text else f"https://{text}")
        if u.scheme not in ("http", "https") or (u.hostname or "").lower() not in YOUTUBE_HOSTS:
            raise InvalidInput("Only youtube.com and youtu.be links are supported.", code="UNSUPPORTED_SOURCE_HOST")
        host = (u.hostname or "").lower()
        path = u.path.rstrip("/")
        q = parse_qs(u.query)
        vid = ""
        if host == "youtu.be":
            vid = path.lstrip("/").split("/")[0]
        elif path == "/watch":
            vid = (q.get("v") or [""])[0]
        else:
            m = re.match(r"^/(shorts|live|embed|v|e)/([^/?#]+)", path)
            if m:
                vid = m.group(2)
        if not vid:
            if path.startswith(("/playlist", "/@", "/channel", "/c/", "/user")) or "list" in q:
                raise InvalidInput("That's a channel or playlist link. Paste a link to a single video.", code="NOT_A_VIDEO_URL")
            raise InvalidInput("That link doesn't point to a YouTube video.", code="NOT_A_VIDEO_URL")
    if not VIDEO_ID.match(vid):
        raise InvalidInput("That video ID doesn't look right — check the link.", code="INVALID_URL")
    return vid, f"https://www.youtube.com/watch?v={vid}"


# -- yt-dlp invocation ---------------------------------------------------------


def base_command(ytdlp_cmd: list[str] | None, js_runtime: str | None, ffmpeg_bin: str) -> list[str]:
    cmd = list(ytdlp_cmd or [sys.executable, "-m", "yt_dlp"])
    cmd += ["--ignore-config", "--no-playlist", "--no-warnings", "--no-color", "--use-extractors", "youtube"]
    # never use browser cookies / logins: access restrictions are respected, not bypassed
    runtime = detect_js_runtime(js_runtime)
    if runtime:
        cmd += ["--js-runtimes", runtime]
    ff = shutil.which(ffmpeg_bin) or ffmpeg_bin
    cmd += ["--ffmpeg-location", ff]
    return cmd


def detect_js_runtime(setting: str | None) -> str | None:
    """yt-dlp needs a JS runtime for YouTube's player challenges (deno recommended)."""
    if setting in (None, "", "none"):
        return None
    if setting != "auto":
        return setting
    deno = shutil.which("deno")
    return f"deno:{deno}" if deno else None


# -- errors --------------------------------------------------------------------

# Ordered: first match wins. (pattern, code, user message, retryable, http)
_RULES: list[tuple[str, str, str, bool, int]] = [
    (r"private video", "VIDEO_PRIVATE", "This video is private. ClipForge can only import videos you can watch without signing in.", False, 422),
    (r"members[- ]only|join this channel|available to this channel's members", "VIDEO_RESTRICTED", "This video is for channel members only, so it can't be imported.", False, 422),
    (r"youtube premium|premium members|requires payment|purchase", "VIDEO_RESTRICTED", "This video requires YouTube Premium or a purchase, so it can't be imported.", False, 422),
    (
        r"sign in to confirm your age|age[- ]restricted|inappropriate for some users",
        "AGE_RESTRICTED",
        "This video is age-restricted and needs a signed-in account. ClipForge doesn't sign in to YouTube.",
        False,
        422,
    ),
    (r"drm|protected content", "DRM_PROTECTED", "This video is DRM-protected and can't be downloaded.", False, 422),
    (r"available in your country|blocked it in your country|geo.?restrict", "GEO_RESTRICTED", "This video isn't available in your region.", False, 422),
    (
        r"sign in to confirm you.?re not a bot|confirm you are not a robot",
        "YOUTUBE_BOT_CHECK",
        "YouTube is asking for a sign-in to confirm you're not a bot. Wait a while and try again; ClipForge won't sign in or bypass this check.",
        False,
        429,
    ),
    (r"this live event will begin|premieres in|scheduled for|is an upcoming", "SOURCE_UPCOMING", "This stream or premiere hasn't started yet.", False, 422),
    (r"http error 429|too many requests|rate.?limit", "RATE_LIMITED", "YouTube is rate-limiting requests. ClipForge will retry automatically.", True, 429),
    (
        r"video unavailable|video is unavailable|has been removed|no longer available|account associated with this video has been terminated|does not exist|this video is not available|copyright",
        "VIDEO_UNAVAILABLE",
        "This video is unavailable — it may have been removed or made private.",
        False,
        422,
    ),
    (r"requested format is not available|no video formats found", "FORMAT_UNAVAILABLE", "YouTube didn't offer a downloadable format for this video.", False, 422),
    (
        r"unable to download webpage|unable to download api|connection (reset|refused|aborted)|timed out|timeout|temporary failure in name resolution|nodename nor servname|name or service not known|network is unreachable|getaddrinfo|ssl|remote end closed|incompleteread|http error 5\d\d|eof occurred",
        "NETWORK_ERROR",
        "Couldn't reach YouTube. Check your internet connection — ClipForge will retry automatically.",
        True,
        502,
    ),
    (r"no space left on device", "DISK_FULL", "The disk filled up during the download. Free some space and retry.", False, 507),
]


def classify(stderr: str) -> ClipForgeError:
    errors = [line for line in stderr.splitlines() if line.startswith("ERROR")] or stderr.splitlines()[-3:]
    text = " ".join(errors)
    low = text.lower()
    for pattern, code, message, retryable, status in _RULES:
        if re.search(pattern, low):
            return YouTubeError(message, code=code, retryable=retryable, http_status=status, details={"ytdlp": text[-600:]})
    return YouTubeError("yt-dlp couldn't import this video.", code="DOWNLOAD_FAILED", retryable=True, http_status=502, details={"ytdlp": text[-600:]})


# -- inspection ----------------------------------------------------------------


@dataclass
class Inspection:
    video_id: str
    url: str
    title: str
    channel: str | None
    channel_url: str | None
    duration_ms: int | None
    upload_date: str | None
    live_status: str  # not_live | was_live | is_live | is_upcoming | post_live
    availability: str | None
    age_limit: int
    view_count: int | None
    chapters: int
    description: str | None
    thumbnail_url: str | None
    format_label: str | None
    width: int | None
    height: int | None
    fps: float | None
    estimated_bytes: int | None
    has_drm: bool
    eligible: bool = True
    ineligible_code: str | None = None
    ineligible_message: str | None = None
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def eligibility(info: Inspection, max_duration_s: int) -> Inspection:
    """Decide whether we may import it. Restricted content is refused, never bypassed."""

    def no(code: str, message: str) -> Inspection:
        info.eligible, info.ineligible_code, info.ineligible_message = False, code, message
        return info

    if info.live_status == "is_live":
        return no("SOURCE_IS_LIVE", "This stream is live right now. Import it after it ends, or use live capture.")
    if info.live_status == "is_upcoming":
        return no("SOURCE_UPCOMING", "This stream or premiere hasn't started yet.")
    if info.live_status == "post_live":
        return no("SOURCE_PROCESSING", "This stream just ended and YouTube is still processing the recording. Try again in a little while.")
    if info.availability == "private":
        return no("VIDEO_PRIVATE", "This video is private.")
    if info.availability in ("premium_only", "subscriber_only", "needs_auth"):
        return no("VIDEO_RESTRICTED", "This video needs a signed-in, subscribed or Premium account, so it can't be imported.")
    if info.age_limit >= 18:
        return no("AGE_RESTRICTED", "This video is age-restricted and needs a signed-in account.")
    if info.has_drm:
        return no("DRM_PROTECTED", "This video is DRM-protected and can't be downloaded.")
    if info.duration_ms and info.duration_ms > max_duration_s * 1000:
        return no("MEDIA_TOO_LONG", f"This video is longer than the {max_duration_s // 3600}-hour limit.")
    if not info.duration_ms:
        info.warnings.append("UNKNOWN_DURATION: YouTube didn't report a duration.")
    if info.live_status == "was_live":
        info.warnings.append("RECORDED_LIVESTREAM: Recorded livestream — long streams can take a while to download.")
    if info.availability == "unlisted":
        info.warnings.append("UNLISTED: Unlisted video.")
    return info


def _best_thumbnail(data: dict[str, Any]) -> str | None:
    thumbs = [t for t in data.get("thumbnails") or [] if t.get("url")]
    jpgs = [t for t in thumbs if urlparse(t["url"]).path.endswith(".jpg") and (urlparse(t["url"]).hostname or "") in THUMB_HOSTS]
    pool = jpgs or [t for t in thumbs if (urlparse(t["url"]).hostname or "") in THUMB_HOSTS]
    if not pool:
        return None
    pool.sort(key=lambda t: (t.get("preference") or 0, (t.get("width") or 0) * (t.get("height") or 0)))
    return pool[-1]["url"]


def parse_info(data: dict[str, Any], video_id: str, url: str) -> Inspection:
    requested = data.get("requested_formats") or ([data] if data.get("format_id") else [])
    est = sum(int(f.get("filesize") or f.get("filesize_approx") or 0) for f in requested) or data.get("filesize_approx") or None
    has_drm = bool(data.get("has_drm")) or any(f.get("has_drm") for f in requested)
    height = data.get("height") or next((f.get("height") for f in requested if f.get("height")), None)
    width = data.get("width") or next((f.get("width") for f in requested if f.get("width")), None)
    duration = data.get("duration")
    return Inspection(
        video_id=video_id,
        url=url,
        title=(data.get("title") or "Untitled video")[:300],
        channel=data.get("channel") or data.get("uploader"),
        channel_url=data.get("channel_url") or data.get("uploader_url"),
        duration_ms=int(float(duration) * 1000) if duration else None,
        upload_date=_date(data.get("upload_date")),
        live_status=data.get("live_status") or ("is_live" if data.get("is_live") else "was_live" if data.get("was_live") else "not_live"),
        availability=data.get("availability"),
        age_limit=int(data.get("age_limit") or 0),
        view_count=data.get("view_count"),
        chapters=len(data.get("chapters") or []),
        description=(data.get("description") or "")[:500] or None,
        thumbnail_url=_best_thumbnail(data),
        format_label=f"{height}p" if height else None,
        width=width,
        height=height,
        fps=data.get("fps"),
        estimated_bytes=int(est) if est else None,
        has_drm=has_drm,
    )


def _date(raw: str | None) -> str | None:
    return f"{raw[:4]}-{raw[4:6]}-{raw[6:8]}" if raw and len(raw) == 8 and raw.isdigit() else None


# YouTube live serves separate video-only and audio-only HLS streams (no muxed format).
LIVE_FORMAT = "bv*[height<=1080]+ba/b[height<=1080]/b"


def inspect(url: str, *, cmd: list[str], timeout_s: int, max_duration_s: int, live: bool = False) -> Inspection:
    """`live=True` uses the live (muxed HLS) format selector: asking a live stream for
    separate DASH video+audio makes YouTube look for a past recording that may not exist."""
    video_id, canonical = parse_url(url)
    fmt = ["-f", LIVE_FORMAT] if live else ["-f", FORMAT, "-S", FORMAT_SORT]
    args = [*cmd, "--dump-single-json", "--skip-download", *fmt, "--", canonical]
    try:
        result = proc.run(args, timeout_s=timeout_s)
    except ToolFailed as e:
        raise YouTubeError("YouTube took too long to respond. Check your connection and try again.", code="NETWORK_ERROR", retryable=True, http_status=504) from e
    if result.returncode != 0:
        raise classify(result.stderr)
    try:
        data = json.loads("\n".join(result.stdout_tail) or "{}")
    except json.JSONDecodeError:
        data = None
    if not isinstance(data, dict) or not data.get("id"):
        raise YouTubeError("yt-dlp returned no information for this video.", code="DOWNLOAD_FAILED", retryable=True, http_status=502)
    return eligibility(parse_info(data, video_id, canonical), max_duration_s)


def fetch_thumbnail(url: str, dest: Path, *, ffmpeg_bin: str, timeout_s: int = 15, max_bytes: int = 8 * 1024 * 1024) -> bool:
    """Download the YouTube thumbnail (allow-listed hosts only) and store it as JPEG."""
    u = urlparse(url)
    if u.scheme != "https" or (u.hostname or "") not in THUMB_HOSTS:
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    raw = dest.with_suffix(".download")
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "ClipForge/0.3 (+local)"})
        with urllib.request.urlopen(req, timeout=timeout_s, context=_ssl_context()) as resp:  # noqa: S310 - https + host allow-list above
            data = resp.read(max_bytes + 1)
        if len(data) > max_bytes or len(data) < 100:
            return False
        raw.write_bytes(data)
        if data[:3] == b"\xff\xd8\xff":
            raw.replace(dest)
            return True
        # WebP/PNG → JPEG with ffmpeg
        out = subprocess.run([ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-y", "-i", str(raw), "-frames:v", "1", "-q:v", "3", str(dest)], capture_output=True, timeout=30, check=False)
        return out.returncode == 0 and dest.exists()
    except (OSError, subprocess.TimeoutExpired):
        return False
    finally:
        raw.unlink(missing_ok=True)


def _ssl_context() -> ssl.SSLContext:
    """uv-managed Pythons may not see the macOS keychain; use certifi's CA bundle when available."""
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


# -- download ------------------------------------------------------------------


@dataclass
class DownloadProgress:
    downloaded: int = 0
    total: int | None = None
    speed: float | None = None
    eta: float | None = None
    stream: int = 1
    streams: int = 1
    phase: str = "downloading"  # downloading | merging | finishing


def download(
    url: str,
    out_dir: Path,
    *,
    cmd: list[str],
    estimated_bytes: int | None,
    streams: int,
    on_progress: Callable[[float, DownloadProgress], None],
    is_cancelled: Callable[[], bool],
    timeout_s: float,
    stall_s: float,
) -> Path:
    """Download (resumable: partial `.part` files in out_dir are continued) and return the final file."""
    _, canonical = parse_url(url)
    out_dir.mkdir(parents=True, exist_ok=True)
    args = [
        *cmd,
        "-f", FORMAT, "-S", FORMAT_SORT,
        "--merge-output-format", "mp4/mkv",
        "--continue", "--no-overwrites", "--no-mtime", "--no-write-thumbnail", "--no-write-info-json",
        "--retries", "5", "--fragment-retries", "10", "--socket-timeout", "20", "--concurrent-fragments", "4",
        "--newline", "--progress", "--progress-template", "download:CFPROGRESS %(progress)j",
        "--print", "after_move:CFFILE %(filepath)s",
        "-o", str(out_dir / "source.%(ext)s"),
        "--", canonical,
    ]  # fmt: skip

    state = DownloadProgress(streams=max(1, streams))
    finished_bytes = [0]
    current_file = [""]
    final: list[str] = []

    def on_line(line: str) -> None:
        if line.startswith("CFFILE "):
            final.append(line[7:].strip())
            return
        if line.startswith("[Merger]") or line.startswith("[VideoConvertor]") or line.startswith("[FixupM3u8]"):
            state.phase = "merging"
            on_progress(0.99, state)
            return
        if not line.startswith("CFPROGRESS "):
            return
        p = json.loads(line[11:])
        name = p.get("filename") or p.get("tmpfilename") or ""
        if current_file[0] and name != current_file[0]:
            state.stream = min(state.streams, state.stream + 1)
        current_file[0] = name
        downloaded = int(p.get("downloaded_bytes") or 0)
        total = p.get("total_bytes") or p.get("total_bytes_estimate")
        state.speed, state.eta = p.get("speed"), p.get("eta")
        if p.get("status") == "finished":
            finished_bytes[0] += int(total or downloaded)
            state.downloaded = finished_bytes[0]
        else:
            state.downloaded = finished_bytes[0] + downloaded
        overall_total = estimated_bytes or ((finished_bytes[0] + int(total)) if total else None)
        state.total = int(overall_total) if overall_total else None
        frac = min(0.98, state.downloaded / state.total) if state.total else min(0.95, (state.stream - 1) / state.streams)
        on_progress(frac, state)

    result = proc.run(args, timeout_s=timeout_s, is_cancelled=is_cancelled, on_stdout=on_line, stall_s=stall_s)
    if result.returncode != 0:
        raise classify(result.stderr)
    path = Path(final[-1]) if final else next((p for p in sorted(out_dir.glob("source.*")) if p.suffix in (".mp4", ".mkv", ".webm", ".mov")), None)
    if path is None or not path.exists() or path.stat().st_size == 0:
        raise YouTubeError("The download finished but no video file was produced.", code="DOWNLOAD_FAILED", retryable=True, http_status=502)
    return path


def ytdlp_version(cmd: list[str] | None) -> str | None:
    try:
        out = subprocess.run([*(cmd or [sys.executable, "-m", "yt_dlp"]), "--version"], capture_output=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return out.stdout.decode().strip() or None if out.returncode == 0 else None
