"""Antigravity ACP client, strict permission allowlist, and pooled session manager."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging
import os
import queue
import re
import shutil
import signal
import tempfile
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Iterator, Sequence
from uuid import uuid4

import acp
from acp import RequestError
from acp.schema import (
    AgentMessageChunk,
    AgentPlanUpdate,
    AgentThoughtChunk,
    AllowedOutcome,
    ClientCapabilities,
    DeniedOutcome,
    HttpHeader,
    HttpMcpServer,
    ImageContentBlock,
    Implementation,
    PermissionOption,
    RequestPermissionResponse,
    TextContentBlock,
    ToolCallProgress,
    ToolCallStart,
    ToolCallUpdate,
    UsageUpdate,
)

from app.acp.config import (
    ACP_MCP_SERVER_NAME,
    ACP_TOKEN_HEADER,
    ACPSettings,
    build_sanitized_subprocess_env,
)
from app.acp.context_registry import TurnContext, TurnContextRegistry
from app.providers.remote.openai import ProviderTimeoutError

logger = logging.getLogger(__name__)

_VALID_THOUGHT_LEVELS = frozenset({"low", "medium", "high", "xhigh", "max"})
_OFF_THOUGHT_CANDIDATES: tuple[str, ...] = ("none", "off", "disabled", "minimal", "low")
# Antigravity native read-only web search/fetch tools permitted ONLY when
# web_search_enabled=True and search_route != "disabled" for the active turn.
ACP_NATIVE_WEB_TOOLS: frozenset[str] = frozenset({"search_web", "read_url_content"})


class ACPWorkerStartupError(RuntimeError):
    """Raised when an ACP worker subprocess fails during launch or initialize handshake."""


_ACP_ERROR_REDACT_AGY_RE = re.compile(
    r"(?:file://)?(?:(?:[A-Za-z]:)?[\\/][^\"'\s\)\]]*?)?\.gemini(?:[\\/][^\"'\s\)\]]*)?",
    re.IGNORECASE,
)
_ACP_ERROR_REDACT_HOST_RE = re.compile(
    r"(?<![A-Za-z0-9._:/-])(?:file://)?(?:/(?:Users|home)/[^/\s\"'`<>()\[\]{},;]+(?:/[^\s\"'`<>()\[\]{},;]*)?|(?:private/)?/var/folders/[^\s\"'`<>()\[\]{},;]+|[A-Za-z]:\\Users\\[^\\\s\"'`<>()\[\]{},;]+(?:\\[^\s\"'`<>()\[\]{},;]*)?)",
)
_ACP_RATE_LIMIT_RE = re.compile(
    r"(?:\b429\b|\b529\b|resource[_ -]?exhausted|rate[_ -]?limit|too many requests|quota(?:[_ -]?(?:exceeded|exhausted|limit))?|insufficient[_ -]?quota|overloaded|capacity|throttl|限流|配额不足|配额受限|请求过于频繁)",
    re.IGNORECASE,
)
_ACP_AUTH_RE = re.compile(
    r"(?:\b401\b|\b403\b|unauthorized|unauthenticated|invalid[_ -]?grant|not logged in|login required|re-?login|auth(?:entication)?\s*(?:failed|error|required|expired)|token\s*(?:expired|invalid)|credentials?\s*(?:expired|invalid|missing)|agy\s+auth|未登录|未授权|认证失败|登录态)",
    re.IGNORECASE,
)
_ACP_TIMEOUT_RE = re.compile(
    r"(?:timed?\s*out|deadline[_ -]?exceeded|read timeout|connect timeout|request timeout|超时)",
    re.IGNORECASE,
)
_ACP_CONNECTION_RE = re.compile(
    r"(?:connection\s*closed|connection\s*reset|connection\s*refused|broken\s*pipe|\beof\b|stream\s*closed|process\s*exited|unexpected\s*exit|server\s*shut(?:ting)?\s*down|backend\s*restart|shutdown_interrupted|socket\s*hang\s*up|terminated|连接中断|服务重启)",
    re.IGNORECASE,
)


def _redact_acp_error_detail(raw: str) -> str:
    cleaned = (raw or "").strip()
    if not cleaned:
        return ""
    cleaned = _ACP_ERROR_REDACT_AGY_RE.sub("<internal:agy>", cleaned)
    cleaned = _ACP_ERROR_REDACT_HOST_RE.sub("<host-path>", cleaned)
    return cleaned[:400]


def classify_acp_error(exc: BaseException | str) -> dict[str, Any]:
    """Classify an ACP runtime/protocol exception into a user-friendly Chinese error payload."""
    from app.core.errors import AppError

    raw_parts: list[str] = []
    app_code: str | None = None
    app_status: int | None = None
    app_message: str | None = None

    if isinstance(exc, AppError):
        app_code = exc.code
        app_status = exc.status_code
        app_message = exc.message
        if exc.code:
            raw_parts.append(str(exc.code))
        if exc.message:
            raw_parts.append(str(exc.message))
    elif isinstance(exc, BaseException):
        text = str(exc).strip()
        if text:
            raw_parts.append(text)
        extra_data = getattr(exc, "data", None)
        if extra_data is not None:
            raw_parts.append(str(extra_data))
        cause = getattr(exc, "__cause__", None) or getattr(exc, "__context__", None)
        if isinstance(cause, BaseException) and str(cause).strip():
            raw_parts.append(str(cause).strip())
    else:
        text = str(exc or "").strip()
        if text:
            raw_parts.append(text)

    combined = " ".join(part for part in raw_parts if part).strip()
    safe_detail = _redact_acp_error_detail(combined)

    if app_status == 429 or _ACP_RATE_LIMIT_RE.search(combined):
        return {
            "code": "acp_rate_limited",
            "kind": "rate_limit",
            "message": "当前模型配额受限或触发限流（429），请稍后重试，或切换其他模型继续。",
            "retryable": True,
            "raw_detail": safe_detail,
        }

    if app_status in {401, 403} or _ACP_AUTH_RE.search(combined):
        return {
            "code": "acp_auth_required",
            "kind": "auth",
            "message": "Antigravity ACP 登录态无效或已过期，请重新检查本机 ACP 登录状态后重试。",
            "retryable": False,
            "raw_detail": safe_detail,
        }

    if isinstance(exc, (ProviderTimeoutError, TimeoutError)) or app_status in {408, 504} or _ACP_TIMEOUT_RE.search(combined):
        return {
            "code": "acp_timeout",
            "kind": "timeout",
            "message": "模型推理或响应超时，请点击重试继续本次对话。",
            "retryable": True,
            "raw_detail": safe_detail,
        }

    if isinstance(exc, (ConnectionError, BrokenPipeError, EOFError)) or _ACP_CONNECTION_RE.search(combined):
        return {
            "code": "acp_connection_closed",
            "kind": "connection",
            "message": "与模型服务的连接已中断（可能因网络波动或服务重启），请点击重试一键继续。",
            "retryable": True,
            "raw_detail": safe_detail,
        }

    if isinstance(exc, AppError) and app_message:
        return {
            "code": app_code or "acp_stream_failed",
            "kind": "server" if (app_status or 0) >= 500 else "unknown",
            "message": _redact_acp_error_detail(app_message),
            "retryable": (app_status or 500) >= 500,
            "raw_detail": safe_detail,
        }

    suffix = f"（{safe_detail[:180]}）" if safe_detail else "。"
    return {
        "code": "acp_stream_failed",
        "kind": "unknown",
        "message": f"模型生成失败，请稍后重试{suffix}",
        "retryable": True,
        "raw_detail": safe_detail,
    }


_build_sanitized_subprocess_env = build_sanitized_subprocess_env


async def _terminate_async_process_group(
    proc: Any,
    *,
    grace_seconds: float = 2.0,
) -> None:
    """Terminate an asyncio subprocess and its entire POSIX process group safely, closing pipes."""
    if proc is None:
        return
    stdin = getattr(proc, "stdin", None)
    if stdin is not None:
        try:
            stdin.close()
            wait_closed = getattr(stdin, "wait_closed", None)
            if callable(wait_closed):
                await asyncio.wait_for(wait_closed(), timeout=0.5)
        except Exception:
            pass

    pid = getattr(proc, "pid", None)
    if os.name != "nt" and isinstance(pid, int) and pid > 0:
        try:
            os.killpg(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):
            if getattr(proc, "returncode", None) is None:
                try:
                    proc.terminate()
                except Exception:
                    pass
        if getattr(proc, "returncode", None) is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=max(0.1, grace_seconds))
            except Exception:
                pass
        # Check if parent or any child in the process group is still alive; escalate to SIGKILL.
        pg_alive = getattr(proc, "returncode", None) is None
        if not pg_alive:
            try:
                os.killpg(pid, 0)
                pg_alive = True
            except ProcessLookupError:
                pg_alive = False
            except (PermissionError, OSError):
                pg_alive = False
        if pg_alive:
            try:
                os.killpg(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                if getattr(proc, "returncode", None) is None:
                    try:
                        proc.kill()
                    except Exception:
                        pass
            if getattr(proc, "returncode", None) is None:
                try:
                    await asyncio.wait_for(proc.wait(), timeout=1.0)
                except Exception:
                    pass
    elif getattr(proc, "returncode", None) is None:
        try:
            proc.terminate()
        except Exception:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=max(0.1, grace_seconds))
        except Exception:
            if getattr(proc, "returncode", None) is None:
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), timeout=1.0)
                except Exception:
                    pass

    transport = getattr(proc, "_transport", None)
    if transport is not None:
        try:
            transport.close()
        except Exception:
            pass


@asynccontextmanager
async def _spawn_isolated_agent_process(
    client: Any,
    command: str,
    *args: str,
    env: dict[str, str] | None = None,
    cwd: str | None = None,
    limit: int | None = None,
    shutdown_timeout: float = 2.0,
) -> AsyncIterator[tuple[Any, Any]]:
    """Spawn an ACP agent subprocess in its own POSIX session with stderr draining & PG cleanup."""
    exec_kwargs: dict[str, Any] = {
        "stdin": asyncio.subprocess.PIPE,
        "stdout": asyncio.subprocess.PIPE,
        "stderr": asyncio.subprocess.PIPE,
        "env": env if env is not None else build_sanitized_subprocess_env(),
        "cwd": cwd,
    }
    if limit is not None:
        exec_kwargs["limit"] = limit
    if os.name != "nt":
        exec_kwargs["start_new_session"] = True

    proc = await asyncio.create_subprocess_exec(command, *args, **exec_kwargs)
    if proc.stdout is None or proc.stdin is None:
        await _terminate_async_process_group(proc, grace_seconds=shutdown_timeout)
        raise RuntimeError("ACP subprocess requires stdin/stdout pipes")

    stderr_tail: list[bytes] = []

    async def _drain_stderr() -> None:
        if proc.stderr is None:
            return
        total = 0
        try:
            while True:
                chunk = await proc.stderr.read(4096)
                if not chunk:
                    break
                stderr_tail.append(chunk)
                total += len(chunk)
                while total > 8192 and len(stderr_tail) > 1:
                    removed = stderr_tail.pop(0)
                    total -= len(removed)
        except asyncio.CancelledError:
            return
        except Exception:
            return

    stderr_task = asyncio.create_task(_drain_stderr())
    conn = acp.connect_to_agent(client, proc.stdin, proc.stdout)
    try:
        yield conn, proc
    finally:
        try:
            await asyncio.wait_for(conn.close(), timeout=1.0)
        except Exception:
            pass
        await _terminate_async_process_group(proc, grace_seconds=shutdown_timeout)
        if not stderr_task.done():
            stderr_task.cancel()
            try:
                await stderr_task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass


def _extract_usage_payload(
    response_usage: Any,
    usage_update: dict[str, Any] | None = None,
) -> dict[str, int]:
    """Normalize ACP ``PromptResponse.usage`` and ``UsageUpdate`` into LearnGraph token counts."""
    def _read_int(obj: Any, *names: str) -> int:
        if obj is None:
            return 0
        for name in names:
            val = obj.get(name) if isinstance(obj, dict) else getattr(obj, name, None)
            if val is not None:
                try:
                    return max(0, int(val))
                except (TypeError, ValueError):
                    continue
        return 0

    input_tokens = _read_int(response_usage, "input_tokens", "inputTokens")
    output_tokens = _read_int(response_usage, "output_tokens", "outputTokens")
    cached_input_tokens = _read_int(
        response_usage,
        "cached_read_tokens",
        "cachedReadTokens",
        "cached_input_tokens",
        "cache_read_input_tokens",
        "cache_read_tokens",
    )
    cache_creation_input_tokens = _read_int(
        response_usage,
        "cached_write_tokens",
        "cachedWriteTokens",
        "cache_creation_input_tokens",
    )
    reasoning_tokens = _read_int(
        response_usage,
        "thought_tokens",
        "thoughtTokens",
        "reasoning_tokens",
        "thinking_tokens",
    )
    total_tokens = _read_int(response_usage, "total_tokens", "totalTokens")

    if usage_update and isinstance(usage_update, dict):
        used = _read_int(usage_update, "used")
        if used > 0:
            if total_tokens <= 0:
                total_tokens = used
            if input_tokens <= 0 and output_tokens <= 0:
                input_tokens = used

    if total_tokens <= 0 and (input_tokens > 0 or output_tokens > 0 or reasoning_tokens > 0):
        total_tokens = input_tokens + output_tokens + reasoning_tokens

    if (
        input_tokens == 0
        and output_tokens == 0
        and cached_input_tokens == 0
        and cache_creation_input_tokens == 0
        and reasoning_tokens == 0
        and total_tokens == 0
    ):
        return {}

    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cached_input_tokens": cached_input_tokens,
        "cache_creation_input_tokens": cache_creation_input_tokens,
        "reasoning_tokens": reasoning_tokens,
        "total_tokens": total_tokens,
    }


def _extract_raw_input(tool_call: Any) -> Any:
    raw = getattr(tool_call, "raw_input", None)
    if raw is None and isinstance(tool_call, dict):
        raw = tool_call.get("raw_input") if "raw_input" in tool_call else tool_call.get("rawInput")
    if raw is None:
        raw = getattr(tool_call, "rawInput", None)
    return raw


def _is_allowed_learngraph_mcp_call(tool_call: Any) -> bool:
    """Strict allowlist: ONLY LearnGraph MCP ``lg_*`` tools are permitted."""
    name = (
        tool_call.get("name")
        if isinstance(tool_call, dict)
        else getattr(tool_call, "name", None)
    )
    if name != "call_mcp_tool":
        return False
    raw_input = _extract_raw_input(tool_call)
    if not isinstance(raw_input, dict):
        return False
    server_name = raw_input.get("ServerName")
    tool_name = raw_input.get("ToolName")
    return (
        server_name == ACP_MCP_SERVER_NAME
        and isinstance(tool_name, str)
        and tool_name.startswith("lg_")
    )


def _is_allowed_native_web_tool_call(
    tool_call: Any,
    *,
    web_search_enabled: bool,
    search_route: str = "disabled",
) -> bool:
    """Allow Antigravity native read-only web tools ONLY when web search is enabled for this turn."""
    if not web_search_enabled:
        return False
    normalized_route = (search_route or "").strip().casefold()
    if normalized_route == "disabled":
        return False
    name = (
        tool_call.get("name")
        if isinstance(tool_call, dict)
        else getattr(tool_call, "name", None)
    )
    return isinstance(name, str) and name in ACP_NATIVE_WEB_TOOLS


def _extract_block_text(content: Any) -> str:
    if content is None:
        return ""
    text = getattr(content, "text", None)
    if isinstance(text, str):
        return text
    if isinstance(content, dict) and isinstance(content.get("text"), str):
        return content["text"]
    return ""


def _serialize_content_list(content: Any) -> Any:
    if content is None:
        return None
    if isinstance(content, list):
        items = []
        for item in content:
            if hasattr(item, "model_dump"):
                items.append(item.model_dump(mode="json"))
            else:
                items.append(item)
        return items
    if hasattr(content, "model_dump"):
        return content.model_dump(mode="json")
    return content


def _extract_config_option_values(option: Any) -> list[str]:
    raw_options = getattr(option, "options", None)
    if not isinstance(raw_options, list):
        return []
    values: list[str] = []
    for entry in raw_options:
        nested = getattr(entry, "options", None)
        if isinstance(nested, list):
            for sub in nested:
                val = getattr(sub, "value", None)
                if isinstance(val, str) and val:
                    values.append(val)
        else:
            val = getattr(entry, "value", None)
            if isinstance(val, str) and val:
                values.append(val)
    return values


class LearnGraphACPClient(acp.Client):
    """Strict ACP client: allowlists LearnGraph ``lg_*`` MCP tools and per-turn native web search tools."""

    def __init__(self, *, deny_all_tools: bool = False) -> None:
        self._event_queue: asyncio.Queue[dict[str, Any]] | None = None
        self._turn_context: TurnContext | None = None
        self._deny_all_tools = bool(deny_all_tools)

    def bind_event_queue(self, event_queue: asyncio.Queue[dict[str, Any]] | None) -> None:
        self._event_queue = event_queue

    def bind_turn_context(self, turn_context: TurnContext | None) -> None:
        self._turn_context = turn_context

    def _enqueue(self, event: dict[str, Any]) -> None:
        target = self._event_queue
        if target is not None:
            target.put_nowait(event)

    async def request_permission(
        self,
        options: list[PermissionOption],
        session_id: str,
        tool_call: ToolCallUpdate,
        **kwargs: Any,
    ) -> RequestPermissionResponse:
        option_ids = [
            str(getattr(opt, "option_id", ""))
            for opt in (options or [])
            if getattr(opt, "option_id", None)
        ]

        turn_ctx = self._turn_context
        turn_web_search_enabled = bool(turn_ctx.web_search_enabled) if turn_ctx is not None else False
        turn_search_route = str(turn_ctx.search_route or "disabled") if turn_ctx is not None else "disabled"

        if not self._deny_all_tools and (
            _is_allowed_learngraph_mcp_call(tool_call)
            or _is_allowed_native_web_tool_call(
                tool_call,
                web_search_enabled=turn_web_search_enabled,
                search_route=turn_search_route,
            )
        ):
            if "allow" in option_ids:
                return RequestPermissionResponse(outcome=AllowedOutcome(option_id="allow"))
            for opt in options or []:
                if getattr(opt, "kind", None) in {"allow_once", "allow_always"}:
                    return RequestPermissionResponse(
                        outcome=AllowedOutcome(option_id=str(opt.option_id))
                    )
            return RequestPermissionResponse(outcome=AllowedOutcome(option_id="allow"))

        denied_name = (
            tool_call.get("name")
            if isinstance(tool_call, dict)
            else getattr(tool_call, "name", None)
        )
        logger.warning(
            "ACP security allowlist denied non-LearnGraph tool call: session=%s name=%s web_search=%s route=%s raw_input=%r",
            session_id,
            denied_name,
            turn_web_search_enabled,
            turn_search_route,
            _extract_raw_input(tool_call),
        )
        if "deny" in option_ids:
            return RequestPermissionResponse(outcome=AllowedOutcome(option_id="deny"))
        return RequestPermissionResponse(outcome=DeniedOutcome())

    async def session_update(
        self,
        session_id: str,
        update: Any,
        **kwargs: Any,
    ) -> None:
        if isinstance(update, AgentThoughtChunk):
            text = _extract_block_text(update.content)
            if text:
                self._enqueue({"type": "thought_delta", "text": text})
            return

        if isinstance(update, AgentMessageChunk):
            text = _extract_block_text(update.content)
            if text:
                self._enqueue({"type": "text_delta", "text": text})
            return

        if isinstance(update, ToolCallStart):
            self._enqueue(
                {
                    "type": "tool_start",
                    "tool_call_id": update.tool_call_id,
                    "name": update.name or update.title or "tool",
                    "title": update.title or update.name or "tool",
                    "kind": update.kind,
                    "status": update.status or "in_progress",
                    "raw_input": update.raw_input,
                    "raw_output": update.raw_output,
                    "content": _serialize_content_list(update.content),
                }
            )
            return

        if isinstance(update, ToolCallProgress):
            self._enqueue(
                {
                    "type": "tool_progress",
                    "tool_call_id": update.tool_call_id,
                    "name": update.name,
                    "title": update.title,
                    "kind": update.kind,
                    "status": update.status,
                    "raw_input": update.raw_input,
                    "raw_output": update.raw_output,
                    "content": _serialize_content_list(update.content),
                }
            )
            return

        if isinstance(update, AgentPlanUpdate):
            entries = [
                {
                    "content": entry.content,
                    "priority": entry.priority,
                    "status": entry.status,
                }
                for entry in (update.entries or [])
            ]
            self._enqueue({"type": "plan_update", "entries": entries})
            return

        if isinstance(update, UsageUpdate):
            self._enqueue(
                {
                    "type": "usage_update",
                    "used": update.used,
                    "size": update.size,
                    "cost": (
                        update.cost.model_dump(mode="json")
                        if update.cost is not None and hasattr(update.cost, "model_dump")
                        else None
                    ),
                }
            )
            return

    # Host filesystem & terminal capabilities are explicitly disabled.
    async def read_text_file(
        self,
        path: str,
        session_id: str,
        limit: int | None = None,
        line: int | None = None,
        **kwargs: Any,
    ) -> Any:
        raise RequestError.method_not_found("fs/read_text_file")

    async def write_text_file(
        self,
        content: str,
        path: str,
        session_id: str,
        **kwargs: Any,
    ) -> Any:
        raise RequestError.method_not_found("fs/write_text_file")

    async def create_terminal(
        self,
        command: str,
        session_id: str,
        args: list[str] | None = None,
        cwd: str | None = None,
        env: list[Any] | None = None,
        output_byte_limit: int | None = None,
        **kwargs: Any,
    ) -> Any:
        raise RequestError.method_not_found("terminal/create")

    async def terminal_output(
        self,
        session_id: str,
        terminal_id: str,
        **kwargs: Any,
    ) -> Any:
        raise RequestError.method_not_found("terminal/output")

    async def wait_for_terminal_exit(
        self,
        session_id: str,
        terminal_id: str,
        **kwargs: Any,
    ) -> Any:
        raise RequestError.method_not_found("terminal/wait_for_exit")

    async def kill_terminal(
        self,
        session_id: str,
        terminal_id: str,
        **kwargs: Any,
    ) -> Any:
        raise RequestError.method_not_found("terminal/kill")

    async def release_terminal(
        self,
        session_id: str,
        terminal_id: str,
        **kwargs: Any,
    ) -> Any:
        raise RequestError.method_not_found("terminal/release")

    async def ext_method(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        raise RequestError.method_not_found(method)

    async def ext_notification(self, method: str, params: dict[str, Any]) -> None:
        return None


@dataclass
class _PooledACPSession:
    chat_session_id: str
    acp_session_id: str
    channel_token: str | None
    cwd: str
    client: LearnGraphACPClient
    conn: Any
    proc: Any
    cm: Any
    current_model: str | None = None
    current_thought_level: str | None = None
    config_options: list[Any] = field(default_factory=list)
    last_used_at: float = field(default_factory=time.monotonic)
    turn_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    is_new_turn_pending: bool = True
    last_synced_message_id: str | None = None
    last_synced_version_id: str | None = None

    def is_alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None


@dataclass
class _StandbyACPProcess:
    """One pre-initialized idle ``agy acp --stdio`` process ready to adopt the next chat session."""

    cwd: str
    client: LearnGraphACPClient
    conn: Any
    proc: Any
    cm: Any
    created_at: float = field(default_factory=time.monotonic)

    def is_alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None


@dataclass
class _BackgroundACPWorker:
    """Resident tool-free ``agy acp --stdio`` worker for lightweight one-shot turns."""

    worker_id: str
    cwd: str
    client: LearnGraphACPClient
    conn: Any
    proc: Any
    cm: Any
    last_used_at: float = field(default_factory=time.monotonic)
    in_use: bool = False

    def is_alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None


class ACPSessionPool:
    """Manages reusable ``agy acp`` stdio sessions and lightweight resident background workers."""

    def __init__(
        self,
        settings: ACPSettings,
        registry: TurnContextRegistry,
        mcp_url_provider: Callable[[], str],
        *,
        reaper_interval_seconds: float | None = None,
    ) -> None:
        self.settings = settings
        self.registry = registry
        self._mcp_url_provider = mcp_url_provider
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._loop_ready = threading.Event()
        self._sessions: OrderedDict[str, _PooledACPSession] = OrderedDict()
        self._session_locks: dict[str, asyncio.Lock] = {}
        self._active_turn_ids: dict[str, str] = {}
        self._active_version_ids: dict[str, str | None] = {}
        self._turn_tasks: dict[str, asyncio.Task[Any]] = {}
        self._pool_lock: asyncio.Lock | None = None
        self._bg_workers: list[_BackgroundACPWorker] = []
        self._bg_lock: asyncio.Lock | None = None
        self._bg_semaphore: asyncio.Semaphore | None = None
        self._standby: _StandbyACPProcess | None = None
        self._standby_lock: asyncio.Lock | None = None
        self._prewarm_task: asyncio.Task[Any] | None = None
        self._active_queues_lock = threading.Lock()
        self._active_turn_queues: dict[str, tuple[str, queue.Queue[dict[str, Any]]]] = {}
        self._reaper_task: asyncio.Task[Any] | None = None
        self._reaper_interval_seconds = max(
            0.01,
            float(
                reaper_interval_seconds
                if reaper_interval_seconds is not None
                else settings.idle_reaper_interval_seconds
            ),
        )
        self._shutting_down = False
        self._closed = False

    def start(self) -> None:
        """Start the dedicated background event loop thread and idle reaper."""
        if self._thread is not None and self._thread.is_alive():
            return
        self._closed = False
        self._shutting_down = False
        self._loop_ready.clear()

        def _runner() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop
            self._pool_lock = asyncio.Lock()
            self._bg_lock = asyncio.Lock()
            self._standby_lock = asyncio.Lock()
            self._bg_semaphore = asyncio.Semaphore(max(1, int(self.settings.bg_concurrency)))
            self._reaper_task = loop.create_task(self._idle_reaper_loop())
            self._loop_ready.set()
            try:
                loop.run_forever()
            finally:
                try:
                    pending = asyncio.all_tasks(loop)
                    for task in pending:
                        task.cancel()
                    if pending:
                        loop.run_until_complete(
                            asyncio.gather(*pending, return_exceptions=True)
                        )
                except Exception:
                    pass
                loop.close()

        self._thread = threading.Thread(
            target=_runner,
            name="learngraph-acp-pool",
            daemon=True,
        )
        self._thread.start()
        self._loop_ready.wait(timeout=5.0)

    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        if self._loop is None or self._loop.is_closed():
            self.start()
        assert self._loop is not None
        return self._loop

    def _get_session_lock(self, chat_session_id: str) -> asyncio.Lock:
        lock = self._session_locks.get(chat_session_id)
        if lock is None:
            lock = asyncio.Lock()
            self._session_locks[chat_session_id] = lock
        return lock

    def _is_session_locked(self, chat_session_id: str) -> bool:
        lock = self._session_locks.get(chat_session_id)
        return bool(lock is not None and lock.locked())

    def _cleanup_idle_session_lock(self, chat_session_id: str) -> None:
        if chat_session_id in self._sessions:
            return
        lock = self._session_locks.get(chat_session_id)
        if lock is not None and not lock.locked():
            self._session_locks.pop(chat_session_id, None)

    def has_active_session(self, chat_session_id: str) -> bool:
        entry = self._sessions.get(chat_session_id)
        return bool(entry is not None and entry.is_alive())

    def has_standby(self) -> bool:
        standby = self._standby
        return bool(standby is not None and standby.is_alive())

    async def _destroy_standby_process(self, standby: _StandbyACPProcess) -> None:
        try:
            await standby.cm.__aexit__(None, None, None)
        except Exception:
            logger.debug("Error closing ACP standby subprocess context", exc_info=True)
        await _terminate_async_process_group(standby.proc, grace_seconds=2.0)
        try:
            shutil.rmtree(standby.cwd, ignore_errors=True)
        except Exception:
            pass

    async def _spawn_standby_process(self) -> _StandbyACPProcess:
        binary = self.settings.resolve_binary_path()
        if not binary:
            raise RuntimeError(
                "Antigravity ACP binary ('agy') was not found. "
                "Install agy or set LEARNGRAPH_ACP_BINARY."
            )

        args = ["acp", "--stdio"]
        if not self.settings.include_default_customizations:
            args.append("--include-default-customizations=false")

        cwd = tempfile.mkdtemp(prefix="lg-acp-cwd-")
        env = _build_sanitized_subprocess_env()
        client = LearnGraphACPClient()
        cm = _spawn_isolated_agent_process(
            client,
            binary,
            *args,
            env=env,
            cwd=cwd,
            limit=self.settings.subprocess_buffer_limit,
        )
        try:
            conn, proc = await cm.__aenter__()
            await conn.initialize(
                protocol_version=acp.PROTOCOL_VERSION,
                client_capabilities=ClientCapabilities(),
                client_info=Implementation(
                    name="learngraph",
                    title="LearnGraph",
                    version="0.8.3",
                ),
            )
            return _StandbyACPProcess(
                cwd=cwd,
                client=client,
                conn=conn,
                proc=proc,
                cm=cm,
                created_at=time.monotonic(),
            )
        except Exception:
            try:
                await cm.__aexit__(None, None, None)
            except Exception:
                pass
            shutil.rmtree(cwd, ignore_errors=True)
            raise

    async def _ensure_standby_async(self) -> bool:
        """Ensure at most 1 warm idle standby ``agy acp`` process exists when enabled."""
        if (
            not self.settings.standby_prewarm_enabled
            or self._closed
            or self._shutting_down
        ):
            return False
        if not self.settings.resolve_binary_path():
            return False
        if self._standby_lock is None:
            self._standby_lock = asyncio.Lock()
        async with self._standby_lock:
            if self._closed or self._shutting_down:
                return False
            existing = self._standby
            if existing is not None:
                if existing.is_alive():
                    return True
                self._standby = None
                await self._destroy_standby_process(existing)
            try:
                standby = await self._spawn_standby_process()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.debug("ACP standby prewarm failed; will spawn on demand", exc_info=True)
                return False
            if self._closed or self._shutting_down:
                await self._destroy_standby_process(standby)
                return False
            self._standby = standby
            return True

    async def _take_standby_async(self) -> _StandbyACPProcess | None:
        if self._standby_lock is None:
            self._standby_lock = asyncio.Lock()
        async with self._standby_lock:
            standby = self._standby
            self._standby = None
        if standby is None:
            return None
        if not standby.is_alive():
            await self._destroy_standby_process(standby)
            return None
        return standby

    def _schedule_prewarm_on_loop(self) -> bool:
        if (
            not self.settings.standby_prewarm_enabled
            or self._closed
            or self._shutting_down
            or not self.settings.resolve_binary_path()
        ):
            return False
        loop = self._loop
        if loop is None or loop.is_closed():
            return False

        def _kick() -> None:
            if self._closed or self._shutting_down:
                return
            if self._standby is not None and self._standby.is_alive():
                return
            if self._prewarm_task is not None and not self._prewarm_task.done():
                return
            self._prewarm_task = loop.create_task(self._ensure_standby_async())

        try:
            loop.call_soon_threadsafe(_kick)
            return True
        except RuntimeError:
            return False

    def schedule_prewarm(self) -> bool:
        """Asynchronously prewarm 1 standby ``agy acp`` process in the background."""
        if (
            not self.settings.standby_prewarm_enabled
            or self._closed
            or self._shutting_down
            or not self.settings.resolve_binary_path()
        ):
            return False
        self._ensure_loop()
        return self._schedule_prewarm_on_loop()

    def prewarm_standby(self, *, timeout: float = 15.0) -> bool:
        """Synchronously ensure the single warm standby ``agy acp`` process is ready."""
        if (
            not self.settings.standby_prewarm_enabled
            or self._closed
            or self._shutting_down
            or not self.settings.resolve_binary_path()
        ):
            return False
        loop = self._ensure_loop()
        fut = asyncio.run_coroutine_threadsafe(self._ensure_standby_async(), loop)
        try:
            return bool(fut.result(timeout=max(0.1, float(timeout))))
        except Exception:
            logger.debug("ACP prewarm_standby did not complete", exc_info=True)
            return False

    async def _destroy_background_worker(self, worker: _BackgroundACPWorker) -> None:
        try:
            await worker.cm.__aexit__(None, None, None)
        except Exception:
            logger.debug(
                "Error closing ACP background worker %s",
                worker.worker_id,
                exc_info=True,
            )
        await _terminate_async_process_group(worker.proc, grace_seconds=2.0)
        try:
            shutil.rmtree(worker.cwd, ignore_errors=True)
        except Exception:
            pass

    async def _evict_expired_idle_sessions(self) -> int:
        evicted = 0
        now = time.monotonic()
        if self._pool_lock is not None:
            async with self._pool_lock:
                stale_keys = [
                    key
                    for key, entry in list(self._sessions.items())
                    if not entry.turn_lock.locked()
                    and not self._is_session_locked(key)
                    and (
                        not entry.is_alive()
                        or (now - entry.last_used_at) > self.settings.idle_ttl_seconds
                    )
                ]
                for key in stale_keys:
                    entry = self._sessions.pop(key, None)
                    if entry is not None:
                        await self._destroy_entry(entry)
                        self._cleanup_idle_session_lock(key)
                        evicted += 1
        if self._bg_lock is not None:
            stale_workers: list[_BackgroundACPWorker] = []
            async with self._bg_lock:
                remaining: list[_BackgroundACPWorker] = []
                for worker in self._bg_workers:
                    if not worker.in_use and (
                        not worker.is_alive()
                        or (now - worker.last_used_at) > self.settings.idle_ttl_seconds
                    ):
                        stale_workers.append(worker)
                    else:
                        remaining.append(worker)
                self._bg_workers = remaining
            for worker in stale_workers:
                await self._destroy_background_worker(worker)
                evicted += 1
        if self._standby_lock is not None:
            stale_standby: _StandbyACPProcess | None = None
            async with self._standby_lock:
                standby = self._standby
                if standby is not None and (
                    not standby.is_alive()
                    or (now - standby.created_at) > self.settings.idle_ttl_seconds
                ):
                    stale_standby = standby
                    self._standby = None
            if stale_standby is not None:
                await self._destroy_standby_process(stale_standby)
                evicted += 1
        return evicted

    async def _idle_reaper_loop(self) -> None:
        """Periodically reap expired idle ACP subprocesses."""
        try:
            while not self._closed:
                await asyncio.sleep(self._reaper_interval_seconds)
                if self._closed:
                    break
                try:
                    evicted = await self._evict_expired_idle_sessions()
                    if evicted:
                        logger.info(
                            "ACP idle reaper cleaned up %d expired subprocess(es)",
                            evicted,
                        )
                except Exception:
                    logger.debug("ACP idle reaper tick failed", exc_info=True)
        except asyncio.CancelledError:
            return

    async def _destroy_entry(self, entry: _PooledACPSession) -> None:
        if entry.channel_token:
            try:
                self.registry.release_channel(entry.channel_token)
            except Exception:
                pass
        try:
            await entry.cm.__aexit__(None, None, None)
        except Exception:
            logger.debug(
                "Error closing ACP subprocess context for %s",
                entry.chat_session_id,
                exc_info=True,
            )
        await _terminate_async_process_group(entry.proc, grace_seconds=2.0)
        try:
            shutil.rmtree(entry.cwd, ignore_errors=True)
        except Exception:
            pass

    async def _evict_expired_and_overflow(self, *, keep_key: str | None = None) -> None:
        now = time.monotonic()
        stale_keys = [
            key
            for key, entry in self._sessions.items()
            if key != keep_key
            and not entry.turn_lock.locked()
            and not self._is_session_locked(key)
            and (
                not entry.is_alive()
                or (now - entry.last_used_at) > self.settings.idle_ttl_seconds
            )
        ]
        for key in stale_keys:
            entry = self._sessions.pop(key, None)
            if entry is not None:
                await self._destroy_entry(entry)
                self._cleanup_idle_session_lock(key)

        while len(self._sessions) >= max(1, self.settings.max_sessions):
            evict_key = next(
                (
                    key
                    for key, entry in self._sessions.items()
                    if key != keep_key
                    and not entry.turn_lock.locked()
                    and not self._is_session_locked(key)
                ),
                None,
            )
            if evict_key is None:
                break
            entry = self._sessions.pop(evict_key)
            await self._destroy_entry(entry)
            self._cleanup_idle_session_lock(evict_key)

    async def _spawn_session(
        self,
        chat_session_id: str,
        *,
        attach_mcp: bool = True,
    ) -> _PooledACPSession:
        standby = await self._take_standby_async()
        if standby is not None:
            channel_token = (
                self.registry.allocate_channel(chat_session_id) if attach_mcp else None
            )
            try:
                mcp_servers: list[HttpMcpServer] = []
                if attach_mcp and channel_token is not None:
                    mcp_url = self._mcp_url_provider()
                    mcp_servers.append(
                        HttpMcpServer(
                            name=ACP_MCP_SERVER_NAME,
                            url=mcp_url,
                            headers=[HttpHeader(name=ACP_TOKEN_HEADER, value=channel_token)],
                        )
                    )
                new_resp = await standby.conn.new_session(
                    cwd=standby.cwd,
                    mcp_servers=mcp_servers,
                )
                return _PooledACPSession(
                    chat_session_id=chat_session_id,
                    acp_session_id=new_resp.session_id,
                    channel_token=channel_token,
                    cwd=standby.cwd,
                    client=standby.client,
                    conn=standby.conn,
                    proc=standby.proc,
                    cm=standby.cm,
                    config_options=list(new_resp.config_options or []),
                    last_used_at=time.monotonic(),
                    is_new_turn_pending=True,
                )
            except Exception:
                logger.debug(
                    "Warm ACP standby reuse failed for %s; falling back to fresh spawn",
                    chat_session_id,
                    exc_info=True,
                )
                if channel_token is not None:
                    self.registry.release_channel(channel_token)
                await self._destroy_standby_process(standby)

        binary = self.settings.resolve_binary_path()
        if not binary:
            raise RuntimeError(
                "Antigravity ACP binary ('agy') was not found. "
                "Install agy or set LEARNGRAPH_ACP_BINARY."
            )

        args = ["acp", "--stdio"]
        if not self.settings.include_default_customizations:
            args.append("--include-default-customizations=false")

        cwd = tempfile.mkdtemp(prefix="lg-acp-cwd-")
        env = _build_sanitized_subprocess_env()
        client = LearnGraphACPClient()
        channel_token = (
            self.registry.allocate_channel(chat_session_id) if attach_mcp else None
        )

        cm = _spawn_isolated_agent_process(
            client,
            binary,
            *args,
            env=env,
            cwd=cwd,
            limit=self.settings.subprocess_buffer_limit,
        )
        try:
            conn, proc = await cm.__aenter__()
            await conn.initialize(
                protocol_version=acp.PROTOCOL_VERSION,
                client_capabilities=ClientCapabilities(),
                client_info=Implementation(
                    name="learngraph",
                    title="LearnGraph",
                    version="0.8.3",
                ),
            )
            mcp_servers: list[HttpMcpServer] = []
            if attach_mcp and channel_token is not None:
                mcp_url = self._mcp_url_provider()
                mcp_servers.append(
                    HttpMcpServer(
                        name=ACP_MCP_SERVER_NAME,
                        url=mcp_url,
                        headers=[HttpHeader(name=ACP_TOKEN_HEADER, value=channel_token)],
                    )
                )
            new_resp = await conn.new_session(
                cwd=cwd,
                mcp_servers=mcp_servers,
            )
            return _PooledACPSession(
                chat_session_id=chat_session_id,
                acp_session_id=new_resp.session_id,
                channel_token=channel_token,
                cwd=cwd,
                client=client,
                conn=conn,
                proc=proc,
                cm=cm,
                config_options=list(new_resp.config_options or []),
                last_used_at=time.monotonic(),
                is_new_turn_pending=True,
            )
        except Exception:
            if channel_token is not None:
                self.registry.release_channel(channel_token)
            try:
                await cm.__aexit__(None, None, None)
            except Exception:
                pass
            shutil.rmtree(cwd, ignore_errors=True)
            raise

    async def _spawn_background_worker(self, *, init_timeout: float = 30.0) -> _BackgroundACPWorker:
        """Spawn a lightweight, tool-free resident ``agy acp --stdio`` worker."""
        binary = self.settings.resolve_binary_path()
        if not binary:
            raise ACPWorkerStartupError(
                "Antigravity ACP binary ('agy') was not found. "
                "Install agy or set LEARNGRAPH_ACP_BINARY."
            )

        args = ["acp", "--stdio", "--include-default-customizations=false"]
        cwd = tempfile.mkdtemp(prefix="lg-acp-bg-")
        env = _build_sanitized_subprocess_env()
        client = LearnGraphACPClient(deny_all_tools=True)
        worker_id = f"bg-{uuid4().hex[:10]}"

        cm = _spawn_isolated_agent_process(
            client,
            binary,
            *args,
            env=env,
            cwd=cwd,
            limit=self.settings.subprocess_buffer_limit,
        )
        try:
            conn, proc = await asyncio.wait_for(
                cm.__aenter__(),
                timeout=max(1.0, init_timeout),
            )
            await asyncio.wait_for(
                conn.initialize(
                    protocol_version=acp.PROTOCOL_VERSION,
                    client_capabilities=ClientCapabilities(),
                    client_info=Implementation(
                        name="learngraph",
                        title="LearnGraph",
                        version="0.8.3",
                    ),
                ),
                timeout=max(1.0, init_timeout),
            )
            return _BackgroundACPWorker(
                worker_id=worker_id,
                cwd=cwd,
                client=client,
                conn=conn,
                proc=proc,
                cm=cm,
                last_used_at=time.monotonic(),
                in_use=True,
            )
        except TimeoutError as exc:
            try:
                await cm.__aexit__(None, None, None)
            except Exception:
                pass
            shutil.rmtree(cwd, ignore_errors=True)
            raise ProviderTimeoutError(
                f"Antigravity ACP background worker startup timed out after {init_timeout:.1f}s"
            ) from exc
        except Exception as exc:
            try:
                await cm.__aexit__(None, None, None)
            except Exception:
                pass
            shutil.rmtree(cwd, ignore_errors=True)
            raise ACPWorkerStartupError(
                f"Antigravity ACP background worker failed to initialize: {exc}"
            ) from exc

    async def _acquire_background_worker(self, *, init_timeout: float = 30.0) -> _BackgroundACPWorker:
        if self._bg_lock is None:
            self._bg_lock = asyncio.Lock()
        dead_workers: list[_BackgroundACPWorker] = []
        chosen: _BackgroundACPWorker | None = None
        async with self._bg_lock:
            alive_list: list[_BackgroundACPWorker] = []
            for worker in self._bg_workers:
                if not worker.is_alive() and not worker.in_use:
                    dead_workers.append(worker)
                    continue
                alive_list.append(worker)
                if chosen is None and not worker.in_use and worker.is_alive():
                    worker.in_use = True
                    worker.last_used_at = time.monotonic()
                    chosen = worker
            self._bg_workers = alive_list
        for dead in dead_workers:
            await self._destroy_background_worker(dead)
        if chosen is not None:
            return chosen
        worker = await self._spawn_background_worker(init_timeout=init_timeout)
        async with self._bg_lock:
            self._bg_workers.append(worker)
        return worker

    async def _release_background_worker(
        self,
        worker: _BackgroundACPWorker,
        *,
        healthy: bool,
    ) -> None:
        if self._bg_lock is None:
            self._bg_lock = asyncio.Lock()
        destroy = (not healthy) or (not worker.is_alive()) or self._closed
        async with self._bg_lock:
            if destroy:
                self._bg_workers = [w for w in self._bg_workers if w is not worker]
                worker.in_use = False
            else:
                worker.in_use = False
                worker.last_used_at = time.monotonic()
        if destroy:
            await self._destroy_background_worker(worker)

    async def _reset_session_async(self, chat_session_id: str) -> bool:
        session_lock = self._get_session_lock(chat_session_id)
        async with session_lock:
            if self._pool_lock is None:
                entry = self._sessions.get(chat_session_id)
                if entry is not None:
                    if entry.turn_lock.locked():
                        raise RuntimeError(
                            f"Refusing to reset active ACP session {chat_session_id} while turn_lock is held"
                        )
                    self._sessions.pop(chat_session_id, None)
                    await self._destroy_entry(entry)
                    return True
                return False
            async with self._pool_lock:
                entry = self._sessions.get(chat_session_id)
                if entry is None:
                    return False
                if entry.turn_lock.locked():
                    raise RuntimeError(
                        f"Refusing to reset active ACP session {chat_session_id} while turn_lock is held"
                    )
                self._sessions.pop(chat_session_id, None)
            await self._destroy_entry(entry)
            return True

    def reset_session(
        self,
        chat_session_id: str,
        *,
        wait: bool = True,
        timeout: float = 5.0,
    ) -> bool:
        """Gracefully close and remove the cached ACP subprocess for ``chat_session_id``."""
        loop = self._loop
        if loop is None or loop.is_closed():
            return self._sessions.pop(chat_session_id, None) is not None
        try:
            fut = asyncio.run_coroutine_threadsafe(
                self._reset_session_async(chat_session_id),
                loop,
            )
        except RuntimeError:
            return False
        if not wait:
            return True
        try:
            return bool(fut.result(timeout=max(0.1, float(timeout))))
        except Exception:
            logger.debug(
                "Timed out or errored waiting for ACP reset_session(%s)",
                chat_session_id,
                exc_info=True,
            )
            return False

    async def _get_or_create(
        self,
        chat_session_id: str,
        *,
        check_watermark: bool = False,
        expected_synced_message_id: str | None = None,
        expected_synced_version_id: str | None = None,
    ) -> tuple[_PooledACPSession, bool]:
        assert self._pool_lock is not None
        async with self._pool_lock:
            existing = self._sessions.get(chat_session_id)
            if existing is not None and existing.is_alive():
                watermark_mismatch = (
                    check_watermark
                    and not existing.is_new_turn_pending
                    and (
                        existing.last_synced_message_id != expected_synced_message_id
                        or existing.last_synced_version_id != expected_synced_version_id
                    )
                )
                if not watermark_mismatch:
                    self._sessions.move_to_end(chat_session_id)
                    existing.last_used_at = time.monotonic()
                    return existing, False
                if existing.turn_lock.locked():
                    raise RuntimeError(
                        f"Refusing to destroy active ACP session {chat_session_id} while turn_lock is held"
                    )
                logger.info(
                    "ACP session timeline watermark mismatch for %s "
                    "(cached=%s/%s expected=%s/%s); resetting cached subprocess",
                    chat_session_id,
                    existing.last_synced_message_id,
                    existing.last_synced_version_id,
                    expected_synced_message_id,
                    expected_synced_version_id,
                )
                self._sessions.pop(chat_session_id, None)
                await self._destroy_entry(existing)
            elif existing is not None:
                if existing.turn_lock.locked():
                    raise RuntimeError(
                        f"Refusing to destroy active ACP session {chat_session_id} while turn_lock is held"
                    )
                self._sessions.pop(chat_session_id, None)
                await self._destroy_entry(existing)
            await self._evict_expired_and_overflow(keep_key=chat_session_id)
            created = await self._spawn_session(chat_session_id)
            self._sessions[chat_session_id] = created
            return created, True

    async def _apply_session_model_and_effort(
        self,
        conn: Any,
        acp_session_id: str,
        config_options: list[Any],
        *,
        model_id: str | None,
        thinking_mode: str | None,
        current_model: str | None = None,
        current_thought_level: str | None = None,
        log_label: str = "",
        timeout_seconds: float | None = None,
    ) -> tuple[list[Any], str | None, str | None]:
        options = list(config_options or [])
        target_model = (model_id or self.settings.default_model).strip()
        if target_model and target_model != current_model:
            try:
                coro = conn.set_config_option(
                    "model",
                    acp_session_id,
                    target_model,
                )
                resp = (
                    await asyncio.wait_for(coro, timeout=max(0.5, timeout_seconds))
                    if timeout_seconds is not None
                    else await coro
                )
                options = list(getattr(resp, "config_options", None) or options)
                current_model = target_model
                current_thought_level = None
            except TimeoutError as exc:
                raise ProviderTimeoutError(
                    f"Antigravity ACP set_config_option(model={target_model}) timed out"
                ) from exc
            except Exception as exc:
                logger.warning(
                    "ACP set_config_option(model=%s) failed for %s: %s",
                    target_model,
                    log_label or acp_session_id,
                    exc,
                )

        normalized_mode = (thinking_mode or "").strip().casefold()
        if not normalized_mode:
            return options, current_model, current_thought_level
        thought_opt = next(
            (
                opt
                for opt in options
                if getattr(opt, "id", None) == "thought_level"
            ),
            None,
        )
        if thought_opt is None:
            return options, current_model, current_thought_level

        allowed_values = _extract_config_option_values(thought_opt)
        if current_thought_level is None:
            raw_current = getattr(thought_opt, "current_value", None)
            if isinstance(raw_current, str) and raw_current.strip():
                current_thought_level = raw_current.strip()

        chosen: str | None = None
        if normalized_mode in {"off", "none"}:
            if allowed_values:
                allowed_lower = {v.casefold(): v for v in allowed_values}
                for candidate in _OFF_THOUGHT_CANDIDATES:
                    if candidate in allowed_lower:
                        chosen = allowed_lower[candidate]
                        break
                if chosen is None:
                    chosen = allowed_values[0]
            else:
                chosen = "none"
        elif normalized_mode in _VALID_THOUGHT_LEVELS:
            chosen = normalized_mode
            if allowed_values and chosen not in allowed_values:
                order = ("low", "medium", "high", "xhigh", "max")
                req_idx = order.index(chosen)
                lower = [
                    v
                    for v in order
                    if v in allowed_values and order.index(v) <= req_idx
                ]
                chosen = lower[-1] if lower else allowed_values[0]

        if chosen and chosen != current_thought_level:
            try:
                coro = conn.set_config_option(
                    "thought_level",
                    acp_session_id,
                    chosen,
                )
                resp = (
                    await asyncio.wait_for(coro, timeout=max(0.5, timeout_seconds))
                    if timeout_seconds is not None
                    else await coro
                )
                options = list(getattr(resp, "config_options", None) or options)
                current_thought_level = chosen
            except TimeoutError as exc:
                raise ProviderTimeoutError(
                    f"Antigravity ACP set_config_option(thought_level={chosen}) timed out"
                ) from exc
            except Exception as exc:
                logger.warning(
                    "ACP set_config_option(thought_level=%s) failed: %s",
                    chosen,
                    exc,
                )
        return options, current_model, current_thought_level

    async def _apply_model_and_effort(
        self,
        entry: _PooledACPSession,
        *,
        model_id: str | None,
        thinking_mode: str | None,
    ) -> None:
        (
            entry.config_options,
            entry.current_model,
            entry.current_thought_level,
        ) = await self._apply_session_model_and_effort(
            entry.conn,
            entry.acp_session_id,
            entry.config_options,
            model_id=model_id,
            thinking_mode=thinking_mode,
            current_model=entry.current_model,
            current_thought_level=entry.current_thought_level,
            log_label=entry.chat_session_id,
        )

    async def _run_turn_async(
        self,
        *,
        chat_session_id: str,
        turn_context: TurnContext,
        prompt_builder: Callable[[bool], Sequence[TextContentBlock | ImageContentBlock]],
        model_id: str | None,
        thinking_mode: str | None,
        out_queue: queue.Queue[dict[str, Any]],
        check_watermark: bool = False,
        expected_synced_message_id: str | None = None,
        expected_synced_version_id: str | None = None,
        next_synced_message_id: str | None = None,
        next_synced_version_id: str | None = None,
        turn_id: str | None = None,
        turn_cancel_event: threading.Event | None = None,
    ) -> None:
        resolved_turn_id = turn_id or uuid4().hex
        current_task = asyncio.current_task()
        if current_task is not None:
            self._turn_tasks[resolved_turn_id] = current_task
        session_lock = self._get_session_lock(chat_session_id)
        try:
            async with session_lock:
                if turn_cancel_event is not None and turn_cancel_event.is_set():
                    out_queue.put({"type": "cancelled"})
                    return
                self._active_turn_ids[chat_session_id] = resolved_turn_id
                self._active_version_ids[chat_session_id] = turn_context.assistant_version_id
                entry: _PooledACPSession | None = None
                try:
                    entry, is_new = await self._get_or_create(
                        chat_session_id,
                        check_watermark=check_watermark,
                        expected_synced_message_id=expected_synced_message_id,
                        expected_synced_version_id=expected_synced_version_id,
                    )
                    async with entry.turn_lock:
                        await self._apply_model_and_effort(
                            entry,
                            model_id=model_id,
                            thinking_mode=thinking_mode,
                        )
                        prompt_blocks = list(prompt_builder(is_new or entry.is_new_turn_pending))
                        async_events: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
                        entry.client.bind_event_queue(async_events)
                        entry.client.bind_turn_context(turn_context)
                        if entry.channel_token:
                            self.registry.bind_turn(entry.channel_token, turn_context)
                        turn_context.attach_async_queue(asyncio.get_running_loop(), async_events)

                        last_usage_update: list[dict[str, Any] | None] = [None]

                        async def _forwarder() -> None:
                            while True:
                                item = await async_events.get()
                                if item.get("type") == "_sentinel":
                                    break
                                if item.get("type") == "usage_update":
                                    last_usage_update[0] = item
                                out_queue.put(item)

                        forward_task = asyncio.create_task(_forwarder())
                        try:
                            response = await entry.conn.prompt(
                                session_id=entry.acp_session_id,
                                prompt=prompt_blocks,
                            )
                            entry.is_new_turn_pending = False
                            entry.last_used_at = time.monotonic()
                            if response.stop_reason != "cancelled":
                                if next_synced_message_id is not None or check_watermark:
                                    entry.last_synced_message_id = next_synced_message_id
                                    entry.last_synced_version_id = next_synced_version_id
                            await async_events.put({"type": "_sentinel"})
                            await forward_task
                            usage_payload = _extract_usage_payload(
                                getattr(response, "usage", None),
                                last_usage_update[0],
                            )
                            out_queue.put(
                                {
                                    "type": "prompt_completed",
                                    "stop_reason": response.stop_reason,
                                    "usage": usage_payload,
                                }
                            )
                        finally:
                            if not forward_task.done():
                                forward_task.cancel()
                            entry.client.bind_event_queue(None)
                            entry.client.bind_turn_context(None)
                            turn_context.detach_async_queue()
                            if entry.channel_token:
                                self.registry.clear_turn(entry.channel_token)
                except Exception as exc:
                    # Drop broken subprocess from pool so next turn starts fresh.
                    if entry is not None and not entry.is_alive():
                        if self._pool_lock is not None:
                            async with self._pool_lock:
                                if self._sessions.get(chat_session_id) is entry:
                                    self._sessions.pop(chat_session_id, None)
                        elif self._sessions.get(chat_session_id) is entry:
                            self._sessions.pop(chat_session_id, None)
                        await self._destroy_entry(entry)
                    out_queue.put({"type": "error", "error": exc})
                finally:
                    if self._active_turn_ids.get(chat_session_id) == resolved_turn_id:
                        self._active_turn_ids.pop(chat_session_id, None)
                        self._active_version_ids.pop(chat_session_id, None)
        except asyncio.CancelledError:
            out_queue.put({"type": "cancelled"})
        finally:
            self._turn_tasks.pop(resolved_turn_id, None)
            out_queue.put({"type": "_done"})

    def stream_turn(
        self,
        *,
        chat_session_id: str,
        turn_context: TurnContext,
        prompt_builder: Callable[[bool], Sequence[TextContentBlock | ImageContentBlock]],
        model_id: str | None = None,
        thinking_mode: str | None = None,
        cancel_check: Callable[[], bool] | None = None,
        poll_interval: float = 0.2,
        check_watermark: bool = False,
        expected_synced_message_id: str | None = None,
        expected_synced_version_id: str | None = None,
        next_synced_message_id: str | None = None,
        next_synced_version_id: str | None = None,
    ) -> Iterator[dict[str, Any]]:
        """Synchronously stream ACP session events + side effects for one chat turn."""
        loop = self._ensure_loop()
        out_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        turn_id = uuid4().hex
        turn_cancel_event = threading.Event()
        with self._active_queues_lock:
            self._active_turn_queues[turn_id] = (chat_session_id, out_queue)
        future = asyncio.run_coroutine_threadsafe(
            self._run_turn_async(
                chat_session_id=chat_session_id,
                turn_context=turn_context,
                prompt_builder=prompt_builder,
                model_id=model_id,
                thinking_mode=thinking_mode,
                out_queue=out_queue,
                check_watermark=check_watermark,
                expected_synced_message_id=expected_synced_message_id,
                expected_synced_version_id=expected_synced_version_id,
                next_synced_message_id=next_synced_message_id,
                next_synced_version_id=next_synced_version_id,
                turn_id=turn_id,
                turn_cancel_event=turn_cancel_event,
            ),
            loop,
        )
        cancel_sent = False
        try:
            while True:
                # Drain any side effects pushed synchronously before checking main queue.
                for side_effect in turn_context.drain_side_effects():
                    yield {"type": "side_effect", "side_effect": side_effect}

                if cancel_check is not None and not cancel_sent and cancel_check():
                    cancel_sent = True
                    turn_cancel_event.set()
                    self._cancel_specific_turn(chat_session_id, turn_id)
                    yield {"type": "cancelled"}
                    break

                try:
                    item = out_queue.get(timeout=poll_interval)
                except queue.Empty:
                    if future.done():
                        break
                    continue

                item_type = item.get("type")
                if item_type == "_done":
                    break
                if item_type == "shutdown_interrupted":
                    turn_cancel_event.set()
                    yield item
                    break
                if item_type == "_side_effect_wakeup":
                    # Unified wakeup envelope pushed by TurnContext; immediately
                    # drain any queued side effects of any type without leaking it.
                    for side_effect in turn_context.drain_side_effects():
                        yield {"type": "side_effect", "side_effect": side_effect}
                    continue
                yield item

            # Final side-effect flush.
            for side_effect in turn_context.drain_side_effects():
                yield {"type": "side_effect", "side_effect": side_effect}
        finally:
            with self._active_queues_lock:
                self._active_turn_queues.pop(turn_id, None)

    async def _run_oneshot_turn_async(
        self,
        *,
        prompt_blocks: Sequence[TextContentBlock | ImageContentBlock],
        model_id: str | None,
        thinking_mode: str | None,
        out_queue: queue.Queue[dict[str, Any]],
        timeout_seconds: float | None = 180.0,
        stream_read_timeout_seconds: float | None = None,
    ) -> None:
        if self._bg_semaphore is None:
            self._bg_semaphore = asyncio.Semaphore(max(1, int(self.settings.bg_concurrency)))

        total_timeout = (
            max(0.2, float(timeout_seconds))
            if timeout_seconds is not None
            else None
        )
        read_timeout = (
            max(0.1, float(stream_read_timeout_seconds))
            if stream_read_timeout_seconds is not None
            else (min(total_timeout, 90.0) if total_timeout is not None else None)
        )
        started_at = time.monotonic()
        total_deadline = started_at + total_timeout if total_timeout is not None else None

        def _remaining() -> float | None:
            if total_deadline is None:
                return None
            rem = total_deadline - time.monotonic()
            if rem <= 0:
                raise ProviderTimeoutError(
                    f"Antigravity ACP oneshot request timed out after {total_timeout:.1f}s"
                )
            return rem

        semaphore_acquired = False
        worker: _BackgroundACPWorker | None = None
        worker_healthy = False
        acp_session_id: str | None = None
        pending_error: Exception | None = None

        try:
            rem = _remaining()
            try:
                if rem is not None:
                    await asyncio.wait_for(self._bg_semaphore.acquire(), timeout=rem)
                else:
                    await self._bg_semaphore.acquire()
                semaphore_acquired = True
            except TimeoutError as exc:
                raise ProviderTimeoutError(
                    f"Antigravity ACP background worker pool busy; timed out after {total_timeout:.1f}s"
                ) from exc

            rem = _remaining()
            init_budget = min(30.0, rem) if rem is not None else 30.0
            worker = await self._acquire_background_worker(init_timeout=init_budget)

            rem = _remaining()
            try:
                new_coro = worker.conn.new_session(cwd=worker.cwd, mcp_servers=[])
                new_resp = (
                    await asyncio.wait_for(new_coro, timeout=rem)
                    if rem is not None
                    else await new_coro
                )
            except TimeoutError as exc:
                raise ProviderTimeoutError(
                    "Antigravity ACP new_session timed out"
                ) from exc

            acp_session_id = new_resp.session_id
            rem = _remaining()
            await self._apply_session_model_and_effort(
                worker.conn,
                acp_session_id,
                list(getattr(new_resp, "config_options", None) or []),
                model_id=model_id,
                thinking_mode=thinking_mode,
                log_label=worker.worker_id,
                timeout_seconds=min(15.0, rem) if rem is not None else 15.0,
            )

            async_events: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
            last_activity = [time.monotonic()]
            last_usage_update: list[dict[str, Any] | None] = [None]
            worker.client.bind_event_queue(async_events)

            async def _forwarder() -> None:
                while True:
                    item = await async_events.get()
                    if item.get("type") == "_sentinel":
                        break
                    last_activity[0] = time.monotonic()
                    if item.get("type") == "usage_update":
                        last_usage_update[0] = item
                    out_queue.put(item)

            forward_task = asyncio.create_task(_forwarder())
            prompt_task = asyncio.create_task(
                worker.conn.prompt(
                    session_id=acp_session_id,
                    prompt=list(prompt_blocks),
                )
            )
            try:
                while not prompt_task.done():
                    now = time.monotonic()
                    wait_candidates: list[float] = [0.25]
                    if total_deadline is not None:
                        rem_total = total_deadline - now
                        if rem_total <= 0:
                            raise ProviderTimeoutError(
                                f"Antigravity ACP oneshot request timed out after {total_timeout:.1f}s"
                            )
                        wait_candidates.append(rem_total)
                    if read_timeout is not None:
                        rem_idle = (last_activity[0] + read_timeout) - now
                        if rem_idle <= 0:
                            raise ProviderTimeoutError(
                                f"Antigravity ACP stream read timed out after {read_timeout:.1f}s without output"
                            )
                        wait_candidates.append(rem_idle)
                    await asyncio.wait(
                        {prompt_task},
                        timeout=max(0.01, min(wait_candidates)),
                    )

                response = prompt_task.result()
                await async_events.put({"type": "_sentinel"})
                await forward_task
                usage_payload = _extract_usage_payload(
                    getattr(response, "usage", None),
                    last_usage_update[0],
                )
                out_queue.put(
                    {
                        "type": "prompt_completed",
                        "stop_reason": getattr(response, "stop_reason", "end_turn"),
                        "usage": usage_payload,
                    }
                )

                # Close the per-request session if supported to prevent memory buildup.
                close_fn = getattr(worker.conn, "close_session", None)
                if callable(close_fn) and acp_session_id:
                    try:
                        await asyncio.wait_for(
                            close_fn(session_id=acp_session_id),
                            timeout=3.0,
                        )
                    except Exception:
                        logger.debug(
                            "ACP close_session unsupported or failed for %s",
                            acp_session_id,
                            exc_info=True,
                        )
                worker_healthy = True
            except (ProviderTimeoutError, asyncio.CancelledError, Exception):
                if not prompt_task.done():
                    prompt_task.cancel()
                    try:
                        await asyncio.wait_for(
                            asyncio.gather(prompt_task, return_exceptions=True),
                            timeout=0.5,
                        )
                    except Exception:
                        pass
                if acp_session_id and worker is not None and worker.is_alive():
                    try:
                        await asyncio.wait_for(
                            worker.conn.cancel(session_id=acp_session_id),
                            timeout=1.0,
                        )
                    except Exception:
                        pass
                raise
            finally:
                if not forward_task.done():
                    forward_task.cancel()
                    try:
                        await forward_task
                    except asyncio.CancelledError:
                        pass
                    except Exception:
                        pass
                worker.client.bind_event_queue(None)
        except asyncio.CancelledError:
            worker_healthy = False
        except Exception as exc:
            worker_healthy = False
            pending_error = exc
        finally:
            if worker is not None:
                await self._release_background_worker(worker, healthy=worker_healthy)
            if semaphore_acquired:
                self._bg_semaphore.release()
            if pending_error is not None:
                out_queue.put({"type": "error", "error": pending_error})
            out_queue.put({"type": "_done"})

    def stream_oneshot_prompt(
        self,
        prompt_blocks: Sequence[TextContentBlock | ImageContentBlock],
        *,
        model_id: str | None = None,
        thinking_mode: str | None = None,
        timeout_seconds: float | None = 180.0,
        stream_read_timeout_seconds: float | None = None,
        poll_interval: float = 0.2,
    ) -> Iterator[dict[str, Any]]:
        """Run a lightweight tool-free one-shot ACP turn on a resident worker."""
        loop = self._ensure_loop()
        out_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        future = asyncio.run_coroutine_threadsafe(
            self._run_oneshot_turn_async(
                prompt_blocks=prompt_blocks,
                model_id=model_id,
                thinking_mode=thinking_mode,
                out_queue=out_queue,
                timeout_seconds=timeout_seconds,
                stream_read_timeout_seconds=stream_read_timeout_seconds,
            ),
            loop,
        )
        total_deadline = (
            time.monotonic() + max(0.2, float(timeout_seconds)) + 2.0
            if timeout_seconds is not None
            else None
        )
        completed = False
        try:
            while True:
                if total_deadline is not None and time.monotonic() >= total_deadline:
                    future.cancel()
                    raise ProviderTimeoutError(
                        f"Antigravity ACP oneshot stream timed out after {float(timeout_seconds):.1f}s"
                    )
                try:
                    item = out_queue.get(timeout=poll_interval)
                except queue.Empty:
                    if future.done():
                        completed = True
                        break
                    continue
                if item.get("type") == "_done":
                    completed = True
                    break
                yield item
        finally:
            if not completed and not future.done():
                future.cancel()

    def run_oneshot_turn(
        self,
        prompt_blocks: Sequence[TextContentBlock | ImageContentBlock],
        *,
        model_id: str | None = None,
        thinking_mode: str | None = None,
        timeout_seconds: float | None = 180.0,
        stream_read_timeout_seconds: float | None = None,
    ) -> tuple[str, dict[str, int], str]:
        """Execute a one-shot ACP turn and return ``(text, usage_dict, stop_reason)``."""
        chunks: list[str] = []
        usage: dict[str, int] = {}
        stop_reason = "stop"
        for event in self.stream_oneshot_prompt(
            prompt_blocks,
            model_id=model_id,
            thinking_mode=thinking_mode,
            timeout_seconds=timeout_seconds,
            stream_read_timeout_seconds=stream_read_timeout_seconds,
        ):
            ev_type = event.get("type")
            if ev_type == "error":
                exc = event.get("error")
                if isinstance(exc, Exception):
                    raise exc
                raise RuntimeError(str(exc or "Antigravity ACP oneshot turn failed"))
            if ev_type == "text_delta" and event.get("text"):
                chunks.append(str(event["text"]))
            elif ev_type == "usage_update":
                if not usage:
                    usage = _extract_usage_payload(None, event)
            elif ev_type == "prompt_completed":
                stop_reason = str(event.get("stop_reason") or "stop")
                raw_usage = event.get("usage")
                if isinstance(raw_usage, dict) and raw_usage:
                    usage = {
                        k: int(v)
                        for k, v in raw_usage.items()
                        if isinstance(v, (int, float))
                    }
        return "".join(chunks), usage, stop_reason

    def stream_ephemeral_prompt(
        self,
        prompt_blocks: Sequence[TextContentBlock | ImageContentBlock],
        *,
        model_id: str | None = None,
        thinking_mode: str | None = None,
        timeout_seconds: float | None = 180.0,
        stream_read_timeout_seconds: float | None = None,
        poll_interval: float = 0.2,
    ) -> Iterator[dict[str, Any]]:
        """Run a standalone one-shot ACP prompt (reuses resident lightweight background workers)."""
        yield from self.stream_oneshot_prompt(
            prompt_blocks,
            model_id=model_id,
            thinking_mode=thinking_mode,
            timeout_seconds=timeout_seconds,
            stream_read_timeout_seconds=stream_read_timeout_seconds,
            poll_interval=poll_interval,
        )

    async def _cancel_async(
        self,
        chat_session_id: str,
        *,
        version_id: str | None = None,
    ) -> None:
        """Immediately signal ACP cancellation WITHOUT acquiring per-session turn locks."""
        if (
            version_id is not None
            and self._active_version_ids.get(chat_session_id) != version_id
        ):
            return
        entry = self._sessions.get(chat_session_id)
        if entry is None or not entry.is_alive():
            return
        try:
            await entry.conn.cancel(session_id=entry.acp_session_id)
        except Exception:
            logger.debug(
                "ACP cancel failed for chat_session_id=%s",
                chat_session_id,
                exc_info=True,
            )

    async def _cancel_specific_turn_async(
        self,
        chat_session_id: str,
        turn_id: str,
    ) -> None:
        """Cancel either the active ACP prompt (if this turn owns it) or a queued waiter."""
        active_id = self._active_turn_ids.get(chat_session_id)
        if active_id == turn_id:
            await self._cancel_async(chat_session_id)
            return
        waiting_task = self._turn_tasks.get(turn_id)
        if waiting_task is not None and not waiting_task.done():
            waiting_task.cancel()

    def _cancel_specific_turn(self, chat_session_id: str, turn_id: str) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            asyncio.run_coroutine_threadsafe(
                self._cancel_specific_turn_async(chat_session_id, turn_id),
                loop,
            )
        except RuntimeError:
            pass

    def cancel(self, chat_session_id: str, *, version_id: str | None = None) -> None:
        """Request cancellation of the active prompt on ``chat_session_id`` without waiting on locks."""
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            asyncio.run_coroutine_threadsafe(
                self._cancel_async(chat_session_id, version_id=version_id),
                loop,
            )
        except RuntimeError:
            pass

    def cancel_turn(self, chat_session_id: str, *, version_id: str | None = None) -> None:
        """Non-blocking cancellation of the active turn on ``chat_session_id``."""
        self.cancel(chat_session_id, version_id=version_id)

    def begin_graceful_shutdown(self, *, reason: str = "server_shutdown") -> int:
        """Notify all active ACP turns to finalize gracefully as interrupted before teardown."""
        self._shutting_down = True
        with self._active_queues_lock:
            active_items = list(self._active_turn_queues.items())
        for turn_id, (chat_session_id, out_queue) in active_items:
            try:
                out_queue.put_nowait({"type": "shutdown_interrupted", "reason": reason})
            except Exception:
                pass
            self._cancel_specific_turn(chat_session_id, turn_id)
        return len(active_items)

    async def _close_all_async(self) -> None:
        reaper = self._reaper_task
        self._reaper_task = None
        if reaper is not None and not reaper.done():
            reaper.cancel()
            try:
                await reaper
            except asyncio.CancelledError:
                pass
        prewarm = self._prewarm_task
        self._prewarm_task = None
        if prewarm is not None and not prewarm.done():
            prewarm.cancel()
            try:
                await prewarm
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
        standby = self._standby
        self._standby = None
        if standby is not None:
            await self._destroy_standby_process(standby)
        entries = list(self._sessions.values())
        self._sessions.clear()
        self._session_locks.clear()
        self._active_turn_ids.clear()
        self._active_version_ids.clear()
        self._turn_tasks.clear()
        for entry in entries:
            await self._destroy_entry(entry)
        workers = list(self._bg_workers)
        self._bg_workers.clear()
        for worker in workers:
            await self._destroy_background_worker(worker)

    async def close_all(self) -> None:
        """Terminate all pooled ACP subprocesses and stop the background event loop."""
        notified = self.begin_graceful_shutdown(reason="server_shutdown")
        if notified > 0:
            await asyncio.sleep(0.05)
        self._closed = True
        loop = self._loop
        thread = self._thread
        if loop is not None and not loop.is_closed():
            fut = asyncio.run_coroutine_threadsafe(self._close_all_async(), loop)
            try:
                await asyncio.wrap_future(fut)
            except Exception:
                logger.debug("Error closing ACP sessions", exc_info=True)
            loop.call_soon_threadsafe(loop.stop)
        if thread is not None and thread.is_alive():
            thread.join(timeout=5.0)
        self._loop = None
        self._thread = None
        self._pool_lock = None
        self._bg_lock = None
        self._standby_lock = None
        self._bg_semaphore = None
