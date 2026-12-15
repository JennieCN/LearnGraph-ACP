"""Configuration and model metadata for the Antigravity ACP runtime."""

from __future__ import annotations

import os
import shutil
from dataclasses import dataclass
from glob import glob
from pathlib import Path
from typing import Any

ACP_PROVIDER_TYPE = "antigravity_acp"
ACP_DEFAULT_MODEL = "gemini-4-neon"
ACP_TOKEN_HEADER = "X-LG-ACP-Token"
ACP_MCP_SERVER_NAME = "learngraph"

_FULL_REASONING_EFFORTS: tuple[str, ...] = ("low", "medium", "high", "xhigh")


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
            "hosted_web_search": False,
            "hosted_web_fetch": False,
            "hosted_image_search": False,
            "default_search_route": "external",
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
    """Look up an ACP model spec by exact ID or effort-suffixed alias."""
    normalized = (model_id or "").strip().casefold()
    if normalized in SUPPORTED_MODELS_BY_ID:
        return SUPPORTED_MODELS_BY_ID[normalized]
    for suffix in ("-xhigh", "-high", "-medium", "-low", "-max"):
        if normalized.endswith(suffix):
            base = normalized[: -len(suffix)]
            if base in SUPPORTED_MODELS_BY_ID:
                return SUPPORTED_MODELS_BY_ID[base]
    return None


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
        "/Users/cityu/.local/bin/agy",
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
    idle_ttl_seconds: int = 1800
    idle_reaper_interval_seconds: float = 60.0
    max_sessions: int = 8

    @classmethod
    def from_env(cls, *, binary_override: str | None = None) -> ACPSettings:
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
                os.environ.get("LEARNGRAPH_ACP_IDLE_TTL_SECONDS", "1800")
            ),
            idle_reaper_interval_seconds=max(
                0.05,
                float(
                    os.environ.get("LEARNGRAPH_ACP_REAPER_INTERVAL_SECONDS", "60")
                ),
            ),
            max_sessions=int(
                os.environ.get("LEARNGRAPH_ACP_MAX_SESSIONS", "8")
            ),
        )

    def resolve_binary_path(self) -> str | None:
        if self.binary_path and _is_executable(self.binary_path):
            return self.binary_path
        return detect_acp_binary()
