"""Streaming multipart upload → library, with validation.

The request body is parsed incrementally (python-multipart's low-level parser) and
each file part is written straight into `uploads/<id>/`, hashed on the fly. Nothing
is spooled to the system temp dir, so a 20 GB upload is written exactly once, and
oversized files are rejected as soon as they cross the limit.

Validation, cheapest first:
  1. extension allow-list            (as soon as the part headers arrive)
  2. size limit                       (while streaming)
  3. container signature (magic bytes) (after the first 4 KiB)
  4. ffprobe: real video stream, codec, duration, resolution  (after the part ends)
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import anyio
from python_multipart.multipart import MultipartParser, parse_options_header
from starlette.requests import ClientDisconnect, Request

from clipforge.config import Settings
from clipforge.core.errors import ClipForgeError, FileTooLarge, InvalidInput
from clipforge.core.util import new_id, now_ms
from clipforge.db.models import Project, Upload
from clipforge.db.session import write_session
from clipforge.media.probe import probe, sniff_container, validate
from clipforge.storage.library import Library, remove_tree

log = logging.getLogger(__name__)
SNIFF_BYTES = 4096
BATCH_BYTES = 1024 * 1024


def clean_filename(raw: str) -> str:
    """Display-only filename: no directories, control chars or absurd lengths."""
    # RFC 7578 lets clients percent-encode the filename; decode before cleaning.
    name = unicodedata.normalize("NFC", unquote(raw)).replace("\\", "/").split("/")[-1]
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip() or "video"
    return name[:255]


@dataclass
class _Part:
    headers: dict[bytes, bytes] = field(default_factory=dict)
    filename: str | None = None
    upload_id: str | None = None
    path: Path | None = None
    fh: Any = None
    hasher: Any = None
    size: int = 0
    head: bytes = b""
    error: tuple[str, str] | None = None  # (code, message)
    sniffed: bool = False


@dataclass
class UploadResult:
    upload_id: str | None
    filename: str
    size_bytes: int
    status: str  # accepted | rejected
    error_code: str | None = None
    error_message: str | None = None
    probe: dict[str, Any] | None = None
    warnings: list[str] = field(default_factory=list)
    duplicate_of: dict[str, str] | None = None


class _Receiver:
    def __init__(self, settings: Settings, lib: Library):
        self.s = settings
        self.lib = lib
        self.parts: list[_Part] = []
        self.current: _Part | None = None
        self._hname = b""
        self._hval = b""

    # python-multipart callbacks (synchronous; run in a worker thread)
    def on_part_begin(self) -> None:
        self.current = _Part()

    def on_header_field(self, data: bytes, start: int, end: int) -> None:
        self._hname += data[start:end]

    def on_header_value(self, data: bytes, start: int, end: int) -> None:
        self._hval += data[start:end]

    def on_header_end(self) -> None:
        assert self.current
        self.current.headers[self._hname.lower()] = self._hval
        self._hname = self._hval = b""

    def on_headers_finished(self) -> None:
        part = self.current
        assert part
        _, opts = parse_options_header(part.headers.get(b"content-disposition", b""))
        if b"filename" not in opts:
            return  # a plain form field: ignored
        if len([p for p in self.parts if p.filename is not None]) >= self.s.max_files_per_request:
            raise InvalidInput(f"At most {self.s.max_files_per_request} files per request.", code="TOO_MANY_FILES")
        part.filename = clean_filename(opts[b"filename"].decode("utf-8", errors="replace"))
        ext = Path(part.filename).suffix.lower()
        if ext not in self.s.allowed_extensions:
            part.error = ("UNSUPPORTED_FILE_TYPE", f"“{part.filename}” isn't a supported video type. Allowed: {', '.join(self.s.allowed_extensions)}.")
            return
        part.upload_id = new_id("upl")
        directory = self.lib.uploads / part.upload_id
        directory.mkdir(parents=True, exist_ok=True)
        part.path = directory / f"source{ext}.partial"
        part.fh = part.path.open("wb")
        part.hasher = hashlib.sha256()

    def on_part_data(self, data: bytes, start: int, end: int) -> None:
        part = self.current
        assert part
        if part.filename is None:
            return
        chunk = data[start:end]
        part.size += len(chunk)
        if part.error or part.fh is None:
            return
        if part.size > self.s.max_upload_bytes:
            part.error = ("FILE_TOO_LARGE", f"“{part.filename}” is larger than the {self.s.max_upload_bytes / 1024**3:g} GB limit.")
            self._discard(part)
            return
        if not part.sniffed:
            part.head += chunk[: SNIFF_BYTES - len(part.head)]
            if len(part.head) >= SNIFF_BYTES:
                self._sniff(part)
                if part.error:
                    return
        part.fh.write(chunk)
        part.hasher.update(chunk)

    def on_part_end(self) -> None:
        part = self.current
        assert part
        if part.filename is None:
            self.current = None
            return
        if part.fh and not part.error and not part.sniffed:
            self._sniff(part)
        if part.fh:
            part.fh.close()
            part.fh = None
        if part.error:
            self._discard(part)
        elif part.size == 0:
            part.error = ("EMPTY_FILE", f"“{part.filename}” is empty.")
            self._discard(part)
        else:
            assert part.path
            final = part.path.with_suffix("")  # drop .partial
            os.replace(part.path, final)
            part.path = final
        self.parts.append(part)
        self.current = None

    def on_end(self) -> None:
        pass

    # helpers
    def _sniff(self, part: _Part) -> None:
        part.sniffed = True
        if not sniff_container(part.head):
            part.error = ("UNSUPPORTED_FILE_TYPE", f"“{part.filename}” doesn't look like a video file (its contents don't match a known video container).")
            self._discard(part)

    def _discard(self, part: _Part) -> None:
        if part.fh:
            part.fh.close()
            part.fh = None
        if part.upload_id:
            remove_tree(self.lib.uploads / part.upload_id)
        part.path = None

    def abort(self) -> None:
        for part in [*self.parts, *([self.current] if self.current else [])]:
            self._discard(part)


async def receive(request: Request, settings: Settings, lib: Library) -> list[UploadResult]:
    ctype, opts = parse_options_header(request.headers.get("content-type", ""))
    if ctype != b"multipart/form-data" or b"boundary" not in opts:
        raise InvalidInput("Send files as multipart/form-data in a field named “files”.", code="INVALID_CONTENT_TYPE")

    length = int(request.headers.get("content-length") or 0)
    if length > settings.max_upload_bytes * settings.max_files_per_request:
        raise FileTooLarge("The request is larger than the total upload limit.")
    if length:
        lib.ensure_free(length, settings.min_free_bytes)

    rx = _Receiver(settings, lib)
    callbacks = {name: getattr(rx, name) for name in ("on_part_begin", "on_header_field", "on_header_value", "on_header_end", "on_headers_finished", "on_part_data", "on_part_end", "on_end")}
    parser = MultipartParser(opts[b"boundary"], callbacks)  # type: ignore[arg-type]

    buffer = bytearray()
    try:
        async for chunk in request.stream():
            buffer += chunk
            if len(buffer) >= BATCH_BYTES:
                data, buffer = bytes(buffer), bytearray()
                await anyio.to_thread.run_sync(parser.write, data)
        if buffer:
            await anyio.to_thread.run_sync(parser.write, bytes(buffer))
        parser.finalize()
    except ClientDisconnect:
        log.info("client disconnected mid-upload; discarding partial files")
        rx.abort()
        raise InvalidInput("The upload was interrupted.", code="UPLOAD_INTERRUPTED") from None
    except ClipForgeError:
        rx.abort()
        raise
    except Exception as e:
        rx.abort()
        raise InvalidInput(f"The upload body couldn't be parsed: {e}", code="MALFORMED_UPLOAD") from e

    files = [p for p in rx.parts if p.filename is not None]
    if not files:
        raise InvalidInput("No files were found in the request (field name “files”).", code="NO_FILES")

    results = [await anyio.to_thread.run_sync(_finalize, p, settings, lib) for p in files]
    return results


def _finalize(part: _Part, settings: Settings, lib: Library) -> UploadResult:
    """Deep validation with ffprobe, then persist an `uploads` row."""
    assert part.filename is not None
    result = UploadResult(upload_id=part.upload_id, filename=part.filename, size_bytes=part.size, status="accepted")
    if part.error is None and part.path is not None:
        try:
            info = probe(part.path, ffprobe_bin=settings.ffprobe_bin, timeout_s=settings.probe_timeout_s)
            result.warnings = validate(info, min_duration_s=settings.min_duration_s, max_duration_s=settings.max_duration_s, max_dimension=settings.max_dimension)
            result.probe = info.to_dict()
        except ClipForgeError as e:
            part.error = (e.code, e.message)
            remove_tree(lib.uploads / (part.upload_id or "_"))

    if part.error:
        result.status = "rejected"
        result.error_code, result.error_message = part.error
        result.upload_id = None
        return result

    assert part.path and part.upload_id
    sha = part.hasher.hexdigest()
    ts = now_ms()
    with write_session() as s:
        existing = s.query(Project).join(Upload, Upload.project_id == Project.id).filter(Upload.sha256 == sha, Project.deleted_at.is_(None)).first()
        if existing:
            result.duplicate_of = {"project_id": existing.id, "name": existing.name}
        s.add(
            Upload(
                id=part.upload_id,
                original_filename=part.filename,
                rel_path=lib.rel(part.path),
                size_bytes=part.size,
                sha256=sha,
                status="accepted",
                probe=result.probe,
                created_at=ts,
                expires_at=ts + settings.upload_ttl_s * 1000,
            )
        )
    return result
