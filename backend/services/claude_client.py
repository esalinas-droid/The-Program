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


def get_model() -> str:
    return os.environ.get("CLAUDE_MODEL", "").strip() or DEFAULT_MODEL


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


# Claude Sonnet pricing (matches plan_extractor._approx_cost): $/1M tokens.
_INPUT_USD_PER_MTOK = 3.0
_OUTPUT_USD_PER_MTOK = 15.0


async def _log_llm_call(feature: str, user_id: Optional[str], usage, latency_s: float) -> None:
    """Record real token usage + cost in Mongo `llm_calls` so pricing can use
    measured numbers (imports already log to llm_extractions; this covers
    coach chat, insights, summaries and the rest). Never raises and never
    blocks a reply on failure — logging must not break the feature."""
    try:
        in_tok = int(getattr(usage, "input_tokens", 0) or 0)
        out_tok = int(getattr(usage, "output_tokens", 0) or 0)
        cost = round((in_tok * _INPUT_USD_PER_MTOK + out_tok * _OUTPUT_USD_PER_MTOK) / 1_000_000, 6)
        from datetime import datetime, timezone
        import server  # lazy — server imports this module at startup
        await server.db.llm_calls.insert_one({
            "feature": feature,
            "userId": user_id,
            "inputTokens": in_tok,
            "outputTokens": out_tok,
            "approx_cost_usd": cost,
            "latency_seconds": round(latency_s, 2),
            "model": get_model(),
            "createdAt": datetime.now(timezone.utc).isoformat(),
        })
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

    import time as _time
    _t0 = _time.monotonic()
    resp = await _get_client().messages.create(
        model=get_model(),
        max_tokens=max_tokens,
        system=system,
        messages=messages,
    )
    await _log_llm_call(feature, log_user_id, getattr(resp, "usage", None), _time.monotonic() - _t0)
    if fail_on_truncation and getattr(resp, "stop_reason", None) == "max_tokens":
        raise ClaudeTruncated(
            f"Response hit the max_tokens={max_tokens} cap; output is incomplete."
        )
    return "".join(
        block.text for block in resp.content if getattr(block, "type", "") == "text"
    )
