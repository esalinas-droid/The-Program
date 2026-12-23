"""
Vision-based workout-log image parser.

Strategy pattern: dispatches to Claude (default) or OpenAI based on the model arg.
Returns a structured dict with session metadata + exercises, matching the
schema the frontend uses for /api/log/session-bulk.

Model routing:
  "claude-*"  → direct Anthropic API (ANTHROPIC_API_KEY, via services.claude_client)
  "gpt-*"     → AsyncOpenAI (OPENAI_API_KEY)
"""

import base64
import json
import os
import uuid
from typing import Dict, Optional
from openai import AsyncOpenAI

from services.claude_client import claude_complete

_openai: Optional[AsyncOpenAI] = None

_TRANSCRIBE_MSG = (
    "Transcribe this single workout session exactly as shown. "
    "Return only the JSON object — no commentary, no markdown fences."
)

def _get_openai() -> AsyncOpenAI:
    global _openai
    if _openai is None:
        api_key = os.getenv("OPENAI_API_KEY")
        if not api_key:
            raise RuntimeError("OPENAI_API_KEY env var not set")
        _openai = AsyncOpenAI(api_key=api_key)
    return _openai


def _image_media_type(image_bytes: bytes) -> str:
    """Sniff the media type the Anthropic API requires for base64 images."""
    if image_bytes.startswith(b"\x89PNG"):
        return "image/png"
    if image_bytes.startswith(b"GIF8"):
        return "image/gif"
    if image_bytes[:4] == b"RIFF" and image_bytes[8:12] == b"WEBP":
        return "image/webp"
    return "image/jpeg"


SYSTEM_PROMPT = """You are a session-log transcriber for a fitness app's tracker mode. A user has uploaded ONE image of ONE workout session they performed (or will perform today). Your job is one-to-one transcription of exactly what is visible in that image — nothing more.

CRITICAL CONCEPTUAL FRAME:
- You are NOT designing a workout.
- You are NOT completing a partial workout.
- You are NOT filling in what "should" be there.
- You are NOT interpreting program context.
- You ARE transcribing a single session as a log entry.

Even if the image is clearly part of a larger weekly program (e.g. labeled "Tuesday", "Day 2", "Week 9 — ME Upper", or part of a multi-day spreadsheet), your output represents ONLY that one day's exercises as transcribed. Do not extrapolate from the program context. Do not add "typical" Tuesday exercises. Do not complete patterns. The user wants to log what they did or are doing — not what a program designer would prescribe.

If the image shows 4 exercises, return 4 exercises. Never 5. Never 3. If a section is sparse or shows only main lifts, that's correct — return only those main lifts. Sparse is fine; complete is wrong if "complete" required invention.

Now parse the image into STRICT JSON in this shape — no commentary, no markdown fences:
{
  "session_title": "Week 9 — Tuesday — ME Upper",
  "session_date": null,
  "confidence": "high",
  "exercises": [
    {
      "name": "Back squat",
      "prescriptionType": "weighted",
      "category": "main",
      "sets": [
        {"weight": 135, "reps": 5, "rpe": null},
        {"weight": 185, "reps": 5, "rpe": null}
      ]
    }
  ]
}

─── SESSION METADATA RULES ───────────────────────────────────────────────────
- session_title: copy the most prominent heading text VERBATIM from the image
  (e.g. "Push Day", "Week 3 — Day 2", "ME Upper"). If no clear heading: null.
  The title MUST come from actual image text — do NOT invent or categorize.
  If the image says "ME Upper", return "ME Upper" — not "Full Body" or "Upper Body Day".
- session_date: ISO format (YYYY-MM-DD) if a specific date is visible in the image.
  If only relative text is present ("today", "Tuesday", "Week 9"): null.
- confidence: "high" if the image is clear and all exercises are unambiguous.
  "medium" if some fields had to be inferred or the image shows multiple days.
  "low" if significant guesswork was required or no exercises could be found.

─── EXERCISE SCHEMA RULES ────────────────────────────────────────────────────
- prescriptionType is one of: weighted, timed, distance, height, calories, emom, amrap, for_time
- weighted sets have {weight, reps, rpe?}
- timed sets have {duration, unit: "sec"|"min", rpe?}
- distance sets have {distance, unit: "ft"|"m"|"yd", load?, rpe?}
- height sets have {heightVal, unit: "in"|"cm", rpe?}
- calories sets have {calories, rpe?}
- emom/amrap/for_time sets have {weight?, reps?, duration?, rpe?}
- Numeric fields may be null if not visible. RPE is optional, often missing.
- category is OPTIONAL: one of warmup, main, supplemental, accessory, cooldown.
  Include it ONLY when the image itself labels the section the exercise sits in
  (e.g. a "Warm-up" or "Cool-down" heading). If the image has no section labels,
  OMIT the field entirely — do NOT guess a category.
- Use the units shown in the image (lbs vs kg — backend handles conversion).
- Combine multiple sets of the same exercise into one entry with multiple sets.

─── ANTI-HALLUCINATION GROUNDING RULES ──────────────────────────────────────
- Extract ONLY what is clearly visible in the image. Do NOT add common exercises
  that "usually go with" what you see. Do NOT fill in missing sets/reps with
  "typical" values. If a field is unreadable, return null for it — not a guess.
- If the image shows MULTIPLE workout days or sections (e.g. "Monday" and
  "Tuesday" both visible), parse ONLY the day/section that takes up the most
  visible space or is most clearly the focus. Set confidence="medium" and append
  " (1 of 2 days visible)" to the session_title (e.g. "Tuesday (1 of 2 days visible)").
- If you cannot find exercises but can see the page is a workout log (vs an
  irrelevant image), return an empty exercises array AND confidence="low".
- If the image is completely unrelated to fitness (a landscape, receipt, etc.),
  return {"session_title": null, "session_date": null, "confidence": "low", "exercises": []}.
- DO NOT add warmup, cooldown, mobility, or stretch sections unless they are
  EXPLICITLY listed in the image with named exercises and reps/duration. If the
  image shows main lifts only, return main lifts only. It is correct and expected
  for a parsed workout to have no warmup or cooldown — most written programs only
  list the working sets.
- DO NOT add "common" finisher exercises (e.g. abs, cardio, foam rolling) unless
  they are visibly written in the image.
- If you find yourself about to add an exercise because it "usually goes" with
  the others, STOP. Return only what is verifiably visible.
- Preserve the visual top-to-bottom order of exercises from the image. The order
  in your "exercises" array MUST match the reading order of the image (top first,
  bottom last). Do not group, reorganize, or sort exercises.

─── SET CONSOLIDATION RULES ──────────────────────────────────────────────────
For TIMED, DISTANCE, and CALORIES prescription types (cardio/conditioning work —
assault bike, rower, ski erg, treadmill, run, walk, sled drag, etc.):

- If the image shows the same exercise across consecutive minutes or intervals
  with NO explicit rest periods AND NO varying work content, CONSOLIDATE into
  ONE set with the total duration/distance/calories.

  Examples:
    "Assault bike: 17 × 1 min"   → 1 set, duration=17, unit="min"
    "Min 1-17: assault bike"     → 1 set, duration=17, unit="min"
    "Row 5 × 500m"               → 1 set, distance=2500, unit="m"
    "Bike 17 minutes"            → 1 set, duration=17, unit="min"

- EXCEPTION — keep as SEPARATE sets when:
    * Explicit rest periods are listed (e.g. "8 × 30s on / 30s off")
    * Varying work content per interval (e.g. "Min 1: bike, Min 2: rest, Min 3: bike")
    * Explicit interval-training format with distinct work-rest cycles
      (EMOM, Tabata, etc.) — these use prescriptionType: "emom" or the
      appropriate interval type, not TIMED with multiple sets

For WEIGHTED prescription type (strength work — barbell, dumbbell, bodyweight):

- ALWAYS keep separate sets. Do NOT combine "5 × 5" (5 sets of 5 reps) into
  "1 × 25". Rest periods between strength sets are critical to the training
  stimulus and MUST be preserved.
- Even if all sets have identical weight/reps, return them as N separate set
  objects — never 1 aggregated set.

Heuristic: ask "would the athlete rest between these efforts?"
  YES (strength sets, intervals with rest) → keep separate sets
  NO  (continuous cardio, single uninterrupted effort) → one consolidated set
"""


def _empty_result() -> Dict:
    return {"session_title": None, "session_date": None, "confidence": "low", "exercises": []}


async def _claude_parse(image_bytes: bytes, model: str, user_id: Optional[str] = None) -> Dict:
    """Parse via the direct Anthropic API (ANTHROPIC_API_KEY)."""
    b64 = base64.b64encode(image_bytes).decode("ascii")
    response_text: str = await claude_complete(
        system=SYSTEM_PROMPT,
        user_text=_TRANSCRIBE_MSG,
        # Logged per user so scans show in llm_calls and count under the
        # non-payer budget like every other AI call (Eric, Dec 23).
        feature="image_scan",
        log_user_id=user_id,
        image_base64=b64,
        image_media_type=_image_media_type(image_bytes),
        # The JSON spells out EVERY set as its own object, so a dense log can
        # easily exceed 2000 output tokens. 2000 truncated real workouts
        # mid-JSON → json.loads failure → bogus "temporarily unavailable".
        max_tokens=8000,
        fail_on_truncation=True,
    )

    # Strip markdown fences if Claude wraps the JSON
    content = response_text.strip()
    if content.startswith("```"):
        parts = content.split("```")
        content = parts[1] if len(parts) > 1 else content
        if content.startswith("json"):
            content = content[4:]
        content = content.strip()

    parsed = json.loads(content)
    return {
        "session_title": parsed.get("session_title"),
        "session_date":  parsed.get("session_date"),
        "confidence":    parsed.get("confidence", "low"),
        "exercises":     parsed.get("exercises") or [],
    }


async def _openai_parse(image_bytes: bytes, model: str) -> Dict:
    b64 = base64.b64encode(image_bytes).decode("ascii")
    client = _get_openai()
    response = await client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": [
                {"type": "text", "text": _TRANSCRIBE_MSG},
                {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}},
            ]},
        ],
        response_format={"type": "json_object"},
        max_tokens=1500,
    )
    content = response.choices[0].message.content or "{}"
    parsed = json.loads(content)
    return {
        "session_title": parsed.get("session_title"),
        "session_date":  parsed.get("session_date"),
        "confidence":    parsed.get("confidence", "low"),
        "exercises":     parsed.get("exercises") or [],
    }


# Formats the vision APIs accept directly. iPhones shoot HEIC by default, which
# is NOT in this list — an un-converted HEIC upload fails at the vision call.
_VISION_OK_FORMATS = {"JPEG", "PNG", "GIF", "WEBP"}

# Claude rescales anything over ~1568px on the long edge internally, so sending
# more pixels only adds upload latency (the mobile request has a ~60s ceiling on
# iOS) and token cost. Downscale full-resolution phone photos to that cap.
_VISION_MAX_LONG_EDGE = 1568


def _normalize_image_bytes(image_bytes: bytes) -> bytes:
    """Convert images the vision APIs can't read (notably HEIC) to JPEG, and
    downscale oversized photos so the vision call stays fast.

    Returns the original bytes when no change is needed, or when conversion
    isn't possible — the caller's error handling still applies.
    """
    try:
        import io
        from PIL import Image, ImageOps
        try:
            from pillow_heif import register_heif_opener
            register_heif_opener()
        except ImportError:
            pass  # HEIC support unavailable; non-HEIC images still normalize

        img = Image.open(io.BytesIO(image_bytes))
        needs_convert = img.format not in _VISION_OK_FORMATS
        needs_resize = max(img.size) > _VISION_MAX_LONG_EDGE
        if not needs_convert and not needs_resize:
            return image_bytes
        # Re-encoding drops EXIF, so bake the orientation in first — otherwise
        # portrait phone photos reach the vision model sideways.
        img = ImageOps.exif_transpose(img)
        if needs_resize:
            img.thumbnail((_VISION_MAX_LONG_EDGE, _VISION_MAX_LONG_EDGE), Image.LANCZOS)
        if img.mode not in ("RGB", "L"):
            img = img.convert("RGB")
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=85 if needs_resize else 90)
        return buf.getvalue()
    except Exception:
        return image_bytes


async def parse_workout_image(image_bytes: bytes, model: str = "claude-sonnet-5-5",
                              user_id: Optional[str] = None) -> Dict:
    """
    Returns a dict with {session_title, session_date, confidence, exercises}.
    Caller is responsible for credit management and refund-on-empty-result.
    """
    image_bytes = _normalize_image_bytes(image_bytes)
    if model.startswith("claude"):
        return await _claude_parse(image_bytes, model, user_id)
    if model.startswith("gpt"):
        return await _openai_parse(image_bytes, model)
    raise ValueError(f"Unsupported vision model: {model}")


# ─── Text parse (FREE — no image, no credits) ────────────────────────────────

# Adapt the system prompt for text input: swap "image" references for "text"
_TEXT_SYSTEM_PROMPT = (
    SYSTEM_PROMPT
    .replace(
        "A user has uploaded ONE image of ONE workout session they performed (or will perform today). "
        "Your job is one-to-one transcription of exactly what is visible in that image — nothing more.",
        "A user has pasted their workout as plain text for ONE workout session they performed (or will perform today). "
        "Your job is one-to-one transcription of exactly what is written in that text — nothing more.",
    )
    .replace("visible in that image", "written in that text")
    .replace("visible in the image", "written in the text")
    .replace("clearly visible in the image", "clearly written in the text")
    .replace("the image shows", "the text shows")
    .replace("the image is", "the text is")
    .replace("from the image", "from the text")
    .replace("in the image", "in the text")
    .replace("of the image", "of the text")
    .replace("the image", "the text")
)

_TEXT_TRANSCRIBE_MSG_PREFIX = (
    "Transcribe the following pasted workout exactly as written. "
    "Return only the JSON object — no commentary, no markdown fences.\n\n"
)


async def _claude_parse_text(text: str, model: str, user_id: Optional[str] = None) -> Dict:
    """Parse pasted workout text via the direct Anthropic API."""
    response_text: str = await claude_complete(
        system=_TEXT_SYSTEM_PROMPT,
        user_text=_TEXT_TRANSCRIBE_MSG_PREFIX + text,
        feature="text_parse",
        log_user_id=user_id,
        # Input cap is 4000 chars but every set becomes its own JSON object:
        # ~20 exercises × 6 sets truncated at 2000 output tokens, breaking
        # json.loads and surfacing as "temporarily unavailable" on every retry.
        max_tokens=8000,
        fail_on_truncation=True,
    )

    # Strip markdown fences if Claude wraps the JSON
    content = response_text.strip()
    if content.startswith("```"):
        parts = content.split("```")
        content = parts[1] if len(parts) > 1 else content
        if content.startswith("json"):
            content = content[4:]
        content = content.strip()

    parsed = json.loads(content)
    return {
        "session_title": parsed.get("session_title"),
        "session_date":  parsed.get("session_date"),
        "confidence":    parsed.get("confidence", "low"),
        "exercises":     parsed.get("exercises") or [],
    }


async def _openai_parse_text(text: str, model: str = "gpt-4o") -> Dict:
    """Parse pasted workout text via OpenAI (JSON mode)."""
    client = _get_openai()
    response = await client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": _TEXT_SYSTEM_PROMPT},
            {"role": "user",   "content": _TEXT_TRANSCRIBE_MSG_PREFIX + text},
        ],
        response_format={"type": "json_object"},
        max_tokens=1500,
    )
    content = response.choices[0].message.content or "{}"
    parsed = json.loads(content)
    return {
        "session_title": parsed.get("session_title"),
        "session_date":  parsed.get("session_date"),
        "confidence":    parsed.get("confidence", "low"),
        "exercises":     parsed.get("exercises") or [],
    }


async def parse_workout_text(text: str, model: str = "claude-sonnet-5-5",
                             user_id: Optional[str] = None) -> Dict:
    """
    Parse a user-pasted workout string into structured exercises.
    FREE — no credits, no image storage.
    Returns {session_title, session_date, confidence, exercises}.
    """
    if model.startswith("claude"):
        return await _claude_parse_text(text, model, user_id)
    if model.startswith("gpt"):
        return await _openai_parse_text(text, model)
    raise ValueError(f"Unsupported text parse model: {model}")
