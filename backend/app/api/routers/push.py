"""Web Push (RFC 8291 / RFC 8292) subscription & test notification API."""
from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Body, Query, Request
from pydantic import BaseModel, Field

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.core.errors import AppError
from app.services.web_push import (
    WebPushValidationError,
    count_user_workspace_subscriptions,
    delete_push_subscriptions,
    is_endpoint_subscribed,
    load_or_create_vapid_keys,
    send_push_to_user_workspace,
    upsert_push_subscription,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/push", tags=["push"])


class PushConfigResponse(BaseModel):
    enabled: bool
    public_key: str | None = None
    subscribed_count: int
    current_endpoint_subscribed: bool = False


class PushSubscriptionKeys(BaseModel):
    p256dh: str = Field(min_length=1, max_length=256)
    auth: str = Field(min_length=1, max_length=128)


class PushSubscriptionCreateRequest(BaseModel):
    endpoint: str = Field(min_length=1, max_length=2048)
    keys: PushSubscriptionKeys
    device_label: str | None = Field(default=None, max_length=120)
    user_agent: str | None = Field(default=None, max_length=512)


class PushSubscriptionCreateResponse(BaseModel):
    ok: bool = True
    id: str
    subscribed_count: int


class PushSubscriptionDeleteRequest(BaseModel):
    endpoint: str | None = Field(default=None, max_length=2048)
    all: bool = False


class PushSubscriptionDeleteResponse(BaseModel):
    ok: bool = True
    subscribed_count: int


class PushTestResponse(BaseModel):
    ok: bool
    sent: int
    failed: int
    removed: int
    errors: list[str] = Field(default_factory=list)


@router.get("/config", response_model=PushConfigResponse)
def get_push_config(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    endpoint: Annotated[str | None, Query(max_length=2048)] = None,
) -> PushConfigResponse:
    subscribed_count = count_user_workspace_subscriptions(
        db,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
    )
    current_endpoint_subscribed = is_endpoint_subscribed(
        db,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
        endpoint=endpoint,
    )
    if not settings.web_push_enabled:
        return PushConfigResponse(
            enabled=False,
            public_key=None,
            subscribed_count=subscribed_count,
            current_endpoint_subscribed=current_endpoint_subscribed,
        )
    try:
        vapid = load_or_create_vapid_keys(settings)
    except Exception:
        logger.warning("Web Push VAPID key initialization failed", exc_info=True)
        return PushConfigResponse(
            enabled=False,
            public_key=None,
            subscribed_count=subscribed_count,
            current_endpoint_subscribed=current_endpoint_subscribed,
        )
    return PushConfigResponse(
        enabled=True,
        public_key=vapid.public_key_b64,
        subscribed_count=subscribed_count,
        current_endpoint_subscribed=current_endpoint_subscribed,
    )


@router.post("/subscriptions", response_model=PushSubscriptionCreateResponse)
def create_push_subscription(
    request: Request,
    payload: PushSubscriptionCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> PushSubscriptionCreateResponse:
    if not settings.web_push_enabled:
        raise AppError(503, "web_push_disabled", "Web Push notifications are disabled")
    try:
        record, subscribed_count = upsert_push_subscription(
            db,
            user_id=context.principal.user_id,
            workspace_id=context.workspace_id,
            endpoint=payload.endpoint,
            p256dh=payload.keys.p256dh,
            auth=payload.keys.auth,
            device_label=payload.device_label,
            user_agent=payload.user_agent or request.headers.get("user-agent"),
            settings=settings,
        )
    except WebPushValidationError as exc:
        raise AppError(400, exc.code, exc.message) from exc
    return PushSubscriptionCreateResponse(
        ok=True,
        id=record.id,
        subscribed_count=subscribed_count,
    )


@router.delete("/subscriptions", response_model=PushSubscriptionDeleteResponse)
def delete_push_subscription(
    db: DB,
    context: CurrentWorkspace,
    endpoint: Annotated[str | None, Query(max_length=2048)] = None,
    all_subscriptions: Annotated[bool, Query(alias="all")] = False,
    payload: PushSubscriptionDeleteRequest | None = Body(default=None),
) -> PushSubscriptionDeleteResponse:
    target_endpoint = endpoint or (payload.endpoint if payload is not None else None)
    delete_all = bool(all_subscriptions or (payload.all if payload is not None else False))
    remaining = delete_push_subscriptions(
        db,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
        endpoint=target_endpoint,
        delete_all=delete_all,
    )
    return PushSubscriptionDeleteResponse(ok=True, subscribed_count=remaining)


@router.post("/test", response_model=PushTestResponse)
def send_test_push(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> PushTestResponse:
    if not settings.web_push_enabled:
        raise AppError(503, "web_push_disabled", "Web Push notifications are disabled")
    summary = send_push_to_user_workspace(
        db,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
        payload={
            "title": "LearnGraph 通知已就绪",
            "body": "后台生成完成后将自动推送提醒，点击可直达对应对话。",
            "url": f"/w/{context.workspace_id}/chat/new",
            "tag": "learngraph-test",
        },
        settings=settings,
    )
    return PushTestResponse(
        ok=summary.ok,
        sent=summary.sent,
        failed=summary.failed,
        removed=summary.removed,
        errors=list(summary.errors),
    )
