"""Comprehensive regression tests for the full-stack audit P0/P1/P2 backend & script fixes."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import importlib.util
import io
import json
import zipfile
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import mcp.types as mcp_types
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from starlette.requests import Request

from app.acp.adapter import ACPChatStreamRunner, _sanitize_acp_tool_display
from app.acp.context_registry import TurnContext, TurnContextRegistry
from app.acp.mcp_server import build_learngraph_fastmcp
from app.api.deps import get_db
from app.core.config import Settings, get_settings
from app.core.database import Base
from app.core.rate_limit import SlidingWindowRateLimiter, client_ip, enforce_auth_rate_limit
from app.core.security import hash_session_token, new_session_token
from app.domain.models import (
    AuthSession,
    ChatSession,
    FileRecord,
    Goal,
    Graph,
    GraphNode,
    Message,
    SessionWorkspaceEntry,
    Tenant,
    User,
    Workspace,
    utc_now,
)
from app.main import create_app
from app.preview import create_preview_app
from app.providers.local.storage import LocalObjectStorageProvider
from app.services.auth import AuthService
from app.services.chat import ChatService
from app.services.document_parsers import (
    _parse_pdf,
    available_pdf_page_renderer,
    parse_document,
)
from app.services.zip_archive import (
    ZipArchiveError,
    ZipLimits,
    clear_zip_caches,
    extract_zip_to_workspace,
    read_zip_member_from_storage,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
WEB_HOST_PATH = REPO_ROOT / "scripts" / "web_host.py"

_TINY_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
)


def _make_request(
    *,
    peer_host: str | None,
    headers: dict[str, str] | None = None,
) -> Request:
    raw_headers = [
        (k.lower().encode("latin-1"), v.encode("latin-1"))
        for k, v in (headers or {}).items()
    ]
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/auth/login",
        "headers": raw_headers,
        "client": (peer_host, 54321) if peer_host is not None else None,
        "scheme": "http",
    }
    return Request(scope)


def _make_minimal_pdf(pages: list[str]) -> bytes:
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


def _make_scanned_image_pdf(page_count: int = 2) -> bytes:
    """Create a multi-page image-only PDF with zero extractable text."""
    imgs = [Image.new("RGB", (240, 160), color=(30 + i * 40, 90, 180)) for i in range(page_count)]
    buf = io.BytesIO()
    imgs[0].save(buf, format="PDF", save_all=True, append_images=imgs[1:])
    return buf.getvalue()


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


def _make_pptx_with_notes(slides: list[tuple[str, str | None]]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for idx, (body_text, notes_text) in enumerate(slides, start=1):
            slide_xml = (
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
                f"<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{body_text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>"
                "</p:sld>"
            )
            zf.writestr(f"ppt/slides/slide{idx}.xml", slide_xml.encode("utf-8"))
            if notes_text is not None:
                rels_xml = (
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                    '<Relationship Id="rId1" '
                    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" '
                    f'Target="../notesSlides/notesSlide{idx}.xml"/>'
                    "</Relationships>"
                )
                notes_xml = (
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
                    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
                    "<p:cSld><p:spTree>"
                    '<p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>'
                    f"<p:txBody><a:p><a:r><a:t>{notes_text}</a:t></a:r></a:p></p:txBody></p:sp>"
                    '<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>'
                    f"<p:txBody><a:p><a:r><a:t>{idx}</a:t></a:r></a:p></p:txBody></p:sp>"
                    "</p:spTree></p:cSld></p:notes>"
                )
                zf.writestr(f"ppt/slides/_rels/slide{idx}.xml.rels", rels_xml.encode("utf-8"))
                zf.writestr(f"ppt/notesSlides/notesSlide{idx}.xml", notes_xml.encode("utf-8"))
    return buf.getvalue()


@pytest.fixture()
def isolated_env(tmp_path: Path):
    clear_zip_caches()
    db_path = tmp_path / "audit_fixes.db"
    engine = create_engine(
        f"sqlite:///{db_path.as_posix()}",
        connect_args={"check_same_thread": False},
    )
    import app.domain.learning_package_models  # noqa: F401
    import app.domain.memory_event_models  # noqa: F401
    import app.domain.provider_balance_models  # noqa: F401

    Base.metadata.create_all(bind=engine)
    SessionFactory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    settings = Settings(
        _env_file=None,
        env="test",
        database_url=f"sqlite:///{db_path.as_posix()}",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
        sandbox_workspace_root=str(tmp_path / "sandbox"),
        enable_demo_seed=False,
        models_dev_refresh_enabled=False,
        sandbox_enabled=False,
        sandbox_agent_enabled=False,
        auth_session_hours=180 * 24,
    )
    settings.storage_root.mkdir(parents=True, exist_ok=True)
    settings.memory_root.mkdir(parents=True, exist_ok=True)

    with SessionFactory() as db:
        tenant = Tenant(id=f"ten-{uuid4().hex[:8]}", name="Audit Tenant")
        db.add(tenant)
        user = User(
            id=f"usr-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            username="audit_user",
            username_normalized="audit_user",
            display_name="Audit User",
            password_hash="unused",
            status="active",
            is_system_admin=True,
        )
        db.add(user)
        workspace = Workspace(
            id=f"ws-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            name="Audit Workspace",
            owner_user_id=user.id,
        )
        db.add(workspace)
        chat_session = ChatSession(
            id=f"ses-{uuid4().hex[:8]}",
            workspace_id=workspace.id,
            title="Audit Session",
        )
        db.add(chat_session)
        db.commit()

        storage = LocalObjectStorageProvider(settings.storage_root)

        def _store_file(
            name: str,
            raw: bytes,
            *,
            mime: str,
            parse_capability: str = "built_in_document",
            parse_status: str = "not_requested",
        ) -> FileRecord:
            object_key = f"{workspace.id}/{uuid4().hex}-{name}"
            target = storage._resolve(object_key)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
            rec = FileRecord(
                id=f"file-{uuid4().hex[:10]}",
                workspace_id=workspace.id,
                original_name=name,
                object_key=object_key,
                mime_type=mime,
                size_bytes=len(raw),
                sha256=hashlib.sha256(raw).hexdigest(),
                storage_status="stored",
                parse_capability=parse_capability,
                parse_status=parse_status,
                created_by=user.id,
                updated_by=user.id,
            )
            db.add(rec)
            db.commit()
            return rec

        registry = TurnContextRegistry()
        ctx = TurnContext(
            workspace_id=workspace.id,
            actor_id=user.id,
            tenant_id=tenant.id,
            permissions=frozenset({"workspace:read", "workspace:write", "files:read", "files:write"}),
            chat_session_id=chat_session.id,
            user_message_id=f"msg-u-{uuid4().hex[:8]}",
            assistant_message_id=f"msg-a-{uuid4().hex[:8]}",
            assistant_version_id=f"ver-a-{uuid4().hex[:8]}",
            auth_session_id=f"auth-{uuid4().hex[:8]}",
            session_factory=SessionFactory,
        )
        token = registry.register(ctx)
        mcp, tools = build_learngraph_fastmcp(registry, settings=settings)

        yield {
            "db": db,
            "engine": engine,
            "SessionFactory": SessionFactory,
            "settings": settings,
            "tenant": tenant,
            "user": user,
            "workspace": workspace,
            "session": chat_session,
            "storage": storage,
            "store_file": _store_file,
            "registry": registry,
            "ctx": ctx,
            "token": token,
            "mcp": mcp,
            "tools": tools,
        }
    engine.dispose()


# --------------------------------------------------------------------------- #
# P0-1: Rate-limit client_ip anti-spoofing (CF-Connecting-IP + rightmost XFF)
# --------------------------------------------------------------------------- #


def test_rate_limit_client_ip_trusts_cf_and_rightmost_xff_only_from_loopback() -> None:
    # 1. Direct non-loopback client: forged CF-Connecting-IP and XFF MUST be ignored.
    direct_req = _make_request(
        peer_host="198.51.100.77",
        headers={
            "CF-Connecting-IP": "203.0.113.1",
            "X-Forwarded-For": "203.0.113.2, 203.0.113.3",
        },
    )
    assert client_ip(direct_req) == "198.51.100.77"

    # 2. Loopback reverse proxy (127.0.0.1 / ::1): prefers valid CF-Connecting-IP.
    cf_req = _make_request(
        peer_host="127.0.0.1",
        headers={
            "CF-Connecting-IP": " 203.0.113.55 ",
            "X-Forwarded-For": "1.2.3.4, 198.51.100.99",
        },
    )
    assert client_ip(cf_req) == "203.0.113.55"

    # 3. Invalid CF-Connecting-IP falls back to rightmost non-loopback XFF IP.
    xff_req = _make_request(
        peer_host="::1",
        headers={
            "CF-Connecting-IP": "not-an-ip",
            "X-Forwarded-For": "10.0.0.1, 198.51.100.42, 127.0.0.1",
        },
    )
    assert client_ip(xff_req) == "198.51.100.42"

    # 4. Attacker rotating leftmost spoofed XFF still hits the same rate-limit bucket!
    limiter = SlidingWindowRateLimiter(max_requests=2, window_seconds=60)
    for forged_left in ("1.1.1.1", "2.2.2.2"):
        req = _make_request(
            peer_host="127.0.0.1",
            headers={"X-Forwarded-For": f"{forged_left}, 198.51.100.88"},
        )
        enforce_auth_rate_limit(req, limiter)
    third = _make_request(
        peer_host="127.0.0.1",
        headers={"X-Forwarded-For": "3.3.3.3, 198.51.100.88"},
    )
    with pytest.raises(Exception) as exc_info:
        enforce_auth_rate_limit(third, limiter)
    assert getattr(exc_info.value, "status_code", None) == 429


# --------------------------------------------------------------------------- #
# P0-2: ACP _build_image_blocks reads from object storage (no AttributeError)
# --------------------------------------------------------------------------- #


def test_acp_build_image_blocks_reads_object_storage_and_degrades_gracefully(isolated_env) -> None:
    env = isolated_env
    img_rec = env["store_file"](
        "diagram.png",
        _TINY_PNG_BYTES,
        mime="image/png",
        parse_capability="optional_processor",
    )
    # Missing object file should degrade gracefully without crashing the turn.
    missing_rec = FileRecord(
        id="file-missing-img",
        workspace_id=env["workspace"].id,
        original_name="missing.png",
        object_key=f"{env['workspace'].id}/does-not-exist.png",
        mime_type="image/png",
        size_bytes=123,
        sha256="0" * 64,
        storage_status="stored",
        parse_capability="optional_processor",
        parse_status="not_requested",
    )

    chat = ChatService(
        db=env["db"],
        workspace_id=env["workspace"].id,
        actor_id=env["user"].id,
        model_provider=SimpleNamespace(provider_id="acp", model_id="acp-test"),
        tenant_id=env["tenant"].id,
        settings=env["settings"],
    )
    runner = ACPChatStreamRunner(chat)
    blocks = runner._build_image_blocks([img_rec, missing_rec])
    assert len(blocks) == 1
    assert blocks[0].mime_type == "image/png"
    assert base64.b64decode(blocks[0].data) == _TINY_PNG_BYTES


# --------------------------------------------------------------------------- #
# P0-3 & P1-4: Unindexed PDF/DOCX/PPTX lazy read + _parse_pdf page-range only
# --------------------------------------------------------------------------- #


def test_unindexed_documents_directly_readable_and_pdf_parses_only_requested_pages(isolated_env) -> None:
    env = isolated_env
    pdf_bytes = _make_minimal_pdf([f"Unique content on page {i}" for i in range(1, 11)])
    docx_bytes = _make_minimal_docx(["Quantum Mechanics Overview", "Wave Function Collapse"])
    pptx_bytes = _make_pptx_with_notes(
        [
            ("Slide 1 Title: Cryptography", "Remember to mention Kerckhoffs principle."),
            ("Slide 2 Title: AES", None),
        ]
    )

    pdf_rec = env["store_file"]("lecture.pdf", pdf_bytes, mime="application/pdf")
    docx_rec = env["store_file"](
        "notes.docx",
        docx_bytes,
        mime="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    pptx_rec = env["store_file"](
        "deck.pptx",
        pptx_bytes,
        mime="application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )
    tools = env["tools"]
    tok = env["token"]

    # 1. Inspect unindexed PDF -> gets exact total pages without needing background indexing.
    inspected = json.loads(tools.lg_document_read(action="inspect", file_id=pdf_rec.id, _token=tok))
    assert inspected["pages"] == 10
    assert inspected["on_demand_readable"] is True

    # 2. Read pages 4-5 via lg_document_read -> succeeds without 409 document_not_indexed!
    read_pdf = json.loads(
        tools.lg_document_read(
            action="read", file_id=pdf_rec.id, page_start=4, page_end=5, _token=tok
        )
    )
    assert read_pdf["total_pages"] == 10
    assert read_pdf["pages"] == [4, 5]
    joined = "\n".join(c["content"] for c in read_pdf["chunks"])
    assert "page 4" in joined and "page 5" in joined
    assert "page 1" not in joined and "page 10" not in joined

    # 3. Read unindexed PDF/DOCX/PPTX via lg_file_search_and_read (both with & without page).
    fs_pdf = json.loads(
        tools.lg_file_search_and_read(
            action="read", file_id=pdf_rec.id, page=7, page_end=7, _token=tok
        )
    )
    assert fs_pdf["ok"] is True
    assert fs_pdf["total_pages"] == 10
    assert any("page 7" in c["content"] for c in fs_pdf["chunks"])

    fs_pdf_default = json.loads(
        tools.lg_file_search_and_read(action="read", file_id=pdf_rec.id, _token=tok)
    )
    assert fs_pdf_default["total_pages"] == 10
    assert "page 1" in fs_pdf_default["text"]

    fs_docx = json.loads(
        tools.lg_file_search_and_read(action="read", file_id=docx_rec.id, page=1, _token=tok)
    )
    assert fs_docx["ok"] is True
    assert any("Quantum Mechanics" in c["content"] for c in fs_docx["chunks"])

    fs_pptx = json.loads(
        tools.lg_file_search_and_read(action="read", file_id=pptx_rec.id, page=1, _token=tok)
    )
    assert fs_pptx["ok"] is True
    pptx_text = "\n".join(c["content"] for c in fs_pptx["chunks"])
    assert "Cryptography" in pptx_text
    assert "[演讲者备注]" in pptx_text
    assert "Kerckhoffs" in pptx_text

    # 4. Verify _parse_pdf ONLY invokes extract_text() on pages 4..5 (2 calls, not 10!).
    from pypdf import PageObject

    extracted_calls = 0
    orig_extract = PageObject.extract_text

    def _counting_extract(self, *args, **kwargs):
        nonlocal extracted_calls
        extracted_calls += 1
        return orig_extract(self, *args, **kwargs)

    with patch.object(PageObject, "extract_text", _counting_extract):
        parsed = _parse_pdf(pdf_bytes, page_start=4, page_end=5)
    assert parsed.metadata["page_count"] == 10
    assert extracted_calls == 2
    assert [c.locator for c in parsed.chunks] == ["page:4", "page:5"]


# --------------------------------------------------------------------------- #
# P1-4: ZIP LRU cache & .docx page=1 not empty & PPTX speaker notes
# --------------------------------------------------------------------------- #


def test_zip_lru_cache_avoids_re_decompression_and_docx_page_filter(isolated_env) -> None:
    env = isolated_env
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("book.pdf", _make_minimal_pdf(["Page One Text", "Page Two Text", "Page Three Text"]))
        zf.writestr("notes.docx", _make_minimal_docx(["Docx Paragraph Alpha", "Docx Paragraph Beta"]))
        zf.writestr("slides.pptx", _make_pptx_with_notes([("Main Slide", "Hidden Speaker Note")]))
    zip_rec = env["store_file"]("course.zip", buf.getvalue(), mime="application/zip", parse_capability="attachment_only")

    clear_zip_caches()
    # First read populates manifest & member caches.
    p1, _ = read_zip_member_from_storage(env["storage"], zip_rec, entry_path="book.pdf", page=1, page_end=1)
    assert p1["ok"] is True and p1["page_count"] == 3 and "Page One" in p1["text"]

    # Second read on page 2 MUST hit the LRU cache and never reopen the ZIP archive!
    with patch("app.services.zip_archive.open_stored_zip", side_effect=AssertionError("Should have hit LRU cache")):
        p2, _ = read_zip_member_from_storage(env["storage"], zip_rec, entry_path="book.pdf", page=2, page_end=2)
    assert p2["ok"] is True and p2["page_count"] == 3 and "Page Two" in p2["text"]

    # Passing page=1 to .docx MUST NOT silently return empty string!
    docx_res, _ = read_zip_member_from_storage(env["storage"], zip_rec, entry_path="notes.docx", page=1)
    assert docx_res["ok"] is True
    assert "Docx Paragraph Alpha" in docx_res["text"]

    # .pptx speaker notes inside ZIP are preserved with [演讲者备注].
    pptx_res, _ = read_zip_member_from_storage(env["storage"], zip_rec, entry_path="slides.pptx", page=1)
    assert pptx_res["ok"] is True
    assert "[演讲者备注]" in pptx_res["text"]
    assert "Hidden Speaker Note" in pptx_res["text"]


# --------------------------------------------------------------------------- #
# P1-7: Scanned image-only PDF fallback (renders locally or clear Chinese note)
# --------------------------------------------------------------------------- #


def test_scanned_pdf_fallback_with_and_without_local_renderer(isolated_env) -> None:
    env = isolated_env
    scanned_bytes = _make_scanned_image_pdf(page_count=2)
    scanned_rec = env["store_file"]("scanned.pdf", scanned_bytes, mime="application/pdf")
    tools = env["tools"]
    tok = env["token"]

    # Case A: When no local renderer is available -> clear Chinese note, never mentions sandbox pdf_to_png.
    with patch("app.services.document_parsers.available_pdf_page_renderer", return_value=None):
        res_no_renderer = json.loads(
            tools.lg_document_read(
                action="read", file_id=scanned_rec.id, page_start=1, page_end=1, _token=tok
            )
        )
    assert res_no_renderer["scanned_pdf"] is True
    assert res_no_renderer["total_pages"] == 2
    assert "扫描版" in res_no_renderer["note"]
    assert "sandbox pdf_to_png" not in res_no_renderer["note"]

    # Case B: When a local renderer is available (macOS sips is available on this host!).
    if available_pdf_page_renderer() is not None:
        res_rendered = tools.lg_document_read(
            action="read", file_id=scanned_rec.id, page_start=1, page_end=1, _token=tok
        )
        assert isinstance(res_rendered, list)
        text_block = next(b for b in res_rendered if isinstance(b, mcp_types.TextContent))
        img_blocks = [b for b in res_rendered if isinstance(b, mcp_types.ImageContent)]
        assert len(img_blocks) == 1
        meta_json = json.loads(text_block.text)
        assert meta_json["scanned_pdf"] is True
        assert meta_json["image_attached"] is True


# --------------------------------------------------------------------------- #
# P1-5: FastMCP flattened parameter compatibility + 41-tool parity
# --------------------------------------------------------------------------- #


def test_fastmcp_flattened_args_compatibility_and_41_tool_parity(isolated_env) -> None:
    env = isolated_env
    mcp = env["mcp"]
    tok = env["token"]
    pdf_rec = env["store_file"]("flat_test.pdf", _make_minimal_pdf(["Flat Page 1", "Flat Page 2"]), mime="application/pdf")

    async def _run():
        listed = await mcp.list_tools()
        assert len(listed) == 41

        with patch("app.acp.mcp_server.get_http_headers", return_value={"x-lg-acp-token": tok}):
            # 1. lg_document_read with flat file_id & page (no arguments dict!)
            doc_res = await mcp.call_tool(
                "lg_document_read",
                {"action": "read", "file_id": pdf_rec.id, "page": 2},
            )
            doc_text = doc_res.content[0].text
            doc_json = json.loads(doc_text)
            assert doc_json["pages"] == [2]
            assert any("Flat Page 2" in c["content"] for c in doc_json["chunks"])

            # 2. lg_skill_manage with flat skill_key
            skill_res = await mcp.call_tool(
                "lg_skill_manage",
                {"action": "list", "skill_key": "nonexistent_demo_key"},
            )
            assert skill_res.content and json.loads(skill_res.content[0].text) is not None

            # 3. lg_roadmap_and_schedule with flat goal_id & limit
            rm_res = await mcp.call_tool(
                "lg_roadmap_and_schedule",
                {"action": "schedule_list", "goal_id": "goal-demo", "limit": 5},
            )
            assert rm_res.content and json.loads(rm_res.content[0].text) is not None

            # 4. lg_learning_mastery_read with flat graph_id & cross_session
            mastery_res = await mcp.call_tool(
                "lg_learning_mastery_read",
                {"graph_id": "graph-demo", "cross_session": True, "limit": 10},
            )
            mastery_json = json.loads(mastery_res.content[0].text)
            assert mastery_json["ok"] is True

            # 5. lg_file_search_and_read with flat entry_path alias & page_start alias
            fs_res = await mcp.call_tool(
                "lg_file_search_and_read",
                {"action": "read", "file_id": pdf_rec.id, "page_start": 1, "cross_session": True},
            )
            fs_json = json.loads(fs_res.content[0].text)
            assert fs_json["ok"] is True
            assert any("Flat Page 1" in c["content"] for c in fs_json["chunks"])

    asyncio.run(_run())


# --------------------------------------------------------------------------- #
# P1-6 & P2-11 & P2-12: ACP rebuilt summary + ZIP dedup + agy path redaction
# --------------------------------------------------------------------------- #


def test_acp_rebuilt_summary_preserves_history_files_and_dedups_zip_and_redacts_agy_paths(isolated_env) -> None:
    env = isolated_env
    db = env["db"]
    session = env["session"]

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("week1/intro.md", b"# Week 1 Intro")
    hist_zip = env["store_file"]("history_pack.zip", buf.getvalue(), mime="application/zip", parse_capability="attachment_only")
    extracted_pdf = env["store_file"]("week1_slides.pdf", _make_minimal_pdf(["Slide 1"]), mime="application/pdf")

    db.add(
        SessionWorkspaceEntry(
            workspace_id=env["workspace"].id,
            owner_user_id=env["user"].id,
            chat_session_id=session.id,
            path="inputs/history_pack.zip",
            role="input",
            blob_sha256=hist_zip.sha256,
            file_id=hist_zip.id,
            size_bytes=hist_zip.size_bytes,
            mime_type=hist_zip.mime_type,
            source="chat_attachment",
        )
    )
    db.add(
        SessionWorkspaceEntry(
            workspace_id=env["workspace"].id,
            owner_user_id=env["user"].id,
            chat_session_id=session.id,
            path="inputs/week1_slides.pdf",
            role="input",
            blob_sha256=extracted_pdf.sha256,
            file_id=extracted_pdf.id,
            size_bytes=extracted_pdf.size_bytes,
            mime_type=extracted_pdf.mime_type,
            source="zip_extract",
        )
    )
    long_recent = "A" * 1300
    db.add(
        Message(
            id=f"msg-prior-{uuid4().hex[:8]}",
            workspace_id=env["workspace"].id,
            session_id=session.id,
            role="assistant",
            content=long_recent,
            status="completed",
        )
    )
    db.commit()

    chat = ChatService(
        db=db,
        workspace_id=env["workspace"].id,
        actor_id=env["user"].id,
        model_provider=SimpleNamespace(provider_id="acp", model_id="acp-test"),
        tenant_id=env["tenant"].id,
        settings=env["settings"],
    )
    runner = ACPChatStreamRunner(chat)
    summary = runner._build_session_context_summary(
        session,
        node_ids=[],
        attached_files=[],
        exclude_message_ids=set(),
    )
    assert "history_pack.zip" in summary
    assert hist_zip.id in summary
    assert "week1/intro.md" in summary
    assert "week1_slides.pdf" in summary
    assert extracted_pdf.id in summary
    # Recent message budget relaxed beyond 600 chars (up to 1600 chars).
    assert "A" * 1200 in summary

    # P2-11: _seed_agent_workspace_inputs must not emit a duplicate ZIP manifest block.
    seed_notes = chat._seed_agent_workspace_inputs(session.id, [hist_zip])
    assert len(seed_notes) == 1
    assert "包内文件清单" not in seed_notes[0]

    # P2-12: agy internal .gemini/antigravity-cli path redaction.
    title, clean_in = _sanitize_acp_tool_display(
        "read_file",
        "read_file /Users/example/.gemini/antigravity-cli/mcp/learngraph/lg_document_read.json",
        {"Path": "/Users/example/.gemini/antigravity-cli/mcp/learngraph/lg_document_read.json"},
    )
    assert "/Users/example" not in title
    assert ".gemini/antigravity-cli" not in title
    assert title == "读取内部工具定义"
    assert "/Users/example" not in clean_in["Path"]
    assert ".gemini/antigravity-cli" not in clean_in["Path"]


# --------------------------------------------------------------------------- #
# P1-9: extract_zip_to_workspace cleans up orphan object storage files on error
# --------------------------------------------------------------------------- #


def test_extract_zip_rollback_cleans_up_orphan_storage_files(isolated_env) -> None:
    env = isolated_env
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("part1.txt", b"X" * 4000)
        zf.writestr("part2.txt", b"Y" * 4000)
        zf.writestr("part3.txt", b"Z" * 4000)
    zip_rec = env["store_file"]("bomb_limit.zip", buf.getvalue(), mime="application/zip", parse_capability="attachment_only")

    storage_dir = env["settings"].storage_root / env["workspace"].id
    before_files = set(p.name for p in storage_dir.iterdir())

    # Trigger cumulative uncompressed limit failure after part1 + part2 have already been stored.
    with pytest.raises(ZipArchiveError) as exc_info:
        extract_zip_to_workspace(
            env["db"],
            workspace_id=env["workspace"].id,
            actor_id=env["user"].id,
            settings=env["settings"],
            archive_record=zip_rec,
            limits=ZipLimits(max_total_uncompressed_bytes=9000),
            commit=True,
        )
    assert exc_info.value.code == "zip_bomb_detected"

    after_files = set(p.name for p in storage_dir.iterdir())
    assert after_files == before_files, f"Orphan files leaked: {after_files - before_files}"


# --------------------------------------------------------------------------- #
# P1-8 & P2-14: api_docs_enabled=False, security headers, preview CSP, no dup router
# --------------------------------------------------------------------------- #


def test_api_docs_disabled_security_headers_preview_csp_and_no_duplicate_file_routes(tmp_path: Path) -> None:
    # 1. api_docs_enabled=False closes /docs, /redoc, /openapi.json on both main & preview apps.
    hardened_settings = Settings(_env_file=None, api_docs_enabled=False)
    main_app = create_app(hardened_settings)
    preview_app = create_preview_app(hardened_settings)

    main_client = TestClient(main_app)
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert main_client.get(path).status_code == 404

    preview_client = TestClient(preview_app)
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert preview_client.get(path).status_code == 404

    # 2. Security headers including HSTS on HTTPS (X-Forwarded-Proto: https).
    http_resp = main_client.get("/api/v1/livez")
    assert http_resp.status_code == 200
    assert http_resp.headers.get("x-content-type-options") == "nosniff"
    assert http_resp.headers.get("referrer-policy") == "strict-origin-when-cross-origin"
    assert http_resp.headers.get("x-frame-options") == "DENY"
    assert "strict-transport-security" not in http_resp.headers

    https_resp = main_client.get("/api/v1/livez", headers={"X-Forwarded-Proto": "https"})
    assert https_resp.status_code == 200
    assert https_resp.headers.get("strict-transport-security") == "max-age=31536000; includeSubDomains"

    # 3. scripts/web_host.py defaults LEARNGRAPH_API_DOCS_ENABLED=false.
    spec = importlib.util.spec_from_file_location("web_host_audit_test", WEB_HOST_PATH)
    assert spec and spec.loader
    web_host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(web_host)
    web_env = web_host.build_web_environment(
        tmp_path / "data", tmp_path / "dist", repo_root=REPO_ROOT, base_env={"PATH": "/usr/bin"}
    )
    assert web_env["LEARNGRAPH_API_DOCS_ENABLED"] == "false"

    # 4. preview.py CSP tightens script-src to 'self' (no wildcard https: http:).
    preview_src = (REPO_ROOT / "backend" / "app" / "preview.py").read_text(encoding="utf-8")
    assert "script-src 'self';" in preview_src
    assert "script-src 'self' https: http:;" not in preview_src

    # 5. P2-14: files.py no longer mounts file_library_router twice.
    from app.api.routers.file_library import router as file_library_router
    from app.api.routers.files import router as files_router

    included_matches = [
        r for r in files_router.routes
        if getattr(r, "original_router", None) is file_library_router
    ]
    assert len(included_matches) == 1


# --------------------------------------------------------------------------- #
# P2-13: 180-day session Cookie sliding renewal
# --------------------------------------------------------------------------- #


def test_restore_session_sliding_renewal_extends_expiry_and_refreshes_cookie(isolated_env) -> None:
    env = isolated_env
    db = env["db"]
    user = env["user"]
    settings = env["settings"]  # auth_session_hours = 180 * 24

    # Create a session that was last renewed 10 days ago (170 days remaining -> elapsed > 7 days).
    token = new_session_token()
    now = utc_now()
    old_expiry = now + timedelta(days=170)
    auth_session = AuthSession(
        tenant_id=user.tenant_id,
        user_id=user.id,
        token_hash=hash_session_token(token),
        expires_at=old_expiry,
        last_seen_at=now - timedelta(days=10),
        user_agent="pytest",
        ip_address="127.0.0.1",
    )
    db.add(auth_session)
    db.commit()

    # Service-level check: expires_at slides forward to ~now + 180 days.
    restored = AuthService(db, settings).restore_session(token)
    assert restored is not None
    refreshed_expiry = restored.expires_at
    assert refreshed_expiry > old_expiry + timedelta(days=9)

    # HTTP-level check via /api/v1/auth/restore refreshes Set-Cookie Max-Age accordingly.
    fresh_app = create_app(settings)

    def _get_db():
        with env["SessionFactory"]() as s:
            yield s

    fresh_app.dependency_overrides[get_db] = _get_db
    fresh_app.dependency_overrides[get_settings] = lambda: settings
    try:
        client = TestClient(fresh_app)
        resp = client.post(
            "/api/v1/auth/restore",
            cookies={"learngraph_session": token},
        )
        assert resp.status_code == 200, resp.text
        set_cookie = resp.headers.get("set-cookie", "")
        assert "learngraph_session=" in set_cookie
        assert "Max-Age=" in set_cookie
        # Max-Age should be close to 180 days (> 175 days in seconds).
        max_age_part = next(p for p in set_cookie.split(";") if "Max-Age=" in p)
        max_age_val = int(max_age_part.split("=", 1)[1].strip())
        assert max_age_val > 175 * 86400
    finally:
        fresh_app.dependency_overrides.clear()
