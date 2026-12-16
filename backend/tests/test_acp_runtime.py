"""Unit and integration tests for the embedded Antigravity ACP runtime."""

from __future__ import annotations

import asyncio
import json
import os
import stat
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
from acp import RequestError
from acp.schema import (
    AllowedOutcome,
    DeniedOutcome,
    PermissionOption,
    ToolCallUpdate,
)
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.acp import (
    ACPChatStreamRunner,
    ACPModelProvider,
    ACPSettings,
    ACP_DEFAULT_MODEL,
    ACP_PROVIDER_TYPE,
    EmbeddedMCPServer,
    LearnGraphACPClient,
    SUPPORTED_MODEL_IDS,
    TurnContext,
    TurnContextRegistry,
    is_acp_provider,
)
from app.acp.config import ACP_TOKEN_HEADER
from app.api.deps import WorkspaceContext
from app.core.config import Settings
from app.core.database import Base
from app.core.security import Principal
from app.domain.models import (
    ChatSession,
    Goal,
    Graph,
    GraphChangeSet,
    GraphNode,
    Message,
    MessageControl,
    MessagePartRecord,
    MessageStreamEvent,
    MessageVersion,
    StudyNote,
    Tenant,
    UsageEvent,
    User,
    Workspace,
)
from app.domain.schemas.chat import MessageCreateRequest
from app.domain.schemas.management import ProviderCreateRequest, ProviderUpdateRequest
from app.providers.catalog import MODEL_PROVIDER_TYPES, provider_type_spec
from app.providers.factory import model_provider_for_workspace
from app.providers.provider_plan_cache import invalidate_provider_plan_cache
from app.services.chat import ChatService
from app.services.management import ProviderService
from fastmcp.exceptions import ToolError


@pytest.fixture()
def isolated_env(tmp_path: Path):
    """Create a completely isolated SQLite database + workspace + user + chat session."""
    db_path = tmp_path / "acp_test.db"
    engine = create_engine(
        f"sqlite:///{db_path.as_posix()}",
        connect_args={"check_same_thread": False},
    )
    # Ensure every SQLAlchemy model module is registered on Base.metadata.
    import app.domain.learning_package_models  # noqa: F401
    import app.domain.memory_event_models  # noqa: F401
    import app.domain.provider_balance_models  # noqa: F401

    Base.metadata.create_all(bind=engine)
    SessionFactory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    settings = Settings(
        env="test",
        database_url=f"sqlite:///{db_path.as_posix()}",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
        sandbox_workspace_root=str(tmp_path / "sandbox"),
        enable_demo_seed=False,
        models_dev_refresh_enabled=False,
    )
    settings.storage_root.mkdir(parents=True, exist_ok=True)
    settings.memory_root.mkdir(parents=True, exist_ok=True)

    with SessionFactory() as db:
        tenant = Tenant(id=f"ten-{uuid4().hex[:8]}", name="ACP Test Tenant")
        db.add(tenant)
        user = User(
            id=f"usr-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            username="acp_tester",
            username_normalized="acp_tester",
            display_name="ACP Tester",
            password_hash="not-used",
            status="active",
            is_system_admin=True,
        )
        db.add(user)
        workspace = Workspace(
            id=f"ws-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            name="ACP Test Workspace",
            owner_user_id=user.id,
        )
        db.add(workspace)
        chat_session = ChatSession(
            id=f"sess-{uuid4().hex[:8]}",
            workspace_id=workspace.id,
            title="ACP Learning Session",
            status="active",
        )
        db.add(chat_session)
        user_msg = Message(
            id=f"umsg-{uuid4().hex[:8]}",
            workspace_id=workspace.id,
            session_id=chat_session.id,
            role="user",
            version=1,
            status="completed",
            content="我想系统学习图论和最短路径算法",
            parts=[],
        )
        db.add(user_msg)
        asst_msg = Message(
            id=f"amsg-{uuid4().hex[:8]}",
            workspace_id=workspace.id,
            session_id=chat_session.id,
            parent_message_id=user_msg.id,
            role="assistant",
            version=1,
            status="streaming",
            content="",
            parts=[],
        )
        db.add(asst_msg)
        db.commit()

        principal = Principal(
            user_id=user.id,
            username=user.username,
            tenant_id=tenant.id,
            session_id="test-http-session",
            display_name=user.display_name,
            is_system_admin=True,
            must_change_password=False,
        )
        permissions = frozenset(
            {
                "workspace.read",
                "workspace.write",
                "workspace.manage",
                "graph.read",
                "graph.write",
                "goal.read",
                "goal.write",
                "session.read",
                "session.write",
                "mastery.read",
                "learning.read",
            }
        )
        ws_id_to_clear = workspace.id
        yield {
            "engine": engine,
            "session_factory": SessionFactory,
            "settings": settings,
            "tenant_id": tenant.id,
            "user_id": user.id,
            "workspace_id": workspace.id,
            "chat_session_id": chat_session.id,
            "user_message_id": user_msg.id,
            "assistant_message_id": asst_msg.id,
            "principal": principal,
            "permissions": permissions,
            "tmp_path": tmp_path,
        }

    invalidate_provider_plan_cache(ws_id_to_clear)
    engine.dispose()


def _make_fake_agy(tmp_path: Path, *, version: str = "1.5.31-test") -> str:
    script = tmp_path / "fake_agy.sh"
    script.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = "--version" ]; then\n'
        f'  echo "{version}"\n'
        "  exit 0\n"
        "fi\n"
        'if [ "$1" = "-p" ]; then\n'
        '  if [ -z "$2" ] || [ "$2" = "--model" ]; then\n'
        '    echo "Error: -p missing prompt argument" >&2\n'
        "    exit 2\n"
        "  fi\n"
        '  for arg in "$@"; do\n'
        '    if [ "$arg" = "json" ]; then\n'
        '      echo \'{"result": "{\\"answer\\": \\"ok\\", \\"score\\": 95}", "usage": {"input_tokens": 12, "output_tokens": 8}}\'\n'
        "      exit 0\n"
        "    fi\n"
        "  done\n"
        '  echo "hello from fake agy"\n'
        "  exit 0\n"
        "fi\n"
        "exit 1\n",
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return str(script)


# --------------------------------------------------------------------------- #
# 1. Catalog / Factory / Management Probe & Model Discovery
# --------------------------------------------------------------------------- #


def test_catalog_factory_probe_and_discovery(isolated_env: dict[str, Any]) -> None:
    spec = provider_type_spec(ACP_PROVIDER_TYPE)
    assert spec is not None
    assert spec.role == "model"
    assert spec.label == "Antigravity ACP (Neon)"
    assert spec.requires_base_url is False
    assert spec.requires_secret is False
    assert spec.supports_model_discovery is True
    assert spec.supports_probe is True
    assert spec.brand_id == "antigravity"
    assert ACP_PROVIDER_TYPE in MODEL_PROVIDER_TYPES

    fake_agy = _make_fake_agy(isolated_env["tmp_path"])
    SessionFactory = isolated_env["session_factory"]
    settings = isolated_env["settings"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]

    with SessionFactory() as db:
        svc = ProviderService(db, ws_id, user_id, settings)
        created = svc.create(
            ProviderCreateRequest(
                display_name="My Antigravity ACP",
                provider_type=ACP_PROVIDER_TYPE,
                capabilities={"binary_path": fake_agy},
            ),
            auto_probe=False,
        )
        assert created.provider_type == ACP_PROVIDER_TYPE
        assert created.base_url is None
        assert created.status == "configured_disabled"

        probed = svc.probe(created.id)
        assert probed.status == "healthy"
        assert probed.enabled is True
        assert probed.remote_capability is True
        probe_details = probed.capabilities["last_probe_details"]
        assert probe_details["binary_path"] == fake_agy
        assert probe_details["version"] == "1.5.31-test"

        discovered = svc.models(created.id)
        assert discovered["status"] in {"discovered", "discovered_with_warnings"}
        by_id = {m["id"]: m for m in discovered["models"]}
        for expected_id in SUPPORTED_MODEL_IDS:
            assert expected_id in by_id
        neon_caps = by_id["gemini-4-neon"]["capabilities"]
        assert neon_caps["reasoning_efforts"] == ["low", "medium", "high", "xhigh"]
        assert neon_caps["context_window_tokens"] == 1_048_576
        assert neon_caps["supports_image_input"] is True
        assert neon_caps["supports_vision"] is True
        assert neon_caps["supports_agent_tools"] is True

        # Enable/disable round-trip without requiring base_url or api_key.
        disabled = svc.update(created.id, ProviderUpdateRequest(enabled=False))
        assert disabled.enabled is False
        reenabled = svc.update(created.id, ProviderUpdateRequest(enabled=True))
        assert reenabled.enabled is True

        # Factory instantiates ACPModelProvider with thinking_mode mapped cleanly.
        invalidate_provider_plan_cache(ws_id)
        adapter = model_provider_for_workspace(
            db,
            ws_id,
            settings,
            provider_id=created.id,
            model_id="gemini-4-neon",
            thinking_mode="xhigh",
        )
        assert isinstance(adapter, ACPModelProvider)
        assert is_acp_provider(adapter)
        assert adapter.supports_structured_chat is True
        assert adapter.remote_capability is True
        assert adapter.model_id == "gemini-4-neon"
        assert adapter.thinking_mode == "xhigh"
        assert adapter.actual_reasoning_effort == "xhigh"

        # Structured generate_json & stream_answer work via fake agy CLI.
        json_out = adapter.generate_json(
            "Return JSON",
            "test_schema",
            {"type": "object", "properties": {"answer": {"type": "string"}}},
        )
        assert json_out == {"answer": "ok", "score": 95}
        assert adapter.last_usage["input_tokens"] == 12
        assert adapter.last_usage["output_tokens"] == 8

        streamed = "".join(adapter.stream_answer("Say hi"))
        assert "hello from fake agy" in streamed


# --------------------------------------------------------------------------- #
# 2. Strict Permission Allowlist & Host FS/Terminal Lockdown
# --------------------------------------------------------------------------- #


def test_request_permission_allowlist_and_host_lockdown() -> None:
    client = LearnGraphACPClient()
    allow_deny_options = [
        PermissionOption(option_id="allow", name="Allow", kind="allow_once"),
        PermissionOption(option_id="deny", name="Deny", kind="reject_once"),
    ]
    allow_only_options = [
        PermissionOption(option_id="allow", name="Allow", kind="allow_once"),
    ]

    async def _run() -> None:
        # 1. Allowed: learngraph MCP lg_* tool
        allowed_call = ToolCallUpdate(
            tool_call_id="tc-1",
            name="call_mcp_tool",
            raw_input={
                "ServerName": "learngraph",
                "ToolName": "lg_graph_read",
                "Arguments": {"graph_id": "g-1"},
            },
        )
        resp = await client.request_permission(
            options=allow_deny_options,
            session_id="acp-s1",
            tool_call=allowed_call,
        )
        assert isinstance(resp.outcome, AllowedOutcome)
        assert resp.outcome.option_id == "allow"

        # 2. Denied: built-in run_command / write_file
        for forbidden_name in ("run_command", "write_file", "read_file", "edit_file"):
            denied_call = ToolCallUpdate(
                tool_call_id=f"tc-{forbidden_name}",
                name=forbidden_name,
                raw_input={"CommandLine": "rm -rf /"},
            )
            resp = await client.request_permission(
                options=allow_deny_options,
                session_id="acp-s1",
                tool_call=denied_call,
            )
            assert isinstance(resp.outcome, AllowedOutcome)
            assert resp.outcome.option_id == "deny"

            # Without a "deny" option -> DeniedOutcome()
            resp_no_deny = await client.request_permission(
                options=allow_only_options,
                session_id="acp-s1",
                tool_call=denied_call,
            )
            assert isinstance(resp_no_deny.outcome, DeniedOutcome)

        # 3. Denied: external MCP server even with lg_ tool name
        external_mcp = ToolCallUpdate(
            tool_call_id="tc-ext",
            name="call_mcp_tool",
            raw_input={"ServerName": "codeg-mcp", "ToolName": "lg_graph_read"},
        )
        resp_ext = await client.request_permission(
            options=allow_deny_options,
            session_id="acp-s1",
            tool_call=external_mcp,
        )
        assert isinstance(resp_ext.outcome, AllowedOutcome)
        assert resp_ext.outcome.option_id == "deny"

        # 4. Denied: learngraph MCP tool without lg_ prefix
        non_lg_tool = ToolCallUpdate(
            tool_call_id="tc-nonlg",
            name="call_mcp_tool",
            raw_input={"ServerName": "learngraph", "ToolName": "exec_shell"},
        )
        resp_nonlg = await client.request_permission(
            options=allow_deny_options,
            session_id="acp-s1",
            tool_call=non_lg_tool,
        )
        assert isinstance(resp_nonlg.outcome, AllowedOutcome)
        assert resp_nonlg.outcome.option_id == "deny"

        # 5. Host FS & Terminal callbacks raise method_not_found (-32601)
        with pytest.raises(RequestError) as exc_read:
            await client.read_text_file(path="/etc/passwd", session_id="acp-s1")
        assert exc_read.value.code == -32601

        with pytest.raises(RequestError) as exc_write:
            await client.write_text_file(
                content="bad", path="/tmp/x", session_id="acp-s1"
            )
        assert exc_write.value.code == -32601

        with pytest.raises(RequestError) as exc_term:
            await client.create_terminal(command="whoami", session_id="acp-s1")
        assert exc_term.value.code == -32601

    asyncio.run(_run())


# --------------------------------------------------------------------------- #
# 3. TurnContextRegistry Channel Lifecycle & Unauthorized Rejection
# --------------------------------------------------------------------------- #


def test_turn_context_registry_channel_lifecycle_and_http_auth(
    isolated_env: dict[str, Any],
) -> None:
    registry = TurnContextRegistry()
    channel_token = registry.allocate_channel(isolated_env["chat_session_id"])

    # Channel exists for HTTP handshake, but has NO active turn yet.
    assert registry.is_known_token(channel_token) is True
    assert registry.resolve(channel_token) is None

    ctx1 = TurnContext(
        workspace_id=isolated_env["workspace_id"],
        actor_id=isolated_env["user_id"],
        tenant_id=isolated_env["tenant_id"],
        permissions=isolated_env["permissions"],
        chat_session_id=isolated_env["chat_session_id"],
        user_message_id="u-1",
        assistant_message_id="a-1",
        session_factory=isolated_env["session_factory"],
    )
    registry.bind_turn(channel_token, ctx1)
    assert registry.resolve(channel_token) is ctx1

    # Next turn updates binding on the same persistent channel token.
    ctx2 = TurnContext(
        workspace_id=isolated_env["workspace_id"],
        actor_id=isolated_env["user_id"],
        tenant_id=isolated_env["tenant_id"],
        permissions=isolated_env["permissions"],
        chat_session_id=isolated_env["chat_session_id"],
        user_message_id="u-2",
        assistant_message_id="a-2",
        session_factory=isolated_env["session_factory"],
    )
    registry.bind_turn(channel_token, ctx2)
    assert registry.resolve(channel_token) is ctx2

    # End of turn clears active binding while preserving channel slot.
    registry.clear_turn(channel_token)
    assert registry.is_known_token(channel_token) is True
    assert registry.resolve(channel_token) is None

    # Verify HTTP middleware rejects missing/invalid tokens with 401.
    server = EmbeddedMCPServer(registry, settings=isolated_env["settings"])
    url = server.start()
    try:
        with httpx.Client(trust_env=False, timeout=5.0) as http:
            r_missing = http.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            assert r_missing.status_code == 401

            r_bad = http.post(
                url,
                headers={ACP_TOKEN_HEADER: "invalid-token"},
                json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
            )
            assert r_bad.status_code == 401

            # Calling a tool directly without active turn raises ToolError.
            with pytest.raises(ToolError):
                server.tools.lg_study_notes_list(_token=channel_token)

            # Valid channel token passes HTTP auth layer (reaches FastMCP handler).
            r_init = http.post(
                url,
                headers={
                    ACP_TOKEN_HEADER: channel_token,
                    "Accept": "application/json, text/event-stream",
                },
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": {"name": "pytest", "version": "1.0"},
                    },
                },
            )
            assert r_init.status_code == 200
    finally:
        server.stop()
        registry.release_channel(channel_token)
        assert registry.is_known_token(channel_token) is False


# --------------------------------------------------------------------------- #
# 4. FastMCP Reverse Domain Tools Against Isolated SQLite
# --------------------------------------------------------------------------- #


def test_fastmcp_domain_tools_against_temp_sqlite(
    isolated_env: dict[str, Any],
) -> None:
    registry = TurnContextRegistry()
    ctx = TurnContext(
        workspace_id=isolated_env["workspace_id"],
        actor_id=isolated_env["user_id"],
        tenant_id=isolated_env["tenant_id"],
        permissions=isolated_env["permissions"],
        chat_session_id=isolated_env["chat_session_id"],
        user_message_id=isolated_env["user_message_id"],
        assistant_message_id=isolated_env["assistant_message_id"],
        session_factory=isolated_env["session_factory"],
    )
    token = registry.register(ctx)
    server = EmbeddedMCPServer(registry, settings=isolated_env["settings"])
    tools = server.tools

    # Seed one StudyNote in temp DB so notes tools return real data.
    with isolated_env["session_factory"]() as db:
        note = StudyNote(
            id=f"note-{uuid4().hex[:8]}",
            workspace_id=isolated_env["workspace_id"],
            owner_id=isolated_env["user_id"],
            title="图论学习笔记",
            blocks=[
                {
                    "id": "blk-1",
                    "type": "paragraph",
                    "content": [{"type": "text", "text": "Dijkstra 算法要求边权非负。"}],
                    "children": [],
                }
            ],
            revision=1,
        )
        db.add(note)
        db.commit()
        note_id = note.id

    # 1. lg_goal_read (no goal yet) -> lg_goal_create -> lg_goal_confirm -> lg_goal_read
    read_empty = json.loads(tools.lg_goal_read(_token=token))
    assert read_empty["goal_bound"] is False

    created_goal = json.loads(
        tools.lg_goal_create(
            title="图论与最短路径",
            intent="面试与算法竞赛",
            time_limit="两周，每天 1 小时",
            desired_outcome="独立写出 Dijkstra 与 Bellman-Ford",
            _token=token,
        )
    )
    assert created_goal["status"] == "clarifying"
    assert created_goal["title"] == "图论与最短路径"

    confirmed_goal = json.loads(tools.lg_goal_confirm(_token=token))
    assert confirmed_goal["status"] == "confirmed"

    read_bound = json.loads(tools.lg_goal_read(_token=token))
    assert read_bound["goal_id"] == created_goal["goal_id"]
    assert read_bound["status"] == "confirmed"

    # 2. lg_graph_create -> persists GraphChangeSet AND pushes side_effect review card
    graph_created = json.loads(
        tools.lg_graph_create(
            graph_title="图论与最短路径图谱",
            summary="包含图论基础与单源最短路径核心知识树",
            nodes=[
                {
                    "ref": "root",
                    "change": "add",
                    "label": "图论与最短路径",
                    "description": "图论基础结构与经典最短路径算法总览",
                    "node_type": "root",
                    "rationale": "顶层主题根节点",
                },
                {
                    "ref": "dijkstra",
                    "change": "add",
                    "label": "Dijkstra 算法",
                    "description": "面向非负权图的贪心单源最短路算法",
                    "node_type": "method",
                    "rationale": "核心算法节点",
                },
                {
                    "ref": "bellman_ford",
                    "change": "add",
                    "label": "Bellman-Ford 算法",
                    "description": "支持负权边并可检测负环的最短路算法",
                    "node_type": "method",
                    "rationale": "负权图对比节点",
                },
            ],
            edges=[
                {
                    "source_ref": "root",
                    "target_ref": "dijkstra",
                    "relation": "contains",
                    "rationale": "从属关系",
                },
                {
                    "source_ref": "root",
                    "target_ref": "bellman_ford",
                    "relation": "contains",
                    "rationale": "从属关系",
                },
                {
                    "source_ref": "dijkstra",
                    "target_ref": "bellman_ford",
                    "relation": "contrast",
                    "rationale": "非负权与负权算法对比",
                },
            ],
            _token=token,
        )
    )
    assert graph_created["review_required"] is True
    assert graph_created["proposal_id"]

    side_effects = ctx.drain_side_effects()
    assert len(side_effects) == 1
    assert side_effects[0]["type"] == "graph_change_set"
    assert side_effects[0]["graph_change_set_id"] == graph_created["proposal_id"]
    assert isinstance(side_effects[0]["artifact"], dict)

    # 3. lg_workspace_search finds our Goal, Note, and Session
    search_res = json.loads(tools.lg_workspace_search(query="图论", _token=token))
    assert search_res["ok"] is True
    assert any(g["title"] == "图论与最短路径" for g in search_res.get("goals", []))
    assert any(n["id"] == note_id for n in search_res.get("notes", []))

    # 4. Study notes list / read / suggest
    notes_list = json.loads(tools.lg_study_notes_list(_token=token))
    assert notes_list["ok"] is True
    assert len(notes_list["notes"]) == 1
    assert notes_list["notes"][0]["id"] == note_id

    note_read = json.loads(tools.lg_study_note_read(note_id=note_id, _token=token))
    assert note_read["ok"] is True
    assert note_read["blocks"][0]["block_id"] == "blk-1"

    note_suggest = json.loads(
        tools.lg_study_note_suggest(
            note_id=note_id,
            block_id="blk-1",
            original="边权非负",
            replacement="所有边权均非负（w >= 0）",
            comment="补充数学表述更严谨",
            _token=token,
        )
    )
    assert note_suggest["ok"] is True
    assert note_suggest["status"] == "pending_review"

    # 5. Mastery, due reviews, wrong book, memory search, session files all succeed cleanly
    mastery_res = json.loads(tools.lg_learning_mastery_read(_token=token))
    assert mastery_res["ok"] is True

    due_res = json.loads(tools.lg_review_list_due(_token=token))
    assert due_res["ok"] is True
    assert due_res["count"] == 0

    wrong_book_res = json.loads(tools.lg_practice_wrong_book(_token=token))
    assert wrong_book_res["ok"] is True
    assert "wrong_book" in wrong_book_res
    assert "today_plan" in wrong_book_res

    files_res = json.loads(tools.lg_file_search_and_read(action="list", _token=token))
    assert files_res["count"] == 0

    registry.unregister(token)


# --------------------------------------------------------------------------- #
# 5. ACPChatStreamRunner Event Mapping, Rich SVG Parsing, Persistence & Cancel
# --------------------------------------------------------------------------- #


def _parse_sse_events(raw_chunks: list[str]) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for chunk in raw_chunks:
        for block in chunk.split("\n\n"):
            data_lines = [
                line[len("data:") :].strip()
                for line in block.splitlines()
                if line.startswith("data:")
            ]
            if not data_lines:
                continue
            try:
                events.append(json.loads("\n".join(data_lines)))
            except json.JSONDecodeError:
                continue
    return events


def test_acp_chat_stream_runner_full_event_mapping_and_persistence(
    isolated_env: dict[str, Any],
) -> None:
    SessionFactory = isolated_env["session_factory"]
    settings = isolated_env["settings"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]
    tenant_id = isolated_env["tenant_id"]
    chat_session_id = isolated_env["chat_session_id"]

    # Seed a confirmed Goal so a real GraphChangeSet can be bound during the stream.
    with SessionFactory() as db:
        goal = Goal(
            id=f"goal-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            title="动态规划",
            raw_prompt="学习动态规划",
            status="confirmed",
        )
        db.add(goal)
        chat_sess = db.get(ChatSession, chat_session_id)
        assert chat_sess is not None
        chat_sess.goal_id = goal.id
        db.commit()

    def fake_acp_events(
        turn_context: TurnContext,
        prompt_blocks: Any,
        model_id: str,
        thinking_mode: str | None,
        cancel_check: Any,
    ):
        # 1. Thought stream
        yield {"type": "thought_delta", "text": "先确认目标，再构造图谱提案并画流程图。"}
        # 2. Tool start -> simulate MCP tool creating a side effect -> tool completed
        yield {
            "type": "tool_start",
            "tool_call_id": "call-lg-1",
            "name": "call_mcp_tool",
            "title": "lg_graph_create",
            "raw_input": {
                "ServerName": "learngraph",
                "ToolName": "lg_graph_create",
                "Arguments": {"graph_title": "动态规划知识树"},
            },
        }
        yield {
            "type": "side_effect",
            "side_effect": {
                "type": "graph_change_set",
                "tool_name": "lg_graph_create",
                "graph_change_set_id": "gcs-mock-1",
                "mode": "create",
                "graph_id": None,
                "base_revision": 0,
                "summary": "动态规划知识树提案",
                "artifact": {
                    "type": "component",
                    "status": "completed",
                    "data": {
                        "component_type": "graph_change_review",
                        "proposal_id": "gcs-mock-1",
                        "mode": "create",
                    },
                },
            },
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "call-lg-1",
            "status": "completed",
            "raw_output": {"proposal_id": "gcs-mock-1", "review_required": True},
        }
        # 3. Text stream containing an inline :::svg NDJSON block (parsed via rich_events)
        yield {"type": "text_delta", "text": "已为你生成提案，先看核心转移图解：\n\n"}
        yield {
            "type": "text_delta",
            "text": (
                ":::svg dp1\n"
                '{"viewBox":[0,0,400,180],"title":"状态转移"}\n'
                '{"id":"b1","tag":"rect","attrs":{"x":20,"y":40,"width":120,"height":50,"rx":8,"fill":"#dbeafe"}}\n'
                '{"id":"t1","tag":"text","attrs":{"x":80,"y":70,"text-anchor":"middle"},"text":"dp[i-1]"}\n'
                ":::\n\n"
            ),
        }
        yield {"type": "text_delta", "text": "请点击上方卡片确认应用该图谱。"}
        # 4. Usage & completion
        yield {
            "type": "prompt_completed",
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": 1200,
                "output_tokens": 350,
                "cached_input_tokens": 400,
                "reasoning_tokens": 90,
            },
        }

    with SessionFactory() as db:
        provider = ACPModelProvider(
            provider_id="prov-acp-1",
            model_id=ACP_DEFAULT_MODEL,
        )
        chat_svc = ChatService(
            db,
            ws_id,
            user_id,
            provider,
            tenant_id=tenant_id,
            settings=settings,
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=isolated_env["permissions"],
            event_stream_override=fake_acp_events,
        )
        raw_sse = list(
            runner.create_stream(
                chat_session_id,
                MessageCreateRequest(
                    content="帮我建立动态规划图谱并画一个转移图解",
                    agent_mode=True,
                    thinking_mode="high",
                    require_stream_svg=True,
                ),
                idempotency_key="idem-acp-1",
            )
        )

    events = _parse_sse_events(raw_sse)
    event_types = [e.get("type") for e in events]

    assert "message.started" in event_types
    assert "tool.started" in event_types
    assert "tool.completed" in event_types
    assert "graph.update.proposed" in event_types
    assert "message.completed" in event_types

    # Verify reasoning_content part events were emitted.
    reasoning_deltas = [
        e
        for e in events
        if e.get("type") == "part.delta"
        and (e.get("payload") or {}).get("part", {}).get("type") == "reasoning_content"
    ]
    assert reasoning_deltas

    # Verify inline :::svg was parsed into an svg part event.
    svg_events = [
        e
        for e in events
        if (e.get("payload") or {}).get("part", {}).get("type") == "svg"
    ]
    assert svg_events, f"Expected svg part events, got types: {event_types}"

    # Verify DB persistence: assistant message, parts, usage event, and trace.
    with SessionFactory() as db:
        asst_messages = list(
            db.scalars(
                select(Message)
                .where(
                    Message.workspace_id == ws_id,
                    Message.session_id == chat_session_id,
                    Message.role == "assistant",
                    Message.status == "completed",
                )
                .order_by(Message.created_at.desc())
            )
        )
        assert len(asst_messages) == 1
        msg = asst_messages[0]
        assert "请点击上方卡片确认应用该图谱" in msg.content
        assert msg.provider_trace["provider_type"] == ACP_PROVIDER_TYPE
        assert msg.provider_trace["input_tokens"] == 1200
        assert msg.provider_trace["output_tokens"] == 350
        assert msg.provider_trace["reasoning_tokens"] == 90

        version = db.scalar(
            select(MessageVersion).where(MessageVersion.message_id == msg.id)
        )
        assert version is not None and version.status == "completed"
        parts = list(
            db.scalars(
                select(MessagePartRecord).where(
                    MessagePartRecord.message_version_id == version.id
                )
            )
        )
        part_types = {p.part_type for p in parts}
        assert {"acknowledgement", "reasoning_content", "tool_call", "component", "svg", "text"}.issubset(
            part_types
        )
        tool_part = next(p for p in parts if p.part_type == "tool_call")
        assert tool_part.data["tool_name"] == "lg_graph_create"

        usage_rows = list(
            db.scalars(select(UsageEvent).where(UsageEvent.workspace_id == ws_id))
        )
        assert len(usage_rows) >= 1
        assert usage_rows[-1].input_tokens == 1200
        assert usage_rows[-1].output_tokens == 350

        stream_rows = list(
            db.scalars(
                select(MessageStreamEvent).where(
                    MessageStreamEvent.message_version_id == version.id
                )
            )
        )
        assert any(r.event_type == "graph.update.proposed" for r in stream_rows)


def test_acp_chat_stream_runner_handles_cancellation(
    isolated_env: dict[str, Any],
) -> None:
    SessionFactory = isolated_env["session_factory"]
    settings = isolated_env["settings"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]
    tenant_id = isolated_env["tenant_id"]
    chat_session_id = isolated_env["chat_session_id"]

    def cancelling_acp_events(
        turn_context: TurnContext,
        prompt_blocks: Any,
        model_id: str,
        thinking_mode: str | None,
        cancel_check: Any,
    ):
        yield {"type": "text_delta", "text": "开始回答..."}
        # Simulate user pressing Stop button (sets MessageControl.cancel_requested=True)
        with SessionFactory() as control_db:
            ctrl = control_db.scalar(
                select(MessageControl).where(
                    MessageControl.message_version_id == turn_context.assistant_version_id
                )
            )
            assert ctrl is not None
            ctrl.cancel_requested = True
            control_db.commit()
        yield {"type": "text_delta", "text": "不应继续输出"}

    with SessionFactory() as db:
        provider = ACPModelProvider(
            provider_id="prov-acp-cancel",
            model_id=ACP_DEFAULT_MODEL,
        )
        chat_svc = ChatService(
            db,
            ws_id,
            user_id,
            provider,
            tenant_id=tenant_id,
            settings=settings,
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=isolated_env["permissions"],
            event_stream_override=cancelling_acp_events,
        )
        raw_sse = list(
            runner.create_stream(
                chat_session_id,
                MessageCreateRequest(content="请输出一段长回答", agent_mode=True),
            )
        )

    events = _parse_sse_events(raw_sse)
    event_types = [e.get("type") for e in events]
    assert "message.accepted" in event_types
    assert event_types.index("message.accepted") < event_types.index("message.started")
    assert "message.cancelled" in event_types
    assert "message.completed" not in event_types


def test_acp_fastmcp_goal_aliases_and_permission_denial_log(
    isolated_env: dict[str, Any],
    caplog: pytest.LogCaptureFixture,
) -> None:
    import asyncio
    import logging

    from app.acp.mcp_server import build_learngraph_fastmcp

    registry = TurnContextRegistry()
    mcp, _tools = build_learngraph_fastmcp(registry, settings=isolated_env["settings"])
    token = registry.register(
        TurnContext(
            workspace_id=isolated_env["workspace_id"],
            actor_id=isolated_env["user_id"],
            tenant_id=isolated_env["tenant_id"],
            permissions=isolated_env["permissions"],
            chat_session_id=isolated_env["chat_session_id"],
            session_factory=isolated_env["session_factory"],
        )
    )
    try:
        # Verify FastMCP schema exposes compatibility aliases without Pydantic rejection
        create_tool = asyncio.run(mcp.get_tool("lg_goal_create"))
        confirm_tool = asyncio.run(mcp.get_tool("lg_goal_confirm"))
        graph_tool = asyncio.run(mcp.get_tool("lg_graph_create"))
        assert "description" in create_tool.parameters.get("properties", {})
        assert "goal_id" in confirm_tool.parameters.get("properties", {})
        assert "contains" in (graph_tool.description or "")
        assert "node_type" in (graph_tool.description or "")

        # Verify security allowlist denial logs a warning
        client = LearnGraphACPClient()
        caplog.set_level(logging.WARNING, logger="app.acp.client")
        denied = asyncio.run(
            client.request_permission(
                options=[
                    PermissionOption(option_id="allow", name="Allow", kind="allow_once"),
                    PermissionOption(option_id="deny", name="Deny", kind="reject_once"),
                ],
                session_id="sess-sec-log",
                tool_call=ToolCallUpdate(
                    tool_call_id="tc-host-cmd",
                    name="run_command",
                    raw_input={"command": "whoami"},
                ),
            )
        )
        assert getattr(denied.outcome, "option_id", None) == "deny"
        assert any("denied non-LearnGraph tool call" in rec.message for rec in caplog.records)
    finally:
        registry.unregister(token)


# --------------------------------------------------------------------------- #
# P0-1, P0-3, P1-2, P1-3, P2-1, P2-2 Regression Tests
# --------------------------------------------------------------------------- #


def test_unified_chat_service_acp_dispatch_no_recursion_and_auth_passthrough(
    isolated_env: dict[str, Any],
) -> None:
    """ChatService.create_stream & retry_message auto-dispatch to ACP without recursion."""
    from unittest.mock import patch

    SessionFactory = isolated_env["session_factory"]
    settings = isolated_env["settings"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]
    chat_session_id = isolated_env["chat_session_id"]
    perms = isolated_env["permissions"]

    captured: list[dict[str, Any]] = []

    def _fake_stream(self_runner, sid, payload, **kwargs):
        captured.append(
            {
                "op": "create",
                "sid": sid,
                "content": payload.content,
                "permissions": self_runner.permissions,
                "auth_session_id": self_runner._resolve_auth_session_id(),
            }
        )
        yield "event: message.completed\ndata: {}\n\n"

    def _fake_retry(self_runner, sid, mid, payload=None):
        captured.append(
            {
                "op": "retry",
                "sid": sid,
                "mid": mid,
                "permissions": self_runner.permissions,
                "auth_session_id": self_runner._resolve_auth_session_id(),
            }
        )
        yield "event: message.completed\ndata: {}\n\n"

    acp_provider = ACPModelProvider(provider_id="prov-acp-unified", model_id=ACP_DEFAULT_MODEL)

    with SessionFactory() as db:
        svc = ChatService(
            db,
            ws_id,
            user_id,
            acp_provider,
            settings=settings,
            workspace_permissions=perms,
            auth_session_id="auth-sid-unified",
        )
        with (
            patch("app.acp.get_acp_runtime", return_value=object()),
            patch.object(ACPChatStreamRunner, "create_stream", _fake_stream),
            patch.object(ACPChatStreamRunner, "retry_message", _fake_retry),
        ):
            chunks = list(
                svc.create_stream(
                    chat_session_id,
                    MessageCreateRequest(content="后台入口自动走 ACP", agent_mode=True),
                )
            )
            assert chunks
            retry_chunks = list(
                svc.retry_message(
                    chat_session_id,
                    isolated_env["assistant_message_id"],
                )
            )
            assert retry_chunks

    assert len(captured) == 2
    assert captured[0]["op"] == "create"
    assert captured[0]["permissions"] == perms
    assert captured[0]["auth_session_id"] == "auth-sid-unified"
    assert captured[1]["op"] == "retry"
    assert captured[1]["mid"] == isolated_env["assistant_message_id"]
    assert captured[1]["auth_session_id"] == "auth-sid-unified"

    # Also verify real build_chat_service carries permissions + auth_session_id for background callers.
    from app.services.chat_service_factory import build_chat_service

    with SessionFactory() as db:
        ws = db.get(Workspace, ws_id)
        assert ws is not None
        ctx = WorkspaceContext(
            principal=isolated_env["principal"],
            workspace=ws,
            permissions=perms,
        )
        with patch(
            "app.services.chat_service_factory.model_provider_for_workspace",
            return_value=acp_provider,
        ):
            built = build_chat_service(
                db, workspace_context=ctx, settings=settings, agent_mode=False
            )
            assert built._resolve_acp_permissions() == perms
            assert built._resolve_acp_auth_session_id() == isolated_env["principal"].session_id


def test_acp_model_provider_supports_agent_tools_multimodal_and_effort_off(
    tmp_path: Path,
) -> None:
    """P0-3 + P1-2: supports_agent_tools=True, native multimodal stream_chat, and effort=none."""
    import base64
    from io import BytesIO
    from unittest.mock import patch

    from acp.schema import ImageContentBlock, TextContentBlock
    from PIL import Image

    from app.acp.adapter import _resolve_cli_model_and_effort
    from app.providers.ports.model import ProviderChatMessage
    from app.voice.model_bridge import ProviderChatClient

    # 1. supports_agent_tools attribute on class & instance (fixes voice/model_bridge.py)
    provider = ACPModelProvider(provider_id="prov-acp-robust", model_id=ACP_DEFAULT_MODEL)
    assert ACPModelProvider.supports_agent_tools is True
    assert provider.supports_agent_tools is True

    # Voice bridge accepts tools without raising "does not support tools"
    bridge = ProviderChatClient(provider)
    assert getattr(bridge.provider, "supports_agent_tools", False) is True

    # 2. thinking_mode="off" maps to lowest supported effort ("low") for low..xhigh models,
    #    retains "none" only when the model advertises "none", and omits --effort when unsupported.
    assert _resolve_cli_model_and_effort("gemini-4-neon", "off") == ("gemini-4-neon", "low")
    assert _resolve_cli_model_and_effort("gemini-4-neon", "none") == ("gemini-4-neon", "low")
    assert _resolve_cli_model_and_effort("gemini-4-neon", "high") == ("gemini-4-neon", "high")
    assert _resolve_cli_model_and_effort("gemini-4-neon", "") == ("gemini-4-neon", None)
    assert _resolve_cli_model_and_effort(
        "gemini-4-neon",
        "off",
        capabilities={"reasoning_efforts": ["none", "low", "medium"]},
    ) == ("gemini-4-neon", "none")
    assert _resolve_cli_model_and_effort("gemini-pro-orchestrator-neon", "off") == (
        "gemini-pro-orchestrator-neon",
        None,
    )

    # 3. stream_chat preserves content_parts images as native ImageContentBlock via ACP
    buf = BytesIO()
    Image.new("RGB", (8, 8), (12, 140, 220)).save(buf, format="PNG")
    data_uri = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")

    sent_blocks: list[Any] = []

    def _fake_multimodal(blocks):
        sent_blocks.extend(blocks)
        yield {"type": "thought_delta", "text": "先观察图片色块"}
        yield {"type": "text_delta", "text": "这是一张蓝色方块图片。"}
        yield {
            "type": "prompt_completed",
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 20, "output_tokens": 10},
        }

    with patch.object(provider, "_stream_multimodal_acp_blocks", side_effect=_fake_multimodal):
        events = list(
            provider.stream_chat(
                [
                    ProviderChatMessage(
                        role="user",
                        content="这张图里有什么？",
                        content_parts=[
                            {"type": "input_image", "image_url": data_uri},
                        ],
                    )
                ]
            )
        )

    assert any(isinstance(b, TextContentBlock) for b in sent_blocks)
    img_blocks = [b for b in sent_blocks if isinstance(b, ImageContentBlock)]
    assert len(img_blocks) == 1
    assert img_blocks[0].mime_type == "image/png"
    assert any(ev.type == "text_delta" and "蓝色方块" in (ev.content or "") for ev in events)
    assert any(ev.type == "completed" for ev in events)
    assert provider.last_usage.get("input_tokens") == 20


def test_acp_session_pool_thinking_off_and_idle_reaper() -> None:
    """P1-2: thought_level actively switches down on 'off' + background reaper cleans idle sessions."""
    import time
    from types import SimpleNamespace

    from app.acp.client import ACPSessionPool, _PooledACPSession

    class _FakeConn:
        def __init__(self, allowed_values: list[str], initial: str = "high") -> None:
            self.calls: list[tuple[str, str, str]] = []
            self.allowed_values = allowed_values
            self.initial = initial

        async def set_config_option(self, opt_id: str, session_id: str, value: str):
            self.calls.append((opt_id, session_id, value))
            return SimpleNamespace(
                config_options=[
                    SimpleNamespace(
                        id="thought_level",
                        current_value=value,
                        options=[SimpleNamespace(value=v) for v in self.allowed_values],
                    )
                ]
            )

    class _FakeProc:
        returncode = None

        def terminate(self) -> None:
            self.returncode = 0

        async def wait(self) -> int:
            self.returncode = 0
            return 0

        def kill(self) -> None:
            self.returncode = -9

    class _FakeCM:
        def __init__(self) -> None:
            self.exited = False

        async def __aexit__(self, *args) -> None:
            self.exited = True

    # 1. thinking_mode="off" switches thought_level to "none" when allowed, else "low".
    registry = TurnContextRegistry()
    pool = ACPSessionPool(
        ACPSettings(idle_ttl_seconds=1, idle_reaper_interval_seconds=0.05),
        registry,
        mcp_url_provider=lambda: "",
        reaper_interval_seconds=0.05,
    )

    async def _check_thought_off() -> None:
        conn_with_none = _FakeConn(["none", "low", "medium", "high"])
        entry1 = _PooledACPSession(
            chat_session_id="s-none",
            acp_session_id="acp-1",
            channel_token=None,
            cwd="/tmp/nonexistent-lg-1",
            client=LearnGraphACPClient(),
            conn=conn_with_none,
            proc=_FakeProc(),
            cm=_FakeCM(),
            current_model="gemini-4-neon",
            current_thought_level="high",
            config_options=[
                SimpleNamespace(
                    id="thought_level",
                    current_value="high",
                    options=[SimpleNamespace(value=v) for v in ["none", "low", "medium", "high"]],
                )
            ],
        )
        await pool._apply_model_and_effort(
            entry1, model_id="gemini-4-neon", thinking_mode="off"
        )
        assert ("thought_level", "acp-1", "none") in conn_with_none.calls
        assert entry1.current_thought_level == "none"

        conn_min_low = _FakeConn(["low", "medium", "high"])
        entry2 = _PooledACPSession(
            chat_session_id="s-low",
            acp_session_id="acp-2",
            channel_token=None,
            cwd="/tmp/nonexistent-lg-2",
            client=LearnGraphACPClient(),
            conn=conn_min_low,
            proc=_FakeProc(),
            cm=_FakeCM(),
            current_model="gemini-4-neon",
            current_thought_level="high",
            config_options=[
                SimpleNamespace(
                    id="thought_level",
                    current_value="high",
                    options=[SimpleNamespace(value=v) for v in ["low", "medium", "high"]],
                )
            ],
        )
        await pool._apply_model_and_effort(
            entry2, model_id="gemini-4-neon", thinking_mode="off"
        )
        assert ("thought_level", "acp-2", "low") in conn_min_low.calls
        assert entry2.current_thought_level == "low"

    asyncio.run(_check_thought_off())

    # 2. Background idle reaper automatically destroys expired idle sessions.
    pool.start()
    try:
        expired_cm = _FakeCM()
        expired_proc = _FakeProc()
        fresh_cm = _FakeCM()
        fresh_proc = _FakeProc()
        pool._sessions["expired-sess"] = _PooledACPSession(
            chat_session_id="expired-sess",
            acp_session_id="acp-exp",
            channel_token=None,
            cwd="/tmp/nonexistent-lg-exp",
            client=LearnGraphACPClient(),
            conn=_FakeConn(["low"]),
            proc=expired_proc,
            cm=expired_cm,
            last_used_at=time.monotonic() - 120.0,
        )
        pool._sessions["fresh-sess"] = _PooledACPSession(
            chat_session_id="fresh-sess",
            acp_session_id="acp-fresh",
            channel_token=None,
            cwd="/tmp/nonexistent-lg-fresh",
            client=LearnGraphACPClient(),
            conn=_FakeConn(["low"]),
            proc=fresh_proc,
            cm=fresh_cm,
            last_used_at=time.monotonic() + 300.0,
        )
        deadline = time.monotonic() + 2.0
        while "expired-sess" in pool._sessions and time.monotonic() < deadline:
            time.sleep(0.03)
        assert "expired-sess" not in pool._sessions
        assert expired_cm.exited is True
        assert "fresh-sess" in pool._sessions
        assert fresh_cm.exited is False
    finally:
        asyncio.run(pool.close_all())
        assert fresh_cm.exited is True


def test_acp_large_image_compression_and_budget_guard(
    isolated_env: dict[str, Any],
) -> None:
    """P1-3: Oversized images (>4MB) are proportionally compressed to stay within ACP frame limits."""
    import base64
    from io import BytesIO

    from PIL import Image

    from app.acp.adapter import ACP_SINGLE_IMAGE_MAX_BYTES, _prepare_image_bytes_for_acp

    # Create a large high-entropy PNG exceeding 4 MiB.
    width, height = 1600, 1200
    noise = os.urandom(width * height * 3)
    img = Image.frombytes("RGB", (width, height), noise)
    raw_buf = BytesIO()
    img.save(raw_buf, format="PNG", compress_level=0)
    raw_bytes = raw_buf.getvalue()
    assert len(raw_bytes) > ACP_SINGLE_IMAGE_MAX_BYTES

    compressed, out_mime = _prepare_image_bytes_for_acp(
        raw_bytes, "image/png", max_bytes=ACP_SINGLE_IMAGE_MAX_BYTES
    )
    assert len(compressed) <= ACP_SINGLE_IMAGE_MAX_BYTES
    assert out_mime in {"image/jpeg", "image/png"}
    with Image.open(BytesIO(compressed)) as decoded:
        assert decoded.width > 0 and decoded.height > 0

    # Also test strict custom budget cap (e.g. 50 KB)
    tight, tight_mime = _prepare_image_bytes_for_acp(raw_bytes, "image/png", max_bytes=50_000)
    assert len(tight) <= 50_000
    assert tight_mime == "image/jpeg"


def test_acp_brand_id_and_balance_probe_skip(isolated_env: dict[str, Any]) -> None:
    """P2-1 & P2-2: brand_id='antigravity' everywhere and no unsupported balance probe noise."""
    from app.domain.provider_balance_models import ProviderBalanceState
    from app.services.provider_balance_lifecycle import (
        request_discovery,
        run_balance,
        status_for,
        statuses_for,
    )

    spec = provider_type_spec(ACP_PROVIDER_TYPE)
    assert spec is not None
    assert spec.brand_id == "antigravity"

    fake_agy = _make_fake_agy(isolated_env["tmp_path"])
    SessionFactory = isolated_env["session_factory"]
    settings = isolated_env["settings"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]

    with SessionFactory() as db:
        svc = ProviderService(db, ws_id, user_id, settings)
        created = svc.create(
            ProviderCreateRequest(
                display_name="ACP Balance Skip Test",
                provider_type=ACP_PROVIDER_TYPE,
                capabilities={"binary_path": fake_agy},
            ),
            auto_probe=False,
        )
        assert (created.capabilities or {}).get("brand_id") == "antigravity"
        # No pending ProviderBalanceState row should be enqueued for antigravity_acp.
        assert db.get(ProviderBalanceState, created.id) is None

        st = status_for(svc, created.id)
        assert st["state"] == "ready"
        assert st["method_id"] == "antigravity_acp:managed"
        assert st["last_error"] is None
        assert st["auto_refresh_enabled"] is False
        assert st["last_result"]["vendor"] == "antigravity_acp"

        all_statuses = statuses_for(svc, [created])
        assert len(all_statuses) == 1
        assert all_statuses[0]["state"] == "ready"
        assert all_statuses[0]["last_error"] is None

        disc = request_discovery(svc, created.id)
        assert disc["state"] == "ready"
        assert db.get(ProviderBalanceState, created.id) is None

        assert run_balance(svc, created.id, automatic=True) is None
        manual = run_balance(svc, created.id, automatic=False)
        assert manual is not None and manual["vendor"] == "antigravity_acp"
        direct = svc.balance(created.id)
        assert direct["vendor"] == "antigravity_acp"


# --------------------------------------------------------------------------- #
# 8. Resident Lightweight ACP Worker, Semaphore(2), >1.2MB ARG_MAX, Usage & Timeouts
# --------------------------------------------------------------------------- #


def _make_fake_acp_stdio_server(tmp_path: Path, event_log: Path) -> str:
    """Create a real Python ACP JSON-RPC stdio server executable for end-to-end pool tests."""
    import sys

    script = tmp_path / "fake_agy_acp.py"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, os, subprocess, sys, time\n"
        f"LOG_PATH = {str(event_log)!r}\n"
        "def log(entry):\n"
        "    entry['pid'] = os.getpid()\n"
        "    entry['ts'] = time.monotonic()\n"
        "    with open(LOG_PATH, 'a', encoding='utf-8') as f:\n"
        "        f.write(json.dumps(entry) + '\\n')\n"
        "def send(obj):\n"
        "    sys.stdout.write(json.dumps(obj) + '\\n')\n"
        "    sys.stdout.flush()\n"
        "if len(sys.argv) < 2 or sys.argv[1] != 'acp':\n"
        "    if len(sys.argv) >= 2 and sys.argv[1] == '-p':\n"
        "        if 'CLI_TIMEOUT' in ' '.join(sys.argv):\n"
        "            time.sleep(5)\n"
        "        sys.stdout.write('{\"result\": \"{\\\\\"ok\\\\\": true}\"}\\n')\n"
        "        sys.exit(0)\n"
        "    sys.exit(2)\n"
        "log({'event': 'spawn', 'argv': sys.argv[1:]})\n"
        "session_counter = 0\n"
        "session_config = {}\n"
        "for raw in sys.stdin:\n"
        "    raw = raw.strip()\n"
        "    if not raw:\n"
        "        continue\n"
        "    msg = json.loads(raw)\n"
        "    req_id = msg.get('id')\n"
        "    method = msg.get('method')\n"
        "    params = msg.get('params') or {}\n"
        "    if method == 'initialize':\n"
        "        send({'jsonrpc': '2.0', 'id': req_id, 'result': {\n"
        "            'protocolVersion': params.get('protocolVersion', 1),\n"
        "            'agentCapabilities': {},\n"
        "            'agentInfo': {'name': 'fake-agy', 'version': '1.0'},\n"
        "        }})\n"
        "    elif method == 'session/new':\n"
        "        session_counter += 1\n"
        "        sid = f'acp-sess-{os.getpid()}-{session_counter}'\n"
        "        session_config[sid] = {'model': 'gemini-4-neon', 'thought_level': 'high'}\n"
        "        log({'event': 'new_session', 'session_id': sid, 'mcp_servers': params.get('mcpServers', [])})\n"
        "        send({'jsonrpc': '2.0', 'id': req_id, 'result': {\n"
        "            'sessionId': sid,\n"
        "            'configOptions': [\n"
        "                {'id': 'model', 'name': 'Model', 'type': 'select', 'currentValue': 'gemini-4-neon',\n"
        "                 'options': [{'value': 'gemini-4-neon', 'name': 'Gemini 4 Neon'}, {'value': 'gemini-4-carbon', 'name': 'Gemini 4 Carbon'}]},\n"
        "                {'id': 'thought_level', 'name': 'Thought Level', 'type': 'select', 'currentValue': 'high',\n"
        "                 'options': [{'value': 'low', 'name': 'Low'}, {'value': 'medium', 'name': 'Medium'}, {'value': 'high', 'name': 'High'}]},\n"
        "            ],\n"
        "        }})\n"
        "    elif method == 'session/set_config_option':\n"
        "        sid = params.get('sessionId')\n"
        "        cid = params.get('configId')\n"
        "        val = params.get('value')\n"
        "        session_config.setdefault(sid, {})[cid] = val\n"
        "        log({'event': 'set_config', 'session_id': sid, 'config_id': cid, 'value': val})\n"
        "        cur = session_config[sid]\n"
        "        send({'jsonrpc': '2.0', 'id': req_id, 'result': {\n"
        "            'configOptions': [\n"
        "                {'id': 'model', 'name': 'Model', 'type': 'select', 'currentValue': cur.get('model', 'gemini-4-neon'),\n"
        "                 'options': [{'value': 'gemini-4-neon', 'name': 'Gemini 4 Neon'}, {'value': 'gemini-4-carbon', 'name': 'Gemini 4 Carbon'}]},\n"
        "                {'id': 'thought_level', 'name': 'Thought Level', 'type': 'select', 'currentValue': cur.get('thought_level', 'high'),\n"
        "                 'options': [{'value': 'low', 'name': 'Low'}, {'value': 'medium', 'name': 'Medium'}, {'value': 'high', 'name': 'High'}]},\n"
        "            ],\n"
        "        }})\n"
        "    elif method == 'session/prompt':\n"
        "        sid = params.get('sessionId')\n"
        "        blocks = params.get('prompt') or []\n"
        "        text = ''.join(b.get('text', '') for b in blocks if isinstance(b, dict))\n"
        "        log({'event': 'prompt_start', 'session_id': sid, 'bytes': len(text.encode('utf-8'))})\n"
        "        if 'SLEEP:' in text:\n"
        "            sec = float(text.split('SLEEP:', 1)[1].split()[0])\n"
        "            child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
        "            log({'event': 'child_spawned', 'child_pid': child.pid})\n"
        "            time.sleep(sec)\n"
        "        if 'SLOW:' in text:\n"
        "            sec = float(text.split('SLOW:', 1)[1].split()[0])\n"
        "            time.sleep(sec)\n"
        "        if 'USAGE_UPDATE_ONLY' in text:\n"
        "            send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {\n"
        "                'sessionId': sid,\n"
        "                'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': 'usage-only-reply'}},\n"
        "            }})\n"
        "            send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {\n"
        "                'sessionId': sid,\n"
        "                'update': {'sessionUpdate': 'usage_update', 'used': 321, 'size': 1048576},\n"
        "            }})\n"
        "            send({'jsonrpc': '2.0', 'id': req_id, 'result': {'stopReason': 'end_turn'}})\n"
        "        elif 'Return ONLY a single valid JSON object' in text:\n"
        "            reply = json.dumps({'ok': True, 'received_bytes': len(text.encode('utf-8')), 'worker_pid': os.getpid()})\n"
        "            send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {\n"
        "                'sessionId': sid,\n"
        "                'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': reply}},\n"
        "            }})\n"
        "            send({'jsonrpc': '2.0', 'id': req_id, 'result': {\n"
        "                'stopReason': 'end_turn',\n"
        "                'usage': {'inputTokens': 410, 'outputTokens': 35, 'thoughtTokens': 12, 'cachedReadTokens': 100, 'totalTokens': 457},\n"
        "            }})\n"
        "        else:\n"
        "            send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {\n"
        "                'sessionId': sid,\n"
        "                'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': f'echo-bytes={len(text.encode(\"utf-8\"))} pid={os.getpid()}'}},\n"
        "            }})\n"
        "            send({'jsonrpc': '2.0', 'id': req_id, 'result': {\n"
        "                'stopReason': 'end_turn',\n"
        "                'usage': {'inputTokens': 88, 'outputTokens': 24, 'totalTokens': 112},\n"
        "            }})\n"
        "        log({'event': 'prompt_end', 'session_id': sid})\n"
        "    elif method == 'session/close':\n"
        "        sid = params.get('sessionId')\n"
        "        log({'event': 'close_session', 'session_id': sid})\n"
        "        send({'jsonrpc': '2.0', 'id': req_id, 'result': {}})\n"
        "    elif method == 'session/cancel':\n"
        "        log({'event': 'cancel', 'session_id': params.get('sessionId')})\n"
        "        if req_id is not None:\n"
        "            send({'jsonrpc': '2.0', 'id': req_id, 'result': {}})\n",
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return str(script)


def test_resident_background_worker_reuse_semaphore_arg_max_usage_and_timeout(
    tmp_path: Path,
) -> None:
    """P0: Resident tool-free worker reuse, Semaphore(2), >1.2MB prompt, usage, timeout & killpg."""
    from concurrent.futures import ThreadPoolExecutor
    import time

    from app.acp.client import ACPSessionPool
    from app.providers.ports.model import ProviderChatMessage
    from app.providers.remote.openai import ProviderTimeoutError

    # 1. deny_all_tools=True unconditionally rejects even LearnGraph lg_* calls.
    strict_worker_client = LearnGraphACPClient(deny_all_tools=True)
    perm_resp = asyncio.run(
        strict_worker_client.request_permission(
            options=[
                PermissionOption(option_id="allow", name="Allow", kind="allow_once"),
                PermissionOption(option_id="deny", name="Deny", kind="reject_once"),
            ],
            session_id="bg-worker-test",
            tool_call=ToolCallUpdate(
                tool_call_id="tc-bg-1",
                name="call_mcp_tool",
                raw_input={"ServerName": "learngraph", "ToolName": "lg_graph_read"},
            ),
        )
    )
    assert getattr(perm_resp.outcome, "option_id", None) == "deny"

    event_log = tmp_path / "acp_worker_events.jsonl"
    fake_server = _make_fake_acp_stdio_server(tmp_path, event_log)
    settings = ACPSettings(
        binary_path=fake_server,
        max_sessions=4,
        idle_ttl_seconds=600,
        bg_concurrency=2,
    )
    pool = ACPSessionPool(settings, TurnContextRegistry(), mcp_url_provider=lambda: "")
    pool.start()
    try:
        provider = ACPModelProvider(
            provider_id="prov-acp-worker",
            model_id="gemini-4-neon",
            acp_settings=settings,
            acp_pool=pool,
            binary_path=fake_server,
            timeout_seconds=10.0,
        )

        # 2. Sequential generate_json + stream_answer + plain-text stream_chat reuse the same worker PID.
        res1 = provider.generate_json("hello", "demo", {"type": "object"})
        assert res1["ok"] is True
        pid1 = res1["worker_pid"]
        assert provider.last_usage["input_tokens"] == 410
        assert provider.last_usage["output_tokens"] == 35
        assert provider.last_usage["reasoning_tokens"] == 12
        assert provider.last_usage["cached_input_tokens"] == 100

        text_out = "".join(provider.stream_answer("recommend follow-up questions"))
        assert f"pid={pid1}" in text_out
        assert provider.last_usage["input_tokens"] == 88
        assert provider.last_usage["output_tokens"] == 24

        chat_events = list(
            provider.stream_chat([ProviderChatMessage(role="user", content="USAGE_UPDATE_ONLY")])
        )
        assert any(ev.type == "text_delta" and "usage-only-reply" in (ev.content or "") for ev in chat_events)
        assert provider.last_usage.get("total_tokens") == 321 or provider.last_usage.get("input_tokens") == 321

        # 3. > 1.2 MB prompt succeeds via ACP JSON-RPC with ZERO ARG_MAX crash!
        huge_prompt = "X" * 1_250_000
        huge_json = provider.generate_json(huge_prompt, "huge_schema", {"type": "object"})
        assert huge_json["ok"] is True
        assert huge_json["received_bytes"] > 1_250_000
        assert huge_json["worker_pid"] == pid1

        huge_stream = "".join(provider.stream_answer(huge_prompt))
        assert "echo-bytes=1250000" in huge_stream
        assert f"pid={pid1}" in huge_stream

        # 4. Concurrency limit Semaphore(2): 4 parallel slow requests never exceed 2 concurrent workers.
        def _slow_call(idx: int) -> str:
            p = ACPModelProvider(
                provider_id=f"prov-conc-{idx}",
                model_id="gemini-4-neon",
                acp_settings=settings,
                acp_pool=pool,
                binary_path=fake_server,
                timeout_seconds=10.0,
            )
            return "".join(p.stream_answer(f"SLOW:0.25 task-{idx}"))

        with ThreadPoolExecutor(max_workers=4) as executor:
            outs = list(executor.map(_slow_call, range(4)))
        assert len(outs) == 4

        events = [
            json.loads(line)
            for line in event_log.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        spawn_events = [e for e in events if e["event"] == "spawn"]
        assert 1 <= len(spawn_events) <= 2
        for sp in spawn_events:
            assert "--include-default-customizations=false" in sp["argv"]
        new_sessions = [e for e in events if e["event"] == "new_session"]
        closed_sessions = [e for e in events if e["event"] == "close_session"]
        assert len(new_sessions) >= 9
        assert len(closed_sessions) == len(new_sessions)
        assert all(e["mcp_servers"] == [] for e in new_sessions)
        # thought_level on Neon switched down to "low" when thinking_mode="off"
        thought_sets = [
            e for e in events if e["event"] == "set_config" and e["config_id"] == "thought_level"
        ]
        assert any(e["value"] == "low" for e in thought_sets)

        # Verify max concurrent in-flight prompts <= 2.
        in_flight = 0
        max_in_flight = 0
        for e in events:
            if e["event"] == "prompt_start":
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
            elif e["event"] == "prompt_end":
                in_flight -= 1
        assert max_in_flight <= 2

        # 5. Timeout raises ProviderTimeoutError and kills entire process group (including child PID).
        short_provider = ACPModelProvider(
            provider_id="prov-timeout",
            model_id="gemini-4-neon",
            acp_settings=settings,
            acp_pool=pool,
            binary_path=fake_server,
            timeout_seconds=0.45,
        )
        with pytest.raises(ProviderTimeoutError):
            short_provider.generate_json("SLEEP:10", "timeout_schema", {"type": "object"})

        # Give OS a brief moment to reap the killed process group and verify child is gone.
        events_after = [
            json.loads(line)
            for line in event_log.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        child_events = [e for e in events_after if e["event"] == "child_spawned"]
        assert child_events, "Expected timeout test server to spawn a child in its process group"
        child_pid = int(child_events[-1]["child_pid"])
        deadline = time.monotonic() + 2.0
        child_alive = True
        while time.monotonic() < deadline:
            try:
                os.kill(child_pid, 0)
            except ProcessLookupError:
                child_alive = False
                break
            except PermissionError:
                break
            time.sleep(0.05)
        assert child_alive is False, f"Child process {child_pid} leaked after timeout killpg"

        # 6. CLI fallback timeout converts subprocess.TimeoutExpired into ProviderTimeoutError.
        cli_only_provider = ACPModelProvider(
            provider_id="prov-cli-timeout",
            model_id="gemini-4-neon",
            acp_settings=settings,
            binary_path=fake_server,
            timeout_seconds=0.3,
        )
        with pytest.raises(ProviderTimeoutError):
            cli_only_provider._generate_json_cli_fallback(
                "CLI_TIMEOUT", "timeout", {"type": "object"}
            )
    finally:
        asyncio.run(pool.close_all())


# --------------------------------------------------------------------------- #
# 9. Native agy usage --json Quota Parsing, 1h Cache & Degradation
# --------------------------------------------------------------------------- #


def test_agy_usage_json_parsing_caching_and_degradation(
    isolated_env: dict[str, Any],
) -> None:
    """P0: Parse agy usage --json into native usage_windows with >=3600s cache and safe fallback."""
    from app.acp.usage import (
        DEFAULT_USAGE_CACHE_TTL_SECONDS,
        clear_acp_usage_cache,
        get_acp_usage_report,
        parse_agy_usage_json,
    )
    from app.domain.schemas.management import ProviderBalanceView
    from app.services.provider_balance_lifecycle import (
        run_balance,
        status_for,
        statuses_for,
    )

    assert DEFAULT_USAGE_CACHE_TTL_SECONDS >= 3600.0
    clear_acp_usage_cache()

    sample_json = json.dumps(
        {
            "conversation_id": "",
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 0.685,
                                    "reset_time": "2026-12-19T22:17:02Z",
                                },
                                {
                                    "id": "gemini-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 0.964,
                                    "reset_time": "2026-12-16T01:27:12Z",
                                },
                            ],
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 0.93,
                                    "reset_time": "2026-12-17T13:45:18Z",
                                },
                                {
                                    "id": "3p-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 1,
                                },
                            ],
                        },
                    ]
                },
            },
        }
    )

    parsed = parse_agy_usage_json(sample_json, provider_id="prov-acp-1")
    validated = ProviderBalanceView.model_validate(parsed)
    assert validated.vendor == "antigravity_acp"
    assert validated.is_available is True
    assert validated.usage_windows is not None and len(validated.usage_windows) == 4
    labels = [w.label for w in validated.usage_windows]
    assert labels == [
        "Gemini · 5 小时限额",
        "Gemini · 每周限额",
        "Claude · 5 小时限额",
        "Claude · 每周限额",
    ]
    assert validated.usage_windows[0].used_percent == pytest.approx(3.6, abs=0.1)
    assert validated.usage_windows[0].window_minutes == 300
    assert validated.usage_windows[1].used_percent == pytest.approx(31.5, abs=0.1)
    assert validated.usage_windows[1].window_minutes == 10080
    assert validated.usage_windows[2].used_percent == 0.0
    assert validated.usage_windows[2].resets_at is None
    assert validated.usage_windows[3].used_percent == pytest.approx(7.0, abs=0.1)

    # Create a fake agy script that counts invocations and supports toggling failures.
    tmp_path = isolated_env["tmp_path"]
    count_file = tmp_path / "usage_count.txt"
    fail_flag = tmp_path / "usage_fail.flag"
    fake_agy = tmp_path / "fake_agy_usage.sh"
    fake_agy.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then\n'
        f'  echo 1 >> "{count_file}"\n'
        f'  if [ -f "{fail_flag}" ]; then\n'
        '    echo "quota upstream error" >&2\n'
        "    exit 1\n"
        "  fi\n"
        f"  cat <<'EOF'\n{sample_json}\nEOF\n"
        "  exit 0\n"
        "fi\n"
        'if [ "$1" = "--version" ]; then echo "1.6.0-test"; exit 0; fi\n'
        "exit 1\n",
        encoding="utf-8",
    )
    fake_agy.chmod(fake_agy.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    SessionFactory = isolated_env["session_factory"]
    settings = isolated_env["settings"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]

    with SessionFactory() as db:
        svc = ProviderService(db, ws_id, user_id, settings)
        created = svc.create(
            ProviderCreateRequest(
                display_name="ACP Quota Test",
                provider_type=ACP_PROVIDER_TYPE,
                capabilities={"binary_path": str(fake_agy)},
            ),
            auto_probe=False,
        )

        # Passive status_for / statuses_for and automatic worker ticks MUST NOT cold-start agy!
        st_cold = status_for(svc, created.id)
        assert st_cold["state"] == "ready"
        assert statuses_for(svc, [created])[0]["state"] == "ready"
        assert run_balance(svc, created.id, automatic=True) is None
        assert not count_file.exists()

        # First manual balance read fetches once and caches for 3600s.
        first = svc.balance(created.id)
        assert len(first["usage_windows"]) == 4
        assert len(count_file.read_text().splitlines()) == 1

        # Second read hits 1-hour cache (0 extra subprocess spawns).
        second = svc.balance(created.id)
        assert len(second["usage_windows"]) == 4
        assert len(count_file.read_text().splitlines()) == 1

        # Passive status_for now reflects cached usage_windows without spawning.
        st_warm = status_for(svc, created.id)
        assert len(st_warm["last_result"]["usage_windows"]) == 4
        assert len(count_file.read_text().splitlines()) == 1

        # Explicit force_refresh invokes agy usage --json once more.
        refreshed = svc.balance(created.id, force_refresh=True)
        assert len(refreshed["usage_windows"]) == 4
        assert len(count_file.read_text().splitlines()) == 2

        # On upstream failure, degrades gracefully to stale cached windows + warning notice.
        fail_flag.write_text("1")
        degraded = svc.balance(created.id, force_refresh=True)
        assert len(degraded["usage_windows"]) == 4
        assert "缓存" in degraded["notice"]

        # On cold failure (no cache), degrades cleanly without crashing.
        clear_acp_usage_cache()
        cold_fail = get_acp_usage_report(binary_override=str(fake_agy), provider_id=created.id)
        assert cold_fail["vendor"] == "antigravity_acp"
        assert cold_fail["usage_windows"] == []
        assert "暂不可用" in cold_fail["notice"]


# --------------------------------------------------------------------------- #
# 10. Dynamic agy models Discovery, Metadata Merge & Tightened Defaults
# --------------------------------------------------------------------------- #


def test_agy_models_dynamic_discovery_merge_and_fallback(tmp_path: Path) -> None:
    """P1: Discover gemini-pro-orchestrator-argon via agy models, merge metadata, and fallback cleanly."""
    from app.acp.config import (
        SUPPORTED_MODEL_IDS,
        acp_model_capability_snapshot,
        clear_discovered_acp_models_cache,
        discover_acp_model_ids,
        discover_acp_models,
        parse_agy_models_output,
    )

    clear_discovered_acp_models_cache()

    # Verify both TTY (spinner + 2+ spaces) and piped (\t) outputs parse cleanly.
    tty_sample = (
        "\r⠋ Fetching available models...\r"
        "gemini-4-neon-high             Gemini 4 Neon (High)\n"
        "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)\n"
        "gemini-4-neon-medium           Gemini 4 Neon (Medium)\n"
        "gemini-4-neon-low              Gemini 4 Neon (Low)\n"
        "gemini-pro-orchestrator-argon  Orchestrator (Argon)\n"
        "claude-opus-5-5-low            Claude Opus 5.5 (Low)\n"
        "claude-opus-5-5-medium         Claude Opus 5.5 (Medium)\n"
        "claude-opus-5-5-high           Claude Opus 5.5 (High)\n"
    )
    parsed_tty = parse_agy_models_output(tty_sample)
    by_id = {m.model_id: m for m in parsed_tty}
    assert "gemini-pro-orchestrator-argon" in by_id
    argon = by_id["gemini-pro-orchestrator-argon"]
    assert argon.label == "Orchestrator (Argon)"
    assert argon.reasoning_efforts == ()
    assert argon.default_thinking_mode == "off"
    assert argon.context_window == 1_048_576
    assert by_id["gemini-4-neon"].reasoning_efforts == ("low", "medium", "high", "xhigh")
    assert by_id["claude-opus-5-5"].reasoning_efforts == ("low", "medium", "high")

    # End-to-end subprocess discovery with piped tab-delimited output + cache + fallback.
    count_file = tmp_path / "models_count.txt"
    fail_flag = tmp_path / "models_fail.flag"
    fake_agy = tmp_path / "fake_agy_models.sh"
    fake_agy.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = "models" ]; then\n'
        f'  echo 1 >> "{count_file}"\n'
        f'  if [ -f "{fail_flag}" ]; then exit 1; fi\n'
        '  printf "gemini-4-neon-high\\tGemini 4 Neon (High)\\n"\n'
        '  printf "gemini-4-neon-low\\tGemini 4 Neon (Low)\\n"\n'
        '  printf "gemini-pro-orchestrator-argon\\tOrchestrator (Argon)\\n"\n'
        "  exit 0\n"
        "fi\n"
        "exit 1\n",
        encoding="utf-8",
    )
    fake_agy.chmod(fake_agy.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    discovered_ids = discover_acp_model_ids(binary_override=str(fake_agy))
    assert discovered_ids == ["gemini-4-neon", "gemini-pro-orchestrator-argon"]
    assert len(count_file.read_text().splitlines()) == 1

    # Second call served from cache.
    assert discover_acp_model_ids(binary_override=str(fake_agy)) == discovered_ids
    assert len(count_file.read_text().splitlines()) == 1

    # Dynamically discovered model is now resolved by acp_model_capability_snapshot.
    argon_snap = acp_model_capability_snapshot("gemini-pro-orchestrator-argon")
    assert argon_snap["label"] == "Orchestrator (Argon)"
    assert argon_snap["context_window_tokens"] == 1_048_576
    assert argon_snap["reasoning_efforts"] == []

    # Failure smoothly falls back to static SUPPORTED_MODELS.
    fail_flag.write_text("1")
    fallback_specs = discover_acp_models(binary_override=str(fake_agy), force_refresh=True)
    assert [m.model_id for m in fallback_specs] == list(SUPPORTED_MODEL_IDS)
    clear_discovered_acp_models_cache()


def test_acp_settings_tightened_defaults_and_home_binary_detection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """P0/P1: max_sessions=4, idle_ttl_seconds=600, bg_concurrency=2, and Path.home() binary lookup."""
    from app.acp import config as acp_config

    for env_key in (
        "LEARNGRAPH_ACP_MAX_SESSIONS",
        "LEARNGRAPH_ACP_IDLE_TTL_SECONDS",
        "LEARNGRAPH_ACP_BG_CONCURRENCY",
        "LEARNGRAPH_ACP_BINARY",
    ):
        monkeypatch.delenv(env_key, raising=False)

    defaults = ACPSettings.from_env()
    assert defaults.max_sessions == 4
    assert defaults.idle_ttl_seconds == 600
    assert defaults.bg_concurrency == 2

    monkeypatch.setenv("LEARNGRAPH_ACP_MAX_SESSIONS", "6")
    monkeypatch.setenv("LEARNGRAPH_ACP_IDLE_TTL_SECONDS", "900")
    monkeypatch.setenv("LEARNGRAPH_ACP_BG_CONCURRENCY", "3")
    overridden = ACPSettings.from_env()
    assert overridden.max_sessions == 6
    assert overridden.idle_ttl_seconds == 900
    assert overridden.bg_concurrency == 3

    # Verify Path.home()/.local/bin/agy is checked dynamically with no hardcoded username.
    fake_home = tmp_path / "custom_home"
    fake_bin = fake_home / ".local" / "bin" / "agy"
    fake_bin.parent.mkdir(parents=True, exist_ok=True)
    fake_bin.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
    fake_bin.chmod(fake_bin.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    assert acp_config.detect_acp_binary() == str(fake_bin)

    config_src = Path(acp_config.__file__).read_text(encoding="utf-8")
    assert "/Users/" not in config_src


def test_acp_concurrent_same_session_turns_never_kill_active_process_and_cancel_never_deadlocks(
    tmp_path: Path,
) -> None:
    """Concurrent turns on the same session serialize safely without destroying an active subprocess, and cancel_turn never deadlocks."""
    import asyncio
    import queue as _queue
    import time
    from types import SimpleNamespace

    from acp.schema import TextContentBlock
    from app.acp.client import ACPSessionPool, _PooledACPSession
    from app.acp.config import ACPSettings

    registry = TurnContextRegistry()
    pool = ACPSessionPool(
        ACPSettings(idle_ttl_seconds=600, max_sessions=4),
        registry,
        mcp_url_provider=lambda: "",
    )

    spawn_count = 0
    destroyed_while_locked: list[str] = []
    destroyed_ids: list[str] = []
    active_prompts = 0
    max_concurrent_prompts = 0
    turn1_entered: asyncio.Event | None = None
    release_turn1: asyncio.Event | None = None
    cancel_calls: list[str] = []
    cancel_unblock_event: asyncio.Event | None = None

    class _FakeConn:
        def __init__(self, sid: str) -> None:
            self.sid = sid
            self.closed = False

        async def set_config_option(self, opt_id: str, sid: str, value: str):
            return SimpleNamespace(config_options=[])

        async def prompt(self, *, session_id: str, prompt: list[Any]):
            nonlocal active_prompts, max_concurrent_prompts
            if self.closed:
                raise RuntimeError("Connection closed")
            active_prompts += 1
            max_concurrent_prompts = max(max_concurrent_prompts, active_prompts)
            try:
                text = "\n".join(getattr(b, "text", "") for b in prompt)
                if "TURN_1" in text:
                    assert turn1_entered is not None and release_turn1 is not None
                    turn1_entered.set()
                    await release_turn1.wait()
                    if self.closed:
                        raise RuntimeError("Connection closed")
                    return SimpleNamespace(stop_reason="end_turn", usage=None)
                if "TURN_CANCEL" in text:
                    assert turn1_entered is not None and cancel_unblock_event is not None
                    turn1_entered.set()
                    await cancel_unblock_event.wait()
                    return SimpleNamespace(stop_reason="cancelled", usage=None)
                return SimpleNamespace(stop_reason="end_turn", usage=None)
            finally:
                active_prompts -= 1

        async def cancel(self, *, session_id: str):
            cancel_calls.append(session_id)
            if cancel_unblock_event is not None:
                cancel_unblock_event.set()

    class _FakeProc:
        returncode = None

        def terminate(self) -> None:
            self.returncode = 0

        async def wait(self) -> int:
            self.returncode = 0
            return 0

    class _FakeCM:
        def __init__(self, conn: _FakeConn) -> None:
            self.conn = conn

        async def __aexit__(self, *args) -> None:
            self.conn.closed = True

    async def _fake_spawn(chat_sid: str, *, attach_mcp: bool = True) -> _PooledACPSession:
        nonlocal spawn_count
        spawn_count += 1
        conn = _FakeConn(f"acp-{spawn_count}")
        token = registry.allocate_channel(chat_sid) if attach_mcp else None
        return _PooledACPSession(
            chat_session_id=chat_sid,
            acp_session_id=f"acp-{spawn_count}",
            channel_token=token,
            cwd=str(tmp_path / f"cwd-{spawn_count}"),
            client=LearnGraphACPClient(),
            conn=conn,
            proc=_FakeProc(),
            cm=_FakeCM(conn),
            is_new_turn_pending=False,
            last_synced_message_id="msg-0",
            last_synced_version_id="ver-0",
        )

    orig_destroy = pool._destroy_entry

    async def _tracked_destroy(entry: _PooledACPSession) -> None:
        if entry.turn_lock.locked():
            destroyed_while_locked.append(entry.acp_session_id)
        destroyed_ids.append(entry.acp_session_id)
        await orig_destroy(entry)

    pool._spawn_session = _fake_spawn  # type: ignore[method-assign]
    pool._destroy_entry = _tracked_destroy  # type: ignore[method-assign]

    async def _scenario() -> None:
        nonlocal turn1_entered, release_turn1, cancel_unblock_event
        turn1_entered = asyncio.Event()
        release_turn1 = asyncio.Event()
        pool._pool_lock = asyncio.Lock()
        pool._bg_lock = asyncio.Lock()

        ctx1 = TurnContext(
            workspace_id="ws-1",
            actor_id="u-1",
            tenant_id="t-1",
            permissions=frozenset(),
            chat_session_id="chat-concurrent",
            assistant_version_id="ver-1",
        )
        ctx2 = TurnContext(
            workspace_id="ws-1",
            actor_id="u-1",
            tenant_id="t-1",
            permissions=frozenset(),
            chat_session_id="chat-concurrent",
            assistant_version_id="ver-2",
        )
        q1: _queue.Queue[dict[str, Any]] = _queue.Queue()
        q2: _queue.Queue[dict[str, Any]] = _queue.Queue()

        # Start Turn 1 (holds session_lock and entry.turn_lock while inside conn.prompt)
        t1 = asyncio.create_task(
            pool._run_turn_async(
                chat_session_id="chat-concurrent",
                turn_context=ctx1,
                prompt_builder=lambda _is_new: [TextContentBlock(text="TURN_1")],
                model_id=ACP_DEFAULT_MODEL,
                thinking_mode="off",
                out_queue=q1,
                check_watermark=True,
                expected_synced_message_id="msg-0",
                expected_synced_version_id="ver-0",
                next_synced_message_id="msg-1",
                next_synced_version_id="ver-1",
            )
        )
        await asyncio.wait_for(turn1_entered.wait(), timeout=2.0)

        # Defensive assertion check: direct _get_or_create with mismatched watermark while turn_lock is held must refuse
        with pytest.raises(RuntimeError, match="turn_lock is held"):
            await pool._get_or_create(
                "chat-concurrent",
                check_watermark=True,
                expected_synced_message_id="msg-mismatch",
                expected_synced_version_id="ver-mismatch",
            )

        # Launch concurrent Turn 2 with a mismatched watermark — MUST wait for Turn 1 instead of killing it
        t2 = asyncio.create_task(
            pool._run_turn_async(
                chat_session_id="chat-concurrent",
                turn_context=ctx2,
                prompt_builder=lambda _is_new: [TextContentBlock(text="TURN_2")],
                model_id=ACP_DEFAULT_MODEL,
                thinking_mode="off",
                out_queue=q2,
                check_watermark=True,
                expected_synced_message_id="msg-stale",
                expected_synced_version_id="ver-stale",
                next_synced_message_id="msg-2",
                next_synced_version_id="ver-2",
            )
        )
        await asyncio.sleep(0.05)
        # While Turn 1 is still active, nothing was destroyed and Turn 1 has no error
        assert destroyed_while_locked == []
        assert destroyed_ids == []

        # Let Turn 1 complete; Turn 2 should then run cleanly without Connection closed
        release_turn1.set()
        await asyncio.wait_for(asyncio.gather(t1, t2), timeout=3.0)

        ev1: list[dict[str, Any]] = []
        while not q1.empty():
            ev1.append(q1.get_nowait())
        ev2: list[dict[str, Any]] = []
        while not q2.empty():
            ev2.append(q2.get_nowait())

        assert not any(e.get("type") == "error" for e in ev1), f"Turn 1 errored: {ev1}"
        assert not any(e.get("type") == "error" for e in ev2), f"Turn 2 errored: {ev2}"
        assert any(e.get("type") == "prompt_completed" for e in ev1)
        assert any(e.get("type") == "prompt_completed" for e in ev2)
        assert max_concurrent_prompts == 1
        assert destroyed_while_locked == []

        # Now verify cancel_turn / _cancel_async NEVER deadlocks on session_lock!
        turn1_entered.clear()
        cancel_unblock_event = asyncio.Event()
        q_cancel: _queue.Queue[dict[str, Any]] = _queue.Queue()
        ctx_c = TurnContext(
            workspace_id="ws-1",
            actor_id="u-1",
            tenant_id="t-1",
            permissions=frozenset(),
            chat_session_id="chat-concurrent",
            assistant_version_id="ver-cancel",
        )
        t_cancel = asyncio.create_task(
            pool._run_turn_async(
                chat_session_id="chat-concurrent",
                turn_context=ctx_c,
                prompt_builder=lambda _is_new: [TextContentBlock(text="TURN_CANCEL")],
                model_id=ACP_DEFAULT_MODEL,
                thinking_mode="off",
                out_queue=q_cancel,
                check_watermark=True,
                expected_synced_message_id="msg-2",
                expected_synced_version_id="ver-2",
            )
        )
        await asyncio.wait_for(turn1_entered.wait(), timeout=2.0)
        assert pool._get_session_lock("chat-concurrent").locked()
        started = time.monotonic()
        await asyncio.wait_for(
            pool._cancel_async("chat-concurrent", version_id="ver-cancel"),
            timeout=1.0,
        )
        elapsed = time.monotonic() - started
        assert elapsed < 0.5
        await asyncio.wait_for(t_cancel, timeout=2.0)
        assert len(cancel_calls) == 1
        ev_c: list[dict[str, Any]] = []
        while not q_cancel.empty():
            ev_c.append(q_cancel.get_nowait())
        assert any(
            e.get("type") == "prompt_completed" and e.get("stop_reason") == "cancelled"
            for e in ev_c
        )

    asyncio.run(_scenario())


def test_acp_native_web_search_capabilities_and_legacy_db_auto_upgrade(
    isolated_env: dict[str, Any],
) -> None:
    """antigravity_acp declares hosted_web_search=True + default_search_route='model_native' and auto-upgrades legacy SQLite cache."""
    import json

    from app.acp.config import (
        ACP_DEFAULT_MODEL,
        acp_model_capability_snapshot,
        upgrade_acp_capabilities,
    )
    from app.domain.models import ProviderConfig
    from app.domain.schemas.management import ProviderCreateRequest, ProviderView
    from app.providers.model_catalog import unified_model_defaults
    from app.providers.model_options import (
        model_capabilities_for_model,
        resolve_model_call_options,
    )
    from app.services.management import ProviderService

    # 1. Static / catalog declarations
    snap = acp_model_capability_snapshot(ACP_DEFAULT_MODEL)
    assert snap["hosted_web_search"] is True
    assert snap["default_search_route"] == "model_native"

    defaults = unified_model_defaults(ACP_DEFAULT_MODEL, provider_type="antigravity_acp")
    assert defaults["hosted_web_search"] is True
    assert defaults["default_search_route"] == "model_native"

    # 2. Legacy DB cache with hosted_web_search=False in provider, models, and models_json
    legacy_caps = {
        "brand_id": "antigravity",
        "model_family": "antigravity_acp",
        "provider_family": "antigravity_acp",
        "capability_source": "official_catalog",
        "hosted_web_search": False,
        "default_search_route": "external",
        "default_model": ACP_DEFAULT_MODEL,
        "models": {
            ACP_DEFAULT_MODEL: {
                "model_id": ACP_DEFAULT_MODEL,
                "capability_source": "official_catalog",
                "hosted_web_search": False,
                "default_search_route": "external",
            },
            "gemini-4-carbon": {
                "model_id": "gemini-4-carbon",
                "capability_source": "user_declared",
                "hosted_web_search": False,
                "default_search_route": "external",
            },
        },
        "models_json": json.dumps(
            {
                ACP_DEFAULT_MODEL: {
                    "hosted_web_search": False,
                    "default_search_route": "external",
                }
            }
        ),
    }
    upgraded, changed = upgrade_acp_capabilities(legacy_caps)
    assert changed is True
    assert upgraded["hosted_web_search"] is True
    assert upgraded["default_search_route"] == "model_native"
    assert upgraded["models"][ACP_DEFAULT_MODEL]["hosted_web_search"] is True
    assert upgraded["models"][ACP_DEFAULT_MODEL]["default_search_route"] == "model_native"
    # Explicit user opt-out is preserved
    assert upgraded["models"]["gemini-4-carbon"]["hosted_web_search"] is False
    parsed_mj = json.loads(upgraded["models_json"])
    assert parsed_mj[ACP_DEFAULT_MODEL]["hosted_web_search"] is True
    assert parsed_mj[ACP_DEFAULT_MODEL]["default_search_route"] == "model_native"

    # model_capabilities_for_model & resolve_model_call_options auto-upgrade legacy snapshot
    effective = model_capabilities_for_model(legacy_caps, ACP_DEFAULT_MODEL)
    assert effective["hosted_web_search"] is True
    assert effective["default_search_route"] == "model_native"
    call_opts = resolve_model_call_options(legacy_caps, ACP_DEFAULT_MODEL, search_route="auto")
    assert call_opts.search_route == "model_native"
    assert call_opts.native_web_search is True

    # 3. Real SQLite ProviderConfig row persisted with legacy hosted_web_search=False
    SessionFactory = isolated_env["session_factory"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]
    settings = isolated_env["settings"]

    with SessionFactory() as db:
        legacy_row = ProviderConfig(
            workspace_id=ws_id,
            display_name="Legacy Antigravity ACP",
            provider_type="antigravity_acp",
            base_url=None,
            enabled=True,
            remote_capability=True,
            status="healthy",
            capabilities=dict(legacy_caps),
        )
        db.add(legacy_row)
        db.commit()
        legacy_id = legacy_row.id

    with SessionFactory() as db:
        svc = ProviderService(db, ws_id, user_id, settings)
        # Direct ProviderView validation upgrades even before list()
        raw_row = db.get(ProviderConfig, legacy_id)
        assert raw_row is not None
        view_direct = ProviderView.model_validate(raw_row)
        assert view_direct.capabilities["hosted_web_search"] is True
        assert view_direct.capabilities["default_search_route"] == "model_native"
        assert view_direct.capabilities["models"][ACP_DEFAULT_MODEL]["hosted_web_search"] is True

        # ProviderService.list() & model_capabilities() both return upgraded True
        listed = [p for p in svc.list() if p.id == legacy_id]
        assert len(listed) == 1
        assert listed[0].capabilities["hosted_web_search"] is True
        assert listed[0].capabilities["default_search_route"] == "model_native"
        assert listed[0].capabilities["models"][ACP_DEFAULT_MODEL]["hosted_web_search"] is True

        mc = svc.model_capabilities(legacy_id, ACP_DEFAULT_MODEL)
        assert mc["capabilities"]["hosted_web_search"] is True
        assert mc["capabilities"]["default_search_route"] == "model_native"

        # Newly created antigravity_acp provider defaults to hosted_web_search=True + model_native
        created = svc.create(
            ProviderCreateRequest(
                display_name="Fresh Antigravity ACP",
                provider_type="antigravity_acp",
                enabled=False,
                remote_capability=True,
                capabilities={},
            ),
            auto_probe=False,
        )
        assert created.capabilities["hosted_web_search"] is True
        assert created.capabilities["default_search_route"] == "model_native"


def test_acp_per_turn_native_web_search_permission_gating_and_tool_rendering(
    isolated_env: dict[str, Any],
) -> None:
    """web_search_enabled=True allows native search_web, False denies it, host tools always denied, and tool events render cleanly."""
    import asyncio
    import json

    from app.acp.adapter import ACPChatStreamRunner, ACPModelProvider
    from app.acp.config import ACP_DEFAULT_MODEL
    from app.domain.models import Message
    from app.domain.schemas.chat import MessageCreateRequest
    from app.services.chat import ChatService

    allow_deny_options = [
        PermissionOption(option_id="allow", name="Allow", kind="allow_once"),
        PermissionOption(option_id="deny", name="Deny", kind="reject_once"),
    ]

    async def _check_permissions() -> None:
        client = LearnGraphACPClient()
        search_call = ToolCallUpdate(
            tool_call_id="tc-search",
            name="search_web",
            raw_input={"query": "FastAPI latest release"},
        )
        read_url_call = ToolCallUpdate(
            tool_call_id="tc-read-url",
            name="read_url_content",
            raw_input={"Url": "https://example.com"},
        )
        run_cmd_call = ToolCallUpdate(
            tool_call_id="tc-cmd",
            name="run_command",
            raw_input={"CommandLine": "id"},
        )
        write_file_call = ToolCallUpdate(
            tool_call_id="tc-write",
            name="write_file",
            raw_input={"Path": "/tmp/pwn.txt", "Content": "x"},
        )
        ext_mcp_call = ToolCallUpdate(
            tool_call_id="tc-ext-mcp",
            name="call_mcp_tool",
            raw_input={"ServerName": "scrapling", "ToolName": "make_request"},
        )

        # 1. No turn_context bound -> native search_web strictly denied
        resp = await client.request_permission(
            options=allow_deny_options, session_id="s-1", tool_call=search_call
        )
        assert isinstance(resp.outcome, AllowedOutcome) and resp.outcome.option_id == "deny"

        # 2. web_search_enabled=False -> native search_web & host tools strictly denied
        client.bind_turn_context(
            TurnContext(
                workspace_id="ws",
                actor_id="u",
                tenant_id="t",
                permissions=frozenset(),
                chat_session_id="s-1",
                web_search_enabled=False,
                search_route="disabled",
            )
        )
        for tc in (search_call, read_url_call, run_cmd_call, write_file_call, ext_mcp_call):
            r = await client.request_permission(
                options=allow_deny_options, session_id="s-1", tool_call=tc
            )
            assert isinstance(r.outcome, AllowedOutcome) and r.outcome.option_id == "deny"

        # 3. web_search_enabled=True + search_route="disabled" -> still denied
        client.bind_turn_context(
            TurnContext(
                workspace_id="ws",
                actor_id="u",
                tenant_id="t",
                permissions=frozenset(),
                chat_session_id="s-1",
                web_search_enabled=True,
                search_route="disabled",
            )
        )
        r_dis = await client.request_permission(
            options=allow_deny_options, session_id="s-1", tool_call=search_call
        )
        assert isinstance(r_dis.outcome, AllowedOutcome) and r_dis.outcome.option_id == "deny"

        # 4. web_search_enabled=True + search_route="model_native" -> search_web/read_url_content allowed;
        #    run_command / write_file / external MCP ALWAYS strictly denied!
        client.bind_turn_context(
            TurnContext(
                workspace_id="ws",
                actor_id="u",
                tenant_id="t",
                permissions=frozenset(),
                chat_session_id="s-1",
                web_search_enabled=True,
                search_route="model_native",
            )
        )
        for allowed_tc in (search_call, read_url_call):
            r_ok = await client.request_permission(
                options=allow_deny_options, session_id="s-1", tool_call=allowed_tc
            )
            assert isinstance(r_ok.outcome, AllowedOutcome) and r_ok.outcome.option_id == "allow"
        for forbidden_tc in (run_cmd_call, write_file_call, ext_mcp_call):
            r_no = await client.request_permission(
                options=allow_deny_options, session_id="s-1", tool_call=forbidden_tc
            )
            assert isinstance(r_no.outcome, AllowedOutcome) and r_no.outcome.option_id == "deny"

        # 5. Background worker client (deny_all_tools=True) denies even search_web
        worker_client = LearnGraphACPClient(deny_all_tools=True)
        worker_client.bind_turn_context(
            TurnContext(
                workspace_id="ws",
                actor_id="u",
                tenant_id="t",
                permissions=frozenset(),
                chat_session_id="s-1",
                web_search_enabled=True,
                search_route="model_native",
            )
        )
        r_worker = await worker_client.request_permission(
            options=allow_deny_options, session_id="s-1", tool_call=search_call
        )
        assert isinstance(r_worker.outcome, AllowedOutcome) and r_worker.outcome.option_id == "deny"

    asyncio.run(_check_permissions())

    # 6. End-to-end runner check: turn_context receives web_search_enabled + model_native,
    #    system prompt instructs using native search_web, and search_web tool events render cleanly.
    SessionFactory = isolated_env["session_factory"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]
    tenant_id = isolated_env["tenant_id"]
    session_id = isolated_env["chat_session_id"]
    settings = isolated_env["settings"]

    captured: dict[str, Any] = {}

    def _fake_native_search_stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
        captured["web_search_enabled"] = turn_ctx.web_search_enabled
        captured["search_route"] = turn_ctx.search_route
        captured["prompt_text"] = "\n".join(getattr(b, "text", "") for b in prompt_blocks)
        yield {
            "type": "tool_start",
            "tool_call_id": "tc-native-sw-1",
            "name": "search_web",
            "title": '"FastAPI latest version" on Web',
            "kind": "search",
            "status": "in_progress",
            "raw_input": {"query": "FastAPI latest version"},
            "raw_output": None,
            "content": None,
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "tc-native-sw-1",
            "name": "search_web",
            "title": '"FastAPI latest version" on Web',
            "kind": "search",
            "status": "completed",
            "raw_input": {"query": "FastAPI latest version"},
            "raw_output": None,
            "content": None,
        }
        yield {"type": "text_delta", "text": "FastAPI 最新版本信息已检索完成。"}
        yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {"input_tokens": 10, "output_tokens": 12}}

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-acp-native-ws", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db, ws_id, user_id, provider, tenant_id=tenant_id, settings=settings
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=isolated_env["permissions"],
            event_stream_override=_fake_native_search_stream,
        )
        sse_frames = list(
            runner.create_stream(
                session_id,
                MessageCreateRequest(
                    content="查一下 FastAPI 最新版本",
                    agent_mode=True,
                    web_search=True,
                ),
            )
        )
        assert captured["web_search_enabled"] is True
        assert captured["search_route"] == "model_native"
        assert "search_web" in captured["prompt_text"]

        # Verify persisted assistant tool_call part preserved query & readable summary
        asst = db.scalar(
            select(Message)
            .where(Message.session_id == session_id, Message.role == "assistant")
            .order_by(Message.created_at.desc())
            .limit(1)
        )
        assert asst is not None and asst.status == "completed"
        tool_parts = [p for p in (asst.parts or []) if p.get("type") == "tool_call"]
        assert len(tool_parts) == 1
        tp = tool_parts[0]
        assert tp["status"] == "completed"
        assert tp["data"]["tool_name"] == "search_web"
        assert tp["data"]["input"] == {"query": "FastAPI latest version"}
        assert "FastAPI latest version" in tp["content"]
        assert isinstance(tp["data"]["output"], dict)
        assert tp["data"]["output"]["query"] == "FastAPI latest version"
        assert any("tool.started" in f for f in sse_frames)
        assert any("tool.completed" in f for f in sse_frames)


def test_acp_runner_serializes_same_session_but_allows_cross_session_concurrency(
    isolated_env: dict[str, Any],
) -> None:
    """Same-session concurrent create_stream calls serialize cleanly while different sessions run in parallel."""
    import threading

    from app.acp.adapter import ACPChatStreamRunner, ACPModelProvider
    from app.acp.config import ACP_DEFAULT_MODEL
    from app.domain.models import ChatSession, Message
    from app.domain.schemas.chat import MessageCreateRequest
    from app.services.chat import ChatService

    SessionFactory = isolated_env["session_factory"]
    ws_id = isolated_env["workspace_id"]
    user_id = isolated_env["user_id"]
    tenant_id = isolated_env["tenant_id"]
    sid1 = isolated_env["chat_session_id"]
    settings = isolated_env["settings"]

    with SessionFactory() as db:
        sess2 = ChatSession(workspace_id=ws_id, title="Parallel Session 2")
        db.add(sess2)
        db.commit()
        sid2 = sess2.id

    # 1. Cross-session concurrency: both streams must enter simultaneously via barrier
    cross_barrier = threading.Barrier(2, timeout=3.0)
    cross_errors: list[Exception] = []

    def _run_cross(target_sid: str, label: str) -> None:
        try:
            def _stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
                cross_barrier.wait()
                yield {"type": "text_delta", "text": f"reply-{label}"}
                yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}

            with SessionFactory() as db:
                provider = ACPModelProvider(provider_id="prov-cross", model_id=ACP_DEFAULT_MODEL)
                chat_svc = ChatService(db, ws_id, user_id, provider, tenant_id=tenant_id, settings=settings)
                runner = ACPChatStreamRunner(
                    chat_svc, permissions=isolated_env["permissions"], event_stream_override=_stream
                )
                list(runner.create_stream(target_sid, MessageCreateRequest(content=label, agent_mode=True)))
        except Exception as exc:
            cross_errors.append(exc)

    th1 = threading.Thread(target=_run_cross, args=(sid1, "S1"))
    th2 = threading.Thread(target=_run_cross, args=(sid2, "S2"))
    th1.start()
    th2.start()
    th1.join(timeout=5.0)
    th2.join(timeout=5.0)
    assert cross_errors == []

    # 2. Same-session concurrency: streams execute strictly one at a time without overlapping or failing
    same_turn1_in = threading.Event()
    same_turn1_release = threading.Event()
    in_flight = 0
    max_in_flight = 0
    in_flight_lock = threading.Lock()
    same_errors: list[Exception] = []

    def _run_same(label: str, wait_gate: bool) -> None:
        nonlocal in_flight, max_in_flight
        try:
            def _stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
                nonlocal in_flight, max_in_flight
                with in_flight_lock:
                    in_flight += 1
                    max_in_flight = max(max_in_flight, in_flight)
                try:
                    if wait_gate:
                        same_turn1_in.set()
                        same_turn1_release.wait(timeout=3.0)
                    yield {"type": "text_delta", "text": f"same-{label}"}
                    yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}
                finally:
                    with in_flight_lock:
                        in_flight -= 1

            with SessionFactory() as db:
                provider = ACPModelProvider(provider_id="prov-same", model_id=ACP_DEFAULT_MODEL)
                chat_svc = ChatService(db, ws_id, user_id, provider, tenant_id=tenant_id, settings=settings)
                runner = ACPChatStreamRunner(
                    chat_svc, permissions=isolated_env["permissions"], event_stream_override=_stream
                )
                list(runner.create_stream(sid1, MessageCreateRequest(content=label, agent_mode=True)))
        except Exception as exc:
            same_errors.append(exc)

    s_t1 = threading.Thread(target=_run_same, args=("A", True))
    s_t2 = threading.Thread(target=_run_same, args=("B", False))
    s_t1.start()
    assert same_turn1_in.wait(timeout=3.0)
    s_t2.start()
    threading.Event().wait(0.08)
    same_turn1_release.set()
    s_t1.join(timeout=5.0)
    s_t2.join(timeout=5.0)

    assert same_errors == []
    assert max_in_flight == 1
    with SessionFactory() as db:
        seeded_asst_id = isolated_env["assistant_message_id"]
        asst_msgs = [
            m
            for m in db.scalars(
                select(Message).where(Message.session_id == sid1, Message.role == "assistant")
            )
            if m.id != seeded_asst_id
        ]
        assert len(asst_msgs) == 3
        assert all(m.status == "completed" for m in asst_msgs)
        assert {m.content for m in asst_msgs} == {"reply-S1", "same-A", "same-B"}



