"""`clipforge` command line: serve · worker · doctor · migrate."""

from __future__ import annotations

import argparse
import signal
import sys
import threading


def _serve(args: argparse.Namespace) -> None:
    import uvicorn

    from clipforge.config import get_settings

    s = get_settings()
    uvicorn.run(
        "clipforge.api.app:create_app",
        factory=True,
        host=s.api_host,
        port=args.port or s.api_port,
        reload=args.reload,
        reload_dirs=["src"] if args.reload else None,
        log_level="info",
    )


def _worker(args: argparse.Namespace) -> None:
    from clipforge.api.app import bootstrap, make_worker
    from clipforge.config import get_settings

    settings = get_settings()
    lib = bootstrap(settings)
    worker = make_worker(settings, lib)
    if args.concurrency:
        worker.concurrency = args.concurrency
    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    worker.start()
    print(f"clipforge worker {worker.id} running ({worker.concurrency} slots). Ctrl+C to stop.")
    stop.wait()
    worker.stop()


def _doctor(_args: argparse.Namespace) -> None:
    from clipforge.api.app import bootstrap
    from clipforge.api.routes.system import doctor_checks
    from clipforge.config import get_settings

    settings = get_settings()
    lib = bootstrap(settings)
    worst = 0
    for c in doctor_checks(settings, lib):
        mark = {"ok": "✓", "warn": "!", "error": "✗"}[c.status]
        worst = max(worst, {"ok": 0, "warn": 0, "error": 1}[c.status])
        print(f" {mark} {c.name:<14} {c.detail}" + (f"\n     → {c.hint}" if c.hint else ""))
    sys.exit(worst)


def _migrate(_args: argparse.Namespace) -> None:
    from clipforge.config import get_settings
    from clipforge.db import migrate
    from clipforge.storage.library import Library

    settings = get_settings()
    Library(settings.root).init()
    migrate.upgrade(settings.db_path)
    print(f"database at {settings.db_path} is up to date")


def main() -> None:
    parser = argparse.ArgumentParser(prog="clipforge")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("serve", help="run the API (with the embedded worker unless CLIPFORGE_EMBEDDED_WORKER=false)")
    p.add_argument("--port", type=int)
    p.add_argument("--reload", action="store_true")
    p.set_defaults(fn=_serve)
    p = sub.add_parser("worker", help="run a standalone job worker")
    p.add_argument("--concurrency", type=int)
    p.set_defaults(fn=_worker)
    sub.add_parser("doctor", help="check local tools and the library").set_defaults(fn=_doctor)
    sub.add_parser("migrate", help="apply database migrations").set_defaults(fn=_migrate)
    args = parser.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
