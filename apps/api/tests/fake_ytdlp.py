"""Stand-in for `python -m yt_dlp` in tests. Behaviour is chosen by the video id and
mirrors real yt-dlp output: metadata JSON, CFPROGRESS lines, CFFILE line, and the
same ERROR messages YouTube produces. Env: FAKE_YTDLP_SOURCE (file to "download"),
FAKE_YTDLP_DELAY (seconds between progress lines)."""

from __future__ import annotations

import json
import os
import re
import shutil
import sys
import time
from pathlib import Path

ERRORS = {
    "privateVid1": "ERROR: [youtube] privateVid1: Private video. Sign in if you've been granted access to this video",
    "membersOnly": "ERROR: [youtube] membersOnly: Join this channel to get access to members-only content like this video, and other exclusive perks.",
    "ageGated001": "ERROR: [youtube] ageGated001: Sign in to confirm your age. This video may be inappropriate for some users.",
    "unavailabl1": "ERROR: [youtube] unavailabl1: Video unavailable. This video has been removed by the uploader",
    "networkErr1": "ERROR: [youtube] networkErr1: Unable to download webpage: <urlopen error [Errno 8] nodename nor servname provided, or not known> (caused by URLError)",
    "geoBlocked1": "ERROR: [youtube] geoBlocked1: The uploader has not made this video available in your country",
    "botCheck001": "ERROR: [youtube] botCheck001: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.",
}


def info(vid: str) -> dict:
    base = {
        "id": vid,
        "title": f"Fake video {vid}",
        "channel": "Fake Channel",
        "channel_url": "https://www.youtube.com/@fake",
        "duration": 4,
        "upload_date": "20070101",
        "live_status": "not_live",
        "availability": "public",
        "age_limit": 0,
        "view_count": 1234,
        "chapters": [{"title": "a"}, {"title": "b"}],
        "description": "A test video",
        "thumbnails": [],
        "height": 720,
        "width": 1280,
        "fps": 30,
        "requested_formats": [{"format_id": "136", "filesize": 2_000_000, "height": 720, "width": 1280}, {"format_id": "140", "filesize": 800_000}],
    }
    if vid == "liveStream1":
        base.update(live_status="is_live", duration=None)
    elif vid == "upcoming001":
        base.update(live_status="is_upcoming", duration=None)
    elif vid == "recordedLv1":
        base.update(live_status="was_live", duration=7200)
    elif vid == "postLive001":
        base.update(live_status="post_live")
    elif vid == "drmVideo001":
        base["requested_formats"][0]["has_drm"] = True
    elif vid == "tooLong0001":
        base.update(duration=10 * 3600)
    elif vid == "premiumOnly":
        base.update(availability="premium_only")
    return base


def main(argv: list[str]) -> int:
    if "--version" in argv:
        print("2099.01.01-fake")
        return 0
    url = argv[-1]
    vid = re.search(r"v=([\w-]{11})", url).group(1)  # type: ignore[union-attr]
    if vid in ERRORS:
        print(ERRORS[vid], file=sys.stderr)
        return 1
    if "-g" in argv:  # resolve a live stream's manifest URL
        if vid == "liveStream1":
            print(os.environ.get("FAKE_YTDLP_LIVE_URL", "http://127.0.0.1:9/none.m3u8"))
            if os.environ.get("FAKE_YTDLP_LIVE_AUDIO_URL"):  # YouTube-style separate audio playlist
                print(os.environ["FAKE_YTDLP_LIVE_AUDIO_URL"])
            return 0
        print(f"ERROR: [youtube] {vid}: This live event has ended.", file=sys.stderr)
        return 1
    if "--dump-single-json" in argv:
        print(json.dumps(info(vid)))
        return 0

    out_tpl = argv[argv.index("-o") + 1]
    out_dir = Path(out_tpl).parent
    out_dir.mkdir(parents=True, exist_ok=True)
    part = out_dir / "source.f136.mp4.part"
    delay = float(os.environ.get("FAKE_YTDLP_DELAY", "0.02"))
    src = Path(os.environ["FAKE_YTDLP_SOURCE"])
    size = src.stat().st_size

    if vid == "dlFails0001":
        print("ERROR: unable to download video data: HTTP Error 403: Forbidden", file=sys.stderr)
        return 1
    resumed = part.exists()
    if resumed:
        (out_dir / "resumed.marker").write_text("yes")
    steps = 200 if vid == "slowVideo01" else 5
    for i in range(1, steps + 1):
        done = int(size * i / steps)
        print("CFPROGRESS " + json.dumps({"status": "downloading", "downloaded_bytes": done, "total_bytes": size, "speed": 1_000_000, "eta": steps - i, "filename": str(part)}), flush=True)
        part.write_bytes(b"x" * min(done, 1000))
        if vid == "flakyNet001" and not resumed and i == 3:
            print("ERROR: unable to download video data: <urlopen error [Errno 54] Connection reset by peer>", file=sys.stderr)
            return 1
        time.sleep(delay)
    print("CFPROGRESS " + json.dumps({"status": "finished", "downloaded_bytes": size, "total_bytes": size, "filename": str(part)}), flush=True)
    print('[Merger] Merging formats into "source.mp4"', flush=True)
    final = out_dir / "source.mp4"
    shutil.copyfile(src, final)
    part.unlink(missing_ok=True)
    print(f"CFFILE {final}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
