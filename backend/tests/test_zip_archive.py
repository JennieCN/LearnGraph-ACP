"""Unit and end-to-end tests for safe, sandbox-free ZIP inspection, reading, and extraction."""

from __future__ import annotations

import base64
import io
import json
import zipfile
from pathlib import Path
from stat import S_IFLNK
from typing import Any
from uuid import uuid4

import mcp.types as mcp_types
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.acp.adapter import _ACP_TUTOR_SYSTEM_PROMPT
from app.acp.context_registry import TurnContext, TurnContextRegistry
from app.acp.mcp_server import build_learngraph_fastmcp
from app.core.config import Settings
from app.core.database import Base
from app.domain.models import (
    ChatSession,
    FileLibraryFolder,
    FileRecord,
    Tenant,
    User,
    Workspace,
)
from app.providers.local.storage import LocalObjectStorageProvider
from app.services.zip_archive import (
    ENCRYPTED_ZIP_MESSAGE,
    ZipArchiveError,
    ZipLimits,
    decode_zip_filename,
    format_zip_manifest_for_prompt,
    inspect_zip_bytes,
    read_zip_member_from_storage,
)

_TINY_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
)


class _RawNameZipInfo(zipfile.ZipInfo):
    """ZipInfo subclass that writes exact raw filename bytes with bit 11 cleared (Windows/legacy ZIP)."""

    def __init__(self, raw_filename_bytes: bytes) -> None:
        super().__init__(raw_filename_bytes.decode("cp437"))
        self._raw_filename_bytes = raw_filename_bytes
        self.flag_bits &= ~0x800

    def _encodeFilenameFlags(self) -> tuple[bytes, int]:  # noqa: N802
        return self._raw_filename_bytes, self.flag_bits & ~0x800


def _make_minimal_pdf(pages: list[str]) -> bytes:
    """Create a valid multi-page PDF with extractable ASCII text."""
    objs: list[bytes] = []
    font_obj_num = 3 + len(pages) * 2
    kids_refs = [f"{3 + i * 2} 0 R" for i in range(len(pages))]
    objs.append(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
    objs.append(
        f"2 0 obj\n<< /Type /Pages /Kids [{' '.join(kids_refs)}] /Count {len(pages)} >>\nendobj\n".encode()
    )
    for i, text in enumerate(pages):
        page_num = 3 + i * 2
        content_num = page_num + 1
        safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        stream = f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET".encode("latin-1")
        objs.append(
            (
                f"{page_num} 0 obj\n"
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                f"/Resources << /Font << /F1 {font_obj_num} 0 R >> >> "
                f"/Contents {content_num} 0 R >>\nendobj\n"
            ).encode()
        )
        objs.append(
            f"{content_num} 0 obj\n<< /Length {len(stream)} >>\nstream\n".encode()
            + stream
            + b"\nendstream\nendobj\n"
        )
    objs.append(
        f"{font_obj_num} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".encode()
    )
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(out.tell())
        out.write(obj)
    xref_pos = out.tell()
    out.write(f"xref\n0 {len(offsets)}\n".encode())
    out.write(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.write(f"{off:010d} 00000 n \n".encode())
    out.write(
        f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode()
    )
    return out.getvalue()


def _make_minimal_docx(paragraphs: list[str]) -> bytes:
    buf = io.BytesIO()
    body = "".join(f"<w:p><w:r><w:t>{p}</w:t></w:r></w:p>" for p in paragraphs)
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body}</w:body></w:document>"
    )
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml.encode("utf-8"))
    return buf.getvalue()


def _build_study_revision_zip(*, include_exe: bool = False) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        # Junk entries (macOS + Windows)
        zf.writestr("__MACOSX/第1章/._笔记.md", b"junk resource fork")
        zf.writestr(".DS_Store", b"junk ds store")
        zf.writestr("lectures/.DS_Store", b"junk nested ds store")
        zf.writestr("Thumbs.db", b"junk thumbs")
        zf.writestr("._appledouble.pdf", b"junk apple double")

        # UTF-8 Chinese path (bit 11 set automatically by Python zipfile)
        zf.writestr(
            "第1章/笔记.md",
            "# 第一章 密码学基础\n\n古典密码与对称加密核心概念。\n".encode("utf-8"),
        )

        # Genuine Windows GBK / CP936 Chinese path (bit 11 NOT set) + GB18030 text body
        zf.writestr(
            _RawNameZipInfo("第2章/真题解答.txt".encode("gb18030")),
            "第二章真题：求模逆元与欧几里得算法。".encode("gb18030"),
        )

        # Genuine Big5 path containing '功' (0xA5 0x5C, whose trail byte is ASCII backslash 0x5C!)
        zf.writestr(
            _RawNameZipInfo("功課/摘要.txt".encode("big5")),
            "Big5 功課摘要內容".encode("utf-8"),
        )

        # Multi-page PDF
        zf.writestr(
            "lectures/ch1.pdf",
            _make_minimal_pdf([
                "Chapter 1 Stream Ciphers and One Time Pad",
                "Page 2 Block Ciphers AES and DES",
            ]),
        )

        # DOCX
        zf.writestr(
            "notes/summary.docx",
            _make_minimal_docx(["RSA Key Generation", "Modular Exponentiation"]),
        )

        # Image
        zf.writestr("diagrams/arch.png", _TINY_PNG_BYTES)

        if include_exe:
            zf.writestr("tools/installer.exe", b"MZfakeexe")
    return buf.getvalue()


def _make_encrypted_flag_zip() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
        zf.writestr("secret.txt", b"encrypted-placeholder")
    raw = bytearray(buf.getvalue())
    lh = raw.find(b"PK\x03\x04")
    assert lh >= 0
    raw[lh + 6] |= 0x01
    cd = raw.find(b"PK\x01\x02")
    assert cd >= 0
    raw[cd + 8] |= 0x01
    return bytes(raw)


# --------------------------------------------------------------------------- #
# 1. Unit tests: Normal ZIP, CJK filename decoding, Junk filtering
# --------------------------------------------------------------------------- #


def test_normal_zip_cjk_decoding_and_junk_filtering(tmp_path: Path) -> None:
    payload = _build_study_revision_zip()
    manifest = inspect_zip_bytes(payload)

    assert manifest.skipped_junk_count == 5
    assert manifest.total_files == 6
    paths = [e.path for e in manifest.entries]
    assert "第1章/笔记.md" in paths
    assert "第2章/真题解答.txt" in paths
    assert "功課/摘要.txt" in paths
    assert "lectures/ch1.pdf" in paths
    assert "notes/summary.docx" in paths
    assert "diagrams/arch.png" in paths
    assert not any("__MACOSX" in p or ".DS_Store" in p or "Thumbs.db" in p for p in paths)

    # Verify reading each member via LocalObjectStorageProvider
    storage = LocalObjectStorageProvider(tmp_path / "storage")
    object_key = "ws-test/study.zip"
    target = storage._resolve(object_key)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)
    record = FileRecord(
        id="zip-file-1",
        workspace_id="ws-test",
        original_name="study.zip",
        object_key=object_key,
        mime_type="application/zip",
        size_bytes=len(payload),
        sha256="a" * 64,
    )

    md_res, md_img = read_zip_member_from_storage(storage, record, entry_path="第1章/笔记.md")
    assert md_res["ok"] is True and md_img is None
    assert "古典密码与对称加密" in md_res["text"]

    gbk_res, _ = read_zip_member_from_storage(storage, record, entry_path="第2章/真题解答.txt")
    assert gbk_res["ok"] is True
    assert gbk_res["encoding"] == "gb18030"
    assert "欧几里得算法" in gbk_res["text"]

    big5_res, _ = read_zip_member_from_storage(storage, record, entry_path="功課/摘要.txt")
    assert big5_res["ok"] is True
    assert "Big5" in big5_res["text"]

    pdf_p1, _ = read_zip_member_from_storage(
        storage, record, entry_path="lectures/ch1.pdf", page=1, page_end=1
    )
    assert pdf_p1["ok"] is True
    assert pdf_p1["page_count"] == 2
    assert "Stream Ciphers" in pdf_p1["text"]
    assert "Block Ciphers" not in pdf_p1["text"]

    pdf_p2, _ = read_zip_member_from_storage(
        storage, record, entry_path="lectures/ch1.pdf", page=2, page_end=2
    )
    assert pdf_p2["ok"] is True
    assert "Block Ciphers" in pdf_p2["text"]

    docx_res, _ = read_zip_member_from_storage(storage, record, entry_path="notes/summary.docx")
    assert docx_res["ok"] is True
    assert "RSA Key Generation" in docx_res["text"]

    img_res, img_bytes = read_zip_member_from_storage(storage, record, entry_path="diagrams/arch.png")
    assert img_res["ok"] is True and img_res["kind"] == "image"
    assert img_bytes == _TINY_PNG_BYTES


def test_decode_zip_filename_utf8_without_flag() -> None:
    """macOS zip tools sometimes emit UTF-8 bytes without setting bit 11."""
    raw = "复习资料/第一章.pdf".encode("utf-8")
    info = zipfile.ZipInfo(raw.decode("cp437"))
    info.flag_bits &= ~0x800
    assert decode_zip_filename(info) == "复习资料/第一章.pdf"


# --------------------------------------------------------------------------- #
# 2. Unit tests: Zip Slip path traversal & symlink rejection
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "bad_path",
    [
        "../outside.txt",
        "subdir/../../escape.txt",
        "/etc/passwd",
        "C:/Windows/win.ini",
        "C:\\Windows\\win.ini",
        "nested\\..\\evil.txt",
    ],
)
def test_zip_slip_paths_rejected(bad_path: str) -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("safe.txt", b"ok")
        zf.writestr(bad_path, b"evil")
    with pytest.raises(ZipArchiveError) as exc_info:
        inspect_zip_bytes(buf.getvalue())
    assert exc_info.value.code == "zip_slip_detected"
    assert exc_info.value.status_code == 422


def test_zip_symlink_rejected() -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        link = zipfile.ZipInfo("evil_link")
        link.create_system = 3
        link.external_attr = (S_IFLNK | 0o777) << 16
        zf.writestr(link, "/etc/passwd")
    with pytest.raises(ZipArchiveError) as exc_info:
        inspect_zip_bytes(buf.getvalue())
    assert exc_info.value.code == "zip_slip_detected"


# --------------------------------------------------------------------------- #
# 3. Unit tests: Zip Bomb (file count, single size, total size, ratio)
# --------------------------------------------------------------------------- #


def test_zip_bomb_too_many_files_rejected() -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for i in range(12):
            zf.writestr(f"f{i}.txt", b"hello")
    with pytest.raises(ZipArchiveError) as exc_info:
        inspect_zip_bytes(buf.getvalue(), limits=ZipLimits(max_files=10))
    assert exc_info.value.code == "zip_bomb_detected"
    assert exc_info.value.status_code == 413


def test_zip_bomb_single_file_size_rejected() -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
        zf.writestr("huge.bin", b"a" * 2048)
    with pytest.raises(ZipArchiveError) as exc_info:
        inspect_zip_bytes(buf.getvalue(), limits=ZipLimits(max_single_file_bytes=1024))
    assert exc_info.value.code == "zip_bomb_detected"
    assert exc_info.value.status_code == 413


def test_zip_bomb_total_uncompressed_size_rejected() -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
        zf.writestr("a.txt", b"a" * 600)
        zf.writestr("b.txt", b"b" * 600)
    with pytest.raises(ZipArchiveError) as exc_info:
        inspect_zip_bytes(
            buf.getvalue(),
            limits=ZipLimits(max_single_file_bytes=1024, max_total_uncompressed_bytes=1000),
        )
    assert exc_info.value.code == "zip_bomb_detected"
    assert exc_info.value.status_code == 413


def test_zip_bomb_high_compression_ratio_rejected() -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        # 2 MiB of zeros compresses to ~2 KiB -> ratio ~1000x >> 100x
        zf.writestr("zeros.txt", b"\x00" * (2 * 1024 * 1024))
    with pytest.raises(ZipArchiveError) as exc_info:
        inspect_zip_bytes(buf.getvalue())
    assert exc_info.value.code == "zip_bomb_detected"
    assert exc_info.value.status_code == 413


# --------------------------------------------------------------------------- #
# 4. Unit tests: Encrypted ZIP friendly Chinese error
# --------------------------------------------------------------------------- #


def test_encrypted_zip_returns_clear_chinese_message() -> None:
    encrypted_bytes = _make_encrypted_flag_zip()
    with pytest.raises(ZipArchiveError) as exc_info:
        inspect_zip_bytes(encrypted_bytes)
    assert exc_info.value.code == "zip_encrypted"
    assert exc_info.value.status_code == 422
    assert exc_info.value.message == ENCRYPTED_ZIP_MESSAGE


# --------------------------------------------------------------------------- #
# 5. End-to-end tests: No Docker sandbox (sandbox_enabled=False) + ACP MCP tools
# --------------------------------------------------------------------------- #


@pytest.fixture
def acp_zip_env(tmp_path: Path):
    db_file = tmp_path / "acp_zip_e2e.db"
    engine = create_engine(
        f"sqlite:///{db_file.as_posix()}",
        connect_args={"check_same_thread": False},
    )
    import app.domain.learning_package_models  # noqa: F401
    import app.domain.memory_event_models  # noqa: F401
    import app.domain.provider_balance_models  # noqa: F401

    Base.metadata.create_all(bind=engine)
    session_factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    settings = Settings(
        env="test",
        database_url=f"sqlite:///{db_file.as_posix()}",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
        sandbox_enabled=False,
        enable_demo_seed=False,
        models_dev_refresh_enabled=False,
    )
    settings.storage_root.mkdir(parents=True, exist_ok=True)
    settings.memory_root.mkdir(parents=True, exist_ok=True)

    with session_factory() as db:
        tenant = Tenant(id=f"ten-{uuid4().hex[:8]}", name="Zip Tenant")
        db.add(tenant)
        user = User(
            id=f"usr-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            username="zip_student",
            username_normalized="zip_student",
            display_name="Zip Student",
            password_hash="unused",
            status="active",
            is_system_admin=True,
        )
        db.add(user)
        workspace = Workspace(
            id=f"ws-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            name="Zip Workspace",
            owner_user_id=user.id,
        )
        db.add(workspace)
        session = ChatSession(
            id=f"sess-{uuid4().hex[:8]}",
            workspace_id=workspace.id,
            title="EE2302 复习",
            status="active",
        )
        db.add(session)
        db.commit()

        storage = LocalObjectStorageProvider(settings.storage_root)

        def _store_zip(name: str, data: bytes) -> FileRecord:
            object_key = f"{workspace.id}/{uuid4().hex}-{name}"
            target = storage._resolve(object_key)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            rec = FileRecord(
                workspace_id=workspace.id,
                original_name=name,
                object_key=object_key,
                mime_type="application/zip",
                size_bytes=len(data),
                sha256=f"{abs(hash((name, len(data)))):064x}"[:64],
                storage_status="stored",
                parse_capability="attachment_only",
                parse_status="not_requested",
                source="chat_attachment",
                created_by=user.id,
                updated_by=user.id,
            )
            db.add(rec)
            db.commit()
            db.refresh(rec)
            return rec

        yield {
            "settings": settings,
            "session_factory": session_factory,
            "tenant_id": tenant.id,
            "workspace_id": workspace.id,
            "user_id": user.id,
            "chat_session_id": session.id,
            "storage": storage,
            "store_zip": _store_zip,
        }

    engine.dispose()


def test_acp_no_sandbox_zip_end_to_end_review_workflow(acp_zip_env: dict[str, Any]) -> None:
    """Full no-Docker workflow: prompt manifest -> inspect -> read MD/GBK/PDF/PNG -> extract -> encrypted error."""
    assert acp_zip_env["settings"].sandbox_enabled is False
    assert "无需 Docker 沙箱" in _ACP_TUTOR_SYSTEM_PROMPT

    study_zip = acp_zip_env["store_zip"](
        "EE2302_Final_Revision.zip",
        _build_study_revision_zip(include_exe=True),
    )
    encrypted_zip = acp_zip_env["store_zip"](
        "locked.zip",
        _make_encrypted_flag_zip(),
    )

    # 1. Prompt context injection works without Docker and lists inner files clearly
    prompt_block = format_zip_manifest_for_prompt(acp_zip_env["storage"], study_zip)
    assert "无需 Docker 沙箱" in prompt_block
    assert "lectures/ch1.pdf" in prompt_block
    assert "第1章/笔记.md" in prompt_block
    assert "第2章/真题解答.txt" in prompt_block
    assert "__MACOSX" not in prompt_block

    encrypted_prompt_block = format_zip_manifest_for_prompt(acp_zip_env["storage"], encrypted_zip)
    assert ENCRYPTED_ZIP_MESSAGE in encrypted_prompt_block

    # 2. Wire up FastMCP server & TurnContext with sandbox_enabled=False
    registry = TurnContextRegistry()
    _mcp, tools = build_learngraph_fastmcp(registry, settings=acp_zip_env["settings"])
    token = registry.register(
        TurnContext(
            workspace_id=acp_zip_env["workspace_id"],
            actor_id=acp_zip_env["user_id"],
            tenant_id=acp_zip_env["tenant_id"],
            chat_session_id=acp_zip_env["chat_session_id"],
            permissions=frozenset(
                {
                    "workspace.read",
                    "workspace.write",
                    "workspace.manage",
                    "session.read",
                    "session.write",
                    "learning.read",
                }
            ),
            session_factory=acp_zip_env["session_factory"],
        )
    )

    # 3. lg_file_search_and_read(action='inspect') returns archive manifest (not empty outline)
    inspect_res = json.loads(
        tools.lg_file_search_and_read(action="inspect", file_id=study_zip.id, _token=token)
    )
    assert inspect_res["ok"] is True
    assert inspect_res["is_archive"] is True
    assert inspect_res["archive"]["total_files"] == 7  # 6 study files + 1 exe
    assert inspect_res["archive"]["skipped_junk_count"] == 5

    # 4. lg_file_search_and_read(action='read') without locator returns manifest + text previews, NO sandbox error
    read_overview = json.loads(
        tools.lg_file_search_and_read(action="read", file_id=study_zip.id, _token=token)
    )
    assert read_overview["is_archive"] is True
    assert "sandbox_exec" not in read_overview["note"]
    assert read_overview["text_previews"]
    assert any("古典密码" in item["preview"] for item in read_overview["text_previews"])

    # 5. lg_file_search_and_read(action='read', locator=...) reads PDF page, MD, GBK TXT, DOCX, and PNG!
    read_pdf = json.loads(
        tools.lg_file_search_and_read(
            action="read",
            file_id=study_zip.id,
            locator="lectures/ch1.pdf",
            page=1,
            page_end=1,
            _token=token,
        )
    )
    assert read_pdf["ok"] is True
    assert read_pdf["kind"] == "document"
    assert "Stream Ciphers" in read_pdf["text"]

    read_gbk = json.loads(
        tools.lg_file_search_and_read(
            action="read",
            file_id=study_zip.id,
            locator="第2章/真题解答.txt",
            _token=token,
        )
    )
    assert read_gbk["ok"] is True
    assert "欧几里得算法" in read_gbk["text"]

    read_img = tools.lg_file_search_and_read(
        action="read",
        file_id=study_zip.id,
        locator="diagrams/arch.png",
        _token=token,
    )
    assert isinstance(read_img, list)
    assert any(isinstance(block, mcp_types.ImageContent) for block in read_img)

    # 6. lg_document_read(action='inspect') also surfaces archive manifest & guidance
    doc_inspect = json.loads(
        tools.lg_document_read(
            action="inspect",
            arguments={"file_id": study_zip.id},
            _token=token,
        )
    )
    assert doc_inspect["is_archive"] is True
    assert doc_inspect["archive_manifest"]["total_files"] == 7

    # 7. lg_file_search_and_read(action='extract') safely unpacks to workspace & session, skips .exe
    extract_res = json.loads(
        tools.lg_file_search_and_read(action="extract", file_id=study_zip.id, _token=token)
    )
    assert extract_res["ok"] is True
    assert extract_res["extracted_count"] == 6
    assert extract_res["skipped_count"] == 1
    assert extract_res["skipped"][0]["reason"] == "blocked_executable"
    extracted_by_name = {f["original_name"]: f for f in extract_res["files"]}
    assert extracted_by_name["ch1.pdf"]["parse_capability"] == "built_in_document"
    assert extracted_by_name["笔记.md"]["parse_capability"] == "local_text"
    assert extracted_by_name["summary.docx"]["parse_capability"] == "built_in_document"

    # Extracted files are persisted in DB with library folders & listed in session files!
    with acp_zip_env["session_factory"]() as db:
        folders = db.scalars(
            select(FileLibraryFolder).where(
                FileLibraryFolder.workspace_id == acp_zip_env["workspace_id"]
            )
        ).all()
        assert any("EE2302_Final_Revision" in f.path for f in folders)

    listed_after = json.loads(
        tools.lg_file_search_and_read(action="list", _token=token)
    )
    listed_names = {item["filename"] for item in listed_after["files"]}
    assert "ch1.pdf" in listed_names
    assert "笔记.md" in listed_names

    # 8. Encrypted ZIP returns friendly Chinese error on inspect, read, and extract (never 500)
    enc_inspect = json.loads(
        tools.lg_file_search_and_read(action="inspect", file_id=encrypted_zip.id, _token=token)
    )
    assert enc_inspect["ok"] is False
    assert enc_inspect["error"] == "zip_encrypted"
    assert enc_inspect["message"] == ENCRYPTED_ZIP_MESSAGE

    enc_read = json.loads(
        tools.lg_file_search_and_read(action="read", file_id=encrypted_zip.id, _token=token)
    )
    assert enc_read["ok"] is False
    assert enc_read["error"] == "zip_encrypted"
    assert enc_read["message"] == ENCRYPTED_ZIP_MESSAGE

    enc_extract = json.loads(
        tools.lg_file_search_and_read(action="extract", file_id=encrypted_zip.id, _token=token)
    )
    assert enc_extract["ok"] is False
    assert enc_extract["error"] == "zip_encrypted"
    assert enc_extract["message"] == ENCRYPTED_ZIP_MESSAGE
