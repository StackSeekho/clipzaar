"""ffprobe metadata extraction and validation.

`probe()` returns a normalised MediaInfo: display resolution (rotation applied), fps
(with VFR detection), duration, video/audio stream details. `validate()` turns it into
either a list of warnings or an UnsupportedMedia error.
"""

from __future__ import annotations

import json
import subprocess
from dataclasses import asdict, dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any

from clipforge.core.errors import ToolFailed, ToolMissing, UnsupportedMedia

# ffprobe format_name values (comma separated) we accept.
ALLOWED_CONTAINERS = {"mov", "mp4", "m4a", "3gp", "3g2", "mj2", "matroska", "webm", "mpegts", "avi"}
ALLOWED_VIDEO_CODECS = {"h264", "hevc", "vp8", "vp9", "av1", "prores", "mpeg4", "mpeg2video", "mjpeg", "dnxhd"}

# First bytes of supported containers, checked before ffprobe ever runs.
_MAGIC = (
    (4, b"ftyp"),  # MP4 / MOV / M4V (ISO BMFF)
    (4, b"moov"),
    (4, b"mdat"),
    (4, b"wide"),
    (4, b"free"),
    (0, b"\x1a\x45\xdf\xa3"),  # Matroska / WebM (EBML)
    (0, b"RIFF"),  # AVI
)


def sniff_container(head: bytes) -> bool:
    """Cheap signature check on the first bytes of a file."""
    if any(head[off : off + len(sig)] == sig for off, sig in _MAGIC):
        return True
    # MPEG-TS: 0x47 sync byte every 188 bytes (or 192 for M2TS)
    for stride, start in ((188, 0), (192, 4)):
        if len(head) >= start + stride * 3 and all(head[start + i * stride] == 0x47 for i in range(3)):
            return True
    return False


@dataclass
class VideoStream:
    index: int
    codec: str
    profile: str | None
    pix_fmt: str | None
    coded_width: int
    coded_height: int
    width: int  # display width (rotation applied)
    height: int
    rotation: int
    fps: float
    avg_fps: float
    vfr: bool
    bit_rate: int | None
    color_transfer: str | None
    hdr: bool


@dataclass
class AudioStream:
    index: int
    codec: str
    channels: int
    channel_layout: str | None
    sample_rate: int
    bit_rate: int | None
    language: str | None


@dataclass
class MediaInfo:
    container: str
    format_long_name: str | None
    duration_ms: int
    size_bytes: int
    bit_rate: int | None
    video: VideoStream
    audio: list[AudioStream] = field(default_factory=list)
    has_audio: bool = False
    title: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _rate(value: str | None) -> float:
    if not value or value in ("0/0", "0"):
        return 0.0
    try:
        return float(Fraction(value))
    except (ValueError, ZeroDivisionError):
        return 0.0


def _int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _rotation(stream: dict[str, Any]) -> int:
    for sd in stream.get("side_data_list", []) or []:
        if "rotation" in sd:
            return int(round(float(sd["rotation"]))) % 360
    rotate = (stream.get("tags") or {}).get("rotate")
    return int(rotate) % 360 if rotate else 0


def run_ffprobe(path: Path, ffprobe_bin: str = "ffprobe", timeout_s: int = 60) -> dict[str, Any]:
    args = [ffprobe_bin, "-v", "error", "-hide_banner", "-print_format", "json", "-show_format", "-show_streams", "--", str(path)]
    try:
        proc = subprocess.run(args, capture_output=True, timeout=timeout_s, check=False)
    except FileNotFoundError as e:
        raise ToolMissing("ffprobe was not found. Install FFmpeg with `brew install ffmpeg`.", code="TOOL_MISSING") from e
    except subprocess.TimeoutExpired as e:
        raise ToolFailed("ffprobe timed out reading the file.", code="PROBE_TIMEOUT") from e
    if proc.returncode != 0:
        stderr = proc.stderr.decode(errors="replace").strip().splitlines()[-3:]
        raise UnsupportedMedia(
            "This file couldn't be read as a video. It may be corrupt or in an unsupported format.",
            code="MEDIA_CORRUPT",
            details={"ffprobe": " ".join(stderr)[:500]},
        )
    try:
        return json.loads(proc.stdout or b"{}")
    except json.JSONDecodeError as e:
        raise ToolFailed("ffprobe returned unreadable output.") from e


def parse_probe(data: dict[str, Any], size_bytes: int) -> MediaInfo:
    fmt = data.get("format") or {}
    streams = data.get("streams") or []
    container = (fmt.get("format_name") or "unknown").lower()

    vstreams = [s for s in streams if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")]
    if not vstreams:
        has_audio_only = any(s.get("codec_type") == "audio" for s in streams)
        raise UnsupportedMedia(
            "This file has no video track." + (" It looks like an audio-only file." if has_audio_only else ""),
            code="NO_VIDEO_STREAM",
        )
    v = max(vstreams, key=lambda s: (s.get("width") or 0) * (s.get("height") or 0))
    rotation = _rotation(v)
    cw, ch = int(v.get("width") or 0), int(v.get("height") or 0)
    w, h = (ch, cw) if rotation in (90, 270) else (cw, ch)
    r_fps, avg_fps = _rate(v.get("r_frame_rate")), _rate(v.get("avg_frame_rate"))
    fps = avg_fps or r_fps
    vfr = bool(r_fps and avg_fps and abs(r_fps - avg_fps) / r_fps > 0.02)
    transfer = v.get("color_transfer")

    video = VideoStream(
        index=int(v.get("index", 0)),
        codec=(v.get("codec_name") or "unknown").lower(),
        profile=v.get("profile"),
        pix_fmt=v.get("pix_fmt"),
        coded_width=cw,
        coded_height=ch,
        width=w,
        height=h,
        rotation=rotation,
        fps=round(fps, 3),
        avg_fps=round(avg_fps, 3),
        vfr=vfr,
        bit_rate=_int(v.get("bit_rate")),
        color_transfer=transfer,
        hdr=transfer in ("smpte2084", "arib-std-b67"),
    )

    audio = [
        AudioStream(
            index=int(a.get("index", 0)),
            codec=(a.get("codec_name") or "unknown").lower(),
            channels=int(a.get("channels") or 0),
            channel_layout=a.get("channel_layout"),
            sample_rate=int(a.get("sample_rate") or 0),
            bit_rate=_int(a.get("bit_rate")),
            language=(a.get("tags") or {}).get("language"),
        )
        for a in streams
        if a.get("codec_type") == "audio"
    ]

    duration_s = float(fmt.get("duration") or v.get("duration") or 0)
    return MediaInfo(
        container=container,
        format_long_name=fmt.get("format_long_name"),
        duration_ms=int(round(duration_s * 1000)),
        size_bytes=size_bytes,
        bit_rate=_int(fmt.get("bit_rate")),
        video=video,
        audio=audio,
        has_audio=bool(audio),
        title=(fmt.get("tags") or {}).get("title"),
    )


def validate(info: MediaInfo, *, min_duration_s: float, max_duration_s: int, max_dimension: int) -> list[str]:
    """Raise UnsupportedMedia for unusable files; return human-readable warnings otherwise."""
    containers = set(info.container.split(","))
    if not containers & ALLOWED_CONTAINERS:
        raise UnsupportedMedia(f"The {info.container} container isn't supported. Use MP4, MOV, MKV, WebM, TS or AVI.", code="UNSUPPORTED_CONTAINER")
    if info.video.codec not in ALLOWED_VIDEO_CODECS:
        raise UnsupportedMedia(f"The {info.video.codec} video codec isn't supported.", code="UNSUPPORTED_CODEC", details={"codec": info.video.codec})
    if info.video.width <= 0 or info.video.height <= 0:
        raise UnsupportedMedia("The video has no readable frame size.", code="MEDIA_CORRUPT")
    if max(info.video.width, info.video.height) > max_dimension:
        raise UnsupportedMedia(f"{info.video.width}×{info.video.height} is larger than the {max_dimension}px limit.", code="RESOLUTION_TOO_LARGE")
    if info.duration_ms < min_duration_s * 1000:
        raise UnsupportedMedia(f"The video is shorter than {min_duration_s:g} second(s).", code="MEDIA_TOO_SHORT")
    if info.duration_ms > max_duration_s * 1000:
        raise UnsupportedMedia(f"The video is longer than the {max_duration_s // 3600}-hour limit.", code="MEDIA_TOO_LONG")

    warnings: list[str] = []
    if not info.has_audio:
        warnings.append("NO_AUDIO: No audio track — transcription and AI clip detection won't be possible.")
    if info.video.vfr:
        warnings.append("VFR: Variable frame rate detected; it is normalised to a constant rate when rendering.")
    if info.video.hdr:
        warnings.append("HDR: HDR video detected; clips are tone-mapped to SDR when rendering.")
    if len(info.audio) > 1:
        warnings.append(f"MULTI_AUDIO: {len(info.audio)} audio tracks found; the first one is used.")
    return warnings


def probe(path: Path, *, ffprobe_bin: str = "ffprobe", timeout_s: int = 60) -> MediaInfo:
    data = run_ffprobe(path, ffprobe_bin, timeout_s)
    return parse_probe(data, path.stat().st_size)
