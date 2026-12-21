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

# Consumable products → import credits granted per purchase. Product ids
# must match App Store Connect / Play Console exactly when Eric creates
# them; unknown consumables fall back to 1 credit and log a warning.
IMPORT_PACK_CREDITS = {
    "import_pack_5": 5,
    "import_pack_10": 10,
}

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


def billing_enforced() -> bool:
    """Master switch: until BILLING_ENFORCE=1 is set on the backend, every
    gate below is a no-op and the app behaves exactly as it does today."""
    return os.environ.get("BILLING_ENFORCE", "") == "1"


FREE_LIFETIME_IMPORTS = 1  # the one taster import a free account gets


async def check_import_allowance(db, user_id: str) -> dict:
    """May this user run a plan extraction? Returns
    {allowed, reason, plan, remainingCredits}. Never raises.

    pro -> unlimited; free -> FREE_LIFETIME_IMPORTS lifetime, then purchased
    import credits (one credit per Build-Plan RUN — there is no extraction
    cache, so a re-run costs the business the same as a new file)."""
    if not billing_enforced():
        return {"allowed": True, "reason": "billing_off", "plan": "free", "remainingCredits": None}
    doc = await db.entitlements.find_one({"userId": user_id})
    status = _entitlement_status(doc)
    if status["plan"] == "pro":
        return {"allowed": True, "reason": "pro", "plan": "pro", "remainingCredits": None}
    used = int((doc or {}).get("importsUsed") or 0)
    credits = int((doc or {}).get("importCredits") or 0)
    if used < FREE_LIFETIME_IMPORTS:
        return {"allowed": True, "reason": "free_allowance", "plan": "free", "remainingCredits": credits}
    if credits > 0:
        return {"allowed": True, "reason": "credit", "plan": "free", "remainingCredits": credits}
    return {"allowed": False, "reason": "no_allowance", "plan": "free", "remainingCredits": 0}


async def consume_import_allowance(db, user_id: str) -> None:
    """Record one extraction run AFTER it succeeded: free allowance first,
    then a purchased credit. No-op while billing is off or for pro users."""
    if not billing_enforced():
        return
    doc = await db.entitlements.find_one({"userId": user_id})
    if _entitlement_status(doc)["plan"] == "pro":
        return
    used = int((doc or {}).get("importsUsed") or 0)
    if used < FREE_LIFETIME_IMPORTS:
        await db.entitlements.update_one(
            {"userId": user_id}, {"$inc": {"importsUsed": 1}}, upsert=True)
    else:
        await db.entitlements.update_one(
            {"userId": user_id, "importCredits": {"$gt": 0}},
            {"$inc": {"importCredits": -1}})


async def require_pro(db, user_id: str, feature: str) -> None:
    """Raise 402 when billing is enforced and the user isn't pro."""
    if not billing_enforced():
        return
    doc = await db.entitlements.find_one({"userId": user_id})
    if _entitlement_status(doc)["plan"] != "pro":
        raise HTTPException(status_code=402, detail=f"{feature} is a Pro feature.")


@billing_router.get("/billing/entitlement")
async def get_entitlement(userId: str = Depends(get_current_user)):
    from server import db  # local import — avoids circular at module load
    doc = await db.entitlements.find_one({"userId": userId})
    out = _entitlement_status(doc)
    # The client shows locks/paywalls only while the backend enforces them,
    # so flipping BILLING_ENFORCE turns the paid tier on app-wide at once.
    out["enforced"] = billing_enforced()
    out["importCredits"] = int((doc or {}).get("importCredits") or 0)
    out["importsUsed"] = int((doc or {}).get("importsUsed") or 0)
    return out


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
            # Consumable (an import bundle): credit it, don't flip plan.
            product_id = str(event.get("product_id") or "")
            credits = IMPORT_PACK_CREDITS.get(product_id)
            if credits is None:
                logger.warning(f"[Billing] unknown consumable product_id={product_id!r} — crediting 1")
                credits = 1
            await db.entitlements.update_one(
                {"userId": user_id},
                {"$set": update, "$inc": {"importCredits": credits}},
                upsert=True,
            )
            return {"ok": True, "applied": "import_credit", "credits": credits}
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
