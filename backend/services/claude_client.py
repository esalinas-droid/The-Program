"""
Direct Anthropic API client — the ONE place all Claude calls go through.

Replaces the emergentintegrations proxy (EMERGENT_LLM_KEY) for Claude calls.
Requires ANTHROPIC_API_KEY in the environment.

To change the model everywhere (e.g. when Anthropic retires one), set the
CLAUDE_MODEL env var or edit DEFAULT_MODEL below — nothing else to touch.
"""

import os
from typing import Dict, List, Optional

import anthropic

DEFAULT_MODEL = "claude-sonnet-5-5"

# Cheaper model for low-stakes background jobs (post-session insight sentences,
# coach memory notes, weekly review JSON). Headline features — coach chat and
# document extraction — stay on the main model. Set CLAUDE_LIGHT_MODEL="" to
# send everything to the main model again (instant rollback, no deploy).
DEFAULT_LIGHT_MODEL = "claude-haiku-5-5"


def get_model() -> str:
    return os.environ.get("CLAUDE_MODEL", "").strip() or DEFAULT_MODEL


def get_light_model() -> str:
    env = os.environ.get("CLAUDE_LIGHT_MODEL")
    if env is not None:  # set-but-empty means "no light model"
        return env.strip() or get_model()
    return DEFAULT_LIGHT_MODEL


_client: Optional[anthropic.AsyncAnthropic] = None


class ClaudeNotConfigured(RuntimeError):
    """ANTHROPIC_API_KEY is missing: a deployment problem, not a transient one."""


class ClaudeTruncated(RuntimeError):
    """The response hit max_tokens, so the output is incomplete. For JSON
    consumers that means unparseable output — and retrying the same input
    truncates identically, so this must not surface as a 'try again' error."""


def is_configured() -> bool:
    """Whether ANTHROPIC_API_KEY is set. Reported (as a boolean) by /api/health."""
    return bool(os.environ.get("ANTHROPIC_API_KEY"))


def _get_client() -> anthropic.AsyncAnthropic:
    global _client
    if _client is None:
        if not is_configured():
            raise ClaudeNotConfigured("ANTHROPIC_API_KEY env var not set")
        _client = anthropic.AsyncAnthropic()
    return _client


FRIENDLY_LLM_ERROR = (
    "The AI service is temporarily unavailable — please try again in a minute."
)

NOT_CONFIGURED_ERROR = (
    "The AI service is not configured on the server. "
    "Please contact support — retrying will not help."
)

TRUNCATED_ERROR = (
    "That content is too long to process in one go — "
    "please split it into smaller parts and try each separately."
)


def friendly_llm_error(exc: Exception) -> str:
    """User-facing message for a failed Claude call.

    A missing API key fails every retry until an operator fixes the deployment,
    so it must not be disguised as the transient 'try again in a minute' error
    (that disguise is how the Dec 2026 missing-key outage went undiagnosed).
    """
    if isinstance(exc, ClaudeNotConfigured):
        return NOT_CONFIGURED_ERROR
    if isinstance(exc, ClaudeTruncated):
        return TRUNCATED_ERROR
    return FRIENDLY_LLM_ERROR


# $/1M tokens per model family (Sonnet matches plan_extractor._approx_cost;
# Haiku is an estimate — real spend comes from the provider bill either way,
# and llm_calls logs tokens so costs can be recomputed at true prices).
_MODEL_PRICES = {
    "sonnet": (3.0, 15.0),
    "haiku": (1.0, 5.0),
    "opus": (15.0, 75.0),
}
_DEFAULT_PRICES = (3.0, 15.0)


def _prices_for(model: str):
    for family, prices in _MODEL_PRICES.items():
        if family in model:
            return prices
    return _DEFAULT_PRICES


async def _log_llm_call(feature: str, user_id: Optional[str], usage, latency_s: float, model: str) -> None:
    """Record real token usage + cost in Mongo `llm_calls` so pricing can use
    measured numbers (imports already log to llm_extractions; this covers
    coach chat, insights, summaries and the rest). Never raises and never
    blocks a reply on failure — logging must not break the feature."""
    try:
        in_tok = int(getattr(usage, "input_tokens", 0) or 0)
        out_tok = int(getattr(usage, "output_tokens", 0) or 0)
        in_price, out_price = _prices_for(model)
        cost = round((in_tok * in_price + out_tok * out_price) / 1_000_000, 6)
        from datetime import datetime, timezone
        import server  # lazy — server imports this module at startup
        await server.db.llm_calls.insert_one({
            "feature": feature,
            "userId": user_id,
            "inputTokens": in_tok,
            "outputTokens": out_tok,
            "approx_cost_usd": cost,
            "latency_seconds": round(latency_s, 2),
            "model": model,
            "createdAt": datetime.now(timezone.utc).isoformat(),
        })
        # Non-full-price accounts (free, $0.99 intro week) count against the
        # global non-payer AI budget; full-price subscribers never do.
        from routers.billing import meter_ai_call_cost
        await meter_ai_call_cost(server.db, user_id, cost)
    except Exception:
        pass


async def claude_complete(
    system: str,
    user_text: str = "",
    image_base64: Optional[str] = None,
    image_media_type: str = "image/jpeg",
    history: Optional[List[Dict[str, str]]] = None,
    max_tokens: int = 2000,
    fail_on_truncation: bool = False,
    feature: str = "other",
    log_user_id: Optional[str] = None,
    light: bool = False,
) -> str:
    """One-shot Claude completion; returns the response text.

    history: optional prior turns as [{"role": "user"|"assistant", "content": str}, ...]
    (any other role is ignored). The current user_text (plus optional image)
    is sent as the final user turn.

    fail_on_truncation: set True when the caller needs the COMPLETE output
    (e.g. it parses the response as JSON). A response cut off at max_tokens
    then raises ClaudeTruncated instead of returning unusable half-output.
    Prose consumers (coach chat) can leave it False — a trimmed reply is
    still a reply.
    """
    messages: List[Dict] = []
    for h in history or []:
        role = (h.get("role") or "").strip()
        content = h.get("content") or ""
        if role in ("user", "assistant") and content:
            messages.append({"role": role, "content": content})

    if image_base64:
        messages.append({
            "role": "user",
            "content": [
                {
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": image_media_type,
                        "data": image_base64,
                    },
                },
                {"type": "text", "text": user_text},
            ],
        })
    else:
        messages.append({"role": "user", "content": user_text})

    model = get_light_model() if light else get_model()
    import time as _time
    _t0 = _time.monotonic()
    resp = await _get_client().messages.create(
        model=model,
        max_tokens=max_tokens,
        system=system,
        messages=messages,
    )
    await _log_llm_call(feature, log_user_id, getattr(resp, "usage", None), _time.monotonic() - _t0, model)
    if fail_on_truncation and getattr(resp, "stop_reason", None) == "max_tokens":
        raise ClaudeTruncated(
            f"Response hit the max_tokens={max_tokens} cap; output is incomplete."
        )
    return "".join(
        block.text for block in resp.content if getattr(block, "type", "") == "text"
    )
