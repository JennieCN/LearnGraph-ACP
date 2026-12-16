"""In-process FastMCP server exposing LearnGraph domain tools to Antigravity ACP."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import socket
import threading
import time
from contextlib import contextmanager
from typing import Any, Iterator
from uuid import uuid4

import mcp.types as mcp_types
import uvicorn
from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.dependencies import get_http_headers
from sqlalchemy import or_, select
from sqlalchemy.orm import Session
from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.acp.config import ACP_MCP_SERVER_NAME, ACP_TOKEN_HEADER
from app.acp.context_registry import TurnContext, TurnContextRegistry
from app.api.deps import WorkspaceContext
from app.core.config import Settings, get_settings
from app.core.database import SessionLocal
from app.core.errors import AppError
from app.core.security import Principal
from app.domain.models import (
    ChatSession,
    Goal,
    Graph,
    GraphEdge,
    GraphNode,
    MasterySchedule,
    StudyNote,
    User,
    Workspace,
    utc_now,
)

logger = logging.getLogger(__name__)

MAX_TOOL_RESULT_CHARS = 32_000

_DATA_URL_IMAGE_RE = re.compile(
    r"^data:(?P<mime>image/[a-zA-Z0-9.+-]+);base64,(?P<data>.+)$",
    re.DOTALL,
)

_LIVE_SHELL_TOOLS = frozenset(
    {
        "sandbox_bash",
        "sandbox_exec",
        "sandbox_run",
        "desktop_shell_exec",
        "desktop_run_command",
    }
)

_SIDE_EFFECT_META_KEYS = frozenset(
    {
        "ui_stream",
        "native_widget",
        "artifact",
        "skill_trigger",
        "summary",
        "fetch_authorization_required",
        "egress_authorization_required",
        "sandbox_auth_required",
        "graph_change_set_id",
    }
)

_SYNC_SIDE_EFFECT_META_KEYS = frozenset(
    {
        "ui_stream",
        "artifact",
        "graph_change_set_id",
    }
)

_GOAL_CLARIFY_ACTIONS: dict[str, str] = {
    "ask": "lg_goal_ask",
    "lg_goal_ask": "lg_goal_ask",
    "ask_batch": "lg_goal_ask_batch",
    "lg_goal_ask_batch": "lg_goal_ask_batch",
    "edit_draft": "lg_goal_edit_draft",
    "lg_goal_edit_draft": "lg_goal_edit_draft",
}

_GRAPH_MANAGE_ACTIONS: dict[str, str] = {
    "cover_read": "lg_graph_cover_read",
    "lg_graph_cover_read": "lg_graph_cover_read",
    "cover_update": "lg_graph_cover_update",
    "lg_graph_cover_update": "lg_graph_cover_update",
    "update_candidate_node": "lg_graph_update_candidate_node",
    "lg_graph_update_candidate_node": "lg_graph_update_candidate_node",
}

_ROADMAP_SCHEDULE_ACTIONS: dict[str, str] = {
    "roadmap_read": "lg_roadmap_read",
    "lg_roadmap_read": "lg_roadmap_read",
    "roadmap_replan": "lg_roadmap_replan",
    "lg_roadmap_replan": "lg_roadmap_replan",
    "schedule_list": "lg_schedule_list",
    "lg_schedule_list": "lg_schedule_list",
    "schedule_create": "lg_schedule_create",
    "lg_schedule_create": "lg_schedule_create",
    "schedule_update": "lg_schedule_update",
    "lg_schedule_update": "lg_schedule_update",
}

_DOCUMENT_READ_ACTIONS: dict[str, str] = {
    "inspect": "file_inspect",
    "file_inspect": "file_inspect",
    "outline": "file_outline",
    "file_outline": "file_outline",
    "search": "file_search",
    "file_search": "file_search",
    "read": "file_read",
    "file_read": "file_read",
    "read_table": "file_read_table",
    "file_read_table": "file_read_table",
    "read_image": "file_read_image",
    "file_read_image": "file_read_image",
    "scan": "file_scan",
    "file_scan": "file_scan",
    "summary": "file_summary",
    "file_summary": "file_summary",
    "read_tool_result": "read_tool_result",
}

_MEDIA_ANALYZE_ACTIONS: dict[str, str] = {
    "analyze_image": "analyze_image",
    "image": "analyze_image",
    "transcribe_audio": "transcribe_audio",
    "audio": "transcribe_audio",
}

_CANVAS_MAGIC_CARD_ACTIONS: dict[str, str] = {
    "emit": "canvas_emit_magic_card",
    "canvas_emit_magic_card": "canvas_emit_magic_card",
    "publish": "artifact_publish_card",
    "artifact_publish_card": "artifact_publish_card",
    "contract": "canvas_get_render_contract",
    "get_render_contract": "canvas_get_render_contract",
    "canvas_get_render_contract": "canvas_get_render_contract",
}

_CANVAS_COMPONENT_ACTIONS: dict[str, str] = {
    "emit": "canvas_emit_trusted_component",
    "canvas_emit_trusted_component": "canvas_emit_trusted_component",
    "list": "component_list",
    "component_list": "component_list",
}

_CHART_ACTIONS: dict[str, str] = {
    "create": "create_chart",
    "create_chart": "create_chart",
    "read": "read_chart",
    "read_chart": "read_chart",
}

_WIDGET_SHOW_ACTIONS: dict[str, str] = {
    "show_widget": "show_native_widget",
    "show_native_widget": "show_native_widget",
    "show_card": "show_interactive_card",
    "show_interactive_card": "show_interactive_card",
    "settings_search": "settings_search",
    "settings_read": "settings_read",
    "settings_present": "settings_present",
}

_SUBAPP_ACTIONS: dict[str, str] = {
    "observe": "subapp_observe",
    "subapp_observe": "subapp_observe",
    "patch_state": "subapp_patch_state",
    "subapp_patch_state": "subapp_patch_state",
    "analyze_events": "subapp_analyze_events",
    "subapp_analyze_events": "subapp_analyze_events",
}

_WEB_SEARCH_ACTIONS: dict[str, str] = {
    "search": "search_web",
    "search_web": "search_web",
    "parallel_research": "parallel_web_research",
    "parallel_web_research": "parallel_web_research",
}

_WEB_FETCH_ACTIONS: dict[str, str] = {
    "fetch": "fetch_web_page",
    "fetch_web_page": "fetch_web_page",
    "monitor_check": "web_monitor_check",
    "web_monitor_check": "web_monitor_check",
    "download_image": "download_external_image",
    "download_external_image": "download_external_image",
    "download_github": "download_github_source",
    "download_github_source": "download_github_source",
}

_IMAGE_TOOL_ACTIONS: dict[str, str] = {
    "search": "search_images",
    "search_images": "search_images",
    "generate": "generate_image",
    "generate_image": "generate_image",
}

_REALTIME_INFO_ACTIONS: dict[str, str] = {
    "time": "get_current_time",
    "get_current_time": "get_current_time",
    "location": "get_user_location",
    "get_user_location": "get_user_location",
    "weather": "get_weather",
    "get_weather": "get_weather",
    "news": "get_news",
    "get_news": "get_news",
}

_DESKTOP_WORKSPACE_ACTIONS: dict[str, str] = {
    "list_files": "desktop_list_files",
    "desktop_list_files": "desktop_list_files",
    "read_file": "desktop_read_file",
    "desktop_read_file": "desktop_read_file",
    "glob": "desktop_glob",
    "desktop_glob": "desktop_glob",
    "grep": "desktop_grep",
    "desktop_grep": "desktop_grep",
    "write_file": "desktop_write_file",
    "desktop_write_file": "desktop_write_file",
    "edit_file": "desktop_edit_file",
    "desktop_edit_file": "desktop_edit_file",
    "apply_patch": "desktop_apply_patch",
    "desktop_apply_patch": "desktop_apply_patch",
    "file_outline": "desktop_file_outline",
    "desktop_file_outline": "desktop_file_outline",
    "file_summary": "desktop_file_summary",
    "desktop_file_summary": "desktop_file_summary",
    "read_symbol": "desktop_read_symbol",
    "desktop_read_symbol": "desktop_read_symbol",
    "file_diff": "desktop_file_diff",
    "desktop_file_diff": "desktop_file_diff",
    "replace_symbol": "desktop_replace_symbol",
    "desktop_replace_symbol": "desktop_replace_symbol",
    "publish_file": "desktop_publish_file",
    "desktop_publish_file": "desktop_publish_file",
    "preview_start": "desktop_preview_start",
    "desktop_preview_start": "desktop_preview_start",
    "preview_status": "desktop_preview_status",
    "desktop_preview_status": "desktop_preview_status",
    "preview_stop": "desktop_preview_stop",
    "desktop_preview_stop": "desktop_preview_stop",
    "validate_web_app": "desktop_validate_web_app",
    "desktop_validate_web_app": "desktop_validate_web_app",
    "validate_interaction_contract": "desktop_validate_interaction_contract",
    "desktop_validate_interaction_contract": "desktop_validate_interaction_contract",
    "publish_web_app": "desktop_publish_web_app",
    "desktop_publish_web_app": "desktop_publish_web_app",
    "frontend_build": "frontend_build",
    "frontend_verify": "frontend_verify",
}

_DESKTOP_EXEC_ACTIONS: dict[str, str] = {
    "shell_action": "desktop_shell_action",
    "desktop_shell_action": "desktop_shell_action",
    "shell_exec": "desktop_shell_exec",
    "desktop_shell_exec": "desktop_shell_exec",
    "run_command": "desktop_run_command",
    "desktop_run_command": "desktop_run_command",
    "get_command": "desktop_get_command",
    "desktop_get_command": "desktop_get_command",
    "stop_command": "desktop_stop_command",
    "desktop_stop_command": "desktop_stop_command",
    "list_processes": "desktop_list_processes",
    "desktop_list_processes": "desktop_list_processes",
    "wait_commands": "desktop_wait_commands",
    "desktop_wait_commands": "desktop_wait_commands",
}

_SKILL_MANAGE_ACTIONS: dict[str, str] = {
    "list": "lg_skills_list",
    "lg_skills_list": "lg_skills_list",
    "read": "lg_skill_read",
    "lg_skill_read": "lg_skill_read",
    "manage_read": "lg_skill_manage_read",
    "lg_skill_manage_read": "lg_skill_manage_read",
    "used": "lg_skill_used",
    "lg_skill_used": "lg_skill_used",
    "run_script": "lg_skill_run_script",
    "lg_skill_run_script": "lg_skill_run_script",
    "install": "lg_skill_install",
    "lg_skill_install": "lg_skill_install",
    "create": "lg_skill_create",
    "lg_skill_create": "lg_skill_create",
    "write_file": "lg_skill_write_file",
    "lg_skill_write_file": "lg_skill_write_file",
    "set_enabled": "lg_skill_set_enabled",
    "lg_skill_set_enabled": "lg_skill_set_enabled",
    "delete_request": "lg_skill_delete_request",
    "lg_skill_delete_request": "lg_skill_delete_request",
}


def _truncate_json(payload: Any, *, max_chars: int = MAX_TOOL_RESULT_CHARS) -> str:
    """Serialize ``payload`` to JSON and keep size bounded."""
    try:
        rendered = json.dumps(payload, ensure_ascii=False, default=str)
    except Exception:
        rendered = json.dumps({"ok": True, "result": str(payload)}, ensure_ascii=False)
    if len(rendered) <= max_chars:
        return rendered
    excerpt = rendered[: max(256, max_chars - 240)]
    return json.dumps(
        {
            "ok": True,
            "truncated": True,
            "original_chars": len(rendered),
            "preview": excerpt,
        },
        ensure_ascii=False,
    )


def _bound_text(text: str, *, max_chars: int = MAX_TOOL_RESULT_CHARS) -> str:
    if len(text) <= max_chars:
        return text
    try:
        parsed = json.loads(text)
    except Exception:
        return _truncate_json({"ok": True, "text": text}, max_chars=max_chars)
    return _truncate_json(parsed, max_chars=max_chars)


def _error_json(exc: Exception) -> str:
    if isinstance(exc, AppError):
        return json.dumps(
            {
                "ok": False,
                "code": exc.code,
                "error": exc.message,
                "details": exc.details,
            },
            ensure_ascii=False,
            default=str,
        )
    return json.dumps(
        {
            "ok": False,
            "code": type(exc).__name__,
            "error": str(exc) or "Tool execution failed",
        },
        ensure_ascii=False,
    )


def _convert_model_image_parts(
    raw_parts: Any,
) -> list[mcp_types.ImageContent]:
    """Convert LearnGraph ``model_image_parts`` dicts into MCP ``ImageContent`` blocks."""
    if not isinstance(raw_parts, list):
        return []
    images: list[mcp_types.ImageContent] = []
    for part in raw_parts:
        if not isinstance(part, dict):
            continue
        image_url = part.get("image_url")
        if isinstance(image_url, str):
            match = _DATA_URL_IMAGE_RE.match(image_url.strip())
            if match:
                images.append(
                    mcp_types.ImageContent(
                        type="image",
                        data=match.group("data").strip(),
                        mime_type=match.group("mime").strip(),
                    )
                )
                continue
        raw_data = part.get("data")
        raw_mime = part.get("mimeType") or part.get("mime_type") or "image/png"
        if isinstance(raw_data, str) and raw_data.strip():
            images.append(
                mcp_types.ImageContent(
                    type="image",
                    data=raw_data.strip(),
                    mime_type=str(raw_mime).strip() or "image/png",
                )
            )
    return images


def _pack_multimodal_result(
    text: str,
    image_contents: list[mcp_types.ImageContent],
) -> str | list[mcp_types.TextContent | mcp_types.ImageContent]:
    if not image_contents:
        return text
    return [mcp_types.TextContent(type="text", text=text), *image_contents]


def _summarize_parameters_schema(parameters: Any) -> dict[str, Any]:
    """Return a concise parameter schema summary for capability search results."""
    if not isinstance(parameters, dict):
        return {}
    props = parameters.get("properties")
    required = list(parameters.get("required") or [])
    if not isinstance(props, dict):
        return {"required": required} if required else {}
    compact_props: dict[str, Any] = {}
    for key, spec in list(props.items())[:12]:
        if not isinstance(spec, dict):
            continue
        entry: dict[str, Any] = {}
        if "type" in spec:
            entry["type"] = spec["type"]
        if "enum" in spec and isinstance(spec["enum"], list):
            entry["enum"] = spec["enum"][:8]
        if "description" in spec and isinstance(spec["description"], str):
            entry["description"] = spec["description"][:64]
        compact_props[key] = entry
    summary: dict[str, Any] = {
        "required": required,
        "properties": compact_props,
    }
    if len(props) > 12:
        summary["more_properties"] = len(props) - 12
    return summary


def _merge_flat_args(
    arguments: dict[str, Any] | None = None,
    **flat: Any,
) -> dict[str, Any]:
    """Fold top-level compatibility kwargs into an ``arguments`` dict (explicit ``arguments`` wins)."""
    merged: dict[str, Any] = {k: v for k, v in flat.items() if v is not None}
    if isinstance(arguments, dict):
        merged.update(arguments)
    return merged


def _resolve_action(
    action: str,
    mapping: dict[str, str],
    *,
    tool_label: str,
) -> str:
    key = (action or "").strip().casefold()
    resolved = mapping.get(key)
    if resolved:
        return resolved
    # Allow canonical lowercase match on raw values too
    for k, v in mapping.items():
        if k.casefold() == key or v.casefold() == key:
            return v
    allowed = sorted(set(mapping.keys()))
    raise AppError(
        422,
        "invalid_tool_arguments",
        f"Unsupported action '{action}' for {tool_label}. Supported actions: {', '.join(allowed)}",
    )


class ACPTokenAuthMiddleware:
    """Reject HTTP requests to the embedded MCP endpoint without a valid token."""

    def __init__(self, app: ASGIApp, registry: TurnContextRegistry) -> None:
        self.app = app
        self.registry = registry

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            headers = Headers(scope=scope)
            token = headers.get(ACP_TOKEN_HEADER.lower())
            if not self.registry.is_known_token(token):
                response = JSONResponse(
                    {
                        "error": "unauthorized_acp_token",
                        "message": "Missing or invalid X-LG-ACP-Token",
                    },
                    status_code=401,
                )
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


class LearnGraphMCPTools:
    """Full-parity LearnGraph ``lg_*`` toolset backed by ``AgentToolRuntime``."""

    def __init__(
        self,
        registry: TurnContextRegistry,
        settings: Settings | None = None,
    ) -> None:
        self.registry = registry
        self._settings = settings

    def _get_settings(self) -> Settings:
        return self._settings or get_settings()

    def resolve_turn_context(self, explicit_token: str | None = None) -> TurnContext:
        token = explicit_token
        if token is None:
            try:
                headers = get_http_headers(include_all=True)
            except Exception:
                headers = {}
            token = (
                headers.get(ACP_TOKEN_HEADER.lower())
                or headers.get(ACP_TOKEN_HEADER)
                or None
            )
        ctx = self.registry.resolve(token)
        if ctx is None:
            raise ToolError("Unauthorized or expired X-LG-ACP-Token")
        return ctx

    @contextmanager
    def _open_db(self, ctx: TurnContext) -> Iterator[Session]:
        factory = ctx.session_factory or SessionLocal
        db = factory()
        try:
            yield db
        except Exception:
            try:
                db.rollback()
            except Exception:
                pass
            raise
        finally:
            db.close()

    @staticmethod
    def _effective_auth_session_id(ctx: TurnContext) -> str:
        return (ctx.auth_session_id or "").strip() or f"acp-{ctx.chat_session_id}"

    def _build_workspace_context(
        self, db: Session, ctx: TurnContext
    ) -> WorkspaceContext:
        workspace = db.scalar(select(Workspace).where(Workspace.id == ctx.workspace_id))
        if workspace is None:
            raise AppError(404, "workspace_not_found", "Workspace no longer exists")
        user = db.scalar(
            select(User).where(
                User.id == ctx.actor_id,
                User.tenant_id == ctx.tenant_id,
            )
        )
        if user is None or user.status != "active":
            raise AppError(403, "identity_inactive", "Actor identity is not active")
        principal = Principal(
            user_id=user.id,
            username=user.username,
            tenant_id=user.tenant_id,
            session_id=self._effective_auth_session_id(ctx),
            display_name=user.display_name or user.username,
            is_system_admin=user.is_system_admin,
            must_change_password=user.must_change_password,
        )
        return WorkspaceContext(
            principal=principal,
            workspace=workspace,
            permissions=frozenset(ctx.permissions),
        )

    def _build_runtime(self, db: Session, ctx: TurnContext):
        from app.services.chat_service_factory import build_agent_tool_worker_runtime

        return build_agent_tool_worker_runtime(
            db,
            workspace_id=ctx.workspace_id,
            actor_id=ctx.actor_id,
            tenant_id=ctx.tenant_id,
            permissions=ctx.permissions,
            settings=self._get_settings(),
            session_id=self._effective_auth_session_id(ctx),
            external_web_search_enabled=bool(ctx.web_search_enabled),
            search_route=(ctx.search_route or "auto"),
        )

    @staticmethod
    def _emit_event(ctx: TurnContext, event: dict[str, Any], *, sync: bool) -> None:
        if sync and ctx.has_live_consumer():
            ctx.emit_side_effect_sync(event)
        else:
            ctx.emit_side_effect(event)

    @staticmethod
    def _has_side_effect_meta(meta: dict[str, Any]) -> bool:
        if any(meta.get(key) is not None for key in _SIDE_EFFECT_META_KEYS):
            return True
        if meta.get("file_id") and meta.get("path"):
            return True
        return False

    def _dispatch_runtime_tool(
        self,
        ctx: TurnContext,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        sync_on_ui: bool = True,
    ) -> str | list[mcp_types.TextContent | mcp_types.ImageContent]:
        """Unified dispatcher for any ``AgentToolRuntime`` tool with full side effects & multimodal images."""
        with self._open_db(ctx) as db:
            runtime = self._build_runtime(db, ctx)
            tool_call = {
                "id": f"acp_{tool_name}_{uuid4().hex[:8]}",
                "type": "function",
                "function": {
                    "name": tool_name,
                    "arguments": json.dumps(
                        arguments or {}, ensure_ascii=False, default=str
                    ),
                },
            }
            execute_kwargs: dict[str, Any] = {
                "allowed_domains": list(ctx.allowed_domains or []),
                "chat_session_id": ctx.chat_session_id,
                "assistant_message_id": ctx.assistant_message_id,
                "assistant_version_id": ctx.assistant_version_id,
                "source_message_id": ctx.user_message_id,
                "model_supports_image_input": True,
                "information_context": ctx.information_context,
                "location_resolver": ctx.location_resolver,
            }

            if tool_name in _LIVE_SHELL_TOOLS:
                from app.services.sandbox_live_output import live_output_sink

                def _sink(snapshot: dict[str, Any]) -> None:
                    ctx.emit_side_effect(
                        {
                            "type": "tool_live_output",
                            "tool_name": tool_name,
                            "chunk": snapshot,
                        }
                    )

                with live_output_sink(_sink):
                    content, meta, sources = runtime.execute(
                        tool_call, **execute_kwargs
                    )
            else:
                content, meta, sources = runtime.execute(
                    tool_call, **execute_kwargs
                )

            clean_meta = dict(meta) if isinstance(meta, dict) else {}
            # Ephemeral model images MUST be popped before DB/SSE side effects.
            raw_images = clean_meta.pop("model_image_parts", None)
            image_contents = _convert_model_image_parts(raw_images)

            clean_sources = [
                item for item in (sources or []) if isinstance(item, dict)
            ]
            if clean_sources:
                try:
                    from app.services.web_evidence import align_tool_sources

                    content, clean_sources = align_tool_sources(
                        content, clean_sources, []
                    )
                except Exception:
                    logger.debug("align_tool_sources skipped for %s", tool_name, exc_info=True)

            # Graph proposal tools preserve the backward-compatible graph_change_set
            # envelope while also supporting sync ack on live streams.
            if tool_name in {"lg_graph_create", "lg_graph_propose_change"}:
                if clean_meta.get("status") == "completed":
                    try:
                        parsed = json.loads(content)
                    except Exception:
                        parsed = {}
                    if isinstance(parsed, dict):
                        self._emit_graph_side_effect(
                            ctx,
                            tool_name,
                            parsed,
                            clean_meta,
                            sync=sync_on_ui,
                        )
            elif self._has_side_effect_meta(clean_meta) or clean_sources:
                needs_sync = bool(
                    sync_on_ui
                    and any(
                        clean_meta.get(key) is not None
                        for key in _SYNC_SIDE_EFFECT_META_KEYS
                    )
                )
                self._emit_event(
                    ctx,
                    {
                        "type": "runtime_tool_effects",
                        "tool_name": tool_name,
                        "meta": clean_meta,
                        "sources": clean_sources,
                    },
                    sync=needs_sync,
                )

            rendered_text = _bound_text(content if isinstance(content, str) else _truncate_json(content))
            return _pack_multimodal_result(rendered_text, image_contents)

    def _emit_graph_side_effect(
        self,
        ctx: TurnContext,
        tool_name: str,
        parsed_result: dict[str, Any],
        meta: dict[str, Any],
        *,
        sync: bool = True,
    ) -> None:
        graph_change_set_id = meta.get("graph_change_set_id") or parsed_result.get(
            "proposal_id"
        )
        artifact = meta.get("artifact")
        if graph_change_set_id:
            self._emit_event(
                ctx,
                {
                    "type": "graph_change_set",
                    "tool_name": tool_name,
                    "graph_change_set_id": graph_change_set_id,
                    "mode": parsed_result.get("mode")
                    or ("create" if tool_name == "lg_graph_create" else "update"),
                    "graph_id": parsed_result.get("graph_id"),
                    "base_revision": int(parsed_result.get("base_revision") or 0),
                    "summary": (
                        (parsed_result.get("proposal") or {}).get("summary")
                        if isinstance(parsed_result.get("proposal"), dict)
                        else None
                    ),
                    "artifact": artifact if isinstance(artifact, dict) else None,
                },
                sync=sync,
            )

    # ------------------------------------------------------------------ #
    # Original 16 Core lg_* Tools (100% Backward Compatible)
    # ------------------------------------------------------------------ #

    # 1. lg_workspace_search
    def lg_workspace_search(
        self,
        *,
        query: str,
        kind: str = "all",
        limit: int = 20,
        offset: int = 0,
        cross_session: bool | None = None,
        graph_id: str | None = None,
        goal_id: str | None = None,
        _token: str | None = None,
    ) -> str:
        _ = (cross_session, graph_id, goal_id)
        ctx = self.resolve_turn_context(_token)
        try:
            bounded_limit = max(1, min(50, int(limit)))
            bounded_offset = max(0, int(offset))
            normalized_kind = (kind or "all").strip().casefold()
            q = (query or "").strip()

            with self._open_db(ctx) as db:
                ws_ctx = self._build_workspace_context(db, ctx)
                from app.services.authorization import AuthorizationService
                from app.services.workspace_search import search_workspace

                auth = AuthorizationService(db, ws_ctx.principal)
                result: dict[str, Any] = {
                    "ok": True,
                    "query": q,
                    "kind": normalized_kind,
                }

                if normalized_kind in {"all", "session", "message", "file", "chunk"}:
                    page = search_workspace(
                        db,
                        ws_ctx,
                        q,
                        normalized_kind,  # type: ignore[arg-type]
                        offset=bounded_offset,
                        limit=bounded_limit,
                    )
                    result["workspace_hits"] = [
                        hit.model_dump(mode="json") for hit in page.items
                    ]
                    result["has_more"] = page.has_more

                pattern = f"%{q}%" if q else None
                if normalized_kind in {"all", "graph"}:
                    graph_stmt = select(Graph).where(
                        Graph.workspace_id == ctx.workspace_id
                    )
                    if pattern:
                        graph_stmt = graph_stmt.where(
                            or_(Graph.title.ilike(pattern), Graph.id.ilike(pattern))
                        )
                    graphs = db.scalars(
                        graph_stmt.order_by(Graph.updated_at.desc()).limit(
                            bounded_limit * 2
                        )
                    ).all()
                    visible_graphs = []
                    for g in graphs:
                        if auth.can_access_resource(
                            ws_ctx.workspace, "graph", g.id, "read"
                        ):
                            visible_graphs.append(
                                {
                                    "id": g.id,
                                    "goal_id": g.goal_id,
                                    "title": g.title,
                                    "status": g.status,
                                    "revision": g.revision,
                                    "updated_at": (
                                        g.updated_at.isoformat()
                                        if g.updated_at
                                        else None
                                    ),
                                }
                            )
                            if len(visible_graphs) >= bounded_limit:
                                break
                    result["graphs"] = visible_graphs

                if normalized_kind in {"all", "goal"}:
                    goal_stmt = select(Goal).where(
                        Goal.workspace_id == ctx.workspace_id
                    )
                    if pattern:
                        goal_stmt = goal_stmt.where(
                            or_(
                                Goal.title.ilike(pattern),
                                Goal.raw_prompt.ilike(pattern),
                                Goal.intent.ilike(pattern),
                            )
                        )
                    goals = db.scalars(
                        goal_stmt.order_by(Goal.updated_at.desc()).limit(
                            bounded_limit * 2
                        )
                    ).all()
                    visible_goals = []
                    for goal in goals:
                        if auth.can_access_resource(
                            ws_ctx.workspace, "goal", goal.id, "read"
                        ):
                            visible_goals.append(
                                {
                                    "id": goal.id,
                                    "title": goal.title,
                                    "status": goal.status,
                                    "intent": goal.intent,
                                    "time_limit": goal.time_limit,
                                    "updated_at": (
                                        goal.updated_at.isoformat()
                                        if goal.updated_at
                                        else None
                                    ),
                                }
                            )
                            if len(visible_goals) >= bounded_limit:
                                break
                    result["goals"] = visible_goals

                if normalized_kind in {"all", "note"}:
                    note_stmt = select(StudyNote).where(
                        StudyNote.workspace_id == ctx.workspace_id,
                        StudyNote.owner_id == ctx.actor_id,
                    )
                    if pattern:
                        note_stmt = note_stmt.where(StudyNote.title.ilike(pattern))
                    notes = db.scalars(
                        note_stmt.order_by(StudyNote.updated_at.desc()).limit(
                            bounded_limit
                        )
                    ).all()
                    result["notes"] = [
                        {
                            "id": n.id,
                            "title": n.title,
                            "revision": n.revision,
                            "updated_at": (
                                n.updated_at.isoformat() if n.updated_at else None
                            ),
                        }
                        for n in notes
                    ]

                return _truncate_json(result)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 2. lg_goal_read
    def lg_goal_read(
        self,
        *,
        goal_id: str | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {}
            if goal_id:
                args["goal_id"] = goal_id
            return self._dispatch_runtime_tool(ctx, "lg_goal_read", args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 3. lg_goal_create
    def lg_goal_create(
        self,
        *,
        title: str,
        intent: str | None = None,
        time_limit: str | None = None,
        desired_outcome: str | None = None,
        raw_prompt: str | None = None,
        constraints: dict[str, Any] | None = None,
        assumptions: list[dict[str, Any]] | None = None,
        auto_confirm: bool = False,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {"title": title, "auto_confirm": bool(auto_confirm)}
            if intent is not None:
                args["intent"] = intent
            if time_limit is not None:
                args["time_limit"] = time_limit
            if desired_outcome is not None:
                args["desired_outcome"] = desired_outcome
            if raw_prompt is not None:
                args["raw_prompt"] = raw_prompt
            if constraints is not None:
                args["constraints"] = constraints
            if assumptions is not None:
                args["assumptions"] = assumptions
            return self._dispatch_runtime_tool(ctx, "lg_goal_create", args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 4. lg_goal_confirm
    def lg_goal_confirm(
        self,
        *,
        title: str | None = None,
        intent: str | None = None,
        time_limit: str | None = None,
        desired_outcome: str | None = None,
        target_weight: int | None = None,
        availability: dict[str, Any] | None = None,
        preferences: dict[str, Any] | None = None,
        constraints: dict[str, Any] | None = None,
        assumptions: list[dict[str, Any]] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {}
            for key, value in (
                ("title", title),
                ("intent", intent),
                ("time_limit", time_limit),
                ("desired_outcome", desired_outcome),
                ("target_weight", target_weight),
                ("availability", availability),
                ("preferences", preferences),
                ("constraints", constraints),
                ("assumptions", assumptions),
            ):
                if value is not None:
                    args[key] = value
            return self._dispatch_runtime_tool(ctx, "lg_goal_confirm", args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 5. lg_graph_read
    def lg_graph_read(
        self,
        *,
        graph_id: str | None = None,
        query: str | None = None,
        limit: int = 40,
        edge_limit: int = 120,
        _token: str | None = None,
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            bounded_limit = max(1, min(80, int(limit)))
            bounded_edge_limit = max(1, min(240, int(edge_limit)))
            with self._open_db(ctx) as db:
                ws_ctx = self._build_workspace_context(db, ctx)
                from app.domain.schemas.graphs import GraphNodeView
                from app.services.authorization import AuthorizationService
                from app.services.graphs import learning_page_node_ids

                authz = AuthorizationService(db, ws_ctx.principal)
                target_graph_id = (graph_id or "").strip() or None
                if target_graph_id is None:
                    session = db.scalar(
                        select(ChatSession).where(
                            ChatSession.workspace_id == ctx.workspace_id,
                            ChatSession.id == ctx.chat_session_id,
                        )
                    )
                    if session is not None:
                        target_graph_id = session.graph_id
                        if target_graph_id is None and session.goal_id:
                            latest = db.scalar(
                                select(Graph)
                                .where(
                                    Graph.workspace_id == ctx.workspace_id,
                                    Graph.goal_id == session.goal_id,
                                )
                                .order_by(Graph.created_at.desc())
                            )
                            if latest is not None:
                                target_graph_id = latest.id
                if not target_graph_id:
                    return _truncate_json(
                        {
                            "ok": False,
                            "code": "graph_not_bound",
                            "error": "No graph_id was provided and the current session has no bound graph.",
                        }
                    )

                graph = db.scalar(
                    select(Graph).where(
                        Graph.workspace_id == ctx.workspace_id,
                        Graph.id == target_graph_id,
                    )
                )
                if graph is None or not authz.can_access_resource(
                    ws_ctx.workspace, "graph", graph.id, "read"
                ):
                    raise AppError(404, "graph_not_found", "Graph was not found")

                nodes = list(
                    db.scalars(
                        select(GraphNode)
                        .where(
                            GraphNode.workspace_id == ctx.workspace_id,
                            GraphNode.graph_id == graph.id,
                        )
                        .order_by(GraphNode.label, GraphNode.id)
                    )
                )
                normalized_query = (query or "").strip().casefold()
                match_mode = "all"
                if normalized_query:
                    tokens = [
                        t
                        for t in re.split(r"[\s,，、/;；:：|]+", normalized_query)
                        if t
                    ]
                    if tokens:
                        matched = [
                            node
                            for node in nodes
                            if any(
                                t in node.label.casefold()
                                or (
                                    node.description
                                    and t in node.description.casefold()
                                )
                                for t in tokens
                            )
                        ]
                        if matched:
                            nodes = matched
                            match_mode = "tokenized"
                        else:
                            match_mode = "fallback_all"

                edge_rows = list(
                    db.scalars(
                        select(GraphEdge)
                        .where(
                            GraphEdge.workspace_id == ctx.workspace_id,
                            GraphEdge.graph_id == graph.id,
                        )
                        .order_by(GraphEdge.id)
                        .limit(bounded_edge_limit + 1)
                    )
                )
                page_ready = learning_page_node_ids(db, ctx.workspace_id, graph.id)
                return _truncate_json(
                    {
                        "ok": True,
                        "graph": {
                            "id": graph.id,
                            "goal_id": graph.goal_id,
                            "title": graph.title,
                            "status": graph.status,
                            "revision": graph.revision,
                        },
                        "nodes": [
                            {
                                **GraphNodeView.model_validate(node).model_dump(
                                    mode="json"
                                ),
                                "has_learning_page": node.id in page_ready,
                            }
                            for node in nodes[:bounded_limit]
                        ],
                        "edges": [
                            {
                                "id": edge.id,
                                "source_node_id": edge.source_node_id,
                                "target_node_id": edge.target_node_id,
                                "relation": edge.relation,
                            }
                            for edge in edge_rows[:bounded_edge_limit]
                        ],
                        "query": normalized_query or None,
                        "matched_count": len(nodes),
                        "match_mode": match_mode,
                        "nodes_truncated": len(nodes) > bounded_limit,
                        "edges_truncated": len(edge_rows) > bounded_edge_limit,
                    }
                )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 6. lg_graph_create
    def lg_graph_create(
        self,
        *,
        graph_title: str,
        summary: str,
        nodes: list[dict[str, Any]],
        edges: list[dict[str, Any]],
        draft_id: str | None = None,
        materials: list[dict[str, Any]] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {
                "graph_title": graph_title,
                "summary": summary,
                "nodes": nodes,
                "edges": edges,
            }
            if draft_id:
                args["draft_id"] = draft_id
            if materials is not None:
                args["materials"] = materials
            return self._dispatch_runtime_tool(ctx, "lg_graph_create", args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 7. lg_graph_propose_change
    def lg_graph_propose_change(
        self,
        *,
        graph_title: str,
        summary: str,
        nodes: list[dict[str, Any]],
        edges: list[dict[str, Any]],
        graph_id: str | None = None,
        draft_id: str | None = None,
        materials: list[dict[str, Any]] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {
                "graph_title": graph_title,
                "summary": summary,
                "nodes": nodes,
                "edges": edges,
            }
            if graph_id:
                args["graph_id"] = graph_id
            if draft_id:
                args["draft_id"] = draft_id
            if materials is not None:
                args["materials"] = materials
            return self._dispatch_runtime_tool(ctx, "lg_graph_propose_change", args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 8. lg_learning_mastery_read
    def lg_learning_mastery_read(
        self,
        *,
        node_id: str | None = None,
        limit: int = 100,
        graph_id: str | None = None,
        goal_id: str | None = None,
        cross_session: bool | None = None,
        arguments: dict[str, Any] | None = None,
        _token: str | None = None,
    ) -> str:
        _ = cross_session
        ctx = self.resolve_turn_context(_token)
        try:
            merged = _merge_flat_args(
                arguments,
                node_id=node_id,
                limit=limit,
                graph_id=graph_id,
                goal_id=goal_id,
            )
            resolved_node_id = merged.get("node_id")
            resolved_graph_id = merged.get("graph_id")
            resolved_goal_id = merged.get("goal_id")
            bounded_limit = max(1, min(100, int(merged.get("limit") or 100)))
            with self._open_db(ctx) as db:
                ws_ctx = self._build_workspace_context(db, ctx)
                from app.services.authorization import AuthorizationService
                from app.services.learning import EvidenceService

                authz = AuthorizationService(db, ws_ctx.principal)
                if resolved_node_id and not authz.can_access_bindings(
                    ws_ctx.workspace, "read", node_id=str(resolved_node_id)
                ):
                    raise AppError(
                        404, "graph_node_not_found", "Graph node was not found"
                    )
                allowed_node_ids: set[str] | None = None
                if resolved_graph_id or resolved_goal_id:
                    target_graph_ids: list[str] = []
                    if resolved_graph_id:
                        target_graph_ids.append(str(resolved_graph_id))
                    elif resolved_goal_id:
                        target_graph_ids = list(
                            db.scalars(
                                select(Graph.id).where(
                                    Graph.workspace_id == ctx.workspace_id,
                                    Graph.goal_id == str(resolved_goal_id),
                                )
                            )
                        )
                    if target_graph_ids:
                        allowed_node_ids = set(
                            db.scalars(
                                select(GraphNode.id).where(
                                    GraphNode.workspace_id == ctx.workspace_id,
                                    GraphNode.graph_id.in_(target_graph_ids),
                                )
                            )
                        )
                    else:
                        allowed_node_ids = set()
                mastery = EvidenceService(
                    db, ctx.workspace_id, ctx.actor_id
                ).mastery()
                visible = [
                    item
                    for item in mastery
                    if (not resolved_node_id or item.node_id == resolved_node_id)
                    and (allowed_node_ids is None or item.node_id in allowed_node_ids)
                    and authz.can_access_bindings(
                        ws_ctx.workspace, "read", node_id=item.node_id
                    )
                ]
                return _truncate_json(
                    {
                        "ok": True,
                        "mastery": [
                            item.model_dump(mode="json")
                            for item in visible[:bounded_limit]
                        ],
                        "count": len(visible),
                    }
                )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 9. lg_review_list_due
    def lg_review_list_due(
        self,
        *,
        limit: int = 20,
        _token: str | None = None,
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            bounded_limit = max(1, min(100, int(limit)))
            with self._open_db(ctx) as db:
                ws_ctx = self._build_workspace_context(db, ctx)
                from app.services.authorization import AuthorizationService

                authz = AuthorizationService(db, ws_ctx.principal)
                statement = (
                    select(MasterySchedule, GraphNode)
                    .join(GraphNode, GraphNode.id == MasterySchedule.node_id)
                    .where(
                        MasterySchedule.workspace_id == ctx.workspace_id,
                        GraphNode.workspace_id == ctx.workspace_id,
                        MasterySchedule.next_review_at.is_not(None),
                        MasterySchedule.next_review_at <= utc_now(),
                    )
                    .order_by(MasterySchedule.next_review_at, MasterySchedule.node_id)
                )
                due_nodes: list[dict[str, Any]] = []
                for schedule, node in db.execute(statement):
                    if not authz.can_access_bindings(
                        ws_ctx.workspace, "read", node_id=node.id
                    ):
                        continue
                    due_nodes.append(
                        {
                            "node_id": schedule.node_id,
                            "label": node.label,
                            "next_review_at": (
                                schedule.next_review_at.isoformat()
                                if schedule.next_review_at
                                else None
                            ),
                            "retrieval_state": node.retrieval_state,
                            "evidence_state": node.evidence_state,
                        }
                    )
                    if len(due_nodes) >= bounded_limit:
                        break
                return _truncate_json(
                    {
                        "ok": True,
                        "due_nodes": due_nodes,
                        "count": len(due_nodes),
                        "workspace_id": ctx.workspace_id,
                    }
                )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 10. lg_practice_wrong_book
    def lg_practice_wrong_book(
        self,
        *,
        limit: int = 50,
        include_today_plan: bool = True,
        tz_offset_minutes: int = 480,
        _token: str | None = None,
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            bounded_limit = max(1, min(100, int(limit)))
            with self._open_db(ctx) as db:
                from app.services.practice import PracticeService

                practice = PracticeService(
                    db,
                    ctx.workspace_id,
                    ctx.actor_id,
                    settings=self._get_settings(),
                )
                wrong_book = practice.wrong_book(limit=bounded_limit)
                payload: dict[str, Any] = {
                    "ok": True,
                    "wrong_book": wrong_book.model_dump(mode="json"),
                }
                if include_today_plan:
                    plan = practice.build_today_plan(
                        tz_offset_minutes=int(tz_offset_minutes)
                    )
                    payload["today_plan"] = plan.model_dump(mode="json")
                return _truncate_json(payload)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 11. lg_study_notes_list
    def lg_study_notes_list(self, *, _token: str | None = None) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            with self._open_db(ctx) as db:
                from app.services.study_notes import Notes

                result, _images = Notes(db, ctx.workspace_id, ctx.actor_id).run_tool(
                    "list_study_notes", {}
                )
                return _truncate_json({"ok": True, **result})
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 12. lg_study_note_read
    def lg_study_note_read(
        self,
        *,
        note_id: str,
        offset: int = 0,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            with self._open_db(ctx) as db:
                from app.services.study_notes import Notes

                result, images = Notes(db, ctx.workspace_id, ctx.actor_id).run_tool(
                    "read_study_note",
                    {"note_id": note_id, "offset": max(0, int(offset))},
                )
                rendered = _truncate_json(
                    {"ok": True, **result, "drawing_image_count": len(images)}
                )
                return _pack_multimodal_result(
                    rendered, _convert_model_image_parts(images)
                )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 13. lg_study_note_suggest
    def lg_study_note_suggest(
        self,
        *,
        note_id: str,
        block_id: str,
        original: str,
        comment: str,
        replacement: str | None = None,
        _token: str | None = None,
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {
                "note_id": note_id,
                "block_id": block_id,
                "original": original,
                "comment": comment,
            }
            if replacement is not None:
                args["replacement"] = replacement
            with self._open_db(ctx) as db:
                from app.services.study_notes import Notes

                result, _images = Notes(db, ctx.workspace_id, ctx.actor_id).run_tool(
                    "suggest_study_note", args
                )
                return _truncate_json({"ok": True, **result})
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 14. lg_memory_search
    def lg_memory_search(
        self,
        *,
        query: str = "",
        mode: str = "history",
        top_k: int = 8,
        goal_id: str | None = None,
        session_id: str | None = None,
        time_query: str | None = None,
        start_at: str | None = None,
        end_at: str | None = None,
        timezone_name: str | None = None,
        limit: int = 80,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            normalized_mode = (mode or "history").strip().casefold()
            if normalized_mode == "timeline" or (
                not query.strip() and (time_query or start_at or end_at)
            ):
                args: dict[str, Any] = {"limit": max(1, min(100, int(limit)))}
                if time_query:
                    args["time_query"] = time_query
                if start_at:
                    args["start_at"] = start_at
                if end_at:
                    args["end_at"] = end_at
                if timezone_name:
                    args["timezone_name"] = timezone_name
                return self._dispatch_runtime_tool(ctx, "query_memory_timeline", args)

            args = {
                "query": query,
                "top_k": max(1, min(20, int(top_k))),
            }
            if goal_id:
                args["goal_id"] = goal_id
            if session_id:
                args["session_id"] = session_id
            if time_query:
                args["time_query"] = time_query
            if start_at:
                args["start_at"] = start_at
            if end_at:
                args["end_at"] = end_at
            if timezone_name:
                args["timezone_name"] = timezone_name
            return self._dispatch_runtime_tool(
                ctx, "search_conversation_history", args
            )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 15. lg_memory_propose
    def lg_memory_propose(
        self,
        *,
        content: str,
        title: str = "",
        memory_type: str = "ai_observation",
        operation: str = "CREATE",
        goal_id: str | None = None,
        node_id: str | None = None,
        target_memory_id: str | None = None,
        confidence: float = 0.55,
        auto_commit: bool = False,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {
                "content": content,
                "title": title,
                "memory_type": memory_type,
                "operation": operation,
                "confidence": float(confidence),
                "auto_commit": bool(auto_commit),
            }
            if goal_id:
                args["goal_id"] = goal_id
            if node_id:
                args["node_id"] = node_id
            if target_memory_id:
                args["target_memory_id"] = target_memory_id
            return self._dispatch_runtime_tool(ctx, "propose_memory_draft", args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 16. lg_file_search_and_read
    def lg_file_search_and_read(
        self,
        *,
        action: str = "list",
        query: str | None = None,
        file_id: str | None = None,
        resource_kind: str = "file",
        page: int | None = None,
        page_start: int | None = None,
        page_end: int | None = None,
        locator: str | None = None,
        entry_path: str | None = None,
        paths: list[str] | None = None,
        folder_name: str | None = None,
        offset: int = 0,
        max_chars: int = 4000,
        limit: int = 8,
        session_id: str | None = None,
        cross_session: bool | None = None,
        arguments: dict[str, Any] | None = None,
        _token: str | None = None,
    ) -> Any:
        _ = cross_session
        ctx = self.resolve_turn_context(_token)
        try:
            merged = _merge_flat_args(
                arguments,
                query=query,
                file_id=file_id,
                resource_kind=resource_kind,
                page=page if page is not None else page_start,
                page_end=page_end,
                locator=locator if locator is not None else entry_path,
                paths=paths,
                folder_name=folder_name,
                offset=offset,
                max_chars=max_chars,
                limit=limit,
                session_id=session_id,
            )
            query = merged.get("query")
            file_id = merged.get("file_id") or merged.get("resource_id")
            resource_kind = str(merged.get("resource_kind") or "file")
            page = merged.get("page") if merged.get("page") is not None else merged.get("page_start")
            page_end = merged.get("page_end")
            locator = merged.get("locator") or merged.get("entry_path")
            paths = merged.get("paths")
            folder_name = merged.get("folder_name")
            offset = int(merged.get("offset") or 0)
            max_chars = int(merged.get("max_chars") or 4000)
            limit = int(merged.get("limit") or 8)
            session_id = merged.get("session_id")

            normalized_action = (action or "list").strip().casefold()
            if normalized_action == "list":
                args: dict[str, Any] = {}
                if session_id:
                    args["session_id"] = session_id
                return self._dispatch_runtime_tool(ctx, "list_session_files", args)

            if normalized_action == "extract":
                if not file_id:
                    return _truncate_json(
                        {
                            "ok": False,
                            "code": "invalid_tool_arguments",
                            "error": "file_id is required for action='extract'",
                        }
                    )
                extract_args: dict[str, Any] = {
                    "file_id": file_id,
                    "target": "extract",
                }
                if paths:
                    extract_args["paths"] = paths
                if folder_name and str(folder_name).strip():
                    extract_args["folder_name"] = str(folder_name).strip()
                if locator and str(locator).strip():
                    extract_args["entry_path"] = str(locator).strip()
                elif query and str(query).strip():
                    extract_args["entry_path"] = str(query).strip()
                return self._dispatch_runtime_tool(ctx, "read_session_file", extract_args)

            if normalized_action == "read" and file_id and resource_kind == "file":
                is_zip_target = False
                with self._open_db(ctx) as db:
                    from app.domain.models import FileRecord
                    from app.services.zip_archive import is_zip_filename

                    rec = db.scalar(
                        select(FileRecord).where(
                            FileRecord.workspace_id == ctx.workspace_id,
                            FileRecord.id == file_id,
                        )
                    )
                    if rec is not None and is_zip_filename(rec.original_name, rec.mime_type):
                        is_zip_target = True

                if is_zip_target or (page is None and locator is None):
                    read_session_args: dict[str, Any] = {
                        "file_id": file_id,
                        "target": "context",
                    }
                    if is_zip_target and locator and str(locator).strip():
                        read_session_args["entry_path"] = str(locator).strip()
                    if page is not None:
                        read_session_args["page"] = int(page)
                    if page_end is not None:
                        read_session_args["page_end"] = int(page_end)
                    if offset:
                        read_session_args["offset"] = max(0, int(offset))
                    if max_chars:
                        read_session_args["max_chars"] = max(200, min(24_000, int(max_chars)))
                    return self._dispatch_runtime_tool(
                        ctx,
                        "read_session_file",
                        read_session_args,
                    )

            with self._open_db(ctx) as db:
                from app.services.learning_resource_tools import execute_resource_tool

                if normalized_action == "search":
                    res = execute_resource_tool(
                        db=db,
                        workspace_id=ctx.workspace_id,
                        user_id=ctx.actor_id,
                        name="resource_search",
                        arguments={
                            "query": query or "",
                            "limit": max(1, min(20, int(limit))),
                        },
                        settings=self._get_settings(),
                    )
                    return _truncate_json(res)

                if normalized_action == "inspect":
                    res = execute_resource_tool(
                        db=db,
                        workspace_id=ctx.workspace_id,
                        user_id=ctx.actor_id,
                        name="resource_inspect",
                        arguments={
                            "resource_kind": resource_kind,
                            "resource_id": file_id or "",
                        },
                        settings=self._get_settings(),
                    )
                    return _truncate_json(res)

                if normalized_action == "read":
                    if not file_id:
                        return _truncate_json(
                            {
                                "ok": False,
                                "code": "invalid_tool_arguments",
                                "error": "file_id is required for action='read'",
                            }
                        )
                    read_args: dict[str, Any] = {
                        "resource_kind": resource_kind,
                        "resource_id": file_id,
                        "max_chars": max(200, min(12_000, int(max_chars))),
                        "_model_supports_image_input": True,
                    }
                    if page is not None:
                        read_args["page"] = int(page)
                    if page_end is not None:
                        read_args["page_end"] = int(page_end)
                    if locator is not None:
                        read_args["locator"] = locator
                    if offset:
                        read_args["offset"] = max(0, int(offset))
                    res = execute_resource_tool(
                        db=db,
                        workspace_id=ctx.workspace_id,
                        user_id=ctx.actor_id,
                        name="resource_read",
                        arguments=read_args,
                        settings=self._get_settings(),
                    )
                    raw_images = res.pop("_model_image_parts", None) if isinstance(res, dict) else None
                    image_contents = _convert_model_image_parts(raw_images)
                    return _pack_multimodal_result(_truncate_json(res), image_contents)

                return _truncate_json(
                    {
                        "ok": False,
                        "code": "invalid_tool_arguments",
                        "error": f"Unsupported action '{action}'. Use list, search, inspect, read, or extract.",
                    }
                )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # ------------------------------------------------------------------ #
    # Group 1: Learning Core Parity (4 tools)
    # ------------------------------------------------------------------ #

    # 17. lg_goal_clarify
    def lg_goal_clarify(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        goal_id: str | None = None,
        question: str | None = None,
        questions: list[dict[str, Any]] | None = None,
        options: list[Any] | None = None,
        title: str | None = None,
        intent: str | None = None,
        time_limit: str | None = None,
        desired_outcome: str | None = None,
        constraints: dict[str, Any] | None = None,
        assumptions: list[dict[str, Any]] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _GOAL_CLARIFY_ACTIONS, tool_label="lg_goal_clarify"
            )
            args = _merge_flat_args(
                arguments,
                goal_id=goal_id,
                question=question,
                questions=questions,
                options=options,
                title=title,
                intent=intent,
                time_limit=time_limit,
                desired_outcome=desired_outcome,
                constraints=constraints,
                assumptions=assumptions,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 18. lg_graph_manage
    def lg_graph_manage(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        graph_id: str | None = None,
        node_id: str | None = None,
        title: str | None = None,
        label: str | None = None,
        description: str | None = None,
        theme: str | None = None,
        color: str | None = None,
        cover_config: dict[str, Any] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _GRAPH_MANAGE_ACTIONS, tool_label="lg_graph_manage"
            )
            args = _merge_flat_args(
                arguments,
                graph_id=graph_id,
                node_id=node_id,
                title=title,
                label=label,
                description=description,
                theme=theme,
                color=color,
                cover_config=cover_config,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 19. lg_roadmap_and_schedule
    def lg_roadmap_and_schedule(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        goal_id: str | None = None,
        graph_id: str | None = None,
        node_id: str | None = None,
        schedule_id: str | None = None,
        item_id: str | None = None,
        title: str | None = None,
        status: str | None = None,
        due_at: str | None = None,
        scheduled_for: str | None = None,
        priority: str | None = None,
        notes: str | None = None,
        reason: str | None = None,
        limit: int | None = None,
        days: int | None = None,
        tz_offset_minutes: int | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action,
                _ROADMAP_SCHEDULE_ACTIONS,
                tool_label="lg_roadmap_and_schedule",
            )
            args = _merge_flat_args(
                arguments,
                goal_id=goal_id,
                graph_id=graph_id,
                node_id=node_id,
                schedule_id=schedule_id,
                item_id=item_id,
                title=title,
                status=status,
                due_at=due_at,
                scheduled_for=scheduled_for,
                priority=priority,
                notes=notes,
                reason=reason,
                limit=limit,
                days=days,
                tz_offset_minutes=tz_offset_minutes,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 20. lg_learning_evidence_record
    def lg_learning_evidence_record(
        self,
        *,
        node_id: str,
        source_type: str,
        source_id: str,
        summary: str,
        confidence: float | None = None,
        locator: str | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {
                "node_id": node_id,
                "source_type": source_type,
                "source_id": source_id,
                "summary": summary,
            }
            if confidence is not None:
                args["confidence"] = float(confidence)
            if locator is not None:
                args["locator"] = locator
            return self._dispatch_runtime_tool(
                ctx, "lg_learning_evidence_record", args
            )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # ------------------------------------------------------------------ #
    # Group 2: Document Deep Reading & Multimedia (2 tools)
    # ------------------------------------------------------------------ #

    # 21. lg_document_read
    def lg_document_read(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        file_id: str | None = None,
        file_ids: list[str] | None = None,
        page: int | None = None,
        page_start: int | None = None,
        page_end: int | None = None,
        section: str | None = None,
        chunk_start: int | None = None,
        chunk_end: int | None = None,
        paragraph_start: int | None = None,
        paragraph_end: int | None = None,
        query: str | None = None,
        cursor: str | None = None,
        max_tokens: int | None = None,
        table_index: int | None = None,
        sheet: str | None = None,
        image_index: int | None = None,
        scan_id: str | None = None,
        task: str | None = None,
        batch_index: int | None = None,
        summary: str | None = None,
        findings: Any = None,
        error: str | None = None,
        batch_tokens: int | None = None,
        max_workers: int | None = None,
        result_ref: str | None = None,
        field: str | None = None,
        pattern: str | None = None,
        max_chars: int | None = None,
        locator: str | None = None,
        entry_path: str | None = None,
        limit: int | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _DOCUMENT_READ_ACTIONS, tool_label="lg_document_read"
            )
            args = _merge_flat_args(
                arguments,
                file_id=file_id,
                file_ids=file_ids,
                page=page,
                page_start=page_start,
                page_end=page_end,
                section=section,
                chunk_start=chunk_start,
                chunk_end=chunk_end,
                paragraph_start=paragraph_start,
                paragraph_end=paragraph_end,
                query=query,
                cursor=cursor,
                max_tokens=max_tokens,
                table_index=table_index,
                sheet=sheet,
                image_index=image_index,
                scan_id=scan_id,
                task=task,
                batch_index=batch_index,
                summary=summary,
                findings=findings,
                error=error,
                batch_tokens=batch_tokens,
                max_workers=max_workers,
                result_ref=result_ref,
                field=field,
                pattern=pattern,
                max_chars=max_chars,
                locator=locator if locator is not None else entry_path,
                limit=limit,
            )
            if target == "file_read" and "page" in args:
                p_val = args.pop("page")
                if p_val is not None:
                    args.setdefault("page_start", p_val)
                    args.setdefault("page_end", p_val)
            if target in {"file_inspect", "file_outline", "file_search", "file_read", "file_read_table", "file_read_image", "file_summary"}:
                args.pop("limit", None)
                args.pop("locator", None)
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 22. lg_media_analyze
    def lg_media_analyze(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        file_id: str | None = None,
        prompt: str | None = None,
        language: str | None = None,
        model_id: str | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _MEDIA_ANALYZE_ACTIONS, tool_label="lg_media_analyze"
            )
            args = _merge_flat_args(
                arguments,
                file_id=file_id,
                prompt=prompt,
                language=language,
                model_id=model_id,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # ------------------------------------------------------------------ #
    # Group 3: Interactive UI / Canvas / Charts / Widgets / SubApp (6 tools)
    # ------------------------------------------------------------------ #

    # 23. lg_ui_stream
    def lg_ui_stream(
        self,
        *,
        op: str,
        block_id: str | None = None,
        base_revision: int | None = None,
        component: str | None = None,
        props: dict[str, Any] | None = None,
        data_model: dict[str, Any] | None = None,
        checks: list[dict[str, Any]] | None = None,
        delete_paths: list[str] | None = None,
        upsert: dict[str, Any] | None = None,
        delete: dict[str, Any] | None = None,
        command: dict[str, Any] | None = None,
        protocol: str | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            resolved_block_id = block_id
            if (op or "").strip().casefold() == "mount" and not (
                isinstance(resolved_block_id, str) and resolved_block_id.strip()
            ):
                resolved_block_id = f"ui-{uuid4().hex[:10]}"
            args: dict[str, Any] = {"op": op}
            for key, value in (
                ("protocol", protocol),
                ("block_id", resolved_block_id),
                ("base_revision", base_revision),
                ("component", component),
                ("props", props),
                ("data_model", data_model),
                ("checks", checks),
                ("delete_paths", delete_paths),
                ("upsert", upsert),
                ("delete", delete),
                ("command", command),
            ):
                if value is not None:
                    args[key] = value
            return self._dispatch_runtime_tool(
                ctx, "ui_stream", args, sync_on_ui=True
            )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 24. lg_canvas_magic_card
    def lg_canvas_magic_card(
        self,
        *,
        action: str = "emit",
        arguments: dict[str, Any] | None = None,
        title: str | None = None,
        preview_html: str | None = None,
        html: str | None = None,
        content: str | None = None,
        fallback_text: str | None = None,
        height_mode: str | None = None,
        preferred_height: int | None = None,
        card_id: str | None = None,
        artifact_id: str | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _CANVAS_MAGIC_CARD_ACTIONS, tool_label="lg_canvas_magic_card"
            )
            payload_args = _merge_flat_args(
                arguments,
                title=title,
                preview_html=preview_html,
                html=html,
                content=content,
                fallback_text=fallback_text,
                height_mode=height_mode,
                preferred_height=preferred_height,
                card_id=card_id,
                artifact_id=artifact_id,
            )
            if target == "canvas_emit_magic_card" and not payload_args.get("preview_html"):
                for alias in ("html", "html_content", "content"):
                    candidate = payload_args.get(alias)
                    if isinstance(candidate, str) and candidate.strip():
                        payload_args["preview_html"] = candidate
                        payload_args.pop(alias, None)
                        break
            return self._dispatch_runtime_tool(ctx, target, payload_args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 25. lg_canvas_component
    def lg_canvas_component(
        self,
        *,
        action: str = "emit",
        arguments: dict[str, Any] | None = None,
        component: str | None = None,
        title: str | None = None,
        props: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _CANVAS_COMPONENT_ACTIONS, tool_label="lg_canvas_component"
            )
            args = _merge_flat_args(
                arguments,
                component=component,
                title=title,
                props=props,
                data=data,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 26. lg_chart
    def lg_chart(
        self,
        *,
        action: str = "create",
        arguments: dict[str, Any] | None = None,
        title: str | None = None,
        chart_type: str | None = None,
        spec: dict[str, Any] | None = None,
        data: Any = None,
        chart_id: str | None = None,
        file_id: str | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(action, _CHART_ACTIONS, tool_label="lg_chart")
            args = _merge_flat_args(
                arguments,
                title=title,
                chart_type=chart_type,
                spec=spec,
                data=data,
                chart_id=chart_id,
                file_id=file_id,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 27. lg_widget_show
    def lg_widget_show(
        self,
        *,
        action: str = "show_widget",
        arguments: dict[str, Any] | None = None,
        widget_type: str | None = None,
        title: str | None = None,
        props: dict[str, Any] | None = None,
        query: str | None = None,
        key: str | None = None,
        setting_key: str | None = None,
        value: Any = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _WIDGET_SHOW_ACTIONS, tool_label="lg_widget_show"
            )
            args = _merge_flat_args(
                arguments,
                widget_type=widget_type,
                title=title,
                props=props,
                query=query,
                key=key,
                setting_key=setting_key,
                value=value,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 28. lg_subapp
    def lg_subapp(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        subapp_session_id: str | None = None,
        session_id: str | None = None,
        state: dict[str, Any] | None = None,
        patch: dict[str, Any] | None = None,
        base_version: int | None = None,
        limit: int | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(action, _SUBAPP_ACTIONS, tool_label="lg_subapp")
            args = _merge_flat_args(
                arguments,
                subapp_session_id=subapp_session_id,
                session_id=session_id,
                state=state,
                patch=patch,
                base_version=base_version,
                limit=limit,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # ------------------------------------------------------------------ #
    # Group 4: Web, Papers, Images & Realtime Info (7 tools)
    # ------------------------------------------------------------------ #

    # 29. lg_web_search
    def lg_web_search(
        self,
        *,
        action: str = "search",
        query: str | None = None,
        queries: list[str] | None = None,
        limit: int | None = None,
        max_results: int | None = None,
        time_range: str | None = None,
        topic: str | None = None,
        arguments: dict[str, Any] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _WEB_SEARCH_ACTIONS, tool_label="lg_web_search"
            )
            args = _merge_flat_args(
                arguments,
                queries=queries,
                limit=limit,
                max_results=max_results,
                time_range=time_range,
                topic=topic,
            )
            if query is not None and "query" not in args and target == "search_web":
                args["query"] = query
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 30. lg_web_fetch
    def lg_web_fetch(
        self,
        *,
        action: str = "fetch",
        url: str | None = None,
        max_chars: int | None = None,
        prompt: str | None = None,
        repo: str | None = None,
        path: str | None = None,
        branch: str | None = None,
        arguments: dict[str, Any] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _WEB_FETCH_ACTIONS, tool_label="lg_web_fetch"
            )
            args = _merge_flat_args(
                arguments,
                max_chars=max_chars,
                prompt=prompt,
                repo=repo,
                path=path,
                branch=branch,
            )
            if url is not None and "url" not in args:
                args["url"] = url
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 31. lg_browser_read
    def lg_browser_read(
        self,
        *,
        url: str,
        wait_ms: int | None = None,
        max_chars: int | None = None,
        profile_id: str | None = None,
        arguments: dict[str, Any] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args = dict(arguments or {})
            args.setdefault("url", url)
            if wait_ms is not None:
                args["wait_ms"] = int(wait_ms)
            if max_chars is not None:
                args["max_chars"] = int(max_chars)
            if profile_id is not None:
                args["profile_id"] = profile_id
            return self._dispatch_runtime_tool(ctx, "browser_read_page", args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 32. lg_paper_search
    def lg_paper_search(
        self,
        *,
        query: str,
        provider: str = "openalex",
        max_results: int = 5,
        year_from: int | None = None,
        year_to: int | None = None,
        author: str = "",
        open_access_only: bool = False,
        sort: str = "relevance",
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {
                "query": query,
                "provider": provider,
                "max_results": int(max_results),
                "author": author,
                "open_access_only": bool(open_access_only),
                "sort": sort,
            }
            if year_from is not None:
                args["year_from"] = int(year_from)
            if year_to is not None:
                args["year_to"] = int(year_to)
            return self._dispatch_runtime_tool(ctx, "search_papers", args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 33. lg_paper_read
    def lg_paper_read(
        self,
        *,
        provider: str,
        paper_id: str,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            return self._dispatch_runtime_tool(
                ctx,
                "read_paper",
                {"provider": provider, "paper_id": paper_id},
            )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 34. lg_image_tools
    def lg_image_tools(
        self,
        *,
        action: str = "search",
        arguments: dict[str, Any] | None = None,
        query: str | None = None,
        prompt: str | None = None,
        title: str | None = None,
        limit: int | None = None,
        size: str | None = None,
        source_file_ids: list[str] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _IMAGE_TOOL_ACTIONS, tool_label="lg_image_tools"
            )
            args = _merge_flat_args(
                arguments,
                query=query,
                prompt=prompt,
                title=title,
                limit=limit,
                size=size,
                source_file_ids=source_file_ids,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 35. lg_realtime_info
    def lg_realtime_info(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        city: str | None = None,
        location: str | None = None,
        query: str | None = None,
        timezone: str | None = None,
        topic: str | None = None,
        limit: int | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _REALTIME_INFO_ACTIONS, tool_label="lg_realtime_info"
            )
            args = _merge_flat_args(
                arguments,
                city=city,
                location=location,
                query=query,
                timezone=timezone,
                topic=topic,
                limit=limit,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # ------------------------------------------------------------------ #
    # Group 5: Workspace Code, Desktop Terminal & Docker Sandbox (3 tools)
    # ------------------------------------------------------------------ #

    # 36. lg_desktop_workspace
    def lg_desktop_workspace(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        path: str | None = None,
        file_path: str | None = None,
        pattern: str | None = None,
        query: str | None = None,
        content: str | None = None,
        symbol: str | None = None,
        cwd: str | None = None,
        limit: int | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action,
                _DESKTOP_WORKSPACE_ACTIONS,
                tool_label="lg_desktop_workspace",
            )
            args = _merge_flat_args(
                arguments,
                path=path if path is not None else file_path,
                pattern=pattern,
                query=query,
                content=content,
                symbol=symbol,
                cwd=cwd,
                limit=limit,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 37. lg_desktop_exec
    def lg_desktop_exec(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        command: str | None = None,
        cmd: str | None = None,
        cwd: str | None = None,
        timeout: int | None = None,
        command_id: str | None = None,
        pid: int | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _DESKTOP_EXEC_ACTIONS, tool_label="lg_desktop_exec"
            )
            args = _merge_flat_args(
                arguments,
                command=command if command is not None else cmd,
                cwd=cwd,
                timeout=timeout,
                command_id=command_id,
                pid=pid,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 38. lg_sandbox
    def lg_sandbox(
        self,
        *,
        action: str,
        arguments: dict[str, Any] | None = None,
        command: str | None = None,
        cmd: str | None = None,
        code: str | None = None,
        path: str | None = None,
        file_path: str | None = None,
        content: str | None = None,
        pattern: str | None = None,
        query: str | None = None,
        job_id: str | None = None,
        result_ref: str | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            raw = (action or "").strip()
            if not raw:
                raise AppError(
                    422,
                    "invalid_tool_arguments",
                    "action is required for lg_sandbox (e.g. exec, read_file, write_file, list_files, publish_file, validate_web_app, publish_web_app, frontend_build, frontend_verify)",
                )
            if raw in {"frontend_build", "frontend_verify"} or raw.startswith("sandbox_"):
                target = raw
            else:
                target = f"sandbox_{raw}"
            args = _merge_flat_args(
                arguments,
                command=command if command is not None else cmd,
                code=code,
                path=path if path is not None else file_path,
                content=content,
                pattern=pattern,
                query=query,
                job_id=job_id,
                result_ref=result_ref,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # ------------------------------------------------------------------ #
    # Group 6: Progressive Discovery, External MCP, Skills & Universal Invoke (3 tools)
    # ------------------------------------------------------------------ #

    # 39. lg_capability_search
    def lg_capability_search(
        self,
        *,
        query: str = "",
        family: str | None = None,
        kinds: list[str] | None = None,
        limit: int = 12,
        _token: str | None = None,
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            bounded_limit = max(1, min(30, int(limit)))
            with self._open_db(ctx) as db:
                runtime = self._build_runtime(db, ctx)
                all_defs = runtime.definitions(
                    agent_mode_enabled=True,
                    web_search_enabled=bool(ctx.web_search_enabled),
                    memory_enabled=bool(ctx.memory_enabled),
                )
                defs_by_name: dict[str, dict[str, Any]] = {}
                for item in all_defs:
                    fn = item.get("function") if isinstance(item, dict) else None
                    if isinstance(fn, dict) and isinstance(fn.get("name"), str):
                        defs_by_name[fn["name"]] = fn

                # Also index authorized external MCP & Skill tool definitions.
                try:
                    ext_defs = runtime.extensions.agent_tool_definitions()
                    for item in ext_defs:
                        fn = item.get("function") if isinstance(item, dict) else None
                        if isinstance(fn, dict) and isinstance(fn.get("name"), str):
                            defs_by_name.setdefault(fn["name"], fn)
                except Exception:
                    logger.debug("agent_tool_definitions scan skipped", exc_info=True)

                search_res = runtime.extensions.search_capabilities(
                    query or "",
                    family=family,
                    kinds=kinds,
                    limit=bounded_limit,
                )
                raw_matches = (
                    search_res.get("matches")
                    or search_res.get("items")
                    or search_res.get("results")
                    or []
                )
                enriched: list[dict[str, Any]] = []
                for raw_hit in raw_matches:
                    if not isinstance(raw_hit, dict):
                        continue
                    hit = (
                        raw_hit["descriptor"]
                        if isinstance(raw_hit.get("descriptor"), dict)
                        else raw_hit
                    )
                    fn_name = hit.get("function_name") or (
                        hit.get("name") if hit.get("kind") == "builtin_tool" else None
                    )
                    fn_def = defs_by_name.get(str(fn_name or ""))
                    entry = {
                        "capability_id": hit.get("capability_id"),
                        "tool_name": fn_name,
                        "name": hit.get("name"),
                        "title": hit.get("title"),
                        "kind": hit.get("kind"),
                        "family": hit.get("family"),
                        "summary": str(
                            hit.get("summary")
                            or (fn_def.get("description", "") if fn_def else "")
                        )[:140],
                        "authorized": hit.get("authorized", True),
                        "invoke_via": "lg_runtime_invoke" if fn_name else None,
                    }
                    if raw_hit.get("matched"):
                        entry["matched"] = raw_hit["matched"]
                    if fn_def is not None:
                        entry["parameters_summary"] = _summarize_parameters_schema(
                            fn_def.get("parameters")
                        )
                    if hit.get("resource_uris"):
                        entry["resource_uris"] = hit["resource_uris"]
                    if hit.get("prompt_names"):
                        entry["prompt_names"] = hit["prompt_names"]
                    if hit.get("content_tools"):
                        entry["content_tools"] = hit["content_tools"]
                    enriched.append(entry)

                return _truncate_json(
                    {
                        "ok": True,
                        "query": query,
                        "total_available_tools": len(defs_by_name),
                        "matches": enriched,
                        "usage_hint": (
                            "调用 lg_runtime_invoke(tool_name=<tool_name>, arguments={...}) "
                            "即可执行上面列出的任意内置长尾工具、外部 MCP 工具（lg_mcp_*）、"
                            "MCP 资源/提示词（lg_mcp_read_resource / lg_mcp_get_prompt）或 Skill 工具（lg_skill_*）。"
                        ),
                    },
                    max_chars=6_500,
                )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 40. lg_runtime_invoke
    def lg_runtime_invoke(
        self,
        *,
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            normalized = (tool_name or "").strip()
            if not normalized:
                raise AppError(
                    422,
                    "invalid_tool_arguments",
                    "tool_name is required for lg_runtime_invoke",
                )
            return self._dispatch_runtime_tool(ctx, normalized, dict(arguments or {}))
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 41. lg_skill_manage
    def lg_skill_manage(
        self,
        *,
        action: str = "list",
        arguments: dict[str, Any] | None = None,
        skill_key: str | None = None,
        key: str | None = None,
        name: str | None = None,
        path: str | None = None,
        file_path: str | None = None,
        script: str | None = None,
        script_path: str | None = None,
        content: str | None = None,
        enabled: bool | None = None,
        reason: str | None = None,
        query: str | None = None,
        source_url: str | None = None,
        limit: int | None = None,
        _token: str | None = None,
    ) -> Any:
        ctx = self.resolve_turn_context(_token)
        try:
            target = _resolve_action(
                action, _SKILL_MANAGE_ACTIONS, tool_label="lg_skill_manage"
            )
            resolved_skill_key = skill_key if skill_key is not None else key
            args = _merge_flat_args(
                arguments,
                skill_key=resolved_skill_key,
                name=name,
                path=path if path is not None else file_path,
                script=script if script is not None else script_path,
                content=content,
                enabled=enabled,
                reason=reason,
                query=query,
                source_url=source_url,
                limit=limit,
            )
            return self._dispatch_runtime_tool(ctx, target, args)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)


def build_learngraph_fastmcp(
    registry: TurnContextRegistry,
    settings: Settings | None = None,
) -> tuple[FastMCP, LearnGraphMCPTools]:
    """Build the FastMCP server and register all LearnGraph ``lg_*`` domain tools."""
    mcp = FastMCP(
        ACP_MCP_SERVER_NAME,
        instructions=(
            "LearnGraph domain MCP server. Every call is authenticated by "
            "X-LG-ACP-Token and scoped strictly to the active LearnGraph workspace."
        ),
    )
    tools = LearnGraphMCPTools(registry, settings=settings)

    # ---------------- Original 16 Core Tools ----------------

    @mcp.tool(
        name="lg_workspace_search",
        description="跨当前工作区的图谱、学习目标、会话、消息、文件与学习笔记进行检索。",
    )
    def lg_workspace_search(
        query: str,
        kind: str = "all",
        limit: int = 20,
        offset: int = 0,
        cross_session: bool | None = None,
        graph_id: str | None = None,
        goal_id: str | None = None,
    ) -> str:
        return tools.lg_workspace_search(
            query=query,
            kind=kind,
            limit=limit,
            offset=offset,
            cross_session=cross_session,
            graph_id=graph_id,
            goal_id=goal_id,
        )

    @mcp.tool(
        name="lg_goal_read",
        description="读取当前会话绑定的学习目标（Goal）及其关联图谱信息。",
    )
    def lg_goal_read(goal_id: str | None = None) -> Any:
        return tools.lg_goal_read(goal_id=goal_id)

    @mcp.tool(
        name="lg_goal_create",
        description=(
            "创建学习目标草稿并绑定到当前会话。未获用户明确同意时保持 clarifying 草稿状态。"
            "参数：title（必填），可选 intent / description / time_limit / desired_outcome / auto_confirm。"
        ),
    )
    def lg_goal_create(
        title: str,
        intent: str | None = None,
        description: str | None = None,
        time_limit: str | None = None,
        desired_outcome: str | None = None,
        raw_prompt: str | None = None,
        constraints: dict[str, Any] | None = None,
        assumptions: list[dict[str, Any]] | None = None,
        auto_confirm: bool = False,
    ) -> Any:
        resolved_intent = intent if intent is not None else description
        return tools.lg_goal_create(
            title=title,
            intent=resolved_intent,
            time_limit=time_limit,
            desired_outcome=desired_outcome,
            raw_prompt=raw_prompt,
            constraints=constraints,
            assumptions=assumptions,
            auto_confirm=auto_confirm,
        )

    @mcp.tool(
        name="lg_goal_confirm",
        description="确认当前会话绑定的学习目标（draft/clarifying -> confirmed），确认后可调用 lg_graph_create。无需传参即可确认当前会话目标。",
    )
    def lg_goal_confirm(
        goal_id: str | None = None,
        title: str | None = None,
        intent: str | None = None,
        time_limit: str | None = None,
        desired_outcome: str | None = None,
        target_weight: int | None = None,
        availability: dict[str, Any] | None = None,
        preferences: dict[str, Any] | None = None,
        constraints: dict[str, Any] | None = None,
        assumptions: list[dict[str, Any]] | None = None,
    ) -> Any:
        _ = goal_id
        return tools.lg_goal_confirm(
            title=title,
            intent=intent,
            time_limit=time_limit,
            desired_outcome=desired_outcome,
            target_weight=target_weight,
            availability=availability,
            preferences=preferences,
            constraints=constraints,
            assumptions=assumptions,
        )

    @mcp.tool(
        name="lg_graph_read",
        description="读取知识图谱完整节点、边与学习状态；不传 graph_id 时默认读取当前会话关联图谱。",
    )
    def lg_graph_read(
        graph_id: str | None = None,
        query: str | None = None,
        limit: int = 40,
        edge_limit: int = 120,
    ) -> str:
        return tools.lg_graph_read(
            graph_id=graph_id, query=query, limit=limit, edge_limit=edge_limit
        )

    @mcp.tool(
        name="lg_graph_create",
        description=(
            "为当前会话已确认的 Goal 生成全新知识图谱待审核提案并推送审核卡片。"
            "必填参数：graph_title, summary, nodes, edges。"
            "nodes 元素格式：{ref, change:'add', label, description, node_type:'root'|'concept', rationale}（必须有且仅有一个 node_type='root'）；"
            "edges 元素格式：{source_ref, target_ref, relation:'contains'|'prerequisite'|'relates_to', rationale}（每个非 root 节点必须有且仅有一条 contains 父边连通到 root，无环，可附加 prerequisite 边）。"
        ),
    )
    def lg_graph_create(
        graph_title: str,
        summary: str,
        nodes: list[dict[str, Any]],
        edges: list[dict[str, Any]],
        draft_id: str | None = None,
        materials: list[dict[str, Any]] | None = None,
    ) -> Any:
        return tools.lg_graph_create(
            graph_title=graph_title,
            summary=summary,
            nodes=nodes,
            edges=edges,
            draft_id=draft_id,
            materials=materials,
        )

    @mcp.tool(
        name="lg_graph_propose_change",
        description="对当前会话已有的候选或已发布图谱提出增量修改/扩展提案，并向对话推送审核卡片。",
    )
    def lg_graph_propose_change(
        graph_title: str,
        summary: str,
        nodes: list[dict[str, Any]],
        edges: list[dict[str, Any]],
        graph_id: str | None = None,
        draft_id: str | None = None,
        materials: list[dict[str, Any]] | None = None,
    ) -> Any:
        return tools.lg_graph_propose_change(
            graph_title=graph_title,
            summary=summary,
            nodes=nodes,
            edges=edges,
            graph_id=graph_id,
            draft_id=draft_id,
            materials=materials,
        )

    @mcp.tool(
        name="lg_learning_mastery_read",
        description="查询有证据支撑的知识节点掌握度与复习进度（支持按 node_id / graph_id / goal_id 过滤）。",
    )
    def lg_learning_mastery_read(
        node_id: str | None = None,
        limit: int = 100,
        graph_id: str | None = None,
        goal_id: str | None = None,
        cross_session: bool | None = None,
        arguments: dict[str, Any] | None = None,
    ) -> str:
        return tools.lg_learning_mastery_read(
            node_id=node_id,
            limit=limit,
            graph_id=graph_id,
            goal_id=goal_id,
            cross_session=cross_session,
            arguments=arguments,
        )

    @mcp.tool(
        name="lg_review_list_due",
        description="查询当前已到期需要复习的知识节点列表。",
    )
    def lg_review_list_due(limit: int = 20) -> str:
        return tools.lg_review_list_due(limit=limit)

    @mcp.tool(
        name="lg_practice_wrong_book",
        description="查询错题本与今日推荐练习计划。",
    )
    def lg_practice_wrong_book(
        limit: int = 50,
        include_today_plan: bool = True,
        tz_offset_minutes: int = 480,
    ) -> str:
        return tools.lg_practice_wrong_book(
            limit=limit,
            include_today_plan=include_today_plan,
            tz_offset_minutes=tz_offset_minutes,
        )

    @mcp.tool(
        name="lg_study_notes_list",
        description="列出当前用户的学习笔记云文档，按修改时间倒序。",
    )
    def lg_study_notes_list() -> str:
        return tools.lg_study_notes_list()

    @mcp.tool(
        name="lg_study_note_read",
        description="按 offset 分页读取学习笔记正文、块 ID 与手写绘图附件（含原生图片回传）。",
    )
    def lg_study_note_read(note_id: str, offset: int = 0) -> Any:
        return tools.lg_study_note_read(note_id=note_id, offset=offset)

    @mcp.tool(
        name="lg_study_note_suggest",
        description="对学习笔记的指定块提出圈画批注或文本修改建议（需用户审阅生效）。",
    )
    def lg_study_note_suggest(
        note_id: str,
        block_id: str,
        original: str,
        comment: str,
        replacement: str | None = None,
    ) -> str:
        return tools.lg_study_note_suggest(
            note_id=note_id,
            block_id=block_id,
            original=original,
            comment=comment,
            replacement=replacement,
        )

    @mcp.tool(
        name="lg_memory_search",
        description="检索历史对话与记忆时间线（mode='history' 关键词检索，mode='timeline' 时间窗口查询）。",
    )
    def lg_memory_search(
        query: str = "",
        mode: str = "history",
        top_k: int = 8,
        goal_id: str | None = None,
        session_id: str | None = None,
        time_query: str | None = None,
        start_at: str | None = None,
        end_at: str | None = None,
        timezone_name: str | None = None,
        limit: int = 80,
    ) -> Any:
        return tools.lg_memory_search(
            query=query,
            mode=mode,
            top_k=top_k,
            goal_id=goal_id,
            session_id=session_id,
            time_query=time_query,
            start_at=start_at,
            end_at=end_at,
            timezone_name=timezone_name,
            limit=limit,
        )

    @mcp.tool(
        name="lg_memory_propose",
        description="提交一条待审阅的学习记忆草稿（支持 CREATE/UPDATE/DELETE），并推送原生审阅卡片。",
    )
    def lg_memory_propose(
        content: str,
        title: str = "",
        memory_type: str = "ai_observation",
        operation: str = "CREATE",
        goal_id: str | None = None,
        node_id: str | None = None,
        target_memory_id: str | None = None,
        confidence: float = 0.55,
        auto_commit: bool = False,
    ) -> Any:
        return tools.lg_memory_propose(
            content=content,
            title=title,
            memory_type=memory_type,
            operation=operation,
            goal_id=goal_id,
            node_id=node_id,
            target_memory_id=target_memory_id,
            confidence=confidence,
            auto_commit=auto_commit,
        )

    @mcp.tool(
        name="lg_file_search_and_read",
        description=(
            "检索/列出会话附件与资料库并精确读段，原生支持免 Docker 沙箱直接读取/解压 .zip 压缩包、按需解析未索引 PDF/DOCX/PPTX/XLSX 与原生图像回传。"
            "action='list' 列出会话文件；'search' 按 query 检索文件与文本块；"
            "'inspect' 查看材料摘要或 .zip 压缩包完整目录清单；"
            "'read' 按 file_id（读取 .zip 内子文件时用 locator='<包内路径>'，PDF/PPTX 可附 page/page_end，大文件可附 offset/max_chars）直接提取原文或图片；"
            "'extract' 将 .zip 压缩包内的学习资料安全解包并导入当前工作区资料库与会话文件（可选 locator/query/paths 过滤路径）。"
        ),
    )
    def lg_file_search_and_read(
        action: str = "list",
        query: str | None = None,
        file_id: str | None = None,
        resource_kind: str = "file",
        page: int | None = None,
        page_start: int | None = None,
        page_end: int | None = None,
        locator: str | None = None,
        entry_path: str | None = None,
        paths: list[str] | None = None,
        folder_name: str | None = None,
        offset: int = 0,
        max_chars: int = 4000,
        limit: int = 8,
        session_id: str | None = None,
        cross_session: bool | None = None,
        arguments: dict[str, Any] | None = None,
    ) -> Any:
        return tools.lg_file_search_and_read(
            action=action,
            query=query,
            file_id=file_id,
            resource_kind=resource_kind,
            page=page,
            page_start=page_start,
            page_end=page_end,
            locator=locator,
            entry_path=entry_path,
            paths=paths,
            folder_name=folder_name,
            offset=offset,
            max_chars=max_chars,
            limit=limit,
            session_id=session_id,
            cross_session=cross_session,
            arguments=arguments,
        )

    # ---------------- Group 1: Learning Core Parity ----------------

    @mcp.tool(
        name="lg_goal_clarify",
        description=(
            "目标澄清与草稿编辑工具。action 可选："
            "'ask'（发起单个结构化澄清提问）、'ask_batch'（一次批量提问卡片）、"
            "'edit_draft'（修改当前 clarifying 目标草稿）。参数可通过 arguments 或常用平铺字段传入。"
        ),
    )
    def lg_goal_clarify(
        action: str,
        arguments: dict[str, Any] | None = None,
        goal_id: str | None = None,
        question: str | None = None,
        questions: list[dict[str, Any]] | None = None,
        options: list[Any] | None = None,
        title: str | None = None,
        intent: str | None = None,
        time_limit: str | None = None,
        desired_outcome: str | None = None,
        constraints: dict[str, Any] | None = None,
        assumptions: list[dict[str, Any]] | None = None,
    ) -> Any:
        return tools.lg_goal_clarify(
            action=action,
            arguments=arguments,
            goal_id=goal_id,
            question=question,
            questions=questions,
            options=options,
            title=title,
            intent=intent,
            time_limit=time_limit,
            desired_outcome=desired_outcome,
            constraints=constraints,
            assumptions=assumptions,
        )

    @mcp.tool(
        name="lg_graph_manage",
        description=(
            "图谱封面与候选节点管理工具。action 可选："
            "'cover_read'（读取图谱封面配置）、'cover_update'（更新封面主题/配色）、"
            "'update_candidate_node'（修改候选图谱节点信息）。参数可通过 arguments 或常用平铺字段传入。"
        ),
    )
    def lg_graph_manage(
        action: str,
        arguments: dict[str, Any] | None = None,
        graph_id: str | None = None,
        node_id: str | None = None,
        title: str | None = None,
        label: str | None = None,
        description: str | None = None,
        theme: str | None = None,
        color: str | None = None,
        cover_config: dict[str, Any] | None = None,
    ) -> Any:
        return tools.lg_graph_manage(
            action=action,
            arguments=arguments,
            graph_id=graph_id,
            node_id=node_id,
            title=title,
            label=label,
            description=description,
            theme=theme,
            color=color,
            cover_config=cover_config,
        )

    @mcp.tool(
        name="lg_roadmap_and_schedule",
        description=(
            "学习路线图与日程计划工具。action 可选："
            "'roadmap_read'（读取路线图）、'roadmap_replan'（重排路线图）、"
            "'schedule_list'（查看学习日程）、'schedule_create'（创建行动计划）、"
            "'schedule_update'（更新计划状态）。参数可通过 arguments 或常用平铺字段传入。"
        ),
    )
    def lg_roadmap_and_schedule(
        action: str,
        arguments: dict[str, Any] | None = None,
        goal_id: str | None = None,
        graph_id: str | None = None,
        node_id: str | None = None,
        schedule_id: str | None = None,
        item_id: str | None = None,
        title: str | None = None,
        status: str | None = None,
        due_at: str | None = None,
        scheduled_for: str | None = None,
        priority: str | None = None,
        notes: str | None = None,
        reason: str | None = None,
        limit: int | None = None,
        days: int | None = None,
        tz_offset_minutes: int | None = None,
    ) -> Any:
        return tools.lg_roadmap_and_schedule(
            action=action,
            arguments=arguments,
            goal_id=goal_id,
            graph_id=graph_id,
            node_id=node_id,
            schedule_id=schedule_id,
            item_id=item_id,
            title=title,
            status=status,
            due_at=due_at,
            scheduled_for=scheduled_for,
            priority=priority,
            notes=notes,
            reason=reason,
            limit=limit,
            days=days,
            tz_offset_minutes=tz_offset_minutes,
        )

    @mcp.tool(
        name="lg_learning_evidence_record",
        description=(
            "记录可追溯的学习掌握证据（待审阅状态，关联已有 conversation/exercise/file）。"
            "必填：node_id, source_type('conversation'|'exercise'|'file'), source_id, summary；可选 confidence(0-1), locator。"
        ),
    )
    def lg_learning_evidence_record(
        node_id: str,
        source_type: str,
        source_id: str,
        summary: str,
        confidence: float | None = None,
        locator: str | None = None,
    ) -> Any:
        return tools.lg_learning_evidence_record(
            node_id=node_id,
            source_type=source_type,
            source_id=source_id,
            summary=summary,
            confidence=confidence,
            locator=locator,
        )

    # ---------------- Group 2: Document Deep Reading & Multimedia ----------------

    @mcp.tool(
        name="lg_document_read",
        description=(
            "文档深读 Harness 工具（PDF/PPTX/DOCX/XLSX/Markdown 等，支持未索引按需解析与原生图像回传）。"
            "action 可选：'inspect'(检查元数据)、'outline'(提取目录大纲)、'search'(全文定位)、"
            "'read'(按页/段精读)、'read_table'(读表格)、'read_image'(读取页面/插图并返回图片)、"
            "'scan'(多页速览)、'summary'(章节摘要)、'read_tool_result'(翻页阅读截断的工具结果)。"
            "参数可通过 arguments 或常用平铺字段（如 file_id, page_start/page, page_end, query）传入。"
        ),
    )
    def lg_document_read(
        action: str,
        arguments: dict[str, Any] | None = None,
        file_id: str | None = None,
        file_ids: list[str] | None = None,
        page: int | None = None,
        page_start: int | None = None,
        page_end: int | None = None,
        section: str | None = None,
        chunk_start: int | None = None,
        chunk_end: int | None = None,
        paragraph_start: int | None = None,
        paragraph_end: int | None = None,
        query: str | None = None,
        cursor: str | None = None,
        max_tokens: int | None = None,
        table_index: int | None = None,
        sheet: str | None = None,
        image_index: int | None = None,
        scan_id: str | None = None,
        task: str | None = None,
        batch_index: int | None = None,
        summary: str | None = None,
        findings: Any = None,
        error: str | None = None,
        batch_tokens: int | None = None,
        max_workers: int | None = None,
        result_ref: str | None = None,
        field: str | None = None,
        pattern: str | None = None,
        max_chars: int | None = None,
        locator: str | None = None,
        entry_path: str | None = None,
        limit: int | None = None,
    ) -> Any:
        return tools.lg_document_read(
            action=action,
            arguments=arguments,
            file_id=file_id,
            file_ids=file_ids,
            page=page,
            page_start=page_start,
            page_end=page_end,
            section=section,
            chunk_start=chunk_start,
            chunk_end=chunk_end,
            paragraph_start=paragraph_start,
            paragraph_end=paragraph_end,
            query=query,
            cursor=cursor,
            max_tokens=max_tokens,
            table_index=table_index,
            sheet=sheet,
            image_index=image_index,
            scan_id=scan_id,
            task=task,
            batch_index=batch_index,
            summary=summary,
            findings=findings,
            error=error,
            batch_tokens=batch_tokens,
            max_workers=max_workers,
            result_ref=result_ref,
            field=field,
            pattern=pattern,
            max_chars=max_chars,
            locator=locator,
            entry_path=entry_path,
            limit=limit,
        )

    @mcp.tool(
        name="lg_media_analyze",
        description=(
            "多媒体理解工具。action 可选：'analyze_image'（视觉分析指定图片文件）、"
            "'transcribe_audio'（音频转写为文字）。参数可通过 arguments 或 file_id/prompt/language 传入。"
        ),
    )
    def lg_media_analyze(
        action: str,
        arguments: dict[str, Any] | None = None,
        file_id: str | None = None,
        prompt: str | None = None,
        language: str | None = None,
        model_id: str | None = None,
    ) -> Any:
        return tools.lg_media_analyze(
            action=action,
            arguments=arguments,
            file_id=file_id,
            prompt=prompt,
            language=language,
            model_id=model_id,
        )

    # ---------------- Group 3: Interactive UI / Canvas / Charts / Widgets / SubApp ----------------

    @mcp.tool(
        name="lg_ui_stream",
        description=(
            "LearnGraph 原生流式 UI 排版工具（直接映射 ui_stream，支持 mount / patch / data / complete）。"
            "用于创建可交互文档、表格、图表、时间线、指标卡与服务端异步配图块。"
            "block_id 为必填项：首次 op='mount' 时指定简洁英文 slug（如 'binary-search-card'）并带 component/props/upsert 实际内容，"
            "后续使用同一 block_id 与返回的 revision 作为 base_revision 调用 op='patch'，结束调用 op='complete'。"
        ),
    )
    def lg_ui_stream(
        op: str,
        block_id: str | None = None,
        base_revision: int | None = None,
        component: str | None = None,
        props: dict[str, Any] | None = None,
        data_model: dict[str, Any] | None = None,
        checks: list[dict[str, Any]] | None = None,
        delete_paths: list[str] | None = None,
        upsert: dict[str, Any] | None = None,
        delete: dict[str, Any] | None = None,
        command: dict[str, Any] | None = None,
        protocol: str | None = None,
    ) -> Any:
        return tools.lg_ui_stream(
            op=op,
            block_id=block_id,
            base_revision=base_revision,
            component=component,
            props=props,
            data_model=data_model,
            checks=checks,
            delete_paths=delete_paths,
            upsert=upsert,
            delete=delete,
            command=command,
            protocol=protocol,
        )

    @mcp.tool(
        name="lg_canvas_magic_card",
        description=(
            "Magic Card 交互式 HTML 卡片与作品发布工具。action 可选："
            "'emit'（canvas_emit_magic_card 生成可交互 HTML 卡片并推送到聊天与作品库；arguments 必填 title 与 preview_html（完整自包含 HTML 文档），可选 fallback_text, height_mode('auto'|'aspect-ratio'|'fixed'|'bounded'), preferred_height, card_id）、"
            "'publish'（artifact_publish_card 归档发布卡片）、"
            "'contract'（canvas_get_render_contract 查询渲染契约与运行时库）。参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_canvas_magic_card(
        action: str = "emit",
        arguments: dict[str, Any] | None = None,
        title: str | None = None,
        preview_html: str | None = None,
        html: str | None = None,
        content: str | None = None,
        fallback_text: str | None = None,
        height_mode: str | None = None,
        preferred_height: int | None = None,
        card_id: str | None = None,
        artifact_id: str | None = None,
    ) -> Any:
        return tools.lg_canvas_magic_card(
            action=action,
            arguments=arguments,
            title=title,
            preview_html=preview_html,
            html=html,
            content=content,
            fallback_text=fallback_text,
            height_mode=height_mode,
            preferred_height=preferred_height,
            card_id=card_id,
            artifact_id=artifact_id,
        )

    @mcp.tool(
        name="lg_canvas_component",
        description=(
            "可信原生交互组件工具。action 可选：'emit'（canvas_emit_trusted_component 发射已授权组件卡片）、"
            "'list'（component_list 列出可用可信组件）。参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_canvas_component(
        action: str = "emit",
        arguments: dict[str, Any] | None = None,
        component: str | None = None,
        title: str | None = None,
        props: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
    ) -> Any:
        return tools.lg_canvas_component(
            action=action,
            arguments=arguments,
            component=component,
            title=title,
            props=props,
            data=data,
        )

    @mcp.tool(
        name="lg_chart",
        description=(
            "原生图表工具。action 可选：'create'（create_chart 生成可视化图表卡片）、"
            "'read'（read_chart 读取已有图表并回传原生图片供模型查看）。参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_chart(
        action: str = "create",
        arguments: dict[str, Any] | None = None,
        title: str | None = None,
        chart_type: str | None = None,
        spec: dict[str, Any] | None = None,
        data: Any = None,
        chart_id: str | None = None,
        file_id: str | None = None,
    ) -> Any:
        return tools.lg_chart(
            action=action,
            arguments=arguments,
            title=title,
            chart_type=chart_type,
            spec=spec,
            data=data,
            chart_id=chart_id,
            file_id=file_id,
        )

    @mcp.tool(
        name="lg_widget_show",
        description=(
            "原生交互小组件与设置卡片工具。action 可选："
            "'show_widget'（show_native_widget 展示原生交互控件）、"
            "'show_card'（show_interactive_card 展示交互确认/选择卡片）、"
            "'settings_search' / 'settings_read' / 'settings_present'（搜索、读取或向用户呈现设置修改卡）。"
            "参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_widget_show(
        action: str = "show_widget",
        arguments: dict[str, Any] | None = None,
        widget_type: str | None = None,
        title: str | None = None,
        props: dict[str, Any] | None = None,
        query: str | None = None,
        key: str | None = None,
        setting_key: str | None = None,
        value: Any = None,
    ) -> Any:
        return tools.lg_widget_show(
            action=action,
            arguments=arguments,
            widget_type=widget_type,
            title=title,
            props=props,
            query=query,
            key=key,
            setting_key=setting_key,
            value=value,
        )

    @mcp.tool(
        name="lg_subapp",
        description=(
            "双向交互子应用（SubApp）状态读写与事件分析工具。action 可选："
            "'observe'（subapp_observe 读取用户触发的子应用事件与当前状态）、"
            "'patch_state'（subapp_patch_state 通过 CAS 写入更新后的子应用状态）、"
            "'analyze_events'（subapp_analyze_events 分析历史交互事件）。参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_subapp(
        action: str,
        arguments: dict[str, Any] | None = None,
        subapp_session_id: str | None = None,
        session_id: str | None = None,
        state: dict[str, Any] | None = None,
        patch: dict[str, Any] | None = None,
        base_version: int | None = None,
        limit: int | None = None,
    ) -> Any:
        return tools.lg_subapp(
            action=action,
            arguments=arguments,
            subapp_session_id=subapp_session_id,
            session_id=session_id,
            state=state,
            patch=patch,
            base_version=base_version,
            limit=limit,
        )

    # ---------------- Group 4: Web, Papers, Images & Realtime Info ----------------

    @mcp.tool(
        name="lg_web_search",
        description=(
            "联网搜索工具（受当前会话 web_search 与 search_route 策略约束，结果自动合并到来源引用列表）。"
            "action 可选：'search'（search_web 单次搜索，可直接传 query 或在 arguments 中传）、"
            "'parallel_research'（parallel_web_research 多子查询并行调研）。"
        ),
    )
    def lg_web_search(
        action: str = "search",
        query: str | None = None,
        queries: list[str] | None = None,
        limit: int | None = None,
        max_results: int | None = None,
        time_range: str | None = None,
        topic: str | None = None,
        arguments: dict[str, Any] | None = None,
    ) -> Any:
        return tools.lg_web_search(
            action=action,
            query=query,
            queries=queries,
            limit=limit,
            max_results=max_results,
            time_range=time_range,
            topic=topic,
            arguments=arguments,
        )

    @mcp.tool(
        name="lg_web_fetch",
        description=(
            "网页正文抓取与外部资源获取工具（未授权域名会自动推送非阻塞网页抓取审批卡片，请提醒用户点击授权）。"
            "action 可选：'fetch'（fetch_web_page 抓取全文）、'monitor_check'（web_monitor_check 增量监测）、"
            "'download_image'（download_external_image 下载外链图片）、"
            "'download_github'（download_github_source 获取 GitHub 公开源码）。"
        ),
    )
    def lg_web_fetch(
        action: str = "fetch",
        url: str | None = None,
        max_chars: int | None = None,
        prompt: str | None = None,
        repo: str | None = None,
        path: str | None = None,
        branch: str | None = None,
        arguments: dict[str, Any] | None = None,
    ) -> Any:
        return tools.lg_web_fetch(
            action=action,
            url=url,
            max_chars=max_chars,
            prompt=prompt,
            repo=repo,
            path=path,
            branch=branch,
            arguments=arguments,
        )

    @mcp.tool(
        name="lg_browser_read",
        description=(
            "使用本机桌面无头浏览器或隔离沙箱浏览器渲染并读取动态网页全文（browser_read_page）。"
            "必填 url，可选 wait_ms / max_chars / profile_id。"
        ),
    )
    def lg_browser_read(
        url: str,
        wait_ms: int | None = None,
        max_chars: int | None = None,
        profile_id: str | None = None,
        arguments: dict[str, Any] | None = None,
    ) -> Any:
        return tools.lg_browser_read(
            url=url,
            wait_ms=wait_ms,
            max_chars=max_chars,
            profile_id=profile_id,
            arguments=arguments,
        )

    @mcp.tool(
        name="lg_paper_search",
        description=(
            "学术论文检索工具（直接映射 search_papers，支持 OpenAlex 与 arXiv）。"
            "参数：query（必填），provider('openalex'|'arxiv')，可选 max_results(1-20), year_from, year_to, author, open_access_only, sort('relevance'|'newest')。"
        ),
    )
    def lg_paper_search(
        query: str,
        provider: str = "openalex",
        max_results: int = 5,
        year_from: int | None = None,
        year_to: int | None = None,
        author: str = "",
        open_access_only: bool = False,
        sort: str = "relevance",
    ) -> Any:
        return tools.lg_paper_search(
            query=query,
            provider=provider,
            max_results=max_results,
            year_from=year_from,
            year_to=year_to,
            author=author,
            open_access_only=open_access_only,
            sort=sort,
        )

    @mcp.tool(
        name="lg_paper_read",
        description=(
            "精读学术论文元数据、摘要与开放获取正文（直接映射 read_paper）。"
            "参数：provider('openalex'|'arxiv') 与 paper_id（均必填）。"
        ),
    )
    def lg_paper_read(provider: str, paper_id: str) -> Any:
        return tools.lg_paper_read(provider=provider, paper_id=paper_id)

    @mcp.tool(
        name="lg_image_tools",
        description=(
            "图片搜索与 AI 生图工具。action 可选：'search'（search_images 按 query 搜图）、"
            "'generate'（generate_image 文生图/图生图并生成图片产物）。参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_image_tools(
        action: str = "search",
        arguments: dict[str, Any] | None = None,
        query: str | None = None,
        prompt: str | None = None,
        title: str | None = None,
        limit: int | None = None,
        size: str | None = None,
        source_file_ids: list[str] | None = None,
    ) -> Any:
        return tools.lg_image_tools(
            action=action,
            arguments=arguments,
            query=query,
            prompt=prompt,
            title=title,
            limit=limit,
            size=size,
            source_file_ids=source_file_ids,
        )

    @mcp.tool(
        name="lg_realtime_info",
        description=(
            "实时基础信息查询工具。action 可选：'time'（get_current_time 当前时间）、"
            "'location'（get_user_location 用户位置）、'weather'（get_weather 天气预报并渲染原生天气卡）、"
            "'news'（get_news 近期新闻订阅）。参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_realtime_info(
        action: str,
        arguments: dict[str, Any] | None = None,
        city: str | None = None,
        location: str | None = None,
        query: str | None = None,
        timezone: str | None = None,
        topic: str | None = None,
        limit: int | None = None,
    ) -> Any:
        return tools.lg_realtime_info(
            action=action,
            arguments=arguments,
            city=city,
            location=location,
            query=query,
            timezone=timezone,
            topic=topic,
            limit=limit,
        )

    # ---------------- Group 5: Workspace Code, Desktop Terminal & Sandbox ----------------

    @mcp.tool(
        name="lg_desktop_workspace",
        description=(
            "在 LearnGraph 授权的本机桌面工作区内进行代码/文件读写、符号分析、预览与 Web App 发布（严格走 LearnGraph 原生权限边界）。"
            "action 可选：list_files, read_file, glob, grep, write_file, edit_file, apply_patch, "
            "file_outline, file_summary, read_symbol, file_diff, replace_symbol, publish_file, "
            "preview_start, preview_status, preview_stop, validate_web_app, validate_interaction_contract, "
            "publish_web_app, frontend_build, frontend_verify。参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_desktop_workspace(
        action: str,
        arguments: dict[str, Any] | None = None,
        path: str | None = None,
        file_path: str | None = None,
        pattern: str | None = None,
        query: str | None = None,
        content: str | None = None,
        symbol: str | None = None,
        cwd: str | None = None,
        limit: int | None = None,
    ) -> Any:
        return tools.lg_desktop_workspace(
            action=action,
            arguments=arguments,
            path=path,
            file_path=file_path,
            pattern=pattern,
            query=query,
            content=content,
            symbol=symbol,
            cwd=cwd,
            limit=limit,
        )

    @mcp.tool(
        name="lg_desktop_exec",
        description=(
            "在 LearnGraph 授权的本机桌面工作区内执行受控终端命令与进程管理（严格走 LearnGraph desktop_shell 权限边界，实时推送命令输出）。"
            "action 可选：shell_action, shell_exec, run_command, get_command, stop_command, list_processes, wait_commands。"
            "参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_desktop_exec(
        action: str,
        arguments: dict[str, Any] | None = None,
        command: str | None = None,
        cmd: str | None = None,
        cwd: str | None = None,
        timeout: int | None = None,
        command_id: str | None = None,
        pid: int | None = None,
    ) -> Any:
        return tools.lg_desktop_exec(
            action=action,
            arguments=arguments,
            command=command,
            cmd=cmd,
            cwd=cwd,
            timeout=timeout,
            command_id=command_id,
            pid=pid,
        )

    @mcp.tool(
        name="lg_sandbox",
        description=(
            "在 LearnGraph Docker 隔离沙箱内执行代码、文件操作、子代理、Notebook、Git 与 Web App 校验发布（自动流式推送命令输出与审批卡）。"
            "action 可传 sandbox_* 完整名或去掉前缀的简名（如 exec, read_file, write_file, edit_file, list_files, "
            "grep, apply_patch, publish_file, publish_image, validate_web_app, validate_interaction_contract, "
            "publish_web_app, env_info, get_job, cancel_job, read_result, notebook, git, subagent 等，以及 frontend_build / frontend_verify）。"
            "参数可通过 arguments 或平铺字段传入。"
        ),
    )
    def lg_sandbox(
        action: str,
        arguments: dict[str, Any] | None = None,
        command: str | None = None,
        cmd: str | None = None,
        code: str | None = None,
        path: str | None = None,
        file_path: str | None = None,
        content: str | None = None,
        pattern: str | None = None,
        query: str | None = None,
        job_id: str | None = None,
        result_ref: str | None = None,
    ) -> Any:
        return tools.lg_sandbox(
            action=action,
            arguments=arguments,
            command=command,
            cmd=cmd,
            code=code,
            path=path,
            file_path=file_path,
            content=content,
            pattern=pattern,
            query=query,
            job_id=job_id,
            result_ref=result_ref,
        )

    # ---------------- Group 6: Discovery, External MCP, Skills & Universal Invoke ----------------

    @mcp.tool(
        name="lg_capability_search",
        description=(
            "渐进发现当前工作区的全部可用能力：内置长尾工具（飞书、IM 消息、定时任务、表情包、只读管理诊断、语音练习等）、"
            "所有已授权外部 MCP Server 工具/资源/提示词、以及全部 Agent Skills。"
            "返回精确的 tool_name、说明与参数 schema 摘要，供 lg_runtime_invoke 直接调用。"
        ),
    )
    def lg_capability_search(
        query: str = "",
        family: str | None = None,
        kinds: list[str] | None = None,
        limit: int = 12,
    ) -> str:
        return tools.lg_capability_search(
            query=query, family=family, kinds=kinds, limit=limit
        )

    @mcp.tool(
        name="lg_runtime_invoke",
        description=(
            "通用安全委托执行器：直接调用通过 lg_capability_search 发现的任意 LearnGraph 内置长尾工具"
            "（如 feishu_* / send_im_message / im_channel_status / lg_scheduled_tasks / search_stickers / send_sticker / "
            "voice_practice_create / list_providers / get_usage_summary 等）、动态外部 MCP 工具（lg_mcp_<20hex>）、"
            "MCP 资源/提示词（lg_mcp_read_resource / lg_mcp_get_prompt）或 Skill 工具（lg_skill_<20hex>）。"
            "所有调用均严格经由 AgentToolRuntime 权限与授权校验。"
        ),
    )
    def lg_runtime_invoke(
        tool_name: str,
        arguments: dict[str, Any] | None = None,
    ) -> Any:
        return tools.lg_runtime_invoke(tool_name=tool_name, arguments=arguments)

    @mcp.tool(
        name="lg_skill_manage",
        description=(
            "Agent Skills 管理与执行工具。action 可选："
            "'list'（列出可用 Skills）、'read'（读取 SKILL.md 与引用文档）、'used'（声明触发了某个 Skill）、"
            "'run_script'（在授权沙箱/桌面运行官方 Skill 脚本）、'manage_read' / 'install' / 'create' / 'write_file' / "
            "'set_enabled' / 'delete_request'（管理操作）。参数可通过 arguments 或常用平铺字段（如 skill_key, path, script）传入。"
        ),
    )
    def lg_skill_manage(
        action: str = "list",
        arguments: dict[str, Any] | None = None,
        skill_key: str | None = None,
        key: str | None = None,
        name: str | None = None,
        path: str | None = None,
        file_path: str | None = None,
        script: str | None = None,
        script_path: str | None = None,
        content: str | None = None,
        enabled: bool | None = None,
        reason: str | None = None,
        query: str | None = None,
        source_url: str | None = None,
        limit: int | None = None,
    ) -> Any:
        return tools.lg_skill_manage(
            action=action,
            arguments=arguments,
            skill_key=skill_key,
            key=key,
            name=name,
            path=path,
            file_path=file_path,
            script=script,
            script_path=script_path,
            content=content,
            enabled=enabled,
            reason=reason,
            query=query,
            source_url=source_url,
            limit=limit,
        )

    return mcp, tools


class EmbeddedMCPServer:
    """Lifecycle wrapper hosting FastMCP on an ephemeral 127.0.0.1 loopback port."""

    def __init__(
        self,
        registry: TurnContextRegistry,
        settings: Settings | None = None,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
    ) -> None:
        self.registry = registry
        self.settings = settings
        self.host = host
        self._requested_port = port
        self.mcp, self.tools = build_learngraph_fastmcp(registry, settings=settings)
        self._sock: socket.socket | None = None
        self._server: uvicorn.Server | None = None
        self._thread: threading.Thread | None = None
        self._port: int | None = None

    @property
    def port(self) -> int:
        if self._port is None:
            raise RuntimeError("EmbeddedMCPServer has not been started")
        return self._port

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}/mcp"

    @property
    def is_running(self) -> bool:
        return (
            self._server is not None
            and self._thread is not None
            and self._thread.is_alive()
        )

    def start(self, *, startup_timeout: float = 10.0) -> str:
        """Start uvicorn serving the FastMCP ASGI app in a background thread."""
        if self.is_running:
            return self.url

        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((self.host, self._requested_port))
        sock.listen(64)
        sock.setblocking(False)
        bound_port = int(sock.getsockname()[1])

        raw_app = self.mcp.http_app(
            path="/mcp",
            transport="http",
            stateless_http=True,
        )
        authed_app = ACPTokenAuthMiddleware(raw_app, self.registry)

        config = uvicorn.Config(
            app=authed_app,
            host=self.host,
            port=bound_port,
            log_level="warning",
            access_log=False,
            lifespan="on",
        )
        server = uvicorn.Server(config)
        # Never install process signal handlers from a background thread.
        server.install_signal_handlers = lambda: None  # type: ignore[method-assign]

        def _serve() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            try:
                loop.run_until_complete(server.serve(sockets=[sock]))
            except Exception:
                logger.exception("Embedded LearnGraph MCP server exited unexpectedly")
            finally:
                try:
                    loop.close()
                except Exception:
                    pass

        thread = threading.Thread(
            target=_serve,
            name=f"learngraph-acp-mcp-{bound_port}",
            daemon=True,
        )
        self._sock = sock
        self._server = server
        self._thread = thread
        self._port = bound_port
        thread.start()

        deadline = time.monotonic() + startup_timeout
        while not server.started:
            if not thread.is_alive():
                self.stop()
                raise RuntimeError("Embedded LearnGraph MCP server failed to start")
            if time.monotonic() > deadline:
                self.stop()
                raise TimeoutError(
                    "Timed out waiting for embedded LearnGraph MCP server"
                )
            time.sleep(0.02)

        logger.info("Embedded LearnGraph ACP MCP server listening at %s", self.url)
        return self.url

    def stop(self, *, shutdown_timeout: float = 5.0) -> None:
        server = self._server
        thread = self._thread
        sock = self._sock
        self._server = None
        self._thread = None
        self._sock = None
        self._port = None

        if server is not None:
            server.should_exit = True
        if thread is not None and thread.is_alive():
            thread.join(timeout=shutdown_timeout)
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass
