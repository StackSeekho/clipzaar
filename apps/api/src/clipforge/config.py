"""Runtime configuration (env vars prefixed CLIPFORGE_, or apps/api/.env)."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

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
    def db_path(self) -> Path:
        return self.root / "db" / "clipforge.db"


@lru_cache
def get_settings() -> Settings:
    return Settings()
