"""ModelProviderPort adapter and SSE chat stream runner backed by Antigravity ACP."""

from __future__ import annotations

import base64
import json
import logging
import mimetypes
import re
import subprocess
import tempfile
import time
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

from acp.schema import ImageContentBlock, TextContentBlock
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.acp.client import ACPSessionPool, _build_sanitized_subprocess_env
from app.acp.config import (
    ACP_DEFAULT_MODEL,
    ACP_PROVIDER_TYPE,
    ACPSettings,
    acp_model_capability_snapshot,
)
from app.acp.context_registry import TurnContext
from app.core.errors import AppError
from app.domain.models import (
    ChatSession,
    FileRecord,
    Goal,
    Graph,
    GraphChangeSet,
    GraphNode,
    Message,
    MessageControl,
    MessagePartRecord,
    MessageSubmission,
    MessageVersion,
    utc_now,
)
from app.domain.schemas.chat import (
    MessageCreateRequest,
    MessagePart,
    MessageRetryRequest,
)
from app.providers.model_options import ModelCallOptions
from app.providers.ports.model import (
    ProviderChatMessage,
    ProviderStreamEvent,
    ProviderUsage,
)
from app.services.graph_changes import GraphChangeSetService
from app.services.mastery import MasteryService
from app.services.rich_response import UICommandEvent, rich_events

logger = logging.getLogger(__name__)

_JSON_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)

_ACP_TUTOR_SYSTEM_PROMPT = """\
你是 LearnGraph 的 AI 学习导师，正在通过 Antigravity ACP 协议为当前工作区提供辅导。

### 可用的 LearnGraph 专属 MCP 工具（ServerName="learngraph"）
- `lg_workspace_search`: 跨图谱、目标、会话、消息、文件与笔记搜索。
- `lg_goal_read` / `lg_goal_create` / `lg_goal_confirm`: 读取、创建草稿或确认当前会话的学习目标（`lg_goal_create` 参数：`title`, 可选 `intent`/`time_limit`/`desired_outcome`；`lg_goal_confirm` 无必填参数，直接确认当前会话绑定目标）。
- `lg_graph_read`: 读取当前知识图谱的完整节点、边与学习状态。
- `lg_graph_create` / `lg_graph_propose_change`: 生成新图谱或增量修改图谱的待审核提案卡片（不会直接改写正式图谱，需用户确认）。调用 `lg_graph_create` 前需确保当前会话目标已 confirmed；必填参数 `graph_title`, `summary`, `nodes`, `edges`：每个节点为 `{"ref","change":"add","label","description","node_type":"root"|"concept","rationale"}`（有且仅有一个 `node_type="root"`），每条边为 `{"source_ref","target_ref","relation":"contains"|"prerequisite"|"relates_to","rationale"}`（每个非 root 节点都必须通过 `contains` 边连通到 root，可额外叠加 `prerequisite` 边）。
- `lg_learning_mastery_read`: 查询节点掌握度与证据。
- `lg_review_list_due`: 查询到期复习节点。
- `lg_practice_wrong_book`: 查询错题本与今日练习计划。
- `lg_study_notes_list` / `lg_study_note_read` / `lg_study_note_suggest`: 列出、读取或批注学习笔记。
- `lg_memory_search` / `lg_memory_propose`: 检索历史对话/记忆时间线，或写入待审阅记忆草稿。
- `lg_file_search_and_read`: 列出/检索/精确阅读会话附件与资料库原文。

### 重要约束
- 只使用上述 `learngraph` MCP 工具访问学习数据，绝不尝试读写宿主机本地文件或执行系统命令。
- 涉及用户目标、图谱、笔记、错题、资料时，优先调用对应 `lg_*` 工具核实真实数据后再回答，不要凭空编造。

### LearnGraph 原生富媒体语法（按需使用）
- 矢量图解可使用流式 `:::svg 唯一ID` NDJSON 块（不要加代码围栏；首行 header 含 viewBox 和 title，后续每行一个节点对象，以独立行 `:::` 结束）：
  :::svg example
  {"viewBox":[0,0,800,420],"title":"概念图解"}
  {"id":"box1","tag":"rect","attrs":{"x":40,"y":40,"width":180,"height":72,"rx":12,"fill":"#e8f0fe","stroke":"#1a73e8"}}
  {"id":"txt1","tag":"text","attrs":{"x":130,"y":82,"text-anchor":"middle","font-size":16},"text":"核心概念"}
  :::
- 交互式组件/卡片可使用 `:::ui` 或 `:::magic_card` 块（遵循 LearnGraph 原生流式声明格式）。
"""


def _extract_json_from_cli_stdout(raw: str) -> tuple[dict[str, Any], ProviderUsage]:
    """Parse ``agy -p --output-format json`` stdout into (result_dict, usage)."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("Empty JSON output from agy CLI")

    usage: ProviderUsage = {}
    parsed: Any = None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        # Try last JSON line (NDJSON / banner prefix) or fenced JSON block.
        fence = _JSON_FENCE_RE.search(text)
        if fence:
            parsed = json.loads(fence.group(1).strip())
        else:
            for line in reversed([ln.strip() for ln in text.splitlines() if ln.strip()]):
                try:
                    parsed = json.loads(line)
                    break
                except json.JSONDecodeError:
                    continue
            if parsed is None:
                raise

    if isinstance(parsed, dict):
        raw_usage = parsed.get("usage")
        if isinstance(raw_usage, dict):
            usage = {
                "input_tokens": int(raw_usage.get("input_tokens") or raw_usage.get("inputTokens") or 0),
                "output_tokens": int(raw_usage.get("output_tokens") or raw_usage.get("outputTokens") or 0),
                "cached_input_tokens": int(
                    raw_usage.get("cached_input_tokens")
                    or raw_usage.get("cachedReadTokens")
                    or raw_usage.get("cache_read_input_tokens")
                    or 0
                ),
                "reasoning_tokens": int(
                    raw_usage.get("reasoning_tokens")
                    or raw_usage.get("thoughtTokens")
                    or 0
                ),
            }

        for envelope_key in ("structured_output", "structuredOutput", "result", "response", "text", "content"):
            if envelope_key not in parsed:
                continue
            inner = parsed[envelope_key]
            if isinstance(inner, dict):
                return inner, usage
            if isinstance(inner, str) and inner.strip():
                inner_text = inner.strip()
                fence = _JSON_FENCE_RE.search(inner_text)
                if fence:
                    inner_text = fence.group(1).strip()
                try:
                    decoded = json.loads(inner_text)
                    if isinstance(decoded, dict):
                        return decoded, usage
                except json.JSONDecodeError:
                    pass
        return parsed, usage

    raise ValueError(f"Expected JSON object from agy CLI, got {type(parsed).__name__}")


def _resolve_cli_model_and_effort(
    model_id: str,
    thinking_mode: str | None,
) -> tuple[str, str | None]:
    """Map LearnGraph (model_id, thinking_mode) to ``agy -p`` flags."""
    base = (model_id or ACP_DEFAULT_MODEL).strip()
    effort = (thinking_mode or "").strip().casefold()
    if effort in {"low", "medium", "high", "xhigh", "max"}:
        return base, effort
    return base, None


class ACPModelProvider:
    """``ModelProviderPort`` implementation backed by local ``agy`` CLI / ACP."""

    def __init__(
        self,
        *,
        provider_id: str,
        model_id: str = ACP_DEFAULT_MODEL,
        provider_type: str = ACP_PROVIDER_TYPE,
        context_window_tokens: int = 1_048_576,
        max_output_tokens: int = 65_536,
        supports_image_input: bool = True,
        image_input_mode: str = "native",
        call_options: ModelCallOptions | None = None,
        capabilities: dict[str, Any] | None = None,
        acp_settings: ACPSettings | None = None,
        binary_path: str | None = None,
        timeout_seconds: float = 180.0,
        **_: Any,
    ) -> None:
        self.provider_id = provider_id
        self.provider_type = provider_type
        self.model_id = (model_id or ACP_DEFAULT_MODEL).strip()
        self.acp_settings = acp_settings or ACPSettings.from_env(binary_override=binary_path)
        self._binary_override = binary_path
        self.timeout_seconds = timeout_seconds

        self.available = True
        self.remote_capability = True
        self.supports_structured_chat = True
        self.supports_image_input = bool(supports_image_input)
        self.image_input_mode = image_input_mode or "native"
        self.context_window_tokens = int(context_window_tokens or 1_048_576)
        self.max_output_tokens = int(max_output_tokens or 65_536)
        self.call_options = call_options
        self.thinking_mode = (
            call_options.thinking_mode if call_options is not None else "off"
        )
        self.actual_reasoning_effort = (
            call_options.actual_reasoning_effort if call_options is not None else None
        )
        self.search_route = (
            call_options.search_route if call_options is not None else "disabled"
        )
        self.capabilities = dict(
            capabilities or acp_model_capability_snapshot(self.model_id)
        )
        self.last_usage: ProviderUsage = {}
        self.last_request_id: str | None = None
        self.last_sources: list[dict[str, Any]] = []

    def _require_binary(self) -> str:
        binary = self._binary_override or self.acp_settings.resolve_binary_path()
        if not binary:
            raise AppError(
                503,
                "acp_binary_unavailable",
                "Antigravity ACP binary ('agy') is not available on this host",
            )
        return binary

    def generate_json(
        self,
        prompt: str,
        schema_name: str,
        schema: dict[str, Any],
    ) -> dict[str, Any]:
        """Run non-interactive structured JSON generation via ``agy -p --json-schema``."""
        binary = self._require_binary()
        cli_model, effort = _resolve_cli_model_and_effort(
            self.model_id,
            str(self.actual_reasoning_effort or self.thinking_mode or ""),
        )
        env = _build_sanitized_subprocess_env()
        with tempfile.TemporaryDirectory(prefix="lg-acp-json-") as tmpdir:
            schema_path = Path(tmpdir) / f"{schema_name or 'schema'}.json"
            schema_path.write_text(
                json.dumps(schema, ensure_ascii=False),
                encoding="utf-8",
            )
            cmd = [
                binary,
                "-p",
                "--model",
                cli_model,
                "--output-format",
                "json",
                "--json-schema",
                str(schema_path),
                "--disable-slash-commands",
            ]
            if effort:
                cmd.extend(["--effort", effort])
            proc = subprocess.run(
                cmd,
                input=prompt,
                text=True,
                capture_output=True,
                cwd=tmpdir,
                env=env,
                timeout=self.timeout_seconds,
                check=False,
            )
            if proc.returncode != 0:
                stderr = (proc.stderr or proc.stdout or "").strip()[:800]
                raise AppError(
                    502,
                    "acp_generate_json_failed",
                    f"Antigravity ACP JSON generation failed (exit {proc.returncode}): {stderr}",
                )
            data, usage = _extract_json_from_cli_stdout(proc.stdout)
            self.last_usage = usage
            self.last_request_id = f"acp-json-{uuid4().hex[:12]}"
            return data

    def stream_answer(self, prompt: str) -> Iterable[str]:
        """Stream a plain text completion via ``agy -p --output-format text``."""
        binary = self._require_binary()
        cli_model, effort = _resolve_cli_model_and_effort(
            self.model_id,
            str(self.actual_reasoning_effort or self.thinking_mode or ""),
        )
        env = _build_sanitized_subprocess_env()
        with tempfile.TemporaryDirectory(prefix="lg-acp-text-") as tmpdir:
            cmd = [
                binary,
                "-p",
                "--model",
                cli_model,
                "--output-format",
                "text",
                "--disable-slash-commands",
            ]
            if effort:
                cmd.extend(["--effort", effort])
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                cwd=tmpdir,
                env=env,
            )
            assert proc.stdin is not None and proc.stdout is not None
            try:
                proc.stdin.write(prompt)
                proc.stdin.close()
                for line in proc.stdout:
                    if line:
                        yield line
                ret = proc.wait(timeout=self.timeout_seconds)
                if ret != 0:
                    stderr = (proc.stderr.read() if proc.stderr else "").strip()[:800]
                    raise AppError(
                        502,
                        "acp_stream_answer_failed",
                        f"Antigravity ACP stream_answer failed (exit {ret}): {stderr}",
                    )
                self.last_request_id = f"acp-text-{uuid4().hex[:12]}"
            finally:
                if proc.poll() is None:
                    proc.terminate()

    def stream_chat(
        self,
        messages: list[ProviderChatMessage],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> Iterable[ProviderStreamEvent]:
        """Fallback structured chat implementation when invoked outside ACPChatStreamRunner."""
        rendered_turns: list[str] = []
        for msg in messages:
            if msg.content:
                rendered_turns.append(f"[{msg.role}]\n{msg.content}")
        prompt = "\n\n".join(rendered_turns)
        for chunk in self.stream_answer(prompt):
            yield ProviderStreamEvent("text_delta", content=chunk)
        yield ProviderStreamEvent("completed", finish_reason="stop")


@dataclass(frozen=True, slots=True)
class _ACPWrappedEvent:
    """Pass-through wrapper so non-text ACP events flow untouched through ``rich_events``."""

    type: str
    payload: dict[str, Any]


def _display_tool_name(event: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    raw_name = str(event.get("name") or event.get("title") or "tool")
    raw_input = event.get("raw_input")
    if raw_name == "call_mcp_tool" and isinstance(raw_input, dict):
        mcp_tool = raw_input.get("ToolName")
        mcp_args = raw_input.get("Arguments")
        if isinstance(mcp_tool, str) and mcp_tool:
            return mcp_tool, mcp_args if isinstance(mcp_args, dict) else raw_input
    return raw_name, raw_input if isinstance(raw_input, dict) else (
        {"raw": raw_input} if raw_input is not None else {}
    )


class ACPChatStreamRunner:
    """Runs LearnGraph chat & retry SSE streams through Antigravity ACP + FastMCP."""

    def __init__(
        self,
        chat_service: Any,
        *,
        acp_pool: ACPSessionPool | None = None,
        permissions: frozenset[str] = frozenset(),
        event_stream_override: Any = None,
    ) -> None:
        self.chat = chat_service
        self.db = chat_service.db
        self.workspace_id = chat_service.workspace_id
        self.actor_id = chat_service.actor_id
        self.tenant_id = chat_service.tenant_id
        self.model_provider = chat_service.model_provider
        self.permissions = frozenset(permissions)
        self._acp_pool = acp_pool
        # Optional test hook: callable(turn_context, prompt_blocks, model_id, thinking_mode, cancel_check) -> Iterable[dict]
        self._event_stream_override = event_stream_override

    def _resolve_pool(self) -> ACPSessionPool:
        if self._acp_pool is not None:
            return self._acp_pool
        from app.acp import get_acp_runtime

        runtime = get_acp_runtime()
        if runtime is None:
            raise AppError(
                503,
                "acp_runtime_unavailable",
                "Antigravity ACP runtime is not installed in this backend process",
            )
        return runtime.session_pool

    def _build_session_context_summary(
        self,
        session: ChatSession,
        *,
        node_ids: list[str],
        attached_files: list[FileRecord],
        exclude_message_ids: set[str],
    ) -> str:
        sections: list[str] = []
        if session.goal_id:
            goal = self.db.scalar(
                select(Goal).where(
                    Goal.workspace_id == self.workspace_id,
                    Goal.id == session.goal_id,
                )
            )
            if goal is not None:
                sections.append(
                    f"- 当前绑定学习目标 Goal: id={goal.id}, title={goal.title}, status={goal.status}"
                    + (f", intent={goal.intent}" if goal.intent else "")
                    + (f", time_limit={goal.time_limit}" if goal.time_limit else "")
                )
        if session.graph_id:
            graph = self.db.scalar(
                select(Graph).where(
                    Graph.workspace_id == self.workspace_id,
                    Graph.id == session.graph_id,
                )
            )
            if graph is not None:
                sections.append(
                    f"- 当前绑定知识图谱 Graph: id={graph.id}, title={graph.title}, status={graph.status}, revision={graph.revision}"
                )
        if node_ids:
            nodes = list(
                self.db.scalars(
                    select(GraphNode).where(
                        GraphNode.workspace_id == self.workspace_id,
                        GraphNode.id.in_(node_ids),
                    )
                )
            )
            if nodes:
                node_desc = "; ".join(f"{n.label} (id={n.id})" for n in nodes[:12])
                sections.append(f"- 当前选中知识节点: {node_desc}")
        if attached_files:
            file_desc = "; ".join(
                f"{f.original_name} (id={f.id}, mime={f.mime_type})"
                for f in attached_files[:12]
            )
            sections.append(f"- 本轮附带文件: {file_desc}")

        # Include concise recent conversation history when initializing a fresh ACP session.
        recent_rows = list(
            self.db.scalars(
                select(Message)
                .where(
                    Message.workspace_id == self.workspace_id,
                    Message.session_id == session.id,
                    Message.role.in_(("user", "assistant")),
                )
                .order_by(Message.created_at.desc())
                .limit(12)
            )
        )
        history_lines: list[str] = []
        for msg in reversed(recent_rows):
            if msg.id in exclude_message_ids:
                continue
            text = (msg.content or "").strip()
            if not text:
                continue
            snippet = text[:400] + ("…" if len(text) > 400 else "")
            history_lines.append(f"[{msg.role}] {snippet}")
        if history_lines:
            sections.append("### 近期对话摘要\n" + "\n".join(history_lines[-8:]))

        return "\n".join(sections)

    def _build_image_blocks(
        self, attached_files: list[FileRecord]
    ) -> list[ImageContentBlock]:
        blocks: list[ImageContentBlock] = []
        for file_rec in attached_files:
            if not self.chat._is_multimodal_image(file_rec):
                continue
            path = Path(file_rec.storage_path)
            if not path.is_file():
                continue
            try:
                raw_bytes = path.read_bytes()
            except OSError:
                continue
            mime = (
                file_rec.mime_type
                or mimetypes.guess_type(file_rec.original_name)[0]
                or "image/png"
            )
            blocks.append(
                ImageContentBlock(
                    data=base64.b64encode(raw_bytes).decode("ascii"),
                    mime_type=mime,
                )
            )
        return blocks

    def _build_prompt_blocks(
        self,
        *,
        is_new_session: bool,
        user_text: str,
        context_summary: str,
        turn_hint: str,
        image_blocks: list[ImageContentBlock],
    ) -> list[TextContentBlock | ImageContentBlock]:
        parts: list[str] = []
        if is_new_session:
            parts.append(_ACP_TUTOR_SYSTEM_PROMPT)
            if context_summary:
                parts.append(f"### 当前 LearnGraph 会话上下文\n{context_summary}")
        elif turn_hint:
            parts.append(f"### 本轮附加上下文\n{turn_hint}")
        parts.append(f"### 用户消息\n{user_text}")
        blocks: list[TextContentBlock | ImageContentBlock] = [
            TextContentBlock(text="\n\n".join(parts))
        ]
        blocks.extend(image_blocks)
        return blocks

    def create_stream(
        self,
        session_id: str,
        payload: MessageCreateRequest,
        *,
        idempotency_key: str | None = None,
        last_event_id: str | None = None,
    ) -> Iterable[str]:
        session = self.chat.sessions.require(session_id, "session")
        if session.status == "closed":
            raise AppError(409, "session_closed", "Closed sessions cannot accept new messages")
        self.chat._validate_context(session_id, payload)

        normalized_key = idempotency_key.strip() if idempotency_key else None
        if idempotency_key is not None and not normalized_key:
            raise AppError(422, "invalid_idempotency_key", "Idempotency-Key cannot be blank")
        if len(normalized_key or "") > 128:
            raise AppError(422, "invalid_idempotency_key", "Idempotency-Key is too long")
        if last_event_id and normalized_key is None:
            raise AppError(
                400,
                "idempotency_key_required",
                "Last-Event-ID replay requires the original Idempotency-Key",
            )

        request_hash = self.chat._request_hash(payload)
        key_hash = self.chat._hash(normalized_key) if normalized_key else None
        if key_hash:
            existing = self.chat._submission_for_key(session_id, key_hash)
            if existing is not None:
                yield from self.chat._replay_submission(
                    existing, request_hash, last_event_id
                )
                return
            if last_event_id:
                raise AppError(
                    404,
                    "submission_not_found",
                    "No completed submission exists for this replay cursor",
                )

        attached_files = self.chat._attached_files(payload.file_ids)
        user_parts: list[dict[str, Any]] = [
            self.chat._part_snapshot(str(uuid4()), "text", "completed", payload.content)
        ]
        for file_rec in attached_files:
            user_parts.append(
                self.chat._part_snapshot(
                    str(uuid4()),
                    "attachment",
                    "completed",
                    file_rec.original_name,
                    {
                        "file_id": file_rec.id,
                        "filename": file_rec.original_name,
                        "mime_type": file_rec.mime_type,
                        "parse_status": file_rec.parse_status,
                    },
                )
            )
        user_message = self.chat.messages.add(
            Message(
                workspace_id=self.workspace_id,
                session_id=session_id,
                role="user",
                version=1,
                status="completed",
                content=payload.content,
                parts=user_parts,
                provider_trace={"node_ids": payload.node_ids, "file_ids": payload.file_ids},
            )
        )
        self.db.flush()

        generation_started_at = utc_now()
        generation_started_monotonic = time.monotonic()
        provider_trace = self._initial_provider_trace(
            payload=payload,
            generation_started_at=generation_started_at,
            attached_files=attached_files,
        )
        session.model_snapshot = {
            "provider_id": self.model_provider.provider_id,
            "provider_type": ACP_PROVIDER_TYPE,
            "model_id": self.model_provider.model_id,
            "thinking_mode": getattr(self.model_provider, "thinking_mode", "off"),
            "actual_reasoning_effort": getattr(
                self.model_provider, "actual_reasoning_effort", None
            ),
            "agent_mode": bool(getattr(payload, "agent_mode", True)),
            "search_route": getattr(payload, "search_route", "disabled"),
            "web_search": bool(getattr(payload, "web_search", False)),
            "generation_mode": getattr(payload, "generation_mode", "text"),
            "require_stream_svg": payload.require_stream_svg,
        }

        acknowledgement = MessagePart(
            id=str(uuid4()),
            type="acknowledgement",
            status="pending",
            content="正在思考",
        )
        text_part_id = str(uuid4())
        assistant_message = self.chat.messages.add(
            Message(
                workspace_id=self.workspace_id,
                session_id=session_id,
                parent_message_id=user_message.id,
                role="assistant",
                version=1,
                status="streaming",
                content="",
                parts=[
                    acknowledgement.model_dump(mode="json"),
                    self.chat._part_snapshot(text_part_id, "text", "pending", ""),
                ],
                provider_trace=provider_trace,
            )
        )
        assistant_version = self.chat.message_versions.add(
            MessageVersion(
                workspace_id=self.workspace_id,
                message_id=assistant_message.id,
                version=1,
                status="streaming",
                provider_trace=provider_trace,
            )
        )
        self.db.add(
            MessageControl(
                workspace_id=self.workspace_id,
                message_version_id=assistant_version.id,
            )
        )
        submission: MessageSubmission | None = None
        if key_hash:
            submission = self.chat.submissions.add(
                MessageSubmission(
                    workspace_id=self.workspace_id,
                    session_id=session_id,
                    idempotency_key_hash=key_hash,
                    request_hash=request_hash,
                    user_message_id=user_message.id,
                    assistant_message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    status="streaming",
                )
            )
        MasteryService(
            self.db,
            self.workspace_id,
            self.actor_id,
        ).record_message(
            message_id=user_message.id,
            session_id=session_id,
            node_ids=payload.node_ids,
        )

        yield from self._execute_acp_turn(
            session=session,
            user_message=user_message,
            assistant_message=assistant_message,
            assistant_version=assistant_version,
            acknowledgement=acknowledgement,
            text_part_id=text_part_id,
            submission=submission,
            user_text=payload.content,
            node_ids=list(payload.node_ids),
            attached_files=attached_files,
            provider_trace=provider_trace,
            generation_started_monotonic=generation_started_monotonic,
            thinking_mode=payload.thinking_mode or getattr(self.model_provider, "thinking_mode", None),
            emit_accepted=True,
        )

    def retry_message(
        self,
        session_id: str,
        message_id: str,
        payload: MessageRetryRequest | None = None,
    ) -> Iterable[str]:
        retry_payload = payload or MessageRetryRequest()
        session = self.chat.sessions.require(session_id, "session")
        if session.status == "closed":
            raise AppError(409, "session_closed", "Closed sessions cannot retry messages")
        message = self.chat.messages.require(message_id, "message")
        if message.session_id != session.id or message.role != "assistant":
            raise AppError(
                404,
                "assistant_message_not_found",
                "Retry target must be an assistant message in this session",
            )
        previous = self.chat._latest_version(message.id)
        parent = self.chat.messages.require(
            message.parent_message_id or "",
            "parent user message",
        )
        node_ids, file_ids = self.chat._retry_learning_context_ids(message, parent)
        attached_files = self.chat._attached_files(file_ids)
        generation_started_at = utc_now()
        generation_started_monotonic = time.monotonic()

        retry_req = MessageCreateRequest(
            content=parent.content,
            node_ids=node_ids,
            file_ids=file_ids,
            agent_mode=True if retry_payload.agent_mode is None else bool(retry_payload.agent_mode),
            thinking_mode=retry_payload.thinking_mode,
        )
        provider_trace = self._initial_provider_trace(
            payload=retry_req,
            generation_started_at=generation_started_at,
            attached_files=attached_files,
        )
        next_version_number = (previous.version if previous is not None else message.version) + 1
        acknowledgement = MessagePart(
            id=str(uuid4()),
            type="acknowledgement",
            status="pending",
            content="正在思考",
        )
        text_part_id = str(uuid4())
        message.version = next_version_number
        message.status = "streaming"
        message.content = ""
        message.provider_trace = provider_trace
        assistant_version = self.chat.message_versions.add(
            MessageVersion(
                workspace_id=self.workspace_id,
                message_id=message.id,
                version=next_version_number,
                status="streaming",
                provider_trace=provider_trace,
            )
        )
        self.db.add(
            MessageControl(
                workspace_id=self.workspace_id,
                message_version_id=assistant_version.id,
            )
        )

        yield from self._execute_acp_turn(
            session=session,
            user_message=parent,
            assistant_message=message,
            assistant_version=assistant_version,
            acknowledgement=acknowledgement,
            text_part_id=text_part_id,
            submission=None,
            user_text=parent.content,
            node_ids=node_ids,
            attached_files=attached_files,
            provider_trace=provider_trace,
            generation_started_monotonic=generation_started_monotonic,
            thinking_mode=retry_payload.thinking_mode
            or getattr(self.model_provider, "thinking_mode", None),
            emit_accepted=False,
        )

    def _initial_provider_trace(
        self,
        *,
        payload: MessageCreateRequest,
        generation_started_at: Any,
        attached_files: list[FileRecord],
    ) -> dict[str, Any]:
        return {
            "provider_id": self.model_provider.provider_id,
            "provider_type": ACP_PROVIDER_TYPE,
            "model_id": self.model_provider.model_id,
            "remote_capability": True,
            "attempts": 1,
            "usage_is_estimate": False,
            "cost_amount": None,
            "currency": None,
            "thinking_mode": getattr(self.model_provider, "thinking_mode", "off"),
            "actual_reasoning_effort": getattr(
                self.model_provider, "actual_reasoning_effort", None
            ),
            "search_route": "disabled",
            "agent_mode": bool(payload.agent_mode),
            "require_stream_svg": bool(payload.require_stream_svg),
            "web_search": bool(payload.web_search),
            "goal_mode": bool(payload.goal_mode),
            "generation_started_at": generation_started_at.isoformat(),
            "multimodal_image_file_ids": [
                file.id for file in attached_files if self.chat._is_multimodal_image(file)
            ],
            "acp_runtime": True,
        }

    def _execute_acp_turn(
        self,
        *,
        session: ChatSession,
        user_message: Message,
        assistant_message: Message,
        assistant_version: MessageVersion,
        acknowledgement: MessagePart,
        text_part_id: str,
        submission: MessageSubmission | None,
        user_text: str,
        node_ids: list[str],
        attached_files: list[FileRecord],
        provider_trace: dict[str, Any],
        generation_started_monotonic: float,
        thinking_mode: str | None,
        emit_accepted: bool = True,
    ) -> Iterator[str]:
        session_id = session.id
        acknowledgement_record = self.chat.message_parts.add(
            MessagePartRecord(
                id=acknowledgement.id,
                workspace_id=self.workspace_id,
                message_version_id=assistant_version.id,
                ordinal=0,
                part_type=acknowledgement.type,
                status="pending",
                content=acknowledgement.content or "",
            )
        )
        next_ordinal = 1
        for file_rec in attached_files:
            self.chat.message_parts.add(
                MessagePartRecord(
                    workspace_id=self.workspace_id,
                    message_version_id=assistant_version.id,
                    ordinal=next_ordinal,
                    part_type="attachment",
                    status="completed",
                    content=file_rec.original_name,
                    data={
                        "file_id": file_rec.id,
                        "filename": file_rec.original_name,
                        "mime_type": file_rec.mime_type,
                        "parse_status": file_rec.parse_status,
                        "relation": "context_reference",
                    },
                )
            )
            next_ordinal += 1

        text_record = self.chat.message_parts.add(
            MessagePartRecord(
                id=text_part_id,
                workspace_id=self.workspace_id,
                message_version_id=assistant_version.id,
                ordinal=next_ordinal,
                part_type="text",
                status="pending",
                content="",
                data={},
            )
        )
        streamed_parts: list[MessagePartRecord] = []
        next_stream_part_ordinal = text_record.ordinal + 1
        sequence = 1

        # Emit initial message.accepted (new turn), message.started, acknowledgement started/completed, text started.
        initial_events = []
        if emit_accepted:
            initial_events.append(
                self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=None,
                    sequence=sequence,
                    event_type="message.accepted",
                    payload={"status": "accepted", "user_message_id": user_message.id},
                )
            )
            sequence += 1
        initial_events.append(
            self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=None,
                sequence=sequence,
                event_type="message.started",
                payload={"status": "streaming", "user_message_id": user_message.id},
            )
        )
        sequence += 1
        initial_events.append(
            self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=acknowledgement_record.id,
                sequence=sequence,
                event_type="part.started",
                payload={"part": acknowledgement.model_dump(mode="json")},
            )
        )
        sequence += 1
        acknowledgement_completed = acknowledgement.model_copy(update={"status": "completed"})
        acknowledgement_record.status = "completed"
        initial_events.append(
            self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=acknowledgement_record.id,
                sequence=sequence,
                event_type="part.completed",
                payload={"part": acknowledgement_completed.model_dump(mode="json")},
            )
        )
        sequence += 1
        initial_events.append(
            self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=text_record.id,
                sequence=sequence,
                event_type="part.started",
                payload={
                    "part": self.chat._part_snapshot(
                        text_record.id,
                        "text",
                        "pending",
                        "",
                        text_record.data,
                        sequence=text_record.ordinal,
                    )
                },
            )
        )
        sequence += 1

        # Build context summary and images BEFORE committing & releasing SQLite write lock.
        context_summary = self._build_session_context_summary(
            session,
            node_ids=node_ids,
            attached_files=attached_files,
            exclude_message_ids={user_message.id, assistant_message.id},
        )
        turn_hint_lines: list[str] = []
        if node_ids:
            turn_hint_lines.append(f"选中节点 ID: {', '.join(node_ids)}")
        if attached_files:
            turn_hint_lines.append(
                "附带文件: "
                + ", ".join(f"{f.original_name} ({f.id})" for f in attached_files)
            )
        turn_hint = "\n".join(turn_hint_lines)
        image_blocks = self._build_image_blocks(attached_files)

        quote = self.chat.billing.preflight_model_call(
            provider_id=self.model_provider.provider_id,
            model_id=self.model_provider.model_id,
            feature="chat.stream",
            estimated_input_tokens=max(1, (len(user_text) + len(context_summary) + 3) // 4),
            estimated_output_tokens=int(getattr(self.model_provider, "max_output_tokens", 0)),
            remote_capability=True,
        )

        # Commit initial rows so the embedded FastMCP server sees user/assistant messages immediately.
        self.db.commit()
        for env in initial_events:
            yield self.chat._encode_event(env)

        turn_context = TurnContext(
            workspace_id=self.workspace_id,
            actor_id=self.actor_id,
            tenant_id=self.tenant_id,
            permissions=self.permissions,
            chat_session_id=session_id,
            user_message_id=user_message.id,
            assistant_message_id=assistant_message.id,
            assistant_version_id=assistant_version.id,
            session_factory=sessionmaker(
                bind=self.db.get_bind(),
                autoflush=False,
                expire_on_commit=False,
            ),
        )

        def prompt_builder(is_new_session: bool) -> list[TextContentBlock | ImageContentBlock]:
            return self._build_prompt_blocks(
                is_new_session=is_new_session,
                user_text=user_text,
                context_summary=context_summary,
                turn_hint=turn_hint,
                image_blocks=image_blocks,
            )

        def cancel_check() -> bool:
            return bool(self.chat._is_version_cancelled(assistant_version.id))

        final_text = ""
        reasoning_record: MessagePartRecord | None = None
        tool_records: dict[str, MessagePartRecord] = {}
        emitted_graph_proposal_ids: set[str] = set()
        usage_totals: dict[str, int] = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cached_input_tokens": 0,
            "cache_creation_input_tokens": 0,
            "reasoning_tokens": 0,
        }
        was_cancelled = False

        def _complete_reasoning_if_open() -> Iterator[str]:
            nonlocal reasoning_record, sequence
            if reasoning_record is not None and reasoning_record.status == "streaming":
                reasoning_record.status = "completed"
                ev = self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=reasoning_record.id,
                    sequence=sequence,
                    event_type="part.completed",
                    payload={
                        "part": self.chat._part_snapshot(
                            reasoning_record.id,
                            reasoning_record.part_type,
                            "completed",
                            reasoning_record.content,
                            reasoning_record.data,
                            sequence=reasoning_record.ordinal,
                        )
                    },
                )
                sequence += 1
                self.db.commit()
                yield self.chat._encode_event(ev)
                reasoning_record = None

        def _emit_side_effect(effect: dict[str, Any]) -> Iterator[str]:
            nonlocal sequence, next_stream_part_ordinal
            effect_type = effect.get("type")
            if effect_type != "graph_change_set":
                return
            proposal_id = str(effect.get("graph_change_set_id") or "")
            if not proposal_id or proposal_id in emitted_graph_proposal_ids:
                return
            emitted_graph_proposal_ids.add(proposal_id)

            artifact = effect.get("artifact") if isinstance(effect.get("artifact"), dict) else {}
            component_data = artifact.get("data") if isinstance(artifact.get("data"), dict) else None
            summary = str(effect.get("summary") or "知识图谱更新提案")
            mode = str(effect.get("mode") or "create")
            graph_id = effect.get("graph_id")
            base_revision = int(effect.get("base_revision") or 0)

            self.db.expire_all()
            change_set = self.db.get(GraphChangeSet, proposal_id)
            graph_change_service = GraphChangeSetService(
                self.db, self.workspace_id, self.actor_id
            )
            if change_set is not None:
                mode = change_set.mode
                graph_id = change_set.graph_id
                base_revision = change_set.base_revision
                if component_data is None:
                    component_data = graph_change_service.component_data(change_set)
                if isinstance(change_set.proposal, dict) and change_set.proposal.get("summary"):
                    summary = str(change_set.proposal["summary"])

            component_record = self.chat.message_parts.add(
                MessagePartRecord(
                    workspace_id=self.workspace_id,
                    message_version_id=assistant_version.id,
                    ordinal=next_stream_part_ordinal,
                    part_type="component",
                    status="completed",
                    content=summary,
                    data=component_data or {"proposal_id": proposal_id, "mode": mode},
                )
            )
            streamed_parts.append(component_record)
            next_stream_part_ordinal += 1
            if change_set is not None:
                graph_change_service.bind_component(change_set, component_record)

            started_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=component_record.id,
                sequence=sequence,
                event_type="part.started",
                payload={
                    "part": self.chat._part_snapshot(
                        component_record.id,
                        "component",
                        "pending",
                        component_record.content,
                        component_record.data,
                        sequence=component_record.ordinal,
                    )
                },
            )
            sequence += 1
            completed_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=component_record.id,
                sequence=sequence,
                event_type="part.completed",
                payload={
                    "part": self.chat._part_snapshot(
                        component_record.id,
                        "component",
                        "completed",
                        component_record.content,
                        component_record.data,
                        sequence=component_record.ordinal,
                    )
                },
            )
            sequence += 1
            proposed_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=component_record.id,
                sequence=sequence,
                event_type="graph.update.proposed",
                payload={
                    "proposal_id": proposal_id,
                    "mode": mode,
                    "graph_id": graph_id,
                    "base_revision": base_revision,
                    "confirmation_required": True,
                },
            )
            sequence += 1
            self.db.commit()
            yield self.chat._encode_event(started_ev)
            yield self.chat._encode_event(completed_ev)
            yield self.chat._encode_event(proposed_ev)

        def _raw_provider_stream() -> Iterator[Any]:
            if self._event_stream_override is not None:
                source_iter = self._event_stream_override(
                    turn_context,
                    prompt_builder(True),
                    self.model_provider.model_id,
                    thinking_mode,
                    cancel_check,
                )
            else:
                pool = self._resolve_pool()
                source_iter = pool.stream_turn(
                    chat_session_id=session_id,
                    turn_context=turn_context,
                    prompt_builder=prompt_builder,
                    model_id=self.model_provider.model_id,
                    thinking_mode=thinking_mode,
                    cancel_check=cancel_check,
                )
            for item in source_iter:
                item_type = item.get("type")
                if item_type == "text_delta":
                    text_chunk = item.get("text") or ""
                    if text_chunk:
                        yield ProviderStreamEvent("text_delta", content=text_chunk)
                elif item_type == "prompt_completed":
                    yield _ACPWrappedEvent("acp_prompt_completed", item)
                    yield ProviderStreamEvent(
                        "completed",
                        finish_reason=str(item.get("stop_reason") or "stop"),
                    )
                else:
                    yield _ACPWrappedEvent("acp_event", item)

        try:
            for event in rich_events(_raw_provider_stream(), allow_tool_calls=True):
                if cancel_check():
                    was_cancelled = True
                    if self._event_stream_override is None:
                        self._resolve_pool().cancel(session_id)
                    break

                if isinstance(event, UICommandEvent):
                    yield from _complete_reasoning_if_open()
                    ui_events = self.chat._apply_inline_ui(
                        event.command,
                        session_id=session_id,
                        message_id=assistant_message.id,
                        version_id=assistant_version.id,
                        streamed_parts=streamed_parts,
                        ordinal=next_stream_part_ordinal,
                        sequence=sequence,
                    )
                    sequence += len(ui_events)
                    next_stream_part_ordinal += len(ui_events)
                    self.db.commit()
                    for ui_ev in ui_events:
                        yield ui_ev
                    continue

                if isinstance(event, ProviderStreamEvent):
                    if event.type == "text_delta" and event.content:
                        yield from _complete_reasoning_if_open()
                        chunk = event.content
                        if not final_text and text_record.ordinal < next_stream_part_ordinal - 1:
                            text_record.ordinal = next_stream_part_ordinal
                            next_stream_part_ordinal += 1
                        final_text += chunk
                        text_record.status = "streaming"
                        text_record.content = final_text
                        envelope = self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=text_record.id,
                            sequence=sequence,
                            event_type="part.delta",
                            payload={
                                "part": {
                                    "id": text_record.id,
                                    "type": "text",
                                    "status": "streaming",
                                    "content_delta": chunk,
                                    "sequence": text_record.ordinal,
                                    "data": text_record.data or {},
                                }
                            },
                        )
                        sequence += 1
                        yield self.chat._encode_event(envelope)
                    continue

                if isinstance(event, _ACPWrappedEvent):
                    raw = event.payload
                    raw_type = raw.get("type")

                    if raw_type == "error":
                        raise raw["error"]

                    if raw_type == "cancelled":
                        was_cancelled = True
                        break

                    if raw_type == "thought_delta":
                        chunk = str(raw.get("text") or "")
                        if not chunk:
                            continue
                        if reasoning_record is None:
                            reasoning_record = self.chat.message_parts.add(
                                MessagePartRecord(
                                    workspace_id=self.workspace_id,
                                    message_version_id=assistant_version.id,
                                    ordinal=next_stream_part_ordinal,
                                    part_type="reasoning_content",
                                    status="streaming",
                                    content="",
                                )
                            )
                            streamed_parts.append(reasoning_record)
                            next_stream_part_ordinal += 1
                            started_ev = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=reasoning_record.id,
                                sequence=sequence,
                                event_type="part.started",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        reasoning_record.id,
                                        "reasoning_content",
                                        "streaming",
                                        "",
                                        {},
                                        sequence=reasoning_record.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            yield self.chat._encode_event(started_ev)
                        reasoning_record.content = (reasoning_record.content or "") + chunk
                        delta_ev = self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=reasoning_record.id,
                            sequence=sequence,
                            event_type="part.delta",
                            payload={
                                "part": {
                                    "id": reasoning_record.id,
                                    "type": "reasoning_content",
                                    "status": "streaming",
                                    "content_delta": chunk,
                                    "sequence": reasoning_record.ordinal,
                                    "data": {},
                                }
                            },
                        )
                        sequence += 1
                        yield self.chat._encode_event(delta_ev)
                        continue

                    if raw_type == "tool_start":
                        yield from _complete_reasoning_if_open()
                        tc_id = str(raw.get("tool_call_id") or uuid4().hex[:12])
                        tool_name, tool_input = _display_tool_name(raw)
                        rec = tool_records.get(tc_id)
                        if rec is None:
                            rec = self.chat.message_parts.add(
                                MessagePartRecord(
                                    workspace_id=self.workspace_id,
                                    message_version_id=assistant_version.id,
                                    ordinal=next_stream_part_ordinal,
                                    part_type="tool_call",
                                    status="streaming",
                                    content="",
                                    data={
                                        "tool_call_id": tc_id,
                                        "tool_name": tool_name,
                                        "title": str(raw.get("title") or tool_name),
                                        "input": tool_input,
                                    },
                                )
                            )
                            streamed_parts.append(rec)
                            tool_records[tc_id] = rec
                            next_stream_part_ordinal += 1
                            part_started = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=rec.id,
                                sequence=sequence,
                                event_type="part.started",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        rec.id,
                                        "tool_call",
                                        "streaming",
                                        "",
                                        rec.data,
                                        sequence=rec.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            tool_started = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=rec.id,
                                sequence=sequence,
                                event_type="tool.started",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        rec.id,
                                        "tool_call",
                                        "streaming",
                                        "",
                                        rec.data,
                                        sequence=rec.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            self.db.commit()
                            yield self.chat._encode_event(part_started)
                            yield self.chat._encode_event(tool_started)
                        continue

                    if raw_type == "tool_progress":
                        tc_id = str(raw.get("tool_call_id") or "")
                        rec = tool_records.get(tc_id)
                        status = str(raw.get("status") or "")
                        if rec is None and tc_id:
                            tool_name, tool_input = _display_tool_name(raw)
                            rec = self.chat.message_parts.add(
                                MessagePartRecord(
                                    workspace_id=self.workspace_id,
                                    message_version_id=assistant_version.id,
                                    ordinal=next_stream_part_ordinal,
                                    part_type="tool_call",
                                    status="streaming",
                                    content="",
                                    data={
                                        "tool_call_id": tc_id,
                                        "tool_name": tool_name,
                                        "title": str(raw.get("title") or tool_name),
                                        "input": tool_input,
                                    },
                                )
                            )
                            streamed_parts.append(rec)
                            tool_records[tc_id] = rec
                            next_stream_part_ordinal += 1
                        if rec is not None and status in {"completed", "failed"}:
                            rec.status = status
                            rec.content = "工具调用完成" if status == "completed" else "工具调用未完成"
                            rec.data = {
                                **(rec.data or {}),
                                "status": status,
                                "output": raw.get("raw_output") if raw.get("raw_output") is not None else raw.get("content"),
                            }
                            part_done = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=rec.id,
                                sequence=sequence,
                                event_type="part.completed" if status == "completed" else "part.failed",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        rec.id,
                                        "tool_call",
                                        status,
                                        rec.content,
                                        rec.data,
                                        sequence=rec.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            tool_done = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=rec.id,
                                sequence=sequence,
                                event_type="tool.completed",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        rec.id,
                                        "tool_call",
                                        status,
                                        rec.content,
                                        rec.data,
                                        sequence=rec.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            self.db.commit()
                            yield self.chat._encode_event(part_done)
                            yield self.chat._encode_event(tool_done)
                        for effect in turn_context.drain_side_effects():
                            yield from _emit_side_effect(effect)
                        continue

                    if raw_type == "side_effect":
                        effect = raw.get("side_effect")
                        if isinstance(effect, dict):
                            yield from _emit_side_effect(effect)
                        continue

                    if raw_type == "usage_update":
                        used = raw.get("used")
                        if isinstance(used, int) and used > 0:
                            provider_trace["context_used_tokens"] = used
                        size = raw.get("size")
                        if isinstance(size, int) and size > 0:
                            provider_trace["context_window_tokens"] = size
                        continue

                    if raw_type == "prompt_completed":
                        stop_reason = raw.get("stop_reason")
                        if stop_reason == "cancelled":
                            was_cancelled = True
                        usage = raw.get("usage")
                        if isinstance(usage, dict):
                            for key in (
                                "input_tokens",
                                "output_tokens",
                                "cached_input_tokens",
                                "cache_creation_input_tokens",
                                "reasoning_tokens",
                            ):
                                usage_totals[key] = max(
                                    usage_totals[key], int(usage.get(key) or 0)
                                )
                        continue

            # Drain any late side effects.
            for effect in turn_context.drain_side_effects():
                yield from _emit_side_effect(effect)

            if was_cancelled:
                yield from self._finalize_cancelled(
                    session_id=session_id,
                    assistant_message=assistant_message,
                    assistant_version=assistant_version,
                    submission=submission,
                    streamed_parts=streamed_parts,
                    text_record=text_record,
                    final_text=final_text,
                    sequence=sequence,
                )
                return

            yield from _complete_reasoning_if_open()

            # Close any still-streaming tool calls cleanly.
            for rec in tool_records.values():
                if rec.status == "streaming":
                    rec.status = "completed"
                    rec.content = "工具调用完成"
                    ev = self.chat._append_event(
                        session_id=session_id,
                        message_id=assistant_message.id,
                        message_version_id=assistant_version.id,
                        part_id=rec.id,
                        sequence=sequence,
                        event_type="part.completed",
                        payload={
                            "part": self.chat._part_snapshot(
                                rec.id,
                                "tool_call",
                                "completed",
                                rec.content,
                                rec.data,
                                sequence=rec.ordinal,
                            )
                        },
                    )
                    sequence += 1
                    yield self.chat._encode_event(ev)

            for ui_ev in self.chat._complete_stream_ui_parts(
                session_id=session_id,
                message_id=assistant_message.id,
                version_id=assistant_version.id,
                streamed_parts=streamed_parts,
                sequence_start=sequence,
            ):
                sequence += 1
                yield ui_ev

            usage_reported = any(v > 0 for v in usage_totals.values())
            usage_event = self.chat.billing.record_usage(
                quote,
                input_tokens=usage_totals["input_tokens"],
                output_tokens=usage_totals["output_tokens"],
                cached_input_tokens=usage_totals["cached_input_tokens"],
                cache_creation_input_tokens=usage_totals["cache_creation_input_tokens"],
                reasoning_tokens=usage_totals["reasoning_tokens"],
                attempt=1,
                usage_reported=usage_reported,
                usage_units=usage_totals,
            )
            generation_completed_at = utc_now()
            provider_trace = {
                **provider_trace,
                **usage_totals,
                "currency": usage_event.currency,
                "cost_amount": usage_event.cost_amount,
                "cost_status": usage_event.cost_status,
                "price_version_id": usage_event.price_version_id,
                "generation_completed_at": generation_completed_at.isoformat(),
                "generation_duration_ms": max(
                    0, round((time.monotonic() - generation_started_monotonic) * 1000)
                ),
            }

            first_segment, clean_full_text, extra_records, moved_records = (
                self.chat._splice_answer_parts(
                    final_text=final_text,
                    text_record=text_record,
                    message_version_id=assistant_version.id,
                )
            )
            text_record.status = "completed"
            text_record.content = first_segment
            text_record.data = {
                **(text_record.data or {}),
                "kind": "final_answer",
                "answer_flow": "ordinal",
            }
            self.db.flush()
            assistant_message.content = clean_full_text
            parts = self.chat._finalized_message_parts_snapshot(assistant_version.id)
            assistant_message.parts = parts
            assistant_message.status = "completed"
            assistant_version.status = "completed"
            assistant_message.provider_trace = dict(provider_trace)
            assistant_version.provider_trace = dict(provider_trace)
            if submission is not None:
                submission.status = "completed"
            self.chat._touch_session(session_id)

            part_completed_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=text_record.id,
                sequence=sequence,
                event_type="part.completed",
                payload={
                    "answer_finalizing": True,
                    "part": self.chat._part_snapshot(
                        text_record.id,
                        "text",
                        "completed",
                        first_segment,
                        text_record.data,
                        sequence=text_record.ordinal,
                    ),
                },
            )
            sequence += 1
            extra_events: list[str] = []
            for extra_rec in extra_records:
                extra_events.append(
                    self.chat._encode_event(
                        self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=extra_rec.id,
                            sequence=sequence,
                            event_type="part.completed",
                            payload={
                                "answer_finalizing": True,
                                "part": self.chat._part_snapshot(
                                    extra_rec.id,
                                    extra_rec.part_type,
                                    "completed",
                                    extra_rec.content,
                                    extra_rec.data,
                                    sequence=extra_rec.ordinal,
                                ),
                            },
                        )
                    )
                )
                sequence += 1
            moved_events: list[str] = []
            for moved_rec, moved_reason in moved_records:
                moved_events.append(
                    self.chat._encode_event(
                        self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=moved_rec.id,
                            sequence=sequence,
                            event_type="part.replaced",
                            payload={
                                "answer_finalizing": True,
                                "part": self.chat._part_snapshot(
                                    moved_rec.id,
                                    moved_rec.part_type,
                                    moved_rec.status,
                                    moved_rec.content,
                                    moved_rec.data,
                                    sequence=moved_rec.ordinal,
                                ),
                                "reason": moved_reason,
                            },
                        )
                    )
                )
                sequence += 1

            completed_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=None,
                sequence=sequence,
                event_type="message.completed",
                payload={
                    "status": "completed",
                    "answer_parts": self.chat._stream_safe_answer_parts(parts),
                    "provider_trace": provider_trace,
                },
            )
            self.db.commit()
            yield self.chat._encode_event(part_completed_ev)
            for item in extra_events:
                yield item
            for item in moved_events:
                yield item
            yield self.chat._encode_event(completed_ev)
        except Exception as exc:
            logger.exception("ACP chat stream failed for session %s", session_id)
            error_code = exc.code if isinstance(exc, AppError) else "acp_stream_failed"
            error_msg = exc.message if isinstance(exc, AppError) else str(exc) or "ACP stream failed"
            text_record.status = "failed"
            text_record.content = final_text
            assistant_message.content = final_text
            assistant_message.status = "failed"
            assistant_version.status = "failed"
            if submission is not None:
                submission.status = "failed"
            failed_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=None,
                sequence=sequence,
                event_type="message.failed",
                payload={
                    "status": "failed",
                    "error": {"code": error_code, "message": error_msg},
                },
            )
            self.db.commit()
            yield self.chat._encode_event(failed_ev)

    def _finalize_cancelled(
        self,
        *,
        session_id: str,
        assistant_message: Message,
        assistant_version: MessageVersion,
        submission: MessageSubmission | None,
        streamed_parts: list[MessagePartRecord],
        text_record: MessagePartRecord,
        final_text: str,
        sequence: int,
    ) -> Iterator[str]:
        emitted: list[str] = []
        for part in streamed_parts:
            if part.status == "streaming":
                part.status = "failed"
                ev = self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=part.id,
                    sequence=sequence,
                    event_type="part.failed",
                    payload={
                        "part": self.chat._part_snapshot(
                            part.id,
                            part.part_type,
                            "failed",
                            part.content,
                            part.data,
                            sequence=part.ordinal,
                        ),
                        "error": {"code": "generation_cancelled"},
                    },
                )
                sequence += 1
                emitted.append(self.chat._encode_event(ev))

        text_record.status = "failed"
        text_record.content = final_text
        assistant_message.content = final_text
        assistant_message.status = "cancelled"
        assistant_version.status = "cancelled"
        assistant_message.parts = self.chat._finalized_message_parts_snapshot(assistant_version.id)
        if submission is not None:
            submission.status = "cancelled"
        self.chat.audit.record(
            actor_id=self.actor_id,
            action="message.generation_cancelled",
            resource_type="message",
            resource_id=assistant_message.id,
        )
        part_failed_ev = self.chat._append_event(
            session_id=session_id,
            message_id=assistant_message.id,
            message_version_id=assistant_version.id,
            part_id=text_record.id,
            sequence=sequence,
            event_type="part.failed",
            payload={
                "part": self.chat._part_snapshot(
                    text_record.id,
                    "text",
                    "failed",
                    final_text,
                ),
                "error": {"code": "generation_cancelled"},
            },
        )
        sequence += 1
        cancelled_ev = self.chat._append_event(
            session_id=session_id,
            message_id=assistant_message.id,
            message_version_id=assistant_version.id,
            part_id=None,
            sequence=sequence,
            event_type="message.cancelled",
            payload={"status": "cancelled"},
        )
        self.db.commit()
        for item in emitted:
            yield item
        yield self.chat._encode_event(part_failed_ev)
        yield self.chat._encode_event(cancelled_ev)
