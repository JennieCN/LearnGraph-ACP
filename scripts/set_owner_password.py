#!/usr/bin/env python3
"""Safely set or reset the SQLite password for a LearnGraph account (default: desktop-owner).

Security contract:
- Passwords are NEVER accepted via command-line arguments (invisible to `ps`).
- Passwords are read only from an environment variable, stdin, or interactive getpass.
- Plaintext passwords are NEVER printed, logged, or included in exceptions.
- Uses LearnGraph's native password policy, Argon2id hashing, verification, and session revocation.
"""
from __future__ import annotations

import argparse
import getpass
import os
import sys
from pathlib import Path

DEFAULT_USERNAME = "desktop-owner"
DEFAULT_PASSWORD_ENV = "LEARNGRAPH_OWNER_PASSWORD"


def _default_data_dir() -> Path:
    env_dir = (os.environ.get("LEARNGRAPH_WEB_DATA_DIR") or "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    return Path.home() / "Library" / "Application Support" / "LearnGraphDesktop"


def _resolve_db_path(db_arg: Path | None, data_dir: Path | None) -> Path:
    if db_arg is not None:
        return db_arg.expanduser().resolve()
    if data_dir is not None:
        return (data_dir.expanduser().resolve() / "learngraph.db").resolve()
    env_url = (os.environ.get("LEARNGRAPH_DATABASE_URL") or "").strip()
    if env_url.startswith("sqlite:///"):
        raw_path = env_url.removeprefix("sqlite:///")
        if raw_path and raw_path != ":memory:":
            return Path(raw_path).expanduser().resolve()
    return (_default_data_dir().resolve() / "learngraph.db").resolve()


def _read_password(*, password_env: str | None, from_stdin: bool) -> str:
    if from_stdin:
        line = sys.stdin.readline()
        password = line.rstrip("\r\n")
        if not password:
            raise ValueError("No password received on stdin.")
        return password

    if password_env is not None:
        value = os.environ.get(password_env, "")
        if not value:
            raise ValueError(f"Environment variable {password_env} is not set or empty.")
        return value

    default_env_val = os.environ.get(DEFAULT_PASSWORD_ENV, "")
    if default_env_val:
        return default_env_val

    if sys.stdin.isatty():
        first = getpass.getpass("New password: ")
        second = getpass.getpass("Confirm password: ")
        if first != second:
            raise ValueError("Passwords do not match.")
        if not first:
            raise ValueError("Password cannot be empty.")
        return first

    line = sys.stdin.readline()
    password = line.rstrip("\r\n")
    if not password:
        raise ValueError(
            f"No password provided. Supply via {DEFAULT_PASSWORD_ENV}, --password-env, --stdin, or an interactive TTY."
        )
    return password


def set_owner_password(
    db_path: Path,
    new_password: str,
    *,
    username: str = DEFAULT_USERNAME,
    revoke_sessions: bool = True,
    ensure_owner: bool = False,
) -> dict[str, object]:
    """Update a user's password hash in ``db_path`` using LearnGraph's native auth primitives."""
    repo_root = Path(__file__).resolve().parent.parent
    backend_dir = repo_root / "backend"
    if backend_dir.is_dir() and str(backend_dir) not in sys.path:
        sys.path.insert(0, str(backend_dir))

    if not ensure_owner and not db_path.is_file():
        raise FileNotFoundError(f"SQLite database not found: {db_path}")

    db_path.parent.mkdir(parents=True, exist_ok=True)
    sqlite_url = f"sqlite:///{db_path.as_posix()}"

    # Ensure standalone CLI imports point strictly to the target SQLite file
    # (never creating a stray ./data/learngraph.db) without mutating an already-loaded test app.
    if "app.core.database" not in sys.modules:
        os.environ["LEARNGRAPH_DATABASE_URL"] = sqlite_url
        os.environ.setdefault("LEARNGRAPH_ENABLE_DEMO_SEED", "false")
        os.environ.setdefault("LEARNGRAPH_MODELS_DEV_REFRESH_ENABLED", "false")

    from sqlalchemy import create_engine, event, select
    from sqlalchemy.orm import sessionmaker

    from app.core.config import Settings
    from app.core.errors import AppError
    from app.core.security import hash_password, normalize_identity, verify_password
    from app.domain.models import AuthSession, SecurityEvent, User, utc_now
    from app.services.auth import validate_new_password

    try:
        validate_new_password(new_password)
    except AppError as exc:
        raise ValueError(exc.message) from None

    target_engine = create_engine(
        sqlite_url,
        connect_args={"check_same_thread": False, "timeout": 5.0},
    )

    @event.listens_for(target_engine, "connect")
    def _on_connect(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA busy_timeout=5000")
        finally:
            cursor.close()

    try:
        if ensure_owner:
            from app.core.database import Base

            Base.metadata.create_all(bind=target_engine)

        SessionFactory = sessionmaker(bind=target_engine, autoflush=False, autocommit=False)
        with SessionFactory() as db:
            normalized = normalize_identity(username)
            user = db.scalar(select(User).where(User.username_normalized == normalized))
            if user is None and normalized == DEFAULT_USERNAME:
                user = db.get(User, "bootstrap-admin")

            if user is None and ensure_owner and normalized == DEFAULT_USERNAME:
                from app.services.desktop_identity import ensure_desktop_owner

                user = ensure_desktop_owner(db, Settings(deployment_profile="personal_desktop"))

            if user is None:
                raise LookupError(f"User '{username}' not found in {db_path}")

            encoded_hash = hash_password(new_password)
            if not verify_password(new_password, encoded_hash):
                raise RuntimeError("Password hash self-verification failed.")

            user.password_hash = encoded_hash
            user.must_change_password = False
            user.failed_login_count = 0
            user.locked_until = None
            user.status = "active"

            revoked_count = 0
            if revoke_sessions:
                now = utc_now()
                active_sessions = db.scalars(
                    select(AuthSession).where(
                        AuthSession.user_id == user.id,
                        AuthSession.revoked_at.is_(None),
                    )
                ).all()
                for session in active_sessions:
                    session.revoked_at = now
                    session.revoked_reason = "password_reset_cli"
                    revoked_count += 1

            db.add(
                SecurityEvent(
                    tenant_id=user.tenant_id,
                    user_id=user.id,
                    event_type="auth.password_reset_cli",
                    outcome="success",
                    ip_address="127.0.0.1",
                    user_agent="scripts/set_owner_password.py",
                    details={
                        "revoked_sessions": revoked_count,
                        "must_change_password": False,
                    },
                )
            )
            db.commit()
            return {
                "user_id": user.id,
                "username": user.username,
                "must_change_password": user.must_change_password,
                "revoked_sessions": revoked_count,
                "db_path": str(db_path),
            }
    finally:
        target_engine.dispose()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Safely set/reset a LearnGraph SQLite account password "
            "(reads password from env/stdin/TTY only; never accepts CLI plaintext password)."
        )
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        help="Path to SQLite learngraph.db (overrides --data-dir and LEARNGRAPH_DATABASE_URL).",
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=None,
        help="Directory containing learngraph.db.",
    )
    parser.add_argument(
        "--username",
        default=DEFAULT_USERNAME,
        help=f"Target username to update (default: {DEFAULT_USERNAME}).",
    )
    parser.add_argument(
        "--password-env",
        default=None,
        help=f"Environment variable holding the new password (default fallback: {DEFAULT_PASSWORD_ENV}).",
    )
    parser.add_argument(
        "--stdin",
        action="store_true",
        help="Read the new password from standard input (first line).",
    )
    parser.add_argument(
        "--keep-sessions",
        action="store_true",
        help="Do not revoke existing active login sessions for this user.",
    )
    parser.add_argument(
        "--ensure-owner",
        action="store_true",
        help="Initialize schema and desktop-owner if the database has no owner account yet.",
    )
    args = parser.parse_args(argv)

    if args.stdin and args.password_env:
        parser.error("Use either --stdin or --password-env, not both.")

    db_path = _resolve_db_path(args.db, args.data_dir)
    try:
        password = _read_password(password_env=args.password_env, from_stdin=args.stdin)
        result = set_owner_password(
            db_path,
            password,
            username=args.username,
            revoke_sessions=not args.keep_sessions,
            ensure_owner=args.ensure_owner,
        )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    print(
        f"Password updated for user '{result['username']}' (id={result['user_id']}), "
        f"must_change_password={result['must_change_password']}, "
        f"revoked_sessions={result['revoked_sessions']}."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
