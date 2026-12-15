"""Antigravity ACP client, strict permission allowlist, and pooled session manager."""

from __future__ import annotations

import asyncio
import logging
import os
import queue
import shutil
import tempfile
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator, Sequence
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
)
from app.acp.context_registry import TurnContext, TurnContextRegistry

logger = logging.getLogger(__name__)

_VALID_THOUGHT_LEVELS = frozenset({"low", "medium", "high", "xhigh", "max"})
_OFF_THOUGHT_CANDIDATES: tuple[str, ...] = ("none", "off", "disabled", "minimal", "low")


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


def _build_sanitized_subprocess_env() -> dict[str, str]:
    """Create a clean env for ``agy acp`` with loopback proxy bypass and no codeg contamination."""
    env: dict[str, str] = {}
    for key, value in os.environ.items():
        if not isinstance(key, str) or not isinstance(value, str):
            continue
        if "/tmp/codeg-acp-" in value or "codeg-acp" in key.lower():
            continue
        env[key] = value
    no_proxy_hosts = ["127.0.0.1", "localhost"]
    for key in ("NO_PROXY", "no_proxy"):
        existing = [
            item.strip()
            for item in env.get(key, "").split(",")
            if item.strip()
        ]
        for host in no_proxy_hosts:
            if host not in existing:
                existing.append(host)
        env[key] = ",".join(existing)
    return env


class LearnGraphACPClient(acp.Client):
    """Strict ACP client: allowlists only LearnGraph ``lg_*`` MCP tools and forwards updates."""

    def __init__(self) -> None:
        self._event_queue: asyncio.Queue[dict[str, Any]] | None = None

    def bind_event_queue(self, event_queue: asyncio.Queue[dict[str, Any]] | None) -> None:
        self._event_queue = event_queue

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

        if _is_allowed_learngraph_mcp_call(tool_call):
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
            "ACP security allowlist denied non-LearnGraph tool call: session=%s name=%s raw_input=%r",
            session_id,
            denied_name,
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


class ACPSessionPool:
    """Manages reusable ``agy acp`` stdio sessions on a dedicated asyncio event loop."""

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
        self._pool_lock: asyncio.Lock | None = None
        self._reaper_task: asyncio.Task[Any] | None = None
        self._reaper_interval_seconds = max(
            0.01,
            float(
                reaper_interval_seconds
                if reaper_interval_seconds is not None
                else settings.idle_reaper_interval_seconds
            ),
        )
        self._closed = False

    def start(self) -> None:
        """Start the dedicated background event loop thread and idle reaper."""
        if self._thread is not None and self._thread.is_alive():
            return
        self._closed = False
        self._loop_ready.clear()

        def _runner() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop
            self._pool_lock = asyncio.Lock()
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

    def has_active_session(self, chat_session_id: str) -> bool:
        entry = self._sessions.get(chat_session_id)
        return bool(entry is not None and entry.is_alive())

    async def _evict_expired_idle_sessions(self) -> int:
        if self._pool_lock is None:
            return 0
        async with self._pool_lock:
            now = time.monotonic()
            stale_keys = [
                key
                for key, entry in list(self._sessions.items())
                if not entry.turn_lock.locked()
                and (
                    not entry.is_alive()
                    or (now - entry.last_used_at) > self.settings.idle_ttl_seconds
                )
            ]
            evicted = 0
            for key in stale_keys:
                entry = self._sessions.pop(key, None)
                if entry is not None:
                    await self._destroy_entry(entry)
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
        if entry.proc is not None and entry.proc.returncode is None:
            try:
                entry.proc.terminate()
                await asyncio.wait_for(entry.proc.wait(), timeout=2.0)
            except Exception:
                try:
                    entry.proc.kill()
                except Exception:
                    pass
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
            and (
                not entry.is_alive()
                or (now - entry.last_used_at) > self.settings.idle_ttl_seconds
            )
        ]
        for key in stale_keys:
            entry = self._sessions.pop(key, None)
            if entry is not None:
                await self._destroy_entry(entry)

        while len(self._sessions) >= max(1, self.settings.max_sessions):
            evict_key = next(
                (
                    key
                    for key, entry in self._sessions.items()
                    if key != keep_key and not entry.turn_lock.locked()
                ),
                None,
            )
            if evict_key is None:
                break
            entry = self._sessions.pop(evict_key)
            await self._destroy_entry(entry)

    async def _spawn_session(
        self,
        chat_session_id: str,
        *,
        attach_mcp: bool = True,
    ) -> _PooledACPSession:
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

        cm = acp.spawn_agent_process(
            client,
            binary,
            *args,
            env=env,
            cwd=cwd,
            transport_kwargs={"limit": self.settings.subprocess_buffer_limit},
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

    async def _reset_session_async(self, chat_session_id: str) -> bool:
        if self._pool_lock is None:
            entry = self._sessions.pop(chat_session_id, None)
            if entry is not None:
                await self._destroy_entry(entry)
                return True
            return False
        async with self._pool_lock:
            entry = self._sessions.pop(chat_session_id, None)
        if entry is None:
            return False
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
                self._sessions.pop(chat_session_id, None)
                await self._destroy_entry(existing)
            await self._evict_expired_and_overflow(keep_key=chat_session_id)
            created = await self._spawn_session(chat_session_id)
            self._sessions[chat_session_id] = created
            return created, True

    async def _apply_model_and_effort(
        self,
        entry: _PooledACPSession,
        *,
        model_id: str | None,
        thinking_mode: str | None,
    ) -> None:
        target_model = (model_id or self.settings.default_model).strip()
        if target_model and target_model != entry.current_model:
            try:
                resp = await entry.conn.set_config_option(
                    "model",
                    entry.acp_session_id,
                    target_model,
                )
                entry.config_options = list(resp.config_options or [])
                entry.current_model = target_model
                entry.current_thought_level = None
            except Exception as exc:
                logger.warning(
                    "ACP set_config_option(model=%s) failed for session %s: %s",
                    target_model,
                    entry.chat_session_id,
                    exc,
                )

        normalized_mode = (thinking_mode or "").strip().casefold()
        if not normalized_mode:
            return
        thought_opt = next(
            (
                opt
                for opt in entry.config_options
                if getattr(opt, "id", None) == "thought_level"
            ),
            None,
        )
        if thought_opt is None:
            return

        allowed_values = _extract_config_option_values(thought_opt)
        if entry.current_thought_level is None:
            raw_current = getattr(thought_opt, "current_value", None)
            if isinstance(raw_current, str) and raw_current.strip():
                entry.current_thought_level = raw_current.strip()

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

        if chosen and chosen != entry.current_thought_level:
            try:
                resp = await entry.conn.set_config_option(
                    "thought_level",
                    entry.acp_session_id,
                    chosen,
                )
                entry.config_options = list(resp.config_options or [])
                entry.current_thought_level = chosen
            except Exception as exc:
                logger.warning(
                    "ACP set_config_option(thought_level=%s) failed: %s",
                    chosen,
                    exc,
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
    ) -> None:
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
                if entry.channel_token:
                    self.registry.bind_turn(entry.channel_token, turn_context)
                turn_context.attach_async_queue(asyncio.get_running_loop(), async_events)

                async def _forwarder() -> None:
                    while True:
                        item = await async_events.get()
                        if item.get("type") == "_sentinel":
                            break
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
                    usage_payload: dict[str, Any] = {}
                    if response.usage is not None:
                        usage_payload = {
                            "input_tokens": int(response.usage.input_tokens or 0),
                            "output_tokens": int(response.usage.output_tokens or 0),
                            "cached_input_tokens": int(response.usage.cached_read_tokens or 0),
                            "cache_creation_input_tokens": int(response.usage.cached_write_tokens or 0),
                            "reasoning_tokens": int(response.usage.thought_tokens or 0),
                            "total_tokens": int(response.usage.total_tokens or 0),
                        }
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
                    turn_context.detach_async_queue()
                    if entry.channel_token:
                        self.registry.clear_turn(entry.channel_token)
        except Exception as exc:
            # Drop broken subprocess from pool so next turn starts fresh.
            if entry is not None and not entry.is_alive():
                self._sessions.pop(chat_session_id, None)
                await self._destroy_entry(entry)
            out_queue.put({"type": "error", "error": exc})
        finally:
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
            ),
            loop,
        )
        cancel_sent = False
        while True:
            # Drain any side effects pushed synchronously before checking main queue.
            for side_effect in turn_context.drain_side_effects():
                yield {"type": "side_effect", "side_effect": side_effect}

            if cancel_check is not None and not cancel_sent and cancel_check():
                cancel_sent = True
                self.cancel(chat_session_id)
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

    async def _run_ephemeral_prompt_async(
        self,
        *,
        prompt_blocks: Sequence[TextContentBlock | ImageContentBlock],
        model_id: str | None,
        thinking_mode: str | None,
        out_queue: queue.Queue[dict[str, Any]],
    ) -> None:
        ephemeral_id = f"ephemeral-{uuid4().hex[:12]}"
        entry: _PooledACPSession | None = None
        try:
            entry = await self._spawn_session(ephemeral_id, attach_mcp=False)
            await self._apply_model_and_effort(
                entry,
                model_id=model_id,
                thinking_mode=thinking_mode,
            )
            async_events: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
            entry.client.bind_event_queue(async_events)

            async def _forwarder() -> None:
                while True:
                    item = await async_events.get()
                    if item.get("type") == "_sentinel":
                        break
                    out_queue.put(item)

            forward_task = asyncio.create_task(_forwarder())
            try:
                response = await entry.conn.prompt(
                    session_id=entry.acp_session_id,
                    prompt=list(prompt_blocks),
                )
                await async_events.put({"type": "_sentinel"})
                await forward_task
                usage_payload: dict[str, Any] = {}
                if response.usage is not None:
                    usage_payload = {
                        "input_tokens": int(response.usage.input_tokens or 0),
                        "output_tokens": int(response.usage.output_tokens or 0),
                        "cached_input_tokens": int(response.usage.cached_read_tokens or 0),
                        "cache_creation_input_tokens": int(response.usage.cached_write_tokens or 0),
                        "reasoning_tokens": int(response.usage.thought_tokens or 0),
                        "total_tokens": int(response.usage.total_tokens or 0),
                    }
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
        except Exception as exc:
            out_queue.put({"type": "error", "error": exc})
        finally:
            if entry is not None:
                await self._destroy_entry(entry)
            out_queue.put({"type": "_done"})

    def stream_ephemeral_prompt(
        self,
        prompt_blocks: Sequence[TextContentBlock | ImageContentBlock],
        *,
        model_id: str | None = None,
        thinking_mode: str | None = None,
        poll_interval: float = 0.2,
    ) -> Iterator[dict[str, Any]]:
        """Run a standalone one-shot ACP prompt (supports native ImageContentBlock)."""
        loop = self._ensure_loop()
        out_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        future = asyncio.run_coroutine_threadsafe(
            self._run_ephemeral_prompt_async(
                prompt_blocks=prompt_blocks,
                model_id=model_id,
                thinking_mode=thinking_mode,
                out_queue=out_queue,
            ),
            loop,
        )
        while True:
            try:
                item = out_queue.get(timeout=poll_interval)
            except queue.Empty:
                if future.done():
                    break
                continue
            if item.get("type") == "_done":
                break
            yield item

    async def _cancel_async(self, chat_session_id: str) -> None:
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

    def cancel(self, chat_session_id: str) -> None:
        """Request cancellation of the active prompt on ``chat_session_id``."""
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            asyncio.run_coroutine_threadsafe(self._cancel_async(chat_session_id), loop)
        except RuntimeError:
            pass

    async def _close_all_async(self) -> None:
        reaper = self._reaper_task
        self._reaper_task = None
        if reaper is not None and not reaper.done():
            reaper.cancel()
            try:
                await reaper
            except asyncio.CancelledError:
                pass
        entries = list(self._sessions.values())
        self._sessions.clear()
        for entry in entries:
            await self._destroy_entry(entry)

    async def close_all(self) -> None:
        """Terminate all pooled ACP subprocesses and stop the background event loop."""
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
