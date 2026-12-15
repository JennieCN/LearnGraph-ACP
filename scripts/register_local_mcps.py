#!/usr/bin/env python3
"""Idempotent local stdio MCP server registration script for LearnGraph Desktop.

Reads local stdio MCP server definitions (scrapling, camofox, cabin) at runtime
from ~/.gemini/config/mcp_config.json without hardcoding any tokens or secrets.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import http.cookiejar
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

DEFAULT_CONFIG_PATH = Path.home() / ".gemini" / "config" / "mcp_config.json"
DEFAULT_BASE_URL = "http://127.0.0.1:61280"
DEFAULT_WORKSPACE_ID = "admin-workspace"
DEFAULT_TARGET_SERVERS = ("scrapling", "camofox", "cabin")
DEFAULT_TIMEOUT_MS = 30_000

DISPLAY_NAMES = {
    "scrapling": "Scrapling (Local MCP)",
    "camofox": "Camofox (Local MCP)",
    "cabin": "Cabin (Local MCP)",
}

# Mirrors backend/app/services/desktop_mcp.py::_RESERVED_ENV
RESERVED_ENV_NAMES = frozenset({
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PYTHONPATH",
    "PYTHONHOME",
    "PYTHONUTF8",
    "PYTHONIOENCODING",
    "NODE_OPTIONS",
    "NODE_PATH",
    "LD_PRELOAD",
})

SENSITIVE_KEY_PATTERNS = (
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "API_KEY",
    "APIKEY",
    "AUTH",
    "CREDENTIAL",
    "PRIVATE_KEY",
    "COOKIE",
    "BEARER",
)


@dataclass
class LocalMCPDefinition:
    server_key: str
    display_name: str
    command: list[str]
    cwd: str
    environment: dict[str, str] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)


def is_sensitive_env_name(name: str) -> bool:
    upper = name.upper()
    return any(pattern in upper for pattern in SENSITIVE_KEY_PATTERNS)


def mask_secret_value(value: str) -> str:
    if not value:
        return "[REDACTED]"
    if len(value) <= 8:
        return "[REDACTED]"
    return f"{value[:4]}***{value[-4:]}"


def sanitize_env_for_display(env: dict[str, str]) -> dict[str, str]:
    sanitized: dict[str, str] = {}
    for key, value in env.items():
        if is_sensitive_env_name(key):
            sanitized[key] = mask_secret_value(value)
        else:
            sanitized[key] = value
    return sanitized


def normalize_native_environment(raw_env: Any) -> tuple[dict[str, str], list[str]]:
    """Normalize env dict to satisfy LearnGraph desktop_mcp.register() rules.

    - Drops reserved runtime path override keys (e.g. PATH, PYTHONPATH, NODE_OPTIONS).
    - Deduplicates case-insensitively (e.g. NO_PROXY vs no_proxy), preferring uppercase.
    - Enforces key regex and 32-item bound.
    """
    notes: list[str] = []
    if not isinstance(raw_env, dict):
        return {}, notes

    by_upper: dict[str, tuple[str, str]] = {}
    for raw_key, raw_val in raw_env.items():
        key = str(raw_key).strip()
        val = str(raw_val)
        upper = key.upper()
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,79}", key):
            notes.append(f"skipped invalid env key: {key}")
            continue
        if upper in RESERVED_ENV_NAMES:
            notes.append(f"skipped reserved env key: {key}")
            continue
        if "\x00" in val or len(val) > 8000:
            notes.append(f"skipped oversized/invalid env value for key: {key}")
            continue
        if upper in by_upper:
            prev_key, _ = by_upper[upper]
            # Prefer uppercase spelling (e.g. NO_PROXY over no_proxy)
            if key == upper and prev_key != upper:
                by_upper[upper] = (key, val)
                notes.append(f"deduplicated case-insensitive env key: kept {key}, dropped {prev_key}")
            else:
                notes.append(f"deduplicated case-insensitive env key: kept {prev_key}, dropped {key}")
            continue
        by_upper[upper] = (key, val)

    normalized = {key: val for key, val in by_upper.values()}
    if len(normalized) > 32:
        raise ValueError(f"Environment has {len(normalized)} entries, exceeding LearnGraph limit of 32")
    return normalized, notes


def load_local_mcp_definitions(
    config_path: Path,
    target_servers: list[str],
    default_cwd: str,
) -> list[LocalMCPDefinition]:
    if not config_path.is_file():
        raise FileNotFoundError(f"MCP config file not found: {config_path}")

    raw_data = json.loads(config_path.read_text(encoding="utf-8"))
    servers_map = raw_data.get("mcpServers")
    if not isinstance(servers_map, dict):
        raise ValueError(f"Invalid MCP config structure (missing 'mcpServers' object): {config_path}")

    resolved_cwd = str(Path(default_cwd).expanduser().resolve())
    definitions: list[LocalMCPDefinition] = []
    missing: list[str] = []

    for server_key in target_servers:
        entry = servers_map.get(server_key)
        if not isinstance(entry, dict):
            missing.append(server_key)
            continue

        entry_type = str(entry.get("type") or "stdio").strip().lower()
        if entry_type != "stdio":
            raise ValueError(f"Server '{server_key}' has unsupported type '{entry_type}' (expected 'stdio')")

        cmd_bin = str(entry.get("command") or "").strip()
        if not cmd_bin:
            raise ValueError(f"Server '{server_key}' is missing 'command'")
        raw_args = entry.get("args") or []
        if not isinstance(raw_args, list):
            raise ValueError(f"Server '{server_key}' has non-list 'args'")
        command = [cmd_bin, *[str(arg) for arg in raw_args]]

        environment, notes = normalize_native_environment(entry.get("env"))
        entry_cwd = str(entry.get("cwd") or "").strip()
        cwd = str(Path(entry_cwd).expanduser().resolve()) if entry_cwd else resolved_cwd

        if not Path(cmd_bin).exists():
            notes.append(f"warning: executable not found on disk: {cmd_bin}")

        definitions.append(
            LocalMCPDefinition(
                server_key=server_key,
                display_name=DISPLAY_NAMES.get(server_key, f"{server_key} (Local MCP)"),
                command=command,
                cwd=cwd,
                environment=environment,
                notes=notes,
            )
        )

    if missing:
        raise KeyError(f"Requested MCP server(s) not found in {config_path}: {', '.join(missing)}")

    return definitions


class LearnGraphClient:
    def __init__(
        self,
        base_url: str,
        *,
        token: str | None = None,
        workspace_id: str = DEFAULT_WORKSPACE_ID,
        desktop_cookie: str | None = None,
        timeout: float = 45.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.workspace_id = workspace_id
        self.timeout = timeout
        self.cookie_jar = http.cookiejar.CookieJar()

        handlers: list[Any] = [HTTPCookieProcessor(self.cookie_jar)]
        parsed = urlsplit(self.base_url)
        if parsed.hostname in {"127.0.0.1", "localhost", "::1"}:
            # Never route local LearnGraph traffic through system/Clash HTTP proxies.
            handlers.append(ProxyHandler({}))
        self.opener = build_opener(*handlers)
        self.manual_cookie = desktop_cookie

    def exchange_ticket_url(self, ticket_url: str) -> None:
        """Consume a one-time /__desktop/start/<ticket> URL to obtain session cookie & bearer token."""
        parsed = urlsplit(ticket_url)
        if parsed.scheme and parsed.netloc:
            self.base_url = f"{parsed.scheme}://{parsed.netloc}"
        req = Request(ticket_url, method="GET", headers={"Accept": "text/html"})
        try:
            with self.opener.open(req, timeout=self.timeout) as resp:
                html = resp.read().decode("utf-8", errors="replace")
        except HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(
                f"Failed to exchange ticket URL (HTTP {exc.code}): {body[:300]}"
            ) from exc
        except URLError as exc:
            raise RuntimeError(f"Failed to connect to ticket URL: {exc}") from exc

        match = re.search(r"Object\.entries\((\{.*?\})\)", html)
        if not match:
            raise RuntimeError(
                "Ticket URL response did not contain LearnGraph desktop session payload "
                "(ticket may already be consumed or invalid)."
            )
        session_values = json.loads(match.group(1))
        token = session_values.get("learngraph.access_token")
        if not token:
            raise RuntimeError("Desktop session payload did not include learngraph.access_token")
        self.token = str(token)
        if session_values.get("learngraph.workspace_id"):
            self.workspace_id = str(session_values["learngraph.workspace_id"])

    def request_json(
        self,
        method: str,
        path: str,
        *,
        payload: dict[str, Any] | None = None,
        query: dict[str, str] | None = None,
    ) -> Any:
        url = f"{self.base_url}{path}"
        if query:
            url = f"{url}?{urlencode(query)}"

        headers = {
            "Accept": "application/json",
            "X-Workspace-ID": self.workspace_id,
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if self.manual_cookie:
            headers["Cookie"] = f"learngraph_desktop_launch={self.manual_cookie}"

        data: bytes | None = None
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = Request(url, data=data, headers=headers, method=method)
        try:
            with self.opener.open(req, timeout=self.timeout) as resp:
                raw = resp.read()
                if not raw:
                    return None
                return json.loads(raw.decode("utf-8"))
        except HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(
                f"API {method} {path} failed (HTTP {exc.code}): {body[:500]}"
            ) from exc
        except URLError as exc:
            raise RuntimeError(f"API {method} {path} connection failed: {exc}") from exc


def build_dry_run_preview(
    definitions: list[LocalMCPDefinition],
    *,
    base_url: str,
    workspace_id: str,
    config_path: Path,
    timeout_ms: int,
    update_existing: bool,
    authorize: bool,
) -> dict[str, Any]:
    servers_preview: list[dict[str, Any]] = []
    for item in definitions:
        servers_preview.append({
            "server_key": item.server_key,
            "display_name": item.display_name,
            "transport": "stdio",
            "source": "local_gemini_mcp_config",
            "agent_auto_invoke": True,
            "timeout_ms": timeout_ms,
            "create_payload": {
                "server_key": item.server_key,
                "display_name": item.display_name,
                "source": "local_gemini_mcp_config",
                "version": "1.0.0",
                "transport": "stdio",
                "command": item.command,
                "agent_auto_invoke": True,
                "timeout_ms": timeout_ms,
            },
            "native_launch_spec_payload": {
                "command": item.command,
                "cwd": item.cwd,
                "environment": sanitize_env_for_display(item.environment),
            },
            "steps": [
                "GET /api/v1/mcp/servers (check existing by server_key)",
                (
                    "PUT /api/v1/mcp/servers/{server_id} if exists else POST /api/v1/mcp/servers"
                    if update_existing
                    else "SKIP if exists else POST /api/v1/mcp/servers"
                ),
                "POST /api/v1/mcp/servers/{server_id}/native-launch-spec",
                "POST /api/v1/mcp/servers/{server_id}/stdio-launch-spec/approve?expected_launch_spec_hash=<sha256>",
                "POST /api/v1/mcp/servers/{server_id}/refresh (health probe & tool discovery)",
                *(
                    ["POST /api/v1/mcp/servers/{server_id}/authorize (decision=always)"]
                    if authorize
                    else []
                ),
            ],
            "notes": item.notes,
        })
    return {
        "mode": "dry-run",
        "base_url": base_url,
        "workspace_id": workspace_id,
        "config_source": str(config_path),
        "update_existing": update_existing,
        "authorize_after_probe": authorize,
        "servers": servers_preview,
    }


def sync_servers(
    client: LearnGraphClient,
    definitions: list[LocalMCPDefinition],
    *,
    timeout_ms: int,
    update_existing: bool,
    authorize: bool,
) -> int:
    existing_list = client.request_json("GET", "/api/v1/mcp/servers")
    existing_by_key = {
        str(item.get("server_key")): item
        for item in (existing_list or [])
        if isinstance(item, dict) and item.get("server_key")
    }

    failures = 0
    for item in definitions:
        print(f"==> [{item.server_key}] {item.display_name}")
        existing = existing_by_key.get(item.server_key)
        if existing and not update_existing:
            discovered = existing.get("discovered_tools") or []
            print(
                f"    SKIP: 已存在 (id={existing.get('id')}, status={existing.get('status')}, "
                f"enabled={existing.get('enabled')}, discovered_tools={len(discovered)})；"
                "如需覆盖更新请追加 --update"
            )
            continue

        try:
            if existing is None:
                server = client.request_json(
                    "POST",
                    "/api/v1/mcp/servers",
                    payload={
                        "server_key": item.server_key,
                        "display_name": item.display_name,
                        "source": "local_gemini_mcp_config",
                        "version": "1.0.0",
                        "transport": "stdio",
                        "command": item.command,
                        "agent_auto_invoke": True,
                        "timeout_ms": timeout_ms,
                    },
                )
                action_label = "CREATED"
            else:
                server = client.request_json(
                    "PUT",
                    f"/api/v1/mcp/servers/{existing['id']}",
                    payload={
                        "display_name": item.display_name,
                        "source": "local_gemini_mcp_config",
                        "version": "1.0.0",
                        "transport": "stdio",
                        "command": item.command,
                        "agent_auto_invoke": True,
                        "timeout_ms": timeout_ms,
                    },
                )
                action_label = "UPDATED"

            server_id = server["id"]
            print(f"    {action_label}: server_id={server_id}")

            # Persist native launch spec (cwd + encrypted runtime env vars from mcp_config.json)
            server = client.request_json(
                "POST",
                f"/api/v1/mcp/servers/{server_id}/native-launch-spec",
                payload={
                    "command": item.command,
                    "cwd": item.cwd,
                    "environment": item.environment,
                },
            )
            spec_hash = server.get("launch_spec_hash")
            if not spec_hash:
                raise RuntimeError("native-launch-spec did not return launch_spec_hash")

            # Approve exact native launch spec hash
            client.request_json(
                "POST",
                f"/api/v1/mcp/servers/{server_id}/stdio-launch-spec/approve",
                query={"expected_launch_spec_hash": str(spec_hash)},
            )
            print(f"    APPROVED: launch_spec_hash={str(spec_hash)[:12]}...")

            # Trigger health probe / capability discovery
            refresh_resp = client.request_json(
                "POST",
                f"/api/v1/mcp/servers/{server_id}/refresh",
            )
            refreshed_server = refresh_resp.get("server") or {}
            snapshot = refresh_resp.get("snapshot") or {}
            tools = snapshot.get("tools") or []
            tool_names = [str(t.get("name")) for t in tools if isinstance(t, dict) and t.get("name")]
            print(
                f"    PROBED: 发现 {len(tool_names)} 个工具 "
                f"(status={refreshed_server.get('status')})"
            )
            if tool_names:
                preview_names = ", ".join(tool_names[:8])
                suffix = f" ... (+{len(tool_names) - 8})" if len(tool_names) > 8 else ""
                print(f"    TOOLS : {preview_names}{suffix}")

            if authorize:
                required_permissions = refreshed_server.get("required_permissions") or []
                client.request_json(
                    "POST",
                    f"/api/v1/mcp/servers/{server_id}/authorize",
                    payload={
                        "decision": "always",
                        "permissions": required_permissions,
                        "reason": "Registered and probed via scripts/register_local_mcps.py",
                    },
                )
                print(
                    f"    ENABLED: 已授予持久权限 ({len(required_permissions)} 项)"
                )
        except Exception as exc:
            failures += 1
            print(f"    ERROR : {exc}", file=sys.stderr)

    return failures


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Idempotently register local stdio MCP servers (scrapling, camofox, cabin) into LearnGraph.",
    )
    parser.add_argument(
        "--base-url",
        default=DEFAULT_BASE_URL,
        help=f"LearnGraph API base URL (default: {DEFAULT_BASE_URL})",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("LEARNGRAPH_TOKEN"),
        help="LearnGraph Bearer access token (or set LEARNGRAPH_TOKEN env var)",
    )
    parser.add_argument(
        "--cookie",
        default=os.environ.get("LEARNGRAPH_DESKTOP_COOKIE"),
        help="Optional learngraph_desktop_launch cookie value when using --token against desktop host",
    )
    parser.add_argument(
        "--ticket-url",
        default=None,
        help="One-time LearnGraph Desktop /__desktop/start/<ticket> URL (auto-exchanges cookie & bearer token)",
    )
    parser.add_argument(
        "--workspace-id",
        default=DEFAULT_WORKSPACE_ID,
        help=f"Target LearnGraph workspace ID (default: {DEFAULT_WORKSPACE_ID})",
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=DEFAULT_CONFIG_PATH,
        help=f"Path to local mcp_config.json (default: {DEFAULT_CONFIG_PATH})",
    )
    parser.add_argument(
        "--servers",
        default=",".join(DEFAULT_TARGET_SERVERS),
        help="Comma-separated server keys to sync (default: scrapling,camofox,cabin)",
    )
    parser.add_argument(
        "--cwd",
        default=str(Path.home().resolve()),
        help="Working directory for native stdio MCP launch (default: current user home)",
    )
    parser.add_argument(
        "--timeout-ms",
        type=int,
        default=DEFAULT_TIMEOUT_MS,
        help=f"Per-call timeout in milliseconds, 100..30000 (default: {DEFAULT_TIMEOUT_MS})",
    )
    parser.add_argument(
        "--update",
        action="store_true",
        help="Update existing servers with matching server_key instead of skipping",
    )
    parser.add_argument(
        "--no-authorize",
        action="store_true",
        help="Register and probe tools without granting durable 'always' authorization",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Only parse local config and print redacted registration preview without network calls",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    timeout_ms = max(100, min(int(args.timeout_ms), 30_000))
    target_servers = [item.strip() for item in args.servers.split(",") if item.strip()]
    if not target_servers:
        print("❌ --servers 不能为空", file=sys.stderr)
        return 1

    try:
        definitions = load_local_mcp_definitions(
            args.config.expanduser(),
            target_servers,
            args.cwd,
        )
    except Exception as exc:
        print(f"❌ 加载本地 MCP 配置失败: {exc}", file=sys.stderr)
        return 1

    if args.dry_run:
        preview = build_dry_run_preview(
            definitions,
            base_url=args.base_url.rstrip("/"),
            workspace_id=args.workspace_id,
            config_path=args.config.expanduser(),
            timeout_ms=timeout_ms,
            update_existing=bool(args.update),
            authorize=not bool(args.no_authorize),
        )
        print(json.dumps(preview, ensure_ascii=False, indent=2))
        return 0

    if not args.token and not args.ticket_url:
        print(
            "❌ 非 --dry-run 模式必须提供 --token <learngraph_bearer> 或 --ticket-url <url>",
            file=sys.stderr,
        )
        return 1

    client = LearnGraphClient(
        args.base_url,
        token=args.token,
        workspace_id=args.workspace_id,
        desktop_cookie=args.cookie,
    )
    if args.ticket_url:
        try:
            client.exchange_ticket_url(args.ticket_url)
        except Exception as exc:
            print(f"❌ 兑换一次性启动链接失败: {exc}", file=sys.stderr)
            return 1

    failures = sync_servers(
        client,
        definitions,
        timeout_ms=timeout_ms,
        update_existing=bool(args.update),
        authorize=not bool(args.no_authorize),
    )
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
