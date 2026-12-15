"""Thread-safe per-turn context registry bridging ACP MCP calls and chat streams."""

from __future__ import annotations

import asyncio
import queue
import secrets
import threading
from dataclasses import dataclass, field
from typing import Any, Callable


@dataclass(slots=True)
class TurnContext:
    """Authenticated execution context for a single LearnGraph chat turn."""

    workspace_id: str
    actor_id: str
    tenant_id: str
    permissions: frozenset[str]
    chat_session_id: str
    user_message_id: str | None = None
    assistant_message_id: str | None = None
    assistant_version_id: str | None = None
    # Real authenticated principal.session_id (unlocks desktop_shell.enabled(runtime)).
    auth_session_id: str = ""
    web_search_enabled: bool = False
    search_route: str = "auto"
    allowed_domains: list[str] = field(default_factory=list)
    memory_enabled: bool = True
    information_context: dict[str, Any] | None = None
    location_resolver: Any = None
    side_effects_queue: queue.Queue[dict[str, Any]] = field(
        default_factory=queue.Queue
    )
    # Optional callable returning a fresh SQLAlchemy Session (e.g. sessionmaker).
    # Defaults to app.core.database.SessionLocal when None.
    session_factory: Callable[[], Any] | None = None
    # Optional asyncio bridge: (loop, asyncio.Queue) notified whenever a side
    # effect is pushed from an MCP worker thread.
    _async_bridge: tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]] | None = None

    def attach_async_queue(
        self,
        loop: asyncio.AbstractEventLoop,
        async_queue: asyncio.Queue[dict[str, Any]],
    ) -> None:
        """Bridge synchronous side-effect pushes into an asyncio queue."""
        self._async_bridge = (loop, async_queue)

    def detach_async_queue(self) -> None:
        """Clear the asyncio wakeup bridge when the turn ends."""
        self._async_bridge = None

    def has_live_consumer(self) -> bool:
        """Return True when a live stream event loop is attached to consume side effects."""
        bridge = self._async_bridge
        return bridge is not None and not bridge[0].is_closed()

    def _notify_wakeup(self) -> None:
        bridge = self._async_bridge
        if bridge is not None:
            loop, async_queue = bridge
            if not loop.is_closed():
                try:
                    loop.call_soon_threadsafe(
                        async_queue.put_nowait,
                        {"type": "_side_effect_wakeup"},
                    )
                except RuntimeError:
                    pass

    def emit_side_effect(self, event: dict[str, Any]) -> None:
        """Enqueue a UI/domain side effect asynchronously (non-order-sensitive)."""
        payload = dict(event)
        self.side_effects_queue.put(payload)
        self._notify_wakeup()

    def emit_side_effect_sync(
        self, event: dict[str, Any], timeout: float = 8.0
    ) -> bool:
        """Enqueue a side effect and block until the main stream thread persists & acks it.

        Prevents SQLite races for sequential mutations such as ``ui_stream``
        ``mount`` -> ``patch`` calls across isolated MCP worker sessions.
        """
        ack_event = threading.Event()
        payload = {**event, "_ack": ack_event}
        self.side_effects_queue.put(payload)
        self._notify_wakeup()
        return ack_event.wait(timeout=max(0.0, float(timeout)))

    def drain_side_effects(self) -> list[dict[str, Any]]:
        """Non-blockingly drain all queued side effects."""
        drained: list[dict[str, Any]] = []
        while True:
            try:
                drained.append(self.side_effects_queue.get_nowait())
            except queue.Empty:
                break
        return drained

    def release_pending_acks(self) -> None:
        """Unblock any pending synchronous side-effect waiters on teardown/cancel."""
        for item in self.drain_side_effects():
            ack = item.get("_ack")
            if isinstance(ack, threading.Event):
                ack.set()


class TurnContextRegistry:
    """Thread-safe mapping from ACP MCP auth tokens to live TurnContext objects.

    Supports both:
    - Single-turn tokens (`register` / `unregister`), and
    - Reusable ACP session channel tokens (`allocate_channel` -> per-turn
      `bind_turn` / `clear_turn` -> `release_channel`), so a persistent ACP
      subprocess keeps a single `X-LG-ACP-Token` HTTP header across turns while
      each turn binds fresh message IDs and side-effect queues, and idle gaps
      reject any stray tool invocation.
    """

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._turn_contexts: dict[str, TurnContext] = {}
        self._channels: dict[str, str] = {}  # channel_token -> chat_session_id

    @staticmethod
    def _new_token() -> str:
        return secrets.token_urlsafe(32)

    def register(
        self,
        context: TurnContext,
        *,
        token: str | None = None,
    ) -> str:
        """Bind a one-shot turn token to ``context`` and return the token."""
        resolved = token or self._new_token()
        with self._lock:
            self._turn_contexts[resolved] = context
        return resolved

    def unregister(self, token: str) -> None:
        """Remove a one-shot turn token."""
        with self._lock:
            self._turn_contexts.pop(token, None)

    def allocate_channel(self, chat_session_id: str) -> str:
        """Allocate a persistent channel token for a pooled ACP session."""
        token = self._new_token()
        with self._lock:
            self._channels[token] = chat_session_id
        return token

    def bind_turn(self, channel_token: str, context: TurnContext) -> None:
        """Bind the active turn context onto an allocated channel token."""
        with self._lock:
            if channel_token not in self._channels:
                raise KeyError("Unknown ACP channel token")
            self._turn_contexts[channel_token] = context

    def clear_turn(self, channel_token: str) -> None:
        """Clear the active turn binding at the end of a turn (keep channel)."""
        with self._lock:
            self._turn_contexts.pop(channel_token, None)

    def release_channel(self, channel_token: str) -> None:
        """Release a channel token and any active turn binding."""
        with self._lock:
            self._turn_contexts.pop(channel_token, None)
            self._channels.pop(channel_token, None)

    def is_known_token(self, token: str | None) -> bool:
        """Return True if ``token`` is either an allocated channel or active turn."""
        if not token:
            return False
        with self._lock:
            return token in self._channels or token in self._turn_contexts

    def resolve(self, token: str | None) -> TurnContext | None:
        """Resolve an active TurnContext for ``token`` or return None."""
        if not token:
            return None
        with self._lock:
            return self._turn_contexts.get(token)

    def active_turn_count(self) -> int:
        with self._lock:
            return len(self._turn_contexts)

    def active_channel_count(self) -> int:
        with self._lock:
            return len(self._channels)
