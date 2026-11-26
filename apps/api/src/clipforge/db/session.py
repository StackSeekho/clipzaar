"""SQLite engine + sessions.

* WAL so the API can read while the worker writes.
* pysqlite's implicit transaction handling is disabled; we emit BEGIN ourselves so
  write sessions take the write lock up front (BEGIN IMMEDIATE). That avoids the
  "deferred read lock can't be upgraded" class of SQLITE_BUSY errors.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from sqlalchemy import Engine, create_engine, event
from sqlalchemy.orm import Session, sessionmaker

_engine: Engine | None = None
_write_factory: sessionmaker[Session] | None = None
_read_factory: sessionmaker[Session] | None = None


def init_engine(db_path: Path) -> Engine:
    global _engine, _write_factory, _read_factory
    db_path.parent.mkdir(parents=True, exist_ok=True)
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False, "timeout": 15}, pool_pre_ping=True)

    @event.listens_for(engine, "connect")
    def _on_connect(dbapi_conn, _record):  # type: ignore[no-untyped-def]
        dbapi_conn.isolation_level = None
        cur = dbapi_conn.cursor()
        cur.execute("PRAGMA journal_mode=WAL")
        cur.execute("PRAGMA foreign_keys=ON")
        cur.execute("PRAGMA synchronous=NORMAL")
        cur.execute("PRAGMA busy_timeout=15000")
        cur.close()

    @event.listens_for(engine, "begin")
    def _on_begin(conn):  # type: ignore[no-untyped-def]
        conn.exec_driver_sql("BEGIN IMMEDIATE" if conn.get_execution_options().get("immediate") else "BEGIN")

    if _engine is not None:
        _engine.dispose()
    _engine = engine
    _write_factory = sessionmaker(bind=engine.execution_options(immediate=True), expire_on_commit=False)
    _read_factory = sessionmaker(bind=engine, expire_on_commit=False)
    return engine


def get_engine() -> Engine:
    assert _engine is not None, "init_engine() was not called"
    return _engine


@contextmanager
def write_session() -> Iterator[Session]:
    """Transaction holding the write lock; commits on success, rolls back on error."""
    assert _write_factory is not None
    session = _write_factory()
    try:
        yield session
        session.commit()
    except BaseException:
        session.rollback()
        raise
    finally:
        session.close()


@contextmanager
def read_session() -> Iterator[Session]:
    assert _read_factory is not None
    session = _read_factory()
    try:
        yield session
    finally:
        # close() (not rollback()) so loaded objects stay readable after the block.
        session.close()
