"""Billing: entitlements + RevenueCat webhook.

The app's paid tier ("pro") is tracked server-side in the `entitlements`
collection so backend AI features can gate on it. RevenueCat is the source
of truth: its webhook posts every subscription event here, and the client
reads GET /billing/entitlement.

The webhook is authenticated by a shared secret: set the same value in
RevenueCat's webhook "Authorization header" field and in the
REVENUECAT_WEBHOOK_SECRET environment variable.
"""

import logging
import os
import time
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request

from middleware import get_current_user

logger = logging.getLogger(__name__)

billing_router = APIRouter()

# RevenueCat event types that grant / keep the entitlement active.
_ACTIVATING_EVENTS = {
    "INITIAL_PURCHASE",
    "RENEWAL",
    "UNCANCELLATION",
    "PRODUCT_CHANGE",
    "NON_RENEWING_PURCHASE",  # consumables (e.g. import bundles) — handled below
    "TRANSFER",
}
# Events that end it.
_DEACTIVATING_EVENTS = {"EXPIRATION"}
# Events acknowledged without changing the entitlement: CANCELLATION only
# turns auto-renew off (access runs to expiration), BILLING_ISSUE starts the
# store's grace period, TEST is RevenueCat's dashboard test button.
_NOOP_EVENTS = {"CANCELLATION", "BILLING_ISSUE", "TEST", "SUBSCRIPTION_PAUSED", "SUBSCRIPTION_EXTENDED"}


def _now_ms() -> int:
    return int(time.time() * 1000)


def _entitlement_status(doc: Optional[dict]) -> dict:
    """Resolve a stored entitlement doc to what the client should see.

    Lazy expiry: a missed EXPIRATION webhook must not leave someone pro
    forever, so an expiresAtMs in the past reads as free.
    """
    if not doc or doc.get("status") != "pro":
        return {"plan": "free", "expiresAt": None}
    expires_ms = doc.get("expiresAtMs")
    if isinstance(expires_ms, (int, float)) and expires_ms > 0 and expires_ms < _now_ms():
        return {"plan": "free", "expiresAt": None}
    expires_iso = None
    if isinstance(expires_ms, (int, float)) and expires_ms > 0:
        from datetime import datetime, timezone
        expires_iso = datetime.fromtimestamp(expires_ms / 1000, tz=timezone.utc).isoformat()
    return {"plan": "pro", "expiresAt": expires_iso}


@billing_router.get("/billing/entitlement")
async def get_entitlement(userId: str = Depends(get_current_user)):
    from server import db  # local import — avoids circular at module load
    doc = await db.entitlements.find_one({"userId": userId})
    return _entitlement_status(doc)


@billing_router.post("/billing/revenuecat/webhook")
async def revenuecat_webhook(request: Request, authorization: Optional[str] = Header(None)):
    secret = os.environ.get("REVENUECAT_WEBHOOK_SECRET", "")
    if not secret:
        # Not configured yet — refuse rather than accept unauthenticated writes.
        raise HTTPException(status_code=503, detail="Billing webhook not configured")
    if (authorization or "") != secret:
        raise HTTPException(status_code=401, detail="Bad webhook authorization")

    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON")
    event = (body or {}).get("event") or {}
    event_type = str(event.get("type") or "").upper()
    user_id = event.get("app_user_id") or ""
    # RevenueCat anonymous ids ($RCAnonymousID:...) can't be mapped to a user;
    # the app always configures the SDK with our own userId, so skip them.
    if not user_id or user_id.startswith("$RCAnonymousID"):
        return {"ok": True, "skipped": "no app_user_id"}

    from server import db  # local import — avoids circular at module load

    update = {
        "lastEventType": event_type,
        "productId": event.get("product_id"),
        "store": event.get("store"),
        "environment": event.get("environment"),
        "updatedAtMs": _now_ms(),
    }

    if event_type in _ACTIVATING_EVENTS:
        if event_type == "NON_RENEWING_PURCHASE":
            # Consumable (e.g. an import bundle): credit it, don't flip plan.
            await db.entitlements.update_one(
                {"userId": user_id},
                {"$set": update, "$inc": {"importCredits": 1}},
                upsert=True,
            )
            return {"ok": True, "applied": "import_credit"}
        update["status"] = "pro"
        update["expiresAtMs"] = event.get("expiration_at_ms")
        await db.entitlements.update_one({"userId": user_id}, {"$set": update}, upsert=True)
        return {"ok": True, "applied": "pro"}

    if event_type in _DEACTIVATING_EVENTS:
        update["status"] = "free"
        update["expiresAtMs"] = None
        await db.entitlements.update_one({"userId": user_id}, {"$set": update}, upsert=True)
        return {"ok": True, "applied": "free"}

    # No-op and unknown events: record that we saw them, change nothing else.
    await db.entitlements.update_one({"userId": user_id}, {"$set": update}, upsert=True)
    logger.info(f"[Billing] webhook {event_type} for user={user_id}: no entitlement change")
    return {"ok": True, "applied": "none"}
