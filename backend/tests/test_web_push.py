"""Comprehensive tests for RFC 8291 (aes128gcm) + RFC 8292 (VAPID) Web Push."""
from __future__ import annotations

import json
import os
import socket
import stat
import struct
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect, select
from sqlalchemy.orm import sessionmaker

from app.api.deps import WorkspaceContext, current_principal, workspace_context
from app.api.routers.chat import _detached_sse_transport
from app.core.config import Settings, get_settings
from app.core.database import Base, get_db
from app.core.security import Principal
from app.domain.models import ChatSession, Tenant, User, Workspace
from app.domain.push_models import PushSubscription
from app.domain.schemas.chat import MessageCreateRequest
from app.main import app
from app.providers.ports.model import ModelProviderPort, ProviderStreamEvent
from app.services.chat import ChatService
from app.services.web_push import (
    DEFAULT_VAPID_SUBJECT,
    PUSH_MAX_SUBSCRIPTIONS_PER_USER,
    WebPushValidationError,
    b64url_decode,
    b64url_encode,
    build_chat_completion_payload,
    build_vapid_headers,
    encrypt_aes128gcm,
    load_or_create_vapid_keys,
    schedule_chat_completion_push,
    strip_markdown_preview,
    validate_push_endpoint,
    validate_subscription_keys,
    vapid_keys_path,
)


def _generate_ua_subscription_keys() -> tuple[ec.EllipticCurvePrivateKey, str, str, bytes]:
    ua_priv = ec.generate_private_key(ec.SECP256R1())
    ua_pub_bytes = ua_priv.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    auth_secret = os.urandom(16)
    return ua_priv, b64url_encode(ua_pub_bytes), b64url_encode(auth_secret), auth_secret


def _independent_decrypt_aes128gcm(
    ciphertext_body: bytes,
    ua_private_key: ec.EllipticCurvePrivateKey,
    auth_secret: bytes,
) -> bytes:
    """Independent RFC 8291 / RFC 8188 aes128gcm decoder simulating Apple/Browser push UA."""
    assert len(ciphertext_body) > 16 + 4 + 1 + 65 + 16
    salt = ciphertext_body[:16]
    record_size, id_len = struct.unpack("!IB", ciphertext_body[16:21])
    assert record_size == 4096
    assert id_len == 65
    as_pub_bytes = ciphertext_body[21 : 21 + id_len]
    encrypted_record = ciphertext_body[21 + id_len :]

    ua_pub_bytes = ua_private_key.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    as_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_pub_bytes)
    ecdh_secret = ua_private_key.exchange(ec.ECDH(), as_pub)

    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_secret,
        info=b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes,
    ).derive(ecdh_secret)
    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)

    padded = AESGCM(cek).decrypt(nonce, encrypted_record, b"")
    # Strip RFC 8188 zero padding after delimiter, last non-zero byte must be 0x02
    stripped = padded.rstrip(b"\x00")
    assert stripped.endswith(b"\x02")
    return stripped[:-1]


def _mock_public_dns(monkeypatch: pytest.MonkeyPatch, ip_addr: str = "17.57.145.10") -> None:
    def _fake_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        af = socket.AF_INET6 if ":" in ip_addr else socket.AF_INET
        sockaddr = (ip_addr, port or 443, 0, 0) if af == socket.AF_INET6 else (ip_addr, port or 443)
        return [(af, socket.SOCK_STREAM, 6, "", sockaddr)]

    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo)


class _StubModelProvider(ModelProviderPort):
    provider_id = "stub-push-provider"
    provider_type = "openai_compatible"
    model_id = "stub-model"
    remote_capability = True
    supports_structured_chat = False

    def __init__(self, chunks: list[str], *, fail: bool = False, delay: float = 0.0) -> None:
        self._chunks = chunks
        self._fail = fail
        self._delay = delay

    def stream_answer(self, prompt: str):
        for chunk in self._chunks:
            if self._delay:
                time.sleep(self._delay)
            yield chunk
        if self._fail:
            raise RuntimeError("simulated upstream failure")

    def stream_chat(self, messages, *, tools=None):
        for chunk in self._chunks:
            if self._delay:
                time.sleep(self._delay)
            yield ProviderStreamEvent("text_delta", content=chunk)
        if self._fail:
            raise RuntimeError("simulated upstream failure")
        yield ProviderStreamEvent("completed")


@pytest.fixture()
def push_env(tmp_path: Path):
    db_path = tmp_path / "push_test.db"
    engine = create_engine(
        f"sqlite:///{db_path.as_posix()}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=engine)
    SessionFactory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    settings = Settings(
        env="test",
        database_url=f"sqlite:///{db_path.as_posix()}",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
        sandbox_workspace_root=str(tmp_path / "sandbox"),
        enable_demo_seed=False,
        models_dev_refresh_enabled=False,
        web_push_enabled=True,
        vapid_public_key="",
        vapid_private_key="",
        vapid_subject=DEFAULT_VAPID_SUBJECT,
    )
    settings.storage_root.mkdir(parents=True, exist_ok=True)
    settings.memory_root.mkdir(parents=True, exist_ok=True)

    with SessionFactory() as db:
        tenant = Tenant(id=f"ten-{uuid4().hex[:8]}", name="Push Tenant")
        db.add(tenant)
        user1 = User(
            id=f"usr-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            username="push_user1",
            username_normalized="push_user1",
            display_name="Push User 1",
            password_hash="not-used",
            status="active",
            is_system_admin=True,
        )
        user2 = User(
            id=f"usr-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            username="push_user2",
            username_normalized="push_user2",
            display_name="Push User 2",
            password_hash="not-used",
            status="active",
            is_system_admin=False,
        )
        db.add_all([user1, user2])
        workspace = Workspace(
            id=f"ws-{uuid4().hex[:8]}",
            tenant_id=tenant.id,
            name="Push Workspace",
            owner_user_id=user1.id,
        )
        db.add(workspace)
        chat_session = ChatSession(
            id=f"sess-{uuid4().hex[:8]}",
            workspace_id=workspace.id,
            title="微积分错题整理",
            status="active",
        )
        db.add(chat_session)
        db.commit()
        db.refresh(user1)
        db.refresh(user2)
        db.refresh(workspace)
        db.refresh(chat_session)

    yield {
        "tmp_path": tmp_path,
        "db_path": db_path,
        "engine": engine,
        "SessionFactory": SessionFactory,
        "settings": settings,
        "tenant": tenant,
        "user1": user1,
        "user2": user2,
        "workspace": workspace,
        "chat_session": chat_session,
    }
    engine.dispose()


def test_vapid_key_generation_persistence_permissions_and_concurrency(tmp_path: Path) -> None:
    settings = Settings(
        env="test",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
        web_push_enabled=True,
    )
    key_file = vapid_keys_path(settings)
    assert key_file == (tmp_path / "vapid_keys.json").resolve()
    assert not key_file.exists()

    # Concurrent first-time generation across 8 threads must produce one consistent key pair.
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda _: load_or_create_vapid_keys(settings), range(8)))

    first = results[0]
    assert len(first.public_key_bytes) == 65
    assert first.public_key_bytes[0] == 0x04
    assert "=" not in first.public_key_b64
    assert all(r.public_key_b64 == first.public_key_b64 for r in results)
    assert all(r.private_key_b64 == first.private_key_b64 for r in results)

    assert key_file.is_file()
    if os.name != "nt":
        assert stat.S_IMODE(key_file.stat().st_mode) == 0o600

    # Reloading after a "restart" returns the exact same key pair.
    reloaded = load_or_create_vapid_keys(settings)
    assert reloaded.public_key_b64 == first.public_key_b64
    assert reloaded.private_key_b64 == first.private_key_b64

    # Explicit env-provided private key (raw base64url and PEM) also works.
    env_settings = Settings(
        env="test",
        storage_root=tmp_path / "other" / "storage",
        vapid_private_key=first.private_key_b64,
        vapid_public_key=first.public_key_b64,
    )
    loaded_from_env = load_or_create_vapid_keys(env_settings)
    assert loaded_from_env.public_key_b64 == first.public_key_b64

    pem_private = first.private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("utf-8")
    pem_settings = Settings(
        env="test",
        storage_root=tmp_path / "other2" / "storage",
        vapid_private_key=pem_private,
    )
    assert load_or_create_vapid_keys(pem_settings).public_key_b64 == first.public_key_b64


def test_rfc8291_aes128gcm_roundtrip_and_official_test_vector() -> None:
    # 1. Independent end-to-end round-trip decryption of Unicode JSON payload
    ua_priv, p256dh_b64, auth_b64, auth_secret = _generate_ua_subscription_keys()
    original_payload = {
        "title": "LearnGraph · 回复已完成",
        "body": "《量子力学笔记》回复已就绪，点击查看",
        "url": "/w/ws-demo/chat/sess-123",
        "tag": "lg-chat-sess-123",
    }
    plaintext = json.dumps(original_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    encrypted = encrypt_aes128gcm(plaintext, p256dh_b64, auth_b64)
    decrypted = _independent_decrypt_aes128gcm(encrypted, ua_priv, auth_secret)
    assert json.loads(decrypted.decode("utf-8")) == original_payload

    # 2. Official RFC 8291 Section 5 (Appendix A) test vector verification
    rfc_plaintext = b"When I grow up, I want to be a watermelon"
    rfc_ua_pub = (
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
    )
    rfc_as_priv_bytes = b64url_decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")
    rfc_as_priv = ec.derive_private_key(int.from_bytes(rfc_as_priv_bytes, "big"), ec.SECP256R1())
    rfc_auth = "BTBZMqHH6r4Tts7J_aSIgg"
    rfc_salt = b64url_decode("DGv6ra1nlYgDCS1FRnbzlw")
    expected_body = b64url_decode(
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml"
        "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT"
        "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    )
    produced = encrypt_aes128gcm(
        rfc_plaintext,
        rfc_ua_pub,
        rfc_auth,
        _ephemeral_private_key=rfc_as_priv,
        _salt=rfc_salt,
    )
    assert produced == expected_body


def test_rfc8292_vapid_es256_jwt_signature_verification(tmp_path: Path) -> None:
    settings = Settings(
        env="test",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
    )
    vapid = load_or_create_vapid_keys(settings)
    now = 1_760_000_000
    endpoint = "https://web.push.apple.com/QBS9exampleEndpoint123"
    headers = build_vapid_headers(
        endpoint,
        vapid,
        subject="mailto:noreply@learngraph.local",
        now=now,
    )
    assert headers["TTL"] == "86400"
    assert headers["Urgency"] == "normal"

    auth_header = headers["Authorization"]
    assert auth_header.startswith("vapid t=")
    token_part, key_part = auth_header[len("vapid ") :].split(", ")
    assert token_part.startswith("t=")
    assert key_part == f"k={vapid.public_key_b64}"

    jwt_token = token_part[2:]
    header_b64, claims_b64, sig_b64 = jwt_token.split(".")
    header = json.loads(b64url_decode(header_b64))
    claims = json.loads(b64url_decode(claims_b64))
    assert header == {"typ": "JWT", "alg": "ES256"}
    assert claims["aud"] == "https://web.push.apple.com"
    assert claims["sub"] == "mailto:noreply@learngraph.local"
    assert claims["exp"] == now + 12 * 3600

    raw_sig = b64url_decode(sig_b64)
    assert len(raw_sig) == 64
    r = int.from_bytes(raw_sig[:32], "big")
    s = int.from_bytes(raw_sig[32:], "big")
    der_sig = encode_dss_signature(r, s)

    pub_key = ec.EllipticCurvePublicKey.from_encoded_point(
        ec.SECP256R1(), b64url_decode(vapid.public_key_b64)
    )
    pub_key.verify(
        der_sig,
        f"{header_b64}.{claims_b64}".encode("ascii"),
        ec.ECDSA(hashes.SHA256()),
    )


def test_ssrf_and_key_validation(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    settings = Settings(
        env="test",
        storage_root=tmp_path / "storage",
        ssrf_fake_ip_ranges="198.18.0.0/15",
    )

    # Blocked schemes, userinfo, loopback, private, link-local/metadata, IPv6 loopback, literal fake-ip
    bad_endpoints = [
        "http://web.push.apple.com/sub/1",
        "ftp://web.push.apple.com/sub/1",
        "https://user:pass@web.push.apple.com/sub/1",
        "https://localhost/sub/1",
        "https://foo.localhost/sub/1",
        "https://printer.local/sub/1",
        "https://metadata.google.internal/computeMetadata/v1/",
        "https://127.0.0.1/sub/1",
        "https://10.0.0.5/sub/1",
        "https://172.16.0.1/sub/1",
        "https://192.168.1.10/sub/1",
        "https://169.254.169.254/latest/meta-data/",
        "https://[::1]/sub/1",
        "https://[::ffff:127.0.0.1]/sub/1",
        "https://198.18.0.12/sub/1",  # literal IP in fake-ip range is still blocked
    ]
    for url in bad_endpoints:
        with pytest.raises(WebPushValidationError):
            validate_push_endpoint(url, settings=settings)

    # DNS resolving to private/metadata IP is blocked
    _mock_public_dns(monkeypatch, "169.254.169.254")
    with pytest.raises(WebPushValidationError):
        validate_push_endpoint("https://rebind.example.com/sub/1", settings=settings)

    # Domain resolving to configured Clash fake-IP (198.18.x.x) IS allowed
    _mock_public_dns(monkeypatch, "198.18.0.42")
    assert (
        validate_push_endpoint("https://web.push.apple.com/sub/1", settings=settings)
        == "https://web.push.apple.com/sub/1"
    )

    # Invalid keys rejected
    _, valid_p256dh, valid_auth, _ = _generate_ua_subscription_keys()
    assert validate_subscription_keys(valid_p256dh, valid_auth) == (valid_p256dh, valid_auth)
    with pytest.raises(WebPushValidationError):
        validate_subscription_keys(b64url_encode(b"\x04" + b"\x00" * 64), valid_auth)
    with pytest.raises(WebPushValidationError):
        validate_subscription_keys(b64url_encode(b"too-short"), valid_auth)
    with pytest.raises(WebPushValidationError):
        validate_subscription_keys(valid_p256dh, b64url_encode(b"short-auth"))


def test_push_http_api_lifecycle_ssrf_and_410_pruning(
    push_env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _mock_public_dns(monkeypatch, "17.57.145.10")
    SessionFactory = push_env["SessionFactory"]
    settings = push_env["settings"]
    user1 = push_env["user1"]
    user2 = push_env["user2"]
    workspace = push_env["workspace"]

    active_user = {"user": user1}

    def _override_db():
        with SessionFactory() as db:
            yield db

    def _override_settings():
        return settings

    def _override_workspace():
        u = active_user["user"]
        principal = Principal(
            user_id=u.id,
            username=u.username,
            tenant_id=u.tenant_id,
            session_id="auth-sess-1",
            display_name=u.display_name,
            is_system_admin=u.is_system_admin,
            must_change_password=False,
        )
        return WorkspaceContext(
            principal=principal,
            workspace=workspace,
            permissions=frozenset({"workspace.read", "workspace.write", "workspace.manage"}),
        )

    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_settings] = _override_settings
    app.dependency_overrides[workspace_context] = _override_workspace
    app.dependency_overrides[current_principal] = lambda: _override_workspace().principal

    try:
        client = TestClient(app)

        # 1. GET /api/v1/push/config
        cfg = client.get("/api/v1/push/config")
        assert cfg.status_code == 200
        cfg_data = cfg.json()
        assert cfg_data["enabled"] is True
        assert cfg_data["subscribed_count"] == 0
        assert isinstance(cfg_data["public_key"], str) and "=" not in cfg_data["public_key"]
        assert len(b64url_decode(cfg_data["public_key"])) == 65

        # 2. POST /api/v1/push/subscriptions — SSRF blocked
        ua_priv1, p256dh1, auth1, auth_secret1 = _generate_ua_subscription_keys()
        bad_resp = client.post(
            "/api/v1/push/subscriptions",
            json={
                "endpoint": "https://127.0.0.1/evil",
                "keys": {"p256dh": p256dh1, "auth": auth1},
            },
        )
        assert bad_resp.status_code == 400

        # 3. POST /api/v1/push/subscriptions — register & upsert
        ep1 = "https://web.push.apple.com/Qsub-active-1"
        sub1 = client.post(
            "/api/v1/push/subscriptions",
            json={
                "endpoint": ep1,
                "keys": {"p256dh": p256dh1, "auth": auth1},
                "device_label": "iPhone 16 Pro",
                "user_agent": "Mozilla/5.0 iPhone",
            },
        )
        assert sub1.status_code == 200
        sub1_data = sub1.json()
        assert sub1_data["ok"] is True
        assert sub1_data["subscribed_count"] == 1
        assert sub1_data["id"]

        # Upsert same endpoint keeps count == 1 and same row id
        sub1_upsert = client.post(
            "/api/v1/push/subscriptions",
            json={
                "endpoint": ep1,
                "keys": {"p256dh": p256dh1, "auth": auth1},
                "device_label": "iPhone 16 Pro Updated",
            },
        )
        assert sub1_upsert.status_code == 200
        assert sub1_upsert.json()["id"] == sub1_data["id"]
        assert sub1_upsert.json()["subscribed_count"] == 1

        # Add second endpoint that will return 410 Gone
        _, p256dh2, auth2, _ = _generate_ua_subscription_keys()
        ep2 = "https://web.push.apple.com/Qsub-expired-2"
        sub2 = client.post(
            "/api/v1/push/subscriptions",
            json={
                "endpoint": ep2,
                "keys": {"p256dh": p256dh2, "auth": auth2},
                "device_label": "Old iPad",
            },
        )
        assert sub2.status_code == 200
        assert sub2.json()["subscribed_count"] == 2

        # Register a subscription for user2 to ensure DELETE isolation
        active_user["user"] = user2
        _, p256dh_u2, auth_u2, _ = _generate_ua_subscription_keys()
        sub_u2 = client.post(
            "/api/v1/push/subscriptions",
            json={
                "endpoint": "https://web.push.apple.com/Qsub-user2",
                "keys": {"p256dh": p256dh_u2, "auth": auth_u2},
            },
        )
        assert sub_u2.status_code == 200
        active_user["user"] = user1

        # 4. POST /api/v1/push/test — mock httpx 201 for ep1 and 410 Gone for ep2
        captured_requests: list[dict[str, Any]] = []

        def _fake_post(self_client, url, *, content=None, headers=None, timeout=None):
            captured_requests.append({"url": url, "content": content, "headers": dict(headers or {})})
            if url == ep2:
                return httpx.Response(410, text="Gone", request=httpx.Request("POST", url))
            return httpx.Response(201, request=httpx.Request("POST", url))

        monkeypatch.setattr(httpx.Client, "post", _fake_post)

        test_resp = client.post("/api/v1/push/test")
        assert test_resp.status_code == 200
        assert test_resp.json() == {"ok": True, "sent": 1, "failed": 0, "removed": 1}

        # Verify ep1 payload decrypts cleanly with UA private key & has RFC 8292 headers
        ep1_req = next(r for r in captured_requests if r["url"] == ep1)
        assert ep1_req["headers"]["Content-Encoding"] == "aes128gcm"
        assert ep1_req["headers"]["Content-Type"] == "application/octet-stream"
        assert ep1_req["headers"]["TTL"] == "86400"
        assert ep1_req["headers"]["Authorization"].startswith("vapid t=")
        decrypted = _independent_decrypt_aes128gcm(ep1_req["content"], ua_priv1, auth_secret1)
        decoded_payload = json.loads(decrypted.decode("utf-8"))
        assert decoded_payload == {
            "title": "LearnGraph 通知已就绪",
            "body": "后台生成完成后将自动推送提醒，点击可直达对应对话。",
            "url": f"/w/{workspace.id}/chat/new",
            "tag": "learngraph-test",
        }

        # Confirm ep2 was pruned from DB while ep1 remains
        cfg_after = client.get("/api/v1/push/config")
        assert cfg_after.json()["subscribed_count"] == 1

        # 5. DELETE /api/v1/push/subscriptions (query param & JSON body & all)
        del_query = client.delete(f"/api/v1/push/subscriptions?endpoint={ep1}")
        assert del_query.status_code == 200
        assert del_query.json() == {"ok": True, "subscribed_count": 0}

        # Re-add two and delete one by JSON body, then remaining by {"all": true}
        ep3 = "https://web.push.apple.com/Qsub-3"
        ep4 = "https://web.push.apple.com/Qsub-4"
        for ep in (ep3, ep4):
            r = client.post(
                "/api/v1/push/subscriptions",
                json={"endpoint": ep, "keys": {"p256dh": p256dh1, "auth": auth1}},
            )
            assert r.status_code == 200

        del_body = client.request(
            "DELETE",
            "/api/v1/push/subscriptions",
            json={"endpoint": ep3, "all": False},
        )
        assert del_body.status_code == 200
        assert del_body.json() == {"ok": True, "subscribed_count": 1}

        del_all = client.request(
            "DELETE",
            "/api/v1/push/subscriptions",
            json={"all": True},
        )
        assert del_all.status_code == 200
        assert del_all.json() == {"ok": True, "subscribed_count": 0}

        # User2's subscription is completely untouched!
        active_user["user"] = user2
        assert client.get("/api/v1/push/config").json()["subscribed_count"] == 1

        # 6. Per-user subscription limit (20 max)
        active_user["user"] = user1
        for i in range(PUSH_MAX_SUBSCRIPTIONS_PER_USER):
            r = client.post(
                "/api/v1/push/subscriptions",
                json={
                    "endpoint": f"https://web.push.apple.com/Qlimit-{i}",
                    "keys": {"p256dh": p256dh1, "auth": auth1},
                },
            )
            assert r.status_code == 200
        over_limit = client.post(
            "/api/v1/push/subscriptions",
            json={
                "endpoint": "https://web.push.apple.com/Qlimit-overflow",
                "keys": {"p256dh": p256dh1, "auth": auth1},
            },
        )
        assert over_limit.status_code == 400
    finally:
        app.dependency_overrides.clear()


def test_chat_completion_triggers_async_push_when_detached_or_slow_and_never_breaks_stream(
    push_env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _mock_public_dns(monkeypatch, "17.57.145.10")
    SessionFactory = push_env["SessionFactory"]
    settings = push_env["settings"]
    user1 = push_env["user1"]
    workspace = push_env["workspace"]
    chat_session = push_env["chat_session"]

    ua_priv, p256dh, auth_b64, auth_secret = _generate_ua_subscription_keys()
    endpoint = "https://web.push.apple.com/Qchat-push-test"
    with SessionFactory() as db:
        db.add(
            PushSubscription(
                user_id=user1.id,
                workspace_id=workspace.id,
                endpoint=endpoint,
                p256dh=p256dh,
                auth=auth_b64,
            )
        )
        db.commit()

    delivered_event = threading.Event()
    delivered_bodies: list[dict[str, Any]] = []

    def _fake_post(self_client, url, *, content=None, headers=None, timeout=None):
        plaintext = _independent_decrypt_aes128gcm(content, ua_priv, auth_secret)
        delivered_bodies.append(json.loads(plaintext.decode("utf-8")))
        delivered_event.set()
        return httpx.Response(201, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx.Client, "post", _fake_post)

    # 1. Foreground fast turn (client_detached=False, elapsed < 15s) -> NO push
    with SessionFactory() as db:
        svc = ChatService(
            db,
            workspace.id,
            user1.id,
            _StubModelProvider(["快速回复内容"]),
            settings=settings,
        )
        svc.client_detached_probe = lambda: False
        chunks = list(
            svc.create_stream(
                chat_session.id,
                MessageCreateRequest(content="你好", agent_mode=False),
            )
        )
        assert any("message.completed" in c for c in chunks)
    assert not delivered_event.wait(timeout=0.3)
    assert delivered_bodies == []

    # 2. Detached turn (client_detached=True) -> triggers background push with session title
    with SessionFactory() as db:
        svc = ChatService(
            db,
            workspace.id,
            user1.id,
            _StubModelProvider(["**这是完整回复**"]),
            settings=settings,
        )
        svc.client_detached_probe = lambda: True
        chunks = list(
            svc.create_stream(
                chat_session.id,
                MessageCreateRequest(content="帮我总结微积分错题", agent_mode=False),
            )
        )
        assert any("message.completed" in c for c in chunks)

    assert delivered_event.wait(timeout=3.0), "Background Web Push was not dispatched"
    assert len(delivered_bodies) == 1
    assert delivered_bodies[0] == {
        "title": "LearnGraph · 回复已完成",
        "body": "《微积分错题整理》回复已就绪，点击查看",
        "url": f"/w/{workspace.id}/chat/{chat_session.id}",
        "tag": f"lg-chat-{chat_session.id}",
    }

    # 3. Verify _detached_sse_transport clears subscriber_active when client closes early
    subscriber_active = threading.Event()
    subscriber_active.set()
    worker_finished = threading.Event()
    observed_detached: list[bool] = []

    def _slow_producer():
        yield "event: first\ndata: {}\n\n"
        time.sleep(0.15)
        observed_detached.append(not subscriber_active.is_set())
        yield "event: done\ndata: {}\n\n"
        worker_finished.set()

    stream = _detached_sse_transport(
        _slow_producer,
        session_id=chat_session.id,
        thread_name="test-detached-push",
        subscriber_active=subscriber_active,
    )
    first_chunk = next(stream)  # ready comment
    assert first_chunk.startswith(":")
    second_chunk = next(stream)
    assert "first" in second_chunk
    stream.close()  # Simulate iPhone locking / closing SSE mid-generation
    assert worker_finished.wait(timeout=3.0)
    assert observed_detached == [True]

    # 4. Push network exception must NEVER propagate or break chat completion
    def _exploding_post(self_client, url, *, content=None, headers=None, timeout=None):
        raise httpx.ConnectTimeout("simulated timeout")

    monkeypatch.setattr(httpx.Client, "post", _exploding_post)
    with SessionFactory() as db:
        svc = ChatService(
            db,
            workspace.id,
            user1.id,
            _StubModelProvider(["即使推送超时也能正常完成"]),
            settings=settings,
        )
        svc.client_detached_probe = lambda: True
        chunks = list(
            svc.create_stream(
                chat_session.id,
                MessageCreateRequest(content="测试异常隔离", agent_mode=False),
            )
        )
        assert any("message.completed" in c for c in chunks)

    # 5. Long foreground turn (>= 15s) triggers push even with client_detached=False
    delivered_event.clear()
    delivered_bodies.clear()
    monkeypatch.setattr(httpx.Client, "post", _fake_post)
    thread = schedule_chat_completion_push(
        session_factory=SessionFactory,
        settings=settings,
        user_id=user1.id,
        workspace_id=workspace.id,
        session_id=chat_session.id,
        status="failed",
        session_title="",
        reply_text="",
        client_detached=False,
        elapsed_seconds=16.2,
    )
    assert thread is not None
    thread.join(timeout=3.0)
    assert delivered_event.is_set()
    assert delivered_bodies[0]["title"] == "LearnGraph · 生成中断"


def test_markdown_strip_and_payload_formatting_and_existing_db_migration(tmp_path: Path) -> None:
    snippet = strip_markdown_preview(
        "## 标题\n\n这是 **加粗** 和 `inline_code` 以及 [链接](https://example.com) 的内容！",
        max_chars=50,
    )
    assert "**" not in snippet
    assert "`" not in snippet
    assert "https://example.com" not in snippet
    assert "标题 这是 加粗 和 inline_code 以及 链接 的内容！" == snippet

    untitled_payload = build_chat_completion_payload(
        workspace_id="ws-1",
        session_id="sess-1",
        status="completed",
        session_title="新对话",
        reply_text="# 核心结论\n- **第一点**：测试纯文本摘要是否清爽",
    )
    assert untitled_payload["title"] == "LearnGraph · 回复已完成"
    assert untitled_payload["body"] == "核心结论 第一点：测试纯文本摘要是否清爽"
    assert untitled_payload["url"] == "/w/ws-1/chat/sess-1"
    assert untitled_payload["tag"] == "lg-chat-sess-1"

    # Existing SQLite DB without push_subscriptions gets table created smoothly via create_all
    legacy_db = tmp_path / "legacy.db"
    engine = create_engine(f"sqlite:///{legacy_db.as_posix()}")
    with engine.begin() as conn:
        conn.exec_driver_sql("CREATE TABLE legacy_marker (id TEXT PRIMARY KEY)")
    assert "push_subscriptions" not in inspect(engine).get_table_names()
    Base.metadata.create_all(bind=engine)
    assert "push_subscriptions" in inspect(engine).get_table_names()
    engine.dispose()


def test_web_host_environment_enables_web_push_and_passes_vapid_vars(tmp_path: Path) -> None:
    import importlib.util

    repo_root = Path(__file__).resolve().parents[2]
    spec = importlib.util.spec_from_file_location("web_host", repo_root / "scripts" / "web_host.py")
    assert spec is not None and spec.loader is not None
    web_host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(web_host)

    env = web_host.build_web_environment(
        tmp_path / "data",
        tmp_path / "dist",
        repo_root=repo_root,
        base_env={
            "LEARNGRAPH_VAPID_SUBJECT": "mailto:ops@example.com",
            "LEARNGRAPH_VAPID_PRIVATE_KEY": "custom-private",
        },
    )
    assert env["LEARNGRAPH_WEB_PUSH_ENABLED"] == "true"
    assert env["LEARNGRAPH_VAPID_SUBJECT"] == "mailto:ops@example.com"
    assert env["LEARNGRAPH_VAPID_PRIVATE_KEY"] == "custom-private"
