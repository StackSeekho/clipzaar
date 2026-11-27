"""Live source adapters: validation and FFmpeg input resolution, one class per source type.

    youtube      a YouTube watch/live URL that is live right now; resolved to its HLS
                 manifest with yt-dlp (re-resolved on every reconnect, manifests expire)
    hls          http(s) HLS playlists (.m3u8) or other http live streams FFmpeg can read
    rtmp         rtmp:// or rtmps:// pull from a server you control
    rtmp_listen  local ingest: ClipForge listens on 127.0.0.1 and OBS/FFmpeg pushes to it

Adding a source = subclass LiveSource and register it in SOURCES.
"""

from __future__ import annotations

import json
import re
import secrets
import socket
import subprocess
import urllib.request
from dataclasses import dataclass, field
from typing import Any, ClassVar
from urllib.parse import urljoin, urlparse

from clipforge.config import Settings
from clipforge.core import proc
from clipforge.core.errors import ClipForgeError, InvalidInput
from clipforge.core.netguard import check_public_host
from clipforge.media import youtube


class SourceError(ClipForgeError):
    http_status = 422


class SourceEnded(Exception):
    """The live event is over; finish the recording normally."""


@dataclass
class SourceCheck:
    ok: bool
    source_type: str
    url: str  # normalized
    title: str | None = None
    channel: str | None = None
    is_live: bool | None = None
    video: dict[str, Any] | None = None
    audio: dict[str, Any] | None = None
    warnings: list[str] = field(default_factory=list)


@dataclass
class ResolvedInput:
    args: list[str]  # ffmpeg input options + "-i" + url (one or more inputs)
    description: str
    maps: list[str] = field(default_factory=lambda: ["0:v:0?", "0:a:0?"])  # which streams to record


# Options for network inputs: fail fast on dead sockets, reconnect transparently on blips.
HTTP_INPUT_OPTS = ["-rw_timeout", "15000000", "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_on_network_error", "1", "-reconnect_delay_max", "5"]


class LiveSource:
    type: ClassVar[str]
    label: ClassVar[str]

    def __init__(self, settings: Settings):
        self.s = settings

    def normalize(self, url: str) -> str:
        raise NotImplementedError

    def validate(self, url: str) -> SourceCheck:
        raise NotImplementedError

    def resolve(self, url: str, *, stream_key: str | None = None, port: int | None = None) -> ResolvedInput:
        raise NotImplementedError

    def has_ended(self, url: str) -> bool:
        """Called when FFmpeg exits on its own: is the event over (vs. a network drop)?"""
        return False

    def ended_on_clean_exit(self) -> bool:
        """Whether FFmpeg exiting with code 0 means the stream ended (finite playlists)."""
        return True

    # helpers
    def probe_input(self, args: list[str]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        """ffprobe a live input: confirms there's media and reads codecs/resolution."""
        cmd = [self.s.ffprobe_bin, "-v", "error", "-hide_banner", "-print_format", "json", "-show_streams", "-show_format", *args]
        lines: list[str] = []
        try:
            out = proc.run(cmd, timeout_s=self.s.live_probe_timeout_s, on_stdout=lines.append)
        except ClipForgeError as e:
            raise SourceError("The stream didn't respond in time. Is it live and reachable?", code="SOURCE_UNREACHABLE", retryable=True) from e
        if out.returncode != 0:
            msg = out.stderr.strip().splitlines()[-1:] or ["unknown error"]
            low = msg[0].lower()
            if "403" in low or "401" in low or "forbidden" in low or "unauthorized" in low:
                raise SourceError("The stream refused the connection (403/401). It may need a login or a token ClipForge doesn't have.", code="SOURCE_FORBIDDEN")
            if "404" in low or "not found" in low:
                raise SourceError("Nothing is streaming at that address (404).", code="SOURCE_NOT_FOUND")
            if "invalid data" in low:
                raise SourceError("That address doesn't serve a video stream FFmpeg can read.", code="NOT_A_STREAM")
            raise SourceError(f"Couldn't open the stream: {msg[0][:200]}", code="SOURCE_UNREACHABLE", retryable=True, details={"ffprobe": msg[0][:500]})
        data = json.loads("\n".join(lines) or "{}")
        streams = data.get("streams") or []
        v = next((x for x in streams if x.get("codec_type") == "video"), None)
        a = next((x for x in streams if x.get("codec_type") == "audio"), None)
        if v is None:
            raise SourceError("The stream has no video track.", code="NO_VIDEO_STREAM")
        video = {"codec": v.get("codec_name"), "width": v.get("width"), "height": v.get("height"), "fps": _rate(v.get("avg_frame_rate") or v.get("r_frame_rate"))}
        audio = {"codec": a.get("codec_name"), "channels": a.get("channels"), "sampleRate": int(a.get("sample_rate") or 0)} if a else None
        return video, audio


def playlist_ended(url: str, depth: int = 0) -> bool:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "ClipForge/0.4 (+local)"})
        with urllib.request.urlopen(req, timeout=8, context=youtube._ssl_context()) as resp:  # noqa: S310 - host validated by caller
            text = resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")
    except (OSError, ValueError):
        return False
    if "#EXT-X-ENDLIST" in text:
        return True
    if "#EXT-X-STREAM-INF" in text and depth == 0:
        # Master playlist: the variants decide.
        lines = [ln.strip() for ln in text.splitlines()]
        for i, ln in enumerate(lines):
            if ln.startswith("#EXT-X-STREAM-INF") and i + 1 < len(lines) and lines[i + 1] and not lines[i + 1].startswith("#"):
                return playlist_ended(urljoin(url, lines[i + 1]), depth + 1)
    return False


def _rate(r: str | None) -> float | None:
    try:
        n, d = (r or "0/0").split("/")
        return round(int(n) / int(d), 3) if int(d) else None
    except ValueError:
        return None


class HlsSource(LiveSource):
    type, label = "hls", "HLS / HTTP stream"

    def normalize(self, url: str) -> str:
        u = urlparse(url.strip())
        if u.scheme not in ("http", "https") or not u.hostname:
            raise InvalidInput("Use an http(s) stream URL, e.g. https://example.com/live/index.m3u8.", code="INVALID_URL")
        return url.strip()

    def validate(self, url: str) -> SourceCheck:
        url = self.normalize(url)
        check_public_host(url, allow_private=self.s.live_allow_private_network)
        video, audio = self.probe_input([*HTTP_INPUT_OPTS[:2], "-i", url])
        warnings = [] if audio else ["NO_AUDIO: The stream has no audio track."]
        return SourceCheck(True, self.type, url, title=urlparse(url).hostname, is_live=True, video=video, audio=audio, warnings=warnings)

    def resolve(self, url: str, **_: Any) -> ResolvedInput:
        check_public_host(url, allow_private=self.s.live_allow_private_network)
        return ResolvedInput([*HTTP_INPUT_OPTS, "-live_start_index", "-1", "-i", url], urlparse(url).hostname or url)

    def ended_on_clean_exit(self) -> bool:
        # FFmpeg also exits 0 when the server disappears mid-stream, so check the playlist instead.
        return False

    def has_ended(self, url: str) -> bool:
        """An HLS stream is over when its playlist carries #EXT-X-ENDLIST. Unreachable = not over."""
        return playlist_ended(url)


class RtmpSource(LiveSource):
    type, label = "rtmp", "RTMP pull"

    def normalize(self, url: str) -> str:
        u = urlparse(url.strip())
        if u.scheme not in ("rtmp", "rtmps") or not u.hostname:
            raise InvalidInput("Use an rtmp:// or rtmps:// URL.", code="INVALID_URL")
        return url.strip()

    def validate(self, url: str) -> SourceCheck:
        url = self.normalize(url)
        check_public_host(url, allow_private=self.s.live_allow_private_network)
        video, audio = self.probe_input(["-rw_timeout", "15000000", "-i", url])
        return SourceCheck(True, self.type, _redact(url), title=urlparse(url).hostname, is_live=True, video=video, audio=audio)

    def resolve(self, url: str, **_: Any) -> ResolvedInput:
        check_public_host(url, allow_private=self.s.live_allow_private_network)
        return ResolvedInput(["-rw_timeout", "15000000", "-i", url], urlparse(url).hostname or "rtmp")

    def ended_on_clean_exit(self) -> bool:
        return False  # an RTMP server closing the connection may be a publisher restart


class RtmpListenSource(LiveSource):
    """ClipForge acts as the RTMP server on loopback; OBS/FFmpeg publishes to it."""

    type, label = "rtmp_listen", "Local RTMP ingest (OBS)"

    def normalize(self, url: str) -> str:
        return ""

    def validate(self, url: str) -> SourceCheck:
        port = free_port(self.s)
        return SourceCheck(True, self.type, "", title="Local RTMP ingest", is_live=None, warnings=[f"PORT: rtmp://{self.s.live_rtmp_host}:{port}/live will be available."])

    def resolve(self, url: str, *, stream_key: str | None = None, port: int | None = None) -> ResolvedInput:
        assert stream_key and port
        listen = f"rtmp://{self.s.live_rtmp_host}:{port}/live/{stream_key}"
        return ResolvedInput(["-listen", "1", "-timeout", str(self.s.live_rtmp_listen_timeout_s), "-i", listen], f"rtmp://{self.s.live_rtmp_host}:{port}/live")

    def ended_on_clean_exit(self) -> bool:
        return False  # the publisher stopped; OBS may reconnect, so keep listening until stopped


class YouTubeLiveSource(LiveSource):
    type, label = "youtube", "YouTube live"

    def _cmd(self) -> list[str]:
        return youtube.base_command(self.s.ytdlp_cmd, self.s.ytdlp_js_runtime, self.s.ffmpeg_bin)

    def normalize(self, url: str) -> str:
        return youtube.parse_url(url)[1]

    def validate(self, url: str) -> SourceCheck:
        info = youtube.inspect(url, cmd=self._cmd(), timeout_s=self.s.youtube_inspect_timeout_s, max_duration_s=10**9, live=True)
        if info.live_status != "is_live":
            msgs = {
                "is_upcoming": ("SOURCE_UPCOMING", "This stream hasn't started yet. Start recording once it's live."),
                "was_live": ("NOT_LIVE", "This stream has ended. Import it from the YouTube page instead — the full recording is available."),
                "post_live": ("NOT_LIVE", "This stream just ended. Import it from the YouTube page once YouTube finishes processing it."),
                "not_live": ("NOT_LIVE", "This is a regular video, not a live stream. Import it from the YouTube page instead."),
            }
            code, message = msgs.get(info.live_status, ("NOT_LIVE", "This video isn't live right now."))
            raise SourceError(message, code=code)
        if not info.eligible and info.ineligible_code not in ("SOURCE_IS_LIVE", "MEDIA_TOO_LONG"):
            raise SourceError(info.ineligible_message or "This stream can't be recorded.", code=info.ineligible_code or "NOT_ELIGIBLE")
        return SourceCheck(True, self.type, info.url, title=info.title, channel=info.channel, is_live=True, video={"width": info.width, "height": info.height, "fps": info.fps}, audio=None)

    def resolve(self, url: str, **_: Any) -> ResolvedInput:
        """Ask yt-dlp for the current HLS manifest of the live stream (≤1080p, muxed A/V)."""
        _, canonical = youtube.parse_url(url)
        args = [*self._cmd(), "-g", "-f", youtube.LIVE_FORMAT, "--", canonical]
        try:
            out = proc.run(args, timeout_s=self.s.youtube_inspect_timeout_s)
        except ClipForgeError as e:
            raise SourceError("YouTube didn't respond in time.", code="NETWORK_ERROR", retryable=True) from e
        if out.returncode != 0:
            err = youtube.classify(out.stderr)
            if re.search(r"live event (has )?ended|not currently live|stream has ended", out.stderr.lower()):
                raise SourceEnded()
            raise err
        manifests = [line.strip() for line in out.stdout_tail if line.strip().startswith("http")]
        if not manifests:
            raise SourceError("yt-dlp returned no stream address.", code="DOWNLOAD_FAILED", retryable=True)
        live_opts = [*HTTP_INPUT_OPTS, "-live_start_index", "-1"]
        if len(manifests) >= 2:
            # Separate video and audio HLS playlists: record both inputs together.
            return ResolvedInput([*live_opts, "-i", manifests[0], *live_opts, "-i", manifests[1]], "YouTube live", maps=["0:v:0", "1:a:0"])
        return ResolvedInput([*live_opts, "-i", manifests[0]], "YouTube live")

    def has_ended(self, url: str) -> bool:
        try:
            info = youtube.inspect(url, cmd=self._cmd(), timeout_s=self.s.youtube_inspect_timeout_s, max_duration_s=10**9, live=True)
        except ClipForgeError:
            return False  # can't tell (network) → keep trying to reconnect
        return info.live_status != "is_live"

    def ended_on_clean_exit(self) -> bool:
        return False  # verify with has_ended() instead


SOURCES: dict[str, type[LiveSource]] = {cls.type: cls for cls in (YouTubeLiveSource, HlsSource, RtmpSource, RtmpListenSource)}


def get_source(source_type: str, settings: Settings) -> LiveSource:
    cls = SOURCES.get(source_type)
    if cls is None:
        raise InvalidInput(f"Unknown live source type “{source_type}”. Use one of: {', '.join(SOURCES)}.", code="INVALID_SOURCE_TYPE")
    return cls(settings)


def detect_type(url: str) -> str:
    u = urlparse(url.strip())
    if (u.hostname or "").lower() in youtube.YOUTUBE_HOSTS:
        return "youtube"
    if u.scheme in ("rtmp", "rtmps"):
        return "rtmp"
    return "hls"


def free_port(settings: Settings, taken: set[int] | None = None) -> int:
    for port in settings.live_rtmp_ports:
        if taken and port in taken:
            continue
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind((settings.live_rtmp_host, port))
                return port
            except OSError:
                continue
    raise SourceError("All local RTMP ingest ports are in use. Stop another local-ingest recording first.", code="NO_FREE_PORT")


def new_stream_key() -> str:
    return secrets.token_urlsafe(12).replace("-", "x").replace("_", "y")


def _redact(url: str) -> str:
    """Hide anything after the app name in RTMP URLs (usually a secret stream key)."""
    u = urlparse(url)
    parts = u.path.strip("/").split("/")
    if len(parts) >= 2:
        return f"{u.scheme}://{u.netloc}/{parts[0]}/••••"
    return url


def ffmpeg_supports_rtmp_listen(ffmpeg_bin: str) -> bool:
    try:
        out = subprocess.run([ffmpeg_bin, "-hide_banner", "-protocols"], capture_output=True, timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return b"rtmp" in out.stdout
