"""Native Antigravity ACP subscription quota fetcher & parser (``agy usage --json``)."""

from __future__ import annotations

import copy
import json
import logging
import os
import subprocess
import threading
import time
from datetime import UTC, datetime
from typing import Any

from app.acp.config import detect_acp_binary, run_isolated_subprocess

logger = logging.getLogger(__name__)

DEFAULT_USAGE_CACHE_TTL_SECONDS = 3600.0

_USAGE_CACHE_LOCK = threading.Lock()
_USAGE_FETCH_LOCKS: dict[str, threading.Lock] = {}
_USAGE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


class ACPUsageError(RuntimeError):
    """Raised when ``agy usage --json`` cannot be retrieved or parsed."""


def _resolve_cache_ttl(override: float | None = None) -> float:
    if override is not None:
        return max(0.0, float(override))
    raw = os.environ.get("LEARNGRAPH_ACP_USAGE_CACHE_TTL_SECONDS", "").strip()
    if raw:
        try:
            return max(0.0, float(raw))
        except ValueError:
            pass
    return DEFAULT_USAGE_CACHE_TTL_SECONDS


def _get_fetch_lock(key: str) -> threading.Lock:
    with _USAGE_CACHE_LOCK:
        lock = _USAGE_FETCH_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _USAGE_FETCH_LOCKS[key] = lock
        return lock


def _normalize_group_label(name: str) -> str:
    cleaned = (name or "").strip()
    lowered = cleaned.casefold()
    if "gemini" in lowered:
        return "Gemini"
    if "claude" in lowered:
        return "Claude"
    return cleaned or "Antigravity"


def _normalize_reset_time(raw: Any) -> str | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        dt = datetime.fromisoformat(candidate)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC).isoformat()


def _bucket_sort_key(bucket: dict[str, Any]) -> tuple[int, str]:
    window = str(bucket.get("window") or "").strip().casefold()
    if window == "5h":
        return (0, window)
    if window == "weekly":
        return (1, window)
    return (2, window or str(bucket.get("id") or ""))


def _extract_json_payload(raw: str) -> dict[str, Any]:
    text = (raw or "").strip()
    if not text:
        raise ACPUsageError("agy usage --json returned empty output")
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        if start == -1:
            raise ACPUsageError("agy usage --json output did not contain JSON") from None
        decoder = json.JSONDecoder()
        try:
            parsed, _ = decoder.raw_decode(text, start)
        except json.JSONDecodeError as exc:
            raise ACPUsageError(f"agy usage --json returned invalid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ACPUsageError("agy usage --json returned a non-object JSON payload")
    return parsed


def parse_agy_usage_json(
    raw: str,
    *,
    provider_id: str | None = None,
    queried_at: datetime | None = None,
) -> dict[str, Any]:
    """Parse ``agy usage --json`` stdout into LearnGraph's native ``usage_windows`` shape."""
    payload = _extract_json_payload(raw)
    status = str(payload.get("status") or "").strip().upper()
    if status and status not in {"SUCCESS", "OK"}:
        raise ACPUsageError(f"agy usage --json returned status={status}")

    command = payload.get("command")
    data = command.get("data") if isinstance(command, dict) else None
    if not isinstance(data, dict):
        data = payload if isinstance(payload.get("groups"), list) else None
    if not isinstance(data, dict):
        raise ACPUsageError("agy usage --json missing command.data.groups")

    raw_groups = data.get("groups")
    if not isinstance(raw_groups, list):
        raise ACPUsageError("agy usage --json groups field is not a list")

    usage_windows: list[dict[str, Any]] = []
    for group in raw_groups:
        if not isinstance(group, dict):
            continue
        group_label = _normalize_group_label(str(group.get("name") or ""))
        raw_buckets = group.get("buckets")
        if not isinstance(raw_buckets, list):
            continue
        valid_buckets = [b for b in raw_buckets if isinstance(b, dict)]
        valid_buckets.sort(key=_bucket_sort_key)
        for bucket in valid_buckets:
            raw_rem = bucket.get("remaining_fraction")
            if isinstance(raw_rem, bool) or not isinstance(raw_rem, (int, float)):
                continue
            remaining = max(0.0, min(1.0, float(raw_rem)))
            used_percent = round(max(0.0, min(100.0, (1.0 - remaining) * 100.0)), 1)
            window_kind = str(bucket.get("window") or "").strip().casefold()
            if window_kind == "5h":
                window_title = "5 小时限额"
                window_minutes: int | None = 300
            elif window_kind == "weekly":
                window_title = "每周限额"
                window_minutes = 10_080
            else:
                window_title = str(bucket.get("name") or window_kind or "配额窗口").strip()
                window_minutes = None
            usage_windows.append(
                {
                    "label": f"{group_label} · {window_title}",
                    "used_percent": used_percent,
                    "window_minutes": window_minutes,
                    "resets_at": _normalize_reset_time(bucket.get("reset_time")),
                }
            )

    if not usage_windows:
        raise ACPUsageError("agy usage --json returned no quota buckets")

    is_available = any(item["used_percent"] < 100.0 for item in usage_windows)
    ts = (queried_at or datetime.now(UTC)).astimezone(UTC).isoformat()
    report: dict[str, Any] = {
        "vendor": "antigravity_acp",
        "vendor_label": "Antigravity ACP",
        "is_available": is_available,
        "balance_infos": [],
        "usage_windows": usage_windows,
        "notice": "本地 Antigravity ACP 订阅配额（每组共享 5 小时与每周限额，默认缓存 1 小时以防频繁冷启动）。",
        "queried_at": ts,
    }
    if provider_id:
        report["provider_id"] = provider_id
    return report


def clear_acp_usage_cache() -> None:
    """Clear the in-memory ``agy usage --json`` cache (for tests)."""
    with _USAGE_CACHE_LOCK:
        _USAGE_CACHE.clear()


def _attach_provider_id(report: dict[str, Any], provider_id: str | None) -> dict[str, Any]:
    cloned = copy.deepcopy(report)
    if provider_id:
        cloned["provider_id"] = provider_id
    return cloned


def get_cached_acp_usage_report(
    binary_override: str | None = None,
    *,
    provider_id: str | None = None,
    cache_ttl_seconds: float | None = None,
) -> dict[str, Any] | None:
    """Return a cached ACP usage report without ever spawning ``agy``."""
    binary = detect_acp_binary(binary_override)
    if not binary:
        return None
    ttl = _resolve_cache_ttl(cache_ttl_seconds)
    now = time.monotonic()
    with _USAGE_CACHE_LOCK:
        cached = _USAGE_CACHE.get(binary)
    if cached is None:
        return None
    fetched_at, payload = cached
    if ttl > 0 and (now - fetched_at) > ttl:
        return None
    return _attach_provider_id(payload, provider_id)


def _fallback_usage_report(
    *,
    provider_id: str | None = None,
    reason: str | None = None,
) -> dict[str, Any]:
    notice = (
        f"本地 Antigravity ACP 配额暂不可用（{reason}）；请稍后手动刷新或运行 agy usage 查看。"
        if reason
        else "本地 Antigravity ACP 账号托管，点击「查询用量」即可按需读取订阅配额（缓存 1 小时）。"
    )
    report: dict[str, Any] = {
        "vendor": "antigravity_acp",
        "vendor_label": "Antigravity ACP",
        "is_available": True,
        "balance_infos": [],
        "usage_windows": [],
        "notice": notice,
        "queried_at": datetime.now(UTC).isoformat(),
    }
    if provider_id:
        report["provider_id"] = provider_id
    return report


def get_acp_usage_report(
    binary_override: str | None = None,
    *,
    provider_id: str | None = None,
    force_refresh: bool = False,
    cache_ttl_seconds: float | None = None,
    timeout_seconds: float = 15.0,
    raise_on_error: bool = False,
) -> dict[str, Any]:
    """Fetch ``agy usage --json`` with a 1-hour TTL cache, PG isolation, and graceful fallback."""
    binary = detect_acp_binary(binary_override)
    if not binary:
        if raise_on_error:
            raise ACPUsageError("Antigravity ACP binary ('agy') was not found")
        return _fallback_usage_report(
            provider_id=provider_id,
            reason="未找到本地 agy 可执行文件",
        )

    ttl = _resolve_cache_ttl(cache_ttl_seconds)
    now = time.monotonic()
    stale_payload: dict[str, Any] | None = None

    with _USAGE_CACHE_LOCK:
        cached = _USAGE_CACHE.get(binary)
        if cached is not None:
            fetched_at, payload = cached
            stale_payload = payload
            if not force_refresh and ttl > 0 and (now - fetched_at) < ttl:
                return _attach_provider_id(payload, provider_id)

    fetch_lock = _get_fetch_lock(binary)
    with fetch_lock:
        # Double-check after acquiring per-binary lock so concurrent callers don't duplicate spawns.
        now = time.monotonic()
        with _USAGE_CACHE_LOCK:
            cached = _USAGE_CACHE.get(binary)
            if cached is not None:
                fetched_at, payload = cached
                stale_payload = payload
                if not force_refresh and ttl > 0 and (now - fetched_at) < ttl:
                    return _attach_provider_id(payload, provider_id)

        try:
            rc, stdout, stderr = run_isolated_subprocess(
                [binary, "usage", "--json"],
                timeout_seconds=timeout_seconds,
            )
            if rc != 0:
                detail = (stderr or stdout or "").strip().splitlines()
                summary = detail[0][:160] if detail else f"exit {rc}"
                raise ACPUsageError(f"agy usage --json failed (exit {rc}): {summary}")
            parsed = parse_agy_usage_json(stdout)
            with _USAGE_CACHE_LOCK:
                _USAGE_CACHE[binary] = (time.monotonic(), parsed)
            return _attach_provider_id(parsed, provider_id)
        except subprocess.TimeoutExpired as exc:
            err_msg = f"查询超时（>{timeout_seconds:.0f}s）"
            logger.warning("agy usage --json timed out after %.1fs", timeout_seconds)
            if raise_on_error:
                raise ACPUsageError(f"agy usage --json timed out after {timeout_seconds:.1f}s") from exc
        except ACPUsageError as exc:
            err_msg = str(exc)[:180]
            logger.warning("agy usage --json failed: %s", exc)
            if raise_on_error:
                raise
        except Exception as exc:
            err_msg = f"{type(exc).__name__}: {exc}"[:180]
            logger.warning("agy usage --json unexpected error: %s", exc)
            if raise_on_error:
                raise ACPUsageError(str(exc)) from exc

        if stale_payload is not None:
            degraded = _attach_provider_id(stale_payload, provider_id)
            base_notice = str(degraded.get("notice") or "").strip()
            degraded["notice"] = (
                f"{base_notice}（最近一次刷新失败：{err_msg}，当前展示上次缓存结果）"
                if base_notice
                else f"最近一次刷新失败：{err_msg}，当前展示上次缓存结果。"
            )
            return degraded

        return _fallback_usage_report(provider_id=provider_id, reason=err_msg)
