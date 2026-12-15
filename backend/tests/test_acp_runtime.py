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
        '  cat >/dev/null\n'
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
    assert spec.brand_id == "googlegemini"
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
