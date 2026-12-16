"""Pure-Python RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push service.

Zero extra third-party push packages required — built directly on
``cryptography`` and ``httpx`` so Apple Web Push (iOS 16.4+ PWA), FCM, and
Mozilla Autopush work identically across desktop, Mac Studio, and open-source
deployments.
"""
from __future__ import annotations

import base64
import ipaddress
import json
import logging
import os
import re
import socket
import struct
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings, get_settings
from app.core.file_lock import InterProcessFileLock
from app.domain.push_models import PushSubscription

logger = logging.getLogger(__name__)

DEFAULT_VAPID_SUBJECT = "mailto:noreply@learngraph.local"
DEFAULT_PUSH_TTL_SECONDS = 86_400
DEFAULT_VAPID_EXP_SECONDS = 12 * 3_600
PUSH_HTTP_TIMEOUT_SECONDS = 8.0
PUSH_MAX_SUBSCRIPTIONS_PER_USER = 20
PUSH_LONG_GENERATION_THRESHOLD_SECONDS = 15.0
PUSH_MAX_ENDPOINT_LENGTH = 2048
PUSH_MAX_PAYLOAD_BYTES = 3072
PUSH_HARD_MAX_PAYLOAD_BYTES = 3900
AES128GCM_RECORD_SIZE = 4096

_VAPID_FILE_LOCK = threading.Lock()
_GENERIC_SESSION_TITLES = frozenset({
    "新对话",
    "new chat",
    "untitled",
    "untitled chat",
})


class WebPushError(RuntimeError):
    """Base error for Web Push operations."""


class WebPushValidationError(WebPushError):
    """Raised when a subscription endpoint or cryptographic key is invalid."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True, slots=True)
class VapidKeyPair:
    private_key: ec.EllipticCurvePrivateKey
    public_key_bytes: bytes
    public_key_b64: str
    private_key_b64: str


@dataclass(frozen=True, slots=True)
class PushDeliveryResult:
    delivered: bool
    gone: bool = False
    status_code: int | None = None
    error: str | None = None


@dataclass(frozen=True, slots=True)
class PushDispatchSummary:
    ok: bool
    sent: int
    failed: int
    removed: int
    errors: tuple[str, ...] = ()


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(value: str) -> bytes:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("Empty base64url value")
    if not re.fullmatch(r"[A-Za-z0-9_-]+=*", cleaned):
        raise ValueError("Invalid base64url characters")
    padding = "=" * ((4 - len(cleaned) % 4) % 4)
    return base64.urlsafe_b64decode(cleaned + padding)


def _private_key_to_pair(private_key: ec.EllipticCurvePrivateKey) -> VapidKeyPair:
    if not isinstance(private_key.curve, ec.SECP256R1):
        raise WebPushError("VAPID private key must use P-256 (secp256r1)")
    pub_bytes = private_key.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    if len(pub_bytes) != 65 or pub_bytes[0] != 0x04:
        raise WebPushError("VAPID public key must be a 65-byte uncompressed P-256 point")
    priv_int = private_key.private_numbers().private_value
    priv_bytes = priv_int.to_bytes(32, "big")
    return VapidKeyPair(
        private_key=private_key,
        public_key_bytes=pub_bytes,
        public_key_b64=b64url_encode(pub_bytes),
        private_key_b64=b64url_encode(priv_bytes),
    )


def _load_private_key_material(raw_value: str) -> VapidKeyPair:
    cleaned = raw_value.strip()
    if not cleaned:
        raise WebPushError("VAPID private key is empty")
    if cleaned.startswith("-----BEGIN"):
        loaded = serialization.load_pem_private_key(cleaned.encode("utf-8"), password=None)
        if not isinstance(loaded, ec.EllipticCurvePrivateKey):
            raise WebPushError("VAPID PEM key is not an EC private key")
        return _private_key_to_pair(loaded)
    try:
        raw_bytes = b64url_decode(cleaned)
    except ValueError as exc:
        raise WebPushError("VAPID private key is not valid base64url or PEM") from exc
    if len(raw_bytes) != 32:
        raise WebPushError("Raw VAPID private key must decode to 32 bytes")
    priv_value = int.from_bytes(raw_bytes, "big")
    if priv_value <= 0:
        raise WebPushError("Invalid VAPID private key scalar")
    private_key = ec.derive_private_key(priv_value, ec.SECP256R1())
    return _private_key_to_pair(private_key)


def vapid_keys_path(settings: Settings | None = None) -> Path:
    effective = settings or get_settings()
    data_dir = effective.storage_root.expanduser().resolve().parent
    return data_dir / "vapid_keys.json"


def _write_json_0600_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f"{path.name}.{os.getpid()}-{threading.get_ident()}.tmp")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    fd = os.open(str(tmp_path), flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        if os.name != "nt":
            os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
        if os.name != "nt":
            os.chmod(path, 0o600)
            dir_fd = os.open(str(path.parent), os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def _read_persisted_vapid_keys(path: Path) -> VapidKeyPair | None:
    if not path.is_file():
        return None
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise WebPushError("Persisted vapid_keys.json is malformed")
    private_b64 = str(raw.get("private_key") or "").strip()
    public_b64 = str(raw.get("public_key") or "").strip()
    pair = _load_private_key_material(private_b64)
    if public_b64 and b64url_encode(b64url_decode(public_b64)) != pair.public_key_b64:
        raise WebPushError("Persisted vapid_keys.json public_key does not match private_key")
    if os.name != "nt":
        try:
            mode = path.stat().st_mode & 0o777
            if mode != 0o600:
                os.chmod(path, 0o600)
        except OSError:
            pass
    return pair


def load_or_create_vapid_keys(settings: Settings | None = None) -> VapidKeyPair:
    """Return configured VAPID keys or atomically persist a generated pair in <data_dir>/vapid_keys.json."""
    effective = settings or get_settings()
    env_private = (effective.vapid_private_key or "").strip()
    env_public = (effective.vapid_public_key or "").strip()
    if env_private:
        pair = _load_private_key_material(env_private)
        if env_public:
            try:
                normalized_pub = b64url_encode(b64url_decode(env_public))
            except ValueError as exc:
                raise WebPushError("LEARNGRAPH_VAPID_PUBLIC_KEY is invalid base64url") from exc
            if normalized_pub != pair.public_key_b64:
                raise WebPushError("LEARNGRAPH_VAPID_PUBLIC_KEY does not match LEARNGRAPH_VAPID_PRIVATE_KEY")
        return pair

    key_path = vapid_keys_path(effective)
    lock_path = key_path.with_suffix(".lock")
    with _VAPID_FILE_LOCK:
        with InterProcessFileLock(lock_path):
            existing = _read_persisted_vapid_keys(key_path)
            if existing is not None:
                return existing
            generated = _private_key_to_pair(ec.generate_private_key(ec.SECP256R1()))
            _write_json_0600_atomic(
                key_path,
                {
                    "algorithm": "ES256",
                    "curve": "P-256",
                    "public_key": generated.public_key_b64,
                    "private_key": generated.private_key_b64,
                    "created_at": datetime.now(timezone.utc).isoformat(),
                },
            )
            return generated


def _extract_subject_host(subject: str) -> str:
    lowered = subject.strip()
    if lowered.lower().startswith("mailto:"):
        address = lowered[len("mailto:") :].strip()
        if "@" in address:
            return address.rsplit("@", 1)[1].casefold().rstrip(".")
        return address.casefold().rstrip(".")
    parsed = urlparse(lowered)
    return (parsed.hostname or "").casefold().rstrip(".")


def _is_local_vapid_subject(subject: str) -> bool:
    host = _extract_subject_host(subject)
    return bool(
        host in {"localhost", "127.0.0.1", "::1"}
        or host.endswith(".local")
        or host.endswith(".localhost")
    )


def effective_vapid_subject(settings: Settings | None = None) -> str:
    effective = settings or get_settings()
    subject = (effective.vapid_subject or "").strip()
    if not subject.startswith(("mailto:", "https://")):
        subject = DEFAULT_VAPID_SUBJECT
    if _is_local_vapid_subject(subject):
        logger.warning(
            "VAPID subject %r uses a local/loopback domain; Apple Web Push (APNs) will reject "
            ".local/localhost subjects with HTTP 403 BadJwtToken. Set LEARNGRAPH_VAPID_SUBJECT "
            "to a public https:// origin or a valid mailto: address.",
            subject,
        )
    return subject


def _configured_fake_ip_networks(
    settings: Settings | None = None,
) -> list[ipaddress.IPv4Network | ipaddress.IPv6Network]:
    raw = (settings or get_settings()).ssrf_fake_ip_ranges
    if not raw:
        return []
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for item in raw.split(","):
        candidate = item.strip()
        if not candidate:
            continue
        try:
            networks.append(ipaddress.ip_network(candidate, strict=False))
        except ValueError:
            continue
    return networks


def _unwrap_ip(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def _is_forbidden_ip(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
    *,
    fake_ip_networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network],
    allow_fake_ip: bool,
) -> bool:
    unwrapped = _unwrap_ip(address)
    if allow_fake_ip and any(
        unwrapped.version == network.version and unwrapped in network
        for network in fake_ip_networks
    ):
        return False
    return bool(
        unwrapped.is_private
        or unwrapped.is_loopback
        or unwrapped.is_link_local
        or unwrapped.is_multicast
        or unwrapped.is_reserved
        or unwrapped.is_unspecified
    )


def validate_push_endpoint(
    endpoint: str,
    *,
    settings: Settings | None = None,
) -> str:
    """Validate a Web Push endpoint URL with strict HTTPS + SSRF protections."""
    cleaned = (endpoint or "").strip()
    if not cleaned:
        raise WebPushValidationError("invalid_push_endpoint", "Push endpoint URL is required")
    if len(cleaned) > PUSH_MAX_ENDPOINT_LENGTH:
        raise WebPushValidationError("invalid_push_endpoint", "Push endpoint URL is too long")
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() != "https" or not parsed.hostname:
        raise WebPushValidationError(
            "invalid_push_endpoint",
            "Push endpoint must be a valid https:// URL",
        )
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise WebPushValidationError(
            "invalid_push_endpoint",
            "Push endpoint URL must not contain userinfo",
        )
    try:
        port = parsed.port
    except ValueError as exc:
        raise WebPushValidationError(
            "invalid_push_endpoint",
            "Push endpoint URL has an invalid port",
        ) from exc
    if port is not None and not 1 <= port <= 65535:
        raise WebPushValidationError(
            "invalid_push_endpoint",
            "Push endpoint URL has an invalid port",
        )

    hostname = parsed.hostname.casefold().rstrip(".")
    if (
        not hostname
        or hostname == "localhost"
        or hostname.endswith(".localhost")
        or hostname.endswith(".local")
        or hostname.endswith(".internal")
    ):
        raise WebPushValidationError(
            "unsafe_push_endpoint",
            "Loopback, local, and internal push endpoints are blocked",
        )

    fake_ip_networks = _configured_fake_ip_networks(settings)
    try:
        literal_ip = ipaddress.ip_address(hostname)
    except ValueError:
        literal_ip = None

    if literal_ip is not None:
        if _is_forbidden_ip(
            literal_ip,
            fake_ip_networks=fake_ip_networks,
            allow_fake_ip=False,
        ):
            raise WebPushValidationError(
                "unsafe_push_endpoint",
                "Private, loopback, link-local, metadata, or reserved IP endpoints are blocked",
            )
        return cleaned

    try:
        addrinfos = socket.getaddrinfo(
            hostname,
            port or 443,
            family=socket.AF_UNSPEC,
            type=socket.SOCK_STREAM,
        )
        addresses = list({ipaddress.ip_address(info[4][0]) for info in addrinfos})
    except OSError as exc:
        raise WebPushValidationError(
            "unsafe_push_endpoint",
            "Push endpoint host could not be resolved safely",
        ) from exc

    if not addresses or any(
        _is_forbidden_ip(
            address,
            fake_ip_networks=fake_ip_networks,
            allow_fake_ip=True,
        )
        for address in addresses
    ):
        raise WebPushValidationError(
            "unsafe_push_endpoint",
            "Private, loopback, link-local, metadata, or reserved push endpoints are blocked",
        )

    return cleaned


def validate_subscription_keys(p256dh: str, auth: str) -> tuple[str, str]:
    """Validate and normalize Web Push subscription keys (65B P-256 point + 16B auth)."""
    try:
        p256dh_bytes = b64url_decode(p256dh)
    except ValueError as exc:
        raise WebPushValidationError(
            "invalid_push_keys",
            "Subscription p256dh key must be valid base64url",
        ) from exc
    if len(p256dh_bytes) != 65 or p256dh_bytes[0] != 0x04:
        raise WebPushValidationError(
            "invalid_push_keys",
            "Subscription p256dh key must be a 65-byte uncompressed P-256 point",
        )
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh_bytes)
    except ValueError as exc:
        raise WebPushValidationError(
            "invalid_push_keys",
            "Subscription p256dh key is not a valid P-256 curve point",
        ) from exc

    try:
        auth_bytes = b64url_decode(auth)
    except ValueError as exc:
        raise WebPushValidationError(
            "invalid_push_keys",
            "Subscription auth secret must be valid base64url",
        ) from exc
    if len(auth_bytes) != 16:
        raise WebPushValidationError(
            "invalid_push_keys",
            "Subscription auth secret must decode to 16 bytes",
        )

    return b64url_encode(p256dh_bytes), b64url_encode(auth_bytes)


def extract_origin(endpoint: str) -> str:
    parsed = urlparse(endpoint)
    scheme = parsed.scheme.lower()
    host = parsed.hostname or ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = parsed.port
    if port is None or (scheme == "https" and port == 443) or (scheme == "http" and port == 80):
        return f"{scheme}://{host}"
    return f"{scheme}://{host}:{port}"


def build_vapid_jwt(
    endpoint: str,
    vapid: VapidKeyPair,
    *,
    subject: str = DEFAULT_VAPID_SUBJECT,
    exp_seconds: int = DEFAULT_VAPID_EXP_SECONDS,
    now: int | None = None,
) -> str:
    """Sign an RFC 8292 VAPID ES256 JWT for the push service origin."""
    issued_at = int(time.time()) if now is None else int(now)
    header = {"typ": "JWT", "alg": "ES256"}
    claims = {
        "aud": extract_origin(endpoint),
        "exp": issued_at + int(exp_seconds),
        "sub": subject,
    }
    header_b64 = b64url_encode(
        json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    )
    claims_b64 = b64url_encode(
        json.dumps(claims, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    )
    signing_input = f"{header_b64}.{claims_b64}".encode("ascii")
    der_signature = vapid.private_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der_signature)
    raw_signature = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"{header_b64}.{claims_b64}.{b64url_encode(raw_signature)}"


def build_vapid_headers(
    endpoint: str,
    vapid: VapidKeyPair,
    *,
    subject: str = DEFAULT_VAPID_SUBJECT,
    ttl: int = DEFAULT_PUSH_TTL_SECONDS,
    urgency: str = "normal",
    exp_seconds: int = DEFAULT_VAPID_EXP_SECONDS,
    now: int | None = None,
) -> dict[str, str]:
    token = build_vapid_jwt(
        endpoint,
        vapid,
        subject=subject,
        exp_seconds=exp_seconds,
        now=now,
    )
    return {
        "Authorization": f"vapid t={token}, k={vapid.public_key_b64}",
        "TTL": str(int(ttl)),
        "Urgency": urgency,
    }


def encrypt_aes128gcm(
    plaintext: bytes,
    p256dh_b64: str,
    auth_b64: str,
    *,
    record_size: int = AES128GCM_RECORD_SIZE,
    _ephemeral_private_key: ec.EllipticCurvePrivateKey | None = None,
    _salt: bytes | None = None,
) -> bytes:
    """Encrypt Web Push payload per RFC 8291 (aes128gcm content coding)."""
    ua_pub_bytes = b64url_decode(p256dh_b64)
    auth_secret = b64url_decode(auth_b64)
    if len(ua_pub_bytes) != 65 or ua_pub_bytes[0] != 0x04:
        raise WebPushValidationError("invalid_push_keys", "Invalid p256dh public key length")
    if len(auth_secret) != 16:
        raise WebPushValidationError("invalid_push_keys", "Invalid auth secret length")
    if len(plaintext) + 1 + 16 > record_size:
        raise WebPushError("Web Push payload exceeds single aes128gcm record size")

    ua_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub_bytes)
    as_priv = _ephemeral_private_key or ec.generate_private_key(ec.SECP256R1())
    as_pub_bytes = as_priv.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    salt = os.urandom(16) if _salt is None else _salt
    if len(salt) != 16:
        raise WebPushError("aes128gcm salt must be 16 bytes")

    ecdh_secret = as_priv.exchange(ec.ECDH(), ua_pub)
    # RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
    key_info = b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes
    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_secret,
        info=key_info,
    ).derive(ecdh_secret)

    # RFC 8291 §3.4: CEK (16B) & NONCE (12B) derived with random 16-byte content salt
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

    # RFC 8188 §2: final record ends with delimiter byte 0x02
    padded = plaintext + b"\x02"
    ciphertext = AESGCM(cek).encrypt(nonce, padded, b"")

    # RFC 8188 §2.1 / RFC 8291 §4 header: salt(16) || rs(4 BE) || idlen(1=65) || as_pub(65)
    header = salt + struct.pack("!IB", record_size, len(as_pub_bytes)) + as_pub_bytes
    return header + ciphertext


def _dump_notification_payload(normalized: dict[str, Any]) -> bytes:
    return json.dumps(normalized, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _shrink_payload_text_field(
    normalized: dict[str, Any],
    field: str,
    target_bytes: int,
) -> bytes:
    """Strictly shrink a string field via binary search until UTF-8 JSON <= target_bytes."""
    raw = _dump_notification_payload(normalized)
    if len(raw) <= target_bytes or field not in normalized:
        return raw
    text = str(normalized.get(field) or "")
    if not text:
        return raw
    normalized[field] = ""
    empty_raw = _dump_notification_payload(normalized)
    if len(empty_raw) >= target_bytes:
        return empty_raw
    lo, hi = 0, len(text) - 1
    best_text = ""
    best_raw = empty_raw
    while lo <= hi:
        mid = (lo + hi) // 2
        candidate = f"{text[:mid]}…" if mid > 0 else ""
        normalized[field] = candidate
        candidate_raw = _dump_notification_payload(normalized)
        if len(candidate_raw) <= target_bytes:
            best_text = candidate
            best_raw = candidate_raw
            lo = mid + 1
        else:
            hi = mid - 1
    normalized[field] = best_text
    return best_raw


def _encode_notification_payload(payload: dict[str, Any]) -> bytes:
    """Encode notification JSON with guaranteed termination and <= 3900B hard cap.

    Apple Web Push enforces a 4096-byte ciphertext ceiling; keeping plaintext
    <= 3900 bytes reserves >= 196 bytes for the 86-byte RFC 8291 header,
    1-byte record delimiter, and 16-byte AES-GCM authentication tag.
    """
    normalized = dict(payload)
    raw = _dump_notification_payload(normalized)
    if len(raw) <= PUSH_MAX_PAYLOAD_BYTES:
        return raw

    # First pass: trim body then title towards the comfortable soft target (3072B).
    raw = _shrink_payload_text_field(normalized, "body", PUSH_MAX_PAYLOAD_BYTES)
    if len(raw) <= PUSH_MAX_PAYLOAD_BYTES:
        return raw
    raw = _shrink_payload_text_field(normalized, "title", PUSH_MAX_PAYLOAD_BYTES)
    if len(raw) <= PUSH_HARD_MAX_PAYLOAD_BYTES:
        return raw

    # Hard-cap fallback (<= 3900B): strip non-essential keys, shrink tag, then fallback url.
    core_keys = ("title", "body", "url", "tag")
    normalized = {key: normalized[key] for key in core_keys if key in normalized}
    raw = _dump_notification_payload(normalized)
    if len(raw) <= PUSH_HARD_MAX_PAYLOAD_BYTES:
        return raw

    raw = _shrink_payload_text_field(normalized, "tag", PUSH_HARD_MAX_PAYLOAD_BYTES)
    if len(raw) <= PUSH_HARD_MAX_PAYLOAD_BYTES:
        return raw

    if "url" in normalized:
        normalized["url"] = "/"
        raw = _dump_notification_payload(normalized)
        if len(raw) <= PUSH_HARD_MAX_PAYLOAD_BYTES:
            return raw

    raw = _shrink_payload_text_field(normalized, "body", PUSH_HARD_MAX_PAYLOAD_BYTES)
    raw = _shrink_payload_text_field(normalized, "title", PUSH_HARD_MAX_PAYLOAD_BYTES)
    return raw


_URL_REDACT_RE = re.compile(r"https?://\S+", re.IGNORECASE)
_AUTH_TOKEN_REDACT_RE = re.compile(
    r"(?:vapid\s+[^\s,;]+|bearer\s+\S+|(?:t|k)=[A-Za-z0-9_.-]{16,})",
    re.IGNORECASE,
)
_LONG_SECRET_REDACT_RE = re.compile(r"[A-Za-z0-9_-]{40,}")


def _redact_push_detail(text: str, *, max_len: int = 120) -> str:
    cleaned = (text or "").replace("\r", " ").replace("\n", " ").strip()
    if not cleaned:
        return ""
    cleaned = _URL_REDACT_RE.sub("[redacted-url]", cleaned)
    cleaned = _AUTH_TOKEN_REDACT_RE.sub("[redacted-token]", cleaned)
    cleaned = _LONG_SECRET_REDACT_RE.sub("[redacted]", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:max_len]


def _sanitize_push_http_error(status_code: int, response_text: str | None) -> str:
    raw = (response_text or "").strip()
    reason = ""
    if raw:
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError):
            parsed = None
        if isinstance(parsed, dict):
            for key in ("reason", "error", "message", "title"):
                candidate = parsed.get(key)
                if isinstance(candidate, str) and candidate.strip():
                    reason = candidate.strip()
                    break
        if not reason:
            reason = raw.splitlines()[0].strip()
    safe_reason = _redact_push_detail(reason, max_len=120)
    return f"HTTP {status_code}: {safe_reason}" if safe_reason else f"HTTP {status_code}"


def _sanitize_push_exception(exc: Exception) -> str:
    safe_msg = _redact_push_detail(str(exc), max_len=120)
    if safe_msg:
        return f"{type(exc).__name__}: {safe_msg}"
    return type(exc).__name__


def send_web_push(
    subscription: PushSubscription,
    payload: dict[str, Any],
    *,
    settings: Settings | None = None,
    vapid: VapidKeyPair | None = None,
    client: httpx.Client | None = None,
    ttl: int = DEFAULT_PUSH_TTL_SECONDS,
    urgency: str = "normal",
) -> PushDeliveryResult:
    """Encrypt and POST one Web Push notification. Never raises."""
    effective = settings or get_settings()
    endpoint_host = (urlparse(getattr(subscription, "endpoint", "") or "").hostname or "unknown").casefold()
    try:
        endpoint = validate_push_endpoint(subscription.endpoint, settings=effective)
        endpoint_host = (urlparse(endpoint).hostname or endpoint_host).casefold()
        key_pair = vapid or load_or_create_vapid_keys(effective)
        plaintext = _encode_notification_payload(payload)
        body = encrypt_aes128gcm(plaintext, subscription.p256dh, subscription.auth)
        headers = {
            **build_vapid_headers(
                endpoint,
                key_pair,
                subject=effective_vapid_subject(effective),
                ttl=ttl,
                urgency=urgency,
            ),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
        }
        if client is not None:
            response = client.post(
                endpoint,
                content=body,
                headers=headers,
                timeout=PUSH_HTTP_TIMEOUT_SECONDS,
            )
        else:
            with httpx.Client(
                timeout=PUSH_HTTP_TIMEOUT_SECONDS,
                follow_redirects=False,
            ) as owned_client:
                response = owned_client.post(endpoint, content=body, headers=headers)

        if 200 <= response.status_code < 300:
            return PushDeliveryResult(delivered=True, status_code=response.status_code)
        err = _sanitize_push_http_error(response.status_code, response.text)
        logger.warning(
            "Web Push non-2xx response from host=%s: %s",
            endpoint_host,
            err,
        )
        if response.status_code in (404, 410):
            return PushDeliveryResult(
                delivered=False,
                gone=True,
                status_code=response.status_code,
                error=err,
            )
        return PushDeliveryResult(
            delivered=False,
            gone=False,
            status_code=response.status_code,
            error=err,
        )
    except Exception as exc:
        err = _sanitize_push_exception(exc)
        logger.warning(
            "Web Push delivery failed for host=%s: %s",
            endpoint_host,
            err,
        )
        return PushDeliveryResult(
            delivered=False,
            gone=False,
            error=err,
        )


def count_user_workspace_subscriptions(
    db: Session,
    *,
    user_id: str,
    workspace_id: str,
) -> int:
    return int(
        db.scalar(
            select(func.count(PushSubscription.id)).where(
                PushSubscription.user_id == user_id,
                PushSubscription.workspace_id == workspace_id,
            )
        )
        or 0
    )


def is_endpoint_subscribed(
    db: Session,
    *,
    user_id: str,
    workspace_id: str,
    endpoint: str | None,
) -> bool:
    cleaned = (endpoint or "").strip()
    if not cleaned:
        return False
    return (
        db.scalar(
            select(PushSubscription.id)
            .where(
                PushSubscription.user_id == user_id,
                PushSubscription.workspace_id == workspace_id,
                PushSubscription.endpoint == cleaned,
            )
            .limit(1)
        )
        is not None
    )


def upsert_push_subscription(
    db: Session,
    *,
    user_id: str,
    workspace_id: str,
    endpoint: str,
    p256dh: str,
    auth: str,
    device_label: str | None = None,
    user_agent: str | None = None,
    settings: Settings | None = None,
) -> tuple[PushSubscription, int]:
    validated_endpoint = validate_push_endpoint(endpoint, settings=settings)
    normalized_p256dh, normalized_auth = validate_subscription_keys(p256dh, auth)
    clean_label = (device_label or "").strip()[:120] or None
    clean_ua = (user_agent or "").strip()[:512] or None

    existing = db.scalar(
        select(PushSubscription).where(
            PushSubscription.user_id == user_id,
            PushSubscription.workspace_id == workspace_id,
            PushSubscription.endpoint == validated_endpoint,
        )
    )
    now = datetime.now(timezone.utc)
    if existing is not None:
        existing.p256dh = normalized_p256dh
        existing.auth = normalized_auth
        if clean_label is not None:
            existing.device_label = clean_label
        if clean_ua is not None:
            existing.user_agent = clean_ua
        existing.last_error = None
        existing.updated_at = now
        db.commit()
        db.refresh(existing)
        return existing, count_user_workspace_subscriptions(
            db, user_id=user_id, workspace_id=workspace_id
        )

    total_for_user = int(
        db.scalar(
            select(func.count(PushSubscription.id)).where(
                PushSubscription.user_id == user_id,
            )
        )
        or 0
    )
    if total_for_user >= PUSH_MAX_SUBSCRIPTIONS_PER_USER:
        raise WebPushValidationError(
            "push_subscription_limit_exceeded",
            f"Maximum of {PUSH_MAX_SUBSCRIPTIONS_PER_USER} push subscriptions per user reached",
        )

    record = PushSubscription(
        user_id=user_id,
        workspace_id=workspace_id,
        endpoint=validated_endpoint,
        p256dh=normalized_p256dh,
        auth=normalized_auth,
        device_label=clean_label,
        user_agent=clean_ua,
        created_at=now,
        updated_at=now,
    )
    db.add(record)
    db.commit()
    db.refresh(record)
    return record, count_user_workspace_subscriptions(
        db, user_id=user_id, workspace_id=workspace_id
    )


def delete_push_subscriptions(
    db: Session,
    *,
    user_id: str,
    workspace_id: str,
    endpoint: str | None = None,
    delete_all: bool = False,
) -> int:
    stmt = delete(PushSubscription).where(
        PushSubscription.user_id == user_id,
        PushSubscription.workspace_id == workspace_id,
    )
    if not delete_all:
        cleaned = (endpoint or "").strip()
        if not cleaned:
            return count_user_workspace_subscriptions(
                db, user_id=user_id, workspace_id=workspace_id
            )
        stmt = stmt.where(PushSubscription.endpoint == cleaned)
    db.execute(stmt)
    db.commit()
    return count_user_workspace_subscriptions(
        db, user_id=user_id, workspace_id=workspace_id
    )


def send_push_to_user_workspace(
    db: Session,
    *,
    user_id: str,
    workspace_id: str,
    payload: dict[str, Any],
    settings: Settings | None = None,
    client: httpx.Client | None = None,
) -> PushDispatchSummary:
    effective = settings or get_settings()
    if not effective.web_push_enabled:
        return PushDispatchSummary(ok=False, sent=0, failed=0, removed=0)

    subscriptions = list(
        db.scalars(
            select(PushSubscription).where(
                PushSubscription.user_id == user_id,
                PushSubscription.workspace_id == workspace_id,
            )
        ).all()
    )
    if not subscriptions:
        return PushDispatchSummary(ok=False, sent=0, failed=0, removed=0)

    try:
        vapid = load_or_create_vapid_keys(effective)
    except Exception:
        logger.warning("Failed to load VAPID keys for Web Push dispatch", exc_info=True)
        return PushDispatchSummary(
            ok=False,
            sent=0,
            failed=len(subscriptions),
            removed=0,
            errors=("VAPID key initialization failed",),
        )

    sent = 0
    failed = 0
    removed = 0
    errors: list[str] = []
    seen_errors: set[str] = set()
    now = datetime.now(timezone.utc)

    owned_client: httpx.Client | None = None
    active_client = client
    if active_client is None:
        owned_client = httpx.Client(
            timeout=PUSH_HTTP_TIMEOUT_SECONDS,
            follow_redirects=False,
        )
        active_client = owned_client

    try:
        for sub in subscriptions:
            result = send_web_push(
                sub,
                payload,
                settings=effective,
                vapid=vapid,
                client=active_client,
            )
            if result.delivered:
                sent += 1
                sub.last_sent_at = now
                sub.last_error = None
            elif result.gone:
                removed += 1
                db.delete(sub)
            else:
                failed += 1
                err_msg = (result.error or "delivery_failed")[:512]
                sub.last_error = err_msg
                if err_msg not in seen_errors:
                    seen_errors.add(err_msg)
                    errors.append(err_msg)
        try:
            db.commit()
        except Exception:
            db.rollback()
            logger.debug("Failed to persist Web Push delivery telemetry", exc_info=True)
    finally:
        if owned_client is not None:
            owned_client.close()

    return PushDispatchSummary(
        ok=sent > 0,
        sent=sent,
        failed=failed,
        removed=removed,
        errors=tuple(errors),
    )


def strip_markdown_preview(text: str, *, max_chars: int = 50) -> str:
    """Convert Markdown reply text into a clean plain-text lock-screen snippet."""
    if not text:
        return ""
    cleaned = text
    # Strip fenced code markers while preserving concise text inside if any
    cleaned = re.sub(r"```[^\n]*\n?", " ", cleaned)
    # Markdown images ![alt](url) -> alt
    cleaned = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", cleaned)
    # Markdown links [label](url) -> label
    cleaned = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", cleaned)
    # Inline code `code` -> code
    cleaned = re.sub(r"`([^`]+)`", r"\1", cleaned)
    # Headings, blockquotes, list bullets
    cleaned = re.sub(r"(?m)^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)", "", cleaned)
    # Emphasis / strikethrough markers and stray backticks (preserve intra-word underscores like snake_case)
    cleaned = re.sub(r"[*~`]+", "", cleaned)
    cleaned = re.sub(r"(?<!\w)_+|_+(?!\w)", "", cleaned)
    # Simple HTML tags
    cleaned = re.sub(r"<[^>]+>", "", cleaned)
    # Collapse whitespace
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) <= max_chars:
        return cleaned
    return cleaned[:max_chars].rstrip()


def build_chat_completion_payload(
    *,
    workspace_id: str,
    session_id: str,
    status: str,
    session_title: str | None = None,
    reply_text: str | None = None,
) -> dict[str, str]:
    is_failed = status != "completed"
    title = "LearnGraph · 生成中断" if is_failed else "LearnGraph · 回复已完成"
    clean_session_title = (session_title or "").strip()
    has_meaningful_title = bool(
        clean_session_title
        and clean_session_title.casefold() not in _GENERIC_SESSION_TITLES
    )

    if has_meaningful_title:
        short_title = clean_session_title[:36]
        body = (
            f"《{short_title}》生成中断，点击查看或重试"
            if is_failed
            else f"《{short_title}》回复已就绪，点击查看"
        )
    else:
        preview = strip_markdown_preview(reply_text or "", max_chars=50)
        if preview:
            body = preview
        elif is_failed:
            body = "回复生成中断，点击查看或重试"
        else:
            body = "回复已就绪，点击查看"

    return {
        "title": title,
        "body": body,
        "url": f"/w/{workspace_id}/chat/{session_id}",
        "tag": f"lg-chat-{session_id}",
    }


def schedule_chat_completion_push(
    *,
    session_factory: sessionmaker,
    settings: Settings | None,
    user_id: str,
    workspace_id: str,
    session_id: str,
    status: str,
    session_title: str | None = None,
    reply_text: str | None = None,
    client_detached: bool = False,
    elapsed_seconds: float = 0.0,
) -> threading.Thread | None:
    """Trigger background Web Push notification only when the client is detached.

    iOS WebKit requires Service Workers to display a visible notification for
    every push event, so foreground sessions actively watching the SSE stream
    must never be interrupted even on long generations.

    Never raises and never blocks the caller's SSE / DB / ACP lifecycle.
    """
    try:
        effective = settings or get_settings()
        if not effective.web_push_enabled:
            return None
        if status not in {"completed", "failed"}:
            return None
        if not client_detached:
            return None
        if not user_id or not workspace_id or not session_id:
            return None

        payload = build_chat_completion_payload(
            workspace_id=workspace_id,
            session_id=session_id,
            status=status,
            session_title=session_title,
            reply_text=reply_text,
        )

        def _worker() -> None:
            try:
                with session_factory() as push_db:
                    send_push_to_user_workspace(
                        push_db,
                        user_id=user_id,
                        workspace_id=workspace_id,
                        payload=payload,
                        settings=effective,
                    )
            except Exception:
                logger.debug(
                    "Background Web Push notification worker failed for session %s",
                    session_id,
                    exc_info=True,
                )

        thread = threading.Thread(
            target=_worker,
            name=f"learngraph-webpush-{session_id[:8]}",
            daemon=True,
        )
        thread.start()
        return thread
    except Exception:
        logger.debug(
            "Failed to schedule Web Push notification for session %s",
            session_id,
            exc_info=True,
        )
        return None
