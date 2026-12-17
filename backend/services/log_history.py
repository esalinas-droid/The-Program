"""
log_history.py — pure helpers for surfacing logged training history.

Two consumers:
  * GET /api/log/last-used — "what did I use last time?" per exercise, with
    name-normalized matching plus a fuzzy fallback (program exercise names
    drift between sessions: "Bent over row (Wide feet)" vs "Posture Row").
  * Pocket Coach context — a compact per-date summary of recent sessions,
    replacing the old 5-log-row window that only ever showed today's sets.

Everything here is pure (no db): callers pass log documents already sorted
by date descending.
"""

import re
from typing import Any, Dict, List, Optional

# Tokens that carry no movement meaning — ignored when comparing names.
_FILLER_TOKENS = {
    "the", "a", "an", "with", "and", "or", "of", "to", "for", "on", "in",
    "variation", "alt", "alternative", "each", "per", "side", "sides",
    "left", "right", "l", "r", "b",
}

# Core movement words: two differently-named exercises that share one of these
# are treated as the same movement family for the fuzzy fallback
# ("Posture Row" ↔ "Bent over row (Wide feet)").
_MOVEMENT_WORDS = {
    "row", "rows", "squat", "squats", "bench", "press", "presses", "deadlift",
    "deadlifts", "pull", "pulls", "pulldown", "pullup", "pullups", "chinup",
    "chinups", "curl", "curls", "extension", "extensions", "raise", "raises",
    "fly", "flys", "flyes", "lunge", "lunges", "carry", "carries", "plank",
    "planks", "dip", "dips", "shrug", "shrugs", "thrust", "thrusts", "bridge",
    "bridges", "swing", "swings", "snatch", "clean", "jerk", "pushup",
    "pushups", "crunch", "crunches", "situp", "situps", "hinge", "march",
    "sprint", "sprints", "run", "bike", "rower", "ski", "sled", "pushdown",
    "pullover", "goodmorning", "rdl", "ohp", "facepull", "rollout", "stepup",
    "stepups", "hold", "walk", "jump", "jumps", "twist", "rotation",
}


def normalize_exercise_name(name: str) -> str:
    """Lowercase, strip punctuation, collapse whitespace."""
    cleaned = re.sub(r"[^a-z0-9]+", " ", (name or "").lower())
    return " ".join(cleaned.split())


def _tokens(norm_name: str) -> List[str]:
    return [t for t in norm_name.split() if t not in _FILLER_TOKENS]


def _set_payload(doc: Dict[str, Any]) -> Dict[str, Any]:
    """The fields the client needs to render one historical set."""
    out: Dict[str, Any] = {
        "weight": doc.get("weight") or 0,
        "reps": doc.get("reps") or 0,
    }
    for k in ("rpe", "weightUnit", "elapsedTime", "duration", "distance",
              "distanceUnit", "calories", "setIndex"):
        v = doc.get(k)
        if v is not None:
            out[k] = v
    return out


def group_last_used(docs: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """
    Group log docs (sorted date DESC) by normalized exercise name, keeping
    only each exercise's most recent date and that date's sets.
    """
    groups: Dict[str, Dict[str, Any]] = {}
    for d in docs:
        raw_name = d.get("exercise") or ""
        norm = normalize_exercise_name(raw_name)
        if not norm:
            continue
        date = str(d.get("date") or "")
        g = groups.get(norm)
        if g is None:
            groups[norm] = {"name": raw_name, "date": date, "sets": [_set_payload(d)]}
        elif g["date"] == date:
            g["sets"].append(_set_payload(d))
        # else: older date for an exercise we already have — skip
    for g in groups.values():
        g["sets"].sort(key=lambda s: s.get("setIndex") if s.get("setIndex") is not None else 999)
    return groups


def match_last_used(
    requested: List[str], groups: Dict[str, Dict[str, Any]]
) -> Dict[str, Optional[Dict[str, Any]]]:
    """
    For each requested exercise name, find its most recent logged session.

    Exact (normalized) match first. Otherwise a fuzzy fallback: a logged
    exercise whose meaningful tokens contain or are contained by the
    requested ones (score 2), or that shares the final movement word, e.g.
    "row" (score 1). Among equal scores the most recent date wins. Fuzzy
    matches are flagged exact=False so the UI can show which exercise the
    numbers actually came from and PR detection can ignore them.
    """
    results: Dict[str, Optional[Dict[str, Any]]] = {}
    for req in requested:
        rn = normalize_exercise_name(req)
        if not rn:
            results[req] = None
            continue
        g = groups.get(rn)
        if g is not None:
            results[req] = {"matchedName": g["name"], "date": g["date"],
                            "sets": g["sets"], "exact": True}
            continue
        r_tokens = _tokens(rn)
        if not r_tokens:
            results[req] = None
            continue
        r_set = set(r_tokens)
        r_moves = r_set & _MOVEMENT_WORDS
        best: Optional[Dict[str, Any]] = None
        best_key = (0, 0, "")
        for norm, cand in groups.items():
            c_tokens = _tokens(norm)
            if not c_tokens:
                continue
            c_set = set(c_tokens)
            if r_set <= c_set or c_set <= r_set:
                score = 2
            elif r_moves and (r_moves & c_set):
                score = 1
            else:
                continue
            # Larger token overlap beats recency ("Barbell Row" over "Row");
            # recency only breaks exact ties.
            key = (score, len(r_set & c_set), cand["date"])
            if key > best_key:
                best_key, best = key, cand
        if best is not None:
            results[req] = {"matchedName": best["name"], "date": best["date"],
                            "sets": best["sets"], "exact": False}
        else:
            results[req] = None
    return results


def _fmt_num(v: Any) -> str:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return str(v)
    return str(int(f)) if f.is_integer() else str(round(f, 2))


def _fmt_set(s: Dict[str, Any]) -> str:
    w = s.get("weight") or 0
    reps = s.get("reps") or 0
    if w:
        unit = "kg" if (s.get("weightUnit") or "").lower() == "kg" else ""
        return f"{_fmt_num(w)}{unit}×{_fmt_num(reps)}"
    if s.get("elapsedTime"):
        return f"{_fmt_num(s['elapsedTime'])}s"
    if s.get("duration"):
        return f"{_fmt_num(s['duration'])}{s.get('unit') or 's'}"
    if s.get("distance"):
        return f"{_fmt_num(s['distance'])}{s.get('distanceUnit') or ''}"
    if s.get("calories"):
        return f"{_fmt_num(s['calories'])}cal"
    if reps:
        return f"{_fmt_num(reps)} reps"
    return "done"


def format_recent_sessions(
    docs: List[Dict[str, Any]], max_dates: int = 10, char_budget: int = 4000
) -> str:
    """
    Compact multi-session summary for the coach prompt. docs are log rows
    sorted date DESC. Weights without a unit are lbs (legacy default).

    Example output:
      2026-12-09 (Training):
        Bent over row (Wide feet): 135×8, 135×8, 140×6 | RPE 7
        Plank: 60s, 60s
    """
    if not docs:
        return "No recent sessions logged."
    by_date: Dict[str, List[Dict[str, Any]]] = {}
    for d in docs:
        by_date.setdefault(str(d.get("date") or "?"), []).append(d)
    lines: List[str] = []
    total = 0
    for date in sorted(by_date.keys(), reverse=True)[:max_dates]:
        rows = by_date[date]
        session_type = next((r.get("sessionType") for r in rows if r.get("sessionType")), None)
        header = f"{date} ({session_type}):" if session_type else f"{date}:"
        block = [header]
        by_ex: Dict[str, List[Dict[str, Any]]] = {}
        for r in rows:
            by_ex.setdefault(r.get("exercise") or "?", []).append(r)
        for ex, sets_ in by_ex.items():
            sets_sorted = sorted(
                sets_, key=lambda s: s.get("setIndex") if s.get("setIndex") is not None else 999
            )
            parts = [_fmt_set(s) for s in sets_sorted[:8]]
            if len(sets_sorted) > 8:
                parts.append(f"+{len(sets_sorted) - 8} more")
            rpes = [s.get("rpe") for s in sets_sorted if s.get("rpe")]
            rpe_tag = f" | RPE {_fmt_num(max(rpes))}" if rpes else ""
            block.append(f"  {ex}: {', '.join(parts)}{rpe_tag}")
        chunk = "\n".join(block)
        if total + len(chunk) > char_budget and lines:
            break
        lines.append(chunk)
        total += len(chunk) + 1
    out = "\n".join(lines)
    return out + "\n(weights without a unit are lbs)"
