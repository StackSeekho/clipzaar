from __future__ import annotations

import logging
import sys
import time

from ulid import ULID


def new_id(prefix: str) -> str:
    """Time-sortable, URL- and path-safe identifier, e.g. prj_01J...."""
    return f"{prefix}_{str(ULID()).lower()}"


def now_ms() -> int:
    return int(time.time() * 1000)


def setup_logging(level: str = "INFO") -> None:
    root = logging.getLogger()
    if any(getattr(h, "_clipforge", False) for h in root.handlers):
        return
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)-5s %(name)s: %(message)s"))
    handler._clipforge = True  # type: ignore[attr-defined]
    root.addHandler(handler)
    root.setLevel(level)
