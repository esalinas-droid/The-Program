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


PRO_MONTHLY_IMPORTS_DEFAULT = 8  # Eric's decision (Dec 22): 8/month, no rollover


def pro_monthly_import_limit() -> Optional[int]:
    """Pro plan's monthly import allowance. Default 8 (decided); override
    with the PRO_MONTHLY_IMPORTS env var — any positive number changes the
    allowance, "0" means unlimited. No app update needed to change it."""
    raw = os.environ.get("PRO_MONTHLY_IMPORTS", "").strip()
    if not raw:
        return PRO_MONTHLY_IMPORTS_DEFAULT
    try:
        n = int(raw)
        return n if n > 0 else None
    except ValueError:
        return PRO_MONTHLY_IMPORTS_DEFAULT


def _month_key() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).strftime("%Y-%m")


def _pro_imports_used_this_month(doc: Optional[dict]) -> int:
    if not doc or doc.get("proImportsMonth") != _month_key():
        return 0  # a new month resets the meter
    return int(doc.get("proImportsUsed") or 0)


async def allow_background_ai(db, user_id: str) -> bool:
    """Background AI (post-workout insight, coach memory notes, weekly
    review) is Pro-only once billing is enforced: free accounts skip it
    SILENTLY — no error, no paywall nag, tracking unchanged. This is what
    makes a large free base unable to run up a monthly AI bill."""
    if not billing_enforced():
        return True
    try:
        doc = await db.entitlements.find_one({"userId": user_id})
        return _entitlement_status(doc)["plan"] == "pro"
    except Exception as e:  # fail open — a lookup hiccup must not kill features
        logger.warning(f"[Billing] background-AI gate failed open for user={user_id}: {e}")
        return True


def free_ai_budget_usd() -> float:
    """Global monthly budget for free-tier AI spend (the free lifetime
    imports). 0/unset = guard off. When the month's free-import cost passes
    it, new free imports pause until the 1st; Pro and purchased credits are
    never affected."""
    try:
        return max(0.0, float(os.environ.get("FREE_TIER_AI_BUDGET_USD", "").strip() or 0))
    except ValueError:
        return 0.0


async def free_budget_exceeded(db) -> bool:
    budget = free_ai_budget_usd()
    if budget <= 0:
        return False
    try:
        meter = await db.billing_meters.find_one({"month": _month_key()})
        return float((meter or {}).get("freeImportCostUsd") or 0) >= budget
    except Exception:
        return False  # fail open


async def record_free_import_cost(db, cost_usd: float) -> None:
    """Called after a free-allowance extraction, with its real cost."""
    try:
        await db.billing_meters.update_one(
            {"month": _month_key()},
            {"$inc": {"freeImportCostUsd": float(cost_usd or 0), "freeImportCount": 1}},
            upsert=True,
        )
    except Exception as e:
        logger.warning(f"[Billing] free-import meter write failed: {e}")


async def check_import_allowance(db, user_id: str) -> dict:
    """May this user run a plan extraction? Returns
    {allowed, reason, plan, remainingCredits}. Never raises.

    pro -> unlimited (or PRO_MONTHLY_IMPORTS per month when set, then
    purchased credits); free -> FREE_LIFETIME_IMPORTS lifetime, then
    purchased import credits. One credit per Build-Plan RUN."""
    if not billing_enforced():
        return {"allowed": True, "reason": "billing_off", "plan": "free", "remainingCredits": None}
    doc = await db.entitlements.find_one({"userId": user_id})
    status = _entitlement_status(doc)
    if status["plan"] == "pro":
        limit = pro_monthly_import_limit()
        if limit is None:
            return {"allowed": True, "reason": "pro", "plan": "pro", "remainingCredits": None}
        used = _pro_imports_used_this_month(doc)
        if used < limit:
            return {"allowed": True, "reason": "pro_monthly", "plan": "pro",
                    "remainingCredits": limit - used}
        credits = int((doc or {}).get("importCredits") or 0)
        if credits > 0:
            return {"allowed": True, "reason": "credit", "plan": "pro", "remainingCredits": credits}
        return {"allowed": False, "reason": "no_allowance", "plan": "pro", "remainingCredits": 0}
    used = int((doc or {}).get("importsUsed") or 0)
    credits = int((doc or {}).get("importCredits") or 0)
    if used < FREE_LIFETIME_IMPORTS:
        if await free_budget_exceeded(db):
            if credits > 0:  # purchased credits always work
                return {"allowed": True, "reason": "credit", "plan": "free", "remainingCredits": credits}
            return {"allowed": False, "reason": "free_budget_paused", "plan": "free", "remainingCredits": 0}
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
        limit = pro_monthly_import_limit()
        if limit is None:
            return
        if _pro_imports_used_this_month(doc) < limit:
            # Within the monthly allowance: count it (with month rollover).
            await db.entitlements.update_one(
                {"userId": user_id},
                {"$set": {"proImportsMonth": _month_key(),
                          "proImportsUsed": _pro_imports_used_this_month(doc) + 1}},
                upsert=True)
        else:
            await db.entitlements.update_one(
                {"userId": user_id, "importCredits": {"$gt": 0}},
                {"$inc": {"importCredits": -1}})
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


# Fair-use chat caps. The daily cap is the user-visible brake; the monthly
# ceiling is what bounds the worst-case AI bill per subscriber. Both are env
# settings so they can be tuned from real llm_calls data without a deploy.
def _chat_caps() -> tuple:
    def _env_int(name: str, default: int) -> int:
        try:
            return int(os.environ.get(name, "").strip() or default)
        except ValueError:
            return default
    return _env_int("CHAT_DAILY_LIMIT", 100), _env_int("CHAT_MONTHLY_LIMIT", 600)


async def check_chat_cap(db, user_id: str) -> None:
    """Raise 429 when billing is enforced and the user has hit the fair-use
    chat cap. Counts real logged calls (llm_calls, feature=coach_chat), so
    there is no separate counter to drift. Fails open on any error — a
    counting hiccup must never block chat."""
    if not billing_enforced():
        return
    try:
        from datetime import datetime, timezone
        now = datetime.now(timezone.utc)
        daily_limit, monthly_limit = _chat_caps()
        month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).isoformat()
        day_start = now.replace(hour=0, minute=0, second=0, microsecond=0).isoformat()
        monthly = await db.llm_calls.count_documents(
            {"userId": user_id, "feature": "coach_chat", "createdAt": {"$gte": month_start}})
        if monthly >= monthly_limit:
            raise HTTPException(status_code=429, detail=(
                "You've reached this month's coach chat limit. It resets on the 1st."))
        daily = await db.llm_calls.count_documents(
            {"userId": user_id, "feature": "coach_chat", "createdAt": {"$gte": day_start}})
        if daily >= daily_limit:
            raise HTTPException(status_code=429, detail=(
                "That's today's coach chat limit — rest up, I'm back tomorrow."))
    except HTTPException:
        raise
    except Exception as e:
        logger.warning(f"[Billing] chat cap check failed open for user={user_id}: {e}")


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
    # Meter for the UI: how many imports this account can run right now
    # (None = unlimited), so limits are visible up front, never a surprise.
    allowance = await check_import_allowance(db, userId)
    out["importsRemaining"] = allowance.get("remainingCredits")
    out["importsAllowed"] = allowance.get("allowed")
    out["importReason"] = allowance.get("reason")
    limit = pro_monthly_import_limit()
    out["proMonthlyImportLimit"] = limit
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
