"""Run Alembic migrations programmatically (on API/worker startup), with a backup first."""

from __future__ import annotations

import logging
import sqlite3
import time
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine

log = logging.getLogger(__name__)
MIGRATIONS_DIR = Path(__file__).parent / "migrations"


def _config(db_path: Path) -> Config:
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
    cfg.attributes["db_url"] = f"sqlite:///{db_path}"
    return cfg


def upgrade(db_path: Path) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    cfg = _config(db_path)
    head = ScriptDirectory.from_config(cfg).get_current_head()
    engine = create_engine(f"sqlite:///{db_path}")
    with engine.connect() as conn:
        current = MigrationContext.configure(conn).get_current_revision()
    engine.dispose()
    if current == head:
        return
    if current is not None and db_path.exists():
        _backup(db_path)
    log.info("migrating database %s → %s", current, head)
    command.upgrade(cfg, "head")


def _backup(db_path: Path, keep: int = 5) -> None:
    backups = db_path.parent / "backups"
    backups.mkdir(exist_ok=True)
    target = backups / f"clipforge-{time.strftime('%Y%m%d-%H%M%S')}.db"
    src = sqlite3.connect(db_path)
    dst = sqlite3.connect(target)
    with dst:
        src.backup(dst)
    src.close()
    dst.close()
    for old in sorted(backups.glob("clipforge-*.db"))[:-keep]:
        old.unlink(missing_ok=True)
    log.info("database backed up to %s", target)


__all__ = ["upgrade"]
