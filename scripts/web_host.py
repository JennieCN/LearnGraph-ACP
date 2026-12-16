#!/usr/bin/env python3
"""Remote-safe Web mode entry point for LearnGraph (e.g. behind Tailscale Serve HTTPS).

Mirrors desktop/host/desktop_host.py's single-process asyncio layout (main API/SPA
app + optional SubApp preview app), but omits DesktopBoundary's single-machine
cookie/ticket lock in favor of LearnGraph's native account/password + Bearer session
authentication with public registration and demo login disabled.
"""
from __future__ import annotations

import argparse
import asyncio
import ipaddress
import json
import mimetypes
import os
import signal
import socket
import sys
from pathlib import Path
from time import perf_counter
from urllib.parse import urlparse

DEFAULT_PORT = 18762
DEFAULT_PREVIEW_PORT = 0
DEFAULT_FAKE_IP_RANGES = "198.18.0.0/15"
DEFAULT_NO_PROXY = "127.0.0.1,localhost"

_PASSTHROUGH_EXACT = frozenset({
    "LEARNGRAPH_DEPLOYMENT_PROFILE",
    "LEARNGRAPH_DATABASE_URL",
    "LEARNGRAPH_STORAGE_ROOT",
    "LEARNGRAPH_MEMORY_ROOT",
    "LEARNGRAPH_SECRET_PROVIDER",
    "LEARNGRAPH_SSRF_FAKE_IP_RANGES",
    "LEARNGRAPH_CORS_ORIGINS",
    "LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN",
    "LEARNGRAPH_AUTH_SESSION_HOURS",
    "LEARNGRAPH_HOST_ACCESS_MODE",
    "LEARNGRAPH_SANDBOX_ENABLED",
    "LEARNGRAPH_SANDBOX_AGENT_ENABLED",
    "LEARNGRAPH_SANDBOX_CLEANUP_SCHEDULER_ENABLED",
    "LEARNGRAPH_SANDBOX_EXECUTION_SCHEDULER_ENABLED",
    "LEARNGRAPH_SANDBOX_NET_ENABLED",
    "LEARNGRAPH_RUNTIME_LIBS_ROOT",
    "LEARNGRAPH_API_DOCS_ENABLED",
    "LEARNGRAPH_ENV",
    "LEARNGRAPH_WEB_PUSH_ENABLED",
})
_PASSTHROUGH_PREFIXES = (
    "LEARNGRAPH_ACP_",
    "LEARNGRAPH_KEYRING_",
    "LEARNGRAPH_MASTER_KEY",
    "LEARNGRAPH_VAPID_",
)


def _configure_listening_socket(sock: socket.socket) -> None:
    """Apply platform-safe socket reuse options so restarts keep the port across TIME_WAIT."""
    if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    elif os.name != "nt" and hasattr(socket, "SO_REUSEADDR"):
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)


def _should_passthrough_env(name: str) -> bool:
    upper = name.upper()
    if upper in _PASSTHROUGH_EXACT:
        return True
    return any(upper.startswith(prefix) for prefix in _PASSTHROUGH_PREFIXES)


def _merge_no_proxy(existing: str | None) -> str:
    entries = [item.strip() for item in (existing or "").split(",") if item.strip()]
    for required in ("127.0.0.1", "localhost"):
        if required not in entries:
            entries.append(required)
    return ",".join(entries)


def _parse_cors_origins(raw_origins: str | None) -> list[str]:
    cleaned = (raw_origins or "").strip()
    if not cleaned:
        return []
    if cleaned.startswith("["):
        try:
            parsed = json.loads(cleaned)
            if isinstance(parsed, list):
                return [str(item).strip() for item in parsed if isinstance(item, str) and item.strip()]
        except json.JSONDecodeError:
            pass
    return [item.strip() for item in cleaned.split(",") if item.strip()]


def _derive_vapid_subject_from_cors(raw_origins: str | None) -> str | None:
    """Select the first public https:// origin from LEARNGRAPH_CORS_ORIGINS as VAPID subject."""
    for raw_origin in _parse_cors_origins(raw_origins):
        candidate = raw_origin.strip().rstrip("/")
        if not candidate:
            continue
        parsed = urlparse(candidate)
        if parsed.scheme.lower() != "https" or not parsed.hostname:
            continue
        if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
            continue
        try:
            port = parsed.port
        except ValueError:
            continue
        host = parsed.hostname.casefold().rstrip(".")
        if (
            not host
            or host in {"localhost", "127.0.0.1", "::1"}
            or host.endswith(".localhost")
            or host.endswith(".local")
            or host.endswith(".internal")
        ):
            continue
        try:
            literal_ip = ipaddress.ip_address(host)
        except ValueError:
            literal_ip = None
        if literal_ip is not None and (
            literal_ip.is_loopback
            or literal_ip.is_private
            or literal_ip.is_link_local
            or literal_ip.is_multicast
            or literal_ip.is_reserved
            or literal_ip.is_unspecified
        ):
            continue
        formatted_host = f"[{host}]" if ":" in host else host
        if port is None or port == 443:
            return f"https://{formatted_host}"
        return f"https://{formatted_host}:{port}"
    return None


def build_web_environment(
    data_dir: Path,
    dist: Path,
    *,
    repo_root: Path,
    base_env: dict[str, str] | None = None,
    preview_origin: str | None = None,
) -> dict[str, str]:
    """Compute the sanitized runtime environment for secure Web mode."""
    source = dict(os.environ if base_env is None else base_env)
    preserved: dict[str, str] = {}
    for key, value in source.items():
        if key.upper().startswith("LEARNGRAPH_") and _should_passthrough_env(key):
            preserved[key] = value

    runtime_libs_dir = repo_root / "runtime-libs"
    profile = (preserved.get("LEARNGRAPH_DEPLOYMENT_PROFILE") or "self_hosted_team").strip() or "self_hosted_team"
    fake_ip_ranges = (preserved.get("LEARNGRAPH_SSRF_FAKE_IP_RANGES") or DEFAULT_FAKE_IP_RANGES).strip()

    updates: dict[str, str] = {
        "LEARNGRAPH_DEPLOYMENT_PROFILE": profile,
        # Hard-locked security posture for remote personal Web hosting:
        "LEARNGRAPH_REGISTRATION_ENABLED": "false",
        "LEARNGRAPH_ENABLE_DEMO_LOGIN": "false",
        "LEARNGRAPH_ENABLE_DEMO_SEED": "false",
        "LEARNGRAPH_API_DOCS_ENABLED": preserved.get("LEARNGRAPH_API_DOCS_ENABLED") or "false",
        "LEARNGRAPH_FRONTEND_DIST": str(dist),
        "LEARNGRAPH_DATABASE_URL": preserved.get("LEARNGRAPH_DATABASE_URL") or "sqlite:///./learngraph.db",
        "LEARNGRAPH_STORAGE_ROOT": preserved.get("LEARNGRAPH_STORAGE_ROOT") or str(data_dir / "storage"),
        "LEARNGRAPH_MEMORY_ROOT": preserved.get("LEARNGRAPH_MEMORY_ROOT") or str(data_dir / "memory"),
        "LEARNGRAPH_SSRF_FAKE_IP_RANGES": fake_ip_ranges,
        # Native Mac/Linux host deployment: never rewrite loopback services to host.docker.internal.
        "LEARNGRAPH_HOST_ACCESS_MODE": preserved.get("LEARNGRAPH_HOST_ACCESS_MODE") or "off",
        "LEARNGRAPH_SANDBOX_NET_ENABLED": preserved.get("LEARNGRAPH_SANDBOX_NET_ENABLED") or "true",
        "LEARNGRAPH_SANDBOX_ENABLED": preserved.get("LEARNGRAPH_SANDBOX_ENABLED") or "false",
        "LEARNGRAPH_SANDBOX_AGENT_ENABLED": preserved.get("LEARNGRAPH_SANDBOX_AGENT_ENABLED") or "false",
        "LEARNGRAPH_SANDBOX_CLEANUP_SCHEDULER_ENABLED": (
            preserved.get("LEARNGRAPH_SANDBOX_CLEANUP_SCHEDULER_ENABLED") or "false"
        ),
        "LEARNGRAPH_SANDBOX_EXECUTION_SCHEDULER_ENABLED": (
            preserved.get("LEARNGRAPH_SANDBOX_EXECUTION_SCHEDULER_ENABLED") or "false"
        ),
        "LEARNGRAPH_WEB_PUSH_ENABLED": preserved.get("LEARNGRAPH_WEB_PUSH_ENABLED") or "true",
    }
    if not (preserved.get("LEARNGRAPH_VAPID_SUBJECT") or "").strip():
        derived_vapid_subject = _derive_vapid_subject_from_cors(
            preserved.get("LEARNGRAPH_CORS_ORIGINS")
        )
        if derived_vapid_subject:
            updates["LEARNGRAPH_VAPID_SUBJECT"] = derived_vapid_subject
    if runtime_libs_dir.is_dir() and "LEARNGRAPH_RUNTIME_LIBS_ROOT" not in preserved:
        updates["LEARNGRAPH_RUNTIME_LIBS_ROOT"] = str(runtime_libs_dir)
    if preview_origin and not (preserved.get("LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN") or "").strip():
        updates["LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN"] = preview_origin

    merged_no_proxy = _merge_no_proxy(source.get("NO_PROXY") or source.get("no_proxy"))
    updates["NO_PROXY"] = merged_no_proxy
    updates["no_proxy"] = merged_no_proxy

    result: dict[str, str] = {}
    for key, value in source.items():
        if not key.upper().startswith("LEARNGRAPH_"):
            result[key] = value
    result.update(preserved)
    result.update(updates)
    return result


async def _wait_for_server_exit_or_stop(
    tasks: list[asyncio.Task],
    stop_event: asyncio.Event,
) -> None:
    """Sleep with zero polling wakeups until any server task finishes or stop_event fires."""
    if stop_event.is_set() or any(t.done() for t in tasks):
        return
    stop_wait = asyncio.create_task(stop_event.wait())
    try:
        await asyncio.wait(
            {*tasks, stop_wait},
            return_when=asyncio.FIRST_COMPLETED,
        )
    finally:
        if not stop_wait.done():
            stop_wait.cancel()
            try:
                await stop_wait
            except asyncio.CancelledError:
                pass


def _register_mime_types() -> None:
    for suffix, media in (
        (".webmanifest", "application/manifest+json"),
        (".woff2", "font/woff2"),
        (".js", "text/javascript"),
        (".mjs", "text/javascript"),
        (".css", "text/css"),
        (".html", "text/html"),
        (".wasm", "application/wasm"),
    ):
        mimetypes.add_type(media, suffix)


def run(
    data_dir: Path,
    dist: Path,
    *,
    port: int = DEFAULT_PORT,
    preview_port: int | None = DEFAULT_PREVIEW_PORT,
) -> None:
    start = perf_counter()

    def stage(name: str) -> None:
        print(f"[web-host] {int((perf_counter() - start) * 1000)} ms  {name}", file=sys.stderr, flush=True)

    _register_mime_types()

    if not (dist / "index.html").is_file():
        raise RuntimeError(f"Frontend dist is missing index.html: {dist}")

    data_dir.mkdir(parents=True, exist_ok=True)
    os.chdir(data_dir)

    repo_root = Path(__file__).resolve().parent.parent
    backend_dir = repo_root / "backend"
    if backend_dir.is_dir() and str(backend_dir) not in sys.path:
        sys.path.insert(0, str(backend_dir))

    import uvicorn

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    preview_sock: socket.socket | None = None
    try:
        _configure_listening_socket(sock)
        sock.bind(("127.0.0.1", port))
        sock.listen()
        actual_port = sock.getsockname()[1]

        preview_origin: str | None = None
        if preview_port is not None:
            preview_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            _configure_listening_socket(preview_sock)
            preview_sock.bind(("127.0.0.1", preview_port))
            preview_sock.listen()
            preview_origin = f"http://127.0.0.1:{preview_sock.getsockname()[1]}"

        new_env = build_web_environment(
            data_dir,
            dist,
            repo_root=repo_root,
            preview_origin=preview_origin,
        )
        for key in list(os.environ):
            if key not in new_env:
                del os.environ[key]
        os.environ.update(new_env)

        stage("imports")
        from app.acp import close_acp_runtime, notify_acp_graceful_shutdown
        from app.main import app

        preview_app = None
        if preview_sock is not None:
            from app.preview import preview_app as _preview_app

            preview_app = _preview_app

        stage("starting")

        async def serve() -> None:
            main_config = uvicorn.Config(
                app,
                lifespan="on",
                access_log=False,
                proxy_headers=True,
                forwarded_allow_ips="127.0.0.1",
                ws="auto",
                timeout_graceful_shutdown=25,
            )
            main_server = uvicorn.Server(main_config)
            main_server.install_signal_handlers = lambda: None  # type: ignore[method-assign]

            preview_server: uvicorn.Server | None = None
            if preview_sock is not None and preview_app is not None:
                preview_config = uvicorn.Config(
                    preview_app,
                    lifespan="off",
                    access_log=False,
                    proxy_headers=True,
                    forwarded_allow_ips="127.0.0.1",
                    timeout_graceful_shutdown=5,
                )
                preview_server = uvicorn.Server(preview_config)
                preview_server.install_signal_handlers = lambda: None  # type: ignore[method-assign]

            stop_event = asyncio.Event()
            loop = asyncio.get_running_loop()

            def _request_stop(sig_name: str) -> None:
                if not stop_event.is_set():
                    stage(f"signal {sig_name}, shutting down")
                    stop_event.set()

            registered_signals: list[signal.Signals] = []
            for sig in (signal.SIGTERM, signal.SIGINT):
                try:
                    loop.add_signal_handler(sig, _request_stop, sig.name)
                    registered_signals.append(sig)
                except NotImplementedError:
                    signal.signal(sig, lambda *_args, _s=sig.name: loop.call_soon_threadsafe(_request_stop, _s))

            main_task = asyncio.create_task(main_server.serve(sockets=[sock]), name="web-host-main")
            tasks: list[asyncio.Task] = [main_task]
            preview_task: asyncio.Task | None = None
            if preview_server is not None and preview_sock is not None:
                preview_task = asyncio.create_task(
                    preview_server.serve(sockets=[preview_sock]),
                    name="web-host-preview",
                )
                tasks.append(preview_task)

            try:
                while not main_task.done() and not main_server.started and not stop_event.is_set():
                    await asyncio.sleep(0.05)
                if preview_task is not None and preview_server is not None:
                    while not preview_task.done() and not preview_server.started and not stop_event.is_set():
                        await asyncio.sleep(0.05)
                    if preview_task.done() and not preview_server.started:
                        main_server.should_exit = True
                        await asyncio.gather(*tasks, return_exceptions=True)
                        raise RuntimeError("LearnGraph Web preview server did not become ready.")

                if main_server.started and not stop_event.is_set():
                    stage("listening")
                    print(
                        json.dumps({
                            "status": "listening",
                            "url": f"http://127.0.0.1:{actual_port}",
                            "preview_url": preview_origin,
                        }),
                        flush=True,
                    )

                await _wait_for_server_exit_or_stop(tasks, stop_event)
            finally:
                try:
                    notify_acp_graceful_shutdown(app, reason="server_shutdown")
                except Exception:
                    pass
                main_server.should_exit = True
                if preview_server is not None:
                    preview_server.should_exit = True
                await asyncio.gather(*tasks, return_exceptions=True)
                try:
                    await close_acp_runtime(app)
                except Exception:
                    pass
                for sig in registered_signals:
                    try:
                        loop.remove_signal_handler(sig)
                    except Exception:
                        pass

            if not main_server.started and not stop_event.is_set():
                raise RuntimeError("LearnGraph Web backend did not become ready.")

        asyncio.run(serve())
    finally:
        sock.close()
        if preview_sock is not None:
            preview_sock.close()


def _default_data_dir() -> Path:
    env_dir = (os.environ.get("LEARNGRAPH_WEB_DATA_DIR") or "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    return Path.home() / "Library" / "Application Support" / "LearnGraphDesktop"


def _default_ui_dir() -> Path:
    return Path(__file__).resolve().parent.parent / "frontend" / "dist"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run LearnGraph in secure local-bound Web mode (for Tailscale Serve / reverse proxy)."
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=_default_data_dir(),
        help="Directory holding learngraph.db, storage/, and memory/.",
    )
    parser.add_argument(
        "--ui-dir",
        type=Path,
        default=_default_ui_dir(),
        help="Built frontend/dist directory.",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("LEARNGRAPH_WEB_PORT", str(DEFAULT_PORT))),
        help=f"Loopback TCP port for main app (default: {DEFAULT_PORT}).",
    )
    parser.add_argument(
        "--preview-port",
        type=int,
        default=int(os.environ.get("LEARNGRAPH_WEB_PREVIEW_PORT", str(DEFAULT_PREVIEW_PORT))),
        help="Loopback TCP port for SubApp preview server (0 = ephemeral port).",
    )
    parser.add_argument(
        "--no-preview",
        action="store_true",
        help="Disable the embedded SubApp preview server.",
    )
    args = parser.parse_args(argv)
    if not (0 <= args.port <= 65535):
        parser.error("--port must be between 0 and 65535")
    if not args.no_preview and not (0 <= args.preview_port <= 65535):
        parser.error("--preview-port must be between 0 and 65535")
    run(
        args.data_dir.expanduser().resolve(),
        args.ui_dir.expanduser().resolve(),
        port=args.port,
        preview_port=None if args.no_preview else args.preview_port,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
