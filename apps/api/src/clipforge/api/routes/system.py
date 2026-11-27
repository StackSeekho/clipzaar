from __future__ import annotations

import math
import sqlite3
from datetime import datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from sqlalchemy import select, text

from clipforge import __version__
from clipforge.api import deps
from clipforge.api.schemas import HealthCheckOut, HealthOut
from clipforge.config import Settings
from clipforge.core.util import now_ms
from clipforge.db.models import MediaAsset, Project, Upload
from clipforge.db.models import Worker as WorkerRow
from clipforge.db.session import read_session
from clipforge.media import youtube
from clipforge.media.ffmpeg import tool_version
from clipforge.storage.library import Library

router = APIRouter(tags=["system"])
GB = 1024**3


@router.get("/system/health", response_model=HealthOut, summary="Local tool and service checks (same as `clipforge doctor`)")
def health(settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> HealthOut:
    checks = doctor_checks(settings, lib)
    worst = "error" if any(c.status == "error" for c in checks) else "warn" if any(c.status == "warn" for c in checks) else "ok"
    return HealthOut(status=worst, checks=checks, version=__version__)


def ai_checks(settings: Settings) -> list[HealthCheckOut]:
    """Live AI (Phase 4B): local speech model + optional local LLM. Never downloads anything."""
    from clipforge.live_ai import llm, transcriber

    if not settings.live_ai_enabled:
        return [HealthCheckOut(name="Live AI", status="ok", detail="Turned off (CLIPFORGE_LIVE_AI_ENABLED=false); recording still works.")]
    out = []
    loaded = transcriber.loaded_model()
    if loaded:
        out.append(HealthCheckOut(name="Speech model", status="ok", detail=f"faster-whisper {settings.whisper_model} loaded ({settings.whisper_device}, {settings.whisper_compute_type})"))
    elif transcriber.model_cached(settings):
        out.append(HealthCheckOut(name="Speech model", status="ok", detail=f"faster-whisper {settings.whisper_model} downloaded · loads on first use"))
    else:
        out.append(
            HealthCheckOut(
                name="Speech model",
                status="warn",
                detail=f"faster-whisper {settings.whisper_model} isn't downloaded yet; the first live AI session downloads it once (~{ {'tiny': 75, 'base': 145, 'small': 480}.get(settings.whisper_model, 1500) } MB).",
                hint=f"Pre-fetch: uv run clipforge models pull {settings.whisper_model}",
            )
        )
    if llm.available(settings):
        out.append(HealthCheckOut(name="Local LLM", status="ok", detail=f"Ollama {settings.ollama_model} — re-ranks live clip candidates"))
    else:
        out.append(
            HealthCheckOut(
                name="Local LLM",
                status="ok",
                detail="Optional: not running, so clips are ranked by transcript/audio heuristics only.",
                hint=f"brew install ollama && ollama pull {settings.ollama_model}",
            )
        )
    out.append(HealthCheckOut(name="Caption burn-in", status="ok", detail="Captions are embedded as soft subtitles + SRT (burn-in arrives with the Phase 5 renderer)."))
    return out


def doctor_checks(settings: Settings, lib: Library) -> list[HealthCheckOut]:
    checks: list[HealthCheckOut] = []
    for name, binary in (("FFmpeg", settings.ffmpeg_bin), ("ffprobe", settings.ffprobe_bin)):
        v = tool_version(binary)
        checks.append(
            HealthCheckOut(name=name, status="ok", detail=v.replace(f"{binary} version ", "").split(" Copyright")[0])
            if v
            else HealthCheckOut(name=name, status="error", detail=f"{binary} not found on PATH", hint="brew install ffmpeg")
        )
    yv = youtube.ytdlp_version(settings.ytdlp_cmd)
    checks.append(HealthCheckOut(name="yt-dlp", status="ok", detail=yv) if yv else HealthCheckOut(name="yt-dlp", status="error", detail="yt-dlp is not installed", hint="uv sync"))
    runtime = youtube.detect_js_runtime(settings.ytdlp_js_runtime)
    checks.append(
        HealthCheckOut(name="JS runtime", status="ok", detail=f"{runtime.split(':')[0]} (for YouTube player challenges)")
        if runtime
        else HealthCheckOut(name="JS runtime", status="warn", detail="No deno found — some YouTube videos may fail or offer fewer formats.", hint="brew install deno")
    )
    try:
        with read_session() as s:
            s.execute(text("SELECT 1"))
            cutoff = now_ms() - max(30, settings.heartbeat_s * 3) * 1000
            workers = s.execute(select(WorkerRow).where(WorkerRow.stopped_at.is_(None), WorkerRow.last_seen_at >= cutoff)).scalars().all()
        checks.append(HealthCheckOut(name="Database", status="ok", detail=f"SQLite {sqlite3.sqlite_version} · WAL · {settings.db_path.name}"))
        checks.append(
            HealthCheckOut(name="Job worker", status="ok", detail=f"{len(workers)} worker(s) online · {sum(w.concurrency for w in workers)} slot(s)")
            if workers
            else HealthCheckOut(name="Job worker", status="error", detail="No worker is running, so jobs will stay queued.", hint="uv run clipforge worker")
        )
    except Exception as e:  # noqa: BLE001
        checks.append(HealthCheckOut(name="Database", status="error", detail=f"Database unavailable: {e}"))
    if lib.available():
        free = lib.free_bytes()
        status = "error" if free < settings.min_free_bytes else "warn" if free < settings.warn_free_bytes else "ok"
        checks.append(
            HealthCheckOut(
                name="Disk space", status=status, detail=f"{free / GB:.1f} GB free on the library volume" + ("" if status == "ok" else " — free up space or move the library (CLIPFORGE_HOME)")
            )
        )
        checks.append(HealthCheckOut(name="Library", status="ok", detail=str(lib.root)))
    else:
        checks.append(HealthCheckOut(name="Library", status="error", detail=f"{lib.root} is not available", hint="Mount the drive that holds your ClipForge library"))
    checks.extend(ai_checks(settings))
    return checks


@router.get("/system/storage", summary="Library disk usage by category")
def storage(settings: Annotated[Settings, Depends(deps.settings)], lib: Annotated[Library, Depends(deps.library)]) -> dict[str, Any]:
    with read_session() as s:
        rows = s.execute(select(MediaAsset.kind, MediaAsset.size_bytes).join(Project, Project.id == MediaAsset.project_id).where(Project.purged_at.is_(None))).all()
    by_kind: dict[str, int] = {}
    for kind, size in rows:
        by_kind[kind] = by_kind.get(kind, 0) + size
    categories = [
        {"key": "sources", "label": "Source videos", "bytes": by_kind.get("source", 0)},
        {"key": "artifacts", "label": "Thumbnails", "bytes": by_kind.get("poster", 0) + by_kind.get("thumbnail", 0)},
        {"key": "uploads", "label": "Pending uploads", "bytes": lib.dir_size(lib.uploads)},
        {
            "key": "tmp",
            "label": "Temporary files & partial downloads",
            "bytes": lib.dir_size(lib.tmp) + sum(lib.dir_size(d / "download") for d in lib.projects.iterdir() if d.is_dir()) if lib.projects.exists() else 0,
        },
        {"key": "cache", "label": "Source thumbnails cache", "bytes": lib.dir_size(lib.root / "cache")},
        {"key": "database", "label": "Database", "bytes": lib.dir_size(settings.db_path.parent)},
    ]
    return {
        "totalBytes": lib.total_bytes(),
        "freeBytes": lib.free_bytes(),
        "libraryPath": str(lib.root),
        "exportPath": str(settings.export_dir.expanduser()),
        "categories": categories,
        "lastGcAt": now_ms(),
        "lastGcReclaimedBytes": 0,
    }


@router.get("/usage/today", summary="Today's usage against the daily limits (informational in Phase 2)")
def usage_today(settings: Annotated[Settings, Depends(deps.settings)]) -> dict[str, Any]:
    now = datetime.now().astimezone()
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    start_ms = int((midnight - timedelta(days=13)).timestamp() * 1000)
    with read_session() as s:
        projects = s.execute(select(Project).where(Project.created_at >= start_ms)).scalars().all()
        uploads_today = s.execute(select(Upload).where(Upload.created_at >= int(midnight.timestamp() * 1000))).scalars().all()

    def day_of(ts: int) -> str:
        return datetime.fromtimestamp(ts / 1000).astimezone().strftime("%Y-%m-%d")

    today = midnight.strftime("%Y-%m-%d")
    committed = reserved = jobs = 0
    ledger = []
    history: dict[str, dict[str, Any]] = {
        (midnight - timedelta(days=i)).strftime("%Y-%m-%d"): {"source_minutes": 0, "clips_rendered": 0, "live_minutes": 0, "jobs_started": 0} for i in range(13, -1, -1)
    }
    for p in projects:
        minutes = math.ceil((p.duration_ms or 0) / 60000)
        d = day_of(p.created_at)
        if d in history:
            history[d]["jobs_started"] += 1
            if p.status not in ("failed", "cancelled"):
                history[d]["source_minutes"] += minutes
        if d != today:
            continue
        jobs += 1
        state = "committed" if p.status == "ready" else "released" if p.status in ("failed", "cancelled") or p.deleted_at else "reserved"
        if state == "committed":
            committed += minutes
        elif state == "reserved":
            reserved += minutes
        ledger.append({"id": len(ledger) + 1, "metric": "source_minutes", "amount": minutes, "state": state, "projectName": p.name, "createdAt": p.created_at})
        ledger.append({"id": len(ledger) + 1, "metric": "jobs_started", "amount": 1, "state": "committed", "projectName": p.name, "createdAt": p.created_at})

    def metric(key: str, label: str, unit: str, limit: int, c: int, r: int) -> dict[str, Any]:
        return {"key": key, "label": label, "unit": unit, "limit": limit, "committed": c, "reserved": r}

    return {
        "day": today,
        "timezone": str(now.tzinfo),
        "resetsAt": int((midnight + timedelta(days=1)).timestamp() * 1000),
        "metrics": [
            metric("source_minutes", "Source minutes", "min", settings.limit_source_minutes, committed, reserved),
            metric("clips_rendered", "Clips rendered", "clips", settings.limit_clips_rendered, 0, 0),
            metric("live_minutes", "Live capture", "min", settings.limit_live_minutes, 0, 0),
            metric("jobs_started", "Projects started", "projects", settings.limit_jobs_started, jobs, 0),
        ],
        "ledger": sorted(ledger, key=lambda e: -e["createdAt"]),
        "history": [{"day": d, **v} for d, v in history.items()],
        "uploadsToday": len(uploads_today),
    }
