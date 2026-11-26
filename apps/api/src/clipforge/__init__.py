"""ClipForge AI — local-first video clipping backend."""

from __future__ import annotations

__version__ = "0.2.0"


def main() -> None:
    from clipforge.cli import main as cli_main

    cli_main()
