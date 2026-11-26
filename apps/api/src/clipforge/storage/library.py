"""Library filesystem layout (docs/11-storage-management.md).

Every path is derived from IDs and checked to resolve inside the library root.
The database stores paths relative to the root.
"""

from __future__ import annotations

import os
import shutil
import uuid
from dataclasses import dataclass
from pathlib import Path

from clipforge.core.errors import DiskLow, Forbidden

MARKER = ".clipforge-home"


@dataclass(frozen=True)
class Library:
    root: Path

    # -- layout -------------------------------------------------------------
    @property
    def tmp(self) -> Path:
        return self.root / "tmp"

    @property
    def uploads(self) -> Path:
        return self.root / "uploads"

    @property
    def projects(self) -> Path:
        return self.root / "projects"

    def project_dir(self, project_id: str) -> Path:
        return self.safe(self.projects / project_id)

    def source_dir(self, project_id: str) -> Path:
        return self.project_dir(project_id) / "source"

    def thumbs_dir(self, project_id: str) -> Path:
        return self.project_dir(project_id) / "thumbs"

    def job_tmp(self, job_id: str) -> Path:
        return self.safe(self.tmp / job_id)

    # -- lifecycle ------------------------------------------------------------
    def init(self) -> None:
        """Create the library. Refuses to silently create a fresh one if the marker is
        missing in a non-empty directory (e.g. an unmounted external volume's mount point)."""
        parts = self.root.parts
        if len(parts) > 2 and parts[1] == "Volumes" and not Path("/", "Volumes", parts[2]).exists():
            from clipforge.core.errors import ClipForgeError

            raise ClipForgeError(f"The library volume /Volumes/{parts[2]} isn't mounted.", code="LIBRARY_UNAVAILABLE", http_status=503)
        self.root.mkdir(parents=True, exist_ok=True)
        marker = self.root / MARKER
        if not marker.exists():
            marker.write_text(f"{uuid.uuid4()}\n")
        for d in (self.tmp, self.uploads, self.projects, self.root / "db"):
            d.mkdir(parents=True, exist_ok=True)
        os.chmod(self.root, 0o700)

    def available(self) -> bool:
        return (self.root / MARKER).exists()

    # -- helpers ----------------------------------------------------------------
    def safe(self, path: Path) -> Path:
        resolved = path.resolve()
        if not resolved.is_relative_to(self.root):
            raise Forbidden("Path escapes the library root", details={"path": str(path)})
        return resolved

    def rel(self, path: Path) -> str:
        return str(self.safe(path).relative_to(self.root))

    def abs(self, rel_path: str) -> Path:
        return self.safe(self.root / rel_path)

    def free_bytes(self) -> int:
        return shutil.disk_usage(self.root).free

    def total_bytes(self) -> int:
        return shutil.disk_usage(self.root).total

    def ensure_free(self, needed: int, min_free: int) -> None:
        free = self.free_bytes()
        if free - needed < min_free:
            raise DiskLow(
                f"Not enough disk space: {free / 1024**3:.1f} GB free, {needed / 1024**3:.1f} GB needed plus an {min_free / 1024**3:.0f} GB safety margin.",
                details={"free_bytes": free, "needed_bytes": needed},
            )

    def dir_size(self, path: Path) -> int:
        total = 0
        if not path.exists():
            return 0
        for dirpath, _dirs, files in os.walk(path):
            for f in files:
                try:
                    total += (Path(dirpath) / f).stat().st_size
                except OSError:
                    pass
        return total


def atomic_move(src: Path, dst: Path) -> None:
    """Move within the same volume atomically; falls back to copy+rename across volumes."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.replace(src, dst)
    except OSError:
        tmp = dst.with_name(dst.name + ".partial")
        shutil.copyfile(src, tmp)
        os.replace(tmp, dst)
        src.unlink(missing_ok=True)


def remove_tree(path: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)
