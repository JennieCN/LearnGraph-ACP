"""Embedded Antigravity ACP runtime lifecycle and public helpers."""

from __future__ import annotations

import logging
import subprocess
from dataclasses import dataclass
from typing import Any

from app.acp.adapter import ACPChatStreamRunner, ACPModelProvider
from app.acp.client import ACPSessionPool, LearnGraphACPClient, classify_acp_error
from app.acp.config import (
    ACP_DEFAULT_MODEL,
    ACP_PROVIDER_TYPE,
    SUPPORTED_MODEL_IDS,
    SUPPORTED_MODELS,
    ACPConfig,
    ACPSettings,
    acp_model_capability_snapshot,
    detect_acp_binary,
    discover_acp_model_ids,
    discover_acp_models,
    run_isolated_subprocess,
    upgrade_acp_capabilities,
)
from app.acp.context_registry import TurnContext, TurnContextRegistry
from app.acp.mcp_server import EmbeddedMCPServer
from app.acp.usage import (
    ACPUsageError,
    DEFAULT_USAGE_CACHE_TTL_SECONDS,
    clear_acp_usage_cache,
    get_acp_usage_report,
    get_cached_acp_usage_report,
    parse_agy_usage_json,
)

logger = logging.getLogger(__name__)

_ACTIVE_RUNTIME: ACPRuntime | None = None


@dataclass
class ACPRuntime:
    """Process-scoped Antigravity ACP runtime (MCP server + session pool)."""

    settings: ACPSettings
    registry: TurnContextRegistry
    mcp_server: EmbeddedMCPServer
    session_pool: ACPSessionPool

    @property
    def mcp_url(self) -> str:
        return self.mcp_server.url

    def ensure_started(self) -> None:
        if not self.mcp_server.is_running:
            self.mcp_server.start()
        self.session_pool.start()
        if self.settings.standby_prewarm_enabled:
            self.session_pool.schedule_prewarm()

    def begin_graceful_shutdown(self, *, reason: str = "server_shutdown") -> int:
        """Notify all active ACP turns to pause & persist ``interrupted`` before teardown."""
        return self.session_pool.begin_graceful_shutdown(reason=reason)

    def reset_session(self, chat_session_id: str, *, wait: bool = True) -> bool:
        """Invalidate and tear down any cached ACP subprocess for ``chat_session_id``."""
        return self.session_pool.reset_session(chat_session_id, wait=wait)

    def cancel(self, chat_session_id: str, *, version_id: str | None = None) -> None:
        """Request cancellation of the active ACP prompt on ``chat_session_id``."""
        self.session_pool.cancel(chat_session_id, version_id=version_id)

    def cancel_turn(self, chat_session_id: str, *, version_id: str | None = None) -> None:
        """Request non-blocking cancellation of the active ACP turn on ``chat_session_id``."""
        self.session_pool.cancel_turn(chat_session_id, version_id=version_id)


def install_acp_runtime(
    app: Any = None,
    *,
    acp_settings: ACPSettings | None = None,
    start_immediately: bool = True,
) -> ACPRuntime:
    """Create, start, and attach the embedded ACP runtime to ``app.state``."""
    global _ACTIVE_RUNTIME

    existing = getattr(getattr(app, "state", None), "learn_graph_acp_runtime", None)
    if isinstance(existing, ACPRuntime):
        if start_immediately:
            existing.ensure_started()
        _ACTIVE_RUNTIME = existing
        return existing

    resolved_settings = acp_settings or ACPSettings.from_env()
    registry = TurnContextRegistry()
    mcp_server = EmbeddedMCPServer(registry)
    session_pool = ACPSessionPool(
        resolved_settings,
        registry,
        mcp_url_provider=lambda: mcp_server.url,
    )
    runtime = ACPRuntime(
        settings=resolved_settings,
        registry=registry,
        mcp_server=mcp_server,
        session_pool=session_pool,
    )
    if start_immediately:
        try:
            runtime.ensure_started()
        except Exception:
            logger.exception("Failed to start embedded ACP runtime during startup")

    if app is not None and hasattr(app, "state"):
        app.state.learn_graph_acp_runtime = runtime
    _ACTIVE_RUNTIME = runtime
    return runtime


def notify_acp_graceful_shutdown(
    app: Any = None,
    *,
    reason: str = "server_shutdown",
) -> int:
    """Signal active ACP turns to emit terminal ``interrupted`` events before server teardown."""
    runtime = get_acp_runtime(app)
    if runtime is None:
        return 0
    try:
        return runtime.begin_graceful_shutdown(reason=reason)
    except Exception:
        logger.debug("ACP graceful shutdown notification failed", exc_info=True)
        return 0


async def close_acp_runtime(app: Any = None) -> None:
    """Gracefully terminate all ACP subprocesses and shut down the embedded MCP server."""
    global _ACTIVE_RUNTIME

    runtime = getattr(getattr(app, "state", None), "learn_graph_acp_runtime", None)
    if runtime is None:
        runtime = _ACTIVE_RUNTIME
    if runtime is None:
        return

    try:
        await runtime.session_pool.close_all()
    except Exception:
        logger.debug("ACP session pool shutdown error", exc_info=True)
    try:
        runtime.mcp_server.stop()
    except Exception:
        logger.debug("Embedded ACP MCP server shutdown error", exc_info=True)

    if app is not None and hasattr(app, "state"):
        app.state.learn_graph_acp_runtime = None
    if _ACTIVE_RUNTIME is runtime:
        _ACTIVE_RUNTIME = None


def get_acp_runtime(app: Any = None) -> ACPRuntime | None:
    """Return the active embedded ACP runtime if installed."""
    if app is not None and hasattr(app, "state"):
        runtime = getattr(app.state, "learn_graph_acp_runtime", None)
        if isinstance(runtime, ACPRuntime):
            return runtime
    return _ACTIVE_RUNTIME


def reset_acp_session(chat_session_id: str, app: Any = None, *, wait: bool = True) -> bool:
    """Best-effort invalidation of any cached ACP session for ``chat_session_id``."""
    runtime = get_acp_runtime(app)
    if runtime is None:
        return False
    try:
        return runtime.reset_session(chat_session_id, wait=wait)
    except Exception:
        logger.debug(
            "ACP reset_session failed for chat_session_id=%s",
            chat_session_id,
            exc_info=True,
        )
        return False


def is_acp_provider(provider: Any) -> bool:
    """Return True if ``provider`` represents an Antigravity ACP provider instance or row."""
    if provider is None:
        return False
    return getattr(provider, "provider_type", None) == ACP_PROVIDER_TYPE


def probe_acp_binary(binary_override: str | None = None) -> dict[str, Any]:
    """Probe local ``agy`` availability and version without starting a chat turn."""
    binary = detect_acp_binary(binary_override)
    if not binary:
        raise FileNotFoundError(
            "Antigravity ACP binary ('agy') was not found. "
            "Install agy or set LEARNGRAPH_ACP_BINARY."
        )
    rc, stdout, stderr = run_isolated_subprocess(
        [binary, "--version"],
        timeout_seconds=8.0,
    )
    if rc != 0:
        detail = (stderr or stdout or "").strip()
        raise RuntimeError(f"agy --version exited with {rc}: {detail}")
    raw_out = (stdout or stderr or "").strip()
    version = raw_out.splitlines()[0] if raw_out else "unknown"
    return {
        "binary_path": binary,
        "version": version,
        "default_model": ACP_DEFAULT_MODEL,
        "models": discover_acp_model_ids(binary_override=binary),
    }


__all__ = [
    "ACPChatStreamRunner",
    "ACPConfig",
    "ACPModelProvider",
    "ACPRuntime",
    "ACPSessionPool",
    "ACPSettings",
    "ACPUsageError",
    "ACP_DEFAULT_MODEL",
    "ACP_PROVIDER_TYPE",
    "DEFAULT_USAGE_CACHE_TTL_SECONDS",
    "EmbeddedMCPServer",
    "LearnGraphACPClient",
    "SUPPORTED_MODELS",
    "SUPPORTED_MODEL_IDS",
    "TurnContext",
    "TurnContextRegistry",
    "acp_model_capability_snapshot",
    "classify_acp_error",
    "clear_acp_usage_cache",
    "close_acp_runtime",
    "detect_acp_binary",
    "discover_acp_model_ids",
    "discover_acp_models",
    "get_acp_runtime",
    "get_acp_usage_report",
    "get_cached_acp_usage_report",
    "install_acp_runtime",
    "is_acp_provider",
    "notify_acp_graceful_shutdown",
    "parse_agy_usage_json",
    "probe_acp_binary",
    "reset_acp_session",
]
