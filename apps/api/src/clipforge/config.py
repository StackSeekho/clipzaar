"""Runtime configuration (env vars prefixed CLIPFORGE_, or apps/api/.env)."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Any

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

GB = 1024**3


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="CLIPFORGE_", env_file=".env", extra="ignore")

    # Locations
    home: Path = Field(default=Path("~/Library/Application Support/ClipForge"), description="Library root")
    export_dir: Path = Path("~/Movies/ClipForge")

    # HTTP
    api_host: str = "127.0.0.1"
    api_port: int = 8000
    web_origins: list[str] = ["http://localhost:3000", "http://127.0.0.1:3000"]
    require_client_header: bool = True

    # Uploads & validation
    max_upload_bytes: int = 20 * GB
    max_files_per_request: int = 20
    max_duration_s: int = 6 * 3600
    min_duration_s: float = 1.0
    max_dimension: int = 8192
    allowed_extensions: list[str] = [".mp4", ".mov", ".m4v", ".mkv", ".webm", ".ts", ".mts", ".avi"]
    upload_ttl_s: int = 24 * 3600  # unclaimed uploads are deleted after this

    # Disk guards
    min_free_bytes: int = 2 * GB  # hard floor: uploads are refused below this
    warn_free_bytes: int = 10 * GB  # health check warns below this

    # Tools
    ffmpeg_bin: str = "ffmpeg"
    ffprobe_bin: str = "ffprobe"
    probe_timeout_s: int = 60

    # YouTube (yt-dlp). Command defaults to this venv's `python -m yt_dlp`.
    ytdlp_cmd: list[str] | None = None
    ytdlp_js_runtime: str | None = "auto"  # auto → deno if installed; or "deno:/path", "node:/path", "none"
    youtube_inspect_timeout_s: int = 60
    youtube_download_timeout_s: int = 6 * 3600
    youtube_stall_s: int = 120  # kill and retry a download that makes no progress for this long
    youtube_inspect_cache_s: int = 900

    # Live recording (Phase 4A)
    live_max_concurrent: int = 2  # dedicated worker slots, so recordings never block processing
    live_segment_s: int = 10
    live_max_duration_s: int = 6 * 3600
    live_stall_s: int = 30  # no new media for this long → reconnect
    live_reconnect_window_s: int = 300  # give up after this long without receiving data
    live_backoff_cap_s: int = 30
    live_probe_timeout_s: int = 20
    live_allow_private_network: bool = False  # allow stream URLs on localhost / LAN (e.g. an OBS box)
    live_rtmp_host: str = "127.0.0.1"  # local RTMP ingest only ever binds to loopback
    live_rtmp_ports: list[int] = [1935, 1936, 1937, 1938, 1939, 1940, 1941, 1942]
    live_rtmp_listen_timeout_s: int = 600
    live_keep_segments: bool = False  # delete segments once the final MP4 is written

    # Live AI clip detection (Phase 4B) — can be switched off independently of recording
    live_ai_enabled: bool = True
    live_ai_max_concurrent: int = 1  # dedicated slots: transcription is CPU/RAM heavy
    models_path: Path | None = None  # local AI models (default: <library>/models); downloaded once
    whisper_model: str = "base"  # tiny | base | small | medium | large-v3-turbo
    whisper_device: str = "cpu"  # cpu | mps (experimental on Apple Silicon) | auto
    whisper_compute_type: str = "int8"
    whisper_threads: int = 4
    whisper_unload_idle_s: int = 300  # free the model's RAM when no live session needs it
    live_ai_chunk_s: int = 30  # transcribe in 30 s chunks …
    live_ai_chunk_overlap_s: int = 4  # … overlapping so words at the edges aren't cut
    live_ai_analysis_window_s: int = 240  # transcript window scored on each detection pass
    live_ai_max_lag_s: int = 300  # further behind than this → skip ahead to stay near live
    live_ai_min_score: float = 55.0
    ollama_url: str = "http://127.0.0.1:11434"  # optional local LLM re-ranking; skipped if unreachable
    ollama_model: str = "qwen2.5:3b-instruct"
    live_ai_defaults: dict[str, Any] = {
        "minClipS": 15,
        "maxClipS": 60,
        "detectionIntervalS": 60,
        "maxCandidates": 10,
        "autoRender": False,
        "bufferS": 1800,
        "aspect": "9:16",
    }

    # Jobs
    embedded_worker: bool = True
    worker_concurrency: int = 2
    lease_s: int = 60
    heartbeat_s: int = 10
    poll_interval_s: float = 0.5
    job_max_attempts: int = 3
    retry_base_s: float = 5.0
    retry_cap_s: float = 300.0
    gc_interval_s: int = 60

    # Thumbnails
    thumbnail_count: int = 8
    thumbnail_width: int = 480
    poster_width: int = 1280

    # Daily limits shown by /api/usage (enforced from Phase 3 on)
    limit_source_minutes: int = 400
    limit_jobs_started: int = 25
    limit_clips_rendered: int = 60
    limit_live_minutes: int = 180

    @property
    def root(self) -> Path:
        return self.home.expanduser().resolve()

    @property
    def models_dir(self) -> Path:
        return self.models_path or self.root / "models"

    @property
    def db_path(self) -> Path:
        return self.root / "db" / "clipforge.db"


@lru_cache
def get_settings() -> Settings:
    return Settings()
