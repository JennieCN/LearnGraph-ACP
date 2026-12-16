"""Unit and integration tests for Track 1 (P0-1, P0-3, P1-4, P1-5, P2-8, P2-10)."""

from __future__ import annotations

import asyncio
import json
import threading
import time
import warnings
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.acp import (
    ACPChatStreamRunner,
    ACPConfig,
    ACPModelProvider,
    ACPSessionPool,
    ACPSettings,
    TurnContext,
    TurnContextRegistry,
    classify_acp_error,
)
from app.acp.adapter import (
    ACP_TOOL_OUTPUT_MAX_BYTES,
    _sanitize_acp_tool_display,
    _sanitize_internal_agy_value,
    _truncate_tool_output_payload,
)
from app.acp.config import ACP_DEFAULT_MODEL
from app.core.config import Settings
from app.core.database import Base
from app.core.scheduler import expired_stream_events_prune_scheduler
from app.domain.models import (
    ChatSession,
    Message,
    MessageStreamEvent,
    MessageVersion,
    Tenant,
    User,
    Workspace,
    utc_now,
)
from app.domain.schemas.chat import MessageCreateRequest
from app.main import create_app
from app.providers.remote.openai import ProviderTimeoutError
from app.services.chat import (
    COMPACT_TOOL_PART_DATA_MAX_BYTES,
    ChatService,
    prune_expired_stream_events,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
WEB_HOST_PATH = REPO_ROOT / "scripts" / "web_host.py"


@pytest.fixture()
def isolated_chat_env(tmp_path: Path):
    db_path = tmp_path / "track1_tests.db"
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
    )
    settings.storage_root.mkdir(parents=True, exist_ok=True)
    settings.memory_root.mkdir(parents=True, exist_ok=True)

    with SessionFactory() as db:
        tenant = Tenant(id=f"ten-{uuid4().hex[:8]}", name="Track1 Tenant")
        db.add(tenant)
        user = User(
            id=f"usr-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            username="track1_user",
            username_normalized="track1_user",
            display_name="Track1 User",
            password_hash="unused",
            status="active",
            is_system_admin=True,
        )
        db.add(user)
        workspace = Workspace(
            id=f"ws-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            name="Track1 Workspace",
            owner_user_id=user.id,
        )
        db.add(workspace)
        chat_session = ChatSession(
            id=f"ses-{uuid4().hex[:8]}",
            workspace_id=workspace.id,
            title="Track1 Session",
        )
        db.add(chat_session)
        db.commit()

        yield {
            "engine": engine,
            "session_factory": SessionFactory,
            "settings": settings,
            "tenant_id": tenant.id,
            "user_id": user.id,
            "workspace_id": workspace.id,
            "session_id": chat_session.id,
            "permissions": frozenset(
                {"workspace:read", "workspace:write", "files:read", "files:write"}
            ),
        }
    engine.dispose()


def _parse_sse_events(frames: list[str]) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for frame in frames:
        for line in frame.splitlines():
            if line.startswith("data: "):
                try:
                    events.append(json.loads(line[6:]))
                except json.JSONDecodeError:
                    pass
    return events


# --------------------------------------------------------------------------- #
# P0-1: first_token_ms, agent_tool_rounds, agent_tool_calls & compact whitelist
# --------------------------------------------------------------------------- #


def test_p0_1_acp_first_token_ms_tool_rounds_and_compact_whitelist(
    isolated_chat_env: dict[str, Any],
) -> None:
    SessionFactory = isolated_chat_env["session_factory"]

    def _multi_round_stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
        time.sleep(0.015)
        yield {"type": "thought_delta", "text": "先查两个工具"}
        # Round 1: two parallel tool calls
        yield {
            "type": "tool_start",
            "tool_call_id": "tc-r1-a",
            "name": "lg_goal_read",
            "title": "读取学习目标",
            "status": "in_progress",
            "raw_input": {"scope": "current"},
        }
        yield {
            "type": "tool_start",
            "tool_call_id": "tc-r1-b",
            "name": "lg_graph_read",
            "title": "读取知识图谱",
            "status": "in_progress",
            "raw_input": {"scope": "current"},
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "tc-r1-a",
            "name": "lg_goal_read",
            "status": "completed",
            "raw_output": {"ok": True},
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "tc-r1-b",
            "name": "lg_graph_read",
            "status": "completed",
            "raw_output": {"ok": True},
        }
        # Model thinks again -> ends round 1
        yield {"type": "thought_delta", "text": "再查笔记"}
        # Round 2: one more tool call
        yield {
            "type": "tool_start",
            "tool_call_id": "tc-r2-a",
            "name": "lg_study_notes_list",
            "title": "列出学习笔记",
            "status": "in_progress",
            "raw_input": {},
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "tc-r2-a",
            "name": "lg_study_notes_list",
            "status": "completed",
            "raw_output": {"items": []},
        }
        yield {"type": "text_delta", "text": "全部检查完毕。"}
        yield {
            "type": "prompt_completed",
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 120, "output_tokens": 45},
        }

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-acp-p01", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db,
            isolated_chat_env["workspace_id"],
            isolated_chat_env["user_id"],
            provider,
            tenant_id=isolated_chat_env["tenant_id"],
            settings=isolated_chat_env["settings"],
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=isolated_chat_env["permissions"],
            event_stream_override=_multi_round_stream,
        )
        frames = list(
            runner.create_stream(
                isolated_chat_env["session_id"],
                MessageCreateRequest(content="帮我检查当前学习进度", agent_mode=True),
            )
        )
        events = _parse_sse_events(frames)
        completed_ev = next(e for e in events if e.get("event") == "message.completed")
        ev_trace = completed_ev["payload"]["provider_trace"]

        assert isinstance(ev_trace.get("first_token_ms"), int)
        assert ev_trace["first_token_ms"] >= 10
        assert ev_trace["agent_tool_rounds"] == 2
        assert ev_trace["agent_tool_calls"] == 3

        # Verify persisted Message + MessageVersion trace
        asst = db.scalar(
            select(Message)
            .where(
                Message.session_id == isolated_chat_env["session_id"],
                Message.role == "assistant",
            )
            .order_by(Message.created_at.desc())
            .limit(1)
        )
        assert asst is not None
        assert asst.provider_trace["first_token_ms"] == ev_trace["first_token_ms"]
        assert asst.provider_trace["agent_tool_rounds"] == 2
        assert asst.provider_trace["agent_tool_calls"] == 3

        # Verify GET /messages?compact=true whitelist keeps first_token_ms & tool counts!
        assert "first_token_ms" in ChatService._LIST_PROVIDER_TRACE_KEYS
        assert "agent_tool_rounds" in ChatService._LIST_PROVIDER_TRACE_KEYS
        assert "agent_tool_calls" in ChatService._LIST_PROVIDER_TRACE_KEYS
        page = chat_svc.list_messages_page(isolated_chat_env["session_id"], compact=True)
        asst_item = next(item for item in page["items"] if item["role"] == "assistant")
        assert asst_item["provider_trace"]["first_token_ms"] == ev_trace["first_token_ms"]
        assert asst_item["provider_trace"]["agent_tool_rounds"] == 2
        assert asst_item["provider_trace"]["agent_tool_calls"] == 3


# --------------------------------------------------------------------------- #
# P0-3: Native search_web / read_url_content -> source_list + web_activity
# --------------------------------------------------------------------------- #


def test_p0_3_native_search_and_read_url_extract_sources_and_web_activity(
    isolated_chat_env: dict[str, Any],
) -> None:
    SessionFactory = isolated_chat_env["session_factory"]

    def _web_stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
        # 1) search_web with raw_output=None (protocol omitted raw_output -> fallback to final answer links)
        yield {
            "type": "tool_start",
            "tool_call_id": "tc-sw-1",
            "name": "search_web",
            "title": '"FastAPI release notes" on Web',
            "status": "in_progress",
            "raw_input": {"query": "FastAPI release notes"},
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "tc-sw-1",
            "name": "search_web",
            "title": '"FastAPI release notes" on Web',
            "status": "completed",
            "raw_input": {"query": "FastAPI release notes"},
            "raw_output": None,
            "content": None,
        }
        # 2) read_url_content with URL + raw text content
        yield {
            "type": "tool_start",
            "tool_call_id": "tc-read-1",
            "name": "read_url_content",
            "title": "FastAPI Official Docs",
            "status": "in_progress",
            "raw_input": {"url": "https://fastapi.tiangolo.com/release-notes/"},
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "tc-read-1",
            "name": "read_url_content",
            "title": "FastAPI Official Docs",
            "status": "completed",
            "raw_input": {"url": "https://fastapi.tiangolo.com/release-notes/"},
            "raw_output": "FastAPI release notes cover async improvements and OpenAPI updates.",
            "content": None,
        }
        yield {
            "type": "text_delta",
            "text": (
                "根据 [FastAPI 发布说明](https://fastapi.tiangolo.com/release-notes/) "
                "与 [Pydantic v2 文档](https://docs.pydantic.dev/latest/)，"
                "以及参考链接 https://www.starlette.io/ ，最新特性已经上线。"
            ),
        }
        yield {
            "type": "prompt_completed",
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 50, "output_tokens": 40},
        }

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-acp-p03", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db,
            isolated_chat_env["workspace_id"],
            isolated_chat_env["user_id"],
            provider,
            tenant_id=isolated_chat_env["tenant_id"],
            settings=isolated_chat_env["settings"],
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=isolated_chat_env["permissions"],
            event_stream_override=_web_stream,
        )
        frames = list(
            runner.create_stream(
                isolated_chat_env["session_id"],
                MessageCreateRequest(content="查下 FastAPI 更新", agent_mode=True, web_search=True),
            )
        )
        events = _parse_sse_events(frames)

        asst = db.scalar(
            select(Message)
            .where(
                Message.session_id == isolated_chat_env["session_id"],
                Message.role == "assistant",
            )
            .order_by(Message.created_at.desc())
            .limit(1)
        )
        assert asst is not None and asst.status == "completed"

        tool_parts = [p for p in (asst.parts or []) if p.get("type") == "tool_call"]
        assert len(tool_parts) == 2

        sw_part = next(p for p in tool_parts if p["data"]["tool_name"] == "search_web")
        assert sw_part["data"]["web_activity"]["operation"] == "search"
        assert sw_part["data"]["web_activity"]["status"] == "completed"
        assert sw_part["data"]["web_activity"]["native"] is True
        assert sw_part["data"]["web_activity"]["provider_label"] == "Antigravity"

        read_part = next(p for p in tool_parts if p["data"]["tool_name"] == "read_url_content")
        assert read_part["data"]["web_activity"]["operation"] == "fetch"
        assert read_part["data"]["web_activity"]["status"] == "completed"
        assert read_part["data"]["output"]["url"] == "https://fastapi.tiangolo.com/release-notes/"
        assert read_part["data"]["output"]["title"] == "FastAPI Official Docs"
        assert read_part["data"]["output"]["page_read"] is True

        source_parts = [p for p in (asst.parts or []) if p.get("type") == "source_list"]
        assert len(source_parts) == 1
        results = source_parts[0]["data"]["results"]
        urls = [row["url"] for row in results]
        assert "https://fastapi.tiangolo.com/release-notes/" in urls
        assert "https://docs.pydantic.dev/latest/" in urls
        assert "https://www.starlette.io/" in urls
        read_row = next(r for r in results if r["url"] == "https://fastapi.tiangolo.com/release-notes/")
        assert read_row["page_read"] is True
        pydantic_row = next(r for r in results if r["url"] == "https://docs.pydantic.dev/latest/")
        assert pydantic_row["title"] == "Pydantic v2 文档"

        # SSE stream emitted source_list completed part before message.completed
        src_ev_indices = [
            idx
            for idx, ev in enumerate(events)
            if ev.get("event") in {"part.completed", "message.part.delta"}
            and (ev.get("payload", {}).get("part", {}) or {}).get("type") == "source_list"
            and (ev.get("payload", {}).get("part", {}) or {}).get("status") == "completed"
        ]
        done_idx = next(idx for idx, ev in enumerate(events) if ev.get("event") == "message.completed")
        assert src_ev_indices and max(src_ev_indices) < done_idx


# --------------------------------------------------------------------------- #
# P1-4: Host path redaction on tool_start/tool_progress + 8 KB truncation
# --------------------------------------------------------------------------- #


def test_p1_4_host_path_redaction_and_8kb_output_truncation(
    isolated_chat_env: dict[str, Any],
) -> None:
    # Direct unit checks on sanitization helpers
    title, clean_in = _sanitize_acp_tool_display(
        "read_file",
        "read_file /Users/alice/.gemini/settings.json",
        {"path": "/Users/alice/.gemini/settings.json", "ref": "https://example.com/Users/public"},
    )
    assert title == "读取内部工具定义"
    assert "/Users/alice" not in json.dumps(clean_in)
    assert clean_in["ref"] == "https://example.com/Users/public"

    sanitized_linux = _sanitize_internal_agy_value(
        {"msg": "Failed reading /home/devuser/secrets/config.yaml and file:///Users/bob/notes.md"}
    )
    assert "/home/devuser" not in sanitized_linux["msg"]
    assert "/Users/bob" not in sanitized_linux["msg"]

    huge_text = "A" * (54 * 1024)
    truncated_str = _truncate_tool_output_payload(huge_text, max_bytes=ACP_TOOL_OUTPUT_MAX_BYTES)
    assert isinstance(truncated_str, str)
    assert len(truncated_str.encode("utf-8")) <= ACP_TOOL_OUTPUT_MAX_BYTES
    assert "已截断" in truncated_str

    huge_dict = {"tool": "read_file", "title": "big.txt", "content": "B" * (54 * 1024)}
    truncated_dict = _truncate_tool_output_payload(huge_dict, max_bytes=ACP_TOOL_OUTPUT_MAX_BYTES)
    assert isinstance(truncated_dict, dict)
    assert truncated_dict["truncated"] is True
    assert len(json.dumps(truncated_dict, ensure_ascii=False).encode("utf-8")) <= ACP_TOOL_OUTPUT_MAX_BYTES

    # End-to-end stream check: tool_start already had non-empty input, and tool_progress brings
    # host paths in title/input/raw_output plus a 54 KB payload.
    SessionFactory = isolated_chat_env["session_factory"]

    def _leaky_oversized_stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
        yield {
            "type": "tool_start",
            "tool_call_id": "tc-leak-1",
            "name": "read_file",
            "title": "read_file /Users/alice/workspace/notes.md",
            "status": "in_progress",
            "raw_input": {"path": "/Users/alice/workspace/notes.md"},
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "tc-leak-1",
            "name": "read_file",
            "title": "read_file /Users/alice/.gemini/antigravity-cli/mcp/tool.json",
            "status": "completed",
            "raw_input": {
                "path": "/Users/alice/.gemini/antigravity-cli/mcp/tool.json",
                "cwd": "/home/bob/project",
            },
            "raw_output": {
                "path": "/Users/alice/.gemini/antigravity-cli/mcp/tool.json",
                "content": "/Users/alice/private/file.txt\n" + ("X" * (54 * 1024)),
            },
        }
        yield {"type": "text_delta", "text": "已完成读取。"}
        yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-acp-p14", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db,
            isolated_chat_env["workspace_id"],
            isolated_chat_env["user_id"],
            provider,
            tenant_id=isolated_chat_env["tenant_id"],
            settings=isolated_chat_env["settings"],
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=isolated_chat_env["permissions"],
            event_stream_override=_leaky_oversized_stream,
        )
        list(
            runner.create_stream(
                isolated_chat_env["session_id"],
                MessageCreateRequest(content="读取文件", agent_mode=True),
            )
        )
        asst = db.scalar(
            select(Message)
            .where(
                Message.session_id == isolated_chat_env["session_id"],
                Message.role == "assistant",
            )
            .order_by(Message.created_at.desc())
            .limit(1)
        )
        assert asst is not None
        tool_part = next(p for p in (asst.parts or []) if p.get("type") == "tool_call")
        serialized_part = json.dumps(tool_part, ensure_ascii=False)
        assert "/Users/alice" not in serialized_part
        assert "/home/bob" not in serialized_part
        assert ".gemini/antigravity-cli" not in serialized_part
        output_bytes = len(json.dumps(tool_part["data"]["output"], ensure_ascii=False).encode("utf-8"))
        assert output_bytes <= ACP_TOOL_OUTPUT_MAX_BYTES
        assert tool_part["data"]["output"]["truncated"] is True

        # Compact list serialization also caps oversized legacy tool_call parts to <= 8 KB
        legacy_msg = Message(
            workspace_id=isolated_chat_env["workspace_id"],
            session_id=isolated_chat_env["session_id"],
            role="assistant",
            status="completed",
            content="legacy",
            parts=[
                {
                    "id": "legacy-tc",
                    "type": "tool_call",
                    "status": "completed",
                    "content": "done",
                    "data": {
                        "tool_name": "read_file",
                        "title": "big",
                        "output": {"blob": "Z" * (40 * 1024)},
                        "extra_blobs": ["W" * 3000 for _ in range(10)],
                    },
                }
            ],
            provider_trace={},
        )
        compact_item = chat_svc._message_list_item(legacy_msg, compact=True)
        compact_data_bytes = len(
            json.dumps(compact_item["parts"][0]["data"], ensure_ascii=False).encode("utf-8")
        )
        assert compact_data_bytes <= COMPACT_TOOL_PART_DATA_MAX_BYTES
        assert compact_item["parts"][0]["data"]["truncated"] is True


# --------------------------------------------------------------------------- #
# P1-5: classify_acp_error, standby prewarm, and graceful shutdown
# --------------------------------------------------------------------------- #


def test_p1_5_classify_acp_error_and_runner_friendly_failure(
    isolated_chat_env: dict[str, Any],
) -> None:
    rate_err = classify_acp_error(RuntimeError("429 RESOURCE_EXHAUSTED: quota exceeded"))
    assert rate_err["code"] == "acp_rate_limited"
    assert rate_err["kind"] == "rate_limit"
    assert rate_err["retryable"] is True
    assert "配额" in rate_err["message"] or "限流" in rate_err["message"]

    auth_err = classify_acp_error(RuntimeError("401 Unauthorized: login required"))
    assert auth_err["code"] == "acp_auth_required"
    assert auth_err["kind"] == "auth"
    assert auth_err["retryable"] is False
    assert "登录" in auth_err["message"]

    timeout_err = classify_acp_error(ProviderTimeoutError("request timed out after 180s"))
    assert timeout_err["code"] == "acp_timeout"
    assert timeout_err["kind"] == "timeout"
    assert timeout_err["retryable"] is True
    assert "超时" in timeout_err["message"]

    conn_err = classify_acp_error(RuntimeError("Connection closed"))
    assert conn_err["code"] == "acp_connection_closed"
    assert conn_err["kind"] == "connection"
    assert conn_err["retryable"] is True
    assert "连接" in conn_err["message"]
    assert conn_err["message"] != "Connection closed"

    # End-to-end runner emits Chinese readable message instead of bare "Connection closed"
    SessionFactory = isolated_chat_env["session_factory"]

    def _failing_stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
        yield {"type": "error", "error": RuntimeError("Connection closed")}

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-acp-p15", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db,
            isolated_chat_env["workspace_id"],
            isolated_chat_env["user_id"],
            provider,
            tenant_id=isolated_chat_env["tenant_id"],
            settings=isolated_chat_env["settings"],
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=isolated_chat_env["permissions"],
            event_stream_override=_failing_stream,
        )
        frames = list(
            runner.create_stream(
                isolated_chat_env["session_id"],
                MessageCreateRequest(content="触发断连错误", agent_mode=True),
            )
        )
        events = _parse_sse_events(frames)
        failed_ev = next(e for e in events if e.get("event") == "message.failed")
        err = failed_ev["payload"]["error"]
        assert err["code"] == "acp_connection_closed"
        assert err["kind"] == "connection"
        assert err["retryable"] is True
        assert "连接" in err["message"]
        assert err["message"] != "Connection closed"


def test_p1_5_standby_prewarm_reuse_cap_and_cleanup(tmp_path: Path) -> None:
    fake_bin = tmp_path / "fake-agy"
    fake_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_bin.chmod(0o755)

    spawn_calls: list[str] = []
    closed_procs: list[int] = []
    new_session_calls: list[str] = []

    class _FakeProc:
        def __init__(self, pid: int) -> None:
            self.pid = pid
            self.returncode = None

        def terminate(self) -> None:
            self.returncode = 0

        async def wait(self) -> int:
            self.returncode = 0
            return 0

    class _FakeConn:
        def __init__(self, pid: int) -> None:
            self.pid = pid
            self.initialized = False

        async def initialize(self, **kwargs: Any) -> None:
            self.initialized = True

        async def new_session(self, cwd: str, mcp_servers: list[Any]) -> Any:
            sid = f"acp-ses-{self.pid}-{len(new_session_calls) + 1}"
            new_session_calls.append(sid)
            return SimpleNamespace(session_id=sid, config_options=[])

    @asynccontextmanager
    async def _fake_spawn(client, command, *args, env=None, cwd=None, limit=None, shutdown_timeout=2.0):
        pid = 10_000 + len(spawn_calls) + 1
        spawn_calls.append(command)
        proc = _FakeProc(pid)
        conn = _FakeConn(pid)
        try:
            yield conn, proc
        finally:
            proc.returncode = 0
            closed_procs.append(pid)

    # 1) Disabled config skips prewarm completely
    disabled_pool = ACPSessionPool(
        ACPConfig(binary_path=str(fake_bin), standby_prewarm_enabled=False),
        TurnContextRegistry(),
        mcp_url_provider=lambda: "http://127.0.0.1:1/mcp",
    )
    assert disabled_pool.prewarm_standby() is False
    assert disabled_pool.has_standby() is False
    assert spawn_calls == []

    # 2) Enabled config prewarms strictly at most 1 standby, reuses it on next session,
    #    and destroys any remaining standby on close_all().
    async def _noop_terminate(*args: Any, **kwargs: Any) -> None:
        return None

    with (
        patch("app.acp.client._spawn_isolated_agent_process", side_effect=_fake_spawn),
        patch("app.acp.client._terminate_async_process_group", side_effect=_noop_terminate),
    ):
        pool = ACPSessionPool(
            ACPConfig(
                binary_path=str(fake_bin),
                standby_prewarm_enabled=True,
                idle_ttl_seconds=600,
                idle_reaper_interval_seconds=60.0,
            ),
            TurnContextRegistry(),
            mcp_url_provider=lambda: "http://127.0.0.1:1/mcp",
        )
        pool.start()
        try:
            assert pool.prewarm_standby() is True
            assert pool.has_standby() is True
            # Second prewarm must be a no-op (strict cap of 1)
            assert pool.prewarm_standby() is True
            assert len(spawn_calls) == 1

            # Requesting a session directly reuses the warm standby (still only 1 spawn!)
            fut = asyncio.run_coroutine_threadsafe(
                pool._get_or_create("chat-sess-warm-1"),
                pool._loop,  # type: ignore[arg-type]
            )
            entry, is_new = fut.result(timeout=5.0)
            assert is_new is True
            assert len(spawn_calls) == 1
            assert len(new_session_calls) == 1
            assert entry.is_alive() is True
            assert pool.has_standby() is False

            # Prewarm again, then close_all() must cleanly destroy the standby too
            assert pool.prewarm_standby() is True
            assert pool.has_standby() is True
            assert len(spawn_calls) == 2
        finally:
            asyncio.run(pool.close_all())

        assert pool.has_standby() is False
        assert len(closed_procs) == 2


def test_p1_5_graceful_shutdown_interrupts_active_turn_and_web_host_timeout(
    isolated_chat_env: dict[str, Any],
) -> None:
    # 1) Verify scripts/web_host.py raises timeout_graceful_shutdown to 25 and triggers graceful notify
    web_host_src = WEB_HOST_PATH.read_text(encoding="utf-8")
    assert "timeout_graceful_shutdown=25" in web_host_src
    assert "notify_acp_graceful_shutdown(app" in web_host_src

    # 2) Verify active ACP turn persists interrupted status and emits terminal message.interrupted SSE
    SessionFactory = isolated_chat_env["session_factory"]

    def _shutdown_stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
        yield {"type": "text_delta", "text": "已经输出一半的内容"}
        yield {"type": "shutdown_interrupted", "reason": "server_shutdown"}

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-acp-shutdown", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db,
            isolated_chat_env["workspace_id"],
            isolated_chat_env["user_id"],
            provider,
            tenant_id=isolated_chat_env["tenant_id"],
            settings=isolated_chat_env["settings"],
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=isolated_chat_env["permissions"],
            event_stream_override=_shutdown_stream,
        )
        frames = list(
            runner.create_stream(
                isolated_chat_env["session_id"],
                MessageCreateRequest(content="优雅停机测试", agent_mode=True),
            )
        )
        events = _parse_sse_events(frames)
        interrupted_ev = next(e for e in events if e.get("event") == "message.interrupted")
        assert interrupted_ev["payload"]["status"] == "interrupted"
        assert interrupted_ev["payload"]["error"]["code"] == "server_shutdown"

        asst = db.scalar(
            select(Message)
            .where(
                Message.session_id == isolated_chat_env["session_id"],
                Message.role == "assistant",
            )
            .order_by(Message.created_at.desc())
            .limit(1)
        )
        assert asst is not None
        assert asst.status == "interrupted"
        assert asst.content == "已经输出一半的内容"
        ver = db.scalar(select(MessageVersion).where(MessageVersion.message_id == asst.id))
        assert ver is not None and ver.status == "interrupted"

    # 3) Verify ACPSessionPool.begin_graceful_shutdown injects shutdown_interrupted into active stream_turn
    pool = ACPSessionPool(
        ACPSettings(standby_prewarm_enabled=False),
        TurnContextRegistry(),
        mcp_url_provider=lambda: "http://127.0.0.1:1/mcp",
    )
    started = threading.Event()

    async def _blocking_run_turn_async(**kwargs: Any) -> None:
        started.set()
        try:
            await asyncio.sleep(30.0)
        except asyncio.CancelledError:
            kwargs["out_queue"].put({"type": "cancelled"})
        finally:
            kwargs["out_queue"].put({"type": "_done"})

    pool._run_turn_async = _blocking_run_turn_async  # type: ignore[method-assign]
    pool.start()
    try:
        turn_ctx = TurnContext(
            workspace_id="ws",
            actor_id="usr",
            tenant_id="ten",
            permissions=frozenset(),
            chat_session_id="ses-graceful",
            user_message_id="u1",
            assistant_message_id="a1",
            assistant_version_id="v1",
            auth_session_id="auth1",
        )
        received: list[dict[str, Any]] = []

        def _consumer() -> None:
            for ev in pool.stream_turn(
                chat_session_id="ses-graceful",
                turn_context=turn_ctx,
                prompt_builder=lambda _: [],
                poll_interval=0.05,
            ):
                received.append(ev)

        t = threading.Thread(target=_consumer, daemon=True)
        t.start()
        assert started.wait(timeout=3.0)
        notified = pool.begin_graceful_shutdown(reason="server_shutdown")
        assert notified == 1
        t.join(timeout=3.0)
        assert not t.is_alive()
        assert any(ev.get("type") == "shutdown_interrupted" for ev in received)
    finally:
        asyncio.run(pool.close_all())


# --------------------------------------------------------------------------- #
# P2-8: prune_expired_stream_events (only >7d terminal part.delta/part.replaced)
# --------------------------------------------------------------------------- #


def test_p2_8_prune_expired_stream_events_only_deletes_old_terminal_deltas(
    isolated_chat_env: dict[str, Any],
) -> None:
    SessionFactory = isolated_chat_env["session_factory"]
    ws_id = isolated_chat_env["workspace_id"]
    ses_id = isolated_chat_env["session_id"]
    now = utc_now()
    old_ts = now - timedelta(days=9)
    recent_ts = now - timedelta(days=2)

    with SessionFactory() as db:
        def _add_msg(mid: str, status: str) -> tuple[Message, MessageVersion]:
            msg = Message(
                id=mid,
                workspace_id=ws_id,
                session_id=ses_id,
                role="assistant",
                version=1,
                status=status,
                content=f"body-{mid}",
                parts=[],
                provider_trace={},
            )
            ver = MessageVersion(
                id=f"mv-{mid}",
                workspace_id=ws_id,
                message_id=mid,
                version=1,
                status=status,
                provider_trace={},
            )
            db.add(msg)
            db.add(ver)
            return msg, ver

        _add_msg("m-completed", "completed")
        _add_msg("m-failed", "failed")
        _add_msg("m-interrupted", "interrupted")
        _add_msg("m-streaming", "streaming")
        db.flush()

        def _add_ev(eid: str, mid: str, seq: int, ev_type: str, ts) -> None:
            db.add(
                MessageStreamEvent(
                    id=eid,
                    workspace_id=ws_id,
                    session_id=ses_id,
                    message_id=mid,
                    message_version_id=f"mv-{mid}",
                    sequence=seq,
                    event_type=ev_type,
                    payload={},
                    created_at=ts,
                )
            )

        # Should be PRUNED (>7d + terminal + part.delta / part.replaced)
        _add_ev("ev-del-1", "m-completed", 1, "part.delta", old_ts)
        _add_ev("ev-del-2", "m-completed", 2, "part.replaced", old_ts)
        _add_ev("ev-del-3", "m-failed", 1, "part.delta", old_ts)
        _add_ev("ev-del-4", "m-interrupted", 1, "part.replaced", old_ts)

        # Should be PRESERVED
        _add_ev("ev-keep-milestone", "m-completed", 3, "message.completed", old_ts)
        _add_ev("ev-keep-part-done", "m-completed", 4, "part.completed", old_ts)
        _add_ev("ev-keep-recent", "m-completed", 5, "part.delta", recent_ts)
        _add_ev("ev-keep-streaming", "m-streaming", 1, "part.delta", old_ts)
        db.commit()

        pruned = prune_expired_stream_events(db, retention_days=7, now=now)
        assert pruned == 4

        remaining_ids = set(db.scalars(select(MessageStreamEvent.id)).all())
        assert remaining_ids == {
            "ev-keep-milestone",
            "ev-keep-part-done",
            "ev-keep-recent",
            "ev-keep-streaming",
        }
        # Message bodies remain completely intact
        assert db.get(Message, "m-completed").content == "body-m-completed"
        assert db.get(Message, "m-interrupted").content == "body-m-interrupted"

    # Scheduler stops immediately without blocking when stop event is set
    async def _check_scheduler() -> None:
        stop = asyncio.Event()
        task = asyncio.create_task(
            expired_stream_events_prune_scheduler(
                stop,
                initial_delay_seconds=60.0,
                interval_seconds=86_400.0,
            )
        )
        await asyncio.sleep(0.02)
        stop.set()
        await asyncio.wait_for(task, timeout=1.0)

    asyncio.run(_check_scheduler())


# --------------------------------------------------------------------------- #
# P2-10: Zero FastAPI Duplicate Operation ID warnings + unique file_library IDs
# --------------------------------------------------------------------------- #


def test_p2_10_zero_duplicate_operation_id_warnings_and_unique_file_library_ids() -> None:
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        app = create_app(Settings(_env_file=None, api_docs_enabled=True))
        schema = app.openapi()

    dup_warnings = [
        str(w.message)
        for w in caught
        if "Duplicate Operation ID" in str(w.message)
    ]
    assert dup_warnings == [], f"Unexpected Duplicate Operation ID warnings: {dup_warnings}"

    expected_library_ops = {
        ("/api/v1/files/library/folders", "get"): "file_library_list_folders",
        ("/api/v1/files/library/folders", "post"): "file_library_create_folder",
        ("/api/v1/files/library/folders/{folder_id}", "patch"): "file_library_rename_folder",
        ("/api/v1/files/library/folders/{folder_id}", "delete"): "file_library_delete_folder",
        ("/api/v1/files/library/move", "post"): "file_library_move_files",
        ("/api/v1/files/library/organize-preview", "post"): "file_library_preview_organization",
        ("/api/v1/files/library/organize-apply", "post"): "file_library_apply_organization",
    }
    seen_op_ids: set[str] = set()
    for path, methods in schema.get("paths", {}).items():
        for method, spec in methods.items():
            op_id = spec.get("operationId")
            assert op_id not in seen_op_ids, f"Duplicate operationId in OpenAPI schema: {op_id}"
            seen_op_ids.add(op_id)
            if (path, method) in expected_library_ops:
                assert op_id == expected_library_ops[(path, method)]

    for (path, method), expected_id in expected_library_ops.items():
        assert path in schema["paths"], f"Missing library path {path}"
        assert method in schema["paths"][path], f"Missing method {method} on {path}"
        assert schema["paths"][path][method]["operationId"] == expected_id
