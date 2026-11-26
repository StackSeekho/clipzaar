"""Metadata extraction and validation against real files."""

from __future__ import annotations

from pathlib import Path

import pytest

from clipforge.core.errors import UnsupportedMedia
from clipforge.media.ffmpeg import poster_time, thumbnail_times
from clipforge.media.probe import parse_probe, probe, sniff_container, validate

LIMITS = dict(min_duration_s=1.0, max_duration_s=6 * 3600, max_dimension=8192)


def test_landscape_with_audio(media: dict[str, Path]) -> None:
    info = probe(media["talk"])
    assert (info.video.width, info.video.height) == (1280, 720)
    assert info.video.fps == pytest.approx(30, abs=0.01)
    assert 3900 <= info.duration_ms <= 4200
    assert info.has_audio and info.audio[0].codec == "aac" and info.audio[0].sample_rate > 0
    assert info.video.codec == "h264" and not info.video.vfr
    assert validate(info, **LIMITS) == []


def test_vertical_without_audio_warns(media: dict[str, Path]) -> None:
    info = probe(media["vertical"])
    assert (info.video.width, info.video.height) == (720, 1280)
    assert info.video.fps == pytest.approx(25, abs=0.01)
    assert not info.has_audio and info.audio == []
    warnings = validate(info, **LIMITS)
    assert any(w.startswith("NO_AUDIO") for w in warnings)


def test_rotation_metadata_swaps_display_size(media: dict[str, Path]) -> None:
    info = probe(media["rotated"])
    assert info.video.rotation in (90, 270)
    assert (info.video.coded_width, info.video.coded_height) == (1280, 720)
    assert (info.video.width, info.video.height) == (720, 1280)


def test_fractional_fps_and_matroska(media: dict[str, Path]) -> None:
    info = probe(media["ntsc"])
    assert info.video.fps == pytest.approx(29.97, abs=0.01)
    assert "matroska" in info.container


def test_webm_vp9_opus(media: dict[str, Path]) -> None:
    info = probe(media["webm"])
    assert info.video.codec == "vp9" and info.audio[0].codec == "opus"
    validate(info, **LIMITS)


def test_audio_only_is_rejected(media: dict[str, Path]) -> None:
    with pytest.raises(UnsupportedMedia) as e:
        probe(media["audio_only"])
    assert e.value.code == "NO_VIDEO_STREAM"


def test_too_short_is_rejected(media: dict[str, Path]) -> None:
    with pytest.raises(UnsupportedMedia) as e:
        validate(probe(media["short"]), **LIMITS)
    assert e.value.code == "MEDIA_TOO_SHORT"


@pytest.mark.parametrize("key", ["corrupt", "fake_header"])
def test_unreadable_files(media: dict[str, Path], key: str) -> None:
    with pytest.raises(UnsupportedMedia):
        probe(media[key])


def test_sniff_container(media: dict[str, Path]) -> None:
    for key in ("talk", "vertical", "ntsc", "webm"):
        assert sniff_container(media[key].read_bytes()[:4096]), key
    assert not sniff_container(media["text"].read_bytes()[:4096])
    assert not sniff_container(b"\x89PNG\r\n\x1a\n" + b"\0" * 100)


def test_vfr_and_hdr_detection_from_probe_json() -> None:
    data = {
        "format": {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "12.5"},
        "streams": [
            {"index": 0, "codec_type": "video", "codec_name": "hevc", "width": 3840, "height": 2160, "r_frame_rate": "60/1", "avg_frame_rate": "5000/101", "color_transfer": "smpte2084"},
            {"index": 1, "codec_type": "audio", "codec_name": "aac", "channels": 2, "sample_rate": "48000"},
            {"index": 2, "codec_type": "audio", "codec_name": "ac3", "channels": 6, "sample_rate": "48000"},
            {"index": 3, "codec_type": "video", "codec_name": "mjpeg", "width": 300, "height": 300, "disposition": {"attached_pic": 1}},
        ],
    }
    info = parse_probe(data, 10)
    assert info.video.codec == "hevc" and info.video.vfr and info.video.hdr
    assert info.duration_ms == 12500 and len(info.audio) == 2
    codes = {w.split(":")[0] for w in validate(info, **LIMITS)}
    assert codes == {"VFR", "HDR", "MULTI_AUDIO"}


def test_resolution_limit() -> None:
    data = {
        "format": {"format_name": "matroska,webm", "duration": "5"},
        "streams": [{"index": 0, "codec_type": "video", "codec_name": "h264", "width": 10000, "height": 5000, "avg_frame_rate": "30/1"}],
    }
    with pytest.raises(UnsupportedMedia) as e:
        validate(parse_probe(data, 1), **LIMITS)
    assert e.value.code == "RESOLUTION_TOO_LARGE"


def test_thumbnail_times() -> None:
    times = thumbnail_times(100_000, 5)
    assert times[0] == 5000 and times[-1] == 95000 and len(times) == 5
    assert thumbnail_times(10_000, 1) == [5000]
    assert poster_time(2000) == 200
