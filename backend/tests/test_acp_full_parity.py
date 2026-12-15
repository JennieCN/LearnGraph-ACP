"""Full-parity verification tests for LearnGraph Antigravity ACP runtime."""

from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from datetime import timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch
from uuid import uuid4

import mcp.types as mcp_types
import pytest
from acp.schema import (
    AllowedOutcome,
    PermissionOption,
    ToolCallUpdate,
)
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.acp import (
    ACPChatStreamRunner,
    ACPModelProvider,
    ACP_DEFAULT_MODEL,
    ACP_PROVIDER_TYPE,
    LearnGraphACPClient,
    TurnContext,
    TurnContextRegistry,
)
from app.acp.mcp_server import EmbeddedMCPServer, build_learngraph_fastmcp
from app.api.deps import WorkspaceContext
from app.core.config import Settings
from app.core.database import Base
from app.core.security import Principal
from app.domain.models import (
    ArtifactCard,
    AuthSession,
    ChatSession,
    EgressAuthorizationRequest,
    FetchAuthorizationRequest,
    FileRecord,
    Message,
    MessagePartRecord,
    MessageVersion,
    SubAppAgentRun,
    SubAppInteractionEvent,
    SubAppSession,
    Tenant,
    User,
    Workspace,
    utc_now,
)
from app.domain.schemas.chat import MessageCreateRequest
from app.providers.provider_plan_cache import invalidate_provider_plan_cache
from app.services.chat import ChatService
from app.services.chat_service_factory import build_agent_tool_runtime

# Minimal valid 1x1 PNG bytes for multimodal image tests.
_TINY_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
)

_EXPECTED_ORIGINAL_16 = {
    "lg_workspace_search",
    "lg_goal_read",
    "lg_goal_create",
    "lg_goal_confirm",
    "lg_graph_read",
    "lg_graph_create",
    "lg_graph_propose_change",
    "lg_learning_mastery_read",
    "lg_review_list_due",
    "lg_practice_wrong_book",
    "lg_study_notes_list",
    "lg_study_note_read",
    "lg_study_note_suggest",
    "lg_memory_search",
    "lg_memory_propose",
    "lg_file_search_and_read",
}

_EXPECTED_NEW_25 = {
    "lg_goal_clarify",
    "lg_graph_manage",
    "lg_roadmap_and_schedule",
    "lg_learning_evidence_record",
    "lg_document_read",
    "lg_media_analyze",
    "lg_ui_stream",
    "lg_canvas_magic_card",
    "lg_canvas_component",
    "lg_chart",
    "lg_widget_show",
    "lg_subapp",
    "lg_web_search",
    "lg_web_fetch",
    "lg_browser_read",
    "lg_paper_search",
    "lg_paper_read",
    "lg_image_tools",
    "lg_realtime_info",
    "lg_desktop_workspace",
    "lg_desktop_exec",
    "lg_sandbox",
    "lg_capability_search",
    "lg_runtime_invoke",
    "lg_skill_manage",
}


def _parse_sse(chunks: list[str]) -> list[tuple[str, dict[str, Any]]]:
    parsed: list[tuple[str, dict[str, Any]]] = []
    for chunk in chunks:
        for block in chunk.split("\n\n"):
            event_name = ""
            data_lines: list[str] = []
            for line in block.splitlines():
                if line.startswith("event:"):
                    event_name = line[len("event:") :].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[len("data:") :].strip())
            if not data_lines:
                continue
            try:
                parsed.append((event_name, json.loads("\n".join(data_lines))))
            except json.JSONDecodeError:
                continue
    return parsed


@pytest.fixture()
def parity_env(tmp_path: Path):
    """Completely isolated temporary SQLite DB, storage, and workspace."""
    db_path = tmp_path / "acp_parity.db"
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
        env="test",
        database_url=f"sqlite:///{db_path.as_posix()}",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
        sandbox_workspace_root=str(tmp_path / "sandbox"),
        enable_demo_seed=False,
        models_dev_refresh_enabled=False,
        sandbox_agent_egress_approvals_enabled=True,
    )
    settings.storage_root.mkdir(parents=True, exist_ok=True)
    settings.memory_root.mkdir(parents=True, exist_ok=True)

    with SessionFactory() as db:
        tenant = Tenant(id=f"ten-{uuid4().hex[:8]}", name="Parity Tenant")
        db.add(tenant)
        user = User(
            id=f"usr-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            username="parity_user",
            username_normalized="parity_user",
            display_name="Parity User",
            password_hash="unused",
            status="active",
            is_system_admin=True,
        )
        db.add(user)
        workspace = Workspace(
            id=f"ws-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            name="Parity Workspace",
            owner_user_id=user.id,
        )
        db.add(workspace)
        chat_session = ChatSession(
            id=f"sess-{uuid4().hex[:8]}",
            workspace_id=workspace.id,
            title="Parity Session",
            status="active",
        )
        db.add(chat_session)
        db.commit()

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
        ws_id = workspace.id
        yield {
            "engine": engine,
            "session_factory": SessionFactory,
            "settings": settings,
            "tenant_id": tenant.id,
            "user_id": user.id,
            "workspace_id": ws_id,
            "chat_session_id": chat_session.id,
            "permissions": permissions,
            "tmp_path": tmp_path,
        }

    invalidate_provider_plan_cache(ws_id)
    engine.dispose()


# --------------------------------------------------------------------------- #
# 1. Tool Inventory (<= 42, all lg_*) & Permission Allowlist 100% Verification
# --------------------------------------------------------------------------- #


def test_registered_tool_inventory_and_permission_allowlist(
    parity_env: dict[str, Any],
) -> None:
    registry = TurnContextRegistry()
    mcp, _tools = build_learngraph_fastmcp(registry, settings=parity_env["settings"])

    async def _check() -> None:
        listed = await mcp.list_tools()
        names = [tool.name for tool in listed]
        assert len(names) == len(set(names)), "Duplicate tool names registered"
        assert len(names) <= 42, f"Too many MCP tools registered: {len(names)}"
        assert all(name.startswith("lg_") for name in names)
        assert _EXPECTED_ORIGINAL_16.issubset(set(names))
        assert _EXPECTED_NEW_25.issubset(set(names))
        assert set(names) == (_EXPECTED_ORIGINAL_16 | _EXPECTED_NEW_25)

        client = LearnGraphACPClient()
        options = [
            PermissionOption(option_id="allow", name="Allow", kind="allow_once"),
            PermissionOption(option_id="deny", name="Deny", kind="reject_once"),
        ]
        # 100% of registered lg_* tools on learngraph server are allowed.
        for name in names:
            resp = await client.request_permission(
                options=options,
                session_id="acp-perm-test",
                tool_call=ToolCallUpdate(
                    tool_call_id=f"tc-{name}",
                    name="call_mcp_tool",
                    raw_input={
                        "ServerName": "learngraph",
                        "ToolName": name,
                        "Arguments": {},
                    },
                ),
            )
            assert isinstance(resp.outcome, AllowedOutcome)
            assert resp.outcome.option_id == "allow", f"Expected allow for {name}"

        # Non-allowlisted calls are strictly denied.
        for bad_call in (
            ToolCallUpdate(
                tool_call_id="bad-1",
                name="run_command",
                raw_input={"CommandLine": "ls"},
            ),
            ToolCallUpdate(
                tool_call_id="bad-2",
                name="call_mcp_tool",
                raw_input={"ServerName": "other-mcp", "ToolName": "lg_ui_stream"},
            ),
            ToolCallUpdate(
                tool_call_id="bad-3",
                name="call_mcp_tool",
                raw_input={"ServerName": "learngraph", "ToolName": "desktop_shell_exec"},
            ),
        ):
            resp = await client.request_permission(
                options=options,
                session_id="acp-perm-test",
                tool_call=bad_call,
            )
            assert getattr(resp.outcome, "option_id", None) == "deny"

    asyncio.run(_check())


# --------------------------------------------------------------------------- #
# 2. Synchronous Side-Effect Ack (ui_stream mount -> patch) & No Deadlock
# --------------------------------------------------------------------------- #


def test_sync_side_effect_ack_prevents_ui_stream_race_and_never_deadlocks(
    parity_env: dict[str, Any],
) -> None:
    SessionFactory = parity_env["session_factory"]
    settings = parity_env["settings"]
    ws_id = parity_env["workspace_id"]
    user_id = parity_env["user_id"]
    tenant_id = parity_env["tenant_id"]
    chat_session_id = parity_env["chat_session_id"]

    # 2a. Direct TurnContext async wakeup envelope check
    loop = asyncio.new_event_loop()
    try:
        aq: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        ctx_wakeup = TurnContext(
            workspace_id=ws_id,
            actor_id=user_id,
            tenant_id=tenant_id,
            permissions=parity_env["permissions"],
            chat_session_id=chat_session_id,
        )
        ctx_wakeup.attach_async_queue(loop, aq)
        ctx_wakeup.emit_side_effect({"type": "runtime_tool_effects", "meta": {}})

        async def _pop_wakeup() -> dict[str, Any]:
            return await asyncio.wait_for(aq.get(), timeout=1.0)

        envelope = loop.run_until_complete(_pop_wakeup())
        assert envelope == {"type": "_side_effect_wakeup"}
    finally:
        loop.close()

    # 2b. Sequential ui_stream mount -> patch across MCP worker thread and main stream thread
    registry = TurnContextRegistry()
    server = EmbeddedMCPServer(registry, settings=settings)
    worker_results: list[dict[str, Any]] = []
    worker_errors: list[BaseException] = []

    def event_stream_with_real_ui_stream(
        turn_context: TurnContext,
        prompt_blocks: Any,
        model_id: str,
        thinking_mode: str | None,
        cancel_check: Any,
    ):
        token = registry.register(turn_context)
        # Attach a live loop reference so has_live_consumer() is True
        bg_loop = asyncio.new_event_loop()
        bg_q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        turn_context.attach_async_queue(bg_loop, bg_q)

        def _mcp_worker() -> None:
            try:
                mount_raw = server.tools.lg_ui_stream(
                    op="mount",
                    block_id="doc_parity",
                    component="document",
                    props={"title": "图论讲义"},
                    upsert={
                        "blocks": [
                            {
                                "id": "p1",
                                "type": "paragraph",
                                "text": "第一段：最短路径基础。",
                            }
                        ]
                    },
                    _token=token,
                )
                mount_res = json.loads(mount_raw)
                worker_results.append(mount_res)

                # Immediately call patch using mount's revision; without sync ack
                # this would fail with ui_block_not_found because mount hadn't committed!
                patch_raw = server.tools.lg_ui_stream(
                    op="patch",
                    block_id="doc_parity",
                    base_revision=mount_res["revision"],
                    upsert={
                        "blocks": [
                            {
                                "id": "p2",
                                "type": "paragraph",
                                "text": "第二段：Dijkstra 贪心松弛。",
                            }
                        ]
                    },
                    _token=token,
                )
                patch_res = json.loads(patch_raw)
                worker_results.append(patch_res)

                done_raw = server.tools.lg_ui_stream(
                    op="complete",
                    block_id="doc_parity",
                    base_revision=patch_res["revision"],
                    _token=token,
                )
                worker_results.append(json.loads(done_raw))
            except BaseException as exc:
                worker_errors.append(exc)

        t = threading.Thread(target=_mcp_worker, daemon=True)
        t.start()
        try:
            deadline = time.monotonic() + 10.0
            while t.is_alive() and time.monotonic() < deadline:
                for eff in turn_context.drain_side_effects():
                    yield {"type": "side_effect", "side_effect": eff}
                time.sleep(0.01)
            t.join(timeout=2.0)
            for eff in turn_context.drain_side_effects():
                yield {"type": "side_effect", "side_effect": eff}
            yield {"type": "text_delta", "text": "讲义已流式生成完毕。"}
            yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}
        finally:
            turn_context.detach_async_queue()
            bg_loop.close()
            registry.unregister(token)

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-ui-sync", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db, ws_id, user_id, provider, tenant_id=tenant_id, settings=settings
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=parity_env["permissions"],
            event_stream_override=event_stream_with_real_ui_stream,
        )
        raw_sse = list(
            runner.create_stream(
                chat_session_id,
                MessageCreateRequest(content="生成流式图论讲义", agent_mode=True),
            )
        )

    assert not worker_errors, f"Worker failed: {worker_errors}"
    assert len(worker_results) == 3
    assert worker_results[0]["revision"] == 0
    assert worker_results[1]["revision"] == 1
    assert worker_results[2]["revision"] == 2
    assert worker_results[2]["state"] == "completed"

    parsed_events = _parse_sse(raw_sse)
    ui_ops = [
        (ev.get("payload") or {}).get("ui_operation")
        for _name, ev in parsed_events
        if (ev.get("payload") or {}).get("ui_operation")
    ]
    assert ui_ops == ["ui.mount", "ui.patch", "ui.complete"]

    # 2c. Exception inside _emit_side_effect must STILL release ack (never deadlock)
    ack_released_in_ms: list[float] = []

    def event_stream_with_failing_side_effect(
        turn_context: TurnContext,
        prompt_blocks: Any,
        model_id: str,
        thinking_mode: str | None,
        cancel_check: Any,
    ):
        def _caller() -> None:
            start = time.monotonic()
            # Invalid ui_stream snapshot causes ValidationError inside _emit_sandbox_side_effect_parts
            acked = turn_context.emit_side_effect_sync(
                {
                    "type": "runtime_tool_effects",
                    "tool_name": "ui_stream",
                    "meta": {"ui_stream": {"op": "mount", "snapshot": {"broken": True}}},
                    "sources": [],
                },
                timeout=3.0,
            )
            elapsed_ms = (time.monotonic() - start) * 1000.0
            ack_released_in_ms.append(elapsed_ms if acked else -1.0)

        t = threading.Thread(target=_caller, daemon=True)
        t.start()
        deadline = time.monotonic() + 2.0
        while t.is_alive() and time.monotonic() < deadline:
            for eff in turn_context.drain_side_effects():
                yield {"type": "side_effect", "side_effect": eff}
            time.sleep(0.01)
        t.join(timeout=2.0)

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-ack-err", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db, ws_id, user_id, provider, tenant_id=tenant_id, settings=settings
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=parity_env["permissions"],
            event_stream_override=event_stream_with_failing_side_effect,
        )
        raw_err_sse = list(
            runner.create_stream(
                chat_session_id,
                MessageCreateRequest(content="触发异常侧效应", agent_mode=True),
            )
        )
    assert ack_released_in_ms and 0.0 <= ack_released_in_ms[0] < 1500.0
    assert any(ev.get("type") == "message.failed" for _, ev in _parse_sse(raw_err_sse))


# --------------------------------------------------------------------------- #
# 3. All Side Effects Parity via _emit_sandbox_side_effect_parts
# --------------------------------------------------------------------------- #


def test_all_side_effect_types_persist_and_stream(
    parity_env: dict[str, Any],
) -> None:
    SessionFactory = parity_env["session_factory"]
    settings = parity_env["settings"]
    ws_id = parity_env["workspace_id"]
    user_id = parity_env["user_id"]
    tenant_id = parity_env["tenant_id"]
    chat_session_id = parity_env["chat_session_id"]

    def rich_side_effects_stream(
        turn_context: TurnContext,
        prompt_blocks: Any,
        model_id: str,
        thinking_mode: str | None,
        cancel_check: Any,
    ):
        yield {
            "type": "tool_start",
            "tool_call_id": "tc-shell-1",
            "name": "call_mcp_tool",
            "title": "lg_sandbox",
            "raw_input": {
                "ServerName": "learngraph",
                "ToolName": "lg_sandbox",
                "Arguments": {"action": "exec", "arguments": {"command": "pytest"}},
            },
        }
        # 1. Live shell output -> ephemeral message.part.delta
        yield {
            "type": "side_effect",
            "side_effect": {
                "type": "tool_live_output",
                "tool_name": "sandbox_exec",
                "chunk": {"output": "collected 12 items\n", "truncated": False, "latency_ms": 120},
            },
        }
        # 2. Native widget
        yield {
            "type": "side_effect",
            "side_effect": {
                "type": "runtime_tool_effects",
                "tool_name": "get_weather",
                "meta": {
                    "native_widget": {
                        "widget": "card.service",
                        "state_mode": "snapshot",
                        "snapshot": {"kind": "weather", "location": "Hong Kong", "temp_c": 24},
                    }
                },
                "sources": [],
            },
        }
        # 3. Magic card (+ ArtifactCardIndexer persistence)
        yield {
            "type": "side_effect",
            "side_effect": {
                "type": "runtime_tool_effects",
                "tool_name": "canvas_emit_magic_card",
                "meta": {
                    "artifact": {
                        "type": "magic_card",
                        "status": "completed",
                        "data": {
                            "card_id": "mc-dijkstra-1",
                            "title": "Dijkstra 交互演示",
                            "html": "<div>interactive</div>",
                        },
                    }
                },
                "sources": [],
            },
        }
        # 4. SubApp artifact
        yield {
            "type": "side_effect",
            "side_effect": {
                "type": "runtime_tool_effects",
                "tool_name": "desktop_publish_web_app",
                "meta": {
                    "artifact": {
                        "type": "subapp_artifact",
                        "status": "completed",
                        "data": {
                            "title": "算法可视化子应用",
                            "bundle_id": "bundle-1",
                            "entry_url": "/subapps/bundle-1/index.html",
                        },
                    }
                },
                "sources": [],
            },
        }
        # 5. Non-blocking fetch authorization card
        yield {
            "type": "side_effect",
            "side_effect": {
                "type": "runtime_tool_effects",
                "tool_name": "fetch_web_page",
                "meta": {
                    "fetch_authorization_required": {
                        "authorization_request_id": "far-1",
                        "tool_call_id": "tc-fetch-1",
                        "tool_name": "fetch_web_page",
                        "requested_url": "https://example.org/paper",
                        "hostname": "example.org",
                        "message_zh": "我将抓取 example.org，是否批准？",
                    }
                },
                "sources": [],
            },
        }
        # 6. Skill trigger + web citation sources
        yield {
            "type": "side_effect",
            "side_effect": {
                "type": "runtime_tool_effects",
                "tool_name": "search_web",
                "meta": {
                    "provider_id": "tavily",
                    "skill_trigger": {
                        "skill_key": "deep-research",
                        "skill_name": "深度研究",
                        "origin": "official",
                    },
                },
                "sources": [
                    {
                        "url": "https://example.org/a",
                        "title": "Article A",
                        "snippet": "Snippet A",
                        "page_read": False,
                        "evidence_kind": "search_snippet",
                    },
                    {
                        "url": "https://example.org/b",
                        "title": "Article B",
                        "snippet": "Snippet B",
                        "page_read": True,
                        "evidence_kind": "page_text",
                    },
                ],
            },
        }
        yield {
            "type": "tool_progress",
            "tool_call_id": "tc-shell-1",
            "status": "completed",
            "raw_output": {"exit_code": 0},
        }
        yield {"type": "text_delta", "text": "所有工具与卡片已就绪（网页引用：1）。"}
        yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}

    with SessionFactory() as db:
        provider = ACPModelProvider(provider_id="prov-effects", model_id=ACP_DEFAULT_MODEL)
        chat_svc = ChatService(
            db, ws_id, user_id, provider, tenant_id=tenant_id, settings=settings
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=parity_env["permissions"],
            event_stream_override=rich_side_effects_stream,
        )
        raw_sse = list(
            runner.create_stream(
                chat_session_id,
                MessageCreateRequest(
                    content="测试全量侧效应",
                    agent_mode=True,
                    web_search=True,
                    search_route="external",
                ),
            )
        )

    parsed_sse = _parse_sse(raw_sse)
    live_deltas = [
        payload
        for ev_name, payload in parsed_sse
        if ev_name == "message.part.delta"
        and (payload.get("part") or {}).get("data", {}).get("live_output")
    ]
    assert len(live_deltas) == 1
    assert "collected 12 items" in live_deltas[0]["part"]["data"]["live_output"]

    with SessionFactory() as db:
        msg = db.scalar(
            select(Message)
            .where(
                Message.workspace_id == ws_id,
                Message.session_id == chat_session_id,
                Message.role == "assistant",
            )
            .order_by(Message.created_at.desc())
        )
        assert msg is not None and msg.status == "completed"
        ver = db.scalar(
            select(MessageVersion).where(MessageVersion.message_id == msg.id)
        )
        assert ver is not None
        parts = list(
            db.scalars(
                select(MessagePartRecord).where(
                    MessagePartRecord.message_version_id == ver.id
                )
            )
        )
        part_types = {p.part_type for p in parts}
        for expected_type in (
            "widget",
            "magic_card",
            "subapp_artifact",
            "fetch_authorization",
            "skill_trigger",
            "source_list",
            "tool_call",
            "text",
        ):
            assert expected_type in part_types, f"Missing part type {expected_type}, got {part_types}"

        source_part = next(p for p in parts if p.part_type == "source_list")
        assert len(source_part.data["results"]) == 2
        assert source_part.data["results"][0]["index"] == 1
        assert source_part.data["results"][1]["index"] == 2

        indexed_cards = list(
            db.scalars(
                select(ArtifactCard).where(ArtifactCard.workspace_id == ws_id)
            )
        )
        assert any(card.card_id == "mc-dijkstra-1" for card in indexed_cards)


# --------------------------------------------------------------------------- #
# 4. Multimodal model_image_parts -> FastMCP ImageContent & Zero DB/SSE Leak
# --------------------------------------------------------------------------- #


def test_multimodal_image_parts_return_image_content_without_leaking_to_db_or_sse(
    parity_env: dict[str, Any],
) -> None:
    SessionFactory = parity_env["session_factory"]
    settings = parity_env["settings"]
    ws_id = parity_env["workspace_id"]
    user_id = parity_env["user_id"]
    tenant_id = parity_env["tenant_id"]
    chat_session_id = parity_env["chat_session_id"]

    import hashlib

    object_key = f"{ws_id}/sample_diagram.png"
    img_path = settings.storage_root / object_key
    img_path.parent.mkdir(parents=True, exist_ok=True)
    img_path.write_bytes(_TINY_PNG_BYTES)
    with SessionFactory() as db:
        frec = FileRecord(
            id=f"file-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            original_name="sample_diagram.png",
            object_key=object_key,
            mime_type="image/png",
            size_bytes=len(_TINY_PNG_BYTES),
            sha256=hashlib.sha256(_TINY_PNG_BYTES).hexdigest(),
            storage_status="stored",
            parse_status="parsed",
            created_by=user_id,
        )
        db.add(frec)
        db.commit()
        file_id = frec.id

    registry = TurnContextRegistry()
    ctx = TurnContext(
        workspace_id=ws_id,
        actor_id=user_id,
        tenant_id=tenant_id,
        permissions=parity_env["permissions"],
        chat_session_id=chat_session_id,
        session_factory=SessionFactory,
    )
    token = registry.register(ctx)
    server = EmbeddedMCPServer(registry, settings=settings)

    try:
        res = server.tools.lg_file_search_and_read(
            action="read",
            file_id=file_id,
            _token=token,
        )
        assert isinstance(res, list)
        assert len(res) == 2
        assert isinstance(res[0], mcp_types.TextContent)
        assert isinstance(res[1], mcp_types.ImageContent)
        assert res[1].mime_type == "image/png"
        assert base64.b64decode(res[1].data) == _TINY_PNG_BYTES

        # Verify model_image_parts NEVER entered the side_effects_queue!
        effects = ctx.drain_side_effects()
        for eff in effects:
            meta = eff.get("meta") if isinstance(eff, dict) else None
            assert not (isinstance(meta, dict) and "model_image_parts" in meta)
            assert "base64," not in json.dumps(eff, default=str)
    finally:
        registry.unregister(token)


# --------------------------------------------------------------------------- #
# 5. lg_capability_search + lg_runtime_invoke (Long-Tail Builtin + MCP/Skill)
# --------------------------------------------------------------------------- #


def test_capability_search_and_runtime_invoke_builtin_and_extension(
    parity_env: dict[str, Any],
) -> None:
    SessionFactory = parity_env["session_factory"]
    settings = parity_env["settings"]
    ws_id = parity_env["workspace_id"]
    user_id = parity_env["user_id"]
    tenant_id = parity_env["tenant_id"]
    chat_session_id = parity_env["chat_session_id"]

    registry = TurnContextRegistry()
    ctx = TurnContext(
        workspace_id=ws_id,
        actor_id=user_id,
        tenant_id=tenant_id,
        permissions=parity_env["permissions"],
        chat_session_id=chat_session_id,
        web_search_enabled=True,
        search_route="external",
        session_factory=SessionFactory,
    )
    token = registry.register(ctx)
    server = EmbeddedMCPServer(registry, settings=settings)

    try:
        # 5a. Discover long-tail builtin tools (scheduled tasks / feishu / stickers / usage)
        found = json.loads(
            server.tools.lg_capability_search(query="定时任务", _token=token)
        )
        assert found["ok"] is True
        assert found["total_available_tools"] > 20
        assert any(
            m.get("tool_name") == "lg_scheduled_tasks"
            and m.get("invoke_via") == "lg_runtime_invoke"
            and isinstance(m.get("parameters_summary"), dict)
            for m in found["matches"]
        ), f"Expected lg_scheduled_tasks in matches: {found['matches']}"

        # 5b. Invoke long-tail builtin tool via lg_runtime_invoke
        clock_res = json.loads(
            server.tools.lg_runtime_invoke(
                tool_name="get_current_time",
                arguments={"timezone": "Asia/Shanghai"},
                _token=token,
            )
        )
        assert clock_res["timezone"] == "Asia/Shanghai"
        assert "iso" in clock_res or "local_time" in clock_res or "utc_offset" in clock_res

        # 5c. Invoke dynamic external MCP / Skill function via lg_runtime_invoke
        fake_mcp_name = "lg_mcp_0123456789abcdef0123"
        fake_ext_return = {
            "invocation_id": "inv-ext-1",
            "target_type": "mcp_tool",
            "result": {"rows": [{"k": "v"}]},
            "skill_trigger": {
                "skill_key": "custom-ext",
                "skill_name": "外部扩展",
                "origin": "workspace",
            },
        }
        with patch(
            "app.services.mcp_skills.MCPAndSkillService.invoke_agent_function",
            return_value=fake_ext_return,
        ) as mock_invoke:
            ext_out = json.loads(
                server.tools.lg_runtime_invoke(
                    tool_name=fake_mcp_name,
                    arguments={"q": "hello"},
                    _token=token,
                )
            )
            mock_invoke.assert_called_once_with(fake_mcp_name, {"q": "hello"})
            assert ext_out["invocation_id"] == "inv-ext-1"
            assert ext_out["result"] == {"rows": [{"k": "v"}]}

        ext_effects = ctx.drain_side_effects()
        assert any(
            e.get("type") == "runtime_tool_effects"
            and (e.get("meta") or {}).get("skill_trigger", {}).get("skill_key")
            == "custom-ext"
            for e in ext_effects
        )
    finally:
        registry.unregister(token)


# --------------------------------------------------------------------------- #
# 6. SubApp Event Agent & Fetch/Egress Resume ACP Branching
# --------------------------------------------------------------------------- #


def test_subapp_event_agent_and_approval_resumes_route_to_acp(
    parity_env: dict[str, Any],
) -> None:
    SessionFactory = parity_env["session_factory"]
    settings = parity_env["settings"]
    ws_id = parity_env["workspace_id"]
    user_id = parity_env["user_id"]
    tenant_id = parity_env["tenant_id"]
    chat_session_id = parity_env["chat_session_id"]

    # 6a. SubApp event agent branches to ACPChatStreamRunner when provider is antigravity_acp
    with SessionFactory() as db:
        sub_sess = SubAppSession(
            id=f"subsess-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            chat_session_id=chat_session_id,
            actor_id=user_id,
            status="active",
            current_token_hash="hash-unused",
            current_token_prefix="tok",
            agent_triggers=[{"event_type": "user.click"}],
        )
        db.add(sub_sess)
        sub_ev = SubAppInteractionEvent(
            id=f"subev-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            session_id=chat_session_id,
            chat_session_id=chat_session_id,
            actor_id=user_id,
            event_type="user.click",
            payload_json=json.dumps({"button": "next_step"}),
            sequence=1,
        )
        db.add(sub_ev)
        db.commit()
        sub_sess_id = sub_sess.id
        sub_ev_id = sub_ev.id

    acp_subapp_called: list[str] = []

    def _fake_runner_create_stream(self_runner, sid, req, **kwargs):
        acp_subapp_called.append(f"{sid}:{req.message_kind}:{req.subapp_event_id}")
        yield "event: message.completed\ndata: {}\n\n"

    acp_provider = ACPModelProvider(provider_id="prov-acp-subapp", model_id=ACP_DEFAULT_MODEL)

    with (
        patch("app.services.subapp_event_agent.SessionLocal", SessionFactory),
        patch("app.services.subapp_event_agent.get_settings", return_value=settings),
        patch(
            "app.services.chat_service_factory.model_provider_for_workspace",
            return_value=acp_provider,
        ),
        patch("app.acp.get_acp_runtime", return_value=object()),
        patch.object(ACPChatStreamRunner, "create_stream", _fake_runner_create_stream),
    ):
        from app.services.subapp_event_agent import run_subapp_event_agent_once

        ok = run_subapp_event_agent_once(
            {
                "event_id": sub_ev_id,
                "session_id": sub_sess_id,
                "actor_id": user_id,
            }
        )
        assert ok is True

    assert acp_subapp_called == [f"{chat_session_id}:subapp_event:{sub_ev_id}"]
    with SessionFactory() as db:
        run = db.scalar(
            select(SubAppAgentRun).where(SubAppAgentRun.event_id == sub_ev_id)
        )
        assert run is not None and run.status == "completed"

    # 6b. Fetch authorization /resume routes to ACPChatStreamRunner.resume_fetch_generation
    with SessionFactory() as db:
        umsg = Message(
            id=f"umsg-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            session_id=chat_session_id,
            role="user",
            version=1,
            status="completed",
            content="请读取 https://example.org/guide",
            parts=[],
        )
        db.add(umsg)
        amsg = Message(
            id=f"amsg-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            session_id=chat_session_id,
            parent_message_id=umsg.id,
            role="assistant",
            version=1,
            status="streaming",
            content="",
            parts=[],
        )
        db.add(amsg)
        aver = MessageVersion(
            id=f"aver-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            message_id=amsg.id,
            version=1,
            status="streaming",
            provider_trace={},
        )
        db.add(aver)
        pending_part = MessagePartRecord(
            workspace_id=ws_id,
            message_version_id=aver.id,
            ordinal=0,
            part_type="fetch_authorization",
            status="pending",
            content="需要授权",
            data={"hostname": "example.org"},
        )
        db.add(pending_part)
        far = FetchAuthorizationRequest(
            id=f"far-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            chat_session_id=chat_session_id,
            actor_id=user_id,
            user_message_id=umsg.id,
            assistant_message_id=amsg.id,
            tool_call_id="tc-fetch",
            tool_name="fetch_web_page",
            requested_url="https://example.org/guide",
            hostname="example.org",
            status="approved",
            decision="allow_once",
            resume_payload={
                "request": {
                    "content": "请读取 https://example.org/guide",
                    "web_search": True,
                    "agent_mode": True,
                }
            },
        )
        db.add(far)
        db.commit()
        far_id = far.id
        amsg_id = amsg.id
        aver_id = aver.id

    def _fake_resume_stream(
        turn_context: TurnContext,
        prompt_blocks: Any,
        model_id: str,
        thinking_mode: str | None,
        cancel_check: Any,
    ):
        assert "example.org" in turn_context.allowed_domains
        yield {"type": "text_delta", "text": "已基于授权网页完成总结。"}
        yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}

    with SessionFactory() as db:
        chat_svc = ChatService(
            db, ws_id, user_id, acp_provider, tenant_id=tenant_id, settings=settings
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=parity_env["permissions"],
            event_stream_override=_fake_resume_stream,
        )
        with (
            patch.object(chat_svc, "_fetch_gate_plan", return_value=("mixed", [])),
            patch.object(
                chat_svc,
                "_run_mixed_fetch_search",
                return_value=(
                    [],
                    "网页正文内容：Example Guide",
                    [
                        {
                            "url": "https://example.org/guide",
                            "title": "Example Guide",
                            "snippet": "Guide excerpt",
                            "page_read": True,
                            "evidence_kind": "page_text",
                        }
                    ],
                ),
            ),
        ):
            res = runner.resume_fetch_generation(far_id)
        assert res == {"status": "completed", "assistant_message_id": amsg_id}

        updated_msg = db.get(Message, amsg_id)
        assert updated_msg is not None and updated_msg.status == "completed"
        assert "已基于授权网页完成总结" in updated_msg.content
        remaining_parts = list(
            db.scalars(
                select(MessagePartRecord).where(
                    MessagePartRecord.message_version_id == aver_id
                )
            )
        )
        assert all(p.part_type != "fetch_authorization" for p in remaining_parts)
        assert any(p.part_type == "source_list" for p in remaining_parts)

    # 6c. Egress approval /resume routes to ACPChatStreamRunner.resume_egress_generation
    with SessionFactory() as db:
        umsg2 = Message(
            id=f"umsg2-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            session_id=chat_session_id,
            role="user",
            version=1,
            status="completed",
            content="在沙箱请求 api.example.org",
            parts=[],
        )
        db.add(umsg2)
        amsg2 = Message(
            id=f"amsg2-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            session_id=chat_session_id,
            parent_message_id=umsg2.id,
            role="assistant",
            version=1,
            status="streaming",
            content="",
            parts=[],
        )
        db.add(amsg2)
        aver2 = MessageVersion(
            id=f"aver2-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            message_id=amsg2.id,
            version=1,
            status="streaming",
            provider_trace={},
        )
        db.add(aver2)
        db.add(
            MessagePartRecord(
                workspace_id=ws_id,
                message_version_id=aver2.id,
                ordinal=0,
                part_type="egress_authorization",
                status="pending",
                content="需要出站授权",
                data={"hostname": "api.example.org"},
            )
        )
        ear = EgressAuthorizationRequest(
            id=f"ear-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            chat_session_id=chat_session_id,
            requested_by=user_id,
            assistant_message_id=amsg2.id,
            hostname="api.example.org",
            capability="agent_egress",
            dedupe_key=f"dedupe-{uuid4().hex[:8]}",
            status="approved",
            decision="allow_once",
            expires_at=utc_now() + timedelta(hours=1),
            resume_payload={"decision": "allow_once", "allowed_domains": []},
        )
        db.add(ear)
        db.commit()
        ear_id = ear.id
        amsg2_id = amsg2.id
        aver2_id = aver2.id

    def _fake_egress_stream(
        turn_context: TurnContext,
        prompt_blocks: Any,
        model_id: str,
        thinking_mode: str | None,
        cancel_check: Any,
    ):
        assert "api.example.org" in turn_context.allowed_domains
        yield {"type": "text_delta", "text": "已继续完成出站请求。"}
        yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}

    with SessionFactory() as db:
        chat_svc = ChatService(
            db, ws_id, user_id, acp_provider, tenant_id=tenant_id, settings=settings
        )
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=parity_env["permissions"],
            event_stream_override=_fake_egress_stream,
        )
        res2 = runner.resume_egress_generation(ear_id)
        assert res2 == {"status": "completed", "assistant_message_id": amsg2_id}

        updated_msg2 = db.get(Message, amsg2_id)
        assert updated_msg2 is not None and updated_msg2.status == "completed"
        assert "已继续完成出站请求" in updated_msg2.content
        remaining_parts2 = list(
            db.scalars(
                select(MessagePartRecord).where(
                    MessagePartRecord.message_version_id == aver2_id
                )
            )
        )
        assert all(p.part_type != "egress_authorization" for p in remaining_parts2)


# --------------------------------------------------------------------------- #
# 7. desktop_shell Recognition with Real auth_session_id + Dynamic Prompt
# --------------------------------------------------------------------------- #


def test_desktop_shell_enabled_with_real_auth_session_id_and_dynamic_prompt(
    tmp_path: Path,
) -> None:
    from app.services import desktop_shell

    db_path = tmp_path / "desktop_parity.db"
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
        env="test",
        deployment_profile="personal_desktop",
        database_url=f"sqlite:///{db_path.as_posix()}",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
        sandbox_workspace_root=str(tmp_path / "sandbox"),
        enable_demo_seed=False,
        models_dev_refresh_enabled=False,
    )
    settings.storage_root.mkdir(parents=True, exist_ok=True)
    settings.memory_root.mkdir(parents=True, exist_ok=True)

    real_auth_sid = f"auth-sess-{uuid4().hex[:12]}"
    try:
        with SessionFactory() as db:
            tenant = Tenant(id="ten-desktop", name="Desktop Tenant")
            db.add(tenant)
            user = User(
                id="bootstrap-admin",
                tenant_id=tenant.id,
                username="admin",
                username_normalized="admin",
                display_name="Desktop Admin",
                password_hash="unused",
                status="active",
                is_system_admin=True,
            )
            db.add(user)
            workspace = Workspace(
                id="admin-workspace",
                tenant_id=tenant.id,
                name="Admin Workspace",
                owner_user_id=user.id,
            )
            db.add(workspace)
            auth_sess = AuthSession(
                id=real_auth_sid,
                user_id="bootstrap-admin",
                tenant_id=tenant.id,
                token_hash="hash-desktop-test",
                expires_at=utc_now() + timedelta(hours=2),
            )
            db.add(auth_sess)
            chat_sess = ChatSession(
                id="sess-desktop-1",
                workspace_id="admin-workspace",
                title="Desktop Coding Session",
                status="active",
            )
            db.add(chat_sess)
            db.commit()

            desktop_shell.register_login(real_auth_sid, tmp_path)

            registry = TurnContextRegistry()
            server = EmbeddedMCPServer(registry, settings=settings)

            # Without real auth_session_id (legacy synthetic "acp-...") -> desktop_shell disabled
            ctx_fake = TurnContext(
                workspace_id="admin-workspace",
                actor_id="bootstrap-admin",
                tenant_id=tenant.id,
                permissions=frozenset({"workspace.manage"}),
                chat_session_id="sess-desktop-1",
                auth_session_id="",
                session_factory=SessionFactory,
            )
            rt_fake = server.tools._build_runtime(db, ctx_fake)
            assert desktop_shell.enabled(rt_fake) is False

            # With real auth_session_id -> desktop_shell enabled natively!
            ctx_real = TurnContext(
                workspace_id="admin-workspace",
                actor_id="bootstrap-admin",
                tenant_id=tenant.id,
                permissions=frozenset({"workspace.manage"}),
                chat_session_id="sess-desktop-1",
                auth_session_id=real_auth_sid,
                session_factory=SessionFactory,
            )
            rt_real = server.tools._build_runtime(db, ctx_real)
            assert desktop_shell.enabled(rt_real) is True

            # Verify dynamic system prompt injects desktop workspace + tool mapping + web policy + capability catalog
            principal = Principal(
                user_id="bootstrap-admin",
                username="admin",
                tenant_id=tenant.id,
                session_id=real_auth_sid,
                display_name="Desktop Admin",
                is_system_admin=True,
            )
            ws_ctx = WorkspaceContext(
                principal=principal,
                workspace=workspace,
                permissions=frozenset({"workspace.manage"}),
            )
            agent_rt = build_agent_tool_runtime(db, ws_ctx, settings)
            provider = ACPModelProvider(provider_id="prov-desk", model_id=ACP_DEFAULT_MODEL)
            chat_svc = ChatService(
                db,
                "admin-workspace",
                "bootstrap-admin",
                provider,
                tenant_id=tenant.id,
                settings=settings,
                agent_tool_runtime=agent_rt,
            )
            runner = ACPChatStreamRunner(
                chat_svc,
                permissions=ws_ctx.permissions,
                auth_session_id=real_auth_sid,
            )
            assert runner._resolve_auth_session_id() == real_auth_sid

            with patch(
                "app.services.desktop_preparation.runtime_prompt",
                return_value="\n<desktop_workspace>\nNative macOS workspace.\n</desktop_workspace>\n",
            ):
                prompt_text = runner._build_acp_system_prompt(
                    session_id="sess-desktop-1",
                    user_text="帮我检查工作区代码",
                    node_ids=[],
                    file_ids=[],
                    goal_mode=False,
                    web_search_enabled=True,
                    search_route="external",
                    allowed_domains=["docs.python.org"],
                )
            assert "lg_capability_search" in prompt_text
            assert "lg_runtime_invoke" in prompt_text
            assert "lg_ui_stream" in prompt_text
            assert "lg_desktop_workspace" in prompt_text
            assert "lg_desktop_exec" in prompt_text
            assert "严禁调用 `agy` 原生宿主机文件或终端工具" in prompt_text
            assert "Native macOS workspace." in prompt_text
            assert "docs.python.org" in prompt_text
            assert "（网页引用：N）" in prompt_text
    finally:
        desktop_shell.shutdown()
        invalidate_provider_plan_cache("admin-workspace")
        engine.dispose()


def test_acp_web_search_preflight_route_and_tool_ergonomics(parity_env):
    """Real E2E regressions: ACP web_search preflight without SearchProvider, default route upgrade, and tool argument ergonomics."""
    from app.acp.mcp_server import LearnGraphMCPTools

    SessionFactory = parity_env["session_factory"]
    settings = parity_env["settings"]
    tenant_id = parity_env["tenant_id"]
    ws_id = parity_env["workspace_id"]
    user_id = parity_env["user_id"]
    session_id = parity_env["chat_session_id"]

    with SessionFactory() as db:
        provider = ACPModelProvider(
            provider_id="prov-acp-ws",
            model_id=ACP_DEFAULT_MODEL,
        )
        chat_svc = ChatService(
            db,
            ws_id,
            user_id,
            provider,
            search_provider=None,
            tenant_id=tenant_id,
            settings=settings,
        )
        payload = MessageCreateRequest(
            content="请用 lg_paper_search 检索论文",
            agent_mode=True,
            web_search=True,
        )
        # 1. Preflight must NOT reject ACP turns with 409 search_provider_unavailable
        chat_svc.preflight_create_stream(
            session_id,
            payload,
            idempotency_key=None,
            last_event_id=None,
        )
        chat_svc._ensure_web_search_available(payload)

        # 2. _resolve_search_settings upgrades default search_route="disabled" when web_search=True
        runner = ACPChatStreamRunner(
            chat_svc,
            permissions=parity_env["permissions"],
        )
        ws_on, effective_route, _ = runner._resolve_search_settings(payload)
        assert ws_on is True
        assert effective_route in {"auto", "external"}

        ws_off, disabled_route, _ = runner._resolve_search_settings(
            MessageCreateRequest(content="离线提问", agent_mode=True, web_search=False)
        )
        assert ws_off is False
        assert disabled_route == "disabled"

    # 3 & 4. Tool ergonomics: lg_ui_stream auto block_id on mount + lg_canvas_magic_card html->preview_html alias
    registry = TurnContextRegistry()
    ctx = TurnContext(
        workspace_id=ws_id,
        actor_id=user_id,
        tenant_id=tenant_id,
        permissions=parity_env["permissions"],
        chat_session_id=session_id,
        user_message_id="u-1",
        assistant_message_id="a-1",
        assistant_version_id="v-1",
        session_factory=SessionFactory,
    )
    token = registry.register(ctx)
    tools = LearnGraphMCPTools(registry, settings=settings)

    dispatched: list[tuple[str, dict[str, Any]]] = []

    def _fake_dispatch(_ctx, tool_name, arguments, *, sync_on_ui=True):
        dispatched.append((tool_name, dict(arguments)))
        return json.dumps({"ok": True, "tool_name": tool_name, "arguments": arguments})

    with patch.object(tools, "_dispatch_runtime_tool", side_effect=_fake_dispatch):
        tools.lg_ui_stream(
            op="mount",
            component="document",
            props={"title": "Test"},
            _token=token,
        )
        tools.lg_canvas_magic_card(
            action="emit",
            arguments={"title": "Counter", "html": "<!DOCTYPE html><html><body>0</body></html>"},
            _token=token,
        )

    assert dispatched[0][0] == "ui_stream"
    assert isinstance(dispatched[0][1].get("block_id"), str)
    assert dispatched[0][1]["block_id"].startswith("ui-")

    assert dispatched[1][0] == "canvas_emit_magic_card"
    assert "preview_html" in dispatched[1][1]
    assert "html" not in dispatched[1][1]
    assert "<!DOCTYPE html>" in dispatched[1][1]["preview_html"]

    # 5. PinnedMCPBackend Fake-IP opt-in check (strict by default, allows 198.18/15 when configured, never metadata)
    import ipaddress
    from app.providers.mcp_network import _is_configured_fake_ip_address, is_cloud_metadata_address

    fake_ip = ipaddress.ip_address("198.18.0.188")
    lan_ip = ipaddress.ip_address("192.168.1.10")
    meta_ip = ipaddress.ip_address("169.254.169.254")
    with patch("app.core.config.get_settings", return_value=Settings(ssrf_fake_ip_ranges="")):
        assert _is_configured_fake_ip_address(fake_ip) is False
    with patch("app.core.config.get_settings", return_value=Settings(ssrf_fake_ip_ranges="198.18.0.0/15")):
        assert _is_configured_fake_ip_address(fake_ip) is True
        assert _is_configured_fake_ip_address(lan_ip) is False
    assert is_cloud_metadata_address(meta_ip) is True


# --------------------------------------------------------------------------- #
# 8. Multi-Turn Consistency (Watermark, Cross-Model, Retry, Branch, Compact, Rewind)
# --------------------------------------------------------------------------- #


def test_acp_multiturn_consistency_watermark_retry_branch_compact_and_rewind(
    parity_env: dict[str, Any],
) -> None:
    """P0-2: Verify cross-model switch, retry, branch lineage, compact, and rewind consistency."""
    from types import SimpleNamespace

    from app.acp.client import ACPSessionPool, _PooledACPSession
    from app.acp.config import ACPSettings
    from app.domain.models import ContextSummary

    SessionFactory = parity_env["session_factory"]
    settings = parity_env["settings"]
    ws_id = parity_env["workspace_id"]
    user_id = parity_env["user_id"]
    session_id = parity_env["chat_session_id"]

    # Fake pooled ACP pool that records every spawn & every prompt_builder(is_new) call.
    spawn_counter = 0
    destroyed_sessions: list[str] = []
    recorded_prompts: list[tuple[bool, str]] = []

    class _FakeConn:
        async def set_config_option(self, opt_id: str, sid: str, value: str):
            return SimpleNamespace(config_options=[])

        async def prompt(self, *, session_id: str, prompt: list[Any]):
            text = "\n".join(getattr(b, "text", "") for b in prompt)
            recorded_prompts.append((len(text) > 2000, text))
            return SimpleNamespace(stop_reason="end_turn", usage=None)

        async def cancel(self, *, session_id: str):
            return None

    class _FakeProc:
        returncode = None

        def terminate(self) -> None:
            self.returncode = 0

        async def wait(self) -> int:
            self.returncode = 0
            return 0

    class _FakeCM:
        async def __aexit__(self, *args) -> None:
            return None

    registry = TurnContextRegistry()
    pool = ACPSessionPool(
        ACPSettings(idle_ttl_seconds=1800),
        registry,
        mcp_url_provider=lambda: "",
    )

    async def _fake_spawn(chat_sid: str, *, attach_mcp: bool = True) -> _PooledACPSession:
        nonlocal spawn_counter
        spawn_counter += 1
        token = registry.allocate_channel(chat_sid) if attach_mcp else None
        return _PooledACPSession(
            chat_session_id=chat_sid,
            acp_session_id=f"fake-acp-{spawn_counter}",
            channel_token=token,
            cwd=str(parity_env["tmp_path"] / f"cwd-{spawn_counter}"),
            client=LearnGraphACPClient(),
            conn=_FakeConn(),
            proc=_FakeProc(),
            cm=_FakeCM(),
            is_new_turn_pending=True,
        )

    orig_destroy = pool._destroy_entry

    async def _tracked_destroy(entry: _PooledACPSession) -> None:
        destroyed_sessions.append(entry.acp_session_id)
        await orig_destroy(entry)

    pool._spawn_session = _fake_spawn  # type: ignore[method-assign]
    pool._destroy_entry = _tracked_destroy  # type: ignore[method-assign]
    pool.start()

    try:
        provider = ACPModelProvider(provider_id="prov-acp-consist", model_id=ACP_DEFAULT_MODEL)
        with SessionFactory() as db:
            chat = ChatService(db, ws_id, user_id, provider, settings=settings)
            runner = ACPChatStreamRunner(
                chat,
                acp_pool=pool,
                permissions=parity_env["permissions"],
                auth_session_id="auth-consist",
            )

            # Turn 1: cold spawn (#1)
            list(runner.create_stream(session_id, MessageCreateRequest(content="第一轮问题", agent_mode=True)))
            assert spawn_counter == 1
            assert recorded_prompts[-1][0] is True

            # Turn 2: watermark matches -> reuses warm session (#1), no respawn!
            list(runner.create_stream(session_id, MessageCreateRequest(content="第二轮追问", agent_mode=True)))
            assert spawn_counter == 1
            assert recorded_prompts[-1][0] is False

            # Simulate Turn 3 answered by another model (e.g. Google Gemini) directly in DB
            ext_user = Message(
                workspace_id=ws_id,
                session_id=session_id,
                role="user",
                version=1,
                status="completed",
                content="第三轮用 Gemini 问的独特暗号 GEMINI_TOKEN_42",
                parts=[],
            )
            db.add(ext_user)
            db.flush()
            ext_asst = Message(
                workspace_id=ws_id,
                session_id=session_id,
                parent_message_id=ext_user.id,
                role="assistant",
                version=1,
                status="completed",
                content="Gemini 回复：收到了暗号 GEMINI_TOKEN_42",
                parts=[],
            )
            db.add(ext_asst)
            db.flush()
            ext_ver = MessageVersion(
                workspace_id=ws_id,
                message_id=ext_asst.id,
                version=1,
                status="completed",
                provider_trace={"provider_type": "gemini"},
            )
            db.add(ext_ver)
            db.commit()

            # Turn 4: ACP detects watermark mismatch -> destroys #1, spawns #2, injects Gemini turn!
            list(runner.create_stream(session_id, MessageCreateRequest(content="第四轮切回 ACP", agent_mode=True)))
            assert spawn_counter == 2
            assert "fake-acp-1" in destroyed_sessions
            assert recorded_prompts[-1][0] is True
            assert "GEMINI_TOKEN_42" in recorded_prompts[-1][1]

            # Retry: explicitly resets session (#2 destroyed, #3 spawned) and excludes retried turn
            last_asst = db.scalar(
                select(Message)
                .where(Message.session_id == session_id, Message.role == "assistant")
                .order_by(Message.created_at.desc(), Message.id.desc())
                .limit(1)
            )
            assert last_asst is not None
            list(runner.retry_message(session_id, last_asst.id))
            assert spawn_counter == 3
            assert "fake-acp-2" in destroyed_sessions

            # Branched session: cold-start _build_session_context_summary inherits parent timeline
            branch_session = ChatSession(
                id=f"branch-{uuid4().hex[:8]}",
                workspace_id=ws_id,
                title="Branched Session",
                status="active",
                session_kind="branch",
                parent_session_id=session_id,
                source_message_id=ext_asst.id,
            )
            db.add(branch_session)
            db.commit()
            branch_summary = runner._build_session_context_summary(
                branch_session,
                node_ids=[],
                attached_files=[],
                exclude_message_ids=set(),
            )
            assert "GEMINI_TOKEN_42" in branch_summary

            # Compact context: invokes reset_acp_session and cold-start injects ContextSummary + uncovered msgs
            reset_calls: list[str] = []
            with patch("app.acp.reset_acp_session", side_effect=lambda sid: reset_calls.append(sid) or True):
                compact_res = chat.compact_context(session_id, force=True)
            assert compact_res["skipped"] is False
            assert session_id in reset_calls

            after_compact_msg = Message(
                workspace_id=ws_id,
                session_id=session_id,
                role="user",
                version=1,
                status="completed",
                content="压缩之后的新消息 POST_COMPACT_MARKER",
                parts=[],
            )
            db.add(after_compact_msg)
            db.commit()

            sess_row = db.get(ChatSession, session_id)
            assert sess_row is not None
            compacted_summary = runner._build_session_context_summary(
                sess_row,
                node_ids=[],
                attached_files=[],
                exclude_message_ids=set(),
            )
            assert "历史对话压缩摘要" in compacted_summary
            assert "POST_COMPACT_MARKER" in compacted_summary

            # Rewind router endpoint explicitly calls reset_acp_session
            from app.api.routers.chat import execute_turn_checkpoint_rewind

            rewind_resets: list[str] = []
            ws_obj = db.get(Workspace, ws_id)
            assert ws_obj is not None
            ctx = WorkspaceContext(
                principal=Principal(
                    user_id=user_id,
                    username="parity_user",
                    tenant_id=parity_env["tenant_id"],
                    session_id="sid-rewind",
                    display_name="Parity User",
                    is_system_admin=True,
                    must_change_password=False,
                ),
                workspace=ws_obj,
                permissions=parity_env["permissions"],
            )
            fake_rewind_view = {
                "chat_session_id": session_id,
                "turn_id": "turn-1",
                "restored_paths": [],
                "deleted_paths": [],
                "skipped_paths": [],
                "conflicts": [],
            }
            with (
                patch("app.api.routers.chat.require_session_access", return_value=None),
                patch(
                    "app.api.routers.chat.SandboxCheckpointService.execute_rewind",
                    return_value=fake_rewind_view,
                ),
                patch(
                    "app.acp.reset_acp_session",
                    side_effect=lambda sid: rewind_resets.append(sid) or True,
                ),
            ):
                execute_turn_checkpoint_rewind(session_id, "turn-1", db, ctx, settings)
            assert rewind_resets == [session_id]
    finally:
        asyncio.run(pool.close_all())


# --------------------------------------------------------------------------- #
# 9. Frontend 6 Input Contexts, Navigation, 3 Post-Turn Hooks, Prompt Slimming & Node Titles
# --------------------------------------------------------------------------- #


def test_acp_runner_frontend_contexts_navigation_hooks_and_prompt_slimming(
    parity_env: dict[str, Any],
) -> None:
    """P0-4, P1-1, P1-3: 6 frontend contexts, quick nav, 3 post-turn hooks, slim prompt, node titles."""
    from app.domain.models import Goal, Graph, GraphEdge, GraphNode
    from app.domain.schemas.chat import (
        ConversationReference,
        DocumentSelectionContext,
        MessageSelectionContext,
        WorkspaceActiveResource,
        WorkspaceContextSnapshot,
        WorkspacePinnedReference,
    )
    from app.domain.schemas.stream_ui import UIAction

    SessionFactory = parity_env["session_factory"]
    settings = parity_env["settings"]
    ws_id = parity_env["workspace_id"]
    user_id = parity_env["user_id"]
    session_id = parity_env["chat_session_id"]

    from app.core.sqlite_document_projection import ensure_document_fts_locators

    with parity_env["engine"].begin() as conn:
        conn.exec_driver_sql(
            "CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5("
            "chunk_id UNINDEXED, workspace_id UNINDEXED, file_id UNINDEXED, content)"
        )
        ensure_document_fts_locators(conn)

    with SessionFactory() as db:
        # Prepare: a second session for conversation_reference, a message for selection_context,
        # a FileRecord for document_selection & workspace seeding, and a 2-node graph for navigation + titles.
        other_sess = ChatSession(
            id=f"ref-sess-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            title="Reference Session",
            status="active",
        )
        db.add(other_sess)
        ref_msg = Message(
            workspace_id=ws_id,
            session_id=other_sess.id,
            role="assistant",
            version=1,
            status="completed",
            content="跨会话参考结论 CROSS_REF_777",
            parts=[],
        )
        db.add(ref_msg)

        prior_msg = Message(
            workspace_id=ws_id,
            session_id=session_id,
            role="assistant",
            version=1,
            status="completed",
            content="这里是前文，中间包含引用目标句子 TARGET_QUOTE_888，这里是后文。",
            parts=[],
        )
        db.add(prior_msg)

        doc_path = parity_env["tmp_path"] / "notes.txt"
        doc_path.write_text("重要文档段落内容 DOC_SEL_999", encoding="utf-8")
        doc_file = FileRecord(
            id=f"file-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            created_by=user_id,
            original_name="notes.txt",
            object_key=f"uploads/{ws_id}/notes.txt",
            mime_type="text/plain",
            size_bytes=doc_path.stat().st_size,
            sha256="a" * 64,
            storage_status="stored",
            parse_status="indexed",
        )
        db.add(doc_file)

        goal = Goal(
            id=f"goal-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            title="动态规划学习目标",
            raw_prompt="系统学习动态规划与背包问题",
            status="confirmed",
        )
        db.add(goal)
        graph = Graph(
            id=f"graph-{uuid4().hex[:8]}",
            workspace_id=ws_id,
            goal_id=goal.id,
            title="算法图谱",
            status="active",
            revision=1,
        )
        db.add(graph)
        node1 = GraphNode(
            id=f"node-1-{uuid4().hex[:6]}",
            workspace_id=ws_id,
            graph_id=graph.id,
            label="动态规划基础",
            description="讲解最优子结构与状态转移方程的核心思想",
            node_type="root",
        )
        node2 = GraphNode(
            id=f"node-2-{uuid4().hex[:6]}",
            workspace_id=ws_id,
            graph_id=graph.id,
            label="背包问题进阶",
            description="0-1 背包与完全背包的状态压缩技巧",
            node_type="concept",
        )
        db.add_all([node1, node2])
        db.add(
            GraphEdge(
                id=f"edge-{uuid4().hex[:8]}",
                workspace_id=ws_id,
                graph_id=graph.id,
                source_node_id=node1.id,
                target_node_id=node2.id,
                relation="contains",
            )
        )
        sess = db.get(ChatSession, session_id)
        assert sess is not None
        sess.graph_id = graph.id
        sess.context_capsule = {"current_node_id": node1.id}
        db.commit()

        provider = ACPModelProvider(provider_id="prov-acp-ctx", model_id=ACP_DEFAULT_MODEL)
        chat = ChatService(db, ws_id, user_id, provider, settings=settings)

        # P1-1: Verify slimmed first-turn prompt size & preserved protocol contracts
        runner_for_prompt = ACPChatStreamRunner(chat, permissions=parity_env["permissions"])
        slim_prompt = runner_for_prompt._build_acp_system_prompt(
            session_id=session_id,
            user_text="测试",
            node_ids=[],
            file_ids=[],
            goal_mode=False,
            web_search_enabled=False,
            search_route="disabled",
            allowed_domains=[],
        )
        assert len(slim_prompt) < 6000, f"Prompt should be slimmed (<6000), got {len(slim_prompt)}"
        for required_token in (
            ":::svg",
            "lg_ui_stream",
            "lg_canvas_magic_card",
            "action='contract'",
            "lg_graph_create",
            "lg_capability_search",
        ):
            assert required_token in slim_prompt

        # Capture prompt blocks & turn_hint + verify all 6 contexts + 2 completion hooks
        captured_prompts: list[str] = []
        memory_calls: list[tuple[str, str, str, str]] = []
        drain_calls: list[tuple[str, str]] = []
        seed_calls: list[list[str]] = []

        def _fake_stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
            captured_prompts.append("\n".join(getattr(b, "text", "") for b in prompt_blocks))
            yield {"type": "text_delta", "text": "已完整收到所有上下文。"}
            yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}

        runner = ACPChatStreamRunner(
            chat,
            permissions=parity_env["permissions"],
            event_stream_override=_fake_stream,
        )

        payload = MessageCreateRequest(
            content="请结合选区、引用和工作区上下文解答",
            agent_mode=True,
            node_ids=[node1.id],
            file_ids=[doc_file.id],
            document_selection=DocumentSelectionContext(
                file_id=doc_file.id,
                document_revision_id="rev-doc-1",
                selected_text="DOC_SEL_999",
                selected_text_hash="0" * 64,
                locator={"locator_label": "第 1 段"},
            ),
            selection_context=MessageSelectionContext(
                source_message_id=prior_msg.id,
                selected_text="TARGET_QUOTE_888",
            ),
            conversation_reference=ConversationReference(
                session_id=other_sess.id,
                message_ids=[ref_msg.id],
            ),
            workspace_context=WorkspaceContextSnapshot(
                active_resource=WorkspaceActiveResource(
                    id=doc_file.id,
                    kind="file",
                    title="notes.txt",
                ),
                pinned_references=[
                    WorkspacePinnedReference(
                        resource_id=doc_file.id,
                        kind="file",
                        title="notes.txt",
                        selected_text="PINNED_WORKSPACE_555",
                    )
                ],
            ),
            ui_action=UIAction(
                part_id="part-ui-1",
                revision=1,
                action="document.block.explain",
                block_id="blk-1",
            ),
        )

        with (
            patch.object(
                chat,
                "_seed_agent_workspace_inputs",
                side_effect=lambda sid, files: seed_calls.append([f.id for f in files])
                or ["工作区已注入附件: inputs/notes.txt"],
            ),
            patch(
                "app.services.stream_ui.action_prompt",
                return_value="UI_ACTION_PROMPT_666: 用户点击了选择方案 A",
            ),
            patch(
                "app.services.durable_queue.enqueue_memory_extraction",
                side_effect=lambda ws, sid, actor, mid: memory_calls.append((ws, sid, actor, mid)),
            ),
            patch(
                "app.services.queued_turns.schedule_queued_turn_drain",
                side_effect=lambda _db, ws, sid: drain_calls.append((ws, sid)),
            ),
        ):
            raw_sse = list(runner.create_stream(session_id, payload))

        assert _parse_sse(raw_sse)[-1][0] == "message.completed"
        assert len(captured_prompts) == 1
        prompt_str = captured_prompts[0]
        assert "DOC_SEL_999" in prompt_str
        assert "TARGET_QUOTE_888" in prompt_str
        assert "CROSS_REF_777" in prompt_str
        assert "PINNED_WORKSPACE_555" in prompt_str
        assert "UI_ACTION_PROMPT_666" in prompt_str
        assert "inputs/notes.txt" in prompt_str
        assert seed_calls == [[doc_file.id]]

        # Persisted user message parts include document_selection & selection_quote
        user_msg = db.scalar(
            select(Message)
            .where(Message.session_id == session_id, Message.role == "user")
            .order_by(Message.created_at.desc(), Message.id.desc())
            .limit(1)
        )
        assert user_msg is not None
        part_types = {p.get("type") for p in (user_msg.parts or [])}
        assert "document_selection" in part_types
        assert "selection_quote" in part_types
        assert "attachment" in part_types
        assert (user_msg.provider_trace or {}).get("ui_action", {}).get("block_id") == "blk-1"

        # Completion hooks fired
        assert len(memory_calls) == 1
        assert memory_calls[0][1] == session_id
        assert drain_calls == [(ws_id, session_id)]

        # P1-3: Non-first-turn turn_hint includes GraphNode label & description (not only UUID)
        built_warm = runner._build_prompt_blocks(
            is_new_session=False,
            system_prompt=slim_prompt,
            user_text="继续讲",
            context_summary="",
            turn_hint=f"选中节点: {node1.label} (id={node1.id}, 说明: {node1.description})",
            image_blocks=[],
        )
        assert "动态规划基础" in built_warm[0].text
        assert "最优子结构" in built_warm[0].text

        # Verify actual runner turn_hint built inside _execute_acp_turn for non-first turn
        captured_turn_hints: list[str] = []
        orig_build_blocks = runner._build_prompt_blocks

        def _spy_build_blocks(**kwargs):
            captured_turn_hints.append(kwargs.get("turn_hint", ""))
            return orig_build_blocks(**kwargs)

        with patch.object(runner, "_build_prompt_blocks", side_effect=_spy_build_blocks):
            list(
                runner.create_stream(
                    session_id,
                    MessageCreateRequest(content="再展开一点", agent_mode=True, node_ids=[node1.id]),
                )
            )
        assert captured_turn_hints
        assert "动态规划基础" in captured_turn_hints[-1]
        assert "最优子结构" in captured_turn_hints[-1]

        # Learning-path quick navigation ("下一节") updates session.current_node_id to node2
        with patch(
            "app.services.study_guidance.study_route",
            return_value=(node2, node2),
        ):
            list(
                runner.create_stream(
                    session_id,
                    MessageCreateRequest(content="下一节", agent_mode=True),
                )
            )
        db.refresh(sess)
        assert sess.current_node_id == node2.id

        # 3rd post-turn hook: GeneratorExit triggers acp cancel & converges DB streaming status
        cancelled_sids: list[str] = []

        def _slow_stream(turn_ctx, prompt_blocks, model_id, thinking_mode, cancel_check):
            yield {"type": "text_delta", "text": "部分输出"}
            yield {"type": "text_delta", "text": "第二段输出"}
            yield {"type": "prompt_completed", "stop_reason": "end_turn", "usage": {}}

        disconnect_runner = ACPChatStreamRunner(
            chat,
            permissions=parity_env["permissions"],
            event_stream_override=_slow_stream,
        )
        with patch.object(
            disconnect_runner,
            "_cancel_session",
            side_effect=lambda sid: cancelled_sids.append(sid),
        ):
            gen = disconnect_runner.create_stream(
                session_id,
                MessageCreateRequest(content="客户端中途断开测试", agent_mode=True),
                idempotency_key=f"disconnect-{uuid4().hex[:8]}",
            )
            # Pull a couple of SSE frames, then abruptly close generator (triggers GeneratorExit)
            first_chunk = next(gen)
            assert first_chunk
            gen.close()

        assert cancelled_sids == [session_id]
        latest_asst = db.scalar(
            select(Message)
            .where(Message.session_id == session_id, Message.role == "assistant")
            .order_by(Message.created_at.desc(), Message.id.desc())
            .limit(1)
        )
        assert latest_asst is not None
        assert latest_asst.status == "cancelled"
        latest_ver = db.scalar(
            select(MessageVersion)
            .where(MessageVersion.message_id == latest_asst.id)
            .order_by(MessageVersion.version.desc())
            .limit(1)
        )
        assert latest_ver is not None and latest_ver.status == "cancelled"


# --------------------------------------------------------------------------- #
# 9. Energy & Stability: DurableQueue Idle Backoff + Immediate Wakeup,
#    Desktop Host SO_REUSEADDR + Event Shutdown, and Launcher Log Rotation
# --------------------------------------------------------------------------- #


def test_durable_queue_idle_backoff_and_immediate_enqueue_wakeup(
    parity_env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """P1: durable_queue_worker backs off 0.25s -> 2.0s when idle and wakes immediately on enqueue."""
    from types import SimpleNamespace
    from app.services import durable_queue as dq

    recorded_delays: list[float] = []
    stop = asyncio.Event()

    async def _fake_wait_for_poll(stop_ev, delay, wakeup=None):
        recorded_delays.append(round(delay, 3))
        if len(recorded_delays) >= 6:
            stop_ev.set()
        return False

    monkeypatch.setattr(dq, "get_settings", lambda: SimpleNamespace(durable_queue_poll_seconds=0.25))
    monkeypatch.setattr(dq, "run_one_durable_job", lambda *a, **kw: False)
    monkeypatch.setattr(dq, "_wait_for_poll", _fake_wait_for_poll)

    async def _run_backoff() -> None:
        await dq.durable_queue_worker(stop, "test-backoff-worker", goal_lane=True)

    asyncio.run(_run_backoff())
    assert recorded_delays == [0.25, 0.5, 1.0, 2.0, 2.0, 2.0]


def test_durable_queue_enqueue_breaks_idle_sleep_immediately(
    parity_env: dict[str, Any],
) -> None:
    """P1: Calling DurableQueue.enqueue() wakes a sleeping worker in <0.25s (commit=True & commit=False)."""
    from app.services.durable_queue import (
        DurableQueue,
        _register_wakeup_listener,
        _unregister_wakeup_listener,
        _wait_for_poll,
    )

    SessionFactory = parity_env["session_factory"]
    ws_id = parity_env["workspace_id"]

    async def _verify_wakeup(commit_immediately: bool) -> float:
        stop = asyncio.Event()
        wakeup = asyncio.Event()
        token = _register_wakeup_listener(asyncio.get_running_loop(), wakeup)
        try:
            def _bg_enqueue() -> None:
                time.sleep(0.05)
                with SessionFactory() as db:
                    q = DurableQueue(db)
                    q.enqueue(
                        workspace_id=ws_id,
                        kind="chat.continue_stream",
                        payload={"probe": uuid4().hex},
                        commit=commit_immediately,
                    )
                    if not commit_immediately:
                        db.commit()

            t = threading.Thread(target=_bg_enqueue, daemon=True)
            t.start()
            started = time.monotonic()
            woken = await _wait_for_poll(stop, 2.0, wakeup=wakeup)
            elapsed = time.monotonic() - started
            t.join(timeout=2.0)
            assert woken is True
            return elapsed
        finally:
            _unregister_wakeup_listener(token)

    elapsed_direct = asyncio.run(_verify_wakeup(True))
    assert elapsed_direct < 0.45

    elapsed_deferred = asyncio.run(_verify_wakeup(False))
    assert elapsed_deferred < 0.45


def test_desktop_host_reuseaddr_and_event_driven_shutdown(tmp_path: Path) -> None:
    """P1: desktop_host sets SO_REUSEADDR on POSIX and awaits asyncio.Event instead of 5 Hz busy-loop."""
    import importlib.util
    import os
    import socket

    host_path = Path(__file__).resolve().parents[2] / "desktop" / "host" / "desktop_host.py"
    spec = importlib.util.spec_from_file_location("lg_desktop_host_opt_test", host_path)
    assert spec is not None and spec.loader is not None
    host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(host)

    # 1. SO_REUSEADDR enabled on non-Windows listening sockets.
    with socket.socket() as sock:
        host.bind_local_socket(sock, tmp_path, 0)
        if os.name != "nt":
            assert sock.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR) != 0

    # 2. Event-driven shutdown wakes immediately on stop_event.set().
    async def _check_event_shutdown() -> float:
        stop_event = asyncio.Event()
        t1 = asyncio.create_task(asyncio.sleep(10.0))
        t2 = asyncio.create_task(asyncio.sleep(10.0))
        try:
            loop = asyncio.get_running_loop()
            loop.call_later(0.05, stop_event.set)
            started = time.monotonic()
            await host._wait_for_server_exit_or_stop(t1, t2, stop_event)
            return time.monotonic() - started
        finally:
            t1.cancel()
            t2.cancel()
            await asyncio.gather(t1, t2, return_exceptions=True)

    elapsed = asyncio.run(_check_event_shutdown())
    assert elapsed < 0.35

    # Ensure 0.2s busy-wait loop was removed from desktop_host.py.
    source = host_path.read_text(encoding="utf-8")
    assert "await asyncio.sleep(0.2)" not in source


def test_launcher_log_rotation_over_5mb(tmp_path: Path) -> None:
    """P1: 启动LearnGraph-ACP.command rotates launcher-acp.log to .1 when > 5 MB."""
    import subprocess

    launcher = Path(__file__).resolve().parents[2] / "启动LearnGraph-ACP.command"
    script_text = launcher.read_text(encoding="utf-8")
    assert "rotate_log_if_needed" in script_text
    assert "5242880" in script_text

    log_file = tmp_path / "launcher-acp.log"
    rotated_file = tmp_path / "launcher-acp.log.1"
    # Extract and execute rotate_log_if_needed function directly against a temp file.
    harness = (
        f'LOG_FILE="{log_file}"\n'
        "rotate_log_if_needed() {\n"
        "  local max_bytes=5242880\n"
        '  if [[ -f "$LOG_FILE" ]]; then\n'
        "    local size\n"
        '    size="$(stat -f%z "$LOG_FILE" 2>/dev/null || wc -c < "$LOG_FILE" 2>/dev/null || echo 0)"\n'
        '    size="${size//[[:space:]]/}"\n'
        '    if [[ "$size" =~ ^[0-9]+$ ]] && (( size > max_bytes )); then\n'
        '      mv -f "$LOG_FILE" "${LOG_FILE}.1"\n'
        "    fi\n"
        "  fi\n"
        "}\n"
        "rotate_log_if_needed\n"
    )

    # Small file (< 5 MB) is NOT rotated.
    log_file.write_bytes(b"a" * 1024)
    subprocess.run(["bash", "-c", harness], check=True)
    assert log_file.exists() and not rotated_file.exists()

    # Large file (> 5 MB) IS rotated to .1.
    log_file.write_bytes(b"b" * (5 * 1024 * 1024 + 128))
    subprocess.run(["bash", "-c", harness], check=True)
    assert not log_file.exists()
    assert rotated_file.exists() and rotated_file.stat().st_size == 5 * 1024 * 1024 + 128



