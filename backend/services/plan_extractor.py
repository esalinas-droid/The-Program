"""
services/plan_extractor.py — LLM-powered training program extraction (Prompt 7B).

Converts raw parsedText from a user-uploaded document into a full AnnualPlan
using Claude (services.claude_client). Called by POST /api/documents/{id}/build-plan.

IMPORTANT: This module is import-only at call time (never at server startup) to
avoid circular imports with server.py.
"""

import json
import logging
import re
import time
import uuid
from datetime import datetime, timezone
from typing import Optional

logger = logging.getLogger(__name__)

# ── Short ID helper (matches plan_generator.py convention) ───────────────────
def _id() -> str:
    return str(uuid.uuid4())[:12]


# ── Default weekly rotation fallbacks ────────────────────────────────────────
_DEFAULT_ROTATIONS: dict[int, list[str]] = {
    2: ["A", "B"],
    3: ["A", "B", "C"],
    4: ["A", "B", "A", "B"],
    5: ["A", "B", "C", "A", "B"],
    6: ["A", "B", "C", "A", "B", "C"],
}

# Day number map: training days per week → list of day numbers (1=Mon…7=Sun)
_DAY_MAPS: dict[int, list[int]] = {
    2: [1, 4],
    3: [1, 3, 5],
    4: [1, 2, 4, 5],
    5: [1, 2, 3, 5, 6],
    6: [1, 2, 3, 4, 5, 6],
}

_WEEKDAY_1TO7: dict[str, int] = {
    "monday": 1, "tuesday": 2, "wednesday": 3, "thursday": 4,
    "friday": 5, "saturday": 6, "sunday": 7,
}


def _weekday_from_text(text) -> Optional[int]:
    """Day of week 1=Mon…7=Sun named in free text, or None."""
    low = str(text or "").lower()
    for name, num in _WEEKDAY_1TO7.items():
        if name in low:
            return num
    return None

# ── Session type inference ────────────────────────────────────────────────────
_SESSION_TYPE_KEYWORDS: list[tuple[list[str], str]] = [
    (["heavy lower", "squat", "lower body", "lower", "deadlift"], "Heavy Lower"),
    (["heavy upper", "bench", "press", "upper body", "upper", "chest"], "Heavy Upper"),
    (["speed lower", "dynamic lower", "de lower"], "Speed Lower"),
    (["speed upper", "dynamic upper", "de upper"], "Speed Upper"),
    (["rep upper", "repetition upper", "hypertrophy upper", "volume upper"], "Repetition Upper"),
    (["rep lower", "repetition lower", "hypertrophy lower", "volume lower"], "Repetition Lower"),
    (["full body", "total body", "compound", "big three"], "Full Body"),
    (["conditioning", "recovery", "gpp", "cardio", "aerobic"], "Recovery / Conditioning"),
    (["event", "strongman"], "Event Training"),
]

def _infer_session_type(name: str) -> str:
    lower = name.lower()
    for keywords, session_type in _SESSION_TYPE_KEYWORDS:
        if any(kw in lower for kw in keywords):
            return session_type
    return "Full Body"


# ── Approximate cost calculator ───────────────────────────────────────────────
def _approx_cost(input_chars: int, output_chars: int) -> float:
    """Claude Sonnet pricing: $3/1M input, $15/1M output tokens. ~4 chars/token."""
    input_tokens  = input_chars  / 4.0
    output_tokens = output_chars / 4.0
    return round((input_tokens * 3 + output_tokens * 15) / 1_000_000, 5)


# ── LLM system prompt ─────────────────────────────────────────────────────────
EXTRACTION_SYSTEM_PROMPT = """You are an expert strength and conditioning coach who specialises in reading training program documents and converting them into structured digital plans.

Your ONLY job is to output valid JSON matching the schema below. Never add commentary, markdown formatting, or explanation outside the JSON.

RULES:
1. Be conservative — better to extract less accurately than to hallucinate specifics.
2. Never invent exercise weights or percentages that aren't in the source text.
3. When the source is ambiguous about weekly rotation, use the simplest repeating pattern.
4. If the document does NOT contain enough information to build a structured multi-week program
   (e.g. it shows only a single session, only a handful of exercises with no week structure, or
   only a workout log entry), DO NOT fabricate phases, sessionTemplates, or rotation. Instead:
     - Set confidence.couldn_extract_sessions = true
     - Leave phases as []
     - Leave sessionTemplates as []
     - Leave weeklyRotation as []
     - Leave deloadWeeks as []
     - Leave milestones as []
     - Set totalWeeks and trainingDaysPerWeek to 0
     - In confidence.summary, state clearly what was found, e.g.: "This document does not appear
       to be a multi-week training program. It contains [single session / workout log / fragment
       with N exercises]. The user should upload a complete multi-week program document, or use
       Tracker Mode to log this as a session."
     - ALSO populate raw_exercises with the flat list of all exercises and their sets visible in
       the document, even when skeleton mode triggers. This lets the frontend surface them as a
       tracker session for the user to review.
     raw_exercises is ONLY for this insufficient-document path. When you successfully extract a
     full multi-week program (phases and sessionTemplates populated), return raw_exercises as []
     — never enumerate every set of a full program there, the output would be enormous.
5. Use the lifter profile to sanity-check intensity — if the document prescribes 5×5 @ 200kg but the lifter squats 100kg, note that in assumptions.
6. Return ALL JSON fields even if you have to leave some as defaults.
7. The document may be a SINGLE workout session rather than a multi-week program.
   Single-session indicators:
     - Only one workout listed, no week or day rotation
     - Title like "Tuesday Workout" or "Today's Session"
     - Specific date with completed sets (e.g. "5/12 — Bench 225x5") rather than prescribed
       sets across multiple weeks
     - Fewer than 3 distinct training sessions visible
   If you detect any of these, follow rule #4's empty-result path. Do NOT extrapolate weekly
   rotation from a single day. Do NOT assume the user wants you to design a program for them
   based on the exercises shown.
8. COUNTING WEEKS: many spreadsheets dedicate one sheet (or one section) to each week. There,
   totalWeeks = the highest week number across those sheets, counted carefully:
     - A sheet named with a bare number (e.g. a sheet called "10") is that week number.
     - A first program sheet without a number (e.g. "Program") is week 1 when the following
       sheets are "Week 2", "Week 3", …
     - A label like "Week 9 Deload" is still week 9 (and a deload week).
   Never drop the final week because its sheet is named differently from the others.
9. SESSION DAY NAMES: when the document names the weekday a session belongs to (e.g. a column
   headed Monday "Hinge" or Saturday Strong Non-Traditional), KEEP that weekday word at the
   start of the sessionTemplate name. It is used to schedule the session on the right day.

OUTPUT SCHEMA (return ONLY this JSON, nothing else):
{
  "name": "<50-char user-friendly program name>",
  "totalWeeks": <int>,
  "trainingDaysPerWeek": <int>,
  "phases": [
    {
      "name": "<phase name e.g. Accumulation>",
      "weeks": <int — number of weeks in this phase>,
      "focus": "<e.g. hypertrophy, strength, peaking, deload>"
    }
  ],
  "deloadWeeks": [<int week numbers where deload occurs>],
  "milestones": [
    {"week": <int>, "description": "<milestone description>"}
  ],
  "sessionTemplates": [
    {
      "templateId": "<single letter or short code, e.g. A, B, C>",
      "name": "<session name e.g. Heavy Lower, Upper Hypertrophy>",
      "exercises": [
        {
          "name": "<exercise name>",
          "category": "<warmup|main|supplemental|accessory|prehab|cooldown>",
          "sets": <int>,
          "reps": "<e.g. 5 or 8-10 or AMRAP>",
          "intensity": "<e.g. RPE 7 or 75% or bodyweight or empty string>",
          "notes": "<optional coaching note or empty string>"
        }
      ]
    }
  ],
  "weeklyRotation": ["<templateId per training day, e.g. A, B, A, B for 4-day week>"],
  "raw_exercises": [
    {
      "name": "<exercise name exactly as written>",
      "prescriptionType": "<weighted|timed|distance|height|calories|emom|amrap|for_time>",
      "sets": [
        {"weight": <number or null>, "reps": <number or null>, "rpe": <number or null>}
      ]
    }
  ],
  "confidence": {
    "summary": "<2-3 sentence plain-English description of what this program is and what you extracted>",
    "high": ["<list of fields extracted with high confidence>"],
    "low": ["<list of fields you had to guess or assume>"],
    "assumptions": [
      {
        "field": "<field name>",
        "what_you_assumed": "<what value you used>",
        "why": "<why you had to assume>"
      }
    ],
    "couldn_extract_sessions": <true if you could not find exercise detail, false otherwise>
  }
}"""


# ── Main extraction function ──────────────────────────────────────────────────
async def extract_plan_from_text(
    parsed_text: str,
    profile: dict,
    prs: list[dict],
) -> dict:
    """
    Call Claude to extract a structured plan from parsedText.

    Args:
        parsed_text:   The raw text extracted from the uploaded document.
        profile:       The user's AthleteProfile dict (for context injection).
        prs:           List of the user's recent PRs (for weight sanity-checking).

    Returns:
        dict with keys: extracted (dict), input_chars (int), output_chars (int),
                        latency_seconds (float), approx_cost_usd (float),
                        raw_llm_response (str)
    Raises:
        RuntimeError on LLM call failure.
    """
    from services.claude_client import claude_complete, ClaudeTruncated

    # ── Build profile context ────────────────────────────────────────────────
    injuries     = profile.get("injuryFlags") or []
    equipment    = profile.get("specialtyEquipment") or profile.get("gymTypes") or []
    experience   = profile.get("experience", "intermediate")
    training_days = profile.get("trainingDaysCount", 4)
    units        = profile.get("units", "lbs")

    # Build PR summary (top 6 by date)
    pr_lines: list[str] = []
    for pr in sorted(prs, key=lambda x: x.get("date", ""), reverse=True)[:6]:
        lift  = pr.get("exercise", pr.get("lift", ""))
        wt    = pr.get("weight", pr.get("1rm", ""))
        reps  = pr.get("reps", 1)
        if lift and wt:
            pr_lines.append(f"  - {lift}: {wt} {units} × {reps}")
    pr_text = "\n".join(pr_lines) if pr_lines else "  (no PRs on record)"

    # ── Truncate parsed_text to 80K chars to stay well within model context ──
    MAX_INPUT_CHARS = 80_000
    text_to_send = parsed_text[:MAX_INPUT_CHARS]
    truncated_note = ""
    if len(parsed_text) > MAX_INPUT_CHARS:
        truncated_note = f"\n[NOTE: Document was truncated to {MAX_INPUT_CHARS} chars — {len(parsed_text) - MAX_INPUT_CHARS} chars omitted]"

    user_prompt = f"""Here is the parsed text from a training program document:

---
{text_to_send}{truncated_note}
---

The lifter's profile:
  - Experience level:     {experience}
  - Preferred training days/week: {training_days}
  - Active injuries/flags:  {', '.join(injuries) if injuries else 'None'}
  - Equipment/gym type:     {', '.join(equipment) if equipment else 'Standard barbell gym'}
  - Weight unit preference: {units}

Recent PRs (use for weight-sanity checking only — never prescribe above these):
{pr_text}

Convert this document into the JSON plan structure defined in the system prompt.
Remember: output ONLY the JSON object, no other text."""

    input_chars = len(EXTRACTION_SYSTEM_PROMPT) + len(user_prompt)
    t_start = time.time()

    try:
        # 20K output tokens: a large multi-week program's sessionTemplates fit
        # with room to spare (8K was not enough for a 10-week/4-day spreadsheet
        # and truncated mid-JSON). fail_on_truncation turns a silent cut-off
        # into ClaudeTruncated, which the route maps to a clear user message —
        # a truncated response can never be parsed, so "Try Again" cannot help.
        raw_response = await claude_complete(
            system=EXTRACTION_SYSTEM_PROMPT,
            user_text=user_prompt,
            max_tokens=20_000,
            fail_on_truncation=True,
        )
    except ClaudeTruncated:
        raise
    except Exception as exc:
        raise RuntimeError(f"LLM call failed: {exc}") from exc

    latency = round(time.time() - t_start, 2)
    output_chars = len(raw_response or "")

    # ── Parse JSON from response ─────────────────────────────────────────────
    extracted = _parse_llm_json(raw_response)

    return {
        "extracted":         extracted,
        "input_chars":       input_chars,
        "output_chars":      output_chars,
        "latency_seconds":   latency,
        "approx_cost_usd":   _approx_cost(input_chars, output_chars),
        "raw_llm_response":  (raw_response or "")[:2000],  # truncate for logging
    }


def _parse_llm_json(raw: str) -> dict:
    """Extract and parse the JSON object from the LLM response."""
    if not raw:
        raise ValueError("Empty LLM response")

    # 1. Try direct parse. strict=False accepts literal control characters
    #    (raw newlines/tabs) inside string values, which LLMs emit now and then.
    for strict in (True, False):
        try:
            return json.loads(raw.strip(), strict=strict)
        except json.JSONDecodeError:
            pass

    # 2. Try extracting largest JSON block with regex
    # Match outermost {...} block (handles markdown code fences too)
    raw_clean = re.sub(r"```(?:json)?", "", raw).strip()
    match = re.search(r"\{.*\}", raw_clean, re.DOTALL)
    if match:
        candidate = match.group()
        try:
            return json.loads(candidate, strict=False)
        except json.JSONDecodeError:
            pass
        # 3. Repair trailing commas before } or ] — the other common LLM slip.
        repaired = re.sub(r",\s*([}\]])", r"\1", candidate)
        try:
            return json.loads(repaired, strict=False)
        except json.JSONDecodeError:
            pass

    raise ValueError(f"Could not parse JSON from LLM response. First 500 chars: {raw[:500]}")


# ── Week-by-week extraction (sheet-per-week spreadsheets) ─────────────────────
# Coach spreadsheets commonly dedicate one sheet to each week, with that week's
# actual loads written out. The single whole-document pass above can only return
# one set of sessionTemplates, so every week came out identical. The code below
# splits the parsed text back into its sheets, maps sheets to week numbers
# deterministically (no LLM), and runs one small extraction per week so each
# week keeps its own numbers. Any failure falls back to the template week.

_SHEET_MARKER_RE = re.compile(r"^--- Sheet: (.*?) ---\s*$", re.MULTILINE)
_WEEK_NUM_RE     = re.compile(r"week\s*#?\s*(\d{1,2})", re.IGNORECASE)
_BARE_NUM_RE     = re.compile(r"^\s*(\d{1,2})\s*$")
_DELOAD_NAME_RE  = re.compile(r"deload", re.IGNORECASE)

_MIN_SECTION_CHARS      = 200     # sheets shorter than this are labels/empties
_MAX_WEEK_SECTIONS      = 16      # cap on per-week LLM calls per document
_MIN_WEEKS_FOR_DETAIL   = 3       # fewer sheet-weeks than this → single-pass only
_WEEK_SECTION_MAX_CHARS = 12_000  # per-week input cap
_WEEK_DETAIL_MAX_TOKENS = 8_000


def _week_number_from_sheet_name(name: str) -> Optional[int]:
    """Week number a sheet name declares ('Week 3', 'Week 9 Deload', '10'), or None."""
    m = _BARE_NUM_RE.match(name or "")
    if m:
        return int(m.group(1))
    m = _WEEK_NUM_RE.search(name or "")
    if m:
        return int(m.group(1))
    return None


def _split_week_sections(parsed_text: str) -> dict[int, str]:
    """
    Split document_parser's '--- Sheet: X ---' output into week-numbered bodies.

    Returns {} (meaning: keep single-pass behaviour) unless at least
    _MIN_WEEKS_FOR_DETAIL distinct week numbers are found. Library sheets
    ('Master'), empty sheets ('INTRO') and reference tabs carry no week number
    or no content, so they drop out naturally. If week 1 is missing and the
    sheet immediately before the 'Week 2' sheet is unnumbered but substantial
    (e.g. a first sheet just called 'Program'), it is treated as week 1.
    """
    text = parsed_text or ""
    markers = list(_SHEET_MARKER_RE.finditer(text))
    if not markers:
        return {}

    sections: list[tuple[str, str]] = []  # (sheet name, body) in document order
    for i, m in enumerate(markers):
        body_end = markers[i + 1].start() if i + 1 < len(markers) else len(text)
        sections.append((m.group(1).strip(), text[m.end():body_end].strip()))

    weeks: dict[int, str] = {}
    numbered: list[tuple[int, int]] = []  # (section index, week number)
    for idx, (name, body) in enumerate(sections):
        wn = _week_number_from_sheet_name(name)
        if wn is None or not (1 <= wn <= 52) or len(body) < _MIN_SECTION_CHARS:
            continue
        numbered.append((idx, wn))
        if wn not in weeks:  # first sheet wins on duplicate week numbers
            weeks[wn] = body

    if weeks and 1 not in weeks and min(weeks) == 2:
        prev = min(i for i, _ in numbered) - 1
        if prev >= 0:
            prev_name, prev_body = sections[prev]
            if (_week_number_from_sheet_name(prev_name) is None
                    and len(prev_body) >= _MIN_SECTION_CHARS):
                weeks[1] = prev_body

    if len(weeks) < _MIN_WEEKS_FOR_DETAIL:
        return {}
    return weeks


def _deload_weeks_from_sheet_names(parsed_text: str) -> set[int]:
    """Week numbers whose sheet name itself says deload ('Week 9 Deload')."""
    out: set[int] = set()
    for m in _SHEET_MARKER_RE.finditer(parsed_text or ""):
        name = m.group(1)
        if _DELOAD_NAME_RE.search(name):
            wn = _week_number_from_sheet_name(name)
            if wn:
                out.add(wn)
    return out


WEEK_DETAIL_SYSTEM_PROMPT = """You are an expert strength coach reading ONE week of a training program.

You get the raw spreadsheet text of a single week. The sheet may lay several training days out side by side in columns, so one text row can mix cells from different days — group each exercise under the correct day by following its column.

Output ONLY a valid JSON object (no markdown fences, no commentary):
{
  "weekNumber": <int>,
  "sessions": [
    {
      "name": "<session title — when the sheet names a weekday (Monday, Wednesday, ...), KEEP that weekday word at the start>",
      "exercises": [
        {
          "name": "<exercise name exactly as written>",
          "category": "<warmup|main|supplemental|accessory|prehab|cooldown>",
          "sets": <int>,
          "reps": "<e.g. 5 or 8-10 or AMRAP>",
          "intensity": "<THIS week's load exactly as written, e.g. 72%, RPE 8, 315, bodyweight — empty string if none given>",
          "notes": "<short optional note or empty string>"
        }
      ]
    }
  ]
}

RULES:
1. One session per training day that has content, in the order the days appear. Skip a day with nothing prescribed.
2. Copy THIS week's sets, reps, percentages, RPEs and weights EXACTLY as written. Never invent, average, or carry numbers over from another week.
3. A 1RM percentage chart, legend or reference table is not a session — ignore it.
4. A day holding only warm-ups is still a session: include it with its warm-up exercises.
5. Keep every distinct exercise row as its own exercise entry, in order.
6. Return ONLY the JSON object."""


async def _extract_one_week(week_num: int, section_text: str) -> tuple[int, Optional[dict], int, int]:
    """One per-week LLM call. Returns (week, detail-or-None, input_chars, output_chars).
    Never raises — a failed week just falls back to the template week."""
    from services.claude_client import claude_complete

    body = section_text[:_WEEK_SECTION_MAX_CHARS]
    user_prompt = (
        f"This is week {week_num} of the program. Raw sheet text:\n\n"
        f"---\n{body}\n---\n\nReturn ONLY the JSON object."
    )
    input_chars = len(WEEK_DETAIL_SYSTEM_PROMPT) + len(user_prompt)
    try:
        raw = await claude_complete(
            system=WEEK_DETAIL_SYSTEM_PROMPT,
            user_text=user_prompt,
            max_tokens=_WEEK_DETAIL_MAX_TOKENS,
            fail_on_truncation=True,
        )
        detail = _parse_llm_json(raw)
        sessions = detail.get("sessions") or []
        usable = any(
            (s.get("exercises") or []) for s in sessions if isinstance(s, dict)
        )
        if not usable:
            return week_num, None, input_chars, len(raw or "")
        detail["weekNumber"] = week_num
        return week_num, detail, input_chars, len(raw or "")
    except Exception as exc:
        logger.warning(
            "[WEEK DETAIL] week %s extraction failed — using template week: %s",
            week_num, exc,
        )
        return week_num, None, input_chars, 0


async def extract_week_details(week_sections: dict[int, str]) -> dict:
    """
    Run per-week extraction for every section concurrently.

    Returns {"details": {week: detail}, "attempted": int,
             "input_chars": int, "output_chars": int}.
    Never raises: a week that fails or returns nothing usable is simply
    absent from details, and build_annual_plan uses the template for it.
    """
    import asyncio

    items = sorted(week_sections.items())[:_MAX_WEEK_SECTIONS]
    results = await asyncio.gather(*(_extract_one_week(w, t) for w, t in items))
    return {
        "details":      {w: d for (w, d, _i, _o) in results if d},
        "attempted":    len(items),
        "input_chars":  sum(i for (_w, _d, i, _o) in results),
        "output_chars": sum(o for (_w, _d, _i, o) in results),
    }


async def extract_plan_with_week_details(
    parsed_text: str,
    profile: dict,
    prs: list[dict],
) -> tuple[dict, dict]:
    """
    Orchestrator for build-plan: Stage A (whole-document pass, as before) plus,
    when the document is a sheet-per-week spreadsheet, Stage B (one small call
    per week) — both run concurrently, so total latency stays roughly the
    single-pass latency.

    Returns (extraction_meta, week_details). week_details is {} when the
    document has no per-week sheets, when Stage A says the document is not a
    multi-week program, or when every per-week call failed. Stage-B problems
    never fail the import.
    """
    import asyncio

    week_sections = _split_week_sections(parsed_text)
    if not week_sections:
        meta = await extract_plan_from_text(parsed_text, profile, prs)
        return meta, {}

    t_start = time.time()
    meta, week_meta = await asyncio.gather(
        extract_plan_from_text(parsed_text, profile, prs),
        extract_week_details(week_sections),
    )
    details   = week_meta["details"]
    attempted = week_meta["attempted"]
    extracted = meta["extracted"]

    meta["input_chars"]     += week_meta["input_chars"]
    meta["output_chars"]    += week_meta["output_chars"]
    meta["latency_seconds"]  = round(time.time() - t_start, 2)
    meta["approx_cost_usd"]  = round(
        meta.get("approx_cost_usd", 0)
        + _approx_cost(week_meta["input_chars"], week_meta["output_chars"]), 5,
    )
    meta["weeks_detailed"]  = len(details)
    meta["weeks_attempted"] = attempted

    if extracted.get("confidence", {}).get("couldn_extract_sessions"):
        return meta, {}

    if details:
        # The splitter counted the week sheets deterministically — trust it
        # over the single pass's count when they disagree (never shrink).
        max_week = max(details)
        try:
            declared = int(extracted.get("totalWeeks") or 0)
        except (TypeError, ValueError):
            declared = 0
        if declared < max_week:
            extracted["totalWeeks"] = max_week

        # A sheet named '... Deload' marks that week a deload even when the
        # single pass missed it.
        named_deloads = _deload_weeks_from_sheet_names(parsed_text)
        if named_deloads:
            current = {int(w) for w in (extracted.get("deloadWeeks") or []) if w}
            extracted["deloadWeeks"] = sorted(current | named_deloads)

        conf = extracted.setdefault("confidence", {})
        note = f" Week-specific loads were read for {len(details)} of {attempted} weeks."
        conf["summary"] = (conf.get("summary") or "").rstrip() + note

    return meta, details


# ── Week generation from extracted plan ──────────────────────────────────────
def build_annual_plan(
    extracted: dict,
    user_id: str,
    doc_id: str,
    override_name: Optional[str] = None,
    week_details: Optional[dict] = None,
) -> dict:
    """
    Convert the LLM-extracted plan dict into a full AnnualPlan (as a plain dict
    ready for Pydantic construction or direct MongoDB insertion).

    Returns the AnnualPlan as a dict. Caller is responsible for Pydantic
    validation via AnnualPlan(**result).

    Args:
        extracted:      The dict returned by extract_plan_from_text().extracted
        user_id:        The owning user ID.
        doc_id:         The source document ID (stored as sourceDocumentId).
        override_name:  If set, use this as the plan's display name.
        week_details:   Optional {week_number: detail} from extract_week_details.
                        A week with a usable detail is built from that week's own
                        sessions (its real loads); other weeks use the template
                        rotation as before.
    """
    from models.schemas import (
        AnnualPlan, Phase, Block, Week, Session, SessionExercise,
        TargetSet, WarmupProtocol, Milestone,
        SessionType, ExerciseCategory, PhaseStatus, SessionStatus,
    )

    plan_id        = str(uuid.uuid4())
    now            = datetime.now(timezone.utc)
    total_weeks    = max(1, int(extracted.get("totalWeeks", 12)))
    training_days  = min(6, max(1, int(extracted.get("trainingDaysPerWeek", 4))))
    deload_weeks   = set(int(w) for w in extracted.get("deloadWeeks", []) if w)
    display_name   = override_name or extracted.get("name", "Imported Program")[:50]

    # ── Session templates dict ────────────────────────────────────────────────
    templates: dict[str, dict] = {}
    for tmpl in (extracted.get("sessionTemplates") or []):
        tid = str(tmpl.get("templateId", "A")).strip()
        templates[tid] = tmpl

    # ── Week-specific details (sheet-per-week documents) ─────────────────────
    # {week_number: detail} from extract_week_details; keys normalised to int.
    wk_details: dict[int, dict] = {}
    for k, v in (week_details or {}).items():
        try:
            wk_details[int(k)] = v or {}
        except (TypeError, ValueError):
            continue

    has_sessions = bool(templates and any(
        t.get("exercises") for t in templates.values()
    )) or bool(wk_details)

    # ── Shared exercise builder (template weeks and detailed weeks) ──────────
    def _exercises_from_list(ex_list, is_deload: bool, reduce_for_deload: bool = True) -> list:
        exercises: list = []
        for ex_idx, ex_data in enumerate(ex_list or []):
            if not isinstance(ex_data, dict):
                continue
            try:
                sets_count = max(1, int(ex_data.get("sets") or 3))
            except (TypeError, ValueError):
                sets_count = 3
            if is_deload and reduce_for_deload:
                sets_count = max(1, sets_count - 1)

            reps_str  = str(ex_data.get("reps", "8") or "8").strip() or "8"
            intensity = str(ex_data.get("intensity", "") or "").strip()

            # Build prescription string
            if intensity:
                prescription = f"{sets_count}x{reps_str} @ {intensity}"
            else:
                prescription = f"{sets_count}x{reps_str}"

            # Build TargetSets
            target_sets = []
            for s_num in range(1, sets_count + 1):
                target_sets.append(TargetSet(
                    setNumber=s_num,
                    targetReps=reps_str,
                    setType="work",
                    targetRPE=float(
                        re.search(r"rpe\s*(\d+\.?\d*)", intensity.lower()).group(1)
                        if re.search(r"rpe\s*(\d+\.?\d*)", intensity.lower()) else 7
                    ) if intensity else None,
                ))

            cat_raw = str(ex_data.get("category", "accessory")).lower()
            cat = "main" if cat_raw == "main" else \
                  "supplemental" if cat_raw == "supplemental" else \
                  "prehab" if cat_raw == "prehab" else \
                  "warmup" if cat_raw == "warmup" else \
                  "cooldown" if cat_raw == "cooldown" else "accessory"

            exercises.append(SessionExercise(
                sessionExerciseId = _id(),
                name              = str(ex_data.get("name", "Exercise")),
                category          = cat,
                prescription      = prescription,
                targetSets        = target_sets,
                order             = ex_idx,
                notes             = str(ex_data.get("notes", "") or ""),
            ))
        return exercises

    # ── Weekly rotation ───────────────────────────────────────────────────────
    rotation = [str(r).strip() for r in (extracted.get("weeklyRotation") or [])]
    if not rotation or len(rotation) != training_days:
        rotation = _DEFAULT_ROTATIONS.get(training_days, ["A", "B", "A", "B"])

    # ── Day number map ────────────────────────────────────────────────────────
    # When every rotation slot's template names a real weekday ("Monday Hinge",
    # "Saturday Strong Non-Traditional"), schedule each session on that weekday.
    # The generic slot map would silently reshuffle a Mon/Wed/Fri/Sat/Sun
    # program onto Mon/Tue/Wed/Fri/Sat.
    _named_days = [
        _weekday_from_text(templates.get(tid, {}).get("name", ""))
        for tid in rotation
    ]
    if all(d is not None for d in _named_days) and len(set(_named_days)) == len(_named_days):
        day_numbers = _named_days
    else:
        day_numbers = _DAY_MAPS.get(training_days, _DAY_MAPS[4])

    # ── Build phases / blocks / weeks / sessions ─────────────────────────────
    phases_data = extracted.get("phases") or []
    if not phases_data:
        phases_data = [{"name": "Main Block", "weeks": total_weeks, "focus": "strength"}]

    # Normalise so phases cover exactly totalWeeks (add/trim last phase)
    declared_weeks = sum(int(p.get("weeks", 4)) for p in phases_data)
    if declared_weeks != total_weeks and phases_data:
        diff = total_weeks - declared_weeks
        phases_data[-1]["weeks"] = max(1, int(phases_data[-1].get("weeks", 4)) + diff)

    phases = []
    current_week = 1

    for ph_idx, ph_data in enumerate(phases_data):
        phase_week_count = max(1, int(ph_data.get("weeks", 4)))
        phase_id = _id()

        weeks: list = []
        for w_off in range(phase_week_count):
            week_num  = current_week + w_off
            is_deload = week_num in deload_weeks
            week_id   = _id()
            sessions: list = []

            detail = wk_details.get(week_num) or {}
            detail_sessions = [
                s for s in (detail.get("sessions") or [])
                if isinstance(s, dict) and (s.get("exercises") or [])
            ]

            if detail_sessions:
                # This week's sheet was read individually: build its sessions
                # from its own exercises and loads, not the template week.
                d_named = [_weekday_from_text(s.get("name", "")) for s in detail_sessions]
                if all(d is not None for d in d_named) and len(set(d_named)) == len(d_named):
                    d_day_numbers = d_named
                else:
                    d_day_numbers = _DAY_MAPS.get(len(detail_sessions)) or []

                for s_idx, s_data in enumerate(detail_sessions):
                    s_name = str(s_data.get("name", "") or f"Session {s_idx + 1}")
                    sessions.append(Session(
                        sessionId   = _id(),
                        blockId     = "",   # set below after block created
                        weekNumber  = week_num,
                        dayNumber   = d_day_numbers[s_idx] if s_idx < len(d_day_numbers) else min(s_idx + 1, 7),
                        sessionType = _infer_session_type(s_name),
                        objective   = s_name,
                        coachNote   = "",
                        # The sheet's own numbers already reflect any deload —
                        # don't also cut a set.
                        exercises   = _exercises_from_list(
                            s_data.get("exercises"), is_deload, reduce_for_deload=False,
                        ),
                        status      = SessionStatus.PLANNED,
                    ))
            else:
                for day_idx, day_num in enumerate(day_numbers):
                    tid      = rotation[day_idx % len(rotation)]
                    template = templates.get(tid, {})
                    sessions.append(Session(
                        sessionId   = _id(),
                        blockId     = "",   # set below after block created
                        weekNumber  = week_num,
                        dayNumber   = day_num,
                        sessionType = _infer_session_type(template.get("name", "Full Body")),
                        objective   = template.get("name", ""),
                        coachNote   = f"Session {tid}" if tid else "",
                        exercises   = _exercises_from_list(template.get("exercises"), is_deload),
                        status      = SessionStatus.PLANNED,
                    ))

            weeks.append(Week(
                weekId     = week_id,
                blockId    = "",   # set below
                weekNumber = week_num,
                sessions   = sessions,
                isDeload   = is_deload,
            ))

        # Create block (one block per phase for imported plans)
        block_id = _id()
        # Back-fill blockId into weeks and sessions
        for wk in weeks:
            object.__setattr__(wk, "blockId", block_id) if hasattr(wk, "__setattr__") else None
            wk.__dict__["blockId"] = block_id
            for sess in wk.sessions:
                sess.__dict__["blockId"] = block_id

        block = Block(
            blockId          = block_id,
            phaseId          = phase_id,
            blockName        = ph_data.get("name", f"Block {ph_idx + 1}"),
            blockNumber      = ph_idx + 1,
            blockGoal        = str(ph_data.get("focus", "")),
            weekCount        = phase_week_count,
            weeks            = weeks,
        )

        phases.append(Phase(
            phaseId           = phase_id,
            planId            = plan_id,
            phaseName         = str(ph_data.get("name", f"Phase {ph_idx + 1}")),
            phaseNumber       = ph_idx + 1,
            goal              = str(ph_data.get("focus", "")),
            expectedAdaptation= str(ph_data.get("focus", "")),
            startWeek         = current_week,
            endWeek           = current_week + phase_week_count - 1,
            blocks            = [block],
        ))

        current_week += phase_week_count

    # ── Milestones ───────────────────────────────────────────────────────────
    milestones = []
    for ms in (extracted.get("milestones") or []):
        milestones.append(Milestone(
            name        = str(ms.get("description", "Milestone")),
            targetDate  = "",
            targetValue = f"Week {ms.get('week', 1)}",
        ))

    # ── Assemble AnnualPlan ──────────────────────────────────────────────────
    plan = AnnualPlan(
        planId           = plan_id,
        userId           = user_id,
        planName         = f"Imported: {display_name}",
        name             = display_name,
        startDate        = now.strftime("%Y-%m-%d"),
        totalWeeks       = total_weeks,
        trainingDays     = training_days,
        phases           = phases,
        deloadWeeks      = sorted(deload_weeks),
        milestones       = milestones,
        status           = "active",
        createdAt        = now,
        lastModified     = now,
        generatedAt      = now,
        sourceDocumentId = doc_id,
    )

    plan_dict = plan.model_dump(mode="json")
    plan_dict["_has_sessions"] = has_sessions   # metadata for response only
    return plan_dict


# ── Logging helper ────────────────────────────────────────────────────────────
async def log_extraction(
    db,
    user_id: str,
    doc_id: str,
    input_chars: int,
    output_chars: int,
    latency_seconds: float,
    approx_cost_usd: float,
    success: bool,
    skeleton_mode: bool,
) -> None:
    """Write extraction metadata to db.llm_extractions."""
    try:
        record = {
            "userId":           user_id,
            "documentId":       doc_id,
            "inputChars":       input_chars,
            "outputChars":      output_chars,
            "inputTokensApprox":  round(input_chars  / 4),
            "outputTokensApprox": round(output_chars / 4),
            "latencySeconds":   latency_seconds,
            "approxCostUsd":    approx_cost_usd,
            "success":          success,
            "skeletonMode":     skeleton_mode,
            "createdAt":        datetime.now(timezone.utc),
        }
        await db.llm_extractions.insert_one(record)

        # Warn if over thresholds
        if latency_seconds > 90:
            logger.warning(
                "[LLM EXTRACT] SLOW extraction: user=%s doc=%s latency=%.1fs",
                user_id, doc_id, latency_seconds,
            )
        if approx_cost_usd > 0.50:
            logger.warning(
                "[LLM EXTRACT] HIGH COST extraction: user=%s doc=%s cost=$%.3f",
                user_id, doc_id, approx_cost_usd,
            )

        logger.info(
            "[LLM EXTRACT] user=%s doc=%s in=%d out=%d latency=%.1fs cost=$%.4f success=%s skeleton=%s",
            user_id, doc_id, input_chars, output_chars,
            latency_seconds, approx_cost_usd, success, skeleton_mode,
        )
    except Exception as exc:
        logger.warning("[LLM EXTRACT] Failed to log extraction: %s", exc)
