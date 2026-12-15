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
                    {"error": "unauthorized_acp_token", "message": "Missing or invalid X-LG-ACP-Token"},
                    status_code=401,
                )
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


class LearnGraphMCPTools:
    """Domain-backed implementation of the 15 (+1 memory write) core ``lg_*`` tools."""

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
            session_id=f"acp-{ctx.chat_session_id}",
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
            session_id=f"acp-{ctx.chat_session_id}",
            external_web_search_enabled=False,
        )

    def _exec_runtime_tool(
        self,
        db: Session,
        ctx: TurnContext,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
        runtime = self._build_runtime(db, ctx)
        tool_call = {
            "id": f"acp_{tool_name}",
            "type": "function",
            "function": {
                "name": tool_name,
                "arguments": json.dumps(arguments, ensure_ascii=False),
            },
        }
        return runtime.execute(
            tool_call,
            allowed_domains=[],
            chat_session_id=ctx.chat_session_id,
            assistant_message_id=ctx.assistant_message_id,
            assistant_version_id=ctx.assistant_version_id,
            source_message_id=ctx.user_message_id,
            model_supports_image_input=True,
        )

    # 1. lg_workspace_search
    def lg_workspace_search(
        self,
        *,
        query: str,
        kind: str = "all",
        limit: int = 20,
        offset: int = 0,
        _token: str | None = None,
    ) -> str:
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
                result: dict[str, Any] = {"ok": True, "query": q, "kind": normalized_kind}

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
                    graph_stmt = select(Graph).where(Graph.workspace_id == ctx.workspace_id)
                    if pattern:
                        graph_stmt = graph_stmt.where(
                            or_(Graph.title.ilike(pattern), Graph.id.ilike(pattern))
                        )
                    graphs = db.scalars(
                        graph_stmt.order_by(Graph.updated_at.desc()).limit(bounded_limit * 2)
                    ).all()
                    visible_graphs = []
                    for g in graphs:
                        if auth.can_access_resource(ws_ctx.workspace, "graph", g.id, "read"):
                            visible_graphs.append(
                                {
                                    "id": g.id,
                                    "goal_id": g.goal_id,
                                    "title": g.title,
                                    "status": g.status,
                                    "revision": g.revision,
                                    "updated_at": g.updated_at.isoformat() if g.updated_at else None,
                                }
                            )
                            if len(visible_graphs) >= bounded_limit:
                                break
                    result["graphs"] = visible_graphs

                if normalized_kind in {"all", "goal"}:
                    goal_stmt = select(Goal).where(Goal.workspace_id == ctx.workspace_id)
                    if pattern:
                        goal_stmt = goal_stmt.where(
                            or_(
                                Goal.title.ilike(pattern),
                                Goal.raw_prompt.ilike(pattern),
                                Goal.intent.ilike(pattern),
                            )
                        )
                    goals = db.scalars(
                        goal_stmt.order_by(Goal.updated_at.desc()).limit(bounded_limit * 2)
                    ).all()
                    visible_goals = []
                    for goal in goals:
                        if auth.can_access_resource(ws_ctx.workspace, "goal", goal.id, "read"):
                            visible_goals.append(
                                {
                                    "id": goal.id,
                                    "title": goal.title,
                                    "status": goal.status,
                                    "intent": goal.intent,
                                    "time_limit": goal.time_limit,
                                    "updated_at": goal.updated_at.isoformat() if goal.updated_at else None,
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
                        note_stmt.order_by(StudyNote.updated_at.desc()).limit(bounded_limit)
                    ).all()
                    result["notes"] = [
                        {
                            "id": n.id,
                            "title": n.title,
                            "revision": n.revision,
                            "updated_at": n.updated_at.isoformat() if n.updated_at else None,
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
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            args: dict[str, Any] = {}
            if goal_id:
                args["goal_id"] = goal_id
            with self._open_db(ctx) as db:
                content, _meta, _sources = self._exec_runtime_tool(
                    db, ctx, "lg_goal_read", args
                )
                return _truncate_json(json.loads(content))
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
    ) -> str:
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
            with self._open_db(ctx) as db:
                content, _meta, _sources = self._exec_runtime_tool(
                    db, ctx, "lg_goal_create", args
                )
                return _truncate_json(json.loads(content))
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
    ) -> str:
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
            with self._open_db(ctx) as db:
                content, _meta, _sources = self._exec_runtime_tool(
                    db, ctx, "lg_goal_confirm", args
                )
                return _truncate_json(json.loads(content))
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
                    tokens = [t for t in re.split(r"[\s,，、/;；:：|]+", normalized_query) if t]
                    if tokens:
                        matched = [
                            node
                            for node in nodes
                            if any(
                                t in node.label.casefold()
                                or (node.description and t in node.description.casefold())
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
                                **GraphNodeView.model_validate(node).model_dump(mode="json"),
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

    def _emit_graph_side_effect(
        self,
        ctx: TurnContext,
        tool_name: str,
        parsed_result: dict[str, Any],
        meta: dict[str, Any],
    ) -> None:
        graph_change_set_id = meta.get("graph_change_set_id") or parsed_result.get(
            "proposal_id"
        )
        artifact = meta.get("artifact")
        if graph_change_set_id:
            ctx.emit_side_effect(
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
                }
            )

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
    ) -> str:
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
            with self._open_db(ctx) as db:
                content, meta, _sources = self._exec_runtime_tool(
                    db, ctx, "lg_graph_create", args
                )
                parsed = json.loads(content)
                if meta.get("status") == "completed":
                    self._emit_graph_side_effect(ctx, "lg_graph_create", parsed, meta)
                return _truncate_json(parsed)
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
    ) -> str:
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
            with self._open_db(ctx) as db:
                content, meta, _sources = self._exec_runtime_tool(
                    db, ctx, "lg_graph_propose_change", args
                )
                parsed = json.loads(content)
                if meta.get("status") == "completed":
                    self._emit_graph_side_effect(
                        ctx, "lg_graph_propose_change", parsed, meta
                    )
                return _truncate_json(parsed)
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
        _token: str | None = None,
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            bounded_limit = max(1, min(100, int(limit)))
            with self._open_db(ctx) as db:
                ws_ctx = self._build_workspace_context(db, ctx)
                from app.services.authorization import AuthorizationService
                from app.services.learning import EvidenceService

                authz = AuthorizationService(db, ws_ctx.principal)
                if node_id and not authz.can_access_bindings(
                    ws_ctx.workspace, "read", node_id=str(node_id)
                ):
                    raise AppError(404, "graph_node_not_found", "Graph node was not found")
                mastery = EvidenceService(
                    db, ctx.workspace_id, ctx.actor_id
                ).mastery()
                visible = [
                    item
                    for item in mastery
                    if (not node_id or item.node_id == node_id)
                    and authz.can_access_bindings(
                        ws_ctx.workspace, "read", node_id=item.node_id
                    )
                ]
                return _truncate_json(
                    {
                        "ok": True,
                        "mastery": [
                            item.model_dump(mode="json") for item in visible[:bounded_limit]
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
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            with self._open_db(ctx) as db:
                from app.services.study_notes import Notes

                result, images = Notes(db, ctx.workspace_id, ctx.actor_id).run_tool(
                    "read_study_note",
                    {"note_id": note_id, "offset": max(0, int(offset))},
                )
                return _truncate_json(
                    {"ok": True, **result, "drawing_image_count": len(images)}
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

    # 14a. lg_memory_search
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
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            normalized_mode = (mode or "history").strip().casefold()
            with self._open_db(ctx) as db:
                if normalized_mode == "timeline" or (not query.strip() and (time_query or start_at or end_at)):
                    args: dict[str, Any] = {"limit": max(1, min(100, int(limit)))}
                    if time_query:
                        args["time_query"] = time_query
                    if start_at:
                        args["start_at"] = start_at
                    if end_at:
                        args["end_at"] = end_at
                    if timezone_name:
                        args["timezone_name"] = timezone_name
                    content, _meta, _sources = self._exec_runtime_tool(
                        db, ctx, "query_memory_timeline", args
                    )
                else:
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
                    content, _meta, _sources = self._exec_runtime_tool(
                        db, ctx, "search_conversation_history", args
                    )
                return _truncate_json(json.loads(content))
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 14b. lg_memory_propose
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
    ) -> str:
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
            with self._open_db(ctx) as db:
                raw, meta, _sources = self._exec_runtime_tool(
                    db, ctx, "propose_memory_draft", args
                )
                parsed = json.loads(raw)
                if isinstance(meta.get("native_widget"), dict):
                    ctx.emit_side_effect(
                        {
                            "type": "native_widget",
                            "tool_name": "lg_memory_propose",
                            "native_widget": meta["native_widget"],
                        }
                    )
                return _truncate_json(parsed)
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)

    # 15. lg_file_search_and_read
    def lg_file_search_and_read(
        self,
        *,
        action: str = "list",
        query: str | None = None,
        file_id: str | None = None,
        resource_kind: str = "file",
        page: int | None = None,
        page_end: int | None = None,
        locator: str | None = None,
        max_chars: int = 4000,
        limit: int = 8,
        session_id: str | None = None,
        _token: str | None = None,
    ) -> str:
        ctx = self.resolve_turn_context(_token)
        try:
            normalized_action = (action or "list").strip().casefold()
            with self._open_db(ctx) as db:
                from app.services.learning_resource_tools import execute_resource_tool

                if normalized_action == "list":
                    args: dict[str, Any] = {}
                    if session_id:
                        args["session_id"] = session_id
                    content, _meta, _sources = self._exec_runtime_tool(
                        db, ctx, "list_session_files", args
                    )
                    return _truncate_json(json.loads(content))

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
                    )
                    return _truncate_json(res)

                if normalized_action == "read":
                    if not file_id:
                        return _truncate_json(
                            {"ok": False, "code": "invalid_tool_arguments", "error": "file_id is required for action='read'"}
                        )
                    if page is not None or locator is not None or resource_kind == "source":
                        read_args: dict[str, Any] = {
                            "resource_kind": resource_kind,
                            "resource_id": file_id,
                            "max_chars": max(200, min(12_000, int(max_chars))),
                        }
                        if page is not None:
                            read_args["page"] = int(page)
                        if page_end is not None:
                            read_args["page_end"] = int(page_end)
                        if locator is not None:
                            read_args["locator"] = locator
                        res = execute_resource_tool(
                            db=db,
                            workspace_id=ctx.workspace_id,
                            user_id=ctx.actor_id,
                            name="resource_read",
                            arguments=read_args,
                        )
                        return _truncate_json(res)
                    content, _meta, _sources = self._exec_runtime_tool(
                        db,
                        ctx,
                        "read_session_file",
                        {"file_id": file_id, "target": "context"},
                    )
                    return _truncate_json(json.loads(content))

                return _truncate_json(
                    {
                        "ok": False,
                        "code": "invalid_tool_arguments",
                        "error": f"Unsupported action '{action}'. Use list, search, inspect, or read.",
                    }
                )
        except ToolError:
            raise
        except Exception as exc:
            return _error_json(exc)


def build_learngraph_fastmcp(
    registry: TurnContextRegistry,
    settings: Settings | None = None,
) -> tuple[FastMCP, LearnGraphMCPTools]:
    """Build the FastMCP server and register all LearnGraph domain tools."""
    mcp = FastMCP(
        ACP_MCP_SERVER_NAME,
        instructions=(
            "LearnGraph domain MCP server. Every call is authenticated by "
            "X-LG-ACP-Token and scoped strictly to the active LearnGraph workspace."
        ),
    )
    tools = LearnGraphMCPTools(registry, settings=settings)

    @mcp.tool(
        name="lg_workspace_search",
        description="跨当前工作区的图谱、学习目标、会话、消息、文件与学习笔记进行检索。",
    )
    def lg_workspace_search(
        query: str,
        kind: str = "all",
        limit: int = 20,
        offset: int = 0,
    ) -> str:
        return tools.lg_workspace_search(query=query, kind=kind, limit=limit, offset=offset)

    @mcp.tool(
        name="lg_goal_read",
        description="读取当前会话绑定的学习目标（Goal）及其关联图谱信息。",
    )
    def lg_goal_read(goal_id: str | None = None) -> str:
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
    ) -> str:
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
    ) -> str:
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
    ) -> str:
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
    ) -> str:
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
        description="查询有证据支撑的知识节点掌握度与复习进度。",
    )
    def lg_learning_mastery_read(
        node_id: str | None = None,
        limit: int = 100,
    ) -> str:
        return tools.lg_learning_mastery_read(node_id=node_id, limit=limit)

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
        description="按 offset 分页读取学习笔记正文、块 ID 与附件信息。",
    )
    def lg_study_note_read(note_id: str, offset: int = 0) -> str:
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
    ) -> str:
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
        description="提交一条待审阅的学习记忆草稿（支持 CREATE/UPDATE/DELETE）。",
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
    ) -> str:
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
            "检索/列出会话附件与资料库并精确读段。"
            "action='list' 列出会话文件；'search' 按 query 检索文件与文本块；"
            "'inspect' 查看材料摘要；'read' 按 file_id（及可选 page/locator）读取原文。"
        ),
    )
    def lg_file_search_and_read(
        action: str = "list",
        query: str | None = None,
        file_id: str | None = None,
        resource_kind: str = "file",
        page: int | None = None,
        page_end: int | None = None,
        locator: str | None = None,
        max_chars: int = 4000,
        limit: int = 8,
        session_id: str | None = None,
    ) -> str:
        return tools.lg_file_search_and_read(
            action=action,
            query=query,
            file_id=file_id,
            resource_kind=resource_kind,
            page=page,
            page_end=page_end,
            locator=locator,
            max_chars=max_chars,
            limit=limit,
            session_id=session_id,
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
                raise TimeoutError("Timed out waiting for embedded LearnGraph MCP server")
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
