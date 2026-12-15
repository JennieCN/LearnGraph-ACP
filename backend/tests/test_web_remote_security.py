"""Tests for remote Web mode security: registration toggle, owner password tool, and web_host env."""
from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.api.deps import get_db
from app.core.config import Settings, get_settings
from app.core.database import Base
from app.core.security import hash_session_token, new_session_token
from app.domain.models import AuthSession, User, utc_now
from app.main import app
from app.services.desktop_identity import ensure_desktop_owner

REPO_ROOT = Path(__file__).resolve().parents[2]
WEB_HOST_PATH = REPO_ROOT / "scripts" / "web_host.py"
SET_OWNER_PW_PATH = REPO_ROOT / "scripts" / "set_owner_password.py"


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _make_isolated_db(db_path: Path):
    engine = create_engine(
        f"sqlite:///{db_path.as_posix()}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=engine)
    return engine, sessionmaker(bind=engine, autoflush=False, autocommit=False)


def _override_app_for_db(SessionFactory, settings_override: Settings):
    def _get_db():
        with SessionFactory() as db:
            yield db

    app.dependency_overrides[get_db] = _get_db
    app.dependency_overrides[get_settings] = lambda: settings_override


def test_registration_enabled_default_is_true_and_allows_register(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("LEARNGRAPH_REGISTRATION_ENABLED", raising=False)
    default_settings = Settings(_env_file=None)
    assert default_settings.registration_enabled is True

    engine, SessionFactory = _make_isolated_db(tmp_path / "reg_on.db")
    _override_app_for_db(SessionFactory, default_settings)
    try:
        client = TestClient(app)
        profile = client.get("/api/v1/deployment/profile")
        assert profile.status_code == 200
        assert profile.json()["registration_enabled"] is True

        resp = client.post(
            "/api/v1/auth/register",
            json={
                "username": "alice_default",
                "display_name": "Alice Default",
                "password": "Password123",
            },
        )
        assert resp.status_code == 201, resp.text
        body = resp.json()
        assert body["username"] == "alice_default"
        assert body["access_token"]
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def test_registration_disabled_blocks_register_and_updates_profile(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("LEARNGRAPH_REGISTRATION_ENABLED", "false")
    disabled_settings = Settings(_env_file=None)
    assert disabled_settings.registration_enabled is False

    engine, SessionFactory = _make_isolated_db(tmp_path / "reg_off.db")
    _override_app_for_db(SessionFactory, disabled_settings)
    try:
        client = TestClient(app)
        profile = client.get("/api/v1/deployment/profile")
        assert profile.status_code == 200
        assert profile.json()["registration_enabled"] is False

        resp = client.post(
            "/api/v1/auth/register",
            json={
                "username": "stranger_user",
                "display_name": "Stranger",
                "password": "Password123",
            },
        )
        assert resp.status_code == 403
        err = resp.json()
        assert err["error"]["code"] == "registration_disabled"

        with SessionFactory() as db:
            assert db.scalar(select(User).where(User.username_normalized == "stranger_user")) is None
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def test_set_owner_password_cli_and_login_bearer_token(tmp_path: Path) -> None:
    db_path = tmp_path / "owner.db"
    engine, SessionFactory = _make_isolated_db(db_path)

    # Seed desktop-owner with must_change_password=True and an active old session
    with SessionFactory() as db:
        owner = ensure_desktop_owner(db, Settings(_env_file=None, deployment_profile="personal_desktop"))
        owner.must_change_password = True
        owner.failed_login_count = 3
        old_token = new_session_token()
        db.add(
            AuthSession(
                tenant_id=owner.tenant_id,
                user_id=owner.id,
                token_hash=hash_session_token(old_token),
                expires_at=utc_now().replace(year=2099),
                last_seen_at=utc_now(),
                user_agent="old-agent",
                ip_address="127.0.0.1",
            )
        )
        db.commit()

    # 1. Verify CLI refuses plaintext --password flag
    bad_cli = subprocess.run(
        [sys.executable, str(SET_OWNER_PW_PATH), "--db", str(db_path), "--password", "LeakMe123"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert bad_cli.returncode != 0

    # 2. Set password via environment variable (no plaintext printed)
    secret_env_pw = "OwnerSecure2026A"
    env = os.environ.copy()
    env["LEARNGRAPH_OWNER_PASSWORD"] = secret_env_pw
    res_env = subprocess.run(
        [sys.executable, str(SET_OWNER_PW_PATH), "--db", str(db_path)],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert res_env.returncode == 0, res_env.stderr
    assert secret_env_pw not in res_env.stdout
    assert secret_env_pw not in res_env.stderr

    # 3. Reset password via stdin (no plaintext printed)
    secret_stdin_pw = "OwnerStdin2026B"
    env_no_pw = {k: v for k, v in os.environ.items() if k != "LEARNGRAPH_OWNER_PASSWORD"}
    res_stdin = subprocess.run(
        [sys.executable, str(SET_OWNER_PW_PATH), "--db", str(db_path), "--stdin"],
        input=f"{secret_stdin_pw}\n",
        capture_output=True,
        text=True,
        env=env_no_pw,
        check=False,
    )
    assert res_stdin.returncode == 0, res_stdin.stderr
    assert secret_stdin_pw not in res_stdin.stdout
    assert secret_stdin_pw not in res_stdin.stderr

    # Verify old session was revoked and must_change_password=False
    with SessionFactory() as db:
        owner = db.scalar(select(User).where(User.username_normalized == "desktop-owner"))
        assert owner is not None
        assert owner.must_change_password is False
        assert owner.failed_login_count == 0
        sessions = db.scalars(select(AuthSession).where(AuthSession.user_id == owner.id)).all()
        assert len(sessions) == 1
        assert sessions[0].revoked_at is not None

    # 4. End-to-end login with registration disabled -> returns valid Bearer token usable on /auth/me
    locked_settings = Settings(
        _env_file=None,
        deployment_profile="self_hosted_team",
        registration_enabled=False,
        enable_demo_login=False,
        enable_demo_seed=False,
    )
    _override_app_for_db(SessionFactory, locked_settings)
    try:
        client = TestClient(app)

        # Old env password must no longer work after stdin reset
        bad_login = client.post(
            "/api/v1/auth/login",
            json={"username": "desktop-owner", "password": secret_env_pw},
        )
        assert bad_login.status_code == 401

        # New stdin password logs in cleanly and returns a valid Bearer token
        login_resp = client.post(
            "/api/v1/auth/login",
            json={"username": "desktop-owner", "password": secret_stdin_pw},
        )
        assert login_resp.status_code == 200, login_resp.text
        login_data = login_resp.json()
        token = login_data["access_token"]
        assert token
        assert login_data["username"] == "desktop-owner"
        assert login_data["must_change_password"] is False

        me_resp = client.get(
            "/api/v1/auth/me",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert me_resp.status_code == 200, me_resp.text
        me_data = me_resp.json()
        assert me_data["username"] == "desktop-owner"
        assert me_data["must_change_password"] is False
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def test_web_host_build_environment_security_and_passthrough(tmp_path: Path) -> None:
    web_host = _load_module("learngraph_web_host_test", WEB_HOST_PATH)
    data_dir = tmp_path / "data"
    dist_dir = tmp_path / "dist"
    base_env = {
        "PATH": "/usr/bin:/bin",
        "LEARNGRAPH_REGISTRATION_ENABLED": "true",
        "LEARNGRAPH_ENABLE_DEMO_LOGIN": "true",
        "LEARNGRAPH_ENABLE_DEMO_SEED": "true",
        "LEARNGRAPH_ACP_BINARY": "/opt/homebrew/bin/agy",
        "LEARNGRAPH_ACP_DEFAULT_MODEL": "gemini-2.5-pro",
        "LEARNGRAPH_KEYRING_SERVICE_NAME": "LearnGraph-Test",
        "LEARNGRAPH_MASTER_KEY": "test-master-key",
        "LEARNGRAPH_MASTER_KEY_VERSION": "2",
        "LEARNGRAPH_UNRELATED_DEV_FLAG": "should-be-stripped",
    }
    env = web_host.build_web_environment(
        data_dir,
        dist_dir,
        repo_root=REPO_ROOT,
        base_env=base_env,
        preview_origin="http://127.0.0.1:19999",
    )
    assert env["LEARNGRAPH_DEPLOYMENT_PROFILE"] == "self_hosted_team"
    assert env["LEARNGRAPH_REGISTRATION_ENABLED"] == "false"
    assert env["LEARNGRAPH_ENABLE_DEMO_LOGIN"] == "false"
    assert env["LEARNGRAPH_ENABLE_DEMO_SEED"] == "false"
    assert env["LEARNGRAPH_FRONTEND_DIST"] == str(dist_dir)
    assert env["LEARNGRAPH_DATABASE_URL"] == "sqlite:///./learngraph.db"
    assert env["LEARNGRAPH_SSRF_FAKE_IP_RANGES"] == "198.18.0.0/15"
    assert env["LEARNGRAPH_HOST_ACCESS_MODE"] == "off"
    assert env["LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN"] == "http://127.0.0.1:19999"
    assert "127.0.0.1" in env["NO_PROXY"] and "localhost" in env["NO_PROXY"]
    # Passthrough preserved
    assert env["LEARNGRAPH_ACP_BINARY"] == "/opt/homebrew/bin/agy"
    assert env["LEARNGRAPH_ACP_DEFAULT_MODEL"] == "gemini-2.5-pro"
    assert env["LEARNGRAPH_KEYRING_SERVICE_NAME"] == "LearnGraph-Test"
    assert env["LEARNGRAPH_MASTER_KEY"] == "test-master-key"
    assert env["LEARNGRAPH_MASTER_KEY_VERSION"] == "2"
    # Unrelated stale LEARNGRAPH_* vars stripped
    assert "LEARNGRAPH_UNRELATED_DEV_FLAG" not in env


def test_login_sets_persistent_httponly_cookie_and_restore_survives_storage_loss(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "cookie_restore.db"
    engine, SessionFactory = _make_isolated_db(db_path)

    with SessionFactory() as db:
        owner = ensure_desktop_owner(db, Settings(_env_file=None, deployment_profile="personal_desktop"))
        owner.must_change_password = False
        from app.core.security import hash_password

        owner.password_hash = hash_password("CookiePersist2026A")
        db.commit()

    settings_180d = Settings(
        _env_file=None,
        deployment_profile="self_hosted_team",
        registration_enabled=False,
        enable_demo_login=False,
        enable_demo_seed=False,
        auth_session_hours=4320,
    )
    _override_app_for_db(SessionFactory, settings_180d)
    try:
        client = TestClient(app)

        # Without cookie, /auth/restore returns 204 cleanly.
        empty_restore = client.post("/api/v1/auth/restore")
        assert empty_restore.status_code == 204

        # Login behind HTTPS reverse proxy sets a 180-day HttpOnly Secure SameSite=Strict cookie.
        login_resp = client.post(
            "/api/v1/auth/login",
            json={"username": "desktop-owner", "password": "CookiePersist2026A"},
            headers={"X-Forwarded-Proto": "https"},
        )
        assert login_resp.status_code == 200, login_resp.text
        login_body = login_resp.json()
        set_cookie = login_resp.headers.get("set-cookie", "")
        assert "learngraph_session=" in set_cookie
        assert "HttpOnly" in set_cookie
        assert "Secure" in set_cookie
        assert "SameSite=strict" in set_cookie
        assert "Path=/api/v1/auth" in set_cookie
        # 4320 hours = 15,552,000 seconds (allow small clock drift).
        assert "Max-Age=" in set_cookie
        max_age = int(set_cookie.split("Max-Age=", 1)[1].split(";", 1)[0])
        assert 15_550_000 <= max_age <= 15_552_000

        # Simulate localStorage/sessionStorage wipe while the HttpOnly cookie survives:
        # /auth/restore returns the active session without requiring a password.
        restore_resp = client.post(
            "/api/v1/auth/restore",
            cookies={"learngraph_session": login_body["access_token"]},
            headers={"X-Forwarded-Proto": "https"},
        )
        assert restore_resp.status_code == 200, restore_resp.text
        restored = restore_resp.json()
        assert restored["access_token"] == login_body["access_token"]
        assert restored["session_id"] == login_body["session_id"]
        assert restored["default_workspace_id"] == login_body["default_workspace_id"]
        assert restored["username"] == "desktop-owner"

        # Logout revokes the DB session and deletes the cookie.
        logout_resp = client.post(
            "/api/v1/auth/logout",
            headers={
                "Authorization": f"Bearer {login_body['access_token']}",
                "X-Forwarded-Proto": "https",
            },
        )
        assert logout_resp.status_code == 200
        logout_cookie = logout_resp.headers.get("set-cookie", "")
        assert "learngraph_session=" in logout_cookie
        assert "Max-Age=0" in logout_cookie

        # Even if a stale cookie is replayed after logout, /auth/restore refuses and clears it.
        replayed = client.post(
            "/api/v1/auth/restore",
            cookies={"learngraph_session": login_body["access_token"]},
            headers={"X-Forwarded-Proto": "https"},
        )
        assert replayed.status_code == 204
        assert "Max-Age=0" in replayed.headers.get("set-cookie", "")
    finally:
        app.dependency_overrides.clear()
        engine.dispose()
