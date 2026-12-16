"""Safe, sandbox-free ZIP inspection, text/document extraction, and workspace import.

Designed for pure non-Docker deployments (``sandbox_enabled=false``) as well as
desktop/container environments. Enforces strict Zip Slip, Zip Bomb, symlink,
encryption, and CJK filename decoding guards before reading or extracting any
member bytes.
"""

from __future__ import annotations

import hashlib
import io
import logging
import mimetypes
import posixpath
import threading
import unicodedata
import zipfile
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from stat import S_IFDIR, S_IFMT, S_IFREG
from time import monotonic
from typing import Any, BinaryIO, Iterator
from uuid import uuid4
from zlib import error as DeflateError

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.models import FileLibraryFolder, FileRecord, new_id
from app.providers.ports.storage import ObjectStoragePort
from app.providers.storage_factory import object_storage_provider
from app.services.chat_attachment_policy import (
    OPTIONAL_IMAGE_EXTENSIONS,
    SPECIAL_BINARY_EXTENSIONS,
)
from app.services.document_parsers import (
    BUILT_IN_DOCUMENT_EXTENSIONS,
    DocumentParseError,
    ISOLATED_DOCUMENT_EXTENSIONS,
    LOCAL_TEXT_EXTENSIONS,
    ProcessorUnavailable,
    parse_document,
    render_pdf_pages_to_png,
)

logger = logging.getLogger(__name__)

MIB = 1024 * 1024

DEFAULT_MAX_ZIP_BYTES = 256 * MIB
DEFAULT_MAX_FILES = 200
DEFAULT_MAX_SINGLE_FILE_BYTES = 80 * MIB
DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 200 * MIB
DEFAULT_MAX_COMPRESSION_RATIO = 100.0
DEFAULT_RATIO_GRACE_BYTES = 64 * 1024
DEFAULT_MAX_RAW_ENTRIES = 2_000
DEFAULT_MAX_DEPTH = 32
DEFAULT_MAX_PATH_LENGTH = 1024
DEFAULT_TIMEOUT_SECONDS = 30.0

ZIP_MEMBER_CACHE_MAX_BYTES = 96 * MIB
ZIP_MEMBER_CACHE_MAX_ENTRIES = 8
ZIP_MEMBER_CACHE_TTL_SECONDS = 300.0
ZIP_MANIFEST_CACHE_MAX_ENTRIES = 32
ZIP_MANIFEST_CACHE_TTL_SECONDS = 300.0


class _BoundedLRUTTLCache:
    """Thread-safe bounded LRU + TTL cache for decompressed ZIP members / manifests."""

    def __init__(
        self,
        *,
        max_entries: int,
        ttl_seconds: float,
        max_bytes: int | None = None,
    ) -> None:
        self._max_entries = max(1, int(max_entries))
        self._ttl_seconds = max(1.0, float(ttl_seconds))
        self._max_bytes = max_bytes
        self._lock = threading.RLock()
        self._store: OrderedDict[Any, tuple[float, int, Any]] = OrderedDict()
        self._total_bytes = 0

    def _evict_expired(self, now: float) -> None:
        expired = [k for k, (ts, _sz, _val) in self._store.items() if now - ts > self._ttl_seconds]
        for k in expired:
            _, sz, _ = self._store.pop(k)
            self._total_bytes -= sz

    def get(self, key: Any) -> Any | None:
        now = monotonic()
        with self._lock:
            item = self._store.get(key)
            if item is None:
                return None
            ts, sz, val = item
            if now - ts > self._ttl_seconds:
                self._store.pop(key, None)
                self._total_bytes -= sz
                return None
            self._store.move_to_end(key)
            return val

    def put(self, key: Any, value: Any, *, size_bytes: int = 0) -> None:
        if self._max_bytes is not None and size_bytes > self._max_bytes:
            return
        now = monotonic()
        with self._lock:
            self._evict_expired(now)
            old = self._store.pop(key, None)
            if old is not None:
                self._total_bytes -= old[1]
            while len(self._store) >= self._max_entries:
                _, (_, ev_sz, _) = self._store.popitem(last=False)
                self._total_bytes -= ev_sz
            if self._max_bytes is not None:
                while self._store and self._total_bytes + size_bytes > self._max_bytes:
                    _, (_, ev_sz, _) = self._store.popitem(last=False)
                    self._total_bytes -= ev_sz
            self._store[key] = (now, size_bytes, value)
            self._total_bytes += size_bytes

    def clear(self) -> None:
        with self._lock:
            self._store.clear()
            self._total_bytes = 0

    def stats(self) -> dict[str, int]:
        with self._lock:
            return {"entries": len(self._store), "total_bytes": self._total_bytes}


_ZIP_MEMBER_BYTES_CACHE = _BoundedLRUTTLCache(
    max_entries=ZIP_MEMBER_CACHE_MAX_ENTRIES,
    ttl_seconds=ZIP_MEMBER_CACHE_TTL_SECONDS,
    max_bytes=ZIP_MEMBER_CACHE_MAX_BYTES,
)
_ZIP_MANIFEST_CACHE = _BoundedLRUTTLCache(
    max_entries=ZIP_MANIFEST_CACHE_MAX_ENTRIES,
    ttl_seconds=ZIP_MANIFEST_CACHE_TTL_SECONDS,
)


def clear_zip_caches() -> None:
    """Clear in-process ZIP manifest and decompressed-member LRU caches."""
    _ZIP_MEMBER_BYTES_CACHE.clear()
    _ZIP_MANIFEST_CACHE.clear()

EXTRA_TEXT_EXTENSIONS = frozenset(
    {
        ".tsv",
        ".mdx",
        ".tex",
        ".bib",
        ".rst",
        ".org",
        ".jsonl",
        ".ndjson",
        ".env",
        ".gitignore",
        ".makefile",
        ".cmake",
        ".proto",
        ".graphql",
        ".gql",
        ".m",
        ".mm",
        ".v",
        ".sv",
        ".vhd",
        ".vhdl",
        ".asm",
        ".s",
    }
)
READABLE_TEXT_EXTENSIONS = frozenset(LOCAL_TEXT_EXTENSIONS) | EXTRA_TEXT_EXTENSIONS
READABLE_DOCUMENT_EXTENSIONS = frozenset(BUILT_IN_DOCUMENT_EXTENSIONS)
READABLE_IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})

ZIP_MIME_TYPES = frozenset(
    {
        "application/zip",
        "application/x-zip",
        "application/x-zip-compressed",
        "multipart/x-zip",
    }
)
NON_ARCHIVE_ZIP_CONTAINERS = frozenset(
    {".docx", ".pptx", ".xlsx", ".odt", ".ods", ".odp", ".epub", ".jar", ".apk"}
)

ENCRYPTED_ZIP_MESSAGE = "该 ZIP 压缩包受密码保护，请先取消密码后重新上传。"

_JUNK_BASENAMES = frozenset({".ds_store", "thumbs.db", "desktop.ini"})
_WINDOWS_DRIVE_PREFIX = tuple(f"{chr(c)}:" for c in range(ord("a"), ord("z") + 1))


class ZipArchiveError(AppError):
    """Typed, user-readable error raised for unsafe, encrypted, or invalid ZIPs."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(status_code, code, message, details)


@dataclass(frozen=True, slots=True)
class ZipLimits:
    max_zip_bytes: int = DEFAULT_MAX_ZIP_BYTES
    max_files: int = DEFAULT_MAX_FILES
    max_single_file_bytes: int = DEFAULT_MAX_SINGLE_FILE_BYTES
    max_total_uncompressed_bytes: int = DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES
    max_compression_ratio: float = DEFAULT_MAX_COMPRESSION_RATIO
    ratio_grace_bytes: int = DEFAULT_RATIO_GRACE_BYTES
    max_raw_entries: int = DEFAULT_MAX_RAW_ENTRIES
    max_depth: int = DEFAULT_MAX_DEPTH
    max_path_length: int = DEFAULT_MAX_PATH_LENGTH
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS


@dataclass(frozen=True, slots=True)
class ZipEntryInfo:
    index: int
    raw_filename: str
    path: str
    size_bytes: int
    compress_size: int
    extension: str
    is_text: bool
    is_document: bool
    is_image: bool
    is_blocked_executable: bool

    @property
    def parseable(self) -> bool:
        return (self.is_text or self.is_document or self.is_image) and not self.is_blocked_executable

    def to_dict(self) -> dict[str, Any]:
        return {
            "index": self.index,
            "path": self.path,
            "size_bytes": self.size_bytes,
            "extension": self.extension,
            "parseable": self.parseable,
            "is_text": self.is_text,
            "is_document": self.is_document,
            "is_image": self.is_image,
        }


@dataclass(frozen=True, slots=True)
class ZipManifest:
    archive_size_bytes: int
    total_files: int
    total_uncompressed_bytes: int
    skipped_junk_count: int
    directory_count: int
    extensions: dict[str, int]
    entries: list[ZipEntryInfo] = field(default_factory=list)

    def to_dict(self, *, max_entries: int | None = None) -> dict[str, Any]:
        shown = self.entries if max_entries is None else self.entries[:max_entries]
        return {
            "archive_size_bytes": self.archive_size_bytes,
            "total_files": self.total_files,
            "total_uncompressed_bytes": self.total_uncompressed_bytes,
            "skipped_junk_count": self.skipped_junk_count,
            "directory_count": self.directory_count,
            "extensions": dict(self.extensions),
            "entries": [entry.to_dict() for entry in shown],
            "entries_truncated": len(shown) < len(self.entries),
        }


def is_zip_filename(filename: str | None, mime_type: str | None = None) -> bool:
    """Return True when the file is a generic ZIP archive (not OOXML/EPUB)."""
    ext = Path(filename or "").suffix.casefold()
    if ext in NON_ARCHIVE_ZIP_CONTAINERS:
        return False
    if ext == ".zip":
        return True
    normalized_mime = (mime_type or "").casefold().split(";", 1)[0].strip()
    return normalized_mime in ZIP_MIME_TYPES


def _has_pua_char(text: str) -> bool:
    return any(0xE000 <= ord(ch) <= 0xF8FF for ch in text)


def decode_zip_filename(info: zipfile.ZipInfo) -> str:
    """Decode ZIP member filename accurately across UTF-8, GB18030/CP936, Big5, and CP437.

    Python's ``zipfile`` decodes filenames as UTF-8 when bit 11 (``0x800``) is set
    and as ``cp437`` otherwise. macOS/Windows tools frequently pack CJK names
    without setting ``0x800`` (using UTF-8, GBK/GB18030, or Big5).
    """
    raw_name = info.filename
    if info.flag_bits & 0x800:
        return unicodedata.normalize("NFC", raw_name)
    try:
        raw_bytes = raw_name.encode("cp437")
    except UnicodeEncodeError:
        return unicodedata.normalize("NFC", raw_name)
    try:
        return unicodedata.normalize("NFC", raw_bytes.decode("utf-8"))
    except UnicodeDecodeError:
        pass
    gb_candidate: str | None = None
    try:
        gb_candidate = raw_bytes.decode("gb18030")
        if not _has_pua_char(gb_candidate):
            return unicodedata.normalize("NFC", gb_candidate)
    except UnicodeDecodeError:
        pass
    try:
        big5_candidate = raw_bytes.decode("big5")
        if not _has_pua_char(big5_candidate):
            return unicodedata.normalize("NFC", big5_candidate)
    except UnicodeDecodeError:
        pass
    if gb_candidate is not None:
        return unicodedata.normalize("NFC", gb_candidate)
    return unicodedata.normalize("NFC", raw_bytes.decode("cp437", errors="replace"))


def is_junk_zip_entry(decoded_path: str) -> bool:
    """Return True for macOS/Windows archive metadata artifacts."""
    trimmed = decoded_path.rstrip("/")
    if not trimmed:
        return True
    parts = [part for part in trimmed.split("/") if part]
    if any(part == "__MACOSX" for part in parts):
        return True
    basename = parts[-1]
    if basename.casefold() in _JUNK_BASENAMES:
        return True
    if basename.startswith("._"):
        return True
    return False


def validate_zip_entry_safety(
    info: zipfile.ZipInfo,
    decoded_path: str,
    *,
    limits: ZipLimits = ZipLimits(),
) -> str:
    """Reject Zip Slip, absolute paths, drive letters, control chars, and symlinks.

    Returns the canonical POSIX relative path (stripped of trailing slash for dirs).
    """
    # Validate the decoded path (checking raw cp437 would false-positive on valid
    # Big5/GBK trail byte 0x5C '\\' such as '功'/'許').
    candidate = decoded_path
    if len(candidate) > limits.max_path_length:
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包内存在过长路径，已拒绝处理。",
            {"reason": "path_too_long"},
        )
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in candidate):
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包包含非法控制字符路径，已拒绝处理。",
            {"reason": "control_char"},
        )
    if "\\" in candidate:
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包包含反斜杠路径或 Windows 路径穿越风险，已拒绝处理。",
            {"reason": "backslash_path"},
        )
    if candidate.startswith("/"):
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包包含绝对路径（存在 Zip Slip 风险），已拒绝处理。",
            {"reason": "absolute_path"},
        )
    lowered = candidate.casefold()
    if lowered.startswith(_WINDOWS_DRIVE_PREFIX) or ":" in candidate.split("/", 1)[0]:
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包包含盘符路径（存在 Zip Slip 风险），已拒绝处理。",
            {"reason": "drive_letter_path"},
        )

    unix_mode = S_IFMT(info.external_attr >> 16)
    if unix_mode not in {0, S_IFREG, S_IFDIR}:
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包包含符号链接或特殊设备条目（存在路径穿越风险），已拒绝处理。",
            {"reason": "unsafe_file_mode", "mode": oct(unix_mode)},
        )

    stripped = decoded_path.rstrip("/")
    if not stripped:
        return ""
    parts = stripped.split("/")
    if len(parts) > limits.max_depth:
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包目录层级过深，已拒绝处理。",
            {"reason": "max_depth_exceeded", "depth": len(parts)},
        )
    if any(part in {"", ".", ".."} for part in parts):
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包包含上级目录引用（..）或非法空路径段（存在 Zip Slip 风险），已拒绝处理。",
            {"reason": "path_traversal"},
        )
    normalized = posixpath.normpath(stripped)
    if normalized in {"", ".", ".."} or normalized.startswith("../") or normalized.startswith("/"):
        raise ZipArchiveError(
            422,
            "zip_slip_detected",
            "压缩包包含路径穿越条目，已拒绝处理。",
            {"reason": "normalized_traversal"},
        )
    return normalized


def _check_compression_ratio(
    uncompressed_bytes: int,
    compress_size: int,
    *,
    limits: ZipLimits,
    path: str,
) -> None:
    if uncompressed_bytes <= limits.ratio_grace_bytes:
        return
    if compress_size <= 0:
        raise ZipArchiveError(
            413,
            "zip_bomb_detected",
            "检测到异常压缩率（疑似 Zip Bomb），已拒绝解压。",
            {"path": path, "uncompressed_bytes": uncompressed_bytes, "compress_size": compress_size},
        )
    ratio = uncompressed_bytes / float(compress_size)
    if ratio > limits.max_compression_ratio:
        raise ZipArchiveError(
            413,
            "zip_bomb_detected",
            f"压缩包内文件压缩比过高（{ratio:.1f}x > {limits.max_compression_ratio:.0f}x，疑似 Zip Bomb），已拒绝解压。",
            {
                "path": path,
                "uncompressed_bytes": uncompressed_bytes,
                "compress_size": compress_size,
                "ratio": round(ratio, 2),
            },
        )


def _check_entry_encryption_and_method(info: zipfile.ZipInfo, path: str) -> None:
    if info.flag_bits & 0x1:
        raise ZipArchiveError(
            422,
            "zip_encrypted",
            ENCRYPTED_ZIP_MESSAGE,
            {"path": path},
        )
    if info.compress_type not in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}:
        raise ZipArchiveError(
            422,
            "zip_member_unsupported",
            f"压缩包条目「{path}」使用了暂不支持的压缩算法（method={info.compress_type}），请重新用标准 ZIP 打包。",
            {"path": path, "compress_type": info.compress_type},
        )


class StorageSeekableFile:
    """Bounded seekable read-only adapter over ``ObjectStoragePort.iter_bytes``."""

    def __init__(
        self,
        storage: ObjectStoragePort,
        object_key: str,
        size_bytes: int,
        *,
        deadline: float,
    ) -> None:
        self._storage = storage
        self._object_key = object_key
        self._size = max(0, int(size_bytes))
        self._pos = 0
        self._deadline = deadline

    def tell(self) -> int:
        return self._pos

    def seekable(self) -> bool:
        return True

    def readable(self) -> bool:
        return True

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            target = offset
        elif whence == io.SEEK_CUR:
            target = self._pos + offset
        elif whence == io.SEEK_END:
            target = self._size + offset
        else:
            raise OSError(f"Unsupported whence: {whence}")
        if target < 0:
            raise OSError("Negative seek offset")
        self._pos = target
        return self._pos

    def read(self, size: int = -1) -> bytes:
        if monotonic() > self._deadline:
            raise ZipArchiveError(
                413,
                "zip_timeout",
                "读取压缩包超时，请缩小压缩包体积后重试。",
            )
        remaining = max(0, self._size - self._pos)
        length = remaining if size < 0 else min(size, remaining)
        if length <= 0:
            return b""
        data = b"".join(
            self._storage.iter_bytes(
                self._object_key,
                offset=self._pos,
                length=length,
            )
        )
        self._pos += len(data)
        return data


@contextmanager
def open_stored_zip(
    storage: ObjectStoragePort,
    object_key: str,
    size_bytes: int,
    *,
    limits: ZipLimits = ZipLimits(),
) -> Iterator[tuple[zipfile.ZipFile, float]]:
    """Open a ZIP stored in object storage with fast local-file path when available."""
    if size_bytes > limits.max_zip_bytes:
        raise ZipArchiveError(
            413,
            "zip_bomb_detected",
            f"ZIP 压缩包体积超过限制（最大 {limits.max_zip_bytes // MIB} MB）。",
            {"size_bytes": size_bytes, "max_zip_bytes": limits.max_zip_bytes},
        )
    deadline = monotonic() + limits.timeout_seconds
    local_resolver = getattr(storage, "_resolve", None)
    fh: BinaryIO | StorageSeekableFile | None = None
    should_close_fh = False
    try:
        if callable(local_resolver):
            try:
                resolved = local_resolver(object_key)
                if isinstance(resolved, Path) and resolved.is_file():
                    fh = resolved.open("rb")
                    should_close_fh = True
            except Exception:
                fh = None
        if fh is None:
            fh = StorageSeekableFile(storage, object_key, size_bytes, deadline=deadline)
        try:
            with zipfile.ZipFile(fh, "r") as zf:  # type: ignore[arg-type]
                if len(zf.infolist()) > limits.max_raw_entries:
                    raise ZipArchiveError(
                        413,
                        "zip_bomb_detected",
                        f"压缩包原始条目数超过安全上限（最多 {limits.max_raw_entries} 条）。",
                        {"raw_entries": len(zf.infolist()), "limit": limits.max_raw_entries},
                    )
                yield zf, deadline
        except ZipArchiveError:
            raise
        except RuntimeError as exc:
            msg = str(exc).casefold()
            if "encrypted" in msg or "password" in msg:
                raise ZipArchiveError(422, "zip_encrypted", ENCRYPTED_ZIP_MESSAGE) from exc
            raise ZipArchiveError(
                422,
                "zip_corrupt",
                "ZIP 压缩包已损坏或格式不受支持，请重新打包后上传。",
            ) from exc
        except (zipfile.BadZipFile, EOFError, DeflateError, NotImplementedError, OSError) as exc:
            raise ZipArchiveError(
                422,
                "zip_corrupt",
                "ZIP 压缩包已损坏或不是有效的 ZIP 文件。",
            ) from exc
    finally:
        if should_close_fh and fh is not None:
            try:
                fh.close()  # type: ignore[union-attr]
            except OSError:
                pass


def _inspect_open_zip(
    zf: zipfile.ZipFile,
    *,
    archive_size_bytes: int,
    limits: ZipLimits,
) -> ZipManifest:
    infos = zf.infolist()
    if len(infos) > limits.max_raw_entries:
        raise ZipArchiveError(
            413,
            "zip_bomb_detected",
            f"压缩包原始条目数超过安全上限（最多 {limits.max_raw_entries} 条）。",
            {"raw_entries": len(infos), "limit": limits.max_raw_entries},
        )

    entries: list[ZipEntryInfo] = []
    extensions: dict[str, int] = {}
    skipped_junk = 0
    directory_count = 0
    total_uncompressed = 0
    seen_paths: set[str] = set()

    for idx, info in enumerate(infos):
        decoded = decode_zip_filename(info)
        normalized = validate_zip_entry_safety(info, decoded, limits=limits)
        if not normalized or is_junk_zip_entry(decoded):
            skipped_junk += 1
            continue
        if info.is_dir():
            directory_count += 1
            continue

        _check_entry_encryption_and_method(info, normalized)

        if info.file_size > limits.max_single_file_bytes:
            raise ZipArchiveError(
                413,
                "zip_bomb_detected",
                f"压缩包内单文件「{normalized}」解压体积超过限制（最大 {limits.max_single_file_bytes // MIB} MB）。",
                {
                    "path": normalized,
                    "size_bytes": info.file_size,
                    "limit": limits.max_single_file_bytes,
                },
            )
        _check_compression_ratio(
            info.file_size,
            info.compress_size,
            limits=limits,
            path=normalized,
        )

        total_uncompressed += info.file_size
        if total_uncompressed > limits.max_total_uncompressed_bytes:
            raise ZipArchiveError(
                413,
                "zip_bomb_detected",
                f"压缩包总解压体积超过安全限制（最大 {limits.max_total_uncompressed_bytes // MIB} MB）。",
                {
                    "total_uncompressed_bytes": total_uncompressed,
                    "limit": limits.max_total_uncompressed_bytes,
                },
            )

        if len(entries) >= limits.max_files:
            raise ZipArchiveError(
                413,
                "zip_bomb_detected",
                f"压缩包包含过多文件（超过上限 {limits.max_files} 个），请分批打包上传。",
                {"limit": limits.max_files},
            )

        if normalized in seen_paths:
            continue
        seen_paths.add(normalized)

        ext = PurePosixPath(normalized).suffix.casefold()
        ext_key = ext or "(no_ext)"
        extensions[ext_key] = extensions.get(ext_key, 0) + 1
        entries.append(
            ZipEntryInfo(
                index=idx,
                raw_filename=info.filename,
                path=normalized,
                size_bytes=info.file_size,
                compress_size=info.compress_size,
                extension=ext,
                is_text=ext in READABLE_TEXT_EXTENSIONS,
                is_document=ext in READABLE_DOCUMENT_EXTENSIONS,
                is_image=ext in READABLE_IMAGE_EXTENSIONS,
                is_blocked_executable=ext in SPECIAL_BINARY_EXTENSIONS,
            )
        )

    return ZipManifest(
        archive_size_bytes=archive_size_bytes,
        total_files=len(entries),
        total_uncompressed_bytes=total_uncompressed,
        skipped_junk_count=skipped_junk,
        directory_count=directory_count,
        extensions=dict(sorted(extensions.items(), key=lambda kv: (-kv[1], kv[0]))),
        entries=entries,
    )


def inspect_zip_bytes(
    payload: bytes,
    *,
    limits: ZipLimits = ZipLimits(),
) -> ZipManifest:
    """Inspect a ZIP archive from raw bytes (useful for unit tests and in-memory buffers)."""
    if len(payload) > limits.max_zip_bytes:
        raise ZipArchiveError(
            413,
            "zip_bomb_detected",
            f"ZIP 压缩包体积超过限制（最大 {limits.max_zip_bytes // MIB} MB）。",
        )
    try:
        with zipfile.ZipFile(io.BytesIO(payload), "r") as zf:
            return _inspect_open_zip(zf, archive_size_bytes=len(payload), limits=limits)
    except ZipArchiveError:
        raise
    except RuntimeError as exc:
        if "encrypted" in str(exc).casefold() or "password" in str(exc).casefold():
            raise ZipArchiveError(422, "zip_encrypted", ENCRYPTED_ZIP_MESSAGE) from exc
        raise ZipArchiveError(422, "zip_corrupt", "ZIP 压缩包已损坏或格式不受支持。") from exc
    except (zipfile.BadZipFile, EOFError, DeflateError, NotImplementedError, OSError) as exc:
        raise ZipArchiveError(422, "zip_corrupt", "ZIP 压缩包已损坏或不是有效的 ZIP 文件。") from exc


def inspect_zip_from_storage(
    storage: ObjectStoragePort,
    record: FileRecord,
    *,
    limits: ZipLimits = ZipLimits(),
) -> ZipManifest:
    """Inspect a stored ``FileRecord`` ZIP archive without loading the whole archive into RAM."""
    cache_key = (record.object_key, record.sha256, record.size_bytes, limits)
    cached = _ZIP_MANIFEST_CACHE.get(cache_key)
    if cached is not None:
        return cached
    with open_stored_zip(storage, record.object_key, record.size_bytes, limits=limits) as (zf, _deadline):
        manifest = _inspect_open_zip(zf, archive_size_bytes=record.size_bytes, limits=limits)
    _ZIP_MANIFEST_CACHE.put(cache_key, manifest)
    return manifest


def _resolve_manifest_entry(
    manifest: ZipManifest,
    *,
    entry_path: str | None = None,
    entry_index: int | None = None,
) -> ZipEntryInfo:
    if entry_index is not None:
        for entry in manifest.entries:
            if entry.index == entry_index:
                return entry
        raise ZipArchiveError(
            404,
            "zip_entry_not_found",
            f"压缩包中未找到索引为 {entry_index} 的文件。",
            {"entry_index": entry_index},
        )
    raw = (entry_path or "").strip()
    if not raw:
        raise ZipArchiveError(
            422,
            "invalid_tool_arguments",
            "请指定要读取的压缩包内文件路径（entry_path / locator）。",
        )
    target = unicodedata.normalize("NFC", raw.replace("\\", "/").lstrip("./"))
    # 1. Exact path match.
    for entry in manifest.entries:
        if entry.path == target:
            return entry
    # 2. Case-insensitive path match.
    folded = target.casefold()
    ci_matches = [entry for entry in manifest.entries if entry.path.casefold() == folded]
    if len(ci_matches) == 1:
        return ci_matches[0]
    # 3. Unique basename match (handy when user/model asks for "lecture1.pdf").
    base_matches = [
        entry
        for entry in manifest.entries
        if PurePosixPath(entry.path).name.casefold() == folded
    ]
    if len(base_matches) == 1:
        return base_matches[0]
    if len(base_matches) > 1:
        raise ZipArchiveError(
            422,
            "zip_entry_ambiguous",
            f"压缩包内有多个同名文件匹配「{raw}」，请使用完整包内路径。",
            {"candidates": [e.path for e in base_matches[:10]]},
        )
    raise ZipArchiveError(
        404,
        "zip_entry_not_found",
        f"压缩包中未找到文件「{raw}」。请先查看压缩包目录清单确认精确路径。",
        {"requested_path": raw},
    )


def _read_member_stream_bounded(
    zf: zipfile.ZipFile,
    info: zipfile.ZipInfo,
    entry: ZipEntryInfo,
    *,
    deadline: float,
    limits: ZipLimits,
    single_limit_override: int | None = None,
) -> bytes:
    max_single = min(
        limits.max_single_file_bytes,
        single_limit_override if single_limit_override is not None else limits.max_single_file_bytes,
    )
    buf = bytearray()
    try:
        with zf.open(info, "r") as stream:
            while chunk := stream.read(64 * 1024):
                if monotonic() > deadline:
                    raise ZipArchiveError(
                        413,
                        "zip_timeout",
                        f"读取压缩包内文件「{entry.path}」超时。",
                        {"path": entry.path},
                    )
                if len(buf) + len(chunk) > max_single:
                    raise ZipArchiveError(
                        413,
                        "zip_bomb_detected",
                        f"文件「{entry.path}」实际解压体积超过单文件上限（{max_single // MIB} MB），已中止读取。",
                        {"path": entry.path, "limit": max_single},
                    )
                buf.extend(chunk)
    except ZipArchiveError:
        raise
    except RuntimeError as exc:
        if "encrypted" in str(exc).casefold() or "password" in str(exc).casefold():
            raise ZipArchiveError(422, "zip_encrypted", ENCRYPTED_ZIP_MESSAGE) from exc
        raise ZipArchiveError(
            422,
            "zip_corrupt",
            f"无法读取压缩包条目「{entry.path}」：{exc}",
            {"path": entry.path},
        ) from exc
    except (zipfile.BadZipFile, EOFError, DeflateError, NotImplementedError, OSError) as exc:
        raise ZipArchiveError(
            422,
            "zip_corrupt",
            f"压缩包条目「{entry.path}」数据已损坏。",
            {"path": entry.path},
        ) from exc

    # Verify actual decompressed ratio to defeat spoofed ZIP central directory headers.
    _check_compression_ratio(len(buf), info.compress_size, limits=limits, path=entry.path)
    return bytes(buf)


def decode_text_bytes(raw: bytes) -> tuple[str, str]:
    """Decode text bytes trying UTF-8 (with BOM), GB18030, Big5, then Latin-1."""
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "big5"):
        try:
            return raw.decode(encoding), encoding
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1", errors="replace"), "latin-1"


def _parse_member_to_payload(
    entry: ZipEntryInfo,
    raw_bytes: bytes,
    *,
    page: int | None = None,
    page_end: int | None = None,
    offset: int = 0,
    max_chars: int = 8000,
) -> tuple[dict[str, Any], bytes | None]:
    """Convert raw member bytes into a structured model-readable payload.

    Returns ``(result_dict, image_bytes_or_none)``.
    """
    clamped_max_chars = max(200, min(24_000, int(max_chars or 8000)))
    clamped_offset = max(0, int(offset or 0))

    if entry.is_blocked_executable:
        return (
            {
                "ok": False,
                "code": "zip_member_blocked",
                "entry_path": entry.path,
                "error": f"文件「{entry.path}」为可执行程序或镜像文件，出于安全策略禁止读取。",
            },
            None,
        )

    if entry.is_image:
        guessed_mime, _ = mimetypes.guess_type(entry.path)
        return (
            {
                "ok": True,
                "kind": "image",
                "entry_path": entry.path,
                "size_bytes": len(raw_bytes),
                "mime_type": guessed_mime or "image/png",
            },
            raw_bytes,
        )

    if entry.is_text:
        text, encoding = decode_text_bytes(raw_bytes)
        total_chars = len(text)
        sliced = text[clamped_offset : clamped_offset + clamped_max_chars]
        next_offset = clamped_offset + len(sliced)
        truncated = next_offset < total_chars
        return (
            {
                "ok": True,
                "kind": "text",
                "entry_path": entry.path,
                "size_bytes": len(raw_bytes),
                "encoding": encoding,
                "total_chars": total_chars,
                "offset": clamped_offset,
                "next_offset": next_offset if truncated else None,
                "truncated": truncated,
                "text": sliced,
            },
            None,
        )

    if entry.is_document:
        push_start: int | None = None
        push_end: int | None = None
        if page is not None or page_end is not None:
            push_start = max(1, int(page)) if page is not None else 1
            push_end = max(push_start, int(page_end if page_end is not None else push_start))
        try:
            parsed = parse_document(
                PurePosixPath(entry.path).name,
                raw_bytes,
                page_start=push_start if entry.extension in {".pdf", ".pptx"} else None,
                page_end=push_end if entry.extension in {".pdf", ".pptx"} else None,
                allow_empty=True,
            )
        except (DocumentParseError, ProcessorUnavailable) as exc:
            return (
                {
                    "ok": False,
                    "code": "zip_member_parse_failed",
                    "entry_path": entry.path,
                    "size_bytes": len(raw_bytes),
                    "error": f"无法解析压缩包内文档「{entry.path}」：{exc}",
                },
                None,
            )

        selected_chunks = list(parsed.chunks)
        page_count = parsed.metadata.get("page_count")

        # Scanned / image-only PDF fallback inside ZIP archive.
        if entry.extension == ".pdf" and not selected_chunks and isinstance(page_count, int) and page_count > 0:
            render_start = push_start if push_start is not None else 1
            render_end = min(
                page_count,
                min(push_end if push_end is not None else render_start, render_start + 2),
            )
            if render_start <= page_count:
                rendered, renderer_name = render_pdf_pages_to_png(
                    raw_bytes,
                    page_start=render_start,
                    page_end=render_end,
                    max_pages=3,
                )
                if rendered:
                    page_nums = [p for p, _, _ in rendered]
                    primary_bytes = rendered[0][1]
                    primary_mime = rendered[0][2]
                    res_payload: dict[str, Any] = {
                        "ok": True,
                        "kind": "document",
                        "entry_path": entry.path,
                        "size_bytes": len(raw_bytes),
                        "parser": parsed.parser_name,
                        "page_count": page_count,
                        "scanned_pdf": True,
                        "rendered_pages": page_nums,
                        "renderer": renderer_name,
                        "mime_type": primary_mime,
                        "text": "",
                        "note": (
                            f"压缩包内 PDF「{entry.path}」第 {page_nums[0]}-{page_nums[-1]} 页未检测到可提取文字（疑似扫描版/纯图片 PDF），"
                            f"已通过本地渲染器（{renderer_name}）将页面渲染为图片随结果返回。"
                        ),
                    }
                    if len(rendered) > 1:
                        res_payload["_extra_rendered_images"] = [
                            (p, b, m) for p, b, m in rendered[1:]
                        ]
                    return res_payload, primary_bytes
                return (
                    {
                        "ok": True,
                        "kind": "document",
                        "entry_path": entry.path,
                        "size_bytes": len(raw_bytes),
                        "parser": parsed.parser_name,
                        "page_count": page_count,
                        "scanned_pdf": True,
                        "text": "",
                        "note": (
                            f"压缩包内 PDF「{entry.path}」（共 {page_count} 页）所请求页未检测到可提取文字（疑似扫描版/纯图片 PDF），"
                            "且当前环境未安装本地 PDF 页面渲染器，请让用户提供对应页面截图或安装本地渲染/OCR 工具。"
                        ),
                    },
                    None,
                )

        if not selected_chunks and entry.extension != ".pdf":
            return (
                {
                    "ok": False,
                    "code": "zip_member_parse_failed",
                    "entry_path": entry.path,
                    "size_bytes": len(raw_bytes),
                    "error": f"无法解析压缩包内文档「{entry.path}」：The document contains no extractable text",
                },
                None,
            )

        has_paged_locators = any(
            chunk.locator.startswith(("page:", "slide:")) for chunk in selected_chunks
        )
        if page is not None and has_paged_locators:
            start_page = max(1, int(page))
            end_page = max(start_page, int(page_end if page_end is not None else start_page))
            filtered = []
            for chunk in selected_chunks:
                loc = chunk.locator
                if loc.startswith(("page:", "slide:")):
                    try:
                        num = int(loc.split(":", 1)[1].split("!", 1)[0])
                    except ValueError:
                        continue
                    if start_page <= num <= end_page:
                        filtered.append(chunk)
            selected_chunks = filtered

        rendered_parts = [f"[{chunk.locator}]\n{chunk.content}" for chunk in selected_chunks]
        full_text = "\n\n".join(rendered_parts)
        total_chars = len(full_text)
        sliced = full_text[clamped_offset : clamped_offset + clamped_max_chars]
        next_offset = clamped_offset + len(sliced)
        truncated = next_offset < total_chars
        result: dict[str, Any] = {
            "ok": True,
            "kind": "document",
            "entry_path": entry.path,
            "size_bytes": len(raw_bytes),
            "parser": parsed.parser_name,
            "chunk_count": len(parsed.chunks),
            "total_chars": total_chars,
            "offset": clamped_offset,
            "next_offset": next_offset if truncated else None,
            "truncated": truncated,
            "text": sliced,
        }
        if page_count is not None:
            result["page_count"] = page_count
            result["total_pages"] = page_count
        if page is not None and has_paged_locators:
            result["page_range"] = [max(1, int(page)), max(int(page), int(page_end or page))]
        if parsed.metadata.get("pdf_outline"):
            result["outline"] = parsed.metadata["pdf_outline"][:60]
        return result, None

    # Fallback: try small unknown-extension files as UTF-8 text if <= 512 KiB and no NUL bytes.
    if len(raw_bytes) <= 512 * 1024 and b"\x00" not in raw_bytes[:4096]:
        try:
            text = raw_bytes.decode("utf-8")
            total_chars = len(text)
            sliced = text[clamped_offset : clamped_offset + clamped_max_chars]
            next_offset = clamped_offset + len(sliced)
            truncated = next_offset < total_chars
            return (
                {
                    "ok": True,
                    "kind": "text",
                    "entry_path": entry.path,
                    "size_bytes": len(raw_bytes),
                    "encoding": "utf-8",
                    "total_chars": total_chars,
                    "offset": clamped_offset,
                    "next_offset": next_offset if truncated else None,
                    "truncated": truncated,
                    "text": sliced,
                },
                None,
            )
        except UnicodeDecodeError:
            pass

    return (
        {
            "ok": False,
            "code": "zip_member_unsupported",
            "entry_path": entry.path,
            "size_bytes": len(raw_bytes),
            "extension": entry.extension,
            "error": f"压缩包内文件「{entry.path}」（{entry.extension or '无扩展名'}）暂不支持直接提取文本。",
        },
        None,
    )


def read_zip_member_from_storage(
    storage: ObjectStoragePort,
    record: FileRecord,
    *,
    entry_path: str | None = None,
    entry_index: int | None = None,
    page: int | None = None,
    page_end: int | None = None,
    offset: int = 0,
    max_chars: int = 8000,
    limits: ZipLimits = ZipLimits(),
) -> tuple[dict[str, Any], bytes | None]:
    """Safely extract and parse a single member from a stored ZIP archive (with LRU/TTL caching)."""
    manifest_cache_key = (record.object_key, record.sha256, record.size_bytes, limits)
    cached_manifest = _ZIP_MANIFEST_CACHE.get(manifest_cache_key)
    raw_bytes: bytes | None = None
    entry: ZipEntryInfo | None = None

    if cached_manifest is not None:
        entry = _resolve_manifest_entry(
            cached_manifest, entry_path=entry_path, entry_index=entry_index
        )
        member_key = (record.object_key, record.sha256, entry.path, limits)
        cached_bytes = _ZIP_MEMBER_BYTES_CACHE.get(member_key)
        if cached_bytes is not None:
            raw_bytes = cached_bytes

    if raw_bytes is None or entry is None:
        with open_stored_zip(storage, record.object_key, record.size_bytes, limits=limits) as (zf, deadline):
            manifest = _inspect_open_zip(zf, archive_size_bytes=record.size_bytes, limits=limits)
            _ZIP_MANIFEST_CACHE.put(manifest_cache_key, manifest)
            entry = _resolve_manifest_entry(manifest, entry_path=entry_path, entry_index=entry_index)
            member_key = (record.object_key, record.sha256, entry.path, limits)
            cached_bytes = _ZIP_MEMBER_BYTES_CACHE.get(member_key)
            if cached_bytes is not None:
                raw_bytes = cached_bytes
            else:
                info = zf.infolist()[entry.index]
                raw_bytes = _read_member_stream_bounded(zf, info, entry, deadline=deadline, limits=limits)
                _ZIP_MEMBER_BYTES_CACHE.put(member_key, raw_bytes, size_bytes=len(raw_bytes))

    payload, image_bytes = _parse_member_to_payload(
        entry,
        raw_bytes,
        page=page,
        page_end=page_end,
        offset=offset,
        max_chars=max_chars,
    )
    payload.setdefault("file_id", record.id)
    payload.setdefault("archive_filename", record.original_name)
    return payload, image_bytes


def preview_zip_text_highlights(
    storage: ObjectStoragePort,
    record: FileRecord,
    *,
    max_files: int = 3,
    max_total_chars: int = 3000,
    max_member_bytes: int = 256 * 1024,
    limits: ZipLimits = ZipLimits(),
) -> tuple[ZipManifest, list[dict[str, Any]]]:
    """Inspect a ZIP and collect bounded previews of small README/Markdown/text files."""
    previews: list[dict[str, Any]] = []
    with open_stored_zip(storage, record.object_key, record.size_bytes, limits=limits) as (zf, deadline):
        manifest = _inspect_open_zip(zf, archive_size_bytes=record.size_bytes, limits=limits)
        candidates = [
            entry
            for entry in manifest.entries
            if entry.is_text and 0 < entry.size_bytes <= max_member_bytes
        ]
        # Prioritize README / index / syllabus / overview markdown files first.
        def _priority(entry: ZipEntryInfo) -> tuple[int, int, str]:
            name_low = PurePosixPath(entry.path).name.casefold()
            is_readme = 0 if any(k in name_low for k in ("readme", "syllabus", "outline", "index", "目录", "大纲", "总览")) else 1
            is_md = 0 if entry.extension in {".md", ".markdown", ".txt"} else 1
            return (is_readme, is_md, entry.path)

        candidates.sort(key=_priority)
        remaining = max_total_chars
        for entry in candidates[:max_files]:
            if remaining < 120:
                break
            try:
                info = zf.infolist()[entry.index]
                raw = _read_member_stream_bounded(
                    zf,
                    info,
                    entry,
                    deadline=deadline,
                    limits=limits,
                    single_limit_override=max_member_bytes,
                )
                text, _enc = decode_text_bytes(raw)
                snippet = text.strip()[:remaining]
                if snippet:
                    previews.append(
                        {
                            "path": entry.path,
                            "preview": snippet,
                            "truncated": len(text.strip()) > len(snippet),
                        }
                    )
                    remaining -= len(snippet)
            except Exception:
                continue
    return manifest, previews


def _human_size(size_bytes: int) -> str:
    if size_bytes >= MIB:
        return f"{size_bytes / MIB:.2f} MB"
    if size_bytes >= 1024:
        return f"{size_bytes / 1024:.1f} KB"
    return f"{size_bytes} B"


def format_zip_manifest_for_prompt(
    storage: ObjectStoragePort,
    record: FileRecord,
    *,
    max_listed_entries: int = 50,
    limits: ZipLimits = ZipLimits(),
) -> str:
    """Build a concise, safe prompt summary for a ZIP attachment (never raises)."""
    try:
        manifest = inspect_zip_from_storage(storage, record, limits=limits)
    except ZipArchiveError as exc:
        return (
            f"- ZIP 压缩包 file_id={record.id} 文件名={record.original_name} "
            f"（{_human_size(record.size_bytes)}）：无法解析，原因={exc.code}：{exc.message}。"
            "请直接用中文向用户说明上述原因，无需尝试沙箱解压。"
        )
    except Exception as exc:
        logger.warning("Failed to inspect ZIP attachment %s: %s", record.id, exc)
        return (
            f"- ZIP 压缩包 file_id={record.id} 文件名={record.original_name}："
            "目录预检失败，可调用 lg_file_search_and_read(action='inspect', file_id=...) 获取详情。"
        )

    ext_summary = ", ".join(f"{ext}×{cnt}" for ext, cnt in list(manifest.extensions.items())[:10])
    header = (
        f"- ZIP 压缩包 file_id={record.id} 文件名={record.original_name} "
        f"（压缩 {_human_size(manifest.archive_size_bytes)} / 解压 {_human_size(manifest.total_uncompressed_bytes)}，"
        f"共 {manifest.total_files} 个有效文件：{ext_summary or '空'}）。"
        "**无需 Docker 沙箱即可直接读取/解包**："
        f"调用 `lg_file_search_and_read(action='read', file_id='{record.id}', locator='<包内路径>')`（PDF 可附 `page`/`page_end`）按需读取任意子文件，"
        f"或调用 `lg_file_search_and_read(action='extract', file_id='{record.id}')` 将包内资料批量导入工作区资料库。"
    )
    lines = [header, "  包内文件清单："]
    for entry in manifest.entries[:max_listed_entries]:
        tag = "可读" if entry.parseable else "二进制"
        lines.append(f"  - {entry.path} ({_human_size(entry.size_bytes)}, {tag})")
    if len(manifest.entries) > max_listed_entries:
        lines.append(
            f"  - ... 其余 {len(manifest.entries) - max_listed_entries} 个文件，"
            f"可调用 lg_file_search_and_read(action='inspect', file_id='{record.id}') 查看完整目录。"
        )
    return "\n".join(lines)


def _classify_parse_capability(filename: str) -> str:
    ext = Path(filename).suffix.casefold()
    if ext in LOCAL_TEXT_EXTENSIONS:
        return "local_text"
    if ext in BUILT_IN_DOCUMENT_EXTENSIONS:
        return "built_in_document"
    if ext in ISOLATED_DOCUMENT_EXTENSIONS:
        return "isolated_converter_required"
    if ext in OPTIONAL_IMAGE_EXTENSIONS:
        return "optional_processor"
    if ext == ".ppt":
        return "isolated_converter_required"
    return "attachment_only"


def _sanitize_folder_segment(segment: str) -> str:
    cleaned = unicodedata.normalize("NFC", segment.strip())
    cleaned = "".join("_" if (ch in '/\\:*?"<>|' or ord(ch) < 32 or ord(ch) == 127) else ch for ch in cleaned)
    cleaned = cleaned.strip(" .")
    if not cleaned or cleaned in {".", ".."}:
        return "extracted"
    return cleaned[:76]


def _ensure_library_folder(
    db: Session,
    *,
    workspace_id: str,
    actor_id: str,
    raw_path: str,
) -> FileLibraryFolder | None:
    parts = [_sanitize_folder_segment(part) for part in raw_path.split("/") if part.strip()]
    if not parts:
        return None
    parts = parts[:8]
    current: FileLibraryFolder | None = None
    built: list[str] = []
    for part in parts:
        built.append(part)
        path = "/".join(built)
        if len(path) > 500:
            break
        key = path.casefold()
        existing = db.scalar(
            select(FileLibraryFolder).where(
                FileLibraryFolder.workspace_id == workspace_id,
                FileLibraryFolder.path_key == key,
            )
        )
        if existing is None:
            existing = FileLibraryFolder(
                id=new_id(),
                workspace_id=workspace_id,
                path=path,
                path_key=key,
            )
            db.add(existing)
            db.flush()
        current = existing
    return current


def _store_bytes_sync(
    storage: ObjectStoragePort,
    *,
    workspace_id: str,
    original_name: str,
    data: bytes,
) -> tuple[str, str, int]:
    """Persist bytes into ObjectStoragePort synchronously (works for local and async stores)."""
    digest = hashlib.sha256(data).hexdigest()
    size_bytes = len(data)
    # Fast sync path for LocalObjectStorageProvider.
    local_resolver = getattr(storage, "_resolve", None)
    if callable(local_resolver):
        from app.providers.local.storage import safe_filename

        object_key = f"{safe_filename(workspace_id)}/{uuid4()}-{safe_filename(original_name)}"
        target = local_resolver(object_key)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return object_key, digest, size_bytes

    # Generic async ObjectStoragePort fallback (e.g. MinIO/S3).
    import asyncio

    async def _one_chunk():
        yield data

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        stored = asyncio.run(storage.store(workspace_id, original_name, _one_chunk(), max(size_bytes, 1)))
        return stored.object_key, stored.sha256, stored.size_bytes

    # If called from an active event loop thread, execute in a short worker thread.
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=1) as pool:
        stored = pool.submit(
            lambda: asyncio.run(storage.store(workspace_id, original_name, _one_chunk(), max(size_bytes, 1)))
        ).result()
    return stored.object_key, stored.sha256, stored.size_bytes


def extract_zip_to_workspace(
    db: Session,
    *,
    workspace_id: str,
    actor_id: str,
    settings: Settings,
    archive_record: FileRecord,
    chat_session_id: str | None = None,
    paths: list[str] | None = None,
    path_filter: str | None = None,
    folder_name: str | None = None,
    max_extract_files: int | None = None,
    limits: ZipLimits = ZipLimits(),
    commit: bool = True,
) -> dict[str, Any]:
    """Safely unpack a stored ZIP into workspace ``FileRecord``s and optional session workspace.

    - Never relies on Docker sandbox or shell commands.
    - Enforces full Zip Slip, Zip Bomb, encryption, and executable-file blocking.
    - Deduplicates against existing workspace files by ``(original_name, sha256)``.
    - Assigns accurate ``parse_capability`` so extracted PDFs/DOCX/PPTX/MD can
      be deeply read or indexed immediately.
    """
    from app.services.files import FileService
    from app.services.session_workspace import SessionWorkspaceService

    storage = object_storage_provider(db, workspace_id, settings)
    file_service = FileService(db, workspace_id, actor_id, settings)
    session_ws = (
        SessionWorkspaceService(db, workspace_id, actor_id, settings)
        if chat_session_id
        else None
    )

    root_folder_label = _sanitize_folder_segment(
        folder_name or Path(archive_record.original_name).stem or "extracted_zip"
    )

    extracted: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    total_extracted_bytes = 0
    newly_stored_keys: list[str] = []
    staged: list[dict[str, Any]] = []
    reserved_names: set[str] = set()

    def _cleanup_orphans() -> None:
        for key in newly_stored_keys:
            try:
                storage.delete(key)
            except Exception:
                logger.warning("Failed to clean up orphan object %s during ZIP extract rollback", key)

    try:
        # Phase 1 (ZERO DB write lock): decompress, hash, and persist new blobs to object storage.
        with open_stored_zip(storage, archive_record.object_key, archive_record.size_bytes, limits=limits) as (zf, deadline):
            manifest = _inspect_open_zip(zf, archive_size_bytes=archive_record.size_bytes, limits=limits)

            selected = list(manifest.entries)
            if paths:
                requested = [
                    unicodedata.normalize("NFC", p.strip().replace("\\", "/").lstrip("./"))
                    for p in paths
                    if isinstance(p, str) and p.strip()
                ]
                requested_set = {p.casefold() for p in requested}
                selected = [
                    entry
                    for entry in selected
                    if entry.path.casefold() in requested_set
                    or PurePosixPath(entry.path).name.casefold() in requested_set
                ]
            elif path_filter and path_filter.strip():
                needle = path_filter.strip().casefold()
                selected = [entry for entry in selected if needle in entry.path.casefold()]

            if max_extract_files is not None and max_extract_files > 0:
                selected = selected[: int(max_extract_files)]

            infos = zf.infolist()
            for entry in selected:
                if entry.is_blocked_executable:
                    skipped.append(
                        {
                            "archive_path": entry.path,
                            "reason": "blocked_executable",
                            "message": "出于安全策略跳过可执行程序或镜像文件",
                        }
                    )
                    continue

                info = infos[entry.index]
                raw_bytes = _read_member_stream_bounded(zf, info, entry, deadline=deadline, limits=limits)
                total_extracted_bytes += len(raw_bytes)
                if total_extracted_bytes > limits.max_total_uncompressed_bytes:
                    raise ZipArchiveError(
                        413,
                        "zip_bomb_detected",
                        f"累计解压体积超过安全限制（最大 {limits.max_total_uncompressed_bytes // MIB} MB），已中止导入。",
                    )

                rel = PurePosixPath(entry.path)
                filename = rel.name[:255] or f"entry_{entry.index}.bin"
                sub_dir = str(rel.parent) if str(rel.parent) not in {"", "."} else ""
                target_folder_path = f"{root_folder_label}/{sub_dir}" if sub_dir else root_folder_label

                digest = hashlib.sha256(raw_bytes).hexdigest()
                existing = db.scalar(
                    select(FileRecord).where(
                        FileRecord.workspace_id == workspace_id,
                        FileRecord.sha256 == digest,
                        FileRecord.original_name == filename,
                    )
                )
                if existing is not None:
                    staged.append(
                        {
                            "deduped": True,
                            "existing_id": existing.id,
                            "archive_path": entry.path,
                            "target_folder_path": target_folder_path,
                        }
                    )
                    continue

                resolved_name = file_service._unique_original_name(
                    db,
                    workspace_id,
                    filename,
                    digest,
                ) or filename
                # Also disambiguate intra-ZIP duplicate filenames before DB insertion.
                if resolved_name.casefold() in reserved_names:
                    stem = Path(resolved_name).stem
                    suffix = Path(resolved_name).suffix
                    counter = 2
                    while True:
                        candidate = f"{stem} ({counter}){suffix}"[:255]
                        if candidate.casefold() not in reserved_names:
                            resolved_name = candidate
                            break
                        counter += 1
                reserved_names.add(resolved_name.casefold())

                object_key, stored_sha, stored_size = _store_bytes_sync(
                    storage,
                    workspace_id=workspace_id,
                    original_name=resolved_name,
                    data=raw_bytes,
                )
                newly_stored_keys.append(object_key)
                guessed_mime, _ = mimetypes.guess_type(resolved_name)
                capability = _classify_parse_capability(resolved_name)
                staged.append(
                    {
                        "deduped": False,
                        "archive_path": entry.path,
                        "target_folder_path": target_folder_path,
                        "original_name": resolved_name,
                        "object_key": object_key,
                        "mime_type": guessed_mime or "application/octet-stream",
                        "size_bytes": stored_size,
                        "sha256": stored_sha,
                        "parse_capability": capability,
                    }
                )

        # Phase 2 (short DB transaction): write folders, FileRecords, and session links.
        root_folder = _ensure_library_folder(
            db,
            workspace_id=workspace_id,
            actor_id=actor_id,
            raw_path=root_folder_label,
        )
        folder_cache: dict[str, FileLibraryFolder | None] = {root_folder_label: root_folder}

        for item in staged:
            target_folder_path = item["target_folder_path"]
            if target_folder_path not in folder_cache:
                folder_cache[target_folder_path] = (
                    _ensure_library_folder(
                        db,
                        workspace_id=workspace_id,
                        actor_id=actor_id,
                        raw_path=target_folder_path,
                    )
                    or root_folder
                )
            folder = folder_cache[target_folder_path]

            if item["deduped"]:
                record = db.get(FileRecord, item["existing_id"])
                if record is None:
                    continue
                if record.folder_id is None and folder is not None:
                    record.folder_id = folder.id
                deduped = True
            else:
                record = FileRecord(
                    id=new_id(),
                    workspace_id=workspace_id,
                    original_name=item["original_name"],
                    folder_id=folder.id if folder is not None else None,
                    object_key=item["object_key"],
                    mime_type=item["mime_type"],
                    size_bytes=item["size_bytes"],
                    sha256=item["sha256"],
                    storage_status="stored",
                    parse_capability=item["parse_capability"],
                    parse_status="not_requested",
                    source="zip_extract" if chat_session_id else "library_upload",
                    created_by=actor_id,
                    updated_by=actor_id,
                )
                db.add(record)
                db.flush()
                deduped = False

            workspace_path: str | None = None
            if session_ws is not None and chat_session_id:
                try:
                    view = session_ws.link_file_record(
                        chat_session_id=chat_session_id,
                        file=record,
                        role="input",
                        source="zip_extract",
                        materialize_native=False,
                    )
                    workspace_path = view.get("path")
                except Exception:
                    logger.debug("Skipping session workspace link for extracted file %s", record.id, exc_info=True)

            extracted.append(
                {
                    "file_id": record.id,
                    "original_name": record.original_name,
                    "archive_path": item["archive_path"],
                    "folder_path": folder.path if folder is not None else root_folder_label,
                    "mime_type": record.mime_type,
                    "size_bytes": record.size_bytes,
                    "parse_capability": record.parse_capability,
                    "deduped": deduped,
                    **({"workspace_path": workspace_path} if workspace_path else {}),
                }
            )

        if commit:
            db.commit()
        else:
            db.flush()
    except Exception:
        if commit:
            try:
                db.rollback()
            except Exception:
                pass
        _cleanup_orphans()
        raise

    return {
        "ok": True,
        "archive_file_id": archive_record.id,
        "archive_filename": archive_record.original_name,
        "folder_id": root_folder.id if root_folder is not None else None,
        "folder_path": root_folder.path if root_folder is not None else root_folder_label,
        "total_in_archive": manifest.total_files,
        "skipped_junk_count": manifest.skipped_junk_count,
        "extracted_count": len(extracted),
        "skipped_count": len(skipped),
        "total_extracted_bytes": total_extracted_bytes,
        "files": extracted,
        "skipped": skipped,
    }
