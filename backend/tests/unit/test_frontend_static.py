"""Same-origin SPA serving used by the production container image."""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.frontend_static import install_frontend_static, web_client_fingerprint


def _write_dist(root: Path) -> Path:
    dist = root / "dist"
    assets = dist / "assets"
    icons = dist / "icons"
    assets.mkdir(parents=True)
    icons.mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><title>LearnGraph</title>", encoding="utf-8")
    (dist / "favicon.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")
    (dist / "manifest.webmanifest").write_text('{"name":"LearnGraph"}', encoding="utf-8")
    (dist / "learngraph-sw.js").write_text("const SHELL_CACHE = 'learngraph-shell-v2'", encoding="utf-8")
    (icons / "apple-touch-icon.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    (assets / "app-AbCd1234.js").write_text("console.log('ok')", encoding="utf-8")
    return dist


def test_resolved_frontend_dist_requires_index(tmp_path: Path) -> None:
    missing = Settings(frontend_dist=str(tmp_path / "missing"))
    assert missing.resolved_frontend_dist is None

    empty = tmp_path / "empty"
    empty.mkdir()
    assert Settings(frontend_dist=str(empty)).resolved_frontend_dist is None

    dist = _write_dist(tmp_path)
    resolved = Settings(frontend_dist=str(dist)).resolved_frontend_dist
    assert resolved == dist.resolve()


def test_spa_serves_index_assets_and_reserves_api(tmp_path: Path) -> None:
    dist = _write_dist(tmp_path)
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/api/v1/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    install_frontend_static(app, dist)
    client = TestClient(app)

    home = client.get("/")
    assert home.status_code == 200
    assert "LearnGraph" in home.text
    assert home.headers.get("cache-control") == "no-cache"
    assert home.headers.get("etag") == f'"{web_client_fingerprint(dist / "index.html")}"'

    deep = client.get("/w/demo/home")
    assert deep.status_code == 200
    assert "LearnGraph" in deep.text

    icon = client.get("/favicon.svg")
    assert icon.status_code == 200
    assert "svg" in icon.headers.get("content-type", "")

    manifest = client.get("/manifest.webmanifest")
    assert manifest.status_code == 200
    assert "application/manifest+json" in manifest.headers.get("content-type", "")
    assert manifest.headers.get("cache-control") == "no-cache"

    sw = client.get("/learngraph-sw.js")
    assert sw.status_code == 200
    assert sw.headers.get("cache-control") == "no-cache, no-store, must-revalidate"

    apple_icon = client.get("/icons/apple-touch-icon.png")
    assert apple_icon.status_code == 200
    assert apple_icon.headers.get("cache-control") == "public, max-age=86400"

    asset = client.get("/assets/app-AbCd1234.js")
    assert asset.status_code == 200
    assert "console.log" in asset.text
    assert asset.headers.get("cache-control") == "public, max-age=31536000, immutable"

    assert client.get("/api/v1/health").json() == {"status": "ok"}
    assert client.get("/api/v1/missing").status_code == 404
    assert client.get("/docs").status_code == 404


def test_web_client_version_revalidates_without_a_full_shell_download(tmp_path: Path) -> None:
    dist = _write_dist(tmp_path)
    app = FastAPI()
    install_frontend_static(app, dist)
    client = TestClient(app)

    first = client.get("/api/v1/web-client/version")
    assert first.status_code == 200
    assert first.json() == {"version": web_client_fingerprint(dist / "index.html")}
    assert first.headers.get("cache-control") == "no-cache"

    unchanged = client.get(
        "/api/v1/web-client/version",
        headers={"If-None-Match": first.headers["etag"]},
    )
    assert unchanged.status_code == 304
    assert unchanged.content == b""

    (dist / "index.html").write_text("<!doctype html><title>LearnGraph v2</title>", encoding="utf-8")
    changed = client.get(
        "/api/v1/web-client/version",
        headers={"If-None-Match": first.headers["etag"]},
    )
    assert changed.status_code == 200
    assert changed.json()["version"] != first.json()["version"]


def test_spa_rejects_path_escape(tmp_path: Path) -> None:
    dist = _write_dist(tmp_path)
    secret = tmp_path / "secret.txt"
    secret.write_text("nope", encoding="utf-8")
    app = FastAPI()
    install_frontend_static(app, dist)
    client = TestClient(app)

    escaped = client.get("/../secret.txt")
    assert escaped.status_code == 200
    assert "nope" not in escaped.text
    assert "LearnGraph" in escaped.text
