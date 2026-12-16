from __future__ import annotations

import ipaddress
import time
import threading
from collections import defaultdict, deque

from fastapi import Request

from app.core.errors import AppError


def _parse_valid_ip(raw: str | None) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    if not raw:
        return None
    candidate = raw.strip()
    if not candidate:
        return None
    # Strip optional IPv6 bracket notation or port suffix if a proxy added one.
    if candidate.startswith("[") and "]" in candidate:
        candidate = candidate[1 : candidate.index("]")]
    try:
        return ipaddress.ip_address(candidate)
    except ValueError:
        return None


def _is_trusted_local_proxy(host: str | None) -> bool:
    if not host:
        return False
    parsed = _parse_valid_ip(host)
    if parsed is None:
        return False
    if parsed.is_loopback:
        return True
    # IPv4-mapped IPv6 loopback (e.g. ::ffff:127.0.0.1)
    if isinstance(parsed, ipaddress.IPv6Address) and parsed.ipv4_mapped is not None:
        return parsed.ipv4_mapped.is_loopback
    return False


class SlidingWindowRateLimiter:
    """In-process sliding-window rate limiter keyed by client IP.

    Intended for anonymous auth endpoints (login/register/demo-login) where a
    per-account lockout is not enough: an attacker can otherwise lock out any
    account
     with 5 wrong passwords (15-minute DoS) or flood registrations.
    The limiter is in-memory and per-process; that is acceptable for the
    single-process desktop/self-hosted deployment this codebase targets, and
    a deployment behind multiple workers should move it to shared storage.
    """

    def __init__(self, max_requests: int, window_seconds: int) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            bucket = self._hits[key]
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if len(bucket) >= self.max_requests:
                return False
            bucket.append(now)
            # Opportunistic cleanup so a flood of distinct IPs cannot grow the
            # map without bound.
            if len(self._hits) > 10_000:
                for k in [k for k, b in self._hits.items() if not b or b[-1] < cutoff]:
                    del self._hits[k]
            return True


def client_ip(request: Request) -> str:
    peer_host = request.client.host if request.client else ""
    if _is_trusted_local_proxy(peer_host):
        cf_ip = _parse_valid_ip(request.headers.get("cf-connecting-ip"))
        if cf_ip is not None:
            return str(cf_ip)
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            for item in reversed(forwarded.split(",")):
                parsed = _parse_valid_ip(item)
                if parsed is None:
                    continue
                if parsed.is_loopback:
                    continue
                if isinstance(parsed, ipaddress.IPv6Address) and parsed.ipv4_mapped is not None and parsed.ipv4_mapped.is_loopback:
                    continue
                return str(parsed)
    return peer_host or "unknown"


def enforce_auth_rate_limit(request: Request, limiter: SlidingWindowRateLimiter) -> None:
    if not limiter.allow(client_ip(request)):
        raise AppError(
            429,
            "认证请求过于频繁。",
            "认证尝试次数过多，请稍后再试。",
        )
