"""Periodic cleanup run by the worker supervisor (and once at startup).

* uploads never attached to a project expire after `upload_ttl_s`
* deleted projects have their files purged once no job is running for them
* scratch dirs in tmp/ that belong to no active job are removed
"""

from __future__ import annotations

import logging
import time

from sqlalchemy import select

from clipforge.config import Settings
from clipforge.core.util import now_ms
from clipforge.db.models import Job, Project, Upload
from clipforge.db.session import write_session
from clipforge.jobs.queue import ACTIVE
from clipforge.storage.library import Library, remove_tree

log = logging.getLogger(__name__)


def run_maintenance(settings: Settings, lib: Library) -> dict[str, int]:
    ts = now_ms()
    stats = {"uploads_expired": 0, "projects_purged": 0, "tmp_removed": 0}
    with write_session() as s:
        for up in s.execute(select(Upload).where(Upload.status == "accepted", Upload.expires_at < ts)).scalars():
            remove_tree(lib.uploads / up.id)
            up.status = "expired"
            stats["uploads_expired"] += 1

        active_projects = set(s.execute(select(Job.project_id).where(Job.status.in_(ACTIVE))).scalars())
        for p in s.execute(select(Project).where(Project.deleted_at.is_not(None), Project.purged_at.is_(None))).scalars():
            if p.id in active_projects:
                continue
            remove_tree(lib.project_dir(p.id))
            if p.upload_id:
                remove_tree(lib.uploads / p.upload_id)
            p.purged_at = ts
            stats["projects_purged"] += 1

        active_jobs = set(s.execute(select(Job.id).where(Job.status.in_(ACTIVE))).scalars())

    cutoff = time.time() - 3600
    if lib.tmp.exists():
        for entry in lib.tmp.iterdir():
            if entry.name in active_jobs:
                continue
            try:
                if entry.stat().st_mtime < cutoff:
                    remove_tree(entry) if entry.is_dir() else entry.unlink(missing_ok=True)
                    stats["tmp_removed"] += 1
            except OSError:
                pass
    # Partial uploads left by interrupted requests.
    if lib.uploads.exists():
        for d in lib.uploads.iterdir():
            for partial in d.glob("*.partial"):
                try:
                    if partial.stat().st_mtime < cutoff:
                        partial.unlink(missing_ok=True)
                except OSError:
                    pass
    # Free the speech model's RAM when no live session has used it for a while.
    from clipforge.live_ai import transcriber

    if transcriber.maybe_unload(settings.whisper_unload_idle_s):
        stats["models_unloaded"] = 1
    if any(stats.values()):
        log.info("maintenance: %s", stats)
    return stats
