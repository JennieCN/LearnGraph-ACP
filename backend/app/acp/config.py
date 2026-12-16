"""Configuration and model metadata for the Antigravity ACP runtime."""

from __future__ import annotations

import os
import re
import shutil
import signal
import subprocess
import threading
import time
from dataclasses import dataclass
from glob import glob
from pathlib import Path
from typing import Any

ACP_PROVIDER_TYPE = "antigravity_acp"
ACP_DEFAULT_MODEL = "gemini-4-neon"
ACP_TOKEN_HEADER = "X-LG-ACP-Token"
ACP_MCP_SERVER_NAME = "learngraph"

_FULL_REASONING_EFFORTS: tuple[str, ...] = ("low", "medium", "high", "xhigh")
_EFFORT_ORDER: tuple[str, ...] = ("none", "minimal", "low", "medium", "high", "xhigh", "max")
_EFFORT_SUFFIXES: tuple[str, ...] = ("-xhigh", "-high", "-medium", "-low", "-max")
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_EFFORT_LABEL_SUFFIX_RE = re.compile(
    r"\s*\((?:low|medium|high|xhigh|max)\)\s*$",
    re.IGNORECASE,
)
_MODEL_LINE_RE = re.compile(r"^([a-zA-Z0-9][a-zA-Z0-9._:/-]{2,})(?:\t+|\s{2,})(.+?)\s*$")

_MODELS_CACHE_LOCK = threading.Lock()
_MODELS_CACHE: dict[str, tuple[float, list["ACPModelSpec"]]] = {}
_DISCOVERED_MODELS_BY_ID: dict[str, "ACPModelSpec"] = {}
DEFAULT_MODELS_CACHE_TTL_SECONDS = 1800.0


def build_sanitized_subprocess_env() -> dict[str, str]:
    """Create a clean env for ``agy`` subprocesses with loopback proxy bypass and no codeg contamination."""
    env: dict[str, str] = {}
    has_codeg_mitm_cert = False
    for key, value in os.environ.items():
        if not isinstance(key, str) or not isinstance(value, str):
            continue
        if "/tmp/codeg-acp-" in value or "codeg-acp" in key.lower():
            if key in {
                "SSL_CERT_FILE",
                "REQUESTS_CA_BUNDLE",
                "CURL_CA_BUNDLE",
                "NODE_EXTRA_CA_CERTS",
                "AWS_CA_BUNDLE",
                "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
            }:
                has_codeg_mitm_cert = True
            continue
        env[key] = value
    if has_codeg_mitm_cert:
        # When stripping Codeg's MITM CA cert, also drop its ephemeral loopback
        # MITM proxy vars so subprocesses don't hit TLS unknown-authority errors.
        for proxy_key in (
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ):
            proxy_val = env.get(proxy_key, "")
            if "127.0.0.1:" in proxy_val or "localhost:" in proxy_val:
                env.pop(proxy_key, None)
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


def terminate_sync_process_group(
    proc: subprocess.Popen[Any],
    *,
    grace_seconds: float = 2.0,
) -> None:
    """Terminate a subprocess and its entire POSIX process group safely, closing all pipes."""
    try:
        pid = getattr(proc, "pid", None)
        if os.name != "nt" and isinstance(pid, int) and pid > 0:
            try:
                os.killpg(pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError, OSError):
                if proc.poll() is None:
                    try:
                        proc.terminate()
                    except OSError:
                        pass
            if proc.poll() is None:
                try:
                    proc.wait(timeout=max(0.1, grace_seconds))
                except subprocess.TimeoutExpired:
                    pass
            # Escalate to SIGKILL if parent or any child in the process group survived.
            pg_alive = proc.poll() is None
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
                    if proc.poll() is None:
                        try:
                            proc.kill()
                        except OSError:
                            pass
                if proc.poll() is None:
                    try:
                        proc.wait(timeout=1.0)
                    except Exception:
                        pass
        elif proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
            try:
                proc.wait(timeout=max(0.1, grace_seconds))
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=1.0)
                except Exception:
                    pass
    finally:
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except Exception:
                    pass


def run_isolated_subprocess(
    cmd: list[str],
    *,
    timeout_seconds: float,
    cwd: str | Path | None = None,
    env: dict[str, str] | None = None,
) -> tuple[int, str, str]:
    """Run a CLI command in an isolated process group with strict timeout & PG cleanup."""
    popen_kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "cwd": str(cwd) if cwd is not None else None,
        "env": env if env is not None else build_sanitized_subprocess_env(),
    }
    if os.name != "nt":
        popen_kwargs["start_new_session"] = True
    proc = subprocess.Popen(cmd, **popen_kwargs)
    try:
        stdout, stderr = proc.communicate(timeout=max(0.1, float(timeout_seconds)))
        return int(proc.returncode or 0), stdout or "", stderr or ""
    except subprocess.TimeoutExpired:
        terminate_sync_process_group(proc)
        raise
    except Exception:
        terminate_sync_process_group(proc)
        raise
    finally:
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except Exception:
                    pass


@dataclass(frozen=True, slots=True)
class ACPModelSpec:
    """Static capability specification for an Antigravity ACP model."""

    model_id: str
    label: str
    reasoning_efforts: tuple[str, ...] = ()
    default_thinking_mode: str = "off"
    context_window: int = 1_048_576
    max_output_tokens: int = 65_536
    supports_vision: bool = True
    supports_agent_tools: bool = True
    supports_structured_output: bool = True

    def as_capability_snapshot(self) -> dict[str, Any]:
        """Return a LearnGraph-compatible model capability dictionary."""
        efforts = list(self.reasoning_efforts)
        thinking_mapping: dict[str, Any] = {"off": None}
        for effort in efforts:
            thinking_mapping[effort] = effort
        return {
            "model_id": self.model_id,
            "label": self.label,
            "provider_family": ACP_PROVIDER_TYPE,
            "capability_source": "official_catalog",
            "reasoning_efforts": efforts,
            "thinking_mapping": thinking_mapping,
            "default_thinking_mode": self.default_thinking_mode if efforts else "off",
            "reasoning_parameter": "reasoning_effort",
            "thinking_required": False,
            "hosted_web_search": True,
            "hosted_web_fetch": False,
            "hosted_image_search": False,
            "default_search_route": "model_native",
            "context_window": self.context_window,
            "context_window_tokens": self.context_window,
            "context_limit_tokens": self.context_window,
            "context_window_source": "official_catalog",
            "context_window_confidence": "confirmed",
            "max_output_tokens": self.max_output_tokens,
            "supports_vision": self.supports_vision,
            "supports_image_input": self.supports_vision,
            "supports_video_input": False,
            "image_input_mode": "native" if self.supports_vision else "auto",
            "supports_agent_tools": self.supports_agent_tools,
            "supports_structured_output": self.supports_structured_output,
            "supports_text_output": True,
            "chat_compaction_ratio": 0.9,
            "agent_compaction_ratio": 0.9,
            "models_dev_known": True,
        }


SUPPORTED_MODELS: tuple[ACPModelSpec, ...] = (
    ACPModelSpec(
        model_id="gemini-4-neon",
        label="Gemini 4 Neon",
        reasoning_efforts=_FULL_REASONING_EFFORTS,
        default_thinking_mode="high",
        context_window=1_048_576,
        supports_vision=True,
        supports_agent_tools=True,
    ),
    ACPModelSpec(
        model_id="gemini-4-carbon",
        label="Gemini 4 Carbon",
        reasoning_efforts=_FULL_REASONING_EFFORTS,
        default_thinking_mode="medium",
        context_window=1_048_576,
        supports_vision=True,
        supports_agent_tools=True,
    ),
    ACPModelSpec(
        model_id="gemini-4-hydrogen",
        label="Gemini 4 Hydrogen",
        reasoning_efforts=_FULL_REASONING_EFFORTS,
        default_thinking_mode="high",
        context_window=1_048_576,
        supports_vision=True,
        supports_agent_tools=True,
    ),
    ACPModelSpec(
        model_id="gemini-pro-orchestrator-neon",
        label="Orchestrator (Neon)",
        reasoning_efforts=(),
        default_thinking_mode="off",
        context_window=1_048_576,
        supports_vision=True,
        supports_agent_tools=True,
    ),
    ACPModelSpec(
        model_id="gemini-pro-orchestrator",
        label="Orchestrator (Carbon)",
        reasoning_efforts=(),
        default_thinking_mode="off",
        context_window=1_048_576,
        supports_vision=True,
        supports_agent_tools=True,
    ),
    ACPModelSpec(
        model_id="claude-opus-5-5",
        label="Claude Opus 5.5",
        reasoning_efforts=_FULL_REASONING_EFFORTS,
        default_thinking_mode="medium",
        context_window=1_048_576,
        supports_vision=True,
        supports_agent_tools=True,
    ),
    ACPModelSpec(
        model_id="claude-sonnet-5-5",
        label="Claude Sonnet 5.5",
        reasoning_efforts=_FULL_REASONING_EFFORTS,
        default_thinking_mode="medium",
        context_window=1_048_576,
        supports_vision=True,
        supports_agent_tools=True,
    ),
)

SUPPORTED_MODELS_BY_ID: dict[str, ACPModelSpec] = {
    spec.model_id: spec for spec in SUPPORTED_MODELS
}

SUPPORTED_MODEL_IDS: tuple[str, ...] = tuple(spec.model_id for spec in SUPPORTED_MODELS)


def acp_model_spec(model_id: str) -> ACPModelSpec | None:
    """Look up an ACP model spec by exact ID or effort-suffixed alias (static + discovered)."""
    normalized = (model_id or "").strip().casefold()
    with _MODELS_CACHE_LOCK:
        discovered = _DISCOVERED_MODELS_BY_ID.get(normalized)
    if discovered is not None:
        return discovered
    if normalized in SUPPORTED_MODELS_BY_ID:
        return SUPPORTED_MODELS_BY_ID[normalized]
    for suffix in _EFFORT_SUFFIXES:
        if normalized.endswith(suffix):
            base = normalized[: -len(suffix)]
            with _MODELS_CACHE_LOCK:
                discovered_base = _DISCOVERED_MODELS_BY_ID.get(base)
            if discovered_base is not None:
                return discovered_base
            if base in SUPPORTED_MODELS_BY_ID:
                return SUPPORTED_MODELS_BY_ID[base]
    return None


def _strip_effort_suffix(raw_id: str) -> tuple[str, str | None]:
    lowered = raw_id.strip().casefold()
    for suffix in _EFFORT_SUFFIXES:
        if lowered.endswith(suffix) and len(lowered) > len(suffix):
            return lowered[: -len(suffix)], suffix.lstrip("-")
    return lowered, None


def parse_agy_models_output(raw: str) -> list[ACPModelSpec]:
    """Parse ``agy models`` CLI output and merge with static ``SUPPORTED_MODELS`` metadata."""
    if not raw or not raw.strip():
        return []

    grouped_order: list[str] = []
    grouped_labels: dict[str, str] = {}
    grouped_efforts: dict[str, set[str]] = {}

    for raw_line in raw.splitlines():
        cleaned = _ANSI_ESCAPE_RE.sub("", raw_line)
        # Spinner frames use carriage returns before the actual model line.
        if "\r" in cleaned:
            cleaned = cleaned.split("\r")[-1]
        line = cleaned.strip()
        if not line or line.startswith(("Error:", "Fetching ", "Usage:")):
            continue
        match = _MODEL_LINE_RE.match(line)
        if not match:
            continue
        raw_id = match.group(1).strip()
        raw_label = match.group(2).strip()
        if not raw_id or "-" not in raw_id:
            continue
        base_id, effort = _strip_effort_suffix(raw_id)
        if base_id not in grouped_efforts:
            grouped_order.append(base_id)
            grouped_efforts[base_id] = set()
        if effort:
            grouped_efforts[base_id].add(effort)
            cleaned_label = _EFFORT_LABEL_SUFFIX_RE.sub("", raw_label).strip() or raw_label
        else:
            cleaned_label = raw_label
        if base_id not in grouped_labels or (effort and len(cleaned_label) < len(grouped_labels[base_id])):
            grouped_labels[base_id] = cleaned_label

    specs: list[ACPModelSpec] = []
    for base_id in grouped_order:
        observed = grouped_efforts[base_id]
        ordered_efforts = tuple(
            e for e in _EFFORT_ORDER if e in observed
        )
        static = SUPPORTED_MODELS_BY_ID.get(base_id)
        if static is not None:
            efforts = ordered_efforts if ordered_efforts else static.reasoning_efforts
            default_mode = static.default_thinking_mode
            if not efforts:
                default_mode = "off"
            elif default_mode != "off" and default_mode not in efforts:
                default_mode = "medium" if "medium" in efforts else efforts[0]
            specs.append(
                ACPModelSpec(
                    model_id=static.model_id,
                    label=static.label or grouped_labels.get(base_id, base_id),
                    reasoning_efforts=efforts,
                    default_thinking_mode=default_mode,
                    context_window=static.context_window,
                    max_output_tokens=static.max_output_tokens,
                    supports_vision=static.supports_vision,
                    supports_agent_tools=static.supports_agent_tools,
                    supports_structured_output=static.supports_structured_output,
                )
            )
        else:
            default_mode = (
                "medium"
                if "medium" in ordered_efforts
                else (ordered_efforts[0] if ordered_efforts else "off")
            )
            specs.append(
                ACPModelSpec(
                    model_id=base_id,
                    label=grouped_labels.get(base_id, base_id),
                    reasoning_efforts=ordered_efforts,
                    default_thinking_mode=default_mode,
                    context_window=1_048_576,
                    max_output_tokens=65_536,
                    supports_vision=True,
                    supports_agent_tools=True,
                    supports_structured_output=True,
                )
            )
    return specs


def clear_discovered_acp_models_cache() -> None:
    """Clear the cached dynamic ``agy models`` results (useful for tests)."""
    with _MODELS_CACHE_LOCK:
        _MODELS_CACHE.clear()
        _DISCOVERED_MODELS_BY_ID.clear()


def discover_acp_models(
    binary_override: str | None = None,
    *,
    force_refresh: bool = False,
    cache_ttl_seconds: float | None = None,
    timeout_seconds: float = 15.0,
) -> list[ACPModelSpec]:
    """Discover available ACP models via ``agy models`` with TTL cache and static fallback."""
    binary = detect_acp_binary(binary_override)
    if not binary:
        return list(SUPPORTED_MODELS)

    if cache_ttl_seconds is None:
        raw_ttl = os.environ.get("LEARNGRAPH_ACP_MODELS_CACHE_TTL_SECONDS", "").strip()
        try:
            ttl = float(raw_ttl) if raw_ttl else DEFAULT_MODELS_CACHE_TTL_SECONDS
        except ValueError:
            ttl = DEFAULT_MODELS_CACHE_TTL_SECONDS
    else:
        ttl = max(0.0, float(cache_ttl_seconds))

    now = time.monotonic()
    if not force_refresh and ttl > 0:
        with _MODELS_CACHE_LOCK:
            cached = _MODELS_CACHE.get(binary)
            if cached is not None and (now - cached[0]) < ttl:
                return list(cached[1])

    try:
        rc, stdout, _stderr = run_isolated_subprocess(
            [binary, "models"],
            timeout_seconds=timeout_seconds,
        )
        if rc == 0:
            parsed = parse_agy_models_output(stdout)
            if parsed:
                with _MODELS_CACHE_LOCK:
                    _MODELS_CACHE[binary] = (time.monotonic(), list(parsed))
                    for spec in parsed:
                        _DISCOVERED_MODELS_BY_ID[spec.model_id.casefold()] = spec
                return parsed
    except Exception:
        pass

    return list(SUPPORTED_MODELS)


def discover_acp_model_ids(
    binary_override: str | None = None,
    *,
    force_refresh: bool = False,
    cache_ttl_seconds: float | None = None,
    timeout_seconds: float = 15.0,
) -> list[str]:
    """Return discovered ACP model IDs (falling back smoothly to static ``SUPPORTED_MODEL_IDS``)."""
    return [
        spec.model_id
        for spec in discover_acp_models(
            binary_override=binary_override,
            force_refresh=force_refresh,
            cache_ttl_seconds=cache_ttl_seconds,
            timeout_seconds=timeout_seconds,
        )
    ]


def acp_model_capability_snapshot(model_id: str) -> dict[str, Any]:
    """Return capability metadata for a known or custom ACP model ID."""
    spec = acp_model_spec(model_id)
    if spec is not None:
        snapshot = spec.as_capability_snapshot()
        snapshot["model_id"] = model_id.strip() or spec.model_id
        return snapshot
    return ACPModelSpec(
        model_id=model_id.strip() or ACP_DEFAULT_MODEL,
        label=model_id.strip() or ACP_DEFAULT_MODEL,
        reasoning_efforts=_FULL_REASONING_EFFORTS,
        default_thinking_mode="off",
        context_window=1_048_576,
        supports_vision=True,
        supports_agent_tools=True,
    ).as_capability_snapshot()


def upgrade_acp_capabilities(
    capabilities: dict[str, Any] | None,
) -> tuple[dict[str, Any], bool]:
    """Upgrade legacy persisted ``antigravity_acp`` capabilities to enable native web search.

    Older SQLite ``provider_configs`` rows cached ``hosted_web_search=False`` and
    ``default_search_route="external"`` at both provider level and inside
    ``capabilities["models"]`` (and legacy ``models_json`` payloads). This helper
    upgrades official/default snapshots in place (returning a fresh dict and a
    ``changed`` flag) while respecting explicit ``user_declared`` per-model opt-outs.
    """
    import json

    raw = dict(capabilities or {})
    changed = False

    def _upgrade_snapshot(snap: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        source = snap.get("capability_source")
        if source not in {None, "", "official_catalog"}:
            return snap, False
        snap_changed = False
        updated = dict(snap)
        if updated.get("hosted_web_search") is not True:
            updated["hosted_web_search"] = True
            snap_changed = True
        route = updated.get("default_search_route")
        if route in {None, "", "external", "auto"}:
            updated["default_search_route"] = "model_native"
            snap_changed = True
        return (updated, True) if snap_changed else (snap, False)

    top_source = raw.get("capability_source")
    if top_source in {None, "", "official_catalog"}:
        if raw.get("hosted_web_search") is not True:
            raw["hosted_web_search"] = True
            changed = True
        if raw.get("default_search_route") in {None, "", "external", "auto"}:
            raw["default_search_route"] = "model_native"
            changed = True

    models = raw.get("models")
    if isinstance(models, dict):
        upgraded_models = dict(models)
        models_changed = False
        for mid, snap in models.items():
            if not isinstance(snap, dict):
                continue
            new_snap, snap_changed = _upgrade_snapshot(snap)
            if snap_changed:
                upgraded_models[mid] = new_snap
                models_changed = True
        if models_changed:
            raw["models"] = upgraded_models
            changed = True

    models_json = raw.get("models_json")
    if isinstance(models_json, str) and models_json.strip():
        try:
            parsed = json.loads(models_json)
        except Exception:
            parsed = None
        if isinstance(parsed, dict):
            upgraded_parsed = dict(parsed)
            parsed_changed = False
            for mid, snap in parsed.items():
                if not isinstance(snap, dict):
                    continue
                new_snap, snap_changed = _upgrade_snapshot(snap)
                if snap_changed:
                    upgraded_parsed[mid] = new_snap
                    parsed_changed = True
            if parsed_changed:
                raw["models_json"] = json.dumps(upgraded_parsed, ensure_ascii=False)
                changed = True
        elif isinstance(parsed, list):
            upgraded_list: list[Any] = []
            list_changed = False
            for entry in parsed:
                if isinstance(entry, dict):
                    new_entry, entry_changed = _upgrade_snapshot(entry)
                    if entry_changed:
                        list_changed = True
                    upgraded_list.append(new_entry)
                else:
                    upgraded_list.append(entry)
            if list_changed:
                raw["models_json"] = json.dumps(upgraded_list, ensure_ascii=False)
                changed = True

    return raw, changed


def _is_executable(path: str | Path | None) -> str | None:
    if not path:
        return None
    candidate = Path(path).expanduser()
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return None


def detect_acp_binary(explicit: str | None = None) -> str | None:
    """Detect the Antigravity ACP CLI binary in deterministic priority order."""
    if explicit:
        found = _is_executable(explicit)
        if found:
            return found
    env_binary = os.environ.get("LEARNGRAPH_ACP_BINARY", "").strip()
    if env_binary:
        found = _is_executable(env_binary)
        if found:
            return found

    fixed_candidates = (
        str(Path.home() / ".local" / "bin" / "agy"),
        shutil.which("agy"),
    )
    for candidate in fixed_candidates:
        found = _is_executable(candidate)
        if found:
            return found

    codeg_pattern = str(
        Path(
            "~/Library/Application Support/app.codeg/acp-binaries/"
            "antigravity-acp/*/darwin-aarch64/antigravity"
        ).expanduser()
    )
    matches = sorted(glob(codeg_pattern), reverse=True)
    for match in matches:
        found = _is_executable(match)
        if found:
            return found
    return None


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().casefold() in {"1", "true", "yes", "on"}


@dataclass(frozen=True, slots=True)
class ACPSettings:
    """Runtime settings for the embedded Antigravity ACP bridge."""

    binary_path: str | None = None
    default_model: str = ACP_DEFAULT_MODEL
    include_default_customizations: bool = False
    subprocess_buffer_limit: int = 16 * 1024 * 1024
    idle_ttl_seconds: int = 600
    idle_reaper_interval_seconds: float = 60.0
    max_sessions: int = 4
    bg_concurrency: int = 2
    standby_prewarm_enabled: bool = True

    @classmethod
    def from_env(cls, *, binary_override: str | None = None) -> ACPSettings:
        default_prewarm = not bool(os.environ.get("PYTEST_CURRENT_TEST"))
        return cls(
            binary_path=detect_acp_binary(binary_override),
            default_model=os.environ.get("LEARNGRAPH_ACP_DEFAULT_MODEL", ACP_DEFAULT_MODEL).strip()
            or ACP_DEFAULT_MODEL,
            include_default_customizations=_env_bool(
                "LEARNGRAPH_ACP_INCLUDE_CUSTOMIZATIONS", default=False
            ),
            subprocess_buffer_limit=int(
                os.environ.get("LEARNGRAPH_ACP_BUFFER_LIMIT", str(16 * 1024 * 1024))
            ),
            idle_ttl_seconds=int(
                os.environ.get("LEARNGRAPH_ACP_IDLE_TTL_SECONDS", "600")
            ),
            idle_reaper_interval_seconds=max(
                0.05,
                float(
                    os.environ.get("LEARNGRAPH_ACP_REAPER_INTERVAL_SECONDS", "60")
                ),
            ),
            max_sessions=int(
                os.environ.get("LEARNGRAPH_ACP_MAX_SESSIONS", "4")
            ),
            bg_concurrency=max(
                1,
                int(os.environ.get("LEARNGRAPH_ACP_BG_CONCURRENCY", "2")),
            ),
            standby_prewarm_enabled=_env_bool(
                "LEARNGRAPH_ACP_STANDBY_PREWARM",
                default=default_prewarm,
            ),
        )

    def resolve_binary_path(self) -> str | None:
        if self.binary_path and _is_executable(self.binary_path):
            return self.binary_path
        return detect_acp_binary()


ACPConfig = ACPSettings
