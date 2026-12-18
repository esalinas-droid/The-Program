"""
The Program — AI Plan Generator
Generates a structured 12-month training plan from onboarding intake data.
Maps goals to periodization models, builds phases/blocks/sessions with real exercises.
"""

from datetime import datetime, timedelta
from typing import List, Dict, Optional
import uuid
import logging
import random as _random
import hashlib as _hashlib
import math as _math
import re as _re
import dataclasses as _dc

from models.schemas import (
    AnnualPlan, Phase, Block, Week, Session, SessionExercise,
    TargetSet, WarmupProtocol, Milestone,
    GoalType, SessionType, ExerciseCategory, PhaseStatus, SessionStatus,
    IntakeRequest, CurrentLifts
)

logger = logging.getLogger(__name__)


_RNG = None  # seeded per-plan (from planId) for deterministic id + rotation output


def _id():
    if _RNG is not None:
        return "%012x" % _RNG.getrandbits(48)
    return str(uuid.uuid4())[:12]


# ─── Exercise Database ────────────────────────────────────────────────────────

EXERCISE_DB = {
    # Main pressing
    "Floor Press": {"pattern": "Push", "muscles": ["Chest", "Triceps"], "equipment": "Barbell", "cues": ["Pin shoulders back", "Pause on floor 1-count", "Drive through triceps"]},
    "Close-Grip Bench": {"pattern": "Push", "muscles": ["Triceps", "Chest"], "equipment": "Barbell", "cues": ["Elbows tucked", "Touch lower sternum"]},
    "2-Board Press": {"pattern": "Push", "muscles": ["Triceps", "Chest"], "equipment": "Barbell", "cues": ["Pause on boards", "Explosive lockout"]},
    "Incline Bench": {"pattern": "Push", "muscles": ["Upper Chest", "Shoulders"], "equipment": "Barbell", "cues": ["30-45° angle", "Drive head into bench"]},
    "Speed Bench": {"pattern": "Push", "muscles": ["Chest", "Triceps"], "equipment": "Barbell", "cues": ["EMOM", "Explosive off chest", "50-60% + bands/chains"]},

    # Main squatting
    "SSB Squat": {"pattern": "Squat", "muscles": ["Quads", "Upper Back"], "equipment": "Safety Squat Bar", "cues": ["Fight to stay upright", "Spread the floor"]},
    "Box Squat": {"pattern": "Squat", "muscles": ["Glutes", "Hamstrings", "Quads"], "equipment": "Barbell", "cues": ["Sit back", "Pause on box", "Explode up"]},
    "Front Squat": {"pattern": "Squat", "muscles": ["Quads", "Core"], "equipment": "Barbell", "cues": ["Elbows high", "Chest up"]},
    "Speed Squat": {"pattern": "Squat", "muscles": ["Quads", "Glutes"], "equipment": "Barbell", "cues": ["EMOM", "55-65% + bands", "Fast out of the hole"]},
    "Belt Squat": {"pattern": "Squat", "muscles": ["Quads", "Glutes"], "equipment": "Belt Squat Machine", "cues": ["Upright torso", "Full depth"]},

    # Main pulling
    "Block Pull": {"pattern": "Hinge", "muscles": ["Back", "Glutes", "Hamstrings"], "equipment": "Barbell", "cues": ["Pull slack out", "Drive hips through"]},
    "Deficit Deadlift": {"pattern": "Hinge", "muscles": ["Back", "Hamstrings", "Glutes"], "equipment": "Barbell", "cues": ["Hips low start", "Chest up off floor"]},
    "Speed Deadlift": {"pattern": "Hinge", "muscles": ["Back", "Glutes"], "equipment": "Barbell", "cues": ["60-70%", "Reset each rep", "Violent hip extension"]},
    "Romanian Deadlift": {"pattern": "Hinge", "muscles": ["Hamstrings", "Glutes"], "equipment": "Barbell", "cues": ["Soft knees", "Hinge at hips", "Bar close to body"]},

    # Supplemental / Accessories
    "Pendlay Row": {"pattern": "Pull", "muscles": ["Lats", "Upper Back"], "equipment": "Barbell", "cues": ["Dead stop each rep", "Chest to bar explosively"]},
    "Weighted Pull-Up": {"pattern": "Pull", "muscles": ["Lats", "Biceps"], "equipment": "Pull-Up Bar", "cues": ["Dead hang start", "Chin over bar"]},
    "Incline DB Press": {"pattern": "Push", "muscles": ["Upper Chest", "Shoulders"], "equipment": "Dumbbells", "cues": ["Control the eccentric", "45° incline"]},
    "DB Lateral Raise": {"pattern": "Isolation", "muscles": ["Side Delts"], "equipment": "Dumbbells", "cues": ["Slight forward lean", "Lead with elbows"]},
    "Tricep Pushdown": {"pattern": "Isolation", "muscles": ["Triceps"], "equipment": "Cable", "cues": ["Lock elbows at sides", "Full extension"]},
    "Hammer Curl": {"pattern": "Isolation", "muscles": ["Biceps", "Brachialis"], "equipment": "Dumbbells", "cues": ["Neutral grip", "Control both phases"]},
    "Face Pull": {"pattern": "Pull", "muscles": ["Rear Delts", "Rotator Cuff"], "equipment": "Cable", "cues": ["External rotate at top", "Squeeze rear delts"]},
    "Band Pull-Apart": {"pattern": "Pull", "muscles": ["Rear Delts"], "equipment": "Band", "cues": ["High reps", "Squeeze at end range"]},
    "GHR": {"pattern": "Hinge", "muscles": ["Hamstrings", "Glutes"], "equipment": "GHR Machine", "cues": ["Slow eccentric", "Squeeze glutes at top"]},
    "Reverse Hyper": {"pattern": "Hinge", "muscles": ["Glutes", "Lower Back"], "equipment": "Reverse Hyper Machine", "cues": ["Controlled swing", "Squeeze at top"]},
    "Back Extension": {"pattern": "Hinge", "muscles": ["Lower Back", "Glutes", "Hamstrings"], "equipment": "Bench", "cues": ["Hinge at the hips", "Squeeze glutes at top", "No lumbar hyperextension"]},
    "Walking Lunge": {"pattern": "Squat", "muscles": ["Quads", "Glutes", "Conditioning"], "equipment": "Bodyweight / Dumbbells", "cues": ["Long steps", "Knee tracks over toes", "Stay tall"]},
    "Rear Delt Raise": {"pattern": "Pull", "muscles": ["Rear Delts", "Upper Back"], "equipment": "Dumbbells", "cues": ["Light weight, high reps", "Lead with the elbows", "No swinging"]},
    "Goblet Squat": {"pattern": "Squat", "muscles": ["Quads", "Core"], "equipment": "Dumbbells", "cues": ["Elbows inside knees", "Chest up"]},
    "Bulgarian Split Squat": {"pattern": "Squat", "muscles": ["Quads", "Glutes"], "equipment": "Dumbbells", "cues": ["Front knee over toes", "Upright torso"]},
    "Ab Wheel": {"pattern": "Core", "muscles": ["Abs", "Core"], "equipment": "Ab Wheel", "cues": ["Brace hard", "Don't hyperextend"]},
    "Sled Push": {"pattern": "Carry", "muscles": ["Quads", "Conditioning"], "equipment": "Sled", "cues": ["Low handle", "Drive through legs"]},
    "Farmer Carry": {"pattern": "Carry", "muscles": ["Grip", "Core", "Traps"], "equipment": "Farmer Handles", "cues": ["Shoulders packed", "Short quick steps"]},

    # Strongman events
    "Log Press": {"pattern": "Push", "muscles": ["Shoulders", "Triceps"], "equipment": "Log", "cues": ["Clean to rack", "Dip and drive"]},
    "Axle Deadlift": {"pattern": "Hinge", "muscles": ["Back", "Grip"], "equipment": "Axle", "cues": ["Double overhand or mixed", "Pull slack out"]},
    "Yoke Walk": {"pattern": "Carry", "muscles": ["Core", "Legs", "Upper Back"], "equipment": "Yoke", "cues": ["Pick to hips", "Short fast steps"]},
    "Atlas Stone": {"pattern": "Hinge", "muscles": ["Full Body"], "equipment": "Atlas Stone", "cues": ["Lap first", "Extend hips hard"]},
    "Sandbag Carry": {"pattern": "Carry", "muscles": ["Core", "Grip"], "equipment": "Sandbag", "cues": ["Bear hug tight", "Stay upright"]},
}


# ─── Session Templates ────────────────────────────────────────────────────────


# ─── Injury Contraindication Filter ─────────────────────────────────────────

_INJURY_CONTRAINDICATIONS: Dict[str, List[str]] = {
    "Shoulder (general)":     ["Floor Press", "Speed Bench", "2-Board Press", "Close-Grip Bench", "Incline Bench", "Log Press", "Axle Press"],
    "Rotator Cuff":           ["Floor Press", "Speed Bench", "2-Board Press", "Log Press", "Axle Press", "DB Lateral Raise"],
    # Reverse Hyper is deliberately NOT listed here: it decompresses the lumbar
    # spine and is prescribed as prehab for this same injury. Listing it made the
    # two tables contradict each other — the apply path swapped it out as unsafe
    # and then added it straight back as rehab. Coach's ruling, Sept 2026.
    "Lower Back / Lumbar":    ["Block Pull", "Deficit Deadlift", "Romanian Deadlift", "Speed Deadlift"],
    "SI Joint / Pelvis":      ["Block Pull", "Deficit Deadlift", "Romanian Deadlift", "Speed Deadlift", "Bulgarian Split Squat"],
    "Hip / Hip Flexor":       ["Box Squat", "Bulgarian Split Squat", "Front Squat", "Yoke Walk", "Sled Push"],
    "Knee (general)":         ["Box Squat", "SSB Squat", "Bulgarian Split Squat", "Belt Squat", "Front Squat"],
    "Patellar Tendinitis":    ["Box Squat", "Front Squat", "Belt Squat"],
    "Ankle / Foot":           ["Box Squat", "Front Squat", "Sled Push"],
    "Elbow / Tennis Elbow":   ["Close-Grip Bench", "Tricep Pushdown", "Hammer Curl"],
    "Wrist / Forearm":        ["Close-Grip Bench", "SSB Squat"],
    # ── Previously missing entirely ───────────────────────────────────────────
    # These are all options the onboarding form offers, but the map only covered
    # nine of them — so a torn biceps (the classic atlas-stone injury), sciatica,
    # a hernia or post-surgical status changed nothing about the program at all.
    "Elbow":                  ["Close-Grip Bench", "Tricep Pushdown", "Hammer Curl", "Atlas Stone"],
    "Bicep":                  ["Atlas Stone", "Hammer Curl", "Weighted Pull-Up", "Sandbag Carry"],
    "Tricep":                 ["Close-Grip Bench", "Tricep Pushdown", "2-Board Press", "Log Press"],
    "Upper Back / Thoracic":  ["Yoke Walk", "Farmer Carry", "Weighted Pull-Up", "Barbell Row"],
    "Neck / Cervical":        ["Yoke Walk", "Farmer Carry", "Sandbag Carry"],
    "Groin / Adductor":       ["Box Squat", "Bulgarian Split Squat", "Sumo Deadlift", "Belt Squat"],
    "Hamstring":              ["Romanian Deadlift", "GHR", "Deficit Deadlift", "Speed Deadlift"],
    "Quad / Patellar":        ["Box Squat", "Front Squat", "Belt Squat", "Leg Press"],
    "Hernia / Core":          ["Atlas Stone", "Yoke Walk", "Sandbag Carry", "Ab Wheel", "Deficit Deadlift"],
    "Nerve / Sciatica":       ["Block Pull", "Deficit Deadlift", "Romanian Deadlift", "Speed Deadlift",
                               "Box Squat", "Reverse Hyper"],
    "Post-Surgical Rehab":    ["Atlas Stone", "Yoke Walk", "Deficit Deadlift", "Speed Deadlift",
                               "Box Squat", "Log Press", "Farmer Carry"],
    "Chronic / Systemic Pain": ["Deficit Deadlift", "Speed Deadlift", "Atlas Stone", "Yoke Walk"],
}

# How much to scale total working volume for an injured athlete. Severity and a
# 0-10 pain score are collected per injury during onboarding and were previously
# discarded client-side — a "mild, past" issue and a "severe, active" one produced
# identical programs.
_SEVERITY_VOLUME_MULT = {"mild": 0.90, "moderate": 0.80, "severe": 0.65}
_PAIN_VOLUME_MULT = [(7, 0.65), (4, 0.80), (1, 0.92)]   # (pain >= X, multiplier)


def _injury_volume_mult(injury_details) -> float:
    """Volume multiplier from the worst ACTIVE injury. 1.0 when uninjured."""
    if not injury_details:
        return 1.0
    worst = 1.0
    for d in injury_details:
        if not isinstance(d, dict) or d.get("status") != "active":
            continue
        m = _SEVERITY_VOLUME_MULT.get(str(d.get("severity", "")).lower(), 1.0)
        pain = d.get("painLevel")
        if isinstance(pain, (int, float)):
            for threshold, pm in _PAIN_VOLUME_MULT:
                if pain >= threshold:
                    m = min(m, pm)
                    break
        worst = min(worst, m)
    return worst

def _filter_injured(exercises: List[SessionExercise], injuries: List[str]) -> List[SessionExercise]:
    """Remove exercises contraindicated by user's active injuries."""
    blocked: set = set()
    for inj in injuries:
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked.update(ex_list)
    filtered = []
    for ex in exercises:
        if ex.name in blocked:
            sub = _safe_substitute(ex.name, blocked)
            if sub:
                ex.notes = (ex.notes or "") + f" [Swapped from {ex.name} — contraindicated by injury]"
                ex.name = sub
                new_cues = EXERCISE_DB.get(sub, {}).get("cues")
                if new_cues:
                    ex.cues = new_cues
            elif ex.category == ExerciseCategory.MAIN:
                # Keep the slot but flag it — an empty main lift is worse than a
                # flagged one, and the athlete can swap it themselves.
                ex.notes = (ex.notes or "") + " [Contraindicated by injury — pick a safe variation]"
            else:
                continue  # nothing safe available; drop the accessory
        filtered.append(ex)
    return filtered


def _safe_substitute(name: str, blocked: set) -> Optional[str]:
    """Another exercise training the same pattern that isn't contraindicated.

    The previous implementation had a dead branch (it tested for SUPPLEMENTAL
    inside a MAIN-only block), so blocked main lifts kept their original name and
    merely gained a note claiming they had been modified, while every blocked
    accessory was deleted with no replacement.
    """
    meta = EXERCISE_DB.get(name)
    if not meta:
        return None
    pattern = meta.get("pattern")
    if not pattern:
        return None
    for cand, cmeta in EXERCISE_DB.items():
        if cand == name or cand in blocked:
            continue
        if cmeta.get("pattern") == pattern:
            return cand
    return None


def _rehab_exercises(injury_details, blocked: set, limit: int = 2) -> List[SessionExercise]:
    """Prehab/rehab work for the athlete's active injuries.

    The app ships a full rehab protocol library (services/rehab_protocols.py)
    that the generator never called. This pulls gentle phase-1 work for each
    active injury so an injured athlete is actually given something to do about
    it, rather than just having exercises removed.
    """
    out: List[SessionExercise] = []
    if not injury_details:
        return out
    try:
        from services.rehab_protocols import resolve_injury_key, get_protocol
    except Exception:
        return out
    seen = set()
    for d in injury_details:
        if len(out) >= limit:
            break
        if not isinstance(d, dict) or d.get("status") != "active":
            continue
        try:
            key = resolve_injury_key(str(d.get("name", "")))
            protocol = get_protocol(key) or []
        except Exception:
            continue
        if not protocol:
            continue
        for item in (protocol[0].get("exercises") or []):
            nm = item.get("name")
            if not nm or nm in seen or nm in blocked:
                continue
            seen.add(nm)
            out.append(SessionExercise(
                sessionExerciseId=_id(), name=nm, category=ExerciseCategory.PREHAB,
                prescription=item.get("prescription", "as prescribed"),
                cues=[item["notes"]] if item.get("notes") else [],
                notes=f"Rehab — {key}",
                targetSets=[TargetSet(setNumber=1, targetReps=item.get("prescription", "1"), setType="work")],
            ))
            break   # one movement per injury keeps the session sane
    return out


def _has_equip(equipment: List[str], key: str) -> bool:
    """Check if equipment key matches any item in user's equipment list."""
    if not equipment:
        return False
    key_lower = key.lower()
    # Also match on individual words so a generator key like "farmers" still
    # matches the onboarding label "Farmer Handles" (it previously did not,
    # which made Farmer's Walk unreachable for every strongman athlete).
    key_stem = key_lower.rstrip("s")
    for e in equipment:
        e_lower = e.lower()
        if key_lower in e_lower or e_lower in key_lower:
            return True
        if any(w.rstrip("s") == key_stem for w in e_lower.replace("/", " ").split()):
            return True
    return False


# ── Specialty-equipment gating ────────────────────────────────────────────────
# Exercises that need gear from the onboarding specialty-equipment list, with
# the _has_equip key that unlocks them and a common-gym substitute used when
# the athlete doesn't have the gear. Strongman event gear (log, axle, yoke,
# stones, sandbag, farmer handles) is already gated at each call site.
_SPECIALTY_GEAR = {
    "SSB Squat":          "ssb",
    "GHR":                "ghr",
    "Reverse Hyper":      "reverse hyper",
    "Sled Push":          "sled",
    "Sled Drag":          "sled",
    "Backward Sled Drag": "sled",
    "Belt Squat":         "belt squat",
    "Band Pull-Apart":    "band",
}
_SPECIALTY_SUBS = {
    "SSB Squat":          "Box Squat",
    "GHR":                "Back Extension",
    "Reverse Hyper":      "Back Extension",
    "Sled Push":          "Walking Lunge",
    "Sled Drag":          "Walking Lunge",
    "Backward Sled Drag": "Walking Lunge",
    "Belt Squat":         "Goblet Squat",
    "Band Pull-Apart":    "Rear Delt Raise",
}


def _gear_ok(name: str, equipment: List[str]) -> bool:
    """True when the exercise needs no specialty gear or the athlete has it."""
    key = _SPECIALTY_GEAR.get(name)
    return key is None or _has_equip(equipment, key)


def _with_gear(name: str, equipment: List[str]) -> str:
    """The exercise itself when the athlete has its gear, else its substitute."""
    return name if _gear_ok(name, equipment) else _SPECIALTY_SUBS.get(name, name)


# ─── Strongman event maxes ────────────────────────────────────────────────────
# Event loads must be derived from EVENT capacity, never from a barbell lift.
# Deriving a yoke walk from a back squat (as this file used to) produces loads
# with no relationship to what the athlete can actually carry.
#
# When an athlete hasn't entered an event max we fall back to an estimate from
# the closest barbell lift using typical strongman ratios. That is a rough floor
# to keep the plan usable — the entered number is always preferred.
_DEFAULT_BARBELL = {"squat": 185.0, "bench": 135.0, "deadlift": 225.0}

_EVENT_FALLBACK_RATIO = {
    "yoke_walk":   ("squat",    1.25),   # loaded carries sit well above squat 1RM
    "farmer_walk": ("squat",    0.55),   # per hand
    "log_press":   ("bench",    0.75),
    "atlas_stone": ("deadlift", 0.60),
}


def _event_max(lifts: CurrentLifts, event: str) -> float:
    """The athlete's max for a strongman event, or a conservative estimate."""
    entered = getattr(lifts, event, None)
    if entered and entered > 0:
        return float(entered)
    ref_lift, ratio = _EVENT_FALLBACK_RATIO[event]
    ref = getattr(lifts, ref_lift, None) or _DEFAULT_BARBELL[ref_lift]
    return float(ref) * ratio


# Base percentages of the EVENT max. Phase intensity is applied on top of these
# by _apply_progression, so these describe a mid-block working session.
_EVENT_PCT = {"warmup": 0.50, "ramp": 0.70, "work": 0.85, "top": 0.92}

# Exercises whose prescription encodes a specific coaching intent (speed work,
# heavy event singles, explosive pulls). The generic accessory volume wave in
# _apply_progression must never reshape these into straight sets.
_NEVER_REWAVE = {
    "Atlas Stone", "Yoke Walk", "Farmer Carry", "Sandbag Carry", "Sled Push",
    "Log Press", "Axle Press", "Axle Deadlift",
    "Speed Deadlift", "Speed Squat", "Speed Bench",
}


# ─── Session Templates ────────────────────────────────────────────────────────

def _build_me_upper(lifts: CurrentLifts, unit: str,
                    goal: str = "strength",
                    injuries: List[str] = None,
                    equipment: List[str] = None,
                    ctx: "ProgContext" = None) -> List[SessionExercise]:
    injuries = injuries or []
    equipment = equipment or []
    bench_max = lifts.bench or 135

    # ── Goal-specific main exercise ───────────────────────────────────────────
    blocked_upper = set()
    for inj in injuries:
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked_upper.update(ex_list)

    if goal in ("strongman", "strongman_competition"):
        if _has_equip(equipment, "log") and "Log Press" not in blocked_upper:
            main_name, main_label = "Log Press", "Log clean & press"
        elif _has_equip(equipment, "axle") and "Axle Press" not in blocked_upper:
            main_name, main_label = "Axle Press", "Axle strict/push press"
            if "Axle Press" not in EXERCISE_DB:
                EXERCISE_DB["Axle Press"] = {"pattern": "Push", "muscles": ["Shoulders", "Triceps"], "equipment": "Axle", "cues": ["Clean to rack or from stands", "Full lockout overhead"]}
        elif "Incline Bench" not in blocked_upper:
            main_name, main_label = "Incline Bench", "Incline bench — overhead carry-over"
        else:
            main_name, main_label = "Close-Grip Bench", "Tricep/lockout strength"
    elif goal in ("powerlifting", "powerlifting_competition"):
        candidates = ["2-Board Press", "Close-Grip Bench", "Incline Bench", "Floor Press"]
        main_name = next((c for c in candidates if c not in blocked_upper), "Close-Grip Bench")
        main_label = "Competition bench variation"
    elif goal in ("hypertrophy", "bodybuilding"):
        candidates = ["Incline Bench", "Floor Press", "Incline DB Press", "Close-Grip Bench"]
        main_name = next((c for c in candidates if c not in blocked_upper), "Close-Grip Bench")
        main_label = "Hypertrophy pressing — control the eccentric"
    else:  # strength / general
        candidates = ["Floor Press", "2-Board Press", "Close-Grip Bench", "Incline Bench"]
        main_name = next((c for c in candidates if c not in blocked_upper), "Close-Grip Bench")
        main_label = "Rotate variation weekly"

    # Reference max for the chosen main lift. Overhead strongman implements are
    # loaded off the athlete's own overhead event max, NOT off their bench —
    # a bench press and a log clean & press are not interchangeable.
    if main_name in ("Log Press", "Axle Press"):
        press_ref = _event_max(lifts, "log_press")
    else:
        press_ref = bench_max

    # ── Rep/load scheme varies by goal ────────────────────────────────────────
    if goal in ("hypertrophy", "bodybuilding"):
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Light", targetReps="15", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(bench_max * 0.55)), targetReps="10", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(bench_max * 0.70)), targetReps="8", setType="work"),
            TargetSet(setNumber=4, targetLoad=str(int(bench_max * 0.75)), targetReps="8", setType="work"),
            TargetSet(setNumber=5, targetLoad=str(int(bench_max * 0.80)), targetReps="6-8", setType="work", targetRPE=8.0),
        ]
        main_prx = "5×8 — moderate load, controlled reps"
    else:
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Bar", targetReps="10", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(press_ref * 0.5)), targetReps="5", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(press_ref * 0.7)), targetReps="3", setType="ramp"),
            TargetSet(setNumber=4, targetLoad=str(int(press_ref * 0.85)), targetReps="1", setType="ramp"),
            TargetSet(setNumber=5, targetLoad=str(int(press_ref * 0.95)), targetReps="1", setType="work"),
            TargetSet(setNumber=6, targetLoad=str(int(press_ref * 1.0)) + "+", targetReps="1", setType="work", targetRPE=9.5),
        ]
        main_prx = "Work to 1RM"

    main_cues = EXERCISE_DB.get(main_name, {}).get("cues", [])

    # ── Supplemental ─────────────────────────────────────────────────────────
    if goal in ("strongman", "strongman_competition"):
        supp = [SessionExercise(
            sessionExerciseId=_id(), name="Weighted Pull-Up", category=ExerciseCategory.SUPPLEMENTAL,
            prescription="4×5-8 — lat strength for overhead stability",
            targetSets=[TargetSet(setNumber=i, targetReps="5-8", setType="work") for i in range(1, 5)],
        )]
    elif goal in ("hypertrophy", "bodybuilding"):
        supp = [SessionExercise(
            sessionExerciseId=_id(), name="DB Lateral Raise", category=ExerciseCategory.SUPPLEMENTAL,
            prescription="4×12-15 — superset with front raises",
            targetSets=[TargetSet(setNumber=i, targetReps="12-15", setType="work") for i in range(1, 5)],
        )]
    else:
        supp = [SessionExercise(
            sessionExerciseId=_id(), name="Pendlay Row", category=ExerciseCategory.SUPPLEMENTAL,
            prescription="4×6-8", cues=EXERCISE_DB["Pendlay Row"]["cues"],
            targetSets=[TargetSet(setNumber=i, targetLoad=str(int(bench_max * 0.7)), targetReps="6-8", setType="work") for i in range(1, 5)],
        )]

    exercises = [
        SessionExercise(
            sessionExerciseId=_id(), name=main_name, category=ExerciseCategory.MAIN,
            prescription=main_prx, cues=main_cues,
            targetSets=main_sets, notes=main_label, lastPerformance=f"{bench_max} × 1"
        ),
        *supp,
        SessionExercise(
            sessionExerciseId=_id(), name="Incline DB Press" if goal in ("hypertrophy", "bodybuilding") else "Tricep Pushdown",
            category=ExerciseCategory.ACCESSORY,
            prescription="3×10-12" if goal in ("hypertrophy", "bodybuilding") else "3×15-20",
            targetSets=[TargetSet(setNumber=i, targetReps="10-12" if goal in ("hypertrophy", "bodybuilding") else "15-20", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Hammer Curl", category=ExerciseCategory.ACCESSORY,
            prescription="3×12-15",
            targetSets=[TargetSet(setNumber=i, targetReps="12-15", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Face Pull", category=ExerciseCategory.PREHAB,
            prescription="3×15-20", cues=EXERCISE_DB["Face Pull"]["cues"],
            targetSets=[TargetSet(setNumber=i, targetReps="15-20", setType="work") for i in range(1, 4)],
            notes="Rear delt health — don't skip"
        ),
    ]
    return _apply_progression(_filter_injured(exercises, injuries), ctx)


def _build_me_lower(lifts: CurrentLifts, unit: str,
                    goal: str = "strength",
                    injuries: List[str] = None,
                    equipment: List[str] = None,
                    ctx: "ProgContext" = None) -> List[SessionExercise]:
    injuries = injuries or []
    equipment = equipment or []
    squat_max = lifts.squat or 185
    dl_max = lifts.deadlift or 225

    blocked_lower = set()
    for inj in injuries:
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked_lower.update(ex_list)

    # ── Goal-specific main exercise ───────────────────────────────────────────
    if goal in ("strongman", "strongman_competition"):
        if _has_equip(equipment, "yoke") and "Yoke Walk" not in blocked_lower:
            main_name = "Yoke Walk"
            main_prx = "Work to max 20m carry + heavy singles"
            main_label = "Yoke — pick to hips, short fast steps"
            yoke_max = _event_max(lifts, "yoke_walk")
            main_sets = [
                TargetSet(setNumber=1, targetLoad=str(int(yoke_max * _EVENT_PCT["warmup"])), targetReps="20m", setType="warmup"),
                TargetSet(setNumber=2, targetLoad=str(int(yoke_max * _EVENT_PCT["ramp"])),   targetReps="20m", setType="ramp"),
                TargetSet(setNumber=3, targetLoad=str(int(yoke_max * _EVENT_PCT["work"])),   targetReps="20m", setType="work",  targetRPE=7.0),
                TargetSet(setNumber=4, targetLoad=str(int(yoke_max * _EVENT_PCT["top"])),    targetReps="20m", setType="work",  targetRPE=8.0),
            ]
            main_cues = EXERCISE_DB["Yoke Walk"]["cues"]
        else:
            main_name = "Axle Deadlift" if _has_equip(equipment, "axle") else "Block Pull"
            main_prx = "Work to 1RM"
            main_label = "Strongman pull variation"
            main_sets = [
                TargetSet(setNumber=1, targetLoad="Bar", targetReps="5", setType="warmup"),
                TargetSet(setNumber=2, targetLoad=str(int(dl_max * 0.55)), targetReps="3", setType="warmup"),
                TargetSet(setNumber=3, targetLoad=str(int(dl_max * 0.75)), targetReps="2", setType="ramp"),
                TargetSet(setNumber=4, targetLoad=str(int(dl_max * 0.90)), targetReps="1", setType="ramp"),
                TargetSet(setNumber=5, targetLoad=str(int(dl_max * 1.00)), targetReps="1", setType="work", targetRPE=9.5),
            ]
            main_cues = EXERCISE_DB.get(main_name, {}).get("cues", [])
    elif goal in ("powerlifting", "powerlifting_competition"):
        candidates = [c for c in ["Box Squat", "Pause Squat", "Front Squat", "SSB Squat"]
                      if _gear_ok(c, equipment)]
        if "Pause Squat" not in EXERCISE_DB:
            EXERCISE_DB["Pause Squat"] = {"pattern": "Squat", "muscles": ["Quads", "Glutes"], "equipment": "Barbell", "cues": ["3s pause in hole", "Stay tight", "Drive knees out"]}
        main_name = next((c for c in candidates if c not in blocked_lower), "Box Squat")
        main_prx = "Work to 1RM — competition squat variation"
        main_label = "Competition squat building block"
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Bar", targetReps="10", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(squat_max * 0.5)), targetReps="5", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(squat_max * 0.7)), targetReps="3", setType="ramp"),
            TargetSet(setNumber=4, targetLoad=str(int(squat_max * 0.85)), targetReps="1", setType="ramp"),
            TargetSet(setNumber=5, targetLoad=str(int(squat_max * 1.0)) + "+", targetReps="1", setType="work", targetRPE=9.5),
        ]
        main_cues = EXERCISE_DB.get(main_name, {}).get("cues", [])
    elif goal in ("hypertrophy", "bodybuilding"):
        candidates = [c for c in ["Romanian Deadlift", "Bulgarian Split Squat", "SSB Squat"]
                      if _gear_ok(c, equipment)]
        main_name = next((c for c in candidates if c not in blocked_lower), "Romanian Deadlift")
        main_prx = "4×10-12 — controlled, feel the hamstrings"
        main_label = "Hypertrophy lower — build the posterior chain"
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Light", targetReps="15", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(dl_max * 0.45)), targetReps="12", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(dl_max * 0.55)), targetReps="10-12", setType="work"),
            TargetSet(setNumber=4, targetLoad=str(int(dl_max * 0.60)), targetReps="10-12", setType="work"),
            TargetSet(setNumber=5, targetLoad=str(int(dl_max * 0.65)), targetReps="8-10", setType="work", targetRPE=8.0),
        ]
        main_cues = EXERCISE_DB.get(main_name, {}).get("cues", [])
    else:  # strength / general
        candidates = [c for c in ["SSB Squat", "Box Squat", "Front Squat"]
                      if _gear_ok(c, equipment)]
        main_name = next((c for c in candidates if c not in blocked_lower), "Box Squat")
        main_prx = "Work to 1RM"
        main_label = "Rotate variation weekly"
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Bar", targetReps="10", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(squat_max * 0.5)), targetReps="5", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(squat_max * 0.7)), targetReps="3", setType="ramp"),
            TargetSet(setNumber=4, targetLoad=str(int(squat_max * 0.85)), targetReps="1", setType="ramp"),
            TargetSet(setNumber=5, targetLoad=str(int(squat_max * 1.0)) + "+", targetReps="1", setType="work", targetRPE=9.5),
        ]
        main_cues = EXERCISE_DB.get(main_name, {}).get("cues", [])

    # ── Supplemental ─────────────────────────────────────────────────────────
    if goal in ("strongman", "strongman_competition"):
        supp_name = "Atlas Stone" if (_has_equip(equipment, "stone") and "Atlas Stone" not in blocked_lower) else "Block Pull"
        if supp_name == "Atlas Stone":
            # Stones previously carried NO load at all — the athlete was told
            # "3×3-5 heavy" with no weight. Load them off their own stone max.
            stone_load = int(_event_max(lifts, "atlas_stone") * 0.85)
            supp_prx = f"3×3-5 @ {stone_load}{unit} — lap and extend"
            supp_sets = [TargetSet(setNumber=i, targetLoad=str(stone_load), targetReps="3-5",
                                   setType="work", targetRPE=7.5) for i in range(1, 4)]
        else:
            supp_prx = "3×3-5 — heavy"
            supp_sets = [TargetSet(setNumber=i, targetReps="3-5", setType="work") for i in range(1, 4)]
        supp = [SessionExercise(
            sessionExerciseId=_id(), name=supp_name, category=ExerciseCategory.SUPPLEMENTAL,
            prescription=supp_prx, cues=EXERCISE_DB.get(supp_name, {}).get("cues", []),
            targetSets=supp_sets,
        )]
    elif goal in ("hypertrophy", "bodybuilding"):
        supp = [SessionExercise(
            sessionExerciseId=_id(), name="Bulgarian Split Squat" if "Bulgarian Split Squat" not in blocked_lower else "GHR",
            category=ExerciseCategory.SUPPLEMENTAL,
            prescription="4×10-12/side", cues=EXERCISE_DB.get("Bulgarian Split Squat", {}).get("cues", []),
            targetSets=[TargetSet(setNumber=i, targetReps="10-12/side", setType="work") for i in range(1, 5)],
        )]
    else:
        supp = [SessionExercise(
            sessionExerciseId=_id(), name="Block Pull" if "Block Pull" not in blocked_lower else "Romanian Deadlift",
            category=ExerciseCategory.SUPPLEMENTAL,
            prescription="3×3-5", cues=EXERCISE_DB.get("Block Pull", {}).get("cues", []),
            targetSets=[TargetSet(setNumber=i, targetReps="3-5", setType="work") for i in range(1, 4)],
        )]

    exercises = [
        SessionExercise(
            sessionExerciseId=_id(), name=main_name, category=ExerciseCategory.MAIN,
            prescription=main_prx, cues=main_cues,
            targetSets=main_sets, notes=main_label,
            lastPerformance=f"{squat_max} × 1" if "Squat" in main_name or "Yoke" in main_name else f"{dl_max} × 1"
        ),
        *supp,
        SessionExercise(
            sessionExerciseId=_id(),
            name=(ham_acc := next((n for n in ("GHR", "Reverse Hyper", "Back Extension")
                                   if n not in blocked_lower and _gear_ok(n, equipment)), "Back Extension")),
            category=ExerciseCategory.ACCESSORY,
            prescription="3×12-15", cues=EXERCISE_DB.get(ham_acc, {}).get("cues", []),
            targetSets=[TargetSet(setNumber=i, targetReps="12-15", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Ab Wheel", category=ExerciseCategory.PREHAB,
            prescription="3×10-15",
            targetSets=[TargetSet(setNumber=i, targetReps="10-15", setType="work") for i in range(1, 4)],
        ),
    ]
    return _apply_progression(_filter_injured(exercises, injuries), ctx)


def _build_de_upper(lifts: CurrentLifts, unit: str,
                    goal: str = "strength",
                    injuries: List[str] = None,
                    equipment: List[str] = None,
                    ctx: "ProgContext" = None) -> List[SessionExercise]:
    injuries = injuries or []
    equipment = equipment or []
    bench_max = lifts.bench or 135
    speed_load = int(bench_max * 0.5)

    blocked = set()
    for inj in injuries:
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked.update(ex_list)

    if goal in ("strongman", "strongman_competition"):
        if _has_equip(equipment, "log") and "Log Press" not in blocked:
            main_name = "Log Press"
            main_prx = f"6×2 @ {speed_load}{unit} — speed + technique focus"
        else:
            main_name = "Speed Bench"
            main_prx = f"9×3 @ {speed_load}{unit}"
        main_cues = EXERCISE_DB.get(main_name, {}).get("cues", [])
        main_sets = [TargetSet(setNumber=i, targetLoad=str(speed_load), targetReps="2" if "Log" in main_name else "3", setType="work") for i in range(1, 7 if "Log" in main_name else 10)]
    elif goal in ("hypertrophy", "bodybuilding"):
        main_name = "Incline Bench" if "Incline Bench" not in blocked else "Floor Press"
        main_prx = f"4×8 @ {int(bench_max * 0.65)}{unit} — moderate load, control"
        main_cues = EXERCISE_DB.get(main_name, {}).get("cues", [])
        main_sets = [TargetSet(setNumber=i, targetLoad=str(int(bench_max * 0.65)), targetReps="8", setType="work") for i in range(1, 5)]
    else:
        main_name = "Speed Bench" if "Speed Bench" not in blocked else "Close-Grip Bench"
        main_prx = f"9×3 @ {speed_load}{unit}"
        main_cues = EXERCISE_DB.get(main_name, {}).get("cues", [])
        main_sets = [TargetSet(setNumber=i, targetLoad=str(speed_load), targetReps="3", setType="work") for i in range(1, 10)]

    exercises = [
        SessionExercise(
            sessionExerciseId=_id(), name=main_name, category=ExerciseCategory.MAIN,
            prescription=main_prx, cues=main_cues,
            targetSets=main_sets,
            notes="EMOM — every rep explosive" if goal not in ("hypertrophy", "bodybuilding") else "Control the negative"
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Weighted Pull-Up", category=ExerciseCategory.SUPPLEMENTAL,
            prescription="4×6-8",
            targetSets=[TargetSet(setNumber=i, targetReps="6-8", setType="work") for i in range(1, 5)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="DB Lateral Raise", category=ExerciseCategory.ACCESSORY,
            prescription="3×15-20",
            targetSets=[TargetSet(setNumber=i, targetReps="15-20", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Hammer Curl", category=ExerciseCategory.ACCESSORY,
            prescription="3×12-15",
            targetSets=[TargetSet(setNumber=i, targetReps="12-15", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Band Pull-Apart", category=ExerciseCategory.PREHAB,
            prescription="100 total",
            targetSets=[TargetSet(setNumber=1, targetReps="100 total", setType="work")],
        ),
    ]
    return _apply_progression(_filter_injured(exercises, injuries), ctx)


def _build_de_lower(lifts: CurrentLifts, unit: str,
                    goal: str = "strength",
                    injuries: List[str] = None,
                    equipment: List[str] = None,
                    ctx: "ProgContext" = None) -> List[SessionExercise]:
    injuries = injuries or []
    equipment = equipment or []
    squat_max = lifts.squat or 185
    dl_max = lifts.deadlift or 225
    speed_squat = int(squat_max * 0.55)
    speed_dl = int(dl_max * 0.65)

    blocked = set()
    for inj in injuries:
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked.update(ex_list)

    if goal in ("strongman", "strongman_competition"):
        # Events day — strongman specific
        if _has_equip(equipment, "farmers") and "Farmer Carry" not in blocked:
            # Speed carries off the athlete's own farmer's max, per hand.
            farmer_load = int(_event_max(lifts, "farmer_walk") * 0.70)
            main_name = "Farmer Carry"
            main_prx = f"6×30m @ {farmer_load}{unit}/hand — fast turns"
            main_sets = [TargetSet(setNumber=i, targetLoad=str(farmer_load), targetReps="30m", setType="work") for i in range(1, 7)]
        elif _has_equip(equipment, "yoke") and "Yoke Walk" not in blocked:
            yoke_speed = int(_event_max(lifts, "yoke_walk") * 0.65)
            main_name = "Yoke Walk"
            main_prx = f"6×20m @ {yoke_speed}{unit} — speed runs"
            main_sets = [TargetSet(setNumber=i, targetLoad=str(yoke_speed), targetReps="20m", setType="work") for i in range(1, 7)]
        else:
            main_name = "Sandbag Carry" if _has_equip(equipment, "sandbag") else "Sled Push"
            main_prx = "6×30m — strongman conditioning"
            main_sets = [TargetSet(setNumber=i, targetReps="30m", setType="work") for i in range(1, 7)]

        exercises = [
            SessionExercise(
                sessionExerciseId=_id(), name=main_name, category=ExerciseCategory.MAIN,
                prescription=main_prx, cues=EXERCISE_DB.get(main_name, {}).get("cues", []),
                targetSets=main_sets, notes="Events day — build speed and efficiency"
            ),
            SessionExercise(
                sessionExerciseId=_id(), name="Speed Deadlift" if "Speed Deadlift" not in blocked else "Romanian Deadlift",
                category=ExerciseCategory.SUPPLEMENTAL,
                prescription=f"6×1 @ {speed_dl}{unit} — reset each rep",
                targetSets=[TargetSet(setNumber=i, targetLoad=str(speed_dl), targetReps="1", setType="work") for i in range(1, 7)],
            ),
            SessionExercise(
                sessionExerciseId=_id(), name=_with_gear("Reverse Hyper", equipment),
                category=ExerciseCategory.ACCESSORY,
                prescription="3×15-20",
                cues=EXERCISE_DB.get(_with_gear("Reverse Hyper", equipment), {}).get("cues", []),
                targetSets=[TargetSet(setNumber=i, targetReps="15-20", setType="work") for i in range(1, 4)],
            ),
        ]
    elif goal in ("hypertrophy", "bodybuilding"):
        hip_thrust_name = "Hip Thrust"
        if "Hip Thrust" not in EXERCISE_DB:
            EXERCISE_DB["Hip Thrust"] = {"pattern": "Hinge", "muscles": ["Glutes", "Hamstrings"], "equipment": "Barbell", "cues": ["Drive through heels", "Full hip extension at top"]}
        exercises = [
            SessionExercise(
                sessionExerciseId=_id(), name="Romanian Deadlift" if "Romanian Deadlift" not in blocked else "GHR",
                category=ExerciseCategory.MAIN,
                prescription=f"4×10-12 @ {int(dl_max * 0.55)}{unit} — slow eccentric",
                cues=EXERCISE_DB.get("Romanian Deadlift", {}).get("cues", []),
                targetSets=[TargetSet(setNumber=i, targetLoad=str(int(dl_max * 0.55)), targetReps="10-12", setType="work") for i in range(1, 5)],
                notes="Feel the hamstrings stretch at the bottom"
            ),
            SessionExercise(
                sessionExerciseId=_id(), name=hip_thrust_name, category=ExerciseCategory.SUPPLEMENTAL,
                prescription="4×12-15 — glute squeeze at top",
                cues=EXERCISE_DB["Hip Thrust"]["cues"],
                targetSets=[TargetSet(setNumber=i, targetReps="12-15", setType="work") for i in range(1, 5)],
            ),
            SessionExercise(
                sessionExerciseId=_id(), name="Leg Press" if "Leg Press" not in blocked else "Goblet Squat",
                category=ExerciseCategory.ACCESSORY,
                prescription="3×15-20",
                targetSets=[TargetSet(setNumber=i, targetReps="15-20", setType="work") for i in range(1, 4)],
            ),
        ]
        if "Leg Press" not in EXERCISE_DB:
            EXERCISE_DB["Leg Press"] = {"pattern": "Squat", "muscles": ["Quads", "Glutes"], "equipment": "Machine", "cues": ["Full depth", "Drive through heels"]}
        if "Goblet Squat" not in EXERCISE_DB:
            EXERCISE_DB["Goblet Squat"] = {"pattern": "Squat", "muscles": ["Quads", "Core"], "equipment": "Dumbbells", "cues": ["Elbows inside knees", "Chest up"]}
    else:
        # Accommodating resistance only if the athlete actually has bands.
        has_bands = _has_equip(equipment, "bands")
        sq_prx = f"10×2 @ {speed_squat}{unit}" + ("+bands" if has_bands else "")
        sq_cues = [c for c in EXERCISE_DB.get("Speed Squat", {}).get("cues", [])
                   if has_bands or "band" not in c.lower()]
        rh_name = next((n for n in ("Reverse Hyper", "Back Extension")
                        if n not in blocked and _gear_ok(n, equipment)), "Back Extension")
        cond_name = next((n for n in ("Sled Push", "Farmer Carry", "Walking Lunge")
                          if n not in blocked and _gear_ok(n, equipment)
                          and (n != "Farmer Carry" or _has_equip(equipment, "farmer"))),
                         "Walking Lunge")
        cond_prx = {"Sled Push": "4×40yd", "Farmer Carry": "4×30m"}.get(cond_name, "4×20 steps")
        exercises = [
            SessionExercise(
                sessionExerciseId=_id(), name="Speed Squat" if "Speed Squat" not in blocked else "Box Squat",
                category=ExerciseCategory.MAIN,
                prescription=sq_prx, cues=sq_cues,
                targetSets=[TargetSet(setNumber=i, targetLoad=str(speed_squat), targetReps="2", setType="work") for i in range(1, 11)],
                notes="EMOM — fast out of the hole"
            ),
            SessionExercise(
                sessionExerciseId=_id(), name="Speed Deadlift" if "Speed Deadlift" not in blocked else "Romanian Deadlift",
                category=ExerciseCategory.SUPPLEMENTAL,
                prescription=f"8×1 @ {speed_dl}{unit}",
                targetSets=[TargetSet(setNumber=i, targetLoad=str(speed_dl), targetReps="1", setType="work") for i in range(1, 9)],
            ),
            SessionExercise(
                sessionExerciseId=_id(), name=rh_name, category=ExerciseCategory.ACCESSORY,
                prescription="3×15-20", cues=EXERCISE_DB.get(rh_name, {}).get("cues", []),
                targetSets=[TargetSet(setNumber=i, targetReps="15-20", setType="work") for i in range(1, 4)],
            ),
            SessionExercise(
                sessionExerciseId=_id(), name=cond_name, category=ExerciseCategory.ACCESSORY,
                prescription=cond_prx,
                targetSets=[TargetSet(setNumber=i, targetReps=cond_prx.split("×", 1)[1], setType="work") for i in range(1, 5)],
            ),
        ]
    return _apply_progression(_filter_injured(exercises, injuries), ctx)


# ─── Cardio / Conditioning Pool ───────────────────────────────────────────────
# Maps the athlete's cardioPreferences keys (profile/intake) to conditioning
# templates for GPP days and the event-day finisher. An empty or missing
# preference list keeps the long-standing Sled Push / Backward Sled Drag
# defaults, so existing users see no change.

CARDIO_POOL: Dict[str, Dict] = {
    "sled_work":    {"name": "Sled Push",              "prescription": "6×40yd",
                     "sets": 6,  "reps": "40yd",   "cues": []},
    "rowing":       {"name": "Rowing Machine",         "prescription": "5 × 2:00 moderate pace, 1:00 rest",
                     "sets": 5,  "reps": "2:00",   "cues": ["Legs, then back, then arms", "Long smooth strokes"]},
    "assault_bike": {"name": "Assault Bike",           "prescription": "10 × 0:30 hard / 1:00 easy spin",
                     "sets": 10, "reps": "0:30",   "cues": ["Push and pull the handles", "Settle your breathing on the easy minute"]},
    "jump_rope":    {"name": "Jump Rope",              "prescription": "8 × 1:00 on / 0:30 rest",
                     "sets": 8,  "reps": "1:00",   "cues": ["Stay light on your feet", "Spin the rope from the wrists"]},
    "incline_walk": {"name": "Incline Treadmill Walk", "prescription": "20 min steady — you can hold a conversation",
                     "sets": 1,  "reps": "20 min", "cues": ["Tall posture", "No hands on the rails"]},
    "running":      {"name": "Easy Run",               "prescription": "20 min at a conversational pace",
                     "sets": 1,  "reps": "20 min", "cues": ["Relaxed shoulders", "Keep it easy — this builds your engine"]},
    "boxing":       {"name": "Heavy Bag Rounds",       "prescription": "5 × 2:00 rounds, 1:00 rest",
                     "sets": 5,  "reps": "2:00",   "cues": ["Stay on your toes", "Breathe out on every punch"]},
    "swimming":     {"name": "Swim Intervals",         "prescription": "10 × 50m easy, rest as needed",
                     "sets": 10, "reps": "50m",    "cues": ["Long strokes", "Exhale in the water"]},
}


def _cardio_exercise(pref_key: str, category: ExerciseCategory = ExerciseCategory.ACCESSORY,
                     rpe: Optional[float] = None, note: str = "") -> SessionExercise:
    """Build a fresh SessionExercise from a CARDIO_POOL template."""
    tmpl = CARDIO_POOL[pref_key]
    return SessionExercise(
        sessionExerciseId=_id(), name=tmpl["name"], category=category,
        prescription=tmpl["prescription"],
        cues=list(tmpl.get("cues") or []),
        targetSets=[TargetSet(setNumber=i, targetReps=tmpl["reps"], setType="work", targetRPE=rpe)
                    for i in range(1, tmpl["sets"] + 1)],
        notes=note,
    )


def _build_gpp(ctx: "ProgContext" = None) -> List[SessionExercise]:
    prefs = [p for p in (ctx.cardio_prefs if ctx else []) if p in CARDIO_POOL]
    gw = (ctx.global_week if ctx else 1)
    if prefs:
        # Rotate through the athlete's chosen cardio on the GLOBAL week number.
        # ctx.block_number resets inside every phase — never key rotation off it.
        n_items = min(2, len(prefs))
        cardio = [_cardio_exercise(prefs[(gw - 1 + k) % len(prefs)]) for k in range(n_items)]
    else:
        # No preference recorded — sled work only if the athlete has a sled;
        # otherwise a no-equipment conditioning default.
        default_key = "sled_work" if _has_equip(ctx.equipment if ctx else [], "sled") else "incline_walk"
        cardio = [_cardio_exercise(default_key)]
    exercises = cardio + [
        SessionExercise(sessionExerciseId=_id(), name="Band Pull-Apart", category=ExerciseCategory.PREHAB, prescription="100 total",
            targetSets=[TargetSet(setNumber=1, targetReps="100 total", setType="work")]),
        SessionExercise(sessionExerciseId=_id(), name="Ab Wheel", category=ExerciseCategory.PREHAB, prescription="3×10-15",
            targetSets=[TargetSet(setNumber=i, targetReps="10-15", setType="work") for i in range(1, 4)]),
    ]
    return _apply_progression(exercises, ctx)


def _build_re_upper(lifts: CurrentLifts, unit: str,
                    goal: str = "hypertrophy",
                    injuries: List[str] = None,
                    equipment: List[str] = None,
                    ctx: "ProgContext" = None) -> List[SessionExercise]:
    """Repetition Effort Upper — volume pressing for Hypertrophy / General / Athletic."""
    injuries = injuries or []
    equipment = equipment or []
    bench_max = lifts.bench or 135

    blocked: set = set()
    for inj in injuries:
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked.update(ex_list)

    candidates = ["Incline Bench", "Floor Press", "Close-Grip Bench"]
    main_name = next((c for c in candidates if c not in blocked), "Close-Grip Bench")

    if goal in ("hypertrophy", "bodybuilding"):
        load_pct = 0.65
        main_prx = f"4×10-12 @ {int(bench_max * load_pct)}{unit} — controlled eccentric, feel the chest"
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Light", targetReps="15", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(bench_max * 0.50)), targetReps="12", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(bench_max * load_pct)), targetReps="10-12", setType="work"),
            TargetSet(setNumber=4, targetLoad=str(int(bench_max * load_pct)), targetReps="10-12", setType="work"),
            TargetSet(setNumber=5, targetLoad=str(int(bench_max * 0.70)), targetReps="8-10", setType="work", targetRPE=8.0),
            TargetSet(setNumber=6, targetLoad=str(int(bench_max * 0.75)), targetReps="8", setType="work", targetRPE=8.5),
        ]
    else:
        load_pct = 0.70
        main_prx = f"4×8-10 @ {int(bench_max * load_pct)}{unit} — building upper body base"
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Light", targetReps="12", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(bench_max * 0.55)), targetReps="8", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(bench_max * load_pct)), targetReps="8-10", setType="work"),
            TargetSet(setNumber=4, targetLoad=str(int(bench_max * load_pct)), targetReps="8-10", setType="work"),
            TargetSet(setNumber=5, targetLoad=str(int(bench_max * 0.75)), targetReps="6-8", setType="work", targetRPE=8.0),
        ]

    exercises = [
        SessionExercise(
            sessionExerciseId=_id(), name=main_name, category=ExerciseCategory.MAIN,
            prescription=main_prx,
            cues=EXERCISE_DB.get(main_name, {}).get("cues", []),
            targetSets=main_sets,
            notes="Control the eccentric — feel the chest stretch at the bottom of each rep",
            lastPerformance=f"{int(bench_max * load_pct)} × 10-12"
        ),
        SessionExercise(
            sessionExerciseId=_id(),
            name="Weighted Pull-Up" if "Weighted Pull-Up" not in blocked else "Pendlay Row",
            category=ExerciseCategory.SUPPLEMENTAL,
            prescription="4×8-10 — full ROM, dead-hang start",
            targetSets=[TargetSet(setNumber=i, targetReps="8-10", setType="work") for i in range(1, 5)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="DB Lateral Raise",
            category=ExerciseCategory.ACCESSORY,
            prescription="4×15-20 — squeeze at top, lead with elbows",
            targetSets=[TargetSet(setNumber=i, targetReps="15-20", setType="work") for i in range(1, 5)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Hammer Curl",
            category=ExerciseCategory.ACCESSORY,
            prescription="3×12-15 — neutral grip, control both phases",
            targetSets=[TargetSet(setNumber=i, targetReps="12-15", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Tricep Pushdown",
            category=ExerciseCategory.ACCESSORY,
            prescription="3×15-20 — pump work, elbows pinned at sides",
            targetSets=[TargetSet(setNumber=i, targetReps="15-20", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Face Pull",
            category=ExerciseCategory.PREHAB,
            prescription="3×20 — shoulder health, don't skip this one",
            cues=EXERCISE_DB["Face Pull"]["cues"],
            targetSets=[TargetSet(setNumber=i, targetReps="20", setType="work") for i in range(1, 4)],
        ),
    ]
    return _apply_progression(_filter_injured(exercises, injuries), ctx)


def _build_re_lower(lifts: CurrentLifts, unit: str,
                    goal: str = "hypertrophy",
                    injuries: List[str] = None,
                    equipment: List[str] = None,
                    ctx: "ProgContext" = None) -> List[SessionExercise]:
    """Repetition Effort Lower — volume squatting/hinging for Hypertrophy / General."""
    injuries = injuries or []
    equipment = equipment or []
    squat_max = lifts.squat or 185
    dl_max = lifts.deadlift or 225

    blocked: set = set()
    for inj in injuries:
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked.update(ex_list)

    if goal in ("hypertrophy", "bodybuilding"):
        candidates = ["Romanian Deadlift", "Bulgarian Split Squat", "Box Squat"]
        main_name = next((c for c in candidates if c not in blocked), "Romanian Deadlift")
        load_val = int(dl_max * 0.55)
        main_prx = f"4×10-12 @ {load_val}{unit} — slow eccentric, full hamstring stretch"
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Light", targetReps="15", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(dl_max * 0.40)), targetReps="12", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(dl_max * 0.55)), targetReps="10-12", setType="work"),
            TargetSet(setNumber=4, targetLoad=str(int(dl_max * 0.60)), targetReps="10-12", setType="work"),
            TargetSet(setNumber=5, targetLoad=str(int(dl_max * 0.65)), targetReps="8-10", setType="work", targetRPE=8.0),
        ]
    else:
        candidates = ["Romanian Deadlift", "Box Squat", "Bulgarian Split Squat"]
        main_name = next((c for c in candidates if c not in blocked), "Romanian Deadlift")
        load_val = int(squat_max * 0.65)
        main_prx = f"4×8-10 @ {load_val}{unit} — building lower body base"
        main_sets = [
            TargetSet(setNumber=1, targetLoad="Light", targetReps="12", setType="warmup"),
            TargetSet(setNumber=2, targetLoad=str(int(squat_max * 0.50)), targetReps="8", setType="warmup"),
            TargetSet(setNumber=3, targetLoad=str(int(squat_max * 0.65)), targetReps="8-10", setType="work"),
            TargetSet(setNumber=4, targetLoad=str(int(squat_max * 0.65)), targetReps="8-10", setType="work"),
            TargetSet(setNumber=5, targetLoad=str(int(squat_max * 0.70)), targetReps="6-8", setType="work", targetRPE=8.0),
        ]

    if "Hip Thrust" not in EXERCISE_DB:
        EXERCISE_DB["Hip Thrust"] = {
            "pattern": "Hinge", "muscles": ["Glutes", "Hamstrings"], "equipment": "Barbell",
            "cues": ["Drive through heels", "Full hip extension at top", "Pause and squeeze at top"],
        }

    exercises = [
        SessionExercise(
            sessionExerciseId=_id(), name=main_name, category=ExerciseCategory.MAIN,
            prescription=main_prx,
            cues=EXERCISE_DB.get(main_name, {}).get("cues", []),
            targetSets=main_sets,
            notes="Build the posterior chain — hamstrings and glutes are the foundation of lower body strength",
            lastPerformance=f"{load_val} × 10-12"
        ),
        SessionExercise(
            sessionExerciseId=_id(),
            name="Hip Thrust" if "Hip Thrust" not in blocked else _with_gear("GHR", equipment),
            category=ExerciseCategory.SUPPLEMENTAL,
            prescription="4×12-15 — glute focus, pause and squeeze at the top",
            cues=EXERCISE_DB.get("Hip Thrust", {}).get("cues", []),
            targetSets=[TargetSet(setNumber=i, targetReps="12-15", setType="work") for i in range(1, 5)],
        ),
        SessionExercise(
            sessionExerciseId=_id(),
            name="Bulgarian Split Squat" if "Bulgarian Split Squat" not in blocked else _with_gear("Belt Squat", equipment),
            category=ExerciseCategory.ACCESSORY,
            prescription="3×10-12/side — control the descent, knees track over toes",
            targetSets=[TargetSet(setNumber=i, targetReps="10-12/side", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name=_with_gear("GHR", equipment),
            category=ExerciseCategory.SUPPLEMENTAL,
            prescription="3×8-12 — hamstring focus, control the eccentric",
            cues=EXERCISE_DB.get(_with_gear("GHR", equipment), {}).get("cues", []),
            targetSets=[TargetSet(setNumber=i, targetReps="8-12", setType="work") for i in range(1, 4)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Ab Wheel",
            category=ExerciseCategory.PREHAB,
            prescription="3×10-15 — brace hard, don't hyperextend at the bottom",
            targetSets=[TargetSet(setNumber=i, targetReps="10-15", setType="work") for i in range(1, 4)],
        ),
    ]
    return _apply_progression(_filter_injured(exercises, injuries), ctx)


def _build_full_body(lifts: CurrentLifts, unit: str,
                     goal: str = "athletic",
                     injuries: List[str] = None,
                     equipment: List[str] = None,
                    ctx: "ProgContext" = None) -> List[SessionExercise]:
    """Full Body — compound push + pull + hinge + carry for Athletic / General."""
    injuries = injuries or []
    equipment = equipment or []
    bench_max = lifts.bench or 135
    squat_max = lifts.squat or 185
    dl_max = lifts.deadlift or 225

    blocked: set = set()
    for inj in injuries:
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked.update(ex_list)

    press_candidates = ["Incline Bench", "Floor Press", "Close-Grip Bench"]
    press_name = next((c for c in press_candidates if c not in blocked), "Close-Grip Bench")
    press_load = int(bench_max * 0.70)

    pull_name = "Weighted Pull-Up" if "Weighted Pull-Up" not in blocked else "Pendlay Row"

    lower_candidates = ["Romanian Deadlift", "Box Squat", "Bulgarian Split Squat"]
    lower_name = next((c for c in lower_candidates if c not in blocked), "Romanian Deadlift")
    lower_load = int(squat_max * 0.65) if ("Squat" in lower_name or "Split" in lower_name) else int(dl_max * 0.60)

    carry_name = ("Farmer Carry" if _has_equip(equipment, "farmer")
                  else "Sled Push" if _has_equip(equipment, "sled")
                  else "Walking Lunge")

    exercises = [
        SessionExercise(
            sessionExerciseId=_id(), name=press_name, category=ExerciseCategory.MAIN,
            prescription=f"4×8 @ {press_load}{unit} — explosive intent, full body power",
            cues=EXERCISE_DB.get(press_name, {}).get("cues", []),
            targetSets=[
                TargetSet(setNumber=1, targetLoad="Light", targetReps="12", setType="warmup"),
                TargetSet(setNumber=2, targetLoad=str(int(bench_max * 0.55)), targetReps="8", setType="warmup"),
                TargetSet(setNumber=3, targetLoad=str(press_load), targetReps="8", setType="work"),
                TargetSet(setNumber=4, targetLoad=str(press_load), targetReps="8", setType="work"),
                TargetSet(setNumber=5, targetLoad=str(int(bench_max * 0.75)), targetReps="6-8", setType="work", targetRPE=8.0),
            ],
            notes="Athletic pressing — strength meets speed. Every rep with explosive intent."
        ),
        SessionExercise(
            sessionExerciseId=_id(), name=lower_name, category=ExerciseCategory.SUPPLEMENTAL,
            prescription=f"4×8 @ {lower_load}{unit} — posterior chain drive",
            cues=EXERCISE_DB.get(lower_name, {}).get("cues", []),
            targetSets=[TargetSet(setNumber=i, targetLoad=str(lower_load), targetReps="8", setType="work") for i in range(1, 5)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name=pull_name, category=ExerciseCategory.SUPPLEMENTAL,
            prescription="4×8-10 — back work to balance the press volume",
            targetSets=[TargetSet(setNumber=i, targetReps="8-10", setType="work") for i in range(1, 5)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name=carry_name,
            category=ExerciseCategory.ACCESSORY,
            prescription="4×30m — conditioning and total body stability",
            cues=EXERCISE_DB.get(carry_name, {}).get("cues", []),
            targetSets=[TargetSet(setNumber=i, targetReps="30m", setType="work") for i in range(1, 5)],
        ),
        SessionExercise(
            sessionExerciseId=_id(), name="Ab Wheel", category=ExerciseCategory.PREHAB,
            prescription="3×10-12 — brace hard throughout, protect the lower back",
            targetSets=[TargetSet(setNumber=i, targetReps="10-12", setType="work") for i in range(1, 4)],
        ),
    ]
    return _apply_progression(_filter_injured(exercises, injuries), ctx)




# ─── Progression Engine (week / block / phase aware) ─────────────────────────
#
# Progression parameters live here as DATA (per-phase templates), not hardcoded
# inside the exercise builders. Each session's base exercises are built as before,
# then _apply_progression() mutates them per the (week, block, phase, deload)
# context. Only existing fields (name, cues, targetSets) are touched, so the
# generated plan document schema is unchanged and fully backward compatible.

# Deload reduction (template-level defaults)
DELOAD_LOAD_MULT = 0.90      # −10% working intensity on deload weeks
DELOAD_VOLUME_MULT = 0.60    # −40% working-set volume on deload weeks

# Per-phase progression parameters (DATA):
#   intensity : phase-level multiplier applied to every working load (% of 1RM)
#   meWave    : Max-Effort top-set multiplier within a block, indexed by week-in-block
#   deStep    : Dynamic-Effort weekly load step within a block (0.05 = +5%/week)
#   reStep    : Repetition-Effort weekly load creep within a block
#   accWave   : accessory volume wave (sets, reps) indexed by week-in-block
PHASE_PROGRESSION = {
    "Intro Phase":            {"intensity": 0.82, "meWave": [1.00, 1.025, 1.05, 1.05], "deStep": 0.05, "reStep": 0.025, "accWave": [(3, "12"), (3, "12"), (4, "10"), (4, "10")]},
    "Base Strength":          {"intensity": 0.88, "meWave": [1.00, 1.03, 1.05, 1.05],  "deStep": 0.05, "reStep": 0.025, "accWave": [(3, "12"), (4, "10"), (4, "10"), (4, "8")]},
    "Building Phase":         {"intensity": 0.93, "meWave": [1.00, 1.03, 1.06, 1.06],  "deStep": 0.05, "reStep": 0.03,  "accWave": [(3, "10"), (4, "10"), (4, "8"),  (5, "8")]},
    "Event Specialization":   {"intensity": 0.93, "meWave": [1.00, 1.03, 1.06, 1.06],  "deStep": 0.05, "reStep": 0.03,  "accWave": [(3, "10"), (4, "10"), (4, "8"),  (5, "8")]},
    "Strength Phase":         {"intensity": 0.97, "meWave": [1.00, 1.03, 1.06, 1.06],  "deStep": 0.06, "reStep": 0.03,  "accWave": [(3, "8"),  (4, "8"),  (4, "6"),  (4, "6")]},
    "Peaking":                {"intensity": 1.04, "meWave": [1.00, 1.03, 1.06, 1.06],  "deStep": 0.06, "reStep": 0.03,  "accWave": [(3, "6"),  (3, "5"),  (3, "5"),  (3, "5")]},
    "Competition Prep":       {"intensity": 1.02, "meWave": [1.00, 1.02, 1.04, 1.04],  "deStep": 0.04, "reStep": 0.02,  "accWave": [(2, "5"),  (2, "5"),  (2, "3"),  (2, "3")]},
    "Strength Consolidation": {"intensity": 0.85, "meWave": [1.00, 1.02, 1.03, 1.03],  "deStep": 0.04, "reStep": 0.02,  "accWave": [(3, "12"), (3, "10"), (3, "10"), (3, "10")]},
    "Off-Season":             {"intensity": 0.80, "meWave": [1.00, 1.02, 1.03, 1.03],  "deStep": 0.04, "reStep": 0.025, "accWave": [(3, "12"), (4, "12"), (4, "10"), (4, "10")]},
}
DEFAULT_PROGRESSION = {"intensity": 0.90, "meWave": [1.00, 1.03, 1.05, 1.05], "deStep": 0.05, "reStep": 0.025, "accWave": [(3, "12"), (3, "12"), (4, "10"), (4, "10")]}

# Target RPE for the top working set, by phase. Prescribing effort (not just a
# percentage of a number typed at signup) is what lets a session self-regulate on
# the day. Main lifts used to carry a hardcoded RPE 9.5 "grind to a max" on every
# single session of all 52 weeks, regardless of phase.
_PHASE_TOP_RPE = {
    "Intro Phase":            7.0,
    "Base Strength":          7.5,
    "Building Phase":         8.0,
    "Event Specialization":   8.0,
    "Strength Phase":         8.5,
    "Peaking":                8.5,
    "Competition Prep":       8.0,   # sharp into a meet, never grinding
    "Strength Consolidation": 7.0,
    "Off-Season":             7.0,
}
_DELOAD_RPE = 6.0
_DEFAULT_TOP_RPE = 8.0

# Experience was collected at onboarding and then ignored completely — a beginner
# and an elite competitor with the same 1RMs received identical programs. It now
# scales four things:
#   volume     — working sets per exercise
#   intensity  — how heavy relative to the phase target
#   topRPE     — how close to failure the top set goes
#   deloadEvery— how many weeks between deloads (advanced athletes accumulate
#                fatigue faster and need them more often)
_EXPERIENCE_SCALING = {
    "beginner":     {"volume": 0.75, "intensity": 0.92, "topRPE": -1.0, "deloadEvery": 5},
    "intermediate": {"volume": 1.00, "intensity": 1.00, "topRPE":  0.0, "deloadEvery": 4},
    "advanced":     {"volume": 1.15, "intensity": 1.03, "topRPE": +0.5, "deloadEvery": 4},
    "elite":        {"volume": 1.25, "intensity": 1.05, "topRPE": +0.5, "deloadEvery": 3},
}
_DEFAULT_EXPERIENCE = _EXPERIENCE_SCALING["intermediate"]


def _experience_params(experience: str) -> dict:
    return _EXPERIENCE_SCALING.get(str(experience or "").strip().lower(), _DEFAULT_EXPERIENCE)


def _recovery_volume_mult(sleep_hours, stress_level, occupation) -> float:
    """Accessory-volume multiplier from the athlete's recovery profile.

    Onboarding asks about sleep, stress and job and then ignored all three — an
    athlete sleeping 5 hours in survival mode on a construction site got the
    same weekly volume as a well-rested desk worker. Each factor trims the
    generic accessory volume (same lever the injury scaling uses); main-lift
    work is untouched. Values mirror the onboarding options exactly:
    sleep '5'/'6'/'7'/'8'/'9', stress low/moderate/high/very_high,
    occupation sedentary/active/manual. Floor at 0.80 so stacked factors can
    never gut a program.
    """
    mult = 1.0
    try:
        s = float(sleep_hours) if sleep_hours is not None else None
    except (TypeError, ValueError):
        s = None
    if s is not None and s > 0:
        if s < 6.0:
            mult *= 0.88
        elif s < 7.0:
            mult *= 0.95
    stress = str(stress_level or "").strip().lower()
    if stress == "very_high":
        mult *= 0.88
    elif stress == "high":
        mult *= 0.95
    if str(occupation or "").strip().lower() == "manual":
        mult *= 0.95
    return max(0.80, round(mult, 3))


# ── Weakness-targeted accessory work ─────────────────────────────────────────
# Onboarding collects primary weaknesses and never read them. Each selected
# weakness maps to accessory options; a non-deload session that carries a
# generic filler accessory gets ONE filler swapped for the week's weakness
# pick, rotating weekly through the athlete's selections so several weaknesses
# all keep coming back around. Prescriptions carry an RPE so the generic
# accessory volume wave leaves them alone. Session volume never grows — no
# filler to displace means no change.
_GENERIC_FILLER_ACCESSORIES = {"Hammer Curl", "DB Lateral Raise"}

# label (exact onboarding key) -> (side, [(exercise, reps, note), ...])
_WEAKNESS_ACCESSORIES = {
    "Off the chest / bottom ROM":          ("upper", [("Paused Bench Press", "8", "3-count pause on the chest"),
                                                      ("Incline DB Press", "10", None)]),
    "Tricep lockout (top half)":           ("upper", [("Close-Grip Bench", "8", None),
                                                      ("2-Board Press", "6", None)]),
    "Shoulder girdle / pec tie-in":        ("upper", [("Incline DB Press", "10", None),
                                                      ("Face Pull", "15", None)]),
    "Off the floor (deadlift / clean)":    ("lower", [("Deficit Deadlift", "5", "controlled off the floor"),
                                                      ("Pause Deadlift", "5", "2-count pause at the shin")]),
    "Knee / hip transition (mid-pull)":    ("lower", [("Block Pull", "5", "below-knee blocks"),
                                                      ("Pause Deadlift", "5", "pause at the knee")]),
    "Lockout / hip drive (deadlift)":      ("lower", [("Hip Thrust", "10", None),
                                                      ("Kettlebell Swing", "12", "hard hip snap")]),
    "Squat depth / the hole":              ("lower", [("Pause Squat", "5", "2-count in the hole"),
                                                      ("Goblet Squat", "10", "slow 3-count descent")]),
    "Upper back rounding under load":      ("any",   [("Pendlay Row", "8", None),
                                                      ("Good Morning", "8", None)]),
    "Core stability / bracing":            ("any",   [("Ab Wheel", "10", None),
                                                      ("Suitcase Carry", "30m", "per side")]),
    "Hip mobility / achieving depth":      ("lower", [("Goblet Squat", "10", "slow 3-count descent"),
                                                      ("Cossack Squat", "8", "per side")]),
    "Shoulder / overhead mobility":        ("upper", [("Face Pull", "15", None),
                                                      ("Band Pull-Apart", "20", None)]),
    "Overhead lockout & stability":        ("upper", [("Push Press", "5", None),
                                                      ("Overhead Carry", "20m", None)]),
    "Pressing strength (general upper)":   ("upper", [("Close-Grip Bench", "8", None),
                                                      ("DB Shoulder Press", "10", None)]),
    "Posterior chain (hamstrings/glutes)": ("lower", [("Romanian Deadlift", "8", None),
                                                      ("Reverse Hyper", "12", None)]),
    "Grip strength / forearm endurance":   ("any",   [("Farmer Carry", "30m", "heavy, no straps"),
                                                      ("Dead Hang", "30s", "max hold")]),
    "Conditioning / work capacity":        ("any",   [("Sled Drag", "40m", "steady pace"),
                                                      ("Kettlebell Swing", "15", None)]),
    # "Mental / confidence under maximal" is coaching, not an exercise swap —
    # the Pocket Coach owns it.
}


def _session_side(exercises) -> str:
    """'upper', 'lower' or 'mixed', judged from the session's main/supplemental
    lift names. Heuristic on purpose: it only steers which weakness fits."""
    names = " ".join(
        e.name.lower() for e in exercises
        if e.category in (ExerciseCategory.MAIN, ExerciseCategory.SUPPLEMENTAL)
    )
    upper = any(k in names for k in ("bench", "press", "row", "pull-up", "dip", "log", "axle"))
    lower = any(k in names for k in ("squat", "deadlift", "yoke", "stone", "farmer",
                                     "sled", "hyper", "good morning", "swing", "lunge"))
    if upper and lower:
        return "mixed"
    return "upper" if upper else ("lower" if lower else "mixed")


def _swap_weakness_accessory(exercises, ctx) -> None:
    """Swap one generic filler accessory for this week's weakness-targeted pick."""
    pool = [w for w in ctx.weaknesses if w in _WEAKNESS_ACCESSORIES]
    if not pool:
        return
    side = _session_side(exercises)
    # Rotate the starting weakness week by week, then take the first that fits.
    start = (ctx.global_week - 1) % len(pool)
    for weakness in pool[start:] + pool[:start]:
        target_side, options = _WEAKNESS_ACCESSORIES[weakness]
        if target_side != "any" and side != "mixed" and side != target_side:
            continue
        existing = {e.name for e in exercises}
        for k in range(len(options)):
            # Alternate between a weakness's options block by block.
            name, reps, note = options[(ctx.block_number - 1 + k) % len(options)]
            if name in ctx.blocked or name in existing:
                continue
            note_txt = (note + " — " if note else "") + f"targets your weakness: {weakness}"
            replacement = SessionExercise(
                sessionExerciseId=_id(), name=name, category=ExerciseCategory.ACCESSORY,
                prescription=f"3×{reps} @ RPE 7-8",
                targetSets=[TargetSet(setNumber=i, targetReps=reps, targetRPE=7.5, setType="work")
                            for i in range(1, 4)],
                notes=note_txt,
            )
            for idx, ex in enumerate(exercises):
                if ex.category == ExerciseCategory.ACCESSORY and ex.name in _GENERIC_FILLER_ACCESSORIES:
                    exercises[idx] = replacement
                    return
            return  # no filler on this session — never inflate volume
        return

# Per-block deload scheduling (template-level DATA):
#   The final week of every block is a deload, EXCEPT for blocks that are this
#   short (they are effectively tapers/short blocks) and phases listed as opting out.
MIN_WEEKS_FOR_BLOCK_DELOAD = 2          # blocks of ≤2 weeks get no deload week
PHASE_NO_BLOCK_DELOAD = {"Competition Prep"}  # phases that opt out of per-block deloads


def _phase_prog_params(phase_name: str) -> dict:
    return PHASE_PROGRESSION.get(phase_name, DEFAULT_PROGRESSION)


# ─── Competition scheduling ───────────────────────────────────────────────────

# Phases that carry the athlete INTO a meet, in the order they must appear at the
# end of the plan. Everything before these gets compressed to make room.
_PEAK_TAIL = ["Event Specialization", "Peaking", "Competition Prep"]
_MIN_TAPER_WEEKS = 2


def _weeks_until(comp_date, start_date=None) -> Optional[int]:
    """Whole weeks from the program start to the meet, or None if unusable.

    The onboarding field is free text ("e.g. November 2025"), so several formats
    are accepted. Anything unparseable, in the past, or beyond a year returns
    None and the plan falls back to the standard template.
    """
    if not comp_date:
        return None
    from datetime import datetime as _dt
    text = str(comp_date).strip()
    parsed = None
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%m/%d/%Y", "%d/%m/%Y", "%B %Y", "%b %Y", "%B %d, %Y", "%b %d, %Y"):
        try:
            parsed = _dt.strptime(text[:len(_dt.now().strftime(fmt)) + 6], fmt)
            break
        except Exception:
            try:
                parsed = _dt.strptime(text, fmt)
                break
            except Exception:
                continue
    if parsed is None:
        return None
    try:
        start = _dt.strptime(str(start_date)[:10], "%Y-%m-%d") if start_date else _dt.now()
    except Exception:
        start = _dt.now()
    days = (parsed - start).days
    if days < 7 or days > 370:
        return None
    return max(1, days // 7)


def _fit_phases_to_meet(templates: List[dict], weeks_out: int) -> List[dict]:
    """Compress the phase template so the competition phases end on the meet.

    Late phases (the peak/taper tail) are protected and shrink last; early base
    phases absorb the compression. Very short runways drop the base work
    entirely — there is no point starting an 8-week base block 3 weeks out.
    """
    tmpl = [dict(t) for t in templates]
    tail_idx = [i for i, t in enumerate(tmpl) if t["name"] in _PEAK_TAIL]
    if not tail_idx:
        return templates

    first_tail = min(tail_idx)
    head, tail = tmpl[:first_tail], tmpl[first_tail:]
    # Anything after Competition Prep (off-season etc.) keeps its place but is
    # not part of the run-in to the meet.
    prep_pos = max((i for i, t in enumerate(tail) if t["name"] == "Competition Prep"), default=len(tail) - 1)
    run_in, after = tail[:prep_pos + 1], tail[prep_pos + 1:]

    run_in_weeks = sum(t["weeks"] for t in run_in)
    head_weeks = sum(t["weeks"] for t in head)

    def _allocate(phases: List[dict], total: int) -> List[dict]:
        """Split `total` weeks across phases proportionally, landing exactly.
        Phases that round down to zero are dropped — better to skip a block than
        to schedule a meaningless one-week version of it."""
        if total <= 0 or not phases:
            return []
        base = sum(p["weeks"] for p in phases)
        alloc = [max(0, int(round(p["weeks"] / base * total))) for p in phases]
        # Correct rounding drift so the total is exact.
        while sum(alloc) > total:
            alloc[alloc.index(max(alloc))] -= 1
        while sum(alloc) < total:
            alloc[alloc.index(max(alloc))] += 1
        out = []
        for p, w in zip(phases, alloc):
            if w > 0:
                p["weeks"] = w
                out.append(p)
        return out

    if weeks_out <= run_in_weeks:
        # Short runway: drop base work entirely and squeeze the run-in, always
        # protecting a taper of at least _MIN_TAPER_WEEKS (or the whole runway
        # if the meet is closer than that).
        taper = min(_MIN_TAPER_WEEKS, weeks_out)
        earlier = _allocate(run_in[:-1], weeks_out - taper)
        run_in[-1]["weeks"] = taper
        return earlier + [run_in[-1]] + after

    # Enough room: keep the run-in intact, compress the base phases to fit.
    head = _allocate(head, weeks_out - run_in_weeks) if head_weeks else []
    return head + run_in + after


# Max-Effort main-lift variation pools by movement pattern (weekly rotation).
ROTATION_POOLS = {
    "Squat": ["Box Squat", "SSB Squat", "Front Squat", "Belt Squat"],
    "Hinge": ["Block Pull", "Deficit Deadlift", "Romanian Deadlift"],
    "Push":  ["Floor Press", "2-Board Press", "Close-Grip Bench", "Incline Bench"],
}


@_dc.dataclass
class ProgContext:
    week_in_block: int = 1
    global_week: int = 1
    block_number: int = 1
    phase_index: int = 0
    phase_name: str = ""
    is_deload: bool = False
    plan_id: str = ""
    params: dict = _dc.field(default_factory=lambda: dict(DEFAULT_PROGRESSION))
    is_speed: bool = False
    is_max_effort: bool = False
    blocked: set = _dc.field(default_factory=set)
    # Athlete-specific scaling (experience level + active injury severity)
    exp: dict = _dc.field(default_factory=lambda: dict(_DEFAULT_EXPERIENCE))
    injury_volume_mult: float = 1.0
    injury_details: list = _dc.field(default_factory=list)
    # Recovery profile (sleep/stress/occupation) volume scaling, resolved once
    recovery_volume_mult: float = 1.0
    # Athlete's selected primary weaknesses (exact onboarding labels)
    weaknesses: list = _dc.field(default_factory=list)
    is_first_session_of_week: bool = False
    # Athlete's chosen cardio types (CARDIO_POOL keys); empty = default cardio
    cardio_prefs: list = _dc.field(default_factory=list)
    # Specialty equipment labels from onboarding (for gear-gated defaults)
    equipment: list = _dc.field(default_factory=list)


def _blocked_set(injuries) -> set:
    """Set of exercises contraindicated by the user's injuries (reuses the
    same contraindication map the builders use for selection)."""
    blocked: set = set()
    for inj in (injuries or []):
        for key, ex_list in _INJURY_CONTRAINDICATIONS.items():
            if key.lower() in inj.lower() or inj.lower() in key.lower():
                blocked.update(ex_list)
    return blocked


def _wave(seq, week_in_block):
    if not seq:
        return None
    return seq[min(week_in_block - 1, len(seq) - 1)]


def _load_mult(ctx: "ProgContext") -> float:
    """Multiplier applied to a working load for this session's context."""
    p = ctx.params
    # Experience shifts how heavy the phase target actually lands — a beginner
    # trains the same phase further from their max than an elite competitor.
    m = p.get("intensity", 1.0) * ctx.exp.get("intensity", 1.0)
    if ctx.is_deload:
        return m * DELOAD_LOAD_MULT
    if ctx.is_speed:
        return m * (1 + p.get("deStep", 0.0) * (ctx.week_in_block - 1))
    if ctx.is_max_effort:
        return m * (_wave(p.get("meWave"), ctx.week_in_block) or 1.0)
    return m * (1 + p.get("reStep", 0.0) * (ctx.week_in_block - 1))


def _scale_load(val, mult):
    """Scale a numeric targetLoad string by mult; leave 'Bar'/'Light'/None as-is.
    Preserves a trailing '+' (e.g. a top-single '405+')."""
    if not isinstance(val, str):
        return val
    s = val.strip()
    if not s:
        return val
    suffix = ""
    core = s
    if core.endswith("+"):
        suffix = "+"
        core = core[:-1].strip()
    try:
        return str(int(round(float(core) * mult))) + suffix
    except (ValueError, TypeError):
        return val


def _is_plain_rep(sets) -> bool:
    """True if every set's targetReps is a plain rep count / range (no units like
    'm', 'yd', 'total', '/side'), so it is safe to apply an accessory volume wave."""
    if not sets:
        return False
    for s in sets:
        r = str(s.targetReps or "")
        if not _re.fullmatch(r"\d+(-\d+)?", r):
            return False
    return True


def _rotate_main(current_name, ctx: "ProgContext"):
    """Deterministically rotate a Max-Effort main lift to another variation in its
    movement-pattern pool. Seeded from planId so a plan regenerates identically;
    injury-blocked variations are excluded."""
    pat = EXERCISE_DB.get(current_name, {}).get("pattern")
    pool = ROTATION_POOLS.get(pat)
    if not pool or current_name not in pool:
        return None  # only rotate exercises that belong to a rotation pool
    avail = [x for x in pool if x not in ctx.blocked and _gear_ok(x, ctx.equipment)]
    if not avail:
        return None
    base = int(_hashlib.md5((ctx.plan_id + pat).encode()).hexdigest(), 16)
    idx = (base + (ctx.global_week - 1)) % len(avail)
    return avail[idx]


def _apply_progression(exercises, ctx):
    """Apply week/block/phase progression to a base session's exercises.

    - Max-Effort main-lift variation rotation (deterministic, injury-aware)
    - Load scaling: phase intensity × weekly progression (DE +%/wk, ME top-set
      wave, RE creep) × deload reduction
    - Accessory volume waves (sets/reps by week-in-block)
    - Deload weeks: reduced load AND reduced working-set volume
    Only existing fields are mutated — schema stays backward compatible.
    """
    if ctx is None:
        return exercises

    p = ctx.params

    # 1. Max-Effort main-lift variation rotation
    if ctx.is_max_effort:
        for ex in exercises:
            if ex.category == ExerciseCategory.MAIN:
                new_name = _rotate_main(ex.name, ctx)
                if new_name and new_name != ex.name:
                    ex.name = new_name
                    new_cues = EXERCISE_DB.get(new_name, {}).get("cues")
                    if new_cues:
                        ex.cues = new_cues

    # 2. Load scaling
    mult = _load_mult(ctx)
    for ex in exercises:
        for st in ex.targetSets:
            if st.setType in ("work", "ramp"):
                st.targetLoad = _scale_load(st.targetLoad, mult)

    # 3. Accessory volume wave (training weeks only)
    #
    # This wave only applies to GENERIC accessory work. It used to be applied to
    # every SUPPLEMENTAL/ACCESSORY exercise, which destroyed deliberately-written
    # prescriptions and replaced them with a blanket (sets, reps) pair — turning
    # "Speed Deadlift 6×1 @65%, reset each rep" into 3×12, and "Atlas Stone 3×3-5
    # heavy" into 3 sets of 12. A prescription written by the session builder is
    # a coaching decision and must never be bulk-rewritten.
    if not ctx.is_deload:
        wave = _wave(p.get("accWave"), ctx.week_in_block)
        if wave:
            n_sets, reps = wave
            for ex in exercises:
                if ex.category not in (ExerciseCategory.SUPPLEMENTAL, ExerciseCategory.ACCESSORY):
                    continue
                if ex.name in _NEVER_REWAVE:
                    continue
                ws = [s for s in ex.targetSets if s.setType == "work"]
                # Only reshape sets that carry no coached intent: no RPE target
                # and a plain rep count. Anything with a prescribed RPE, a speed/
                # distance/time scheme, or an explicit load progression is left alone.
                if not _is_plain_rep(ws):
                    continue
                if any(s.targetRPE is not None for s in ws):
                    continue
                load = ws[0].targetLoad
                ex.targetSets = [
                    TargetSet(setNumber=i + 1, targetLoad=load, targetReps=reps, setType="work")
                    for i in range(n_sets)
                ]

    # 3b. Athlete-specific volume: experience level, active-injury severity and
    #     recovery profile (sleep/stress/occupation). Beginners get less total
    #     work, advanced/elite athletes more; poor recovery trims it regardless.
    vol_mult = ctx.exp.get("volume", 1.0) * ctx.injury_volume_mult * ctx.recovery_volume_mult
    if not ctx.is_deload and abs(vol_mult - 1.0) > 0.01:
        for ex in exercises:
            if ex.category not in (ExerciseCategory.SUPPLEMENTAL, ExerciseCategory.ACCESSORY):
                continue
            ws = [s for s in ex.targetSets if s.setType == "work"]
            others = [s for s in ex.targetSets if s.setType != "work"]
            if len(ws) <= 1:
                continue
            keep = max(1, min(len(ws), int(round(len(ws) * vol_mult))))
            ex.targetSets = others + ws[:keep]
            for i, st in enumerate(ex.targetSets):
                st.setNumber = i + 1

    # 3c. Rehab work for active injuries (first session of the week only, so it
    #     supports training rather than dominating it).
    if ctx.injury_details and ctx.is_first_session_of_week:
        existing = {e.name for e in exercises}
        for rex in _rehab_exercises(ctx.injury_details, ctx.blocked):
            if rex.name not in existing:
                exercises.append(rex)

    # 3d. Weakness-targeted accessory work: swap one generic filler accessory
    #     for an exercise aimed at one of the athlete's selected weaknesses.
    if ctx.weaknesses and not ctx.is_deload:
        _swap_weakness_accessory(exercises, ctx)

    # 4. RPE targets on main-lift work sets.
    #    Prescribe effort so the session self-regulates on the day. Deliberate
    #    RPEs already set by a session builder (e.g. block-specific event work)
    #    are preserved; only missing targets and legacy "grind to 9.5" values
    #    are replaced.
    top_rpe = _DELOAD_RPE if ctx.is_deload else _PHASE_TOP_RPE.get(ctx.phase_name, _DEFAULT_TOP_RPE)
    if not ctx.is_deload:
        top_rpe = max(6.0, min(9.0, top_rpe + ctx.exp.get("topRPE", 0.0)))
    for ex in exercises:
        if ex.category != ExerciseCategory.MAIN:
            continue
        work = [s for s in ex.targetSets if s.setType == "work"]
        for i, st in enumerate(work):
            is_top = (i == len(work) - 1)
            if st.targetRPE is None or st.targetRPE >= 9.0:
                st.targetRPE = top_rpe if is_top else max(6.0, round(top_rpe - 1.0, 1))

    # 5. Deload volume cut (all exercises)
    if ctx.is_deload:
        for ex in exercises:
            ws = [s for s in ex.targetSets if s.setType == "work"]
            non_ws = [s for s in ex.targetSets if s.setType != "work"]
            keep = max(1, _math.ceil(len(ws) * DELOAD_VOLUME_MULT))
            ex.targetSets = non_ws + ws[:keep]
            for i, st in enumerate(ex.targetSets):
                st.setNumber = i + 1

    return exercises



# ─── Warmup Templates ────────────────────────────────────────────────────────

WARMUPS = {
    "upper": WarmupProtocol(label="Upper Body Warm-Up", duration="8-10 min", steps=[
        "Band pull-aparts × 25", "Shoulder dislocates × 15", "Light DB press × 12", "Face pull × 15", "Empty bar press × 10"
    ]),
    "lower": WarmupProtocol(label="Lower Body Warm-Up", duration="10 min", steps=[
        "Hip circles × 10/side", "Goblet squat × 10", "Band walks × 15/side", "Hip flexor stretch × 30s/side", "Empty bar squat × 10"
    ]),
    "gpp": WarmupProtocol(label="General Warm-Up", duration="5 min", steps=[
        "Light jog 2 min", "Dynamic stretching", "Band pull-aparts × 20"
    ]),
}


# ─── Session Builder ──────────────────────────────────────────────────────────

def _build_session(session_type: SessionType, lifts: CurrentLifts, unit: str, week: int, day: int, block_id: str,
                   goal: str = "strength", injuries: List[str] = None, equipment: List[str] = None,
                   base_ctx: "ProgContext" = None) -> Session:
    injuries = injuries or []
    equipment = equipment or []
    type_map = {
        SessionType.ME_UPPER: ("Heavy pressing day. Build to a top single on a pressing variation, then build supplemental volume.", _build_me_upper, "upper"),
        SessionType.ME_LOWER: ("Heavy lower body day. Build to a top single on a squat or pull pattern, then accessories.", _build_me_lower, "lower"),
        SessionType.DE_UPPER: ("Speed upper day. Bar-speed work with accommodating resistance — explosive every rep.", _build_de_upper, "upper"),
        SessionType.DE_LOWER: ("Speed lower day. Speed squats and pulls for power and rate-of-force development.", _build_de_lower, "lower"),
        SessionType.GPP: ("Recovery and conditioning session. Low-intensity work to promote blood flow and movement quality.", _build_gpp, "gpp"),
        SessionType.RE_UPPER: ("Volume upper day. Multiple working sets at moderate intensity for muscle growth and strength endurance.", _build_re_upper, "upper"),
        SessionType.RE_LOWER: ("Volume lower day. Multiple working sets targeting posterior chain and quad development.", _build_re_lower, "lower"),
        SessionType.FULL_BODY: ("Full body session. Compound push, pull, and hinge movements for total athletic development.", _build_full_body, "gpp"),
        SessionType.EVENT_TRAINING: ("Event training day. Competition-specific event practice at heavy loads.", _build_event, "lower"),
    }

    objective, builder, warmup_key = type_map.get(session_type, type_map[SessionType.ME_UPPER])

    # Derive the per-session progression context (session-type flags + injury set)
    if base_ctx is not None:
        ctx = _dc.replace(
            base_ctx,
            is_speed=session_type in (SessionType.DE_UPPER, SessionType.DE_LOWER, SessionType.EVENT_TRAINING),
            is_max_effort=session_type in (SessionType.ME_UPPER, SessionType.ME_LOWER),
            blocked=_blocked_set(injuries),
        )
    else:
        ctx = None

    if session_type in (SessionType.GPP,):
        exercises = builder(ctx)
    else:
        exercises = builder(lifts, unit, goal=goal, injuries=injuries, equipment=equipment, ctx=ctx)

    return Session(
        sessionId=_id(),
        blockId=block_id,
        weekNumber=week,
        dayNumber=day,
        sessionType=session_type,
        objective=objective,
        coachNote=_generate_coach_note(session_type, week),
        exercises=exercises,
        warmup=WARMUPS.get(warmup_key, WARMUPS["upper"]),
        status=SessionStatus.PLANNED,
    )


def _build_event(lifts: CurrentLifts, unit: str,
                 goal: str = "strongman",
                 injuries: List[str] = None,
                 equipment: List[str] = None,
                 ctx: "ProgContext" = None) -> List[SessionExercise]:
    """A real strongman event session.

    Event emphasis rotates by block:
      block 1 of each cycle — capacity & technique (more runs, moderate load)
      block 2              — heavy events (fewer runs, near-max singles)
      block 3              — contest-specific (medley work, transitions)

    Previously EVENT_TRAINING was aliased to the dynamic-lower builder and never
    appeared in any split, so strongman athletes got a powerlifting week.
    """
    injuries = injuries or []
    equipment = equipment or []
    blocked = _blocked_set(injuries)
    # Rotate on a GLOBAL 4-week block index. ctx.block_number restarts inside every
    # phase, so using it made consecutive blocks repeat the same emphasis.
    gw = (ctx.global_week if ctx else 1)
    emphasis = ((((gw - 1) // 4) % 3) + 1)     # 1 capacity, 2 heavy, 3 contest-specific

    def _avail(name: str, equip_key: str) -> bool:
        return _has_equip(equipment, equip_key) and name not in blocked

    exercises: List[SessionExercise] = []

    # ── Primary event: carry ──────────────────────────────────────────────────
    if _avail("Yoke Walk", "yoke"):
        ymax = _event_max(lifts, "yoke_walk")
        if emphasis == 1:
            pct, runs, dist, rpe, note = 0.65, 6, "20m", 7.0, "Build speed — posture and foot turnover"
        elif emphasis == 2:
            pct, runs, dist, rpe, note = 0.85, 4, "15m", 8.0, "Heavy runs — brace hard, short steps"
        else:
            pct, runs, dist, rpe, note = 0.78, 4, "20m", 7.5, "Contest pace — clean pick and finish"
        load = int(ymax * pct)
        exercises.append(SessionExercise(
            sessionExerciseId=_id(), name="Yoke Walk", category=ExerciseCategory.MAIN,
            prescription=f"{runs}×{dist} @ {load}{unit} — {note}",
            cues=EXERCISE_DB["Yoke Walk"]["cues"],
            targetSets=[TargetSet(setNumber=i, targetLoad=str(load), targetReps=dist,
                                  setType="work", targetRPE=rpe) for i in range(1, runs + 1)],
        ))

    # ── Second event: loaded carry / grip ─────────────────────────────────────
    if _avail("Farmer Carry", "farmers"):
        fmax = _event_max(lifts, "farmer_walk")
        pct, runs = (0.70, 6) if emphasis == 1 else (0.85, 4) if emphasis == 2 else (0.78, 5)
        load = int(fmax * pct)
        exercises.append(SessionExercise(
            sessionExerciseId=_id(), name="Farmer Carry", category=ExerciseCategory.SUPPLEMENTAL,
            prescription=f"{runs}×20m @ {load}{unit}/hand — fast turns",
            cues=EXERCISE_DB["Farmer Carry"]["cues"],
            targetSets=[TargetSet(setNumber=i, targetLoad=str(load), targetReps="20m",
                                  setType="work", targetRPE=7.0) for i in range(1, runs + 1)],
        ))

    # ── Third event: loading ──────────────────────────────────────────────────
    if _avail("Atlas Stone", "stone"):
        smax = _event_max(lifts, "atlas_stone")
        pct, sets, reps = (0.75, 5, "3") if emphasis == 1 else (0.90, 4, "2") if emphasis == 2 else (0.82, 4, "3")
        load = int(smax * pct)
        exercises.append(SessionExercise(
            sessionExerciseId=_id(), name="Atlas Stone", category=ExerciseCategory.SUPPLEMENTAL,
            prescription=f"{sets}×{reps} @ {load}{unit} — lap and extend",
            cues=EXERCISE_DB["Atlas Stone"]["cues"],
            targetSets=[TargetSet(setNumber=i, targetLoad=str(load), targetReps=reps,
                                  setType="work", targetRPE=7.5) for i in range(1, sets + 1)],
        ))
    elif _avail("Sandbag Carry", "sandbag"):
        exercises.append(SessionExercise(
            sessionExerciseId=_id(), name="Sandbag Carry", category=ExerciseCategory.SUPPLEMENTAL,
            prescription="5×20m — bear hug, stay tall",
            cues=EXERCISE_DB["Sandbag Carry"]["cues"],
            targetSets=[TargetSet(setNumber=i, targetReps="20m", setType="work", targetRPE=7.0)
                        for i in range(1, 6)],
        ))

    # ── Medley: contest-specific blocks only ──────────────────────────────────
    if emphasis == 3 and len(exercises) >= 2:
        a, b = exercises[0].name, exercises[1].name
        # Naming matches the app's existing medley convention, e.g. "Medley (Yoke + Keg)".
        exercises.append(SessionExercise(
            sessionExerciseId=_id(), name=f"Medley ({a} + {b})", category=ExerciseCategory.SUPPLEMENTAL,
            prescription="3 runs — quality transitions over sloppy load",
            cues=["Plan the transition", "Reset breath between implements", "Move with intent"],
            targetSets=[TargetSet(setNumber=i, targetReps="1 run", setType="work", targetRPE=8.0)
                        for i in range(1, 4)],
        ))

    # ── Fallback when the athlete has no implements logged ────────────────────
    if not exercises:
        exercises.append(SessionExercise(
            sessionExerciseId=_id(), name="Sled Push", category=ExerciseCategory.MAIN,
            prescription="6×30m — heavy sled, drive through the ground",
            cues=EXERCISE_DB.get("Sled Push", {}).get("cues", []),
            targetSets=[TargetSet(setNumber=i, targetReps="30m", setType="work", targetRPE=7.0)
                        for i in range(1, 7)],
        ))

    # ── Conditioning finisher ─────────────────────────────────────────────────
    # Preference-aware: athletes who chose cardio types get one of them as the
    # finisher, at an easy effort, rotating on the GLOBAL week number
    # (ctx.block_number resets every phase). No preference keeps the default.
    cardio_prefs = [p for p in (ctx.cardio_prefs if ctx else []) if p in CARDIO_POOL]
    if cardio_prefs:
        exercises.append(_cardio_exercise(
            cardio_prefs[(gw - 1) % len(cardio_prefs)],
            category=ExerciseCategory.PREHAB, rpe=5.0,
            note="Finisher — easy effort, this is recovery work, not a second session",
        ))
    else:
        exercises.append(SessionExercise(
            sessionExerciseId=_id(), name="Backward Sled Drag", category=ExerciseCategory.PREHAB,
            prescription="6 trips — restorative, knees and posture",
            cues=["Stay low", "Push knees forward", "Easy breathing"],
            targetSets=[TargetSet(setNumber=i, targetReps="30m", setType="work", targetRPE=5.0)
                        for i in range(1, 7)],
        ))

    return _filter_injured(exercises, blocked)


def _generate_coach_note(session_type: SessionType, week: int) -> str:
    notes = {
        SessionType.ME_UPPER: f"Week {week} — push for a new variation PR if movement quality is clean. If the bar slows, call it. Don't grind.",
        SessionType.ME_LOWER: f"Week {week} — build to a heavy single. Focus on speed out of the hole. Back off if form breaks.",
        SessionType.DE_UPPER: f"Week {week} — speed is the priority. Every rep should be explosive. If speed drops, lower the weight.",
        SessionType.DE_LOWER: f"Week {week} — fast and violent. Reset each rep on speed pulls. Compensatory acceleration on squats.",
        SessionType.GPP: f"Week {week} — recovery session. Keep intensity low. Focus on blood flow and movement quality.",
        SessionType.RE_UPPER: f"Week {week} — quality reps, controlled tempo. Build the pump. Leave 2 reps in the tank on each set.",
        SessionType.RE_LOWER: f"Week {week} — feel every rep in the target muscle. Progressive overload through better reps, not just more weight.",
        SessionType.FULL_BODY: f"Week {week} — full body day. Hit it all: push, pull, hinge, carry. No weak links allowed.",
        SessionType.EVENT_TRAINING: f"Week {week} — event day. Competition-specific loads. Focus on technique and confidence.",
    }
    return notes.get(session_type, f"Week {week} — train hard, recover harder.")


# ─── Split Templates ──────────────────────────────────────────────────────────

# Maps frequency → list of (SessionType, calendar_day_number)
# Calendar day numbers: Mon=1, Tue=2, Wed=3, Thu=4, Fri=5, Sat=6, Sun=7
# Matches The Program's scheduling so get_today_session endpoint finds correct session
DAY_MAPS = {
    3: [
        (SessionType.ME_LOWER, 1),   # Monday
        (SessionType.ME_UPPER, 2),   # Tuesday
        (SessionType.DE_UPPER, 5),   # Friday
    ],
    4: [
        (SessionType.ME_LOWER, 1),   # Monday
        (SessionType.ME_UPPER, 2),   # Tuesday
        (SessionType.DE_LOWER, 4),   # Thursday
        (SessionType.DE_UPPER, 5),   # Friday
    ],
    5: [
        (SessionType.ME_LOWER, 1),   # Monday
        (SessionType.ME_UPPER, 2),   # Tuesday
        (SessionType.GPP, 3),        # Wednesday (recovery)
        (SessionType.DE_LOWER, 4),   # Thursday
        (SessionType.DE_UPPER, 5),   # Friday
    ],
    6: [
        (SessionType.ME_LOWER, 1),   # Monday
        (SessionType.ME_UPPER, 2),   # Tuesday
        (SessionType.GPP, 3),        # Wednesday
        (SessionType.DE_LOWER, 4),   # Thursday
        (SessionType.DE_UPPER, 5),   # Friday
        (SessionType.GPP, 6),        # Saturday
    ],
}

# Keep SPLIT_TEMPLATES for backwards compatibility
SPLIT_TEMPLATES = {
    3: [SessionType.ME_LOWER, SessionType.ME_UPPER, SessionType.DE_UPPER],
    4: [SessionType.ME_LOWER, SessionType.ME_UPPER, SessionType.DE_LOWER, SessionType.DE_UPPER],
    5: [SessionType.ME_LOWER, SessionType.ME_UPPER, SessionType.GPP, SessionType.DE_LOWER, SessionType.DE_UPPER],
    6: [SessionType.ME_LOWER, SessionType.ME_UPPER, SessionType.GPP, SessionType.DE_LOWER, SessionType.DE_UPPER, SessionType.GPP],
}

# Strongman gets its own week. It previously shared the powerlifting/Westside map,
# which contained no event day at all — SessionType.EVENT_TRAINING existed but was
# referenced by zero splits, so a competitive strongman trained like a powerlifter.
#
# Event exposures per week: one dedicated event day, plus event work attached to
# the heavy days by the session builders (yoke on ME lower, log on ME upper).
STRONGMAN_DAY_MAPS = {
    2: [
        (SessionType.ME_LOWER, 1),        # Monday   — squat + yoke
        (SessionType.EVENT_TRAINING, 5),  # Friday   — events
    ],
    3: [
        (SessionType.ME_LOWER, 1),        # Monday   — squat + yoke
        (SessionType.ME_UPPER, 3),        # Wednesday— log/overhead
        (SessionType.EVENT_TRAINING, 6),  # Saturday — events
    ],
    4: [
        (SessionType.ME_LOWER, 1),        # Monday   — squat + yoke
        (SessionType.ME_UPPER, 2),        # Tuesday  — log/overhead
        (SessionType.DE_LOWER, 4),        # Thursday — speed + carries
        (SessionType.EVENT_TRAINING, 6),  # Saturday — events
    ],
    5: [
        (SessionType.ME_LOWER, 1),
        (SessionType.ME_UPPER, 2),
        (SessionType.DE_LOWER, 4),
        (SessionType.DE_UPPER, 5),
        (SessionType.EVENT_TRAINING, 6),  # Saturday — events
    ],
    6: [
        (SessionType.ME_LOWER, 1),
        (SessionType.ME_UPPER, 2),
        (SessionType.GPP, 3),             # Wednesday— recovery / conditioning
        (SessionType.DE_LOWER, 4),
        (SessionType.DE_UPPER, 5),
        (SessionType.EVENT_TRAINING, 6),  # Saturday — events
    ],
}

# Goal-specific day maps: route different training goals to appropriate session types
GOAL_DAY_MAPS: Dict[str, dict] = {
    # Strength / Powerlifting → Max Effort + Dynamic Effort (Conjugate model)
    "strength":     DAY_MAPS,
    "powerlifting": DAY_MAPS,
    # Strongman → conjugate base + a real event day
    "strongman":    STRONGMAN_DAY_MAPS,
    # Hypertrophy → Repetition Effort Upper/Lower (4×8-12 volume work)
    "hypertrophy": {
        3: [(SessionType.RE_LOWER, 1), (SessionType.RE_UPPER, 3), (SessionType.RE_LOWER, 5)],
        4: [(SessionType.RE_LOWER, 1), (SessionType.RE_UPPER, 2), (SessionType.RE_LOWER, 4), (SessionType.RE_UPPER, 5)],
        5: [(SessionType.RE_LOWER, 1), (SessionType.RE_UPPER, 2), (SessionType.GPP, 3), (SessionType.RE_LOWER, 4), (SessionType.RE_UPPER, 5)],
        6: [(SessionType.RE_LOWER, 1), (SessionType.RE_UPPER, 2), (SessionType.GPP, 3), (SessionType.RE_LOWER, 4), (SessionType.RE_UPPER, 5), (SessionType.GPP, 6)],
    },
    # Athletic Performance → Full Body sessions
    "athletic performance": {
        3: [(SessionType.FULL_BODY, 1), (SessionType.FULL_BODY, 3), (SessionType.FULL_BODY, 5)],
        4: [(SessionType.FULL_BODY, 1), (SessionType.FULL_BODY, 2), (SessionType.FULL_BODY, 4), (SessionType.FULL_BODY, 5)],
        5: [(SessionType.FULL_BODY, 1), (SessionType.FULL_BODY, 2), (SessionType.GPP, 3), (SessionType.FULL_BODY, 4), (SessionType.FULL_BODY, 5)],
        6: [(SessionType.FULL_BODY, 1), (SessionType.FULL_BODY, 2), (SessionType.GPP, 3), (SessionType.FULL_BODY, 4), (SessionType.FULL_BODY, 5), (SessionType.GPP, 6)],
    },
    # General Fitness → Mix of RE Upper/Lower + Full Body
    "general fitness": {
        3: [(SessionType.RE_LOWER, 1), (SessionType.FULL_BODY, 3), (SessionType.RE_UPPER, 5)],
        4: [(SessionType.RE_LOWER, 1), (SessionType.RE_UPPER, 2), (SessionType.FULL_BODY, 4), (SessionType.RE_LOWER, 5)],
        5: [(SessionType.RE_LOWER, 1), (SessionType.RE_UPPER, 2), (SessionType.GPP, 3), (SessionType.FULL_BODY, 4), (SessionType.RE_UPPER, 5)],
        6: [(SessionType.RE_LOWER, 1), (SessionType.RE_UPPER, 2), (SessionType.GPP, 3), (SessionType.FULL_BODY, 4), (SessionType.RE_UPPER, 5), (SessionType.GPP, 6)],
    },
}


# ─── Phase Templates ──────────────────────────────────────────────────────────

PHASE_TEMPLATES = {
    GoalType.STRENGTH: [
        {"name": "Intro Phase", "goal": "Build work capacity and movement quality", "adaptation": "Motor pattern refinement, connective tissue prep", "weeks": 4},
        {"name": "Base Strength", "goal": "Establish baseline loading on all primary movements", "adaptation": "Strength endurance, volume tolerance", "weeks": 8},
        {"name": "Building Phase", "goal": "Progressive overload with increasing intensity", "adaptation": "Muscle hypertrophy, strength gains", "weeks": 8},
        {"name": "Strength Phase", "goal": "Push intensity while managing fatigue", "adaptation": "Peak strength expression, neural drive", "weeks": 8},
        {"name": "Peaking", "goal": "Maximize strength expression on primary lifts", "adaptation": "Peak strength performance, competition prep", "weeks": 6},
        {"name": "Competition Prep", "goal": "Fine-tune openers and peak for competition", "adaptation": "Peak performance, confidence building", "weeks": 4},
        {"name": "Off-Season", "goal": "Recovery, address weaknesses, build base for next cycle", "adaptation": "Recovery, hypertrophy, conditioning", "weeks": 14},
    ],
    GoalType.STRONGMAN: [
        {"name": "Intro Phase", "goal": "Build work capacity with event exposure", "adaptation": "Movement skill, conditioning base", "weeks": 4},
        {"name": "Base Strength", "goal": "Build absolute strength foundation", "adaptation": "Strength endurance, event technique", "weeks": 8},
        {"name": "Event Specialization", "goal": "Focus on competition events", "adaptation": "Event-specific strength and skill", "weeks": 8},
        {"name": "Strength Phase", "goal": "Push event weights toward competition loads", "adaptation": "Peak strength, event confidence", "weeks": 8},
        {"name": "Peaking", "goal": "Practice competition events at target weights", "adaptation": "Competition readiness", "weeks": 6},
        {"name": "Competition Prep", "goal": "Taper and peak for competition day", "adaptation": "Peak performance", "weeks": 4},
        {"name": "Off-Season", "goal": "Recovery, address weaknesses", "adaptation": "Conditioning, hypertrophy, rehab", "weeks": 14},
    ],
}

# Phase templates for non-competitive athletes — no competition prep phase
PHASE_TEMPLATES_NO_COMP = {
    GoalType.STRENGTH: [
        {"name": "Intro Phase", "goal": "Build work capacity and movement quality", "adaptation": "Motor pattern refinement, connective tissue prep", "weeks": 4},
        {"name": "Base Strength", "goal": "Establish baseline loading on all primary movements", "adaptation": "Strength endurance, volume tolerance", "weeks": 8},
        {"name": "Building Phase", "goal": "Progressive overload with increasing intensity", "adaptation": "Muscle hypertrophy, strength gains", "weeks": 8},
        {"name": "Strength Phase", "goal": "Push intensity while managing fatigue", "adaptation": "Peak strength expression, neural drive", "weeks": 8},
        {"name": "Peaking", "goal": "Maximize strength expression on primary lifts", "adaptation": "Peak strength performance, consolidation", "weeks": 6},
        {"name": "Strength Consolidation", "goal": "Consolidate strength gains and reset for the next training cycle", "adaptation": "Active recovery, conditioning, mobility and movement quality work", "weeks": 4},
        {"name": "Off-Season", "goal": "Recovery, address weaknesses, build the base for the next cycle", "adaptation": "Recovery, hypertrophy, conditioning work", "weeks": 14},
    ],
    GoalType.STRONGMAN: [
        {"name": "Intro Phase", "goal": "Build work capacity with event exposure", "adaptation": "Movement skill, conditioning base", "weeks": 4},
        {"name": "Base Strength", "goal": "Build absolute strength foundation", "adaptation": "Strength endurance, event technique", "weeks": 8},
        {"name": "Event Specialization", "goal": "Focus on competition events and technique", "adaptation": "Event-specific strength and skill development", "weeks": 8},
        {"name": "Strength Phase", "goal": "Push event weights and absolute strength", "adaptation": "Peak strength, event confidence", "weeks": 8},
        {"name": "Peaking", "goal": "Maximize event performance and strength expression", "adaptation": "Competition readiness, peak output", "weeks": 6},
        {"name": "Strength Consolidation", "goal": "Consolidate event strength and reset for next cycle", "adaptation": "Active recovery, conditioning, technique refinement", "weeks": 4},
        {"name": "Off-Season", "goal": "Recovery, address weaknesses and rebuild", "adaptation": "Conditioning, hypertrophy, rehab work", "weeks": 14},
    ],
}

# Default to strength template for other goals
for goal in [GoalType.POWERLIFTING, GoalType.HYPERTROPHY, GoalType.ATHLETIC, GoalType.GENERAL]:
    PHASE_TEMPLATES[goal] = PHASE_TEMPLATES[GoalType.STRENGTH]
    PHASE_TEMPLATES_NO_COMP[goal] = PHASE_TEMPLATES_NO_COMP[GoalType.STRENGTH]


# ─── Main Generator ──────────────────────────────────────────────────────────

def generate_plan(intake: IntakeRequest, plan_id: Optional[str] = None) -> AnnualPlan:
    """Generate a complete 12-month training plan from intake data.

    Passing an explicit `plan_id` makes generation fully deterministic (ids +
    Max-Effort variation rotation are seeded from it), so regenerating with the
    same plan_id produces byte-identical output.
    """
    global _RNG

    # Case-insensitive GoalType lookup: "strongman" matches "Strongman"
    _goal_str = (intake.goal or "").strip()
    goal = next(
        (g for g in GoalType if g.value.lower() == _goal_str.lower()),
        GoalType.STRENGTH,
    )
    plan_id = plan_id or _id()
    # Seed the module RNG from planId so all ids + rotation are deterministic
    _RNG = _random.Random(plan_id)
    # Use programStartDate from intake (local date from device) if provided
    _start_str = getattr(intake, 'programStartDate', None) or getattr(intake, 'startDate', None)
    if _start_str and len(str(_start_str)) >= 10:
        try:
            start_date = datetime.strptime(str(_start_str)[:10], "%Y-%m-%d")
        except Exception:
            start_date = datetime.now()
    else:
        start_date = datetime.now()
    frequency = intake.frequency or 4

    # Choose phase template based on whether the user competes
    has_competition = getattr(intake, 'hasCompetition', False) or bool(getattr(intake, 'competitionDate', None))
    if has_competition:
        phase_templates = PHASE_TEMPLATES.get(goal, PHASE_TEMPLATES[GoalType.STRENGTH])
        print("[PLANGEN] User competes — using competition phase template")
    else:
        phase_templates = PHASE_TEMPLATES_NO_COMP.get(goal, PHASE_TEMPLATES_NO_COMP[GoalType.STRENGTH])
        print("[PLANGEN] User does NOT compete — using non-competition phase template")

    # ── Schedule backwards from the meet ──────────────────────────────────────
    # The competition date used to be reduced to a boolean: a meet 6 weeks away
    # and one 40 weeks away produced exactly the same 52-week plan, with
    # "Competition Prep" always parked at weeks 35-38. Now the phases are fitted
    # to the time actually available, so prep and the taper land ON the meet.
    # Athlete-specific scaling, resolved once and carried on every session context.
    _exp_params = _experience_params(getattr(intake, 'experience', None))
    _injury_vol = _injury_volume_mult(getattr(intake, 'injuryDetails', None))
    if _injury_vol < 1.0:
        print(f"[PLANGEN] Active injury — scaling accessory volume to {_injury_vol:.0%}")
    _recovery_vol = _recovery_volume_mult(
        getattr(intake, 'sleepHours', None),
        getattr(intake, 'stressLevel', None),
        getattr(intake, 'occupationType', None),
    )
    if _recovery_vol < 1.0:
        print(f"[PLANGEN] Recovery profile — scaling accessory volume to {_recovery_vol:.0%}")

    weeks_out = _weeks_until(getattr(intake, 'competitionDate', None),
                             getattr(intake, 'programStartDate', None))
    if weeks_out:
        phase_templates = _fit_phases_to_meet(phase_templates, weeks_out)
        print(f"[PLANGEN] Meet is {weeks_out} weeks out — phases compressed to land on it")

    # Build goal-specific plan name
    plan_names = {
        GoalType.STRENGTH: "The Program — Strength",
        GoalType.STRONGMAN: "The Program — Strongman",
        GoalType.POWERLIFTING: "The Program — Powerlifting",
        GoalType.HYPERTROPHY: "The Program — Hypertrophy",
        GoalType.ATHLETIC: "The Program — Athletic Performance",
        GoalType.GENERAL: "The Program — General Strength",
    }
    print(f"[PLANGEN] intake.goal='{intake.goal}' -> GoalType={goal.value} -> planName={plan_names.get(goal)}")

    phases = []
    running_week = 1
    deload_weeks = []
    testing_weeks = []

    # Get the correct day map based on goal (goal-specific session types)
    goal_lower = goal.value.lower()
    goal_day_maps = GOAL_DAY_MAPS.get(goal_lower, DAY_MAPS)
    # Fall back to the CLOSEST available frequency, not blindly to 4. The UI offers
    # 2 days/week but most maps start at 3, so a 2-day athlete was silently handed a
    # 4-day program — twice the sessions they asked for.
    day_map = goal_day_maps.get(frequency)
    if day_map is None:
        available = sorted(goal_day_maps.keys())
        nearest = min(available, key=lambda k: (abs(k - frequency), k)) if available else 4
        day_map = goal_day_maps.get(nearest, DAY_MAPS.get(4))
        logger.warning(
            "[PLANGEN] No %s-day split for goal — using nearest available (%s days)",
            frequency, nearest,
        )
    print(f"[PLANGEN] Using day map for goal='{goal_lower}', frequency={frequency}: {[st.value for st, _ in day_map]}")

    for i, tmpl in enumerate(phase_templates):
        phase_id = _id()
        phase_start = running_week
        phase_end = running_week + tmpl["weeks"] - 1
        blocks = []

        # Split phase into 3-4 week blocks
        weeks_remaining = tmpl["weeks"]
        block_num = 1
        block_start_week = running_week

        # Block length drives deload frequency, which scales with experience:
        # advanced and elite athletes accumulate fatigue faster and deload more
        # often; beginners can run longer between them.
        _block_len = int(_exp_params.get("deloadEvery", 4))
        while weeks_remaining > 0:
            block_weeks = min(_block_len, weeks_remaining)
            block_id = _id()
            # Per-block deload: the FINAL week of every block is a deload, except
            # for short blocks (≤2 weeks) and phases that explicitly opt out.
            phase_allows_deload = tmpl["name"] not in PHASE_NO_BLOCK_DELOAD
            block_has_deload = block_weeks > MIN_WEEKS_FOR_BLOCK_DELOAD and phase_allows_deload

            # Build weeks for this block
            week_objects = []
            for w in range(block_weeks):
                current_week = block_start_week + w
                is_deload = block_has_deload and w == block_weeks - 1

                if is_deload:
                    deload_weeks.append(current_week)

                # Per-week progression context (session-type flags added per session)
                base_ctx = ProgContext(
                    week_in_block=w + 1,
                    global_week=current_week,
                    block_number=block_num,
                    phase_index=i,
                    phase_name=tmpl["name"],
                    is_deload=is_deload,
                    plan_id=plan_id,
                    params=_phase_prog_params(tmpl["name"]),
                    exp=_exp_params,
                    injury_volume_mult=_injury_vol,
                    injury_details=list(getattr(intake, 'injuryDetails', None) or []),
                    cardio_prefs=list(getattr(intake, 'cardioPreferences', None) or []),
                    recovery_volume_mult=_recovery_vol,
                    weaknesses=list(getattr(intake, 'primaryWeaknesses', None) or []),
                    equipment=list(getattr(intake, 'specialtyEquipment', None) or []),
                )

                # Build sessions using real calendar day numbers (Mon=1...Fri=5)
                sessions = []
                for _si, (stype, cal_day) in enumerate(day_map):
                    base_ctx.is_first_session_of_week = (_si == 0)
                    # ⚑ CRITICAL FIX: pass lowercase goal so all if/elif comparisons match
                    session = _build_session(
                        stype, intake.lifts, intake.liftUnit, current_week, cal_day, block_id,
                        goal=goal.value.lower(),          # "strongman", "hypertrophy", "powerlifting", etc.
                        injuries=intake.injuries,
                        equipment=(intake.specialtyEquipment or []) + (intake.gym or []),
                        base_ctx=base_ctx,
                    )
                    sessions.append(session)

                week_obj = Week(
                    weekId=_id(),
                    blockId=block_id,
                    weekNumber=current_week,
                    sessions=sessions,
                    isDeload=is_deload,
                    status=PhaseStatus.CURRENT if current_week == 1 else PhaseStatus.UPCOMING,
                )
                week_objects.append(week_obj)

            block = Block(
                blockId=block_id,
                phaseId=phase_id,
                blockName=f"{tmpl['name']} — Block {block_num}",
                blockNumber=block_num,
                blockGoal=tmpl["goal"],
                weekCount=block_weeks,
                startDate=(start_date + timedelta(weeks=block_start_week - 1)).strftime("%Y-%m-%d"),
                endDate=(start_date + timedelta(weeks=block_start_week + block_weeks - 2)).strftime("%Y-%m-%d"),
                progressionLogic="ME variations rotate weekly. DE loads increase 5%/week. Accessories hold volume steady.",
                riskAreas=_get_risk_areas(intake.injuries),
                keyExercises=[ex.name for s in (week_objects[0].sessions if week_objects else []) for ex in s.exercises if ex.category == ExerciseCategory.MAIN][:4],
                weeks=week_objects,
                status=PhaseStatus.CURRENT if i == 0 and block_num == 1 else PhaseStatus.UPCOMING,
            )
            blocks.append(block)

            block_start_week += block_weeks
            weeks_remaining -= block_weeks
            block_num += 1

        phase = Phase(
            phaseId=phase_id,
            planId=plan_id,
            phaseName=tmpl["name"],
            phaseNumber=i + 1,
            goal=tmpl["goal"],
            expectedAdaptation=tmpl["adaptation"],
            startWeek=phase_start,
            endWeek=phase_end,
            blocks=blocks,
            status=PhaseStatus.CURRENT if i == 0 else PhaseStatus.UPCOMING,
        )
        phases.append(phase)
        running_week = phase_end + 1

    # Add testing weeks
    testing_weeks = [4, 16, 28, 38]

    # Build milestones
    milestones = _build_milestones(intake, start_date)

    plan = AnnualPlan(
        planId=plan_id,
        userId=intake.goal,  # Will be replaced with actual userId
        planName=plan_names.get(goal, "Strength Program"),
        startDate=start_date.strftime("%Y-%m-%d"),
        totalWeeks=52,
        trainingDays=frequency,
        phases=phases,
        milestones=milestones,
        deloadWeeks=deload_weeks,
        testingWeeks=testing_weeks,
        status="active",
    )

    _apply_gear_sweep(plan, (intake.specialtyEquipment or []) + (intake.gym or []))
    _RNG = None  # reset so unrelated _id() calls stay random
    return plan


def _apply_gear_sweep(plan: "AnnualPlan", equipment: List[str]) -> None:
    """Final plan-wide specialty-gear pass.

    Individual builders gate their own picks, but injury swaps, prehab
    accessories and the strongman conditioning days insert names directly
    (Band Pull-Apart, Sled Push, Backward Sled Drag, GHR via _safe_substitute),
    so one last sweep substitutes anything the athlete lacks gear for and
    strips band/chain load cues when there are no bands or chains to hang.
    """
    has_bands  = _has_equip(equipment, "band")
    has_chains = _has_equip(equipment, "chain")

    def _strip(text: str) -> str:
        if not text:
            return text
        out = text
        if not has_bands and not has_chains:
            out = out.replace(" + bands/chains", "").replace("+ bands/chains", "")
        if not has_bands:
            out = out.replace(" + bands", "").replace("+ bands", "")
        if not has_chains:
            out = out.replace(" + chains", "").replace("+ chains", "")
        return out

    def _drop_gear_clauses(text: str, gear_key: str) -> str:
        """Free-text clauses describing the swapped-away implement must go with
        it: '6×30m — heavy sled, drive through the ground' on a Walking Lunge
        still reads as a sled. Keep the leading sets×distance clause, drop any
        ' — ' clause that names the old gear."""
        if not text:
            return text
        word = gear_key.split()[0].lower()
        parts = _re.split(r"\s*—\s*", text)
        kept = [p for i, p in enumerate(parts) if i == 0 or word not in p.lower()]
        return " — ".join(kept).strip()

    for phase in (plan.phases or []):
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                for session in (week.sessions or []):
                    for ex in (session.exercises or []):
                        old_name = ex.name
                        sub = _with_gear(old_name, equipment)
                        if sub != old_name:
                            ex.name = sub
                            new_cues = EXERCISE_DB.get(sub, {}).get("cues")
                            if new_cues:
                                ex.cues = list(new_cues)
                            gear_key = _SPECIALTY_GEAR.get(old_name)
                            if gear_key:
                                ex.prescription = _drop_gear_clauses(ex.prescription, gear_key)
                                ex.notes = _drop_gear_clauses(ex.notes, gear_key)
                        if ex.cues:
                            ex.cues = [_strip(c) for c in ex.cues]
                        if ex.prescription:
                            ex.prescription = _strip(ex.prescription)
                        if ex.notes:
                            ex.notes = _strip(ex.notes)


def _get_risk_areas(injuries: List[str]) -> List[str]:
    risk_map = {
        "Shoulder": "Shoulder mobility on overhead pressing",
        "Lower Back / Lumbar": "Lower back fatigue from deadlift volume",
        "Knee": "Knee tracking on squat variations",
        "Hip / Hip Flexor": "Hip mobility and squat depth",
        "Elbow": "Elbow stress on pressing movements",
    }
    risks = [risk_map.get(inj, f"{inj} management") for inj in injuries if inj != "None"]
    if not risks:
        risks = ["Sleep and recovery consistency", "Progressive overload pacing"]
    return risks[:3]


def _build_milestones(intake: IntakeRequest, start_date: datetime) -> List[Milestone]:
    milestones = []
    lifts = intake.lifts

    if lifts.squat:
        milestones.append(Milestone(
            name=f"Squat {int(lifts.squat * 1.1)} {intake.liftUnit}",
            targetDate=(start_date + timedelta(weeks=16)).strftime("%Y-%m-%d"),
            targetValue=str(int(lifts.squat * 1.1)),
        ))
    if lifts.bench:
        milestones.append(Milestone(
            name=f"Bench {int(lifts.bench * 1.1)} {intake.liftUnit}",
            targetDate=(start_date + timedelta(weeks=20)).strftime("%Y-%m-%d"),
            targetValue=str(int(lifts.bench * 1.1)),
        ))
    if lifts.deadlift:
        milestones.append(Milestone(
            name=f"Deadlift {int(lifts.deadlift * 1.1)} {intake.liftUnit}",
            targetDate=(start_date + timedelta(weeks=16)).strftime("%Y-%m-%d"),
            targetValue=str(int(lifts.deadlift * 1.1)),
        ))

    milestones.append(Milestone(
        name="Complete Block 1",
        targetDate=(start_date + timedelta(weeks=4)).strftime("%Y-%m-%d"),
    ))

    return milestones


# ─── Exercise Alternatives ────────────────────────────────────────────────────

ALTERNATIVES = {
    "Floor Press": [
        {"name": "Close-Grip Bench", "reason": "pain", "explanation": "Reduces shoulder stress while maintaining tricep emphasis"},
        {"name": "2-Board Press", "reason": "pain", "explanation": "Shortened ROM reduces shoulder strain at bottom"},
        {"name": "Incline DB Press", "reason": "equipment", "explanation": "Similar pressing pattern with dumbbells"},
    ],
    "SSB Squat": [
        {"name": "Front Squat", "reason": "equipment", "explanation": "Maintains upright torso emphasis without SSB"},
        {"name": "Box Squat", "reason": "pain", "explanation": "Controlled depth reduces knee/hip stress"},
        {"name": "Belt Squat", "reason": "pain", "explanation": "Removes spinal loading entirely"},
    ],
    "Block Pull": [
        {"name": "Romanian Deadlift", "reason": "pain", "explanation": "Reduces lower back demand while training hip hinge"},
        {"name": "Deficit Deadlift", "reason": "preference", "explanation": "Increases ROM for more posterior chain work"},
    ],
    "Speed Bench": [
        {"name": "Close-Grip Bench", "reason": "equipment", "explanation": "Can be done without bands/chains"},
        {"name": "Incline DB Press", "reason": "pain", "explanation": "Less shoulder stress with neutral grip option"},
    ],
    "Speed Squat": [
        {"name": "Box Squat", "reason": "pain", "explanation": "Controlled depth, less knee stress"},
        {"name": "Belt Squat", "reason": "pain", "explanation": "No spinal loading"},
    ],
}


def get_alternatives(exercise_name: str, reason: str) -> List[Dict]:
    """Get exercise alternatives for a given exercise and reason."""
    alts = ALTERNATIVES.get(exercise_name, [])
    # Filter by reason, or return all if no exact match
    matched = [a for a in alts if a["reason"] == reason]
    if not matched:
        matched = alts[:3]
    return matched
