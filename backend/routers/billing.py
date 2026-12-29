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


# Eric's decision (Dec 23): the free tier gets NO AI imports — free users see
# the built-in look-only sample instead, and taste real AI via the $0.99
# first week. Free-tier AI spend is therefore exactly $0.
FREE_LIFETIME_IMPORTS = 0

# $0.99 first MONTH (Apple doesn't allow a paid 1-week intro on a monthly
# subscription): the intro period gets a small, self-funding taste of
# everything. Both limits are env-tunable.
INTRO_IMPORT_LIMIT_DEFAULT = 2      # total during the intro month
# 15/day for the month-long $0.99 intro (Eric left the pick to us, Dec 23):
# a month at 30/day could cost up to ~$25 of chat per heavy user; 15/day
# halves the worst case (~$12) while staying far above typical use of a few
# messages a day. Override any time with INTRO_CHAT_DAILY_LIMIT in .env.
INTRO_CHAT_DAILY_DEFAULT = 15       # coach messages per day during the intro month


def intro_budget_exempt() -> bool:
    """Eric (Dec 23): launch with intro ($0.99 first-month) users NOT paused by
    the $30 non-payer cap — their own limits (imports, daily chat) bound the
    cost, and each purchase nets ~$0.84 into the meter anyway. Their spend is
    still METERED for visibility; only the pause is skipped. Set
    INTRO_BUDGET_EXEMPT=0 to put them back under the cap without new code.
    Free (never-paid) users stay under the cap either way."""
    return (os.environ.get("INTRO_BUDGET_EXEMPT", "1").strip() or "1") != "0"


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "").strip() or default)
    except ValueError:
        return default


def intro_import_limit() -> int:
    return _env_int("INTRO_IMPORT_LIMIT", INTRO_IMPORT_LIMIT_DEFAULT)


def _is_intro(doc: Optional[dict]) -> bool:
    """True while the subscription is in its introductory period ($0.99 first
    week, or a store trial). RevenueCat's webhook reports period_type."""
    return str((doc or {}).get("periodType") or "").upper() in ("TRIAL", "INTRO")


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


NONPAYER_AI_BUDGET_DEFAULT = 30.0  # Eric's hard cap (Dec 23): $30/month


def nonpayer_ai_budget_usd() -> float:
    """Hard monthly ceiling on AI spend by accounts not paying full price
    (free users and $0.99 intro weeks), NET of what intro users paid. "0"
    turns the guard off; any other number overrides the $30 default."""
    raw = os.environ.get("NONPAYER_AI_BUDGET_USD", "").strip()
    if not raw:
        return NONPAYER_AI_BUDGET_DEFAULT
    try:
        return max(0.0, float(raw))
    except ValueError:
        return NONPAYER_AI_BUDGET_DEFAULT


async def nonpayer_budget_exceeded(db) -> bool:
    """Applies only while billing is enforced. The meter already nets out
    intro payments (credit_nonpayer_payment), so ~30 paying first-week users
    can't trip the cap on their own."""
    if not billing_enforced():
        return False
    budget = nonpayer_ai_budget_usd()
    if budget <= 0:
        return False
    try:
        meter = await db.billing_meters.find_one({"month": _month_key()})
        return float((meter or {}).get("nonPayerAiCostUsd") or 0) >= budget
    except Exception:
        return False  # fail open


async def record_nonpayer_cost(db, cost_usd: float) -> None:
    """Add a non-full-price account's real AI cost to the month's meter."""
    try:
        await db.billing_meters.update_one(
            {"month": _month_key()},
            {"$inc": {"nonPayerAiCostUsd": float(cost_usd or 0), "nonPayerAiCalls": 1}},
            upsert=True,
        )
    except Exception as e:
        logger.warning(f"[Billing] non-payer meter write failed: {e}")


async def credit_nonpayer_payment(db, net_usd: float) -> None:
    """Subtract an intro-week payment (net of Apple/Google) from the meter,
    so intro users' own money funds their AI before the cap counts it."""
    try:
        await db.billing_meters.update_one(
            {"month": _month_key()},
            {"$inc": {"nonPayerAiCostUsd": -abs(float(net_usd or 0))}},
            upsert=True,
        )
    except Exception as e:
        logger.warning(f"[Billing] intro-payment credit failed: {e}")


async def meter_ai_call_cost(db, user_id: Optional[str], cost_usd: float) -> None:
    """Called by the LLM client after every logged call: if the user isn't a
    full-price subscriber, their cost counts against the non-payer budget.
    Never raises."""
    if not billing_enforced() or not user_id or not cost_usd:
        return
    try:
        doc = await db.entitlements.find_one({"userId": user_id})
        status = _entitlement_status(doc)
        if status["plan"] != "pro" or _is_intro(doc):
            await record_nonpayer_cost(db, cost_usd)
    except Exception:
        pass


async def check_import_allowance(db, user_id: str) -> dict:
    """May this user run a plan extraction? Returns
    {allowed, reason, plan, remainingCredits}. Never raises.

    full-price pro -> PRO_MONTHLY_IMPORTS/month (8), then credits; intro
    week ($0.99) -> INTRO_IMPORT_LIMIT total (2), then credits, both under
    the non-payer budget; free -> purchased credits only (the free taste is
    the built-in sample, which costs no AI). One credit per Build-Plan RUN."""
    if not billing_enforced():
        return {"allowed": True, "reason": "billing_off", "plan": "free", "remainingCredits": None}
    doc = await db.entitlements.find_one({"userId": user_id})
    status = _entitlement_status(doc)
    credits = int((doc or {}).get("importCredits") or 0)
    if status["plan"] == "pro":
        if _is_intro(doc):
            used = int((doc or {}).get("introImportsUsed") or 0)
            if used < intro_import_limit() and (intro_budget_exempt() or not await nonpayer_budget_exceeded(db)):
                return {"allowed": True, "reason": "intro_allowance", "plan": "pro",
                        "remainingCredits": intro_import_limit() - used}
            if credits > 0:
                return {"allowed": True, "reason": "credit", "plan": "pro", "remainingCredits": credits}
            reason = ("budget_paused" if not intro_budget_exempt() and await nonpayer_budget_exceeded(db)
                      else "no_allowance")
            return {"allowed": False, "reason": reason, "plan": "pro", "remainingCredits": 0}
        limit = pro_monthly_import_limit()
        if limit is None:
            return {"allowed": True, "reason": "pro", "plan": "pro", "remainingCredits": None}
        used = _pro_imports_used_this_month(doc)
        if used < limit:
            return {"allowed": True, "reason": "pro_monthly", "plan": "pro",
                    "remainingCredits": limit - used}
        if credits > 0:
            return {"allowed": True, "reason": "credit", "plan": "pro", "remainingCredits": credits}
        return {"allowed": False, "reason": "no_allowance", "plan": "pro", "remainingCredits": 0}
    used = int((doc or {}).get("importsUsed") or 0)
    if used < FREE_LIFETIME_IMPORTS:  # 0 today; kept so the taster can return
        if credits > 0:
            return {"allowed": True, "reason": "credit", "plan": "free", "remainingCredits": credits}
        if not await nonpayer_budget_exceeded(db):
            return {"allowed": True, "reason": "free_allowance", "plan": "free", "remainingCredits": credits}
        return {"allowed": False, "reason": "budget_paused", "plan": "free", "remainingCredits": 0}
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
        if _is_intro(doc):
            if int((doc or {}).get("introImportsUsed") or 0) < intro_import_limit():
                await db.entitlements.update_one(
                    {"userId": user_id}, {"$inc": {"introImportsUsed": 1}}, upsert=True)
            else:
                await db.entitlements.update_one(
                    {"userId": user_id, "importCredits": {"$gt": 0}},
                    {"$inc": {"importCredits": -1}})
            return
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
        # Intro month ($0.99): smaller daily cap. The global non-payer budget
        # pauses intro chat only when the exemption is off (INTRO_BUDGET_EXEMPT=0)
        # — its message never blames the user.
        doc = await db.entitlements.find_one({"userId": user_id})
        if _is_intro(doc):
            daily_limit = _env_int("INTRO_CHAT_DAILY_LIMIT", INTRO_CHAT_DAILY_DEFAULT)
            if not intro_budget_exempt() and await nonpayer_budget_exceeded(db):
                raise HTTPException(status_code=429, detail=(
                    "The coach is at capacity this month — it resets on the 1st. "
                    "Your training and logging keep working as normal."))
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
    out["intro"] = _is_intro(doc)
    out["introImportLimit"] = intro_import_limit()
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
            product_id = str(event.get("product_id") or "")
            store = str(event.get("store") or "").upper()
            period_type_nr = str(event.get("period_type") or "").upper()
            # A granted (promotional) entitlement — RevenueCat dashboard or
            # API "Grant entitlement" — arrives as NON_RENEWING_PURCHASE with
            # store and period_type PROMOTIONAL and product_id rc_promo_*
            # (per RevenueCat's customer-profile docs). That is Pro access,
            # not an import pack. Its end arrives as a normal EXPIRATION.
            if store == "PROMOTIONAL" or period_type_nr == "PROMOTIONAL" or product_id.startswith("rc_promo"):
                update["status"] = "pro"
                update["expiresAtMs"] = event.get("expiration_at_ms")
                update["periodType"] = "PROMOTIONAL"
                await db.entitlements.update_one({"userId": user_id}, {"$set": update}, upsert=True)
                return {"ok": True, "applied": "pro_promotional"}
            # Consumable (an import bundle): credit it, don't flip plan.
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
        # TRIAL/INTRO marks the $0.99 first month (smaller limits); any later
        # event with a NORMAL period converts them to full price.
        period_type = str(event.get("period_type") or "NORMAL").upper()
        update["periodType"] = period_type
        await db.entitlements.update_one({"userId": user_id}, {"$set": update}, upsert=True)
        if event_type == "INITIAL_PURCHASE" and period_type in ("TRIAL", "INTRO"):
            # Net what the intro week paid (Apple/Google keep 15%) against the
            # non-payer AI budget, so paying first-weekers can't trip the cap.
            try:
                price = float(event.get("price") or 0)
            except (TypeError, ValueError):
                price = 0.0
            # A $0 store trial credits nothing; a paid intro nets ~85%.
            if price > 0:
                await credit_nonpayer_payment(db, round(price * 0.85, 4))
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
