from routers.program import program_router, _store as _prog_store, _id as _prog_id
from routers.documents import documents_router
from routers.auth import auth_router, admin_router
from routers.billing import billing_router
from middleware import DEFAULT_USER as _PROG_USER, get_current_user
from coach_triggers import get_active_trigger
from models.schemas import (
    IntakeRequest as _IntakeRequest,
    CurrentLifts as _CurrentLifts,
    ChangeTrigger as _ChangeTrigger,
    ChangeScope as _ChangeScope,
    ProgramChange as _ProgramChange,
)
from services.plan_generator import generate_plan as _generate_plan
from services.training_analytics import (
    get_training_analytics as _get_training_analytics,
    refresh_training_analytics as _refresh_training_analytics,
    build_trends_context as _build_trends_context,
    get_block_recommendations as _get_block_recommendations,
)
from services import image_credits as _image_credits
from services import supabase_storage as _supabase_storage
from services import vision_parser as _vision_parser
from services.claude_client import (
    claude_complete as _claude_complete,
    friendly_llm_error as _friendly_llm_error,
)
from services import claude_client as _claude_client
from user_collections import USER_COLLECTIONS
from fastapi import FastAPI, APIRouter, HTTPException, Depends, File, Query, UploadFile as FAUploadFile
from fastapi.responses import StreamingResponse
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
from bson import ObjectId
from bson.errors import InvalidId
from pydantic import BaseModel, Field, ConfigDict, BeforeValidator
from typing import List, Optional, Any, Annotated
from datetime import datetime, timezone, timedelta
import asyncio
import os
import re
import json
import logging
from pathlib import Path
ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / '.env')
load_dotenv(ROOT_DIR / '.env.local', override=False)  # local secrets; K8s env vars take precedence

mongo_url = os.environ['MONGO_URL']
client = AsyncIOMotorClient(mongo_url)
db = client[os.environ['DB_NAME']]

app = FastAPI()
api_router = APIRouter(prefix="/api")

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


# ── Health check — permanent deployment verification endpoint ─────────────────
# Hit GET /api/health to confirm: backend alive, running commit, parse deps.
@api_router.get("/health")
async def health_check():
    import subprocess
    from document_parser import check_parse_capabilities
    # Priority: GIT_SHA env var (injected at deploy time) → git command → "unknown"
    commit = os.environ.get("GIT_SHA", "").strip()
    if not commit:
        for _cwd in ("/app", "/app/backend"):
            try:
                commit = subprocess.check_output(
                    ["git", "rev-parse", "--short", "HEAD"],
                    cwd=_cwd,
                    stderr=subprocess.DEVNULL,
                ).decode().strip()
                if commit:
                    break
            except Exception:
                pass
    if not commit:
        commit = "unknown"
    return {
        "status":             "ok",
        "commit":             commit,
        # Boolean only — never the key itself. False here means EVERY AI
        # feature (parse, coach, insights, extraction) fails on every call.
        "ai_key_configured":  _claude_client.is_configured(),
        "claude_model":       _claude_client.get_model(),
        "parse_capabilities": check_parse_capabilities(),
    }

# ── Preferred-day presets (mirrors frontend DAY_MAP) ─────────────────────────
# Keyed by training frequency. Used to auto-populate preferredDays when the
# user's intake doesn't specify explicit day picks, and during DB migration.
_PREFERRED_DAY_DEFAULTS: dict[int, list[str]] = {
    3: ["monday", "wednesday", "friday"],
    4: ["monday", "tuesday", "thursday", "friday"],
    5: ["monday", "tuesday", "thursday", "friday", "saturday"],
    6: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
}

# ── Exercise Name Canonical Migration Map ────────────────────────────────────
# Maps old/incorrect exercise names → correct canonical names.
# Used during startup migration and in any new lookup that needs normalization.
EXERCISE_NAME_MIGRATION_MAP: dict[str, str] = {
    "SSB Squat":           "SSB Box Squat",
    "SSB squat":           "SSB Box Squat",
    "ssb squat":           "SSB Box Squat",
    "Axle Deadlift":       "Axle Clean and Press",
    "axle deadlift":       "Axle Clean and Press",
    "Log Press":           "Log Clean and Press",
    "log press":           "Log Clean and Press",
    "Log push press":      "Log Push Press",
    "Axle push press":     "Axle Push Press",
    "Yoke":                "Yoke Carry",
    "Atlas Stone":         "Atlas Stone Load",
    "Farmers Walk":        "Farmers Carry",
    "Farmers Walks":       "Farmers Carry",
    "farmers walk":        "Farmers Carry",
    "farmers walks":       "Farmers Carry",
}

# ── PyObjectId ──────────────────────────────────────────────────────────────
def validate_object_id(v: Any) -> str:
    if isinstance(v, ObjectId): return str(v)
    if isinstance(v, str): return v
    raise ValueError(f"Invalid ObjectId: {v}")

PyObjectId = Annotated[str, BeforeValidator(validate_object_id)]

class BaseDocument(BaseModel):
    id: Optional[PyObjectId] = Field(alias="_id", default=None)
    model_config = ConfigDict(populate_by_name=True)

    def to_mongo(self) -> dict:
        d = self.model_dump(exclude={"id"}, exclude_none=False)
        return d

    @classmethod
    def from_mongo(cls, data: dict):
        if data and "_id" in data:
            data["_id"] = str(data["_id"])
        return cls(**data)

# ── Models ───────────────────────────────────────────────────────────────────
class AthleteProfile(BaseDocument):
    name: str = ""
    experience: str = ""
    currentBodyweight: float = 0.0
    bw12WeekGoal: float = 0.0
    bwLongRunGoal: float = 0.0
    basePRs: dict = {}
    injuryFlags: List[str] = []
    # Rich injury records: [{"name": str, "status": "active"|"past", "severity": "mild"|"moderate"|"severe"}]
    # injuryFlags is ALWAYS derived from this (flags = active injury names) when details are written.
    injuryDetails: List[dict] = []
    avoidMovements: List[str] = []
    weaknesses: List[str] = []
    currentWeek: int = 1
    programStartDate: str = ""
    units: str = "lbs"
    onboardingComplete: bool = False
    notifications: dict = {
        "dailyReminder": True, "dailyReminderTime": "07:00",
        "deloadAlert": True, "prAlert": True, "weeklyCheckin": True
    }
    loseitConnected: bool = False
    # Extended onboarding / coaching intelligence fields
    goal: str = "strength"
    primaryWeaknesses: List[str] = []
    specialtyEquipment: List[str] = []
    cardioPreferences: List[str] = []    # how the athlete likes to condition, e.g. ["boxing", "rowing"]; [] = no preference
    sleepHours: float = 7.0
    stressLevel: str = "moderate"
    occupationType: str = "sedentary"
    hasCompetition: bool = False
    competitionDate: Optional[str] = None
    competitionType: Optional[str] = None
    gymTypes: List[str] = []
    trainingDaysCount: int = 4
    preferredDays: List[str] = []        # e.g. ["monday","tuesday","thursday","friday"]
    is_beta_tester: bool = False
    training_mode: str = 'program'       # 'program' | 'free'
    has_imported_program: bool = False
    has_completed_tour:   bool = False  # True after user finishes/skips the guided tour
    tour_version:         int  = 0      # bumped by TOUR_VERSION_CONSTANT when tour schema changes
    auto_play_coach_responses: bool = False   # Prompt 9B: auto-play TTS on new coach replies
    aiConsentAt: Optional[str] = None  # when the user agreed to the AI-data consent screen
    createdAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updatedAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

class AthleteProfileUpdate(BaseModel):
    name: Optional[str] = None
    experience: Optional[str] = None
    currentBodyweight: Optional[float] = None
    bw12WeekGoal: Optional[float] = None
    bwLongRunGoal: Optional[float] = None
    basePRs: Optional[dict] = None
    injuryFlags: Optional[List[str]] = None
    injuryDetails: Optional[List[dict]] = None
    avoidMovements: Optional[List[str]] = None
    weaknesses: Optional[List[str]] = None
    currentWeek: Optional[int] = None
    programStartDate: Optional[str] = None
    units: Optional[str] = None
    onboardingComplete: Optional[bool] = None
    notifications: Optional[dict] = None
    loseitConnected: Optional[bool] = None
    # Extended onboarding / coaching intelligence fields
    goal: Optional[str] = None
    primaryWeaknesses: Optional[List[str]] = None
    specialtyEquipment: Optional[List[str]] = None
    cardioPreferences: Optional[List[str]] = None
    sleepHours: Optional[float] = None
    stressLevel: Optional[str] = None
    occupationType: Optional[str] = None
    hasCompetition: Optional[bool] = None
    competitionDate: Optional[str] = None
    competitionType: Optional[str] = None
    gymTypes: Optional[List[str]] = None
    trainingDaysCount: Optional[int] = None
    preferredDays: Optional[List[str]] = None      # sync with AthleteProfile.preferredDays
    is_beta_tester: Optional[bool] = None
    training_mode: Optional[str] = None
    has_imported_program: Optional[bool] = None
    has_completed_tour:   Optional[bool] = None
    tour_version:         Optional[int]  = None
    auto_play_coach_responses: Optional[bool] = None   # Prompt 9B
    aiConsentAt: Optional[str] = None  # AI-data consent timestamp (ISO) from the consent screen

class WorkoutLogEntry(BaseDocument):
    userId: str = ""          # owner of this log entry
    planId: Optional[str] = None   # active plan at time of logging (None = free mode or pre-migration)
    date: str
    week: int
    day: str
    sessionType: str
    exercise: str
    sets: int
    weight: float
    reps: int
    rpe: float
    pain: int
    completed: str
    bodyweight: Optional[float] = None
    notes: Optional[str] = None
    flag: Optional[str] = None
    e1rm: float = 0.0
    setIndex: Optional[int] = None  # position of this set within the exercise (0-based)
    # ── Tracker-mode extended fields ────────────────────────────────────────────
    prescriptionType: Optional[str] = None  # weighted|timed|distance|height|calories
    duration: Optional[float] = None        # seconds (timed exercises)
    distance: Optional[float] = None        # distance value (distance exercises)
    unit: Optional[str] = None              # unit string (sec/min, ft/m/yd, in/cm)
    side: Optional[str] = None              # left|right|both (per-side modifier)
    imageId: Optional[str] = None           # tracker-review: Supabase image UUID
    sessionTitle: Optional[str] = None      # tracker-review: user-edited session title
    sessionId: Optional[str] = None         # groups all entries from the same scan/session
    # ── Phase 6: per-set effort signal ──────────────────────────────────────────
    reps_in_tank: Optional[int] = None      # 0=maximal, 1/2/3+=reserves; null=not answered
    # ── P2a: conditioning structured fields ──────────────────────────────────────
    load: Optional[float] = None            # carry/drag/sled weight — distinct from `weight` (e1rm driver)
    elapsedTime: Optional[float] = None     # PERFORMANCE time in seconds (lower=better; ≠ duration)
    category: Optional[str] = None          # exercise category tag (gpp, warmup, cooldown, etc.)
    # ── P2b: additional conditioning field ───────────────────────────────────────
    calories: Optional[float] = None        # e.g. calories burned on rower/ski erg
    # ── P4: per-entry weight unit (lb/kg) — source of truth for e1RM + tonnage ──
    weightUnit: Optional[str] = None        # 'lb' or 'kg'; None = legacy (treated as lbs)
    # ── Tracker exercise display order ───────────────────────────────────────────
    exerciseOrder: Optional[int] = None     # 0-based sort position within a tracker session
    # ── Tracker exercise field configuration (user-chosen FieldSpec[]) ────────────
    fieldShape: Optional[list] = None       # e.g. [{"type":"weight"},{"type":"rpe"}]
    createdAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

class WorkoutLogCreate(BaseModel):
    date: str
    week: int
    day: str
    sessionType: str
    exercise: str
    sets: int
    weight: float
    reps: int
    rpe: float
    pain: int
    completed: str
    bodyweight: Optional[float] = None
    notes: Optional[str] = None
    flag: Optional[str] = None
    setIndex: Optional[int] = None  # position of this set within the exercise (0-based)
    # ── Tracker-mode extended fields ────────────────────────────────────────────
    prescriptionType: Optional[str] = None  # weighted|timed|distance|height|calories
    duration: Optional[float] = None        # seconds (timed exercises)
    distance: Optional[float] = None        # distance value (distance exercises)
    unit: Optional[str] = None              # unit string (sec/min, ft/m/yd, in/cm)
    side: Optional[str] = None              # left|right|both (per-side modifier)
    imageId: Optional[str] = None           # tracker-review: Supabase image UUID
    sessionTitle: Optional[str] = None      # tracker-review: user-edited session title
    sessionId: Optional[str] = None         # groups all entries from the same scan/session
    elapsedTime: Optional[float] = None     # PERFORMANCE time in seconds (lower=better; ≠ duration which is prescribed)
    category: Optional[str] = None          # exercise category tag (gpp, warmup, cooldown, etc.)
    calories: Optional[float] = None        # rower/ski-erg calories
    # ── P4: per-entry weight unit — source of truth for e1RM + tonnage ──────────
    weightUnit: Optional[str] = None        # 'lb' or 'kg'; None = legacy (treated as lbs)
    # ── Tracker exercise display order ───────────────────────────────────────────
    exerciseOrder: Optional[int] = None     # 0-based sort position within a tracker session
    # ── Tracker exercise field configuration (user-chosen FieldSpec[]) ────────────
    fieldShape: Optional[list] = None       # e.g. [{"type":"weight"},{"type":"rpe"}]

class CheckIn(BaseDocument):
    week: int
    date: str
    avgPain: float = 0.0
    avgRPE: float = 0.0
    completionRate: float = 0.0
    avgBodyweight: float = 0.0
    avgCalories: Optional[float] = None
    avgProtein: Optional[float] = None
    avgCarbs: Optional[float] = None
    avgFat: Optional[float] = None
    personalNotes: str = ""
    recommendations: List[str] = []
    userId: Optional[str] = None
    createdAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

class CheckInCreate(BaseModel):
    week: int
    date: str
    avgPain: float
    avgRPE: float
    completionRate: float
    avgBodyweight: float
    avgCalories: Optional[float] = None
    avgProtein: Optional[float] = None
    avgCarbs: Optional[float] = None
    avgFat: Optional[float] = None
    personalNotes: str = ""
    recommendations: List[str] = []

# ── Tracked Lifts Models ───────────────────────────────────────────────────────
class TrackedLiftCreate(BaseModel):
    exercise: str
    category: str = "Powerlifting"
    bestWeight: Optional[float] = None
    bestReps: Optional[int] = None
    lastDate: Optional[str] = None

class TrackedLiftUpdate(BaseModel):
    bestWeight: Optional[float] = None
    bestReps: Optional[int] = None
    lastDate: Optional[str] = None
    isFeatured: Optional[bool] = None
    category: Optional[str] = None

class FeaturedLiftsUpdate(BaseModel):
    featuredIds: List[str] = []

# ── Helpers ──────────────────────────────────────────────────────────────────
def epley_e1rm(weight: float, reps: int) -> float:
    if reps <= 0 or weight <= 0: return 0.0
    if reps == 1: return weight
    return round(weight * (1 + reps / 30))

def _e1rm_or_zero(weight, reps, weight_unit: str = "lbs") -> float:
    """P2b: simpler e1RM guard — only compute when BOTH weight AND reps are nonzero.
    P4: normalizes kg → lbs for consistent cross-unit e1RM comparison.
    Conditioning (weight=0 or reps=0) automatically returns 0.0."""
    try:
        w = float(weight or 0)
        r = int(reps or 0)
    except (ValueError, TypeError):
        return 0.0
    # Normalize kg → lbs so e1RM is always stored in a consistent unit (lbs)
    if weight_unit and weight_unit.lower() in ("kg", "kgs"):
        w = w * 2.20462
    return epley_e1rm(w, r)

# ── Injury detail helpers (status + severity) ─────────────────────────────────
_INJ_STATUSES   = ("active", "past")
_INJ_SEVERITIES = ("mild", "moderate", "severe")

def _clean_injury_details(details) -> list:
    """Normalize an injuryDetails list: dedupe by name, default active/moderate."""
    out, seen = [], set()
    for d in (details or []):
        if not isinstance(d, dict):
            continue
        name = (d.get("name") or "").strip()
        if not name or name.lower() == "none" or name.lower() in seen:
            continue
        seen.add(name.lower())
        # Preserve optional pain-level fields when present.
        _pl = d.get("painLevel")
        try:
            _pl = int(_pl) if _pl is not None else None
        except (TypeError, ValueError):
            _pl = None
        if _pl is not None:
            _pl = max(0, min(10, _pl))
        _pl_at = d.get("painLevelAt") if isinstance(d.get("painLevelAt"), str) else None
        entry = {
            "name": name,
            "status": d.get("status") if d.get("status") in _INJ_STATUSES else "active",
            "severity": d.get("severity") if d.get("severity") in _INJ_SEVERITIES else "moderate",
        }
        if _pl is not None:
            entry["painLevel"] = _pl
        if _pl_at:
            entry["painLevelAt"] = _pl_at
        out.append(entry)
    return out

def _active_flags_from_details(details) -> list:
    """injuryFlags = labels of ACTIVE injuries (past = resolved → no plan restriction)."""
    return [d["name"] for d in _clean_injury_details(details) if d["status"] == "active"]

def _reconcile_details_with_flags(flags, existing_details) -> list:
    """Keep injuryDetails in sync when a legacy path writes injuryFlags only.
    - flag with no detail entry     → new active/moderate entry
    - flag matching a 'past' detail → reactivated
    - active detail no longer flagged → marked 'past' (resolved, history kept)"""
    details = _clean_injury_details(existing_details)
    by_name = {d["name"].lower(): d for d in details}
    flag_set = {(f or "").strip().lower() for f in (flags or []) if f and f.strip().lower() != "none"}
    for d in details:
        if d["status"] == "active" and d["name"].lower() not in flag_set:
            d["status"] = "past"
    for f in (flags or []):
        fl = (f or "").strip()
        if not fl or fl.lower() == "none":
            continue
        if fl.lower() not in by_name:
            entry = {"name": fl, "status": "active", "severity": "moderate"}
            details.append(entry)
            by_name[fl.lower()] = entry
        elif by_name[fl.lower()]["status"] == "past":
            by_name[fl.lower()]["status"] = "active"
    return details

def _injury_context_line(profile_doc) -> str:
    """Coach-facing injury list with status + severity + current pain (when
    reported). Legacy flags without a detail entry are treated as active/moderate."""
    p = profile_doc or {}
    details = _clean_injury_details(p.get("injuryDetails"))
    known = {d["name"].lower() for d in details}
    for f in (p.get("injuryFlags") or []):
        fl = (f or "").strip()
        if fl and fl.lower() != "none" and fl.lower() not in known:
            details.append({"name": fl, "status": "active", "severity": "moderate"})
    if not details:
        return "None"

    def _fmt(d: dict) -> str:
        core = f"{d['name']} ({d['status']}, {d['severity']}"
        _pl = d.get("painLevel")
        if isinstance(_pl, int) and d["status"] == "active":
            _at = d.get("painLevelAt") or ""
            _rel = _relative_age(_at) if _at else ""
            core += f", pain {_pl}/10"
            if _rel:
                core += f" reported {_rel}"
        return core + ")"
    return "; ".join(_fmt(d) for d in details)


def _relative_age(iso_ts: str) -> str:
    """'2h ago' / 'yesterday' / '3d ago'. Empty on parse fail."""
    try:
        dt = datetime.fromisoformat(iso_ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = datetime.now(timezone.utc) - dt
        secs = int(delta.total_seconds())
        if secs < 60:
            return "just now"
        if secs < 3600:
            return f"{secs // 60}m ago"
        if secs < 86400:
            return f"{secs // 3600}h ago"
        days = secs // 86400
        if days == 1:
            return "yesterday"
        if days < 14:
            return f"{days}d ago"
        return f"{days // 7}w ago"
    except Exception:
        return ""


# ── Coach conversation-history trim ──────────────────────────────────────────
# Coach used to see only the last 5 messages, which made it contradict itself in
# longer exchanges. Now we use a token-budgeted window: keep as many recent
# messages as fit ~2000 tokens (≈8000 chars, 4-chars-per-token rough estimate),
# oldest dropped first, with a floor of the last 10 messages so a decisively
# recent thread is always intact. Returns (trimmed_list, truncated_bool).
_COACH_HIST_CHAR_BUDGET = 8000
_COACH_HIST_MIN_MSGS    = 10

def trim_coach_history(all_hist):
    total = len(all_hist or [])
    if total <= _COACH_HIST_MIN_MSGS:
        return list(all_hist or []), False
    acc, acc_chars = [], 0
    for msg in reversed(all_hist):
        msg_chars = len(getattr(msg, "content", "") or "")
        if len(acc) < _COACH_HIST_MIN_MSGS:
            acc.append(msg); acc_chars += msg_chars
            continue
        if acc_chars + msg_chars > _COACH_HIST_CHAR_BUDGET:
            break
        acc.append(msg); acc_chars += msg_chars
    trimmed = list(reversed(acc))
    return trimmed, len(trimmed) < total


# ── Raw onboarding-answer capture (persist-forward + capture-on-edit) ─────────
# Profile-edit field → raw intake answer key. Whenever any of these fields is
# edited via PUT/POST /profile, the raw answer is captured too, so users who
# onboarded before raw capture existed backfill organically.
_ONBOARDING_EDIT_MAP = {
    "goal": "goal", "experience": "experience", "currentBodyweight": "bodyweight",
    "basePRs": "lifts", "injuryFlags": "injuries", "gymTypes": "gym",
    "specialtyEquipment": "specialtyEquipment", "primaryWeaknesses": "primaryWeaknesses",
    "cardioPreferences": "cardioPreferences",
    "sleepHours": "sleepHours", "stressLevel": "stressLevel", "occupationType": "occupationType",
    "hasCompetition": "hasCompetition", "competitionDate": "competitionDate",
    "competitionType": "competitionType", "trainingDaysCount": "frequency",
    "preferredDays": "preferredDays", "units": "liftUnit",
}

def _onboarding_capture_updates(data: dict) -> dict:
    """Dotted $set keys that mirror profile edits into onboardingAnswers."""
    dotted = {}
    for field, ans_key in _ONBOARDING_EDIT_MAP.items():
        if field in data:
            dotted[f"onboardingAnswers.{ans_key}"] = data[field]
    if dotted:
        dotted["onboardingAnswersUpdatedAt"] = datetime.now(timezone.utc)
    return dotted

def _intake_raw_answers(intake) -> dict:
    """Raw onboarding answers persisted verbatim at intake time."""
    try:
        lifts = intake.lifts.model_dump() if intake.lifts else {}
    except Exception:
        lifts = {}
    return {
        "goal": intake.goal, "experience": intake.experience,
        "lifts": {k: v for k, v in lifts.items() if v},
        "liftUnit": intake.liftUnit, "frequency": intake.frequency,
        "injuries": [i for i in (intake.injuries or []) if i and i.lower() != "none"],
        "gym": intake.gym or [], "bodyweight": intake.bodyweight,
        "primaryWeaknesses": intake.primaryWeaknesses or [],
        "specialtyEquipment": intake.specialtyEquipment or [],
        "cardioPreferences": getattr(intake, "cardioPreferences", None) or [],
        "sleepHours": intake.sleepHours, "stressLevel": intake.stressLevel,
        "occupationType": intake.occupationType,
        "hasCompetition": bool(intake.hasCompetition or intake.competitionDate),
        "competitionDate": intake.competitionDate, "competitionType": intake.competitionType,
        "preferredDays": intake.preferredDays or [],
        "currentProgram": intake.currentProgram,
    }

def _apply_intake_profile_extras(profile_update: dict, intake, existing_profile: dict, injury_flags: list) -> None:
    """Persist raw onboarding answers + extra intake fields (previously dropped)
    into a db.profile update. Used by both /intake and /plans/rebuild."""
    # Persist the maxes the plan was actually built from. These were only ever
    # written client-side, so the server had no record of the numbers its own
    # prescribed loads were derived from — which is why maxes could not be edited
    # after onboarding without regenerating the whole program.
    lifts = getattr(intake, "lifts", None)
    if lifts is not None:
        try:
            entered = {k: v for k, v in lifts.model_dump().items() if v}
        except Exception:
            entered = {}
        if entered:
            profile_update["basePRs"] = {**((existing_profile or {}).get("basePRs") or {}), **entered}
    if getattr(intake, "liftUnit", None):
        profile_update["units"] = intake.liftUnit
    if injury_flags:
        profile_update["injuryDetails"] = _reconcile_details_with_flags(
            injury_flags, (existing_profile or {}).get("injuryDetails"))
    if intake.sleepHours is not None:
        profile_update["sleepHours"] = intake.sleepHours
    if intake.stressLevel:
        profile_update["stressLevel"] = intake.stressLevel
    if intake.occupationType:
        profile_update["occupationType"] = intake.occupationType
    if intake.gym:
        profile_update["gymTypes"] = intake.gym
    if intake.competitionDate:
        profile_update["hasCompetition"] = True
        profile_update["competitionDate"] = intake.competitionDate
        if intake.competitionType:
            profile_update["competitionType"] = intake.competitionType
    profile_update["onboardingAnswers"] = _intake_raw_answers(intake)
    profile_update["onboardingAnswersUpdatedAt"] = datetime.now(timezone.utc)

# ── Profile Endpoints ─────────────────────────────────────────────────────────
async def _sync_current_week(userId: str, profile_doc: dict = None) -> int:
    """Recompute profile.currentWeek from the active plan's start date.

    currentWeek was only ever written at plan activation and never advanced, so
    it sat at 1 forever. Fifteen-plus endpoints read it, and the app stamps it on
    every logged set — meaning all program-mode training was recorded as "week 1"
    regardless of when it happened, the volume/compliance charts never moved past
    a single week, and the scheduled-deload check could never fire.

    Derived here from saved_plans.startDate (the same calculation the session
    endpoints already use) and written back, so every existing reader sees a
    correct value without changing 15 call sites.
    """
    try:
        plan_doc = await db.saved_plans.find_one(
            {"userId": userId, "status": "active"}, {"startDate": 1}
        )
        if not plan_doc or not plan_doc.get("startDate"):
            return int((profile_doc or {}).get("currentWeek") or 1)
        derived = _calculate_current_week(plan_doc["startDate"])
        stored = int((profile_doc or {}).get("currentWeek") or 0)
        if derived != stored:
            await db.profile.update_one(
                {"userId": userId},
                {"$set": {"currentWeek": derived, "updatedAt": datetime.now(timezone.utc)}},
            )
            logger.info("[WEEK] user=%s currentWeek %s -> %s (derived from plan start)",
                        userId, stored, derived)
        return derived
    except Exception as e:
        logger.warning("[WEEK] could not sync currentWeek for %s: %s", userId, e)
        return int((profile_doc or {}).get("currentWeek") or 1)


def _profile_from_mongo_lenient(doc: dict) -> "AthleteProfile":
    """Profile docs written by earlier schema generations can hold nulls or
    wrong-typed values that the current strict model rejects. That validation
    error used to 500 every endpoint that echoes the profile — invisibly on
    GET /profile (each client catches it and falls back to local storage) and
    user-visibly on /profile/switch-mode ("Could not switch mode"). Nulls are
    dropped first so model defaults apply; if validation still fails, only the
    exact offending fields are dropped and logged, so the athlete gets a
    working profile instead of a 500."""
    data = {k: v for k, v in doc.items() if v is not None}
    try:
        return AthleteProfile.from_mongo(data)
    except Exception as e:
        bad_fields = set()
        for err in (getattr(e, "errors", None) or (lambda: []))():
            loc = err.get("loc") or ()
            if loc:
                bad_fields.add(str(loc[0]))
        logger.warning("[Profile] lenient parse dropped fields %s for userId=%s (%s)",
                       sorted(bad_fields), doc.get("userId"), e)
        cleaned = {k: v for k, v in data.items() if k not in bad_fields}
        return AthleteProfile.from_mongo(cleaned)


@api_router.get("/profile")
async def get_profile(userId: str = Depends(get_current_user)):
    doc = await db.profile.find_one({"userId": userId})
    if not doc:
        # Graceful fallback for users who haven't completed onboarding yet
        raise HTTPException(status_code=404, detail="Profile not found")
    # Keep the training week honest. The app reads this on every foreground and
    # stamps it on every logged set, so a stale value corrupts training history.
    week = await _sync_current_week(userId, doc)
    doc["currentWeek"] = week
    # One-time backfill for plans built before the Dec 18 fixes, which wrote
    # programStartDate and the intake-seeded maxes only at intake/rebuild:
    # anchor the start date from the active plan and seed zero-valued tracked
    # lifts from the stored intake answers. Guarded by a flag so it runs once.
    if (
        (doc.get("training_mode") or "program") != "free"
        and doc.get("onboardingComplete")
        and not doc.get("intakeBackfilled")
    ):
        fixes: dict = {"intakeBackfilled": True}
        if not doc.get("programStartDate"):
            _plan_doc = await db.saved_plans.find_one(
                {"userId": userId, "status": "active"}, projection={"startDate": 1})
            _start = str((_plan_doc or {}).get("startDate") or "")[:10]
            if _start:
                fixes["programStartDate"] = _start
        try:
            _answer_lifts = ((doc.get("onboardingAnswers") or {}).get("lifts") or {})
            await _create_default_tracked_lifts(
                userId, doc.get("goal") or "strength", db, base_prs=_answer_lifts)
        except Exception as _bf_err:
            logger.warning(f"intake backfill (tracked lifts) failed for {userId}: {_bf_err}")
        await db.profile.update_one({"userId": userId}, {"$set": fixes})
        doc.update(fixes)
    return _profile_from_mongo_lenient(doc).model_dump(exclude={"id"})

@api_router.post("/profile")
async def create_profile(profile: AthleteProfileUpdate, userId: str = Depends(get_current_user)):
    existing = await db.profile.find_one({"userId": userId})
    data = {k: v for k, v in profile.model_dump().items() if v is not None}
    data["updatedAt"] = datetime.now(timezone.utc)
    data["userId"] = userId          # always stamp userId
    # Injury sync: details are source of truth → flags derived in the same write
    if "injuryDetails" in data:
        data["injuryDetails"] = _clean_injury_details(data["injuryDetails"])
        data["injuryFlags"] = _active_flags_from_details(data["injuryDetails"])
    elif "injuryFlags" in data:
        data["injuryDetails"] = _reconcile_details_with_flags(
            data["injuryFlags"], (existing or {}).get("injuryDetails"))
    data.update(_onboarding_capture_updates(data))  # capture raw answers on edit
    if existing:
        await db.profile.update_one({"_id": existing["_id"]}, {"$set": data})
        doc = await db.profile.find_one({"_id": existing["_id"]})
    else:
        default = AthleteProfile(**data)
        d = default.to_mongo()
        d["userId"] = userId
        result = await db.profile.insert_one(d)
        doc = await db.profile.find_one({"_id": result.inserted_id})
    return _profile_from_mongo_lenient(doc).model_dump(exclude={"id"})

@api_router.put("/profile")
async def update_profile(profile: AthleteProfileUpdate, userId: str = Depends(get_current_user)):
    data = {k: v for k, v in profile.model_dump().items() if v is not None}
    data["updatedAt"] = datetime.now(timezone.utc)
    data["userId"] = userId          # keep userId stamped
    # Injury sync: details are source of truth → flags derived in the same write
    if "injuryDetails" in data:
        data["injuryDetails"] = _clean_injury_details(data["injuryDetails"])
        data["injuryFlags"] = _active_flags_from_details(data["injuryDetails"])
    elif "injuryFlags" in data:
        _existing = await db.profile.find_one({"userId": userId}) or {}
        data["injuryDetails"] = _reconcile_details_with_flags(
            data["injuryFlags"], _existing.get("injuryDetails"))
    data.update(_onboarding_capture_updates(data))  # capture raw answers on edit
    # Upsert — create profile if it doesn't exist yet (e.g. during onboarding)
    await db.profile.update_one({"userId": userId}, {"$set": data}, upsert=True)
    # Mirror onboarding completion onto db.users — that (not db.profile) is what
    # GET /auth/me reads, and the app's launch screen treats it as authoritative.
    # Without this, users who finish via the "just track" or import paths get
    # bounced back to the onboarding path picker on every launch.
    if data.get("onboardingComplete"):
        await db.users.update_one({"userId": userId}, {"$set": {"onboardingComplete": True}})
    doc = await db.profile.find_one({"userId": userId})
    return _profile_from_mongo_lenient(doc).model_dump(exclude={"id"})

# ── Injury Intelligence ───────────────────────────────────────────────────────

def _build_injury_keywords(injuries: list) -> set:
    keywords = set()
    for inj in injuries:
        inj_lower = inj.lower()
        if "knee" in inj_lower:
            keywords.add("knee_moderate")
            if "severe" in inj_lower: keywords.add("knee_severe")
        if "back" in inj_lower or "lumbar" in inj_lower:
            keywords.add("low_back_moderate")
            if "severe" in inj_lower: keywords.add("low_back_severe")
        if "hamstring" in inj_lower or "bicep femoris" in inj_lower:
            keywords.add("hamstring_moderate")
            if "severe" in inj_lower: keywords.add("hamstring_severe")
        if "shoulder" in inj_lower or "rotator" in inj_lower:
            keywords.add("shoulder_moderate")
            if "severe" in inj_lower: keywords.add("shoulder_severe")
        if "elbow" in inj_lower or "tricep" in inj_lower or "bicep" in inj_lower:
            keywords.add("elbow_severe")
        if "wrist" in inj_lower: keywords.add("wrist_severe")
        if "hip" in inj_lower or "groin" in inj_lower: keywords.add("hip_moderate")
        if "nerve" in inj_lower or "sciatica" in inj_lower: keywords.add("low_back_moderate")
        # SI Joint / Pelvis / Sacroiliac — spinal instability pattern
        if "si joint" in inj_lower or "pelvis" in inj_lower or "sacroiliac" in inj_lower or "sacro" in inj_lower:
            keywords.add("si_joint_moderate")
            keywords.add("low_back_moderate")
        # Upper back / thoracic spine
        if "thoracic" in inj_lower or "upper back" in inj_lower or "thorax" in inj_lower:
            keywords.add("upper_back_moderate")
    keywords.discard("")
    return keywords

_EXERCISE_CONTRAINDICATIONS = [
    {"name": "SSB Box Squat",              "contra": ["knee_severe"],                                       "cat": "Heavy Lower"},
    {"name": "Speed Box Squat",            "contra": ["knee_severe"],                                       "cat": "Speed Lower"},
    {"name": "Pause Back Squat",           "contra": ["knee_moderate"],                                     "cat": "Heavy Lower"},
    {"name": "Belt Squat",                 "contra": [],                                                    "cat": "Heavy Lower"},
    {"name": "Conventional Deadlift",      "contra": ["low_back_severe", "hamstring_severe", "si_joint_moderate"], "cat": "Heavy Lower"},
    {"name": "Sumo Deadlift",              "contra": ["hip_moderate", "low_back_severe", "si_joint_moderate"], "cat": "Heavy Lower"},
    {"name": "Trap Bar Deadlift",          "contra": ["low_back_severe"],                                   "cat": "Heavy Lower"},
    {"name": "Romanian Deadlift (RDL)",    "contra": ["hamstring_severe", "si_joint_moderate"],             "cat": "Heavy Lower"},
    {"name": "Good Morning",               "contra": ["low_back_severe", "si_joint_moderate"],              "cat": "Heavy Lower"},
    {"name": "Block Pull",                 "contra": [],                                                    "cat": "Heavy Lower"},
    {"name": "Speed Deadlift",             "contra": ["low_back_severe", "si_joint_moderate"],              "cat": "Speed Lower"},
    {"name": "Leg Press",                  "contra": ["knee_moderate"],                                     "cat": "Accessory"},
    {"name": "Glute-Ham Raise (GHR)",      "contra": ["knee_severe", "hamstring_severe"],                   "cat": "Accessory"},
    {"name": "Lying Leg Curl",             "contra": ["hamstring_severe"],                                  "cat": "Accessory"},
    {"name": "Standing Leg Curl",          "contra": ["hamstring_severe"],                                  "cat": "Accessory"},
    {"name": "Floor Press",                "contra": ["shoulder_severe"],                                   "cat": "Heavy Upper"},
    {"name": "Close-Grip Bench Press",     "contra": ["shoulder_moderate", "elbow_severe"],                 "cat": "Heavy Upper"},
    {"name": "JM Press",                   "contra": ["elbow_severe"],                                     "cat": "Heavy Upper"},
    {"name": "Speed Bench Press",          "contra": ["shoulder_severe"],                                   "cat": "Speed Upper"},
    {"name": "Overhead Press (Barbell)",   "contra": ["shoulder_severe"],                                   "cat": "Heavy Upper"},
    {"name": "Log Clean and Press",        "contra": ["shoulder_severe", "elbow_severe"],                   "cat": "Heavy Upper / Strongman"},
    {"name": "Axle Press",                 "contra": ["shoulder_severe", "wrist_severe"],                   "cat": "Heavy Upper / Strongman"},
    {"name": "Pendlay Row",                "contra": ["low_back_severe", "si_joint_moderate"],              "cat": "Supplemental"},
    {"name": "Lat Pulldown",               "contra": ["shoulder_severe"],                                   "cat": "Supplemental"},
    {"name": "Ab Wheel Rollout",           "contra": ["low_back_severe", "si_joint_moderate"],              "cat": "Accessory"},
    {"name": "Tricep Pushdown",            "contra": ["elbow_severe"],                                      "cat": "Accessory"},
    {"name": "Skull Crusher / EZ Bar",     "contra": ["elbow_severe"],                                      "cat": "Accessory"},
    {"name": "Tate Press",                 "contra": ["elbow_severe"],                                      "cat": "Accessory"},
    {"name": "Farmer Carry",               "contra": ["wrist_severe"],                                      "cat": "Conditioning / Strongman"},
    {"name": "Zercher Carry",              "contra": ["elbow_severe", "low_back_severe"],                   "cat": "Conditioning / Strongman"},
    {"name": "Yoke Carry",                 "contra": ["low_back_severe"],                                   "cat": "Conditioning / Strongman"},
    {"name": "Stone to Shoulder",          "contra": ["low_back_severe", "shoulder_severe", "hip_moderate"],"cat": "Strongman"},
    {"name": "Keg Toss",                   "contra": ["shoulder_severe", "low_back_severe"],                "cat": "Strongman"},
]

@api_router.get("/plan/year")
async def get_year_plan_mongo(userId: str = Depends(get_current_user)):
    """Get full annual plan — auto-loads from MongoDB if not in memory after restart."""
    await _ensure_plan_loaded(userId)
    plan = _prog_store["plans"].get(userId)
    if not plan:
        raise HTTPException(status_code=404, detail="No plan found. Complete onboarding first.")
    return plan.model_dump()


# ── Programs Library endpoints ────────────────────────────────────────────────

async def _plan_stats(plan_id: str, user_id: str) -> dict:
    """Return sessions_completed and prs_hit for a plan."""
    # Sessions = distinct dates logged while this plan was active
    logged_dates = await db.log.distinct("date", {"userId": user_id, "planId": plan_id})
    sessions_completed = len(logged_dates)

    # PRs hit = count of exercises where user set a new best e1rm during this plan
    # vs. their personal best before the plan started
    prs_hit = 0
    try:
        # Get the plan start date
        plan_doc = await db.saved_plans.find_one({"planId": plan_id}, projection={"startDate": 1})
        plan_start = (plan_doc or {}).get("startDate", "")

        # Exercises logged during this plan with e1rm > 0
        plan_logs = await db.log.find(
            {"userId": user_id, "planId": plan_id, "e1rm": {"$gt": 0}},
            projection={"exercise": 1, "e1rm": 1, "date": 1},
        ).to_list(5000)

        # Group max e1rm per exercise during this plan
        during: dict[str, float] = {}
        for entry in plan_logs:
            ex = entry.get("exercise", "")
            e1rm = float(entry.get("e1rm", 0))
            if e1rm > during.get(ex, 0):
                during[ex] = e1rm

        # Compare against max e1rm before this plan started — single batched query
        if during:
            all_prior = await db.log.find(
                {"userId": user_id, "exercise": {"$in": list(during.keys())},
                 "date": {"$lt": plan_start}, "e1rm": {"$gt": 0}},
                projection={"exercise": 1, "e1rm": 1},
            ).to_list(5000)
            prior_by_ex: dict[str, float] = {}
            for e in all_prior:
                ex = e.get("exercise", "")
                prior_by_ex[ex] = max(prior_by_ex.get(ex, 0.0), float(e.get("e1rm", 0)))
            for ex, max_during in during.items():
                if max_during > prior_by_ex.get(ex, 0.0):
                    prs_hit += 1
    except Exception:
        prs_hit = 0

    return {"sessions_completed": sessions_completed, "prs_hit": prs_hit}


def _serialize_plan(doc: dict, stats: dict | None = None) -> dict:
    """Convert a saved_plans MongoDB document to a clean API response dict."""
    doc = {k: v for k, v in doc.items() if k not in ("_id", "_saved_at")}
    # Serialize datetime fields to ISO strings
    for field in ("createdAt", "archivedAt", "generatedAt", "lastModified"):
        val = doc.get(field)
        if hasattr(val, "isoformat"):
            doc[field] = val.isoformat()
    if stats:
        doc["sessions_completed"] = stats["sessions_completed"]
        doc["prs_hit"] = stats["prs_hit"]
    return doc


@api_router.get("/programs")
async def get_programs(userId: str = Depends(get_current_user)):
    """
    Return the user's program library.
    Response: { active: Plan | null, archived: Plan[] }
    Stats (sessions_completed, prs_hit) are embedded in each plan object.
    """
    active_doc = await db.saved_plans.find_one(
        {"userId": userId, "status": "active"},
        sort=[("generatedAt", -1)],
    )
    archived_docs = await db.saved_plans.find(
        {"userId": userId, "status": "archived"}
    ).sort("archivedAt", -1).to_list(100)

    active_plan = None
    if active_doc:
        stats = await _plan_stats(active_doc.get("planId", ""), userId)
        active_plan = _serialize_plan(active_doc, stats)

    archived_plans = []
    for doc in archived_docs:
        stats = await _plan_stats(doc.get("planId", ""), userId)
        archived_plans.append(_serialize_plan(doc, stats))

    return {"active": active_plan, "archived": archived_plans}


@api_router.post("/programs/{plan_id}/activate")
async def activate_program(plan_id: str, userId: str = Depends(get_current_user)):
    """
    Re-activate an archived plan. Archives the current active plan first.
    Body for profile update supplied via optional query params.
    Returns: { plan: <activated plan>, prompt_resume_choice: bool, last_active_week: int }
    so the frontend can show the "Resume Week N / Start over" modal.
    """
    # Fetch the target plan and verify ownership
    target = await db.saved_plans.find_one({"planId": plan_id})
    if not target:
        raise HTTPException(status_code=404, detail="Program not found.")
    if target.get("userId") != userId:
        raise HTTPException(status_code=403, detail="Not your program.")

    # Free-mode check
    profile_doc = await db.profile.find_one({"userId": userId}) or {}
    if profile_doc.get("training_mode") == "free":
        raise HTTPException(status_code=400, detail="Cannot activate a program in free training mode.")

    # Archive current active plan (snapshot currentWeek)
    now_utc = datetime.now(timezone.utc)
    current_week = int(profile_doc.get("currentWeek", 1))
    await db.saved_plans.update_one(
        {"userId": userId, "status": "active"},
        {"$set": {"status": "archived", "archivedAt": now_utc, "lastActiveWeek": current_week}},
    )

    # Activate the target plan
    await db.saved_plans.update_one(
        {"_id": target["_id"]},
        {"$set": {"status": "active", "archivedAt": None}},
    )

    # Evict in-memory cache so _ensure_plan_loaded picks up the new active plan
    _prog_store["plans"].pop(userId, None)

    # Return activated plan + resume-choice signal
    last_active_week = target.get("lastActiveWeek", 1)
    updated = await db.saved_plans.find_one({"_id": target["_id"]})
    return {
        "plan": _serialize_plan(updated),
        "prompt_resume_choice": True,
        "last_active_week": last_active_week,
        "total_weeks": target.get("totalWeeks", 52),
    }


@api_router.post("/programs/{plan_id}/reactivate")
async def reactivate_program_at_week(
    plan_id: str,
    body: dict,
    userId: str = Depends(get_current_user),
):
    """
    Bug 1 fix: re-anchor an existing plan to a specific startWeek.

    • Updates saved_plans.startDate using the same Monday-anchored math as
      activate_extracted_plan (documents.py line 446).
    • Re-marks phase/block statuses based on the chosen start_week.
    • Updates profile.currentWeek + programStartDate to keep the 15+ legacy
      currentWeek readers in sync (full 'derive-everywhere' refactor is post-beta debt).
    • Evicts in-memory plan cache so the next today-session call picks up the new startDate.
    """
    from datetime import timedelta as _td

    target = await db.saved_plans.find_one({"planId": plan_id, "userId": userId})
    if not target:
        raise HTTPException(status_code=404, detail="Program not found.")

    total_weeks = target.get("totalWeeks", 52)
    start_week  = max(1, min(int(body.get("startWeek", 1)), total_weeks))

    # Monday-anchored startDate: same math as documents.py
    now         = datetime.now(timezone.utc)
    today_dow   = now.weekday()                         # 0=Mon … 6=Sun
    this_monday = now - _td(days=today_dow)
    plan_start  = this_monday - _td(weeks=start_week - 1)
    new_start   = plan_start.strftime("%Y-%m-%d")

    # Re-mark phase/block statuses
    phases = target.get("phases", [])
    for _ph in phases:
        _active = _ph.get("startWeek", 1) <= start_week <= _ph.get("endWeek", 1)
        _ph["status"] = "current" if _active else "upcoming"
        for _bl in _ph.get("blocks", []):
            _bl["status"] = "current" if _active else "upcoming"

    await db.saved_plans.update_one(
        {"_id": target["_id"]},
        {"$set": {"startDate": new_start, "phases": phases, "status": "active"}},
    )

    # Keep profile.currentWeek in sync for legacy readers (coach, analytics, etc.)
    await db.profile.update_one(
        {"userId": userId},
        {"$set": {"currentWeek": start_week, "programStartDate": new_start}},
        upsert=True,
    )

    # Evict in-memory cache
    _prog_store["plans"].pop(userId, None)

    logger.info(
        "[REACTIVATE] user=%s plan=%s → startWeek=%d startDate=%s",
        userId, plan_id, start_week, new_start,
    )
    return {"success": True, "startDate": new_start, "startWeek": start_week}


@api_router.put("/programs/{plan_id}")
async def update_program(
    plan_id: str,
    body: dict,
    userId: str = Depends(get_current_user),
):
    """Update mutable fields on a plan (currently: name)."""
    target = await db.saved_plans.find_one({"planId": plan_id})
    if not target:
        raise HTTPException(status_code=404, detail="Program not found.")
    if target.get("userId") != userId:
        raise HTTPException(status_code=403, detail="Not your program.")

    allowed_updates: dict = {}
    if "name" in body and isinstance(body["name"], str):
        allowed_updates["name"] = body["name"].strip()[:120]

    if not allowed_updates:
        raise HTTPException(status_code=400, detail="No updatable fields provided.")

    await db.saved_plans.update_one({"_id": target["_id"]}, {"$set": allowed_updates})
    # Also update in-memory cache if this plan is currently active
    if _prog_store["plans"].get(userId) and target.get("planId") == (
        getattr(_prog_store["plans"][userId], "planId", None)
    ):
        _prog_store["plans"].pop(userId, None)

    updated = await db.saved_plans.find_one({"_id": target["_id"]})
    return _serialize_plan(updated)


@api_router.delete("/programs/{plan_id}")
async def delete_program(plan_id: str, userId: str = Depends(get_current_user)):
    """Hard-delete an archived plan. Refuses if plan is active."""
    target = await db.saved_plans.find_one({"planId": plan_id})
    if not target:
        raise HTTPException(status_code=404, detail="Program not found.")
    if target.get("userId") != userId:
        raise HTTPException(status_code=403, detail="Not your program.")
    if target.get("status") == "active":
        raise HTTPException(
            status_code=400,
            detail="Cannot delete an active program. Archive it first by building a new program.",
        )

    await db.saved_plans.delete_one({"_id": target["_id"]})
    return {"deleted": True, "planId": plan_id}


@api_router.patch("/programs/{program_id}/sessions/{session_id}/exercises/{exercise_id}/category")
async def update_exercise_category_in_plan(
    program_id: str, session_id: str, exercise_id: str,
    body: dict, userId: str = Depends(get_current_user)
):
    """Update exercise category in current + all future occurrences of same session type.
    proposedPlan in documents collection is NOT modified — only saved_plans is updated.
    """
    new_category = (body.get("category") or "").lower()
    valid_cats = {"main", "supplemental", "accessory", "prehab", "warmup", "cooldown", "gpp"}
    if new_category not in valid_cats:
        raise HTTPException(status_code=400, detail=f"category must be one of {sorted(valid_cats)}")

    plan_doc = await db.saved_plans.find_one({"planId": program_id, "userId": userId, "status": "active"})
    if not plan_doc:
        raise HTTPException(status_code=404, detail="Active plan not found.")

    from models.schemas import AnnualPlan as _AP
    plan_obj = _AP(**plan_doc)
    plan_start = str(getattr(plan_obj, "planStartDate", None) or getattr(plan_obj, "startDate", None) or "")
    current_week_num = _calculate_current_week(plan_start) if plan_start else 1

    # Locate target session → exercise to get session type + exercise name
    target_session_type, target_exercise_name = None, None
    for phase in plan_obj.phases:
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                for session in (week.sessions or []):
                    if session.sessionId == session_id:
                        for ex in session.exercises:
                            if ex.sessionExerciseId == exercise_id:
                                target_session_type = session.sessionType
                                target_exercise_name = ex.name
                                break
                        if target_exercise_name:
                            break
                if target_exercise_name:
                    break
            if target_exercise_name:
                break
        if target_exercise_name:
            break

    if not target_session_type or not target_exercise_name:
        raise HTTPException(status_code=404, detail="Exercise not found in plan.")

    # Apply category change to matching exercise in current week + all future weeks
    updated = 0
    for phase in plan_obj.phases:
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                if week.weekNumber < current_week_num:
                    continue
                for session in (week.sessions or []):
                    if str(session.sessionType) != str(target_session_type):
                        continue
                    for ex in session.exercises:
                        if ex.name == target_exercise_name:
                            ex.category = new_category
                            updated += 1

    await _save_plan_to_db(plan_obj, userId)
    _prog_store["plans"].pop(userId, None)  # invalidate in-memory cache
    logger.info(f"[ExCategory] user={userId} exercise='{target_exercise_name}' → '{new_category}' in {updated} sessions")
    return {"success": True, "updatedSessions": updated, "category": new_category}


@api_router.patch("/programs/{program_id}/sessions/{session_id}/exercises/{exercise_id}/fields")
async def update_exercise_fields_in_plan(
    program_id: str, session_id: str, exercise_id: str,
    body: dict, userId: str = Depends(get_current_user)
):
    """P2b: Persist fields[] on exercise for current + all future occurrences of same session type.
    Stores the full typed array so all field combinations (0-2 fields) survive round-trips.
    """
    new_fields = body.get("fields")
    if not isinstance(new_fields, list):
        raise HTTPException(status_code=400, detail="fields must be a list")
    valid_types = {"reps", "weight", "rpe", "time", "distance", "calories", "empty"}
    for f in new_fields:
        if not isinstance(f, dict) or f.get("type") not in valid_types:
            raise HTTPException(status_code=400, detail=f"Invalid field spec: {f}")
    if len(new_fields) > 2:
        raise HTTPException(status_code=400, detail="fields cap is 2")

    plan_doc = await db.saved_plans.find_one({"planId": program_id, "userId": userId, "status": "active"})
    if not plan_doc:
        raise HTTPException(status_code=404, detail="Active plan not found.")

    from models.schemas import AnnualPlan as _AP
    plan_obj = _AP(**plan_doc)
    plan_start = str(getattr(plan_obj, "planStartDate", None) or getattr(plan_obj, "startDate", None) or "")
    current_week_num = _calculate_current_week(plan_start) if plan_start else 1

    target_session_type, target_exercise_name = None, None
    for phase in plan_obj.phases:
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                for session in (week.sessions or []):
                    if session.sessionId == session_id:
                        for ex in session.exercises:
                            if ex.sessionExerciseId == exercise_id:
                                target_session_type = session.sessionType
                                target_exercise_name = ex.name
                                break
                        if target_exercise_name:
                            break
                if target_exercise_name:
                    break
            if target_exercise_name:
                break
        if target_exercise_name:
            break

    if not target_session_type or not target_exercise_name:
        raise HTTPException(status_code=404, detail="Exercise not found in plan.")

    updated = 0
    for phase in plan_obj.phases:
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                if week.weekNumber < current_week_num:
                    continue
                for session in (week.sessions or []):
                    if str(session.sessionType) != str(target_session_type):
                        continue
                    for ex in session.exercises:
                        if ex.name == target_exercise_name:
                            ex.fields = new_fields
                            updated += 1

    await _save_plan_to_db(plan_obj, userId)
    _prog_store["plans"].pop(userId, None)
    logger.info(f"[ExFields] user={userId} exercise='{target_exercise_name}' fields={new_fields} in {updated} sessions")
    return {"success": True, "updatedSessions": updated, "fields": new_fields}


def _display_group(cat) -> str:
    """Collapse a backend exercise category into the visual section the frontend
    renders it under (warmup / gpp / cooldown / main). Any unexpected or missing
    category safely defaults to 'main' — matching frontend displayGroupOf()."""
    c = (cat.value if hasattr(cat, "value") else str(cat or "")).lower()
    if c == "warmup":   return "warmup"
    if c == "cooldown": return "cooldown"
    if c == "gpp":      return "gpp"
    return "main"


@api_router.patch("/programs/{program_id}/sessions/{session_id}/exercises/{exercise_id}/order")
async def reorder_exercise_in_plan(
    program_id: str, session_id: str, exercise_id: str,
    body: dict, userId: str = Depends(get_current_user)
):
    """Move an exercise up or down. Applies to current + all future sessions of same type.
    proposedPlan in documents collection is NOT modified — only saved_plans is updated.
    """
    new_index = body.get("newIndex")
    direction = (body.get("direction") or "").lower()
    if new_index is not None:
        if not isinstance(new_index, int) or isinstance(new_index, bool):
            raise HTTPException(status_code=400, detail="newIndex must be an integer")
    elif direction not in ("up", "down"):
        raise HTTPException(status_code=400, detail="direction must be 'up' or 'down' (or provide newIndex)")

    plan_doc = await db.saved_plans.find_one({"planId": program_id, "userId": userId, "status": "active"})
    if not plan_doc:
        raise HTTPException(status_code=404, detail="Active plan not found.")

    from models.schemas import AnnualPlan as _AP
    plan_obj = _AP(**plan_doc)
    plan_start = str(getattr(plan_obj, "planStartDate", None) or getattr(plan_obj, "startDate", None) or "")
    current_week_num = _calculate_current_week(plan_start) if plan_start else 1

    # Locate target session → exercise
    target_session_type, target_exercise_name, target_category = None, None, None
    target_session_ref = None
    for phase in plan_obj.phases:
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                for session in (week.sessions or []):
                    if session.sessionId == session_id:
                        for ex in session.exercises:
                            if ex.sessionExerciseId == exercise_id:
                                target_session_type = session.sessionType
                                target_exercise_name = ex.name
                                target_category = ex.category
                                target_session_ref = session
                                break
                        if target_exercise_name:
                            break
                if target_exercise_name:
                    break
            if target_exercise_name:
                break
        if target_exercise_name:
            break

    if not target_session_type or not target_exercise_name:
        raise HTTPException(status_code=404, detail="Exercise not found in plan.")

    # Apply order swap in current week + all future weeks — isolated to the target's
    # display group so a move never jumps across visual sections (matches frontend).
    target_group = _display_group(target_category)

    # Group-relative position of the target within its own session — used as a
    # tiebreaker when a future session holds two same-named same-category exercises.
    _tgt_group = sorted(target_session_ref.exercises, key=lambda e: e.order)
    _tgt_group = [e for e in _tgt_group if _display_group(e.category) == target_group]
    target_group_pos = next(
        (i for i, e in enumerate(_tgt_group) if e.sessionExerciseId == exercise_id), -1
    )

    updated = 0
    for phase in plan_obj.phases:
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                if week.weekNumber < current_week_num:
                    continue
                for session in (week.sessions or []):
                    if str(session.sessionType) != str(target_session_type):
                        continue
                    exs_sorted = sorted(session.exercises, key=lambda e: e.order)
                    group = [e for e in exs_sorted if _display_group(e.category) == target_group]

                    # The current target session: move exactly this exercise by its id.
                    if session.sessionId == session_id:
                        idx = next((i for i, e in enumerate(group) if e.sessionExerciseId == exercise_id), -1)
                    else:
                        # Future sessions: match by name AND category within the group.
                        matches = [
                            i for i, e in enumerate(group)
                            if e.name == target_exercise_name
                            and str(e.category or "") == str(target_category or "")
                        ]
                        if not matches:
                            # Legacy fallback: match by name only within the group.
                            matches = [i for i, e in enumerate(group) if e.name == target_exercise_name]
                        if len(matches) > 1 and target_group_pos in matches:
                            idx = target_group_pos          # disambiguate by position
                        else:
                            idx = matches[0] if matches else -1

                    if idx == -1:
                        continue
                    if new_index is not None:
                        # Move target to an absolute position within its group (clamped).
                        tgt = max(0, min(new_index, len(group) - 1))
                        if tgt != idx:
                            order_pool = [e.order for e in group]   # ascending (group is sorted)
                            moved = group.pop(idx)
                            group.insert(tgt, moved)
                            for k, e in enumerate(group):
                                e.order = order_pool[k]
                            updated += 1
                    elif direction == "up" and idx > 0:
                        group[idx].order, group[idx - 1].order = group[idx - 1].order, group[idx].order
                        updated += 1
                    elif direction == "down" and idx < len(group) - 1:
                        group[idx].order, group[idx + 1].order = group[idx + 1].order, group[idx].order
                        updated += 1

    await _save_plan_to_db(plan_obj, userId)
    _prog_store["plans"].pop(userId, None)  # invalidate in-memory cache
    _mode = f"newIndex={new_index}" if new_index is not None else f"direction='{direction}'"
    logger.info(f"[ExOrder] user={userId} exercise='{target_exercise_name}' {_mode} in {updated} sessions")
    return {"success": True, "updatedSessions": updated,
            "direction": direction or None, "newIndex": new_index}


@api_router.delete("/programs/{program_id}/sessions/{session_id}/exercises/{exercise_id}")
async def remove_exercise_from_plan(
    program_id: str, session_id: str, exercise_id: str,
    userId: str = Depends(get_current_user)
):
    """Remove an exercise from current + all future occurrences of the same session type."""
    plan_doc = await db.saved_plans.find_one({"planId": program_id, "userId": userId, "status": "active"})
    if not plan_doc:
        raise HTTPException(status_code=404, detail="Active plan not found.")

    from models.schemas import AnnualPlan as _AP
    plan_obj = _AP(**plan_doc)
    plan_start = str(getattr(plan_obj, "planStartDate", None) or getattr(plan_obj, "startDate", None) or "")
    current_week_num = _calculate_current_week(plan_start) if plan_start else 1

    # Locate target session → exercise name + session type
    target_session_type, target_exercise_name = None, None
    for phase in plan_obj.phases:
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                for session in (week.sessions or []):
                    if session.sessionId == session_id:
                        for ex in session.exercises:
                            if ex.sessionExerciseId == exercise_id:
                                target_session_type = session.sessionType
                                target_exercise_name = ex.name
                                break
                        if target_exercise_name:
                            break
                if target_exercise_name:
                    break
            if target_exercise_name:
                break
        if target_exercise_name:
            break

    if not target_session_type or not target_exercise_name:
        raise HTTPException(status_code=404, detail="Exercise not found in plan.")

    # Remove from current week + all future weeks
    removed = 0
    for phase in plan_obj.phases:
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                if week.weekNumber < current_week_num:
                    continue
                for session in (week.sessions or []):
                    if str(session.sessionType) != str(target_session_type):
                        continue
                    before = len(session.exercises)
                    session.exercises = [e for e in session.exercises if e.name != target_exercise_name]
                    removed += before - len(session.exercises)

    await _save_plan_to_db(plan_obj, userId)
    _prog_store["plans"].pop(userId, None)
    logger.info(f"[ExRemove] user={userId} exercise='{target_exercise_name}' removed from {removed} sessions")
    return {"success": True, "removedFromSessions": removed, "exercise": target_exercise_name}


@api_router.get("/plan/block/current")
async def get_current_block_mongo(userId: str = Depends(get_current_user)):
    """Get current active block — auto-loads from MongoDB if not in memory."""
    from models.schemas import PhaseStatus as _PhaseStatus
    await _ensure_plan_loaded(userId)
    plan = _prog_store["plans"].get(userId)
    if not plan:
        raise HTTPException(status_code=404, detail="No plan found.")
    for phase in plan.phases:
        if phase.status == _PhaseStatus.CURRENT:
            for block in phase.blocks:
                if block.status == _PhaseStatus.CURRENT:
                    return {
                        "phase": {"name": phase.phaseName, "number": phase.phaseNumber,
                                  "goal": phase.goal, "adaptation": phase.expectedAdaptation},
                        "block": block.model_dump(),
                    }
    if plan.phases and plan.phases[0].blocks:
        phase = plan.phases[0]
        block = phase.blocks[0]
        return {
            "phase": {"name": phase.phaseName, "number": phase.phaseNumber,
                      "goal": phase.goal, "adaptation": phase.expectedAdaptation},
            "block": block.model_dump(),
        }
    raise HTTPException(status_code=404, detail="No active block found.")


@api_router.post("/session/finish")
async def finish_session(body: dict, userId: str = Depends(get_current_user)):
    """Record that the athlete has finished training for the day.

    Deliberately does NOT set session.status = COMPLETED. GET /plan/session/today
    only ever returns sessions whose status is PLANNED or IN_PROGRESS, so a
    completed session is skipped and Today quietly swaps in a different one —
    whose exercises no longer match the sets just logged, which reads to the
    athlete as though the whole session was lost.

    db.log stays the source of truth for what was actually done. This is only
    the "I'm done for today" marker, and it lives server-side and keyed by date
    so it follows the athlete to their other devices instead of sitting in one
    phone's local storage.
    """
    session_id = body.get("sessionId", "")
    finish_date = body.get("date") or datetime.now().strftime("%Y-%m-%d")
    # Whole-workout stopwatch (client-measured, wall-clock). Clamped to 24h so a
    # bad client timestamp can never write an absurd duration.
    try:
        duration_s = int(body.get("durationSeconds"))
        duration_s = max(0, min(duration_s, 24 * 3600))
    except (TypeError, ValueError):
        duration_s = None
    try:
        finish_fields = {
            "userId":     userId,
            "date":       finish_date,
            "sessionId":  session_id,
            # "tracker" finishes must not read as a completed PROGRAM day.
            # Legacy clients send no mode; default "program" for back-compat.
            "mode":       (body.get("mode") or "program"),
            "finishedAt": datetime.now(timezone.utc).isoformat(),
        }
        if duration_s is not None:
            finish_fields["durationSeconds"] = duration_s
        await db.session_finishes.update_one(
            {"userId": userId, "date": finish_date},
            {"$set": finish_fields},
            upsert=True,
        )
        logger.info(f"[FinishSession] {userId} finished {finish_date} (session {session_id or 'n/a'}, duration {duration_s if duration_s is not None else 'n/a'}s)")
    except Exception as e:
        logger.warning(f"[FinishSession] Could not record finish marker: {e}")
    return {
        "sessionId": session_id,
        "completedSets": 0,
        "totalSets": 0,
        "duration": duration_s or 0,
        "wins": ["Session logged successfully"],
        "flags": [],
        "coachNote": "Great work — sets saved to your log.",
        "whatsNext": "Rest up and come back for your next session.",
    }


@api_router.get("/session/finished")
async def get_session_finished(date: str = None, userId: str = Depends(get_current_user)):
    """Has the athlete already finished training on this date?

    Read by Today and Home so "session complete" survives a reinstall and shows
    up on a second device, rather than living only in one phone's storage.
    """
    day = date or datetime.now().strftime("%Y-%m-%d")
    doc = await db.session_finishes.find_one({"userId": userId, "date": day})
    return {
        "date":      day,
        "finished":  bool(doc),
        "sessionId": (doc or {}).get("sessionId", ""),
        "mode":      (doc or {}).get("mode", "program"),
        "durationSeconds": (doc or {}).get("durationSeconds", 0),
    }


@api_router.delete("/session/finish")
async def unfinish_session(date: str = None, userId: str = Depends(get_current_user)):
    """Reopen a day the athlete had marked finished — they logged another set."""
    day = date or datetime.now().strftime("%Y-%m-%d")
    result = await db.session_finishes.delete_one({"userId": userId, "date": day})
    return {"date": day, "deleted": result.deleted_count > 0}


# Ad-hoc exercises are whole cards, but a day's session is small; this only
# exists so a bug or a stale client can't write an unbounded document.
_MAX_ADDED_EXERCISES = 50


@api_router.post("/session/added-exercises")
async def save_added_exercises(body: dict, userId: str = Depends(get_current_user)):
    """Store the exercises an athlete added to one day's session by hand.

    These lived only in a single phone's local storage, so a reinstall or a
    second device lost them — while the sets logged against them stayed in
    db.log, leaving the athlete with logged work for an exercise that appeared
    nowhere in their session.

    Date-scoped, like the rest of a day's overrides: the plan itself is never
    modified and the addition clears at day roll. Posting an empty list removes
    the day's record, which is how the client clears it.
    """
    day = body.get("date") or datetime.now().strftime("%Y-%m-%d")
    has_exercises = "exercises" in body
    has_skipped   = "skipped" in body
    exercises = body.get("exercises") or []
    skipped   = body.get("skipped") or []
    if not isinstance(exercises, list):
        raise HTTPException(status_code=422, detail="exercises must be a list")
    if not isinstance(skipped, list):
        raise HTTPException(status_code=422, detail="skipped must be a list")
    exercises = exercises[:_MAX_ADDED_EXERCISES]
    skipped   = skipped[:_MAX_ADDED_EXERCISES]

    # The two halves of a day's override (exercises added, prescribed exercises
    # skipped/replaced) are stored in ONE record but written by different client
    # paths — only overwrite the half the caller actually sent.
    existing = await db.session_added_exercises.find_one({"userId": userId, "date": day}) or {}
    final_exercises = exercises if has_exercises else (existing.get("exercises") or [])
    final_skipped   = skipped   if has_skipped   else (existing.get("skipped") or [])

    if final_exercises or final_skipped:
        await db.session_added_exercises.update_one(
            {"userId": userId, "date": day},
            {"$set": {
                "userId":    userId,
                "date":      day,
                "exercises": final_exercises,
                "skipped":   final_skipped,
                "updatedAt": datetime.now(timezone.utc).isoformat(),
            }},
            upsert=True,
        )
    else:
        await db.session_added_exercises.delete_one({"userId": userId, "date": day})
    return {"date": day, "count": len(final_exercises), "skippedCount": len(final_skipped)}


@api_router.get("/session/added-exercises")
async def get_added_exercises(date: str = None, userId: str = Depends(get_current_user)):
    """The exercises this athlete added to the given day — and the prescribed
    exercises they removed/replaced for that day — from any device."""
    day = date or datetime.now().strftime("%Y-%m-%d")
    doc = await db.session_added_exercises.find_one({"userId": userId, "date": day})
    return {
        "date": day,
        "exercises": (doc or {}).get("exercises", []),
        "skipped":   (doc or {}).get("skipped", []),
    }


# ── Data export ────────────────────────────────────────────────────────────────

# Derived from the shared per-user collection inventory (user_collections.py),
# which the delete-account purge in routers/auth.py also uses: if the app is
# willing to erase it in one tap, the athlete is entitled to a copy of it.
# Deliberately excluded from export (but still purged on delete): machine-derived
# data that is rebuilt from the records that ARE exported —
#   user_document_chunks          embedding vectors (megabytes of model numbers)
#   coach_voice_transcriptions    voice transcription cache
#   coach_voice_tts               TTS audio cache
#   training_analytics            analytics derived from the exported logs
#   llm_extractions               LLM document-parsing intermediates
_EXPORT_EXCLUDED = {
    "user_document_chunks", "coach_voice_transcriptions", "coach_voice_tts",
    "training_analytics", "llm_extractions",
}
_EXPORT_COLLECTIONS = [c for c in USER_COLLECTIONS if c not in _EXPORT_EXCLUDED]

_EXPORT_DOC_CAP = 50_000   # per collection; years of daily logging stays far under this


def _export_scrub(value):
    """Make a Mongo document JSON-safe: ObjectId and datetime become strings."""
    if isinstance(value, dict):
        return {("id" if k == "_id" else k): _export_scrub(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_export_scrub(v) for v in value]
    if isinstance(value, ObjectId):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat()
    return value


@api_router.get("/export")
async def export_my_data(userId: str = Depends(get_current_user)):
    """The athlete's complete data, as one JSON document.

    The app has long had a guarded button that permanently erases everything,
    and until now no way to take a copy out first. Every query here is
    userId-scoped; the account block never includes password hashes or reset
    codes.
    """
    user = await db.users.find_one({"userId": userId}) or {}
    account = _export_scrub({
        "userId":           user.get("userId"),
        "email":            user.get("email"),
        "name":             user.get("name"),
        "createdAt":        user.get("createdAt"),
        "subscriptionTier": user.get("subscriptionTier", "free"),
        "training_mode":    user.get("training_mode"),
    })

    data: dict = {}
    counts: dict = {}
    for coll in _EXPORT_COLLECTIONS:
        docs = await db[coll].find({"userId": userId}).to_list(_EXPORT_DOC_CAP)
        counts[coll] = len(docs)
        data[coll] = [_export_scrub(d) for d in docs]

    return {
        "format":     "the-program-export",
        "version":    1,
        "exportedAt": datetime.now(timezone.utc).isoformat(),
        "account":    account,
        "counts":     counts,
        "data":       data,
    }


class UpdateMaxesBody(BaseModel):
    maxes: dict                      # {"squat": 455, "yoke_walk": 700, "Circus DB": 150, ...}
    rescaleProgram: bool = True      # scale the live plan's remaining loads


@api_router.get("/profile/maxes")
async def get_maxes(userId: str = Depends(get_current_user)):
    """The athlete's training maxes, plus any PRs their logs suggest are stale."""
    from services.max_rescale import MAX_TO_EXERCISES, detect_pr_candidates
    profile = await db.profile.find_one({"userId": userId}) or {}
    base = profile.get("basePRs") or {}
    logs = await db.log.find(
        # Skip un-logged sets and scanned prescriptions (completed:'no') — a
        # target load never lifted must not suggest a new max. Missing
        # completed = legacy row, treated as done.
        {"userId": userId, "weight": {"$gt": 0}, "completed": {"$ne": "no"}}
    ).sort("date", -1).limit(300).to_list(300)
    return {
        "maxes": base,
        "programmingKeys": sorted(MAX_TO_EXERCISES.keys()),
        "units": profile.get("units", "lbs"),
        "prSuggestions": detect_pr_candidates(base, logs, max_unit=profile.get("units", "lbs")),
    }


@api_router.patch("/profile/maxes")
async def update_maxes(body: UpdateMaxesBody, userId: str = Depends(get_current_user)):
    """Update training maxes and rescale the athlete's live program.

    Every prescribed load is a percentage of one of these numbers, so changing a
    max must move the loads derived from it. Weeks already completed are left
    untouched — they are a record of what was actually prescribed at the time.
    Rescaling deliberately preserves block structure and week position; a rebuild
    would reset the athlete's place in their program.
    """
    from services.max_rescale import changed_maxes, rescale_plan_doc

    profile = await db.profile.find_one({"userId": userId}) or {}
    old = dict(profile.get("basePRs") or {})
    new = dict(old)
    for k, v in (body.maxes or {}).items():
        try:
            fv = float(v)
        except (TypeError, ValueError):
            continue
        if fv > 0:
            new[k] = fv
        else:
            new.pop(k, None)   # clearing a value removes it

    await db.profile.update_one(
        {"userId": userId},
        {"$set": {"basePRs": new, "updatedAt": datetime.now(timezone.utc)}},
        upsert=True,
    )

    result = {"maxes": new, "rescaled": False, "exercisesUpdated": 0}
    mults = changed_maxes(old, new)
    if body.rescaleProgram and mults:
        plan_doc = await db.saved_plans.find_one({"userId": userId, "status": "active"})
        if plan_doc:
            current_week = _calculate_current_week(plan_doc.get("startDate", "")) or 1
            plan_doc, touched = rescale_plan_doc(plan_doc, mults, from_week=current_week)
            plan_doc.pop("_id", None)
            await db.saved_plans.replace_one(
                {"planId": plan_doc.get("planId"), "userId": userId}, plan_doc
            )
            _prog_store["plans"].pop(userId, None)   # evict cache so the new loads load
            result.update(rescaled=True, exercisesUpdated=touched,
                          fromWeek=current_week,
                          changedMaxes={k: round(v, 3) for k, v in mults.items()})
            logger.info("[MAXES] user=%s rescaled %d exercises from week %d (%s)",
                        userId, touched, current_week, list(mults.keys()))
    return result


@api_router.get("/progression/suggestions")
async def get_load_suggestions(userId: str = Depends(get_current_user)):
    """Advisory load suggestions for today's session.

    Compares logged RPE against the prescribed RPE and recommends a change. It
    NEVER modifies the plan — the athlete applies a suggestion or ignores it.
    Returns an empty list when there isn't enough logged evidence to be useful.
    """
    from services.load_suggestions import build_suggestions
    try:
        await _ensure_plan_loaded(userId)
        plan = _prog_store["plans"].get(userId)
        if not plan:
            return {"suggestions": []}

        plan_doc = await db.saved_plans.find_one(
            {"userId": userId, "status": "active"}, {"startDate": 1}
        )
        current_week = _calculate_current_week((plan_doc or {}).get("startDate", "")) if plan_doc else 1
        today_day = datetime.now().isoweekday()

        session = None
        for phase in plan.phases:
            for block in phase.blocks:
                for week in block.weeks:
                    if week.weekNumber != current_week:
                        continue
                    for s in week.sessions:
                        if s.dayNumber == today_day:
                            session = s
                            break
        if session is None:
            return {"suggestions": []}

        suggestions = await build_suggestions(db, userId, session)
        return {"suggestions": suggestions, "sessionType": getattr(session.sessionType, "value", str(session.sessionType))}
    except Exception as e:
        logger.warning("[SUGGEST] endpoint failed for user %s: %s", userId, e)
        return {"suggestions": []}


class ApplySuggestionBody(BaseModel):
    exercise: str
    percentChange: float     # e.g. 5 = raise 5%, -7 = back off 7%


@api_router.post("/progression/apply")
async def apply_load_suggestion(body: ApplySuggestionBody, userId: str = Depends(get_current_user)):
    """Apply an accepted load suggestion to the athlete's live plan.

    The suggestion engine is advisory; this is the athlete saying yes. Scales
    only the named exercise, only from the current week forward, using the same
    rescale discipline as a training-max change (completed weeks untouched,
    prescription text rewritten so the UI can't show stale numbers). The
    percent is clamped to the engine's own bounds so a bad client can never
    swing a program by more than a step.
    """
    from services.max_rescale import rescale_single_exercise

    exercise = (body.exercise or "").strip()
    if not exercise:
        raise HTTPException(status_code=400, detail="exercise is required")
    pct = max(-10.0, min(10.0, float(body.percentChange or 0)))
    if abs(pct) < 0.5:
        raise HTTPException(status_code=400, detail="percentChange too small to apply")

    plan_doc = await db.saved_plans.find_one({"userId": userId, "status": "active"})
    if not plan_doc:
        raise HTTPException(status_code=404, detail="No active plan")

    current_week = _calculate_current_week(plan_doc.get("startDate", "")) or 1
    plan_doc, touched = rescale_single_exercise(
        plan_doc, exercise, 1 + pct / 100.0, from_week=current_week
    )
    if touched == 0:
        raise HTTPException(status_code=404, detail=f"'{exercise}' not found in remaining weeks")

    plan_doc.pop("_id", None)
    await db.saved_plans.replace_one(
        {"planId": plan_doc.get("planId"), "userId": userId}, plan_doc
    )
    _prog_store["plans"].pop(userId, None)   # evict cache so the new loads load
    logger.info("[SUGGEST] user=%s applied %+.1f%% to '%s' from week %d (%d sessions)",
                userId, pct, exercise, current_week, touched)
    return {"applied": True, "exercise": exercise, "percentChange": pct,
            "fromWeek": current_week, "exercisesUpdated": touched}


@api_router.get("/plan/session/today")
async def get_today_session_mongo(client_date: str = None, userId: str = Depends(get_current_user)):
    """Get today's session — auto-loads plan from MongoDB if not in memory.

    client_date (YYYY-MM-DD, optional) is the athlete's local date. The server
    clock is UTC, which is already tomorrow for a US athlete every evening —
    without this, evenings serve the next day's session."""
    from models.schemas import PhaseStatus as _PhaseStatus, SessionStatus as _SessionStatus
    _client_now = None
    try:
        if client_date:
            _client_now = datetime.strptime(client_date[:10], "%Y-%m-%d")
    except Exception:
        _client_now = None  # malformed — fall back to server time
    # Free-training mode: no scheduled sessions
    _profile_doc = await db.profile.find_one({"userId": userId})
    if _profile_doc and _profile_doc.get("training_mode") == "free":
        raise HTTPException(status_code=404, detail="Free training mode — no scheduled sessions")
    await _ensure_plan_loaded(userId)
    plan = _prog_store["plans"].get(userId)
    if not plan:
        raise HTTPException(status_code=404, detail="No plan found.")

    today_day = (_client_now or datetime.now()).weekday() + 1  # 1=Mon … 7=Sun
    # Updated to new session terminology — legacy names kept for fallback
    TRAINING_CALENDAR = {
        1: "Heavy Lower",  2: "Heavy Upper",
        4: "Speed Lower",  5: "Speed Upper",
    }
    TRAINING_CALENDAR_LEGACY = {
        1: "Max Effort Lower", 2: "Max Effort Upper",
        4: "Dynamic Effort Lower", 5: "Dynamic Effort Upper",
    }
    # Calculate current week from plan start date
    plan_start = getattr(plan, "planStartDate", None) or getattr(plan, "startDate", None) or ""
    current_week_num = _calculate_current_week(str(plan_start), client_date) if plan_start else 1

    # Fetch user goal for boxing filter (BUG 5)
    profile = await db.profile.find_one({"userId": userId})
    user_goal = (profile.get("goal") or "") if profile else ""
    _cardio_prefs = [str(c).lower() for c in ((profile.get("cardioPreferences") or []) if profile else [])]
    _boxing_names = {"1:1 Boxing Intervals", "Shadowboxing", "Boxing / Recovery / Mobility"}
    is_boxing_user = (
        any(kw in user_goal.lower() for kw in ("boxing", "mma", "martial"))
        or "boxing" in _cardio_prefs
    )

    def _apply_boxing_filter(result: dict) -> dict:
        """Remove boxing exercises for non-boxing users (BUG 5). Also injects
        planId and isImported. Changes the response copy only — the stored plan
        is never written back."""
        if result and plan:
            result["planId"] = getattr(plan, "planId", "")
            # Imported plans carry their own warm-up/cool-down content.
            result["isImported"] = bool(getattr(plan, "sourceDocumentId", None))
            # Every distinct sessionType in the plan. The client uses this to
            # decide whether intensity words (Heavy/Speed) are meaningful for
            # this program — a plan where every day is "Heavy X" has no
            # heavy/light split, so "Heavy" is noise in the session title.
            try:
                _pst: set = set()
                for _tp in (plan.phases or []):
                    for _tb in (_tp.blocks or []):
                        for _tw in (_tb.weeks or []):
                            for _ts in (_tw.sessions or []):
                                if _ts.sessionType:
                                    _pst.add(str(_ts.sessionType))
                result["planSessionTypes"] = sorted(_pst)
            except Exception:
                result["planSessionTypes"] = []
        if is_boxing_user or not result:
            return result
        session = result.get("session", {})
        # Old stored plans may still title the conditioning day with the boxing
        # name — rename it in the response copy for non-boxing users.
        if (session.get("sessionType") or "") == "Boxing / Recovery / Mobility":
            session["sessionType"] = "Recovery / Conditioning"
            result["session"] = session
        exercises = session.get("exercises", [])
        if exercises:
            session["exercises"] = [ex for ex in exercises if ex.get("name") not in _boxing_names]
            result["session"] = session
        return result

    # ── Check calendar overrides — respect moved sessions (ISSUE 5) ──────────────
    today_str = (_client_now or datetime.now()).strftime("%Y-%m-%d")

    # Preferred training days (also used below): the mapping the Schedule uses.
    _pref_raw_early = [str(d).lower() for d in ((profile.get("preferredDays") or []) if profile else [])]
    _sorted_pref = sorted(
        [d for d in _pref_raw_early if d in _DAY_TO_OFFSET],
        key=lambda d: _DAY_TO_OFFSET[d],
    ) or ['monday', 'tuesday', 'thursday', 'friday']

    # Was a session MOVED TO today from another date?
    moved_to_today = await db.calendar_overrides.find_one({"userId": userId, "newDate": today_str})

    # Was today's original session MOVED AWAY to another date?
    moved_from_today = await db.calendar_overrides.find_one({"userId": userId, "originalDate": today_str})

    if moved_to_today:
        # A session was moved TO today. Resolve the EXACT session from the date
        # it originally sat on, inverting the same layout the calendar uses to
        # put sessions on dates. The old lookup matched by sessionType alone,
        # and in an imported plan where every session shares one type ("Full
        # Body") it returned the nearest week's FIRST session — Monday's
        # workout — instead of the one the athlete actually moved.
        _resolved = None   # (phase, block, week, session)
        _orig_date_str = str(moved_to_today.get("originalDate") or "")[:10]
        try:
            from datetime import timedelta as _td_mv
            _orig_dt = datetime.strptime(_orig_date_str, "%Y-%m-%d")
            _ps_dt = datetime.strptime(str(plan_start)[:10], "%Y-%m-%d")
            _ps_monday = _ps_dt - _td_mv(days=_ps_dt.weekday())
            _orig_monday = _orig_dt - _td_mv(days=_orig_dt.weekday())
            _orig_week = int((_orig_monday - _ps_monday).days // 7) + 1
            _orig_wd = _orig_dt.weekday() + 1   # 1=Mon … 7=Sun
            _orig_day_name = _orig_dt.strftime("%A").lower()
            for phase in plan.phases:
                if _resolved: break
                for block in (phase.blocks or []):
                    if _resolved: break
                    for week in (block.weeks or []):
                        if (week.weekNumber or 1) != _orig_week:
                            continue
                        _by_day = sorted(week.sessions or [], key=lambda s: s.dayNumber or 1)
                        if len(_by_day) == len(_sorted_pref):
                            # Generated plans: Nth preferred day ↔ Nth session.
                            if _orig_day_name in _sorted_pref:
                                _idx = _sorted_pref.index(_orig_day_name)
                                if _idx < len(_by_day):
                                    _resolved = (phase, block, week, _by_day[_idx])
                        else:
                            # Imported plans keep their own weekdays.
                            for _i_mv, _s_mv in enumerate(_by_day):
                                _wd_mv = _session_weekday(_s_mv) or min(_i_mv + 1, 7)
                                if _wd_mv == _orig_wd:
                                    _resolved = (phase, block, week, _s_mv)
                                    break
                        break
        except Exception as _mv_err:
            logger.warning(f"[Today] moved-session date resolve failed for {userId}: {_mv_err}")
        if _resolved:
            phase, block, week, session = _resolved
            return _apply_boxing_filter({
                "phase": phase.phaseName, "block": block.blockName,
                "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                "session": session.model_dump(),
            })

        # Fallback: the old type match, nearest week to the current one.
        moved_session_type = moved_to_today.get("sessionType", "")
        _best = None   # (distance from current week, phase, block, week, session)
        for phase in plan.phases:
            for block in (phase.blocks or []):
                for week in (block.weeks or []):
                    for session in (week.sessions or []):
                        if moved_session_type and session.sessionType == moved_session_type:
                            _dist = abs((week.weekNumber or 1) - current_week_num)
                            if _best is None or _dist < _best[0]:
                                _best = (_dist, phase, block, week, session)
        if _best:
            _, phase, block, week, session = _best
            return _apply_boxing_filter({
                "phase": phase.phaseName, "block": block.blockName,
                "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                "session": session.model_dump(),
            })

    if moved_from_today and not moved_to_today:
        # Today's session was moved away and nothing moved here → rest day
        raise HTTPException(status_code=404, detail="Session moved to another day. Today is a rest day.")

    # ── Preferred-day position: the mapping the Schedule page uses ────────────
    # _generate_calendar_events lays each week's sessions IN ORDER onto the
    # athlete's preferred training days, so the Schedule can put session 3 on
    # Friday while this endpoint's dayNumber math (fixed Mon/Tue/Thu/Fri slots)
    # serves session 4 — two pages, two different workouts for the same day.
    # Resolve today the same way the calendar does: if today is the athlete's
    # Nth training day, serve the week's Nth session. Default preferred days
    # match the fixed slots exactly, so athletes without preferences keep the
    # old behavior to the session.
    _today_name = (_client_now or datetime.now()).strftime("%A").lower()
    _pref_idx = _sorted_pref.index(_today_name) if _today_name in _sorted_pref else None

    # ── Primary: week-number–driven lookup (status-independent) ─────────────
    # This path correctly handles extracted plans (whose phases/blocks default
    # to PhaseStatus.UPCOMING) by finding the exact current week directly.
    # It also prevents the "all-weeks" iteration bug where weeks[0] was
    # returned for every day because no week-number filter existed.
    _found = False
    for phase in plan.phases:
        if _found: break
        for block in (phase.blocks or []):
            if _found: break
            for week in (block.weeks or []):
                if week.weekNumber != current_week_num:
                    continue
                _found = True
                # 0th: keep Today and Schedule on the same session. A week with
                # one session per preferred day (generated plans) maps by
                # position: Nth training day → Nth session. A week whose session
                # count differs from the preferred days (imported programs with
                # their own weekday structure) keeps its own days: serve the
                # session whose named/numbered weekday is today. Falls through
                # when nothing matches or the match isn't planned/in-progress.
                _by_day = sorted(week.sessions or [], key=lambda s: s.dayNumber or 1)
                if len(_by_day) == len(_sorted_pref):
                    if _pref_idx is not None and _pref_idx < len(_by_day):
                        _cand = _by_day[_pref_idx]
                        if _cand.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                            return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                    "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                    "session": _cand.model_dump()})
                else:
                    for _cand in _by_day:
                        if _session_weekday(_cand) == today_day and _cand.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                            return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                    "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                    "session": _cand.model_dump()})
                # 1st: exact dayNumber match
                for session in week.sessions:
                    if session.dayNumber == today_day and session.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                        return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                "session": session.model_dump()})
                # 2nd: session-type calendar match
                for cal in (TRAINING_CALENDAR, TRAINING_CALENDAR_LEGACY):
                    expected_type = cal.get(today_day)
                    if expected_type:
                        for session in week.sessions:
                            if session.sessionType == expected_type and session.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                                return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                        "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                        "session": session.model_dump()})
                # 3rd: next upcoming session in week
                for session in week.sessions:
                    if session.dayNumber >= today_day and session.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                        return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                "session": session.model_dump()})
                # 4th: any planned session in week
                for session in week.sessions:
                    if session.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                        return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                "session": session.model_dump()})

    # ── Secondary: legacy status-based lookup (retained for plans that have
    # correct PhaseStatus.CURRENT flags set, e.g. generator-built plans) ─────
    if not _found:
        for phase in plan.phases:
            if phase.status == _PhaseStatus.CURRENT:
                for block in phase.blocks:
                    if block.status == _PhaseStatus.CURRENT:
                        for week in block.weeks:
                            for session in week.sessions:
                                if session.dayNumber == today_day and session.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                                    return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                            "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                            "session": session.model_dump()})
                            for cal in (TRAINING_CALENDAR, TRAINING_CALENDAR_LEGACY):
                                expected_type = cal.get(today_day)
                                if expected_type:
                                    for session in week.sessions:
                                        if session.sessionType == expected_type and session.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                                            return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                                    "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                                    "session": session.model_dump()})
                            for session in week.sessions:
                                if session.dayNumber >= today_day and session.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                                    return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                            "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                            "session": session.model_dump()})
                            for session in week.sessions:
                                if session.status in [_SessionStatus.PLANNED, _SessionStatus.IN_PROGRESS]:
                                    return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                                            "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                                            "session": session.model_dump()})
    # ── Past the plan's last uploaded week: say so instead of lying ──────────
    # Week-by-week imported programs run out when the coach hasn't sent the
    # next file yet. The old last-resort fallback below quietly served the
    # plan's FIRST week here, so week 12 of an 11-week upload showed Week 1's
    # workout as if it were today's.
    _max_week = 0
    try:
        for _p_mw in plan.phases:
            for _b_mw in (_p_mw.blocks or []):
                for _w_mw in (_b_mw.weeks or []):
                    _max_week = max(_max_week, int(_w_mw.weekNumber or 0))
    except Exception:
        _max_week = 0
    if _max_week and current_week_num > _max_week:
        raise HTTPException(
            status_code=404,
            detail=(f"This week (week {current_week_num}) isn't in your plan yet — "
                    f"your plan currently ends at week {_max_week}. Your logs and "
                    "earlier weeks still work; import the new week to keep going."),
        )

    if plan.phases and plan.phases[0].blocks and plan.phases[0].blocks[0].weeks:
        phase = plan.phases[0]
        block = phase.blocks[0]
        week = block.weeks[0]
        if week.sessions:
            return _apply_boxing_filter({"phase": phase.phaseName, "block": block.blockName,
                    "week": f"Week {week.weekNumber}", "currentWeek": current_week_num,
                    "session": week.sessions[0].model_dump()})
    raise HTTPException(status_code=404, detail="No session found for today.")


@api_router.post("/plan/injury-preview")
async def injury_preview(body: dict, userId: str = Depends(get_current_user)):
    """What saving these injury flags would do to the program.

    Read-only twin of /plan/apply-injury-update: it walks the same block with the
    same rules through the same _injury_swap_for lookup, and changes nothing.

    This was a `pass` stub returning null, so Settings showed athletes an empty
    "Review Program Changes" sheet — they confirmed a change with no idea what it
    was. The old comment claimed the real implementation lived in program_router;
    it never did.
    """
    new_injuries = body.get("newInjuryFlags", []) or []

    profile = await db.profile.find_one({"userId": userId})
    if not profile:
        raise HTTPException(404, "Profile not found for this user")

    old_injuries = profile.get("injuryFlags", []) or []
    added   = [i for i in new_injuries if i not in old_injuries]
    removed = [i for i in old_injuries if i not in new_injuries]

    restricted: list = []
    prehab_count = 0
    seen_names: set = set()   # the modal keys rows by name, and one exercise
                              # recurs across every week of the block

    if added and await _ensure_plan_loaded(userId):
        plan  = _prog_store["plans"].get(userId)
        block = _find_current_block(plan, profile.get("currentWeek", 1)) if plan else None
        if block:
            for inj_flag in added:
                injury_type = _detect_injury_type(inj_flag)
                injury_cfg  = _INJURY_MAP.get(injury_type) if injury_type else None
                blocked     = _contraindicated_exercises(inj_flag)
                restrict_kw = injury_cfg.get("restrict_keywords", []) if injury_cfg else []
                if not blocked and not injury_cfg:
                    logger.warning("[InjuryPreview] No config for: %s (type=%s)", inj_flag, injury_type)
                    continue

                for week_obj in block.weeks:
                    for session in week_obj.sessions:
                        for ex in session.exercises:
                            ex_lower = ex.name.lower()
                            if ex.name not in blocked and not any(rk in ex_lower for rk in restrict_kw):
                                continue
                            cat = ex.category.value if hasattr(ex.category, "value") else str(ex.category)
                            new_name, reason = _injury_replacement(injury_cfg, cat, ex.name, blocked)
                            if not new_name:
                                continue
                            if ex.name in seen_names:
                                continue
                            seen_names.add(ex.name)
                            restricted.append({
                                "name":     ex.name,
                                "category": cat,
                                "reason":   f"{reason} — becomes {new_name} ({inj_flag})",
                            })

                # Prehab is added once per week per injury; count it for the
                # summary rather than listing it as a restriction, which it isn't.
                prehab_count += len(injury_cfg.get("prehab_to_add", []))

    # Resolving an injury deliberately reports nothing restored: apply-injury-update
    # only acts on newly-added flags, so past swaps stay in place. Listing them as
    # "restored" would promise a change that never happens.
    restored: list = []

    parts = []
    if restricted:
        parts.append(f"{len(restricted)} exercise{'s' if len(restricted) != 1 else ''} will be swapped")
    if prehab_count:
        parts.append(f"{prehab_count} prehab movement{'s' if prehab_count != 1 else ''} will be added")
    if removed:
        parts.append(
            f"{len(removed)} injury marked resolved — earlier swaps stay in place, "
            "rebuild your program to undo them"
        )
    if not parts:
        parts.append("No changes to your current block" if (added or removed)
                     else "Nothing to change")

    return {
        "addedInjuries":       added,
        "removedInjuries":     removed,
        "exercisesRestricted": restricted,
        "exercisesRestored":   restored,
        "hasChanges":          bool(restricted or prehab_count),
        "summary":             ". ".join(parts) + ".",
    }


# ── Calendar Endpoints ─────────────────────────────────────────────────────────

_DAY_TO_OFFSET = {
    'monday': 0, 'tuesday': 1, 'wednesday': 2, 'thursday': 3,
    'friday': 4, 'saturday': 5, 'sunday': 6,
}


def _session_weekday(session) -> int | None:
    """Day of week 1=Mon…7=Sun a session belongs to, or None.

    Imported plans carry the document's real weekday in the session objective
    ("Saturday Strong Non-Traditional") while their stored dayNumber may be a
    generic slot (Mon/Tue/Wed/Fri/Sat), so a named weekday wins; a dayNumber
    already in 1..7 is the fallback. Takes a Session model or a plain dict
    (plans read straight from Mongo arrive as dicts)."""
    if isinstance(session, dict):
        obj = session.get('objective', '')
        dn  = session.get('dayNumber', None)
    else:
        obj = getattr(session, 'objective', '')
        dn  = getattr(session, 'dayNumber', None)
    low = str(obj or '').lower()
    for name, off in _DAY_TO_OFFSET.items():
        if name in low:
            return off + 1
    return dn if isinstance(dn, int) and 1 <= dn <= 7 else None


def _plan_week_dict(plan: dict, week_num: int) -> dict | None:
    """The {week} dict of a saved-plan document for week_num, or None."""
    try:
        for _ph in plan.get("phases") or []:
            for _bl in _ph.get("blocks") or []:
                for _wk in _bl.get("weeks") or []:
                    if _wk.get("weekNumber") == week_num:
                        return _wk
    except Exception:
        return None
    return None


def _plan_block_phase_for_week(plan: dict, week_num: int) -> tuple[str, str] | None:
    """(block label, phase label) the plan itself gives week_num, or None.

    The coach chat's TRAINING CONTEXT line used to be computed from a
    hardcoded annual template (deloads every 4th week, Intro/Build/Peak),
    which contradicted imported plans — the plan the user uploaded is the
    source of truth for blocks, phases and deloads."""
    try:
        for _ph in plan.get("phases") or []:
            for _bl in _ph.get("blocks") or []:
                for _wk in _bl.get("weeks") or []:
                    if _wk.get("weekNumber") == week_num:
                        phase_label = str(_ph.get("phaseName") or "").strip() or "Main"
                        if _wk.get("isDeload"):
                            phase_label = "Deload"
                        block_label = str(_bl.get("blockNumber") or _ph.get("phaseNumber") or 1)
                        return block_label, phase_label
    except Exception:
        return None
    return None


def _plan_max_week(plan: dict) -> int | None:
    """Highest weekNumber the plan defines, or None."""
    try:
        nums = [
            int(_wk.get("weekNumber"))
            for _ph in plan.get("phases") or []
            for _bl in _ph.get("blocks") or []
            for _wk in _bl.get("weeks") or []
            if _wk.get("weekNumber") is not None
        ]
        return max(nums) if nums else None
    except Exception:
        return None


def _generate_calendar_events(
    plan,
    preferred_days: list,
    overrides: list,
    logged_dates: set = None,
    logged_date_to_types: dict = None,
) -> list:
    """Map plan sessions to real calendar dates using the user's preferred days.
    logged_dates: set of YYYY-MM-DD dates where the user has ANY log entries.
    logged_date_to_types: map of date -> set of session types logged on that date.
    """
    from datetime import datetime as _dt, timedelta as _td
    logged_dates = logged_dates or set()
    logged_date_to_types = logged_date_to_types or {}

    if not preferred_days:
        preferred_days = ['monday', 'tuesday', 'thursday', 'friday']

    sorted_pref = sorted(
        [d.lower() for d in preferred_days if d.lower() in _DAY_TO_OFFSET],
        key=lambda d: _DAY_TO_OFFSET[d],
    )
    if not sorted_pref:
        # Every stored entry was an unrecognized day name (e.g. "mon"). Without
        # this fallback the loop below drops every session and the calendar
        # renders completely empty.
        sorted_pref = ['monday', 'tuesday', 'thursday', 'friday']

    override_map: dict = {}
    for ov in overrides:
        override_map[ov.get('originalDate', '')] = ov.get('newDate', '')

    try:
        plan_start = _dt.strptime(plan.startDate[:10], "%Y-%m-%d")
    except Exception:
        plan_start = _dt.now()
    plan_start_str = plan_start.strftime("%Y-%m-%d")

    events = []
    for phase in (plan.phases or []):
        for block in (phase.blocks or []):
            for week in (block.weeks or []):
                wk_num = week.weekNumber or 1
                # Monday of this week number
                week_monday = plan_start + _td(weeks=wk_num - 1)
                week_monday = week_monday - _td(days=week_monday.weekday())

                sorted_sessions = sorted(week.sessions or [], key=lambda s: s.dayNumber or 1)
                # A week with one session per preferred day (generated plans)
                # maps by position onto those days. A week with a different
                # session count (imported programs with their own weekday
                # structure) keeps its own days — position-mapping would shift
                # every session and silently drop the extras.
                _use_own_days = len(sorted_sessions) != len(sorted_pref)
                for idx, session in enumerate(sorted_sessions):
                    if _use_own_days:
                        _wd = _session_weekday(session) or min(idx + 1, 7)
                        actual_date = week_monday + _td(days=_wd - 1)
                    else:
                        if idx >= len(sorted_pref):
                            break
                        day_name = sorted_pref[idx]
                        actual_date = week_monday + _td(days=_DAY_TO_OFFSET[day_name])
                    date_str = actual_date.strftime("%Y-%m-%d")
                    display_date = override_map.get(date_str, date_str)
                    # A plan built mid-week starts mid-week: never emit sessions
                    # dated before the program started, or the Schedule shows
                    # them as "Not logged" and they count as missed.
                    if display_date < plan_start_str:
                        continue
                    # ── Completion check — mirrors Schedule page logic ─────────────────────
                    # Completed if: plan status, OR logs exist for this date,
                    # OR same session type was logged anywhere this week (today/past ONLY)
                    has_logs_for_date = display_date in logged_dates
                    today_str_backend = _dt.now().strftime("%Y-%m-%d")
                    is_future = display_date > today_str_backend

                    # Never mark a future date as completed via the "same type this week" fallback
                    same_type_this_week = False
                    if not is_future:
                        try:
                            ev_date_obj = _dt.strptime(display_date, "%Y-%m-%d")
                            ev_week_monday = ev_date_obj - _td(days=ev_date_obj.weekday())
                            for d_offset in range(7):
                                check_date = (ev_week_monday + _td(days=d_offset)).strftime("%Y-%m-%d")
                                types_on_day = logged_date_to_types.get(check_date, set())
                                if session.sessionType in types_on_day:
                                    same_type_this_week = True
                                    break
                        except Exception:
                            pass

                    is_completed = (
                        session.status == "completed"
                        or has_logs_for_date
                        or same_type_this_week
                    )

                    events.append({
                        "date":          display_date,
                        "originalDate":  date_str if display_date != date_str else None,
                        "sessionType":   session.sessionType,
                        "sessionId":     session.sessionId,
                        "weekNumber":    wk_num,
                        "phaseNumber":   phase.phaseNumber,
                        "phaseName":     phase.phaseName,
                        "blockName":     block.blockName,
                        "exercises":     [e.model_dump() for e in (session.exercises or [])],
                        "isCompleted":   is_completed,
                        "isOverridden":  display_date != date_str,
                        "isDeloadWeek":  week.isDeload,
                        "coachNote":     session.coachNote or "",
                    })
    return events


@api_router.get("/calendar/events")
async def get_calendar_events(
    start_date: str = "",
    end_date: str = "",
    userId: str = Depends(get_current_user),
):
    """Return calendar events for the user's program mapped to their preferred
    training days, plus logged/uploaded workouts and finished sessions.
    Read-only: the stored plan and session statuses are never modified here."""
    await _ensure_plan_loaded(userId)
    plan = _prog_store["plans"].get(userId)

    profile = await db.profile.find_one({"userId": userId}) or {}
    preferred_days = profile.get("preferredDays", [])
    notif_hour   = profile.get("notificationHour", 7)
    notif_minute = profile.get("notificationMinute", 0)

    # ── Fetch log data for completion status ─────────────────────────────────────
    # Schedule page uses db.log to determine "completed" — we do the same here
    # so Home, Today, and Schedule pages all stay in sync
    user_filter = _user_or_orphan(userId)
    logged_dates: set = set()
    logged_date_to_types: dict = {}       # date → session types logged that day
    logged_by_date: dict = {}             # date → {session title → [exercise names]}
    all_user_logs = await db.log.find(
        user_filter,
        {"date": 1, "week": 1, "sessionType": 1, "sessionTitle": 1, "exercise": 1, "_id": 0}
    ).to_list(5000)
    for lg in all_user_logs:
        # Dates are "YYYY-MM-DD" strings from toISODate; normalize defensively
        # in case legacy rows hold datetimes.
        d = str(lg.get("date") or "")[:10]
        if not d:
            continue
        # Week-0 tracker ("Free Session") logs never complete a PLAN event —
        # they still render as their own synthetic events via logged_by_date.
        if lg.get("week") != 0:
            logged_dates.add(d)
            st = lg.get("sessionType")
            if st:
                if d not in logged_date_to_types:
                    logged_date_to_types[d] = set()
                logged_date_to_types[d].add(st)
        # Week-0 quick-logger entries carry the chosen name in sessionType
        # (older ones never stored sessionTitle) — fall back to it so the
        # Schedule names the session instead of saying "Logged Workout".
        _title = (lg.get("sessionTitle")
                  or (lg.get("sessionType") if lg.get("week") == 0 else None)
                  or "Logged Workout")
        _names = logged_by_date.setdefault(d, {}).setdefault(_title, [])
        _ex = lg.get("exercise")
        if _ex and _ex not in _names:
            _names.append(_ex)

    # Sessions finished via the finish button count as completed even with no
    # logged sets. Completion lives in db.session_finishes — the plan's session
    # status is never read or written for this.
    _finish_rows = await db.session_finishes.find(
        {"userId": userId}, {"date": 1, "mode": 1, "_id": 0}
    ).to_list(5000)
    # A tracker-mode finish must not complete a plan event.
    finished_dates = {
        str(r.get("date") or "")[:10]
        for r in _finish_rows
        if r.get("date") and r.get("mode") != "tracker"
    }

    all_events = []
    if plan:
        overrides = await db.calendar_overrides.find({"userId": userId}).to_list(2000)
        all_events = _generate_calendar_events(
            plan, preferred_days, overrides,
            logged_dates | finished_dates, logged_date_to_types,
        )

    if start_date and end_date:
        all_events = [e for e in all_events if start_date <= e["date"] <= end_date]

    # ── Logged / uploaded workouts without a plan event on that date ─────────────
    # Tracker-mode sessions, scanned uploads, and plan-less accounts show up as
    # their own events. A plan event already on a date suppresses the synthetic
    # one so a training day is never shown twice.
    plan_event_dates = {e["date"] for e in all_events}
    for d in sorted(logged_by_date.keys()):
        if d in plan_event_dates:
            continue
        if start_date and end_date and not (start_date <= d <= end_date):
            continue
        for _title, _ex_names in logged_by_date[d].items():
            all_events.append({
                "date":        d,
                "sessionType": _title,
                "kind":        "logged",
                "isCompleted": True,
                "exercises":   _ex_names,
            })
    all_events.sort(key=lambda e: e["date"])

    if not plan:
        return {"events": all_events, "preferredDays": preferred_days,
                "notificationHour": notif_hour, "notificationMinute": notif_minute}

    return {
        "events":           all_events,
        "preferredDays":    preferred_days,
        "notificationHour": notif_hour,
        "notificationMinute": notif_minute,
        "planName":         plan.planName,
        "planStartDate":    plan.startDate,
    }


@api_router.post("/calendar/reschedule")
async def reschedule_session(body: dict, userId: str = Depends(get_current_user)):
    """Move a session from originalDate to newDate (any future date)."""
    original_date = body.get("originalDate", "")
    new_date       = body.get("newDate", "")
    reason         = body.get("reason", "")
    session_type   = body.get("sessionType", "")

    if not original_date or not new_date:
        raise HTTPException(status_code=400, detail="originalDate and newDate are required.")

    await db.calendar_overrides.replace_one(
        {"userId": userId, "originalDate": original_date},
        {
            "userId":        userId,
            "originalDate":  original_date,
            "newDate":       new_date,
            "sessionType":   session_type,
            "reason":        reason,
            "createdAt":     datetime.utcnow().isoformat(),
        },
        upsert=True,
    )
    return {"success": True, "originalDate": original_date, "newDate": new_date}


@api_router.delete("/calendar/reschedule/{original_date}")
async def undo_reschedule(original_date: str, userId: str = Depends(get_current_user)):
    """Undo a reschedule — restore session to its original date."""
    await db.calendar_overrides.delete_one({"userId": userId, "originalDate": original_date})
    return {"success": True}


@api_router.put("/profile/preferred-days")
async def update_preferred_days(body: dict, userId: str = Depends(get_current_user)):
    """Update the user's preferred training days and notification time."""
    raw_days         = body.get("preferredDays", []) or []
    notif_hour       = body.get("notificationHour")
    notif_minute     = body.get("notificationMinute")

    # Only real day names are stored. Abbreviations or typos used to be saved
    # as-is, and the calendar generator silently produced zero events for them.
    preferred_days = [d.lower() for d in raw_days
                      if isinstance(d, str) and d.lower() in _DAY_TO_OFFSET]
    if not preferred_days:
        raise HTTPException(
            status_code=400,
            detail="Pick at least one training day, using full day names like 'monday'.",
        )

    # Only touch the notification time when the caller sent one — the Settings
    # training-days editor updates days alone and must not reset a stored
    # reminder time back to a default.
    set_fields: dict = {"preferredDays": preferred_days}
    if notif_hour is not None:
        set_fields["notificationHour"] = notif_hour
    if notif_minute is not None:
        set_fields["notificationMinute"] = notif_minute
    await db.profile.update_one(
        {"userId": userId},
        {"$set": set_fields},
        upsert=True,
    )
    return {"success": True, "preferredDays": preferred_days}

    """Preview how changing injury flags would affect the training program."""
    new_injuries = body.get("newInjuryFlags", [])
    # Scope to current user only — never fall back to default user's injuries
    profile = await db.profile.find_one({"userId": userId})
    current_injuries = profile.get("injuryFlags", []) if profile else []

    old_kw = _build_injury_keywords(current_injuries)
    new_kw = _build_injury_keywords(new_injuries)

    added_inj   = [i for i in new_injuries    if i not in current_injuries]
    removed_inj = [i for i in current_injuries if i not in new_injuries]

    restricted = []
    restored   = []
    for ex in _EXERCISE_CONTRAINDICATIONS:
        was_blocked = any(c in old_kw for c in ex["contra"])
        is_blocked  = any(c in new_kw for c in ex["contra"])
        if not was_blocked and is_blocked:
            trigger = next(
                (inj for inj in added_inj
                 if any(c in _build_injury_keywords([inj]) for c in ex["contra"])),
                "new injury"
            )
            restricted.append({"name": ex["name"], "category": ex["cat"], "reason": f"Restricted by: {trigger}"})
        elif was_blocked and not is_blocked:
            restored.append({"name": ex["name"], "category": ex["cat"], "reason": "Injury resolved — exercise restored"})

    parts = []
    if added_inj:   parts.append(f"{len(added_inj)} injury flag(s) added")
    if removed_inj: parts.append(f"{len(removed_inj)} injury flag(s) resolved")
    if restricted:  parts.append(f"{len(restricted)} exercise(s) restricted")
    if restored:    parts.append(f"{len(restored)} exercise(s) restored")

    return {
        "addedInjuries":        added_inj,
        "removedInjuries":      removed_inj,
        "exercisesRestricted":  restricted,
        "exercisesRestored":    restored,
        "hasChanges":           bool(added_inj or removed_inj),
        "summary":              ". ".join(parts) + "." if parts else "No changes detected.",
    }


@api_router.post("/plan/apply-injury-update")
async def apply_injury_update(body: dict, userId: str = Depends(get_current_user)):
    """
    Save accepted injury flag changes to profile AND physically swap restricted exercises
    in the current block, then persist to MongoDB so Today/Log tabs reflect changes immediately.
    """
    new_injuries = body.get("newInjuryFlags", [])

    # ── 1. Fetch profile (scoped to userId — never inherit default user) ─────────
    profile = await db.profile.find_one({"userId": userId})
    if not profile:
        raise HTTPException(404, "Profile not found for this user")

    old_injuries = profile.get("injuryFlags", [])
    added   = [i for i in new_injuries   if i not in old_injuries]
    removed = [i for i in old_injuries   if i not in new_injuries]
    now     = datetime.now(timezone.utc)
    current_week = profile.get("currentWeek", 1)

    # ── 2. Update profile (details kept in sync: dropped flags → 'past') ─────
    await db.profile.update_one(
        {"_id": profile["_id"]},
        {"$set": {
            "injuryFlags": new_injuries,
            "injuryDetails": _reconcile_details_with_flags(new_injuries, profile.get("injuryDetails")),
            "onboardingAnswers.injuries": new_injuries,
            "updatedAt": now,
        }}
    )

    # ── 3. Swap exercises in current block for newly-added injuries ───────────
    changes_by_category: dict = {"main": [], "supplemental": [], "accessory": [], "prehab": []}
    total_swapped = 0
    plan = None

    if added:
        plan_available = await _ensure_plan_loaded(userId)
        if plan_available:
            plan = _prog_store["plans"].get(userId)
            if plan:
                current_block = _find_current_block(plan, current_week)
                if current_block:
                    prehab_added: set = set()

                    for inj_flag in added:
                        injury_type = _detect_injury_type(inj_flag)
                        injury_cfg  = _INJURY_MAP.get(injury_type) if injury_type else None
                        blocked     = _contraindicated_exercises(inj_flag)
                        if not blocked and not injury_cfg:
                            logger.warning(f"No injury config found for: {inj_flag} (type={injury_type})")
                            continue

                        for week_obj in current_block.weeks:
                            for session in week_obj.sessions:
                                for ex in list(session.exercises):
                                    ex_lower = ex.name.lower()
                                    cat = ex.category.value if hasattr(ex.category, "value") else str(ex.category)

                                    restrict = injury_cfg.get("restrict_keywords", []) if injury_cfg else []
                                    if ex.name not in blocked and not any(rk in ex_lower for rk in restrict):
                                        continue

                                    new_name, swap_reason = _injury_replacement(injury_cfg, cat, ex.name, blocked)

                                    if new_name and new_name.lower() != ex_lower:
                                        old_name = ex.name
                                        ex.name = new_name
                                        ex.adjustedFrom = old_name
                                        ex.adjustmentReason = swap_reason
                                        ex.notes = f"Injury ({inj_flag}): {swap_reason}"
                                        dest = cat if cat in changes_by_category else "accessory"
                                        changes_by_category[dest].append({
                                            "from": old_name, "to": new_name, "reason": swap_reason,
                                            "session": session.sessionType.value if hasattr(session.sessionType, "value") else str(session.sessionType),
                                            "week": week_obj.weekNumber,
                                        })
                                        total_swapped += 1
                                        logger.info(f"[InjuryUpdate] Swapped '{old_name}' → '{new_name}' ({swap_reason})")

                                # ── Add prehab exercises (once per week, injury-matched session) ──
                                if injury_cfg:
                                    stype = session.sessionType.value if hasattr(session.sessionType, "value") else str(session.sessionType)
                                    stype_lower = stype.lower()
                                    injury_is_lower = injury_type in ("si joint", "lower back", "knee")
                                    injury_is_upper = injury_type in ("bicep", "shoulder")
                                    is_lower = "lower" in stype_lower
                                    is_upper = "upper" in stype_lower
                                    relevant = (
                                        (injury_is_lower and is_lower) or
                                        (injury_is_upper and is_upper) or
                                        (not injury_is_lower and not injury_is_upper)
                                    )
                                    prehab_key = f"{week_obj.weekNumber}_{inj_flag}"
                                    if relevant and prehab_key not in prehab_added:
                                        from models.schemas import SessionExercise as SE, ExerciseCategory as EC, TargetSet as TS
                                        import re as _re2
                                        for i, pb in enumerate(injury_cfg.get("prehab_to_add", [])):
                                            if not any(pb["name"].lower() in e.name.lower() for e in session.exercises):
                                                sets_str  = pb["prescription"].split("x")[0] if "x" in pb["prescription"] else "3"
                                                reps_str  = pb["prescription"].split("x")[-1].strip() if "x" in pb["prescription"] else "15"
                                                reps_clean = _re2.sub(r'[^0-9]', '', reps_str) or "15"
                                                sets_clean = _re2.sub(r'[^0-9]', '', sets_str) or "3"
                                                pb_ex = SE(
                                                    sessionExerciseId=_prog_id(), name=pb["name"],
                                                    category=EC.PREHAB, prescription=pb["prescription"],
                                                    notes=pb["notes"], order=len(session.exercises) + i + 1,
                                                    targetSets=[TS(setNumber=j+1, targetReps=reps_clean, setType="work") for j in range(int(sets_clean))],
                                                )
                                                session.exercises.append(pb_ex)
                                                changes_by_category["prehab"].append({
                                                    "from": "(none)", "to": pb["name"], "reason": pb["notes"],
                                                    "session": stype, "week": week_obj.weekNumber,
                                                })
                                                total_swapped += 1
                                        prehab_added.add(prehab_key)

    # ── 4. Persist updated plan to MongoDB so Today/Log tabs reflect changes ──
    if plan and total_swapped > 0:
        await _save_plan_to_db(plan, userId)
        logger.info(f"[InjuryUpdate] Saved {total_swapped} exercise changes for user {userId}")

    # ── 5. Log to substitutions changelog ─────────────────────────────────────
    all_changes = [ch for lst in changes_by_category.values() for ch in lst]
    if all_changes:
        for ch in all_changes:
            await db.substitutions.insert_one({
                "userId": userId,
                "timestamp": now, "date": now.strftime("%Y-%m-%d"),
                "week": current_week, "day": "Settings — Injury Update",
                "sessionType": ch.get("session", "Program Update"),
                "originalExercise": ch["from"], "replacementExercise": ch["to"],
                "reason": ch["reason"],
            })
    else:
        reason_parts = []
        if added:   reason_parts.append(f"Added: {', '.join(added)}")
        if removed: reason_parts.append(f"Resolved: {', '.join(removed)}")
        await db.substitutions.insert_one({
            "userId": userId,
            "timestamp": now, "date": now.strftime("%Y-%m-%d"),
            "week": current_week, "day": "Settings — Injury Update",
            "sessionType": "Profile Update",
            "originalExercise": f"Injury Flags: {', '.join(old_injuries) or 'None'}",
            "replacementExercise": f"Injury Flags: {', '.join(new_injuries) or 'None'}",
            "reason": "User accepted injury update. " + ". ".join(reason_parts),
        })

    # ── 6. Build response summary ──────────────────────────────────────────────
    n_main = len(changes_by_category["main"])
    n_supp = len(changes_by_category["supplemental"])
    n_acc  = len(changes_by_category["accessory"])
    n_pre  = len(changes_by_category["prehab"])
    parts  = []
    if n_main: parts.append(f"{n_main} main lift{'s' if n_main>1 else ''} updated")
    if n_supp: parts.append(f"{n_supp} supplemental updated")
    if n_acc:  parts.append(f"{n_acc} accessory updated")
    if n_pre:  parts.append(f"{n_pre} prehab exercise{'s' if n_pre>1 else ''} added")

    msg = f"Program updated: {', '.join(parts)}." if parts else "Injury flags saved. Check back next session for adjusted exercises."

    return {
        "success":             True,
        "message":             msg,
        "added":               added,
        "removed":             removed,
        "exercises_swapped":   total_swapped,
        "changes_by_category": changes_by_category,
        "changes":             all_changes,
    }


# ── Workout Log Endpoints ─────────────────────────────────────────────────────
@api_router.get("/log")
async def get_log_entries(week: Optional[int] = None, exercise: Optional[str] = None,
                           session_type: Optional[str] = None,
                           start_date: Optional[str] = None,
                           end_date: Optional[str] = None,
                           limit: int = 200,
                           userId: str = Depends(get_current_user)):
    query: dict = _user_or_orphan(userId)
    if week is not None: query["week"] = week
    if exercise: query["exercise"] = exercise
    if session_type: query["sessionType"] = session_type
    if start_date and end_date:
        query["date"] = {"$gte": start_date, "$lte": end_date}
    elif start_date:
        query["date"] = {"$gte": start_date}
    elif end_date:
        query["date"] = {"$lte": end_date}
    # Clamp: the default 200 silently truncated a month view for a consistent
    # tracker user (the history page now asks for more), and an unbounded value
    # must not let one request pull an entire collection into memory.
    limit = max(1, min(limit, 1000))
    docs = await db.log.find(query).sort("date", -1).limit(limit).to_list(limit)
    return [WorkoutLogEntry.from_mongo(d).model_dump(exclude={"id"}) | {"id": str(d["_id"])} for d in docs]

@api_router.get("/log/last-used")
async def get_last_used_loads(exercises: str, userId: str = Depends(get_current_user)):
    """
    "What did I use last time?" for a list of exercise names (comma-separated).

    Program exercise names drift between sessions (variations, renames), so an
    exact-string /log?exercise= lookup usually comes back empty — the reason
    the Today page's "Last" row rarely showed anything. This matches on
    normalized names first, then falls back to a similar-named exercise
    (shared movement tokens), flagged exact=false and carrying matchedName so
    the UI can say where the numbers came from.

    Returns {requestedName: {matchedName, date, exact, sets:[...]} | null}.
    """
    from services import log_history as _log_history
    requested = [e.strip() for e in (exercises or "").split(",") if e.strip()][:40]
    if not requested:
        return {}
    today_str = datetime.now().strftime("%Y-%m-%d")
    docs = await db.log.find(
        {**_user_or_orphan(userId), "date": {"$lt": today_str}},
        projection={"exercise": 1, "date": 1, "weight": 1, "reps": 1, "rpe": 1,
                    "weightUnit": 1, "elapsedTime": 1, "duration": 1, "unit": 1,
                    "distance": 1, "distanceUnit": 1, "calories": 1, "setIndex": 1},
    ).sort("date", -1).limit(1000).to_list(1000)
    groups = _log_history.group_last_used(docs)
    return _log_history.match_last_used(requested, groups)

@api_router.post("/log")
async def create_log_entry(entry: WorkoutLogCreate, userId: str = Depends(get_current_user)):
    # P2b: simple weight-and-reps guard replaces P2a is_conditioning check.
    # P4: normalizes kg → lbs when weightUnit is 'kg'.
    # Any set where weight=0 or reps=0 (conditioning, warmup, reps-only) → e1rm=0.
    e1rm = _e1rm_or_zero(entry.weight, entry.reps, entry.weightUnit or "lbs")
    log = WorkoutLogEntry(**entry.model_dump(), userId=userId, e1rm=e1rm)
    # Stamp planId from the user's currently active plan (None in free mode)
    try:
        active_plan_doc = await db.saved_plans.find_one(
            {"userId": userId, "status": "active"}, projection={"planId": 1}
        )
        if active_plan_doc:
            log.planId = active_plan_doc.get("planId")
    except Exception:
        pass
    data = log.to_mongo()
    result = await db.log.insert_one(data)
    doc = await db.log.find_one({"_id": result.inserted_id})
    # Invalidate weekly review cache so it regenerates with fresh data
    # Use weekStart date key (matches new weekly-review endpoint cache key)
    from datetime import timedelta as _td
    _now = datetime.now()
    _day_of_week = _now.weekday()
    _monday = _now - _td(days=_day_of_week)
    _week_start = _monday.strftime("%Y-%m-%d")
    await db.weekly_reviews.delete_one({"userId": userId, "weekStart": _week_start})
    # Refresh training analytics in the background (non-blocking)
    asyncio.create_task(_refresh_training_analytics(db, userId))
    return WorkoutLogEntry.from_mongo(doc).model_dump(exclude={"id"}) | {"id": str(result.inserted_id)}

# ── Per-set commit (Tracker Mode Phase 3) ────────────────────────────────────
class TrackerSetCommit(BaseModel):
    setId: str                          # client-generated UUID — upsert dedup key
    date: str
    sessionTitle: str
    exercise: str
    setIndex: int
    prescriptionType: str
    notes: Optional[str] = None
    # weighted / emom / amrap / for_time
    weight: Optional[float] = None
    reps: Optional[int] = None
    rpe: Optional[float] = None
    # timed
    duration: Optional[float] = None
    durationUnit: Optional[str] = None
    side: Optional[str] = None
    # distance
    load: Optional[float] = None
    distance: Optional[float] = None
    distanceUnit: Optional[str] = None
    # height
    heightVal: Optional[float] = None
    heightUnit: Optional[str] = None
    # calories
    calories: Optional[int] = None
    elapsedTime: Optional[str] = None
    # P4: per-set weight unit. This endpoint was the ONE write path that never
    # stored it, so a kg lifter's tracker sets were saved unitless and scored
    # as pounds — permanently, since the unit could never be recovered.
    weightUnit: Optional[str] = None        # 'lb' or 'kg'; None = legacy (treated as lbs)

@api_router.post("/tracker/commit-set")
async def tracker_commit_set(
    body: TrackerSetCommit,
    userId: str = Depends(get_current_user),
):
    """
    Upsert a single tracker set into the workout log.
    Uses (setId, userId) as the unique key — safe to call on re-commit; never double-writes.
    Abandoned sessions: committed sets persist cleanly because each commit is independent.
    """
    doc: dict = {
        "userId": userId,
        "setId": body.setId,
        "date": body.date,
        "week": 0,                  # sentinel: 0 = free-mode / tracker
        "day": "Free Session",
        "sessionType": body.sessionTitle,
        # Calendar's synthetic "logged" events are titled from sessionTitle;
        # without it a quick-logged session showed as "Logged Workout" on the
        # Schedule however it was named (Eric, Dec 24).
        "sessionTitle": body.sessionTitle,
        "exercise": body.exercise,
        "sets": 1,
        "setIndex": body.setIndex,
        "prescriptionType": body.prescriptionType,
        "weightUnit": body.weightUnit,
        "completed": "yes",
        "notes": body.notes,
        "pain": 0,
        "weight": 0.0, "reps": 0, "rpe": 0.0, "e1rm": 0.0,
    }

    pt = body.prescriptionType
    if pt in ("weighted", "emom", "amrap", "for_time"):
        w = body.weight or 0.0
        r = body.reps or 0
        doc["weight"] = w
        doc["reps"]   = r
        doc["rpe"]    = body.rpe or 0.0
        # Normalize kg → lbs like every other write path, instead of scoring a
        # 100 kg set as a 100 lb one.
        doc["e1rm"]   = _e1rm_or_zero(w, r, body.weightUnit or "lbs")
        # Time-boxed conditioning types carry their time (FOR TIME: result
        # time; AMRAP/EMOM: the window in minutes). Stored in seconds like
        # the timed path; previously dropped, so the time never saved.
        if pt != "weighted" and body.duration:
            dur = body.duration or 0.0
            if (body.durationUnit or "min") == "min":
                dur *= 60
            doc["duration"] = dur
            doc["unit"]     = body.durationUnit or "min"
    elif pt == "timed":
        dur = body.duration or 0.0
        if body.durationUnit == "min":
            dur *= 60
        doc["duration"] = dur
        doc["unit"]     = body.durationUnit or "sec"
        if body.side:
            doc["side"] = body.side
    elif pt == "distance":
        doc["weight"]   = body.load or 0.0
        doc["distance"] = body.distance or 0.0
        doc["unit"]     = body.distanceUnit or "m"
        if body.side:
            doc["side"] = body.side
    elif pt == "height":
        w = body.heightVal or 0.0
        r = body.reps or 0
        doc["weight"] = w
        doc["reps"]   = r
        doc["rpe"]    = body.rpe or 0.0
        doc["unit"]   = body.heightUnit or "in"
        # A 30-inch box jump is not a 30 lb lift. Feeding jump height into the
        # e1RM formula minted fake strength PRs for every height-based set.
        doc["e1rm"]   = 0.0
    elif pt == "calories":
        doc["reps"] = body.calories or 0
        if body.elapsedTime:
            doc["unit"] = f"elapsed:{body.elapsedTime}"

    result = await db.log.update_one(
        {"setId": body.setId, "userId": userId},
        {"$set": doc},
        upsert=True,
    )
    upserted = result.upserted_id is not None
    # Refresh training analytics in the background (non-blocking)
    asyncio.create_task(_refresh_training_analytics(db, userId))
    return {"status": "committed", "upserted": upserted}


# ── Bulk session save (Tracker Mode) ─────────────────────────────────────────
class SessionBulkCreate(BaseModel):
    entries: List[WorkoutLogCreate]

@api_router.post("/log/session-bulk")
async def create_session_bulk(body: SessionBulkCreate, userId: str = Depends(get_current_user)):
    """Bulk-insert all sets for a single free-mode session atomically."""
    if not body.entries:
        raise HTTPException(status_code=400, detail="No entries provided")
    # Look up active plan once (may be None in free mode)
    active_plan_id: Optional[str] = None
    try:
        plan_doc = await db.saved_plans.find_one(
            {"userId": userId, "status": "active"}, projection={"planId": 1}
        )
        if plan_doc:
            active_plan_id = plan_doc.get("planId")
    except Exception:
        pass
    docs_to_insert = []
    for entry in body.entries:
        e1rm = _e1rm_or_zero(entry.weight, entry.reps, entry.weightUnit or "lbs")  # P4 guard
        log = WorkoutLogEntry(**entry.model_dump(), userId=userId, e1rm=e1rm)
        if active_plan_id:
            log.planId = active_plan_id
        data = log.to_mongo()
        docs_to_insert.append(data)
    if docs_to_insert:
        await db.log.insert_many(docs_to_insert)
    # Invalidate weekly review cache for this user
    from datetime import timedelta as _td
    _now = datetime.now()
    _monday = _now - _td(days=_now.weekday())
    _week_start = _monday.strftime("%Y-%m-%d")
    await db.weekly_reviews.delete_one({"userId": userId, "weekStart": _week_start})
    # Refresh training analytics in the background (non-blocking)
    asyncio.create_task(_refresh_training_analytics(db, userId))
    return {"saved": len(docs_to_insert)}


# ── Tracker Mode: fetch log entries by explicit IDs ───────────────────────────
@api_router.get("/log/by-ids")
async def get_log_entries_by_ids(
    ids: str = Query(..., description="Comma-separated log-entry ObjectId strings"),
    userId: str = Depends(get_current_user),
):
    """
    Return specific log entries by their MongoDB _id values.
    Only entries owned by the requesting user are returned.
    Used by tracker-review edit mode to pre-populate the form.
    """
    from bson import ObjectId
    id_list = [s.strip() for s in ids.split(",") if s.strip()]
    oid_list = [ObjectId(s) for s in id_list if ObjectId.is_valid(s)]
    if not oid_list:
        return []
    docs = await db.log.find(
        {"_id": {"$in": oid_list}, "userId": userId}
    ).to_list(len(oid_list))
    return [
        WorkoutLogEntry.from_mongo(d).model_dump(exclude={"id"}) | {"id": str(d["_id"])}
        for d in docs
    ]


# ── Tracker Mode: replace a session's entries (edit mode) ─────────────────────
class SessionUpdate(BaseModel):
    delete_log_ids: List[str]        # existing entry IDs to remove
    new_entries:    List[WorkoutLogCreate]  # replacement entries to insert


@api_router.post("/log/session-update")
async def update_session(
    body: SessionUpdate,
    userId: str = Depends(get_current_user),
):
    """
    Atomically replace a saved tracker session:
      1. Verify all delete_log_ids belong to the requesting user.
      2. Delete the old entries.
      3. Insert the new entries.
      4. Return { deleted: N, inserted: M }.
    """
    from bson import ObjectId

    if not body.delete_log_ids:
        raise HTTPException(status_code=400, detail="delete_log_ids must not be empty")

    oid_list = [ObjectId(s) for s in body.delete_log_ids if ObjectId.is_valid(s)]
    if not oid_list:
        raise HTTPException(status_code=400, detail="No valid log IDs provided")

    # Security: ensure every ID is owned by this user before deleting
    owner_count = await db.log.count_documents({"_id": {"$in": oid_list}, "userId": userId})
    if owner_count != len(oid_list):
        raise HTTPException(
            status_code=403,
            detail="One or more log entries do not belong to this user",
        )

    del_result = await db.log.delete_many({"_id": {"$in": oid_list}, "userId": userId})

    # Build and insert replacement entries
    docs_to_insert = []
    for entry in body.new_entries:
        e1rm = _e1rm_or_zero(entry.weight, entry.reps, entry.weightUnit or "lbs")  # P4 guard
        log  = WorkoutLogEntry(**entry.model_dump(), userId=userId, e1rm=e1rm)
        docs_to_insert.append(log.to_mongo())

    if docs_to_insert:
        await db.log.insert_many(docs_to_insert)

    # Invalidate weekly review cache
    from datetime import timedelta as _td
    _now      = datetime.now()
    _monday   = _now - _td(days=_now.weekday())
    _week_key = _monday.strftime("%Y-%m-%d")
    await db.weekly_reviews.delete_one({"userId": userId, "weekStart": _week_key})

    # Refresh training analytics in the background (non-blocking)
    asyncio.create_task(_refresh_training_analytics(db, userId))

    return {"deleted": del_result.deleted_count, "inserted": len(docs_to_insert)}
@api_router.post("/tracker/parse-session-image")
async def parse_session_image(
    image: FAUploadFile = File(...),
    userId: str = Depends(get_current_user),
):
    """
    1. Validate image (type + size)
    2. Grant first-use freebie if eligible
    3. Check balance, return 402 if zero
    4. Parse the image (the essential step)
    5. Store the image opportunistically — NEVER fatal
    6. Charge a credit only if the parse produced exercises
    7. Return structured entries + image URL + balance

    Ordering note: storage used to run BEFORE the parse and a storage failure
    raised a 500, so a paused/unreachable Supabase project (or a missing
    SUPABASE_SERVICE_ROLE_KEY) silently killed workout scanning entirely. The
    stored image is only a thumbnail for the review screen — it must never
    block logging a workout.
    """
    # ── Step 1: validate ──────────────────────────────────────────────────────
    if image.content_type not in ("image/jpeg", "image/png", "image/heic"):
        raise HTTPException(status_code=400, detail=f"Unsupported image type: {image.content_type}")
    image_bytes = await image.read()
    if len(image_bytes) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Image larger than 10 MB")
    if len(image_bytes) < 1024:
        raise HTTPException(status_code=400, detail="Image too small / corrupt")

    # ── Step 2: maybe grant first-use freebie ─────────────────────────────────
    granted = await _image_credits.maybe_grant_first_use_freebie(db, userId)

    # ── Step 3: check balance ─────────────────────────────────────────────────
    balance = await _image_credits.get_balance(db, userId)
    if balance < 1:
        raise HTTPException(
            status_code=402,
            detail={"error": "Insufficient credits", "balance": balance, "granted_this_call": granted},
        )

    # ── Step 4: parse the image FIRST (the part the user actually needs) ─────
    try:
        parse_result = await _vision_parser.parse_workout_image(image_bytes, model="claude-sonnet-5-5", user_id=userId)
        exercises     = parse_result["exercises"]
        session_title = parse_result.get("session_title")
        session_date  = parse_result.get("session_date")
        confidence    = parse_result.get("confidence", "low")
    except Exception as e:
        # Nothing was charged — the credit is only spent on a usable parse.
        logger.exception("Vision parse failed for user %s", userId)
        return {
            "image_id": None,
            "image_url": None,
            "object_path": None,
            "session_title": None,
            "session_date": None,
            "confidence": "low",
            "exercises": [],
            "credit_used": False,
            "balance_after": balance,
            "granted_this_call": granted,
            "error": _friendly_llm_error(e),
        }

    if not exercises:
        return {
            "image_id": None,
            "image_url": None,
            "object_path": None,
            "session_title": session_title,
            "session_date": session_date,
            "confidence": confidence,
            "exercises": [],
            "credit_used": False,
            "balance_after": balance,
            "granted_this_call": granted,
        }

    # ── Step 5: store the image opportunistically — never fatal ──────────────
    image_id = None
    object_path = None
    signed_url = None
    try:
        upload = _supabase_storage.upload_tracker_image(userId, image_bytes, image.content_type)
        image_id    = upload["image_id"]
        object_path = upload["object_path"]
        signed_url  = upload["signed_url"]
    except Exception as e:
        logger.warning(
            "Tracker image storage unavailable for user %s — returning parsed session "
            "without a stored image: %s", userId, e,
        )

    # ── Step 6: charge, now that we know the parse is usable ─────────────────
    balance_after_spend = await _image_credits.spend_credit(
        db, userId,
        related_id=image_id or f"noimage-{uuid.uuid4()}",
        reason="image_parse",
        metadata={"object_path": object_path} if object_path else None,
    )

    return {
        "image_id": image_id,
        "image_url": signed_url,
        "object_path": object_path,
        "session_title": session_title,
        "session_date": session_date,
        "confidence": confidence,
        "exercises": exercises,
        "credit_used": True,
        "balance_after": balance_after_spend,
        "granted_this_call": granted,
    }

# ── Tracker Mode: parse pasted text (FREE — no credits, no image storage) ────
class ParseSessionTextBody(BaseModel):
    text: str

TEXT_PARSE_MAX_CHARS = 4000

@api_router.post("/tracker/parse-session-text")
async def parse_session_text(
    body: ParseSessionTextBody,
    userId: str = Depends(get_current_user),
):
    """
    Parse a user-pasted workout string into structured exercises.
    FREE — no image credits charged, no Supabase storage.
    Input cap: TEXT_PARSE_MAX_CHARS characters.
    Returns {session_title, session_date, confidence, exercises, error?}.
    """
    text = body.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    if len(text) > TEXT_PARSE_MAX_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"Text too long ({len(text)} chars). Maximum is {TEXT_PARSE_MAX_CHARS} characters.",
        )

    try:
        parse_result = await _vision_parser.parse_workout_text(text, model="claude-sonnet-5-5", user_id=userId)
        exercises     = parse_result["exercises"]
        session_title = parse_result.get("session_title")
        session_date  = parse_result.get("session_date")
        confidence    = parse_result.get("confidence", "low")
    except Exception as e:
        logger.exception("Text parse failed for user %s", userId)
        return {
            "session_title": None,
            "session_date":  None,
            "confidence":    "low",
            "exercises":     [],
            "error":         _friendly_llm_error(e),
        }

    return {
        "session_title": session_title,
        "session_date":  session_date,
        "confidence":    confidence,
        "exercises":     exercises,
    }


# ── Tracker Mode: credit balance lookup ──────────────────────────────────────
@api_router.get("/tracker/credits")
async def get_tracker_credits(userId: str = Depends(get_current_user)):
    """Used by frontend to show balance + decide whether to show paywall."""
    doc = await db.image_credits.find_one({"userId": userId}) or {}
    return {
        "balance": doc.get("balance", 0),
        "first_grant_at": doc.get("first_grant_at"),
        "total_lifetime_granted": doc.get("total_lifetime_granted", 0),
        "total_lifetime_spent": doc.get("total_lifetime_spent", 0),
        "total_lifetime_refunded": doc.get("total_lifetime_refunded", 0),
    }


# ── Tracker Mode: re-sign a previously uploaded image URL ────────────────────
@api_router.get("/tracker/image/{image_id}/url")
async def get_tracker_image_url(image_id: str, userId: str = Depends(get_current_user)):
    """
    Look up the spend transaction for this image_id (verifies ownership),
    read object_path from transaction metadata, return a fresh signed URL.
    """
    txn = await db.credit_transactions.find_one({
        "userId": userId,
        "related_id": image_id,
        "type": "spend",
    })
    if not txn:
        raise HTTPException(status_code=404, detail="Image not found")
    object_path = (txn.get("metadata") or {}).get("object_path")
    if not object_path:
        raise HTTPException(status_code=404, detail="Image path not recorded in transaction")
    try:
        signed_url = _supabase_storage.get_signed_url(object_path)
        return {"signed_url": signed_url, "object_path": object_path}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Could not generate signed URL: {e}")

# ── Tracker Mode: persist exercise display order ──────────────────────────────
class TrackerReorderBody(BaseModel):
    sessionId: str
    orderedExerciseNames: List[str]

# ── Tracker Mode: persist chosen field shape for an exercise (all sets at once) ──
class TrackerExerciseFieldsBody(BaseModel):
    sessionId: str
    exerciseName: str
    fields: list   # serialized FieldSpec[]: e.g. [{"type":"weight"},{"type":"rpe"}]

@api_router.patch("/tracker/exercise-fields")
async def patch_tracker_exercise_fields(
    body: TrackerExerciseFieldsBody,
    userId: str = Depends(get_current_user),
):
    """Write fieldShape to every week=0 log entry for a given exercise in a session.
    Uses update_many so all sets of the exercise share the same field configuration.
    """
    result = await db.log.update_many(
        {
            "userId":    userId,
            "week":      0,
            "sessionId": body.sessionId,
            "exercise":  body.exerciseName,
        },
        {"$set": {"fieldShape": body.fields}},
    )
    logger.info(
        "[TrackerFields] user=%s session=%s exercise=%s fields=%s updated=%d",
        userId, body.sessionId, body.exerciseName, body.fields, result.modified_count,
    )
    return {"success": True, "updated": result.modified_count}


# ── Tracker Mode: per-entry fieldShape patch (legacy sessions without sessionId) ─
class LogFieldShapeBody(BaseModel):
    fields: list   # serialized FieldSpec[]

def _log_oid(entry_id: str) -> ObjectId:
    """Parse a log entry id, answering 404 for a malformed one rather than 500.

    The app mints client-side ids — "added-ex-…", "tracker-ex-…", "manual-…" —
    that travel the same routes as real database ids, and ObjectId() raises
    InvalidId on them. That escaped unhandled, so a set the client thought it had
    logged returned a server error instead of a clean "no such entry". An id that
    cannot name an entry describes a missing one, not a broken server.
    """
    try:
        return ObjectId(entry_id)
    except (InvalidId, TypeError):
        raise HTTPException(status_code=404, detail="Entry not found")


@api_router.patch("/log/{entry_id}/fieldshape")
async def patch_log_fieldshape(
    entry_id: str,
    body: LogFieldShapeBody,
    userId: str = Depends(get_current_user),
):
    """Patch fieldShape on a single log entry (used for __legacy__ sessions)."""
    oid = _log_oid(entry_id)
    existing = await db.log.find_one({"_id": oid})
    if not existing or existing.get("userId") != userId:
        raise HTTPException(status_code=404, detail="Entry not found")
    await db.log.update_one(
        {"_id": oid},
        {"$set": {"fieldShape": body.fields}},
    )
    return {"success": True, "fields": body.fields}


@api_router.patch("/tracker/reorder")
async def reorder_tracker_exercises(
    body: TrackerReorderBody,
    userId: str = Depends(get_current_user),
):
    """Write exerciseOrder (0-based) to all week=0 log entries for each exercise in a session.
    Accepts the desired final order as an array of exercise names.
    Uses update_many so all sets of each exercise receive the same order value.
    """
    updated = 0
    for order_idx, exercise_name in enumerate(body.orderedExerciseNames):
        result = await db.log.update_many(
            {
                "userId":    userId,
                "week":      0,
                "sessionId": body.sessionId,
                "exercise":  exercise_name,
            },
            {"$set": {"exerciseOrder": order_idx}},
        )
        updated += result.modified_count
    logger.info(
        "[TrackerReorder] user=%s session=%s names=%s updated=%d",
        userId, body.sessionId, body.orderedExerciseNames, updated,
    )
    return {"success": True, "updated": updated}


@api_router.put("/log/{entry_id}")
async def update_log_entry(entry_id: str, entry: WorkoutLogCreate, userId: str = Depends(get_current_user)):
    oid = _log_oid(entry_id)
    existing = await db.log.find_one({"_id": oid})
    if not existing or existing.get("userId") != userId:
        raise HTTPException(status_code=404, detail="Entry not found")
    e1rm = _e1rm_or_zero(entry.weight, entry.reps, entry.weightUnit or "lbs")  # P4 guard
    data = entry.model_dump(exclude_none=True)   # exclude_none: don't wipe sessionId/other optional fields not in payload
    data["e1rm"] = e1rm
    data["userId"] = userId
    await db.log.update_one({"_id": oid}, {"$set": data})
    doc = await db.log.find_one({"_id": oid})
    if not doc:
        raise HTTPException(status_code=404, detail="Entry not found")
    return WorkoutLogEntry.from_mongo(doc).model_dump(exclude={"id"}) | {"id": str(doc["_id"])}

@api_router.delete("/log/{entry_id}")
async def delete_log_entry(entry_id: str, userId: str = Depends(get_current_user)):
    oid = _log_oid(entry_id)
    existing = await db.log.find_one({"_id": oid})
    if not existing or existing.get("userId") != userId:
        raise HTTPException(status_code=404, detail="Entry not found")
    await db.log.delete_one({"_id": oid})
    return {"deleted": True}

# ── Phase 6: PATCH effort signal on a logged set ──────────────────────────────
class EffortPatch(BaseModel):
    reps_in_tank: Optional[int] = None   # 0=max effort, 1/2/3+=reserves; null=no answer

@api_router.patch("/log/{entry_id}/effort")
async def patch_log_effort(
    entry_id: str,
    body: EffortPatch,
    userId: str = Depends(get_current_user)
):
    """Store reps-left-in-tank effort signal for a logged set. Never overwrites notes/weight/etc."""
    oid = _log_oid(entry_id)
    existing = await db.log.find_one({"_id": oid})
    if not existing or existing.get("userId") != userId:
        raise HTTPException(status_code=404, detail="Entry not found")
    await db.log.update_one(
        {"_id": oid},
        {"$set": {"reps_in_tank": body.reps_in_tank}}
    )
    return {"updated": True, "reps_in_tank": body.reps_in_tank}

class NotesPatch(BaseModel):
    notes: Optional[str] = None   # null = clear the note

@api_router.patch("/log/{entry_id}/notes")
async def patch_log_notes(
    entry_id: str,
    body: NotesPatch,
    userId: str = Depends(get_current_user)
):
    """Patch only the notes field on a single log entry. Pass notes=null to clear."""
    oid = _log_oid(entry_id)
    existing = await db.log.find_one({"_id": oid})
    if not existing or existing.get("userId") != userId:
        raise HTTPException(status_code=404, detail="Entry not found")
    await db.log.update_one(
        {"_id": oid},
        {"$set": {"notes": body.notes}}
    )
    return {"updated": True, "notes": body.notes}

def _planned_sessions_between(profile_doc: dict, start_date: str, end_date: str) -> int:
    """Scheduled training days in [start_date, end_date]: days whose weekday
    name is in the profile's preferredDays and that are not before
    programStartDate. Keeps Home's stats strip, the weekly review and the
    Schedule tab counting the same denominator, so a Thursday program start
    reads 0/2 for its first partial week everywhere instead of 0/4 in one
    place and 0/2 in another. Falls back to trainingDaysCount when the
    profile has no preferred days or the dates don't parse."""
    from datetime import date as _date, timedelta as _td
    prof = profile_doc or {}
    try:
        fallback = int(prof.get("trainingDaysCount", 4) or 4)
    except Exception:
        fallback = 4
    # preferredDays are stored lowercase ("monday"); strftime("%A") yields
    # "Monday". The old exact-match compare never matched, so every planned
    # count came out 0 and Home showed "4/0 sessions" at "400%" completion.
    preferred = {str(p).lower() for p in (prof.get("preferredDays") or [])}
    if not preferred:
        return fallback
    try:
        d = _date.fromisoformat(str(start_date)[:10])
        d_end = _date.fromisoformat(str(end_date)[:10])
    except Exception:
        return fallback
    program_start = str(prof.get("programStartDate") or "")[:10]
    count = 0
    while d <= d_end:
        ds = d.isoformat()
        if d.strftime("%A").lower() in preferred and (not program_start or ds >= program_start):
            count += 1
        d += _td(days=1)
    return count


async def _planned_sessions_from_plan(
    userId: str, week_num: int, start_date: str, end_date: str, profile_doc: dict,
) -> Optional[int]:
    """Planned-session count for the week from the ACTIVE plan itself, or None.

    An imported plan's week carries its own sessions on its own weekdays
    (e.g. 5 days Mon/Wed/Fri/Sat/Sun, or a 3-day bodyweight week), which can
    differ from the athlete's preferredDays — the plan is the source of truth
    for how many sessions this week holds. Falls back (returns None) whenever
    there is no active plan or the week isn't in it."""
    try:
        plan = await db.saved_plans.find_one({"userId": userId, "status": "active"})
        if not plan:
            return None
        wk = _plan_week_dict(plan, week_num)
        if not wk:
            return None
        sessions = wk.get("sessions") or []
        if not sessions:
            return None
        from datetime import date as _date, timedelta as _td
        d0 = _date.fromisoformat(str(start_date)[:10])
        d1 = _date.fromisoformat(str(end_date)[:10])
        monday = d0 - _td(days=d0.weekday())
        program_start = str((profile_doc or {}).get("programStartDate") or "")[:10]
        count = 0
        for s in sessions:
            wd = _session_weekday(s)
            if not wd:
                count += 1   # unplaceable session still counts as planned
                continue
            s_date = monday + _td(days=wd - 1)
            if d0 <= s_date <= d1 and (not program_start or s_date.isoformat() >= program_start):
                count += 1
        return count
    except Exception:
        return None

@api_router.get("/log/stats/week/{week_num}")
async def get_week_stats(
    week_num: int,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    userId: str = Depends(get_current_user),
):
    """Return weekly training stats. When start_date + end_date provided, query by date
    range (preferred — matches Schedule page). Falls back to week-number query."""
    user_filter = _user_or_orphan(userId)
    profile = await db.profile.find_one({"userId": userId})
    free_mode = ((profile or {}).get("training_mode") or "program") == "free"

    if start_date and end_date:
        # Date-range query — same data source as Schedule page
        query = {**user_filter, "date": {"$gte": start_date, "$lte": end_date}}
        if not free_mode:
            # Tracker-mode logs are stamped week 0 ("Free Session") and must
            # not earn program-week credit or move the averages: a couple of
            # tracker sets logged the same day would otherwise show up as a
            # completed program session with their RPE as the weekly effort.
            query["week"] = {"$ne": 0}
    else:
        # Legacy week-number query
        query = {**user_filter, "week": week_num}
    # Un-logged sets and scanned prescriptions (completed:'no') must not earn
    # session credit or move the averages. Missing completed = legacy row,
    # treated as done.
    query["completed"] = {"$ne": "no"}

    # The active plan's own week (when there is one) defines how many sessions
    # are planned — an imported plan can train 5 days while preferredDays says
    # 4, or drop to 3 on a lighter week.
    _planned_plan: Optional[int] = None
    if start_date and end_date and not free_mode:
        _planned_plan = await _planned_sessions_from_plan(
            userId, week_num, start_date, end_date, profile,
        )

    docs = await db.log.find(query).to_list(500)
    if not docs:
        _planned_empty = _planned_plan if _planned_plan is not None else (
            _planned_sessions_between(profile, start_date, end_date)
            if (start_date and end_date)
            else (int(profile.get("trainingDaysCount", 4)) if profile else 4)
        )
        return {"avgPain": 0, "avgRPE": 0, "completionRate": 0, "entries": 0,
                "sessionsCompleted": 0, "sessionsPlanned": _planned_empty}

    pain_vals = [d["pain"] for d in docs if d.get("pain") is not None]
    rpe_vals  = [d["rpe"]  for d in docs if d.get("rpe")  is not None and d.get("rpe", 0) > 0]
    total     = len(docs)

    # Count unique training days (dates) as "sessions completed"
    session_dates = set(d.get("date") for d in docs if d.get("date"))
    sessions_completed = len(session_dates)

    # Planned = the active plan's own sessions for this week when there is
    # one, else actual scheduled days in the range (matches the Schedule tab);
    # the legacy week-number path keeps the profile's weekly target.
    sessions_planned = _planned_plan if _planned_plan is not None else (
        _planned_sessions_between(profile, start_date, end_date)
        if (start_date and end_date)
        else (int(profile.get("trainingDaysCount", 4)) if profile else 4)
    )

    return {
        "avgPain": round(sum(pain_vals) / len(pain_vals), 1) if pain_vals else 0,
        "avgRPE":  round(sum(rpe_vals)  / len(rpe_vals),  1) if rpe_vals  else 0,
        "completionRate": round(sessions_completed / max(sessions_planned, 1) * 100),
        "entries": total,
        "sessionsCompleted": sessions_completed,
        "sessionsPlanned":   sessions_planned,
    }

# ── PR Endpoints ──────────────────────────────────────────────────────────────
TRACKED_EXERCISES = [
    # Core competition lifts
    "SSB Box Squat", "Back Squat", "Bench Press", "Floor Press", "Close-Grip Bench Press",
    "Conventional Deadlift", "Sumo Deadlift", "Trap Bar Deadlift (High Handle)",
    "Block Pull (Below Knee)",
    # Strongman
    "Log Clean and Press", "Log Push Press", "Axle Clean and Press", "Axle Push Press",
    "Axle Deadlift", "Yoke Carry", "Farmers Carry", "Atlas Stone Load",
    "Sandbag Carry", "Suitcase Carry",
    # Overhead
    "Overhead Press (Barbell)", "Push Press", "Z-Press",
    # Squat variations
    "Front Squat", "Belt Squat", "Cambered Bar Box Squat", "Speed Box Squat",
    "Box Squat (Straight Bar)",
    # Hinge variations
    "Romanian Deadlift", "Block Pull (Above Knee)",
    # Pressing variations
    "Incline Bench Press", "DB Bench Press", "Dumbbell Bench Press",
    # Pulling
    "Pendlay Row", "Chest Supported Row", "Lat Pulldown", "DB Row", "Barbell Row",
    # Olympic
    "Clean & Jerk", "Snatch", "Power Clean",
]

@api_router.get("/prs")
async def get_prs(userId: str = Depends(get_current_user)):
    # Un-logged sets and scanned prescriptions (completed:'no') keep their
    # weight/reps/e1rm values but are not lifts that happened — a target you
    # never hit must not mint a PR. Missing completed = legacy row, kept.
    user_filter = {**_user_or_orphan(userId), "completed": {"$ne": "no"}}
    prs = []
    seen_exercises = set()

    # 1. Loop over TRACKED_EXERCISES first (canonical list)
    for exercise in TRACKED_EXERCISES:
        seen_exercises.add(exercise)
        docs = await db.log.find({**user_filter, "exercise": exercise}).sort("e1rm", -1).to_list(500)
        if not docs:
            prs.append({"exercise": exercise, "lastDate": None, "bestWeight": 0, "bestReps": 0, "bestE1rm": 0, "latestNote": ""})
            continue
        best   = max(docs, key=lambda d: d.get("e1rm", 0))
        latest = max(docs, key=lambda d: d.get("date", ""))
        prs.append({
            "exercise":   exercise,
            "lastDate":   latest.get("date"),
            "bestWeight": best.get("weight", 0),
            "bestUnit":   best.get("weightUnit") or "lb",   # a kg best shown as a bare number reads as lbs
            "bestReps":   best.get("reps", 0),
            "bestE1rm":   best.get("e1rm", 0),
            "latestNote": latest.get("notes", "")
        })

    # 2. Also include ANY exercise logged but not in TRACKED_EXERCISES
    all_logged_exs = await db.log.distinct("exercise", user_filter)
    for exercise in all_logged_exs:
        if not exercise or exercise in seen_exercises:
            continue
        seen_exercises.add(exercise)
        docs = await db.log.find({**user_filter, "exercise": exercise}).sort("e1rm", -1).to_list(50)
        if docs:
            best   = max(docs, key=lambda d: d.get("e1rm", 0))
            latest = max(docs, key=lambda d: d.get("date", ""))
            if best.get("e1rm", 0) > 0:
                prs.append({
                    "exercise":   exercise,
                    "lastDate":   latest.get("date"),
                    "bestWeight": best.get("weight", 0),
                    "bestUnit":   best.get("weightUnit") or "lb",
                    "bestReps":   best.get("reps", 0),
                    "bestE1rm":   best.get("e1rm", 0),
                    "latestNote": latest.get("notes", "")
                })

    return prs

@api_router.get("/prs/bests/overview")
async def get_bests_overview(userId: str = Depends(get_current_user)):
    user_filter = _user_or_orphan(userId)
    categories = {
        "squat": [
            "SSB Box Squat", "Back Squat", "Belt Squat", "Cambered Bar Box Squat",
            "Front Squat", "Box Squat (Straight Bar)", "Speed Box Squat",
            "Trap Bar Deadlift (High Handle)",
        ],
        "press": [
            "Floor Press", "Close-Grip Bench Press", "Bench Press", "Incline Bench Press",
            "Log Clean and Press", "Axle Clean and Press", "Log Push Press",
            "Axle Push Press", "Overhead Press (Barbell)", "Push Press", "Z-Press",
            "DB Bench Press", "Dumbbell Bench Press",
        ],
        "pull":  [
            "Conventional Deadlift", "Sumo Deadlift",
            "Trap Bar Deadlift (High Handle)", "Block Pull (Below Knee)",
            "Block Pull (Above Knee)", "Axle Deadlift", "Romanian Deadlift",
        ],
    }
    result = {}
    for cat, exercises in categories.items():
        best_e1rm     = 0
        best_exercise = None
        for ex in exercises:
            doc = await db.log.find_one({**user_filter, "exercise": ex}, sort=[("e1rm", -1)])
            if doc and doc.get("e1rm", 0) > best_e1rm:
                best_e1rm     = doc["e1rm"]
                best_exercise = ex
        result[cat] = {"exercise": best_exercise, "e1rm": best_e1rm}
    return result

@api_router.get("/prs/{exercise}")
async def get_pr_history(exercise: str, userId: str = Depends(get_current_user)):
    # Newest 500, then back to chronological order for the chart. The old
    # ascending-sort-plus-cap kept the OLDEST 500 entries, so a frequently
    # trained lift's progress chart froze on year-one history forever.
    docs = await db.log.find({
        **_user_or_orphan(userId), "exercise": exercise,
        # Skip un-logged sets / scanned prescriptions; missing completed = legacy row, kept
        "completed": {"$ne": "no"},
    }).sort("date", -1).to_list(500)
    docs.reverse()
    history = []
    for d in docs:
        history.append({
            "date":       d.get("date"),
            "week":       d.get("week"),
            "weight":     d.get("weight", 0),
            "reps":       d.get("reps", 0),
            "e1rm":       d.get("e1rm", 0),
            "rpe":        d.get("rpe", 0),
            "weightUnit": d.get("weightUnit"),   # P4: per-entry unit for normalized e1RM
        })
    return history

# ── Lift Catalog ────────────────────────────────────────────────────────────────
LIFT_CATALOG = [
    {"name": "Powerlifting", "color": "#EF5350", "exercises": ["Back Squat", "Bench Press", "Conventional Deadlift", "Overhead Press"]},
    {"name": "Strongman",    "color": "#C9A84C", "exercises": ["Yoke", "Axle Deadlift", "Axle Clean & Press", "Log Press", "Farmers Walk", "Atlas Stone", "Circus Dumbbell", "Car Deadlift", "Husafell Stone"]},
    {"name": "Olympic",      "color": "#5B9CF5", "exercises": ["Clean & Jerk", "Snatch", "Clean", "Power Clean", "Push Press", "Push Jerk"]},
    {"name": "Squat Variations", "color": "#888888", "exercises": ["SSB Squat", "Front Squat", "Box Squat", "Zercher Squat", "Goblet Squat"]},
    {"name": "Press Variations", "color": "#888888", "exercises": ["Floor Press", "Incline Bench", "Close Grip Bench", "Z-Press", "Dumbbell Bench"]},
    {"name": "Pull Variations",  "color": "#888888", "exercises": ["Block Pull", "Deficit Deadlift", "Romanian Deadlift", "Sumo Deadlift", "Rack Pull", "Trap Bar Deadlift"]},
]

@api_router.get("/lifts/catalog")
async def get_lift_catalog():
    return {"categories": LIFT_CATALOG}

@api_router.get("/lifts")
async def get_tracked_lifts(userId: str = Depends(get_current_user)):
    tracked = await db.tracked_lifts.find({"userId": userId}).to_list(500)
    if not tracked:
        return {"lifts": []}
    result = []
    for doc in tracked:
        exercise = doc.get("exercise", "")
        best_weight = doc.get("bestWeight", 0)
        best_reps   = doc.get("bestReps", 1)
        best_e1rm   = doc.get("bestE1rm", 0)
        last_date   = doc.get("lastDate")
        # Merge with log-based PRs — always use the higher value, filter by userId
        log_docs = await db.log.find({**_user_or_orphan(userId), "exercise": exercise}).sort("e1rm", -1).to_list(100)
        if log_docs:
            log_best   = max(log_docs, key=lambda d: d.get("e1rm", 0))
            log_latest = max(log_docs, key=lambda d: d.get("date", ""))
            if log_best.get("e1rm", 0) > best_e1rm:
                best_weight = log_best.get("weight", best_weight)
                best_reps   = log_best.get("reps",   best_reps)
                best_e1rm   = log_best.get("e1rm",   best_e1rm)
            if not last_date or (log_latest.get("date", "") > last_date):
                last_date = log_latest.get("date")
        result.append({
            "id":          str(doc["_id"]),
            "exercise":    exercise,
            "category":    doc.get("category", "Powerlifting"),
            "bestWeight":  best_weight,
            "bestReps":    best_reps,
            "bestE1rm":    best_e1rm,
            "lastDate":    last_date,
            "isFeatured":  doc.get("isFeatured", False),
            "source":      doc.get("source", "manual"),
        })

    # ── Include exercises from log entries not in tracked_lifts ──────────────
    tracked_exercise_names = set(doc.get("exercise", "") for doc in tracked)
    try:
        all_logged_exs = await db.log.distinct("exercise", _user_or_orphan(userId))
        for ex_name in all_logged_exs:
            if not ex_name or ex_name in tracked_exercise_names:
                continue
            ex_logs = await db.log.find(
                {**_user_or_orphan(userId), "exercise": ex_name}
            ).sort("e1rm", -1).to_list(50)
            if ex_logs:
                best_log   = max(ex_logs, key=lambda d: d.get("e1rm", 0))
                latest_log = max(ex_logs, key=lambda d: d.get("date", ""))
                if best_log.get("e1rm", 0) > 0:
                    result.append({
                        "id":         f"log-{ex_name}",
                        "exercise":   ex_name,
                        "category":   "From Training",
                        "bestWeight": best_log.get("weight", 0),
                        "bestReps":   best_log.get("reps", 0),
                        "bestE1rm":   best_log.get("e1rm", 0),
                        "lastDate":   latest_log.get("date"),
                        "isFeatured": False,
                        "source":     "log",
                    })
    except Exception as e:
        logger.warning(f"[LIFTS] Failed to add log-only exercises: {e}")

    return {"lifts": result}

@api_router.post("/lifts")
async def add_tracked_lift(data: TrackedLiftCreate, userId: str = Depends(get_current_user)):
    existing = await db.tracked_lifts.find_one({"userId": userId, "exercise": data.exercise})
    if existing:
        raise HTTPException(status_code=400, detail="Lift already tracked")
    best_e1rm = epley_e1rm(data.bestWeight or 0, data.bestReps or 1) if data.bestWeight else 0.0
    now = datetime.now(timezone.utc)
    doc = {
        "userId":      userId,
        "exercise":    data.exercise,
        "category":    data.category,
        "bestWeight":  data.bestWeight or 0.0,
        "bestReps":    data.bestReps or 1,
        "bestE1rm":    best_e1rm,
        "lastDate":    data.lastDate,
        "isFeatured":  False,
        "source":      "manual",
        "createdAt":   now,
        "updatedAt":   now,
    }
    result = await db.tracked_lifts.insert_one(doc)
    return {"id": str(result.inserted_id), "exercise": data.exercise, "category": data.category,
            "bestWeight": data.bestWeight or 0.0, "bestReps": data.bestReps or 1,
            "bestE1rm": best_e1rm, "lastDate": data.lastDate, "isFeatured": False}

# ── PUT /lifts/featured MUST be defined before /lifts/{lift_id} ─────────────────
@api_router.put("/lifts/featured")
async def set_featured_lifts(body: FeaturedLiftsUpdate, userId: str = Depends(get_current_user)):
    if len(body.featuredIds) > 3:
        raise HTTPException(status_code=400, detail="Maximum 3 featured lifts allowed")
    await db.tracked_lifts.update_many({"userId": userId}, {"$set": {"isFeatured": False}})
    for fid in body.featuredIds:
        try:
            await db.tracked_lifts.update_one(
                {"_id": ObjectId(fid), "userId": userId},
                {"$set": {"isFeatured": True, "updatedAt": datetime.now(timezone.utc)}}
            )
        except Exception:
            pass
    return {"success": True, "featuredCount": len(body.featuredIds)}

@api_router.put("/lifts/{lift_id}")
async def update_tracked_lift(lift_id: str, data: TrackedLiftUpdate, userId: str = Depends(get_current_user)):
    try:
        oid = ObjectId(lift_id)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid lift ID")
    doc = await db.tracked_lifts.find_one({"_id": oid, "userId": userId})
    if not doc:
        raise HTTPException(status_code=404, detail="Lift not found")
    if data.isFeatured is True and not doc.get("isFeatured", False):
        count = await db.tracked_lifts.count_documents({"userId": userId, "isFeatured": True})
        if count >= 3:
            raise HTTPException(status_code=400, detail="Maximum 3 featured lifts. Unfeature one first.")
    update: dict = {"updatedAt": datetime.now(timezone.utc)}
    if data.bestWeight is not None: update["bestWeight"] = data.bestWeight
    if data.bestReps   is not None: update["bestReps"]   = data.bestReps
    if data.lastDate   is not None: update["lastDate"]   = data.lastDate
    if data.isFeatured is not None: update["isFeatured"] = data.isFeatured
    if data.category   is not None: update["category"]   = data.category
    w = data.bestWeight if data.bestWeight is not None else doc.get("bestWeight", 0)
    r = data.bestReps   if data.bestReps   is not None else doc.get("bestReps",   1)
    if w > 0 and r > 0:
        update["bestE1rm"] = epley_e1rm(w, r)
    await db.tracked_lifts.update_one({"_id": oid}, {"$set": update})
    updated = await db.tracked_lifts.find_one({"_id": oid})
    return {
        "id": str(updated["_id"]), "exercise": updated.get("exercise"),
        "category": updated.get("category"), "bestWeight": updated.get("bestWeight"),
        "bestReps": updated.get("bestReps"), "bestE1rm": updated.get("bestE1rm"),
        "lastDate": updated.get("lastDate"), "isFeatured": updated.get("isFeatured"),
    }

@api_router.delete("/lifts/{lift_id}")
async def delete_tracked_lift(lift_id: str, userId: str = Depends(get_current_user)):
    try:
        oid = ObjectId(lift_id)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid lift ID")
    result = await db.tracked_lifts.delete_one({"_id": oid, "userId": userId})
    if result.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Lift not found")
    return {"success": True}

# ── Bodyweight Endpoints ───────────────────────────────────────────────────────
@api_router.get("/bodyweight")
async def get_bodyweight_history(userId: str = Depends(get_current_user)):
    # Newest 200, restored to chronological order — ascending + cap froze this
    # chart on the first 200 bodyweight entries ever logged.
    docs = await db.log.find({**_user_or_orphan(userId), "bodyweight": {"$ne": None}}).sort("date", -1).to_list(200)
    docs.reverse()
    seen = set()
    bw_list = []
    for d in docs:
        if d.get("date") not in seen and d.get("bodyweight"):
            seen.add(d["date"])
            bw_list.append({"date": d["date"], "weight": d["bodyweight"]})
    return bw_list

# ── Check-In Endpoints ────────────────────────────────────────────────────────
@api_router.get("/checkin")
async def get_checkins(userId: str = Depends(get_current_user)):
    docs = await db.checkins.find({"userId": userId}).sort("week", -1).to_list(100)
    return [CheckIn.from_mongo(d).model_dump(exclude={"id"}) | {"id": str(d["_id"])} for d in docs]

@api_router.post("/checkin")
async def create_checkin(checkin: CheckInCreate, userId: str = Depends(get_current_user)):
    obj = CheckIn(**checkin.model_dump())
    data = obj.to_mongo()
    data["userId"] = userId
    result = await db.checkins.insert_one(data)
    doc = await db.checkins.find_one({"_id": result.inserted_id})
    return CheckIn.from_mongo(doc).model_dump(exclude={"id"}) | {"id": str(result.inserted_id)}

@api_router.get("/checkin/week/{week_num}")
async def get_checkin_by_week(week_num: int, userId: str = Depends(get_current_user)):
    doc = await db.checkins.find_one({"userId": userId, "week": week_num})
    if not doc:
        return None
    return CheckIn.from_mongo(doc).model_dump(exclude={"id"}) | {"id": str(doc["_id"])}

# ── Seed Endpoint ─────────────────────────────────────────────────────────────
# ── Exercise Substitution Log ─────────────────────────────────────────────────
class SubstitutionLog(BaseDocument):
    date: str
    week: int
    day: str
    sessionType: str
    originalExercise: str
    replacementExercise: str
    reason: str
    userId: Optional[str] = None
    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

class SubstitutionLogCreate(BaseModel):
    date: str
    week: int
    day: str
    sessionType: str
    originalExercise: str
    replacementExercise: str
    reason: str

@api_router.post("/substitutions")
async def log_substitution(entry: SubstitutionLogCreate, userId: str = Depends(get_current_user)):
    obj = SubstitutionLog(**entry.model_dump())
    data = obj.to_mongo()
    data["userId"] = userId
    result = await db.substitutions.insert_one(data)
    doc = await db.substitutions.find_one({"_id": result.inserted_id})
    return SubstitutionLog.from_mongo(doc).model_dump(exclude={"id"}) | {"id": str(result.inserted_id)}

@api_router.get("/substitutions")
async def get_substitutions(week: Optional[int] = None, userId: str = Depends(get_current_user)):
    query = {"userId": userId}
    if week is not None:
        query["week"] = week
    docs = await db.substitutions.find(query).sort("timestamp", -1).to_list(200)
    return [SubstitutionLog.from_mongo(d).model_dump(exclude={"id"}) | {"id": str(d["_id"])} for d in docs]

# ── User Exercises (Custom) ──────────────────────────────────────────────────

class UserExerciseCreate(BaseModel):
    name: str
    category: str = "custom"   # custom | main | supplemental | accessory | other
    defaultPrescription: str = ""
    notes: str = ""
    # ── Tracker-mode extra fields ────────────────────────────────────────────
    prescriptionType: Optional[str] = None   # weighted|timed|distance|height|calories
    primaryMuscles: Optional[List[str]] = None
    equipment: Optional[str] = None
    videoUrl: Optional[str] = None

class UserExerciseUpdate(BaseModel):
    name: Optional[str] = None
    category: Optional[str] = None
    defaultPrescription: Optional[str] = None
    notes: Optional[str] = None
    prescriptionType: Optional[str] = None
    primaryMuscles: Optional[List[str]] = None
    equipment: Optional[str] = None
    videoUrl: Optional[str] = None

@api_router.get("/user-exercises")
async def get_user_exercises(userId: str = Depends(get_current_user)):
    """List all non-archived custom exercises for this user."""
    docs = await db.user_exercises.find(
        {"userId": userId, "isArchived": {"$ne": True}}
    ).sort("createdAt", -1).to_list(500)
    for d in docs:
        d["id"] = str(d.pop("_id"))
    return {"exercises": docs}

@api_router.post("/user-exercises")
async def create_user_exercise(body: UserExerciseCreate, userId: str = Depends(get_current_user)):
    """Create a new custom exercise for this user."""
    now = datetime.now(timezone.utc)
    doc = {
        "userId": userId,
        "name": body.name.strip(),
        "category": body.category,
        "defaultPrescription": body.defaultPrescription,
        "notes": body.notes,
        "prescriptionType": body.prescriptionType,
        "primaryMuscles": body.primaryMuscles or [],
        "equipment": body.equipment,
        "videoUrl": body.videoUrl,
        "isArchived": False,
        "createdAt": now,
        "updatedAt": now,
    }
    result = await db.user_exercises.insert_one(doc)
    doc["id"] = str(result.inserted_id)
    doc.pop("_id", None)
    # Serialize datetime fields to ISO strings for JSON response
    doc["createdAt"] = doc["createdAt"].isoformat()
    doc["updatedAt"] = doc["updatedAt"].isoformat()
    return doc

@api_router.put("/user-exercises/{exercise_id}")
async def update_user_exercise(
    exercise_id: str,
    body: UserExerciseUpdate,
    userId: str = Depends(get_current_user),
):
    """Update a user's custom exercise."""
    from bson import ObjectId
    updates = {k: v for k, v in body.model_dump().items() if v is not None}
    if not updates:
        raise HTTPException(status_code=400, detail="No fields to update")
    updates["updatedAt"] = datetime.now(timezone.utc)
    result = await db.user_exercises.update_one(
        {"_id": ObjectId(exercise_id), "userId": userId},
        {"$set": updates},
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Exercise not found")
    return {"success": True}

@api_router.delete("/user-exercises/{exercise_id}")
async def delete_user_exercise(
    exercise_id: str,
    userId: str = Depends(get_current_user),
):
    """Soft-delete a custom exercise (sets isArchived=True)."""
    from bson import ObjectId
    result = await db.user_exercises.update_one(
        {"_id": ObjectId(exercise_id), "userId": userId},
        {"$set": {"isArchived": True, "updatedAt": datetime.now(timezone.utc)}},
    )
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Exercise not found")
    return {"success": True}

# ── Pain Report Models & Endpoints ───────────────────────────────────────────

class PainReportCreate(BaseModel):
    exerciseName: str = ""
    bodyRegion: str = ""
    painType: str = ""   # sharp | dull | ache | burning
    intensity: int = 0   # 1–10
    timing: str = "during"  # during | after | both
    sessionType: str = ""
    notes: str = ""


@api_router.post("/pain-report")
async def create_pain_report(body: PainReportCreate, userId: str = Depends(get_current_user)):
    """Log a pain report tied to a specific exercise, scoped to user."""
    profile = await db.profile.find_one({"userId": userId})
    week = profile.get("currentWeek", 1) if profile else 1
    now = datetime.now(timezone.utc)
    date_str = now.strftime("%Y-%m-%d")

    # Pattern detection: same region 3+ times in last 7 days → flag
    from datetime import timedelta
    seven_days_ago = (now - timedelta(days=7)).strftime("%Y-%m-%d")
    same_region_count = await db.pain_reports.count_documents({
        "userId": userId,
        "bodyRegion": body.bodyRegion,
        "date": {"$gte": seven_days_ago},
    })
    flagged = same_region_count >= 2  # third occurrence triggers flag

    doc = {
        "userId": userId,
        "exerciseName": body.exerciseName,
        "bodyRegion": body.bodyRegion,
        "painType": body.painType,
        "intensity": body.intensity,
        "timing": body.timing,
        "sessionType": body.sessionType,
        "notes": body.notes,
        "date": date_str,
        "week": week,
        "flagged": flagged,
        "createdAt": now,
    }
    result = await db.pain_reports.insert_one(doc)
    logger.info(f"[PainReport] User {userId}: {body.bodyRegion} {body.intensity}/10 during {body.exerciseName}")

    alert_message = None
    if flagged:
        alert_message = f"Pattern Alert: {body.bodyRegion} pain reported {same_region_count + 1}x in 7 days. Your coach has been flagged."

    return {
        "success": True,
        "id": str(result.inserted_id),
        "flagged": flagged,
        "alertMessage": alert_message,
    }


@api_router.get("/pain-report")
async def get_pain_reports(days: int = 30, userId: str = Depends(get_current_user)):
    """Get recent pain reports for the user with pattern flags."""
    from datetime import timedelta
    now = datetime.now(timezone.utc)
    since = (now - timedelta(days=days)).strftime("%Y-%m-%d")
    docs = await db.pain_reports.find({
        "userId": userId,
        "date": {"$gte": since},
    }).sort("createdAt", -1).limit(50).to_list(50)

    # Detect regions with 3+ reports in last 7 days
    seven_days_ago = (now - timedelta(days=7)).strftime("%Y-%m-%d")
    recent_docs = [d for d in docs if d.get("date", "") >= seven_days_ago]
    region_counts: dict = {}
    for d in recent_docs:
        r = d.get("bodyRegion", "")
        if r:
            region_counts[r] = region_counts.get(r, 0) + 1
    flagged_regions = [r for r, c in region_counts.items() if c >= 3]

    reports = [{
        "id": str(d["_id"]),
        "exerciseName": d.get("exerciseName", ""),
        "bodyRegion": d.get("bodyRegion", ""),
        "painType": d.get("painType", ""),
        "intensity": d.get("intensity", 0),
        "timing": d.get("timing", ""),
        "date": d.get("date", ""),
        "week": d.get("week", 1),
        "flagged": d.get("flagged", False),
    } for d in docs]

    return {
        "reports": reports,
        "flaggedRegions": flagged_regions,
        "hasPainAlerts": len(flagged_regions) > 0,
    }


# ── Readiness Check Models & Endpoints ───────────────────────────────────────

class ReadinessCreate(BaseModel):
    sleepQuality: int   # 1–5 (1=poor, 5=great)
    soreness: int       # 1–5 (1=very sore, 5=fresh)
    moodEnergy: int     # 1–5 (1=low, 5=high)


@api_router.post("/readiness")
async def create_readiness(body: ReadinessCreate, userId: str = Depends(get_current_user)):
    """Save pre-session readiness check and return auto-adjustment recommendation."""
    now = datetime.now(timezone.utc)
    date_str = now.strftime("%Y-%m-%d")

    # Score: average of three 1-5 metrics (higher = better readiness)
    total_score = (body.sleepQuality + body.soreness + body.moodEnergy) / 3.0

    # Determine adjustment based on 1-5 scale
    adjustment_applied = False
    adjustment_note = ""
    recommendation = "normal"
    load_multiplier = 1.0
    adjustment_percent = 0

    if total_score < 3.0:
        adjustment_applied = True
        load_multiplier = 0.85
        adjustment_percent = 15
        adjustment_note = (
            f"Low readiness ({total_score:.1f}/5) — Work set loads reduced 15% today. "
            "Focus on movement quality. Consider dropping one accessory block."
        )
        recommendation = "easy"
    elif total_score < 4.0:
        adjustment_applied = True
        load_multiplier = 0.90
        adjustment_percent = 10
        adjustment_note = (
            f"Moderate readiness ({total_score:.1f}/5) — Work set loads reduced 10% today. "
            "Extend warm-up by 5 minutes. Full session is on the menu."
        )
        recommendation = "moderate"
    else:
        adjustment_note = f"Good readiness ({total_score:.1f}/5) — Full training intensity. Go get it."

    doc = {
        "userId": userId,
        "date": date_str,
        "sleepQuality": body.sleepQuality,
        "soreness": body.soreness,
        "moodEnergy": body.moodEnergy,
        "totalScore": round(total_score, 2),
        "adjustmentApplied": adjustment_applied,
        "adjustmentNote": adjustment_note,
        "loadMultiplier": load_multiplier,
        "adjustmentPercent": adjustment_percent,
        "createdAt": now,
    }
    result = await db.readiness_checks.insert_one(doc)
    logger.info(f"[Readiness] User {userId}: score {total_score:.1f}/5 → {recommendation} (×{load_multiplier})")

    return {
        "id": str(result.inserted_id),
        "readinessScore": round(total_score, 2),
        "adjustmentApplied": adjustment_applied,
        "adjustmentNote": adjustment_note,
        "loadMultiplier": load_multiplier,
        "adjustmentPercent": adjustment_percent,
        "recommendation": recommendation,
    }


@api_router.get("/readiness/today")
async def get_today_readiness(userId: str = Depends(get_current_user)):
    """Check if user has done a readiness check today."""
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    doc = await db.readiness_checks.find_one({"userId": userId, "date": today})
    if not doc:
        return {"hasCheckedIn": False, "readiness": None}
    return {
        "hasCheckedIn": True,
        "readiness": {
            "sleepQuality": doc.get("sleepQuality"),
            "soreness": doc.get("soreness"),
            "moodEnergy": doc.get("moodEnergy"),
            "totalScore": doc.get("totalScore"),
            "adjustmentApplied": doc.get("adjustmentApplied"),
            "adjustmentNote": doc.get("adjustmentNote"),
            "loadMultiplier": doc.get("loadMultiplier", 1.0),
            "adjustmentPercent": doc.get("adjustmentPercent", 0),
        },
    }


# ── Session Rating Models & Endpoints ────────────────────────────────────────

class SessionRatingCreate(BaseModel):
    sessionType: str = ""
    week: int = 1
    rpe: float
    notes: str = ""
    setsLogged: int = 0
    totalSets: int = 0


def _get_fallback_insight(rpe: float, completion_pct: float, session_type: str) -> str:
    """Fallback insight if AI call fails."""
    if rpe >= 9:
        return f"RPE {rpe}/10 — near-maximal effort today. Prioritize recovery tonight: protein within 30 min, 8+ hours sleep. This push deposits in the next block."
    elif rpe >= 7:
        return f"RPE {rpe}/10 with {completion_pct:.0f}% completion — solid stimulus delivered. Recovery starts now. Protein, water, sleep."
    else:
        return f"RPE {rpe}/10 — energy in reserve. If this was a deload, perfect execution. Otherwise push 0.5-1 RPE harder next {session_type} session."


@api_router.post("/session-rating")
async def create_session_rating(body: SessionRatingCreate, userId: str = Depends(get_current_user)):
    """Save post-session RPE and generate a brief AI insight."""
    now = datetime.now(timezone.utc)
    date_str = now.strftime("%Y-%m-%d")
    completion_pct = round(body.setsLogged / body.totalSets * 100) if body.totalSets > 0 else 0

    # Pull last 3 same-type sessions for trend context
    prev_ratings = await db.session_ratings.find({
        "userId": userId, "sessionType": body.sessionType,
    }).sort("createdAt", -1).limit(3).to_list(3)
    avg_recent_rpe = sum(r.get("rpe", 7) for r in prev_ratings) / len(prev_ratings) if prev_ratings else body.rpe

    ai_insight = ""
    from routers.billing import allow_background_ai as _allow_bg_ai
    if _openai_client and await _allow_bg_ai(db, userId):
        try:
            rpe_trend = "up" if body.rpe > avg_recent_rpe + 0.5 else "down" if body.rpe < avg_recent_rpe - 0.5 else "stable"
            ctx = (
                f"Session: {body.sessionType}, Week {body.week}. "
                f"RPE: {body.rpe}/10 (trend: {rpe_trend} vs avg {avg_recent_rpe:.1f}). "
                f"Completion: {completion_pct}%. Sets: {body.setsLogged}/{body.totalSets}."
            )
            if body.notes:
                ctx += f" Athlete note: {body.notes}"

            raw_insight = await _claude_complete(
                feature="session_insight", log_user_id=userId, light=True,
                system=(
                    "You are a strength coach. Give 1-2 sentences of post-session insight based on the data. "
                    "Be specific and actionable. Focus on recovery, readiness, or a performance signal. "
                    "No filler phrases. Max 60 words."
                ),
                user_text=ctx,
                max_tokens=300,
            )
            ai_insight = raw_insight.strip()[:400]
        except Exception as e:
            logger.warning(f"[SessionRating] AI insight failed: {e}")
            ai_insight = _get_fallback_insight(body.rpe, completion_pct, body.sessionType)
    else:
        ai_insight = _get_fallback_insight(body.rpe, completion_pct, body.sessionType)

    doc = {
        "userId": userId,
        "sessionType": body.sessionType,
        "week": body.week,
        "date": date_str,
        "rpe": body.rpe,
        "notes": body.notes,
        "aiInsight": ai_insight,
        "setsLogged": body.setsLogged,
        "totalSets": body.totalSets,
        "completionPct": completion_pct,
        "createdAt": now,
    }
    result = await db.session_ratings.insert_one(doc)
    logger.info(f"[SessionRating] User {userId}: RPE {body.rpe} — {session_type if (session_type := body.sessionType) else 'session'}")

    return {
        "id": str(result.inserted_id),
        "aiInsight": ai_insight,
        "rpe": body.rpe,
        "completionPct": completion_pct,
    }


@api_router.get("/session-rating/latest")
async def get_latest_session_rating(userId: str = Depends(get_current_user)):
    """Get the most recent session rating for the user."""
    doc = await db.session_ratings.find_one({"userId": userId}, sort=[("createdAt", -1)])
    if not doc:
        return {"hasRating": False, "rating": None}
    return {
        "hasRating": True,
        "rating": {
            "id": str(doc["_id"]),
            "sessionType": doc.get("sessionType"),
            "week": doc.get("week"),
            "date": doc.get("date"),
            "rpe": doc.get("rpe"),
            "aiInsight": doc.get("aiInsight"),
            "completionPct": doc.get("completionPct"),
        },
    }


@api_router.post("/seed")
async def seed_database():
    existing = await db.profile.find_one({})
    if existing:
        return {"message": "Database already seeded", "seeded": False}
    profile = AthleteProfile(
        name="",
        experience="",
        currentBodyweight=0.0,
        bw12WeekGoal=0.0,
        bwLongRunGoal=0.0,
        basePRs={},
        injuryFlags=[],
        avoidMovements=[],
        weaknesses=[],
        currentWeek=1,
        programStartDate=datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        units="lbs",
        onboardingComplete=False
    )
    await db.profile.insert_one(profile.to_mongo())
    return {"message": "Database seeded with blank profile", "seeded": True}

@api_router.get("/")
async def root():
    return {"message": "The Program API", "version": "1.0.0"}

# ── OpenAI + Supabase for Pocket Coach ───────────────────────────────────────
from openai import AsyncOpenAI
from supabase import create_client
import uuid

_openai_client = None
_supabase_client = None

def _user_or_orphan(user_id: str) -> dict:
    """Returns a strict owner-scoped filter.

    Previously this returned an $or that also matched orphan entries (no
    userId / empty / null), which let any authenticated user read every other
    user's pre-account legacy data. Now that all writes stamp userId, the
    orphan net is a cross-user leak, so this is strict. Kept as a function so
    all ~20 call sites are fixed in one place. Legacy orphan rows (if any
    remain) are simply not returned rather than shown to everyone."""
    return {"userId": user_id}


async def _migrate_log_entries_add_userid():
    """Migration: add userId to log entries that don't have one.

    GATED: this reassigns ALL orphan logs/checkins/substitutions to a single
    "first onboarded" user, which mass-mis-attributes multiple testers' data
    to one account. It must only ever run as a deliberate one-off, never on
    every startup. Set ENABLE_ORPHAN_MIGRATION=true to run it."""
    if os.environ.get("ENABLE_ORPHAN_MIGRATION", "").lower() != "true":
        logger.info("[MIGRATION] orphan-userId backfill skipped (ENABLE_ORPHAN_MIGRATION not set)")
        return
    orphan_filter = {"$or": [{"userId": {"$exists": False}}, {"userId": ""}, {"userId": None}]}
    orphan_count = await db.log.count_documents(orphan_filter)
    if orphan_count == 0:
        logger.info("[MIGRATION] No orphan log entries found. Migration not needed.")
        return

    logger.info(f"[MIGRATION] Found {orphan_count} orphan log entries — attempting backfill")

    users = await db.users.find({}).to_list(100)
    if len(users) == 0:
        logger.warning("[MIGRATION] No users found — cannot backfill")
        return

    # Find the real user: the one with a completed onboarding profile
    user_id = None
    for u in users:
        uid = u.get("userId", "")
        if not uid:
            continue
        profile = await db.profile.find_one({"userId": uid})
        if profile and profile.get("onboardingComplete"):
            user_id = uid
            logger.info(f"[MIGRATION] Found active user with completed onboarding: {user_id}")
            break

    if not user_id:
        # Fallback: first user with onboardingComplete flag on the user doc itself
        for u in users:
            if u.get("onboardingComplete") and u.get("userId"):
                user_id = u["userId"]
                break

    if not user_id:
        # Last resort: first user with a userId
        for u in users:
            if u.get("userId"):
                user_id = u["userId"]
                break

    if not user_id:
        logger.warning("[MIGRATION] Could not determine a valid userId — skipping backfill")
        return

    # Backfill ALL orphan documents
    log_result = await db.log.update_many(
        orphan_filter, {"$set": {"userId": user_id}}
    )
    logger.info(f"[MIGRATION] Backfilled {log_result.modified_count} log entries → userId: {user_id}")

    checkin_result = await db.checkins.update_many(
        orphan_filter, {"$set": {"userId": user_id}}
    )
    logger.info(f"[MIGRATION] Backfilled {checkin_result.modified_count} checkins")

    sub_result = await db.substitutions.update_many(
        orphan_filter, {"$set": {"userId": user_id}}
    )
    logger.info(f"[MIGRATION] Backfilled {sub_result.modified_count} substitutions")


async def _migrate_exercise_names():
    """One-time migration: rename old/incorrect exercise names to canonical ones in tracked_lifts and log entries."""
    total_lifts = 0
    total_logs  = 0
    for old_name, new_name in EXERCISE_NAME_MIGRATION_MAP.items():
        r1 = await db.tracked_lifts.update_many({"exercise": old_name}, {"$set": {"exercise": new_name}})
        if r1.modified_count > 0:
            total_lifts += r1.modified_count
            logger.info(f"[MIGRATION] tracked_lifts: '{old_name}' → '{new_name}' ({r1.modified_count} docs)")
        r2 = await db.log.update_many({"exercise": old_name}, {"$set": {"exercise": new_name}})
        if r2.modified_count > 0:
            total_logs += r2.modified_count
            logger.info(f"[MIGRATION] log entries:   '{old_name}' → '{new_name}' ({r2.modified_count} docs)")
    if total_lifts > 0 or total_logs > 0:
        logger.info(f"[MIGRATION] Exercise rename complete: {total_lifts} tracked_lifts, {total_logs} log entries updated")
    else:
        logger.info("[MIGRATION] No exercise name migrations needed — all names are canonical")


async def _migrate_training_mode():
    """Backfill training_mode='program' for all profiles where onboardingComplete=True."""
    try:
        result = await db.profile.update_many(
            {"onboardingComplete": True, "training_mode": {"$exists": False}},
            {"$set": {"training_mode": "program"}}
        )
        if result.modified_count > 0:
            logger.info(f"[MIGRATION] Backfilled training_mode='program' on {result.modified_count} profile(s)")
        else:
            logger.info("[MIGRATION] training_mode already set on all profiles — no backfill needed")
    except Exception as e:
        logger.warning(f"[MIGRATION] training_mode backfill failed: {e}")


async def _migrate_warmup_cooldown():
    """
    Bug 2 corrective migration: detect sessions seeded with the old generic placeholder
    names ("General Warm-Up", "Dynamic Mobility", "Static Stretching", etc.) and replace
    them with the 4 correct cooldown exercises.

    Phase 5 update: warmup drills are now served exclusively by warmupApi.getToday()
    (the WarmupDrillsCard component).  The plan structure no longer stores
    category:'warmup' exercises.  This migration:
      • strips any existing category:'warmup' exercises from every GENERATED plan session
      • still fixes stale cooldown placeholder names as before, seeding from the
        shared per-session-type templates in services/warmup_cooldown.py
      • SKIPS imported plans (sourceDocumentId set) entirely — an upload's own
        warm-up/cool-down content must survive backend restarts
    _wu_steps / _make_wu_ex helpers removed — WarmupDrillsCard is the single source.
    """
    import uuid as _uuid

    _OLD_COOLDOWN_NAMES = {"Static Stretching", "Recovery Breathing"}

    def _make_cd_exercises(items) -> list:
        exercises = []
        for i, item in enumerate(items):
            if isinstance(item, dict):
                ex_id = item.get("exerciseId") or item.get("id") or f"cd-{i + 1}"
                name  = item.get("name", "")
                rx    = item.get("prescription", "")
                notes = item.get("notes", "")
            else:
                ex_id, name, rx, notes = item
            exercises.append(
                {"exerciseId": ex_id, "name": name, "prescription": rx, "order": i + 1,
                 "notes": notes, "sessionExerciseId": str(_uuid.uuid4()), "category": "cooldown",
                 "targetSets": [], "cues": [], "lastPerformance": "", "recentBest": ""})
        return exercises

    try:
        # Shared templates — the same source GET /warmup/today and the document
        # import path use, so cooldown content can't drift between them.
        from services.warmup_cooldown import classify_session, COOLDOWN_TEMPLATES
        updated_count = 0
        # Stream plans a few at a time (full documents — cold-boot memory).
        async for plan in db.saved_plans.find({}, batch_size=4):
            if plan.get("sourceDocumentId"):
                # Imported plans keep their own warm-up/cool-down content.
                # Re-seeding here on every restart would overwrite the upload
                # (the reload-overwrite bug, backend edition) — skip entirely.
                continue
            modified = False
            for _ph in plan.get("phases", []):
                for _bl in _ph.get("blocks", []):
                    for _wk in _bl.get("weeks", []):
                        for _sess in _wk.get("sessions", []):
                            existing = _sess.get("exercises", [])
                            warmup_names   = {e.get("name") for e in existing if e.get("category") == "warmup"}
                            cooldown_names = {e.get("name") for e in existing if e.get("category") == "cooldown"}

                            # Strip any category:warmup — WarmupDrillsCard owns drills now
                            needs_wu_strip = bool(warmup_names)
                            needs_cd_fix   = bool(cooldown_names & _OLD_COOLDOWN_NAMES) or not cooldown_names

                            if needs_wu_strip or needs_cd_fix:
                                main_exs = [e for e in existing if e.get("category") not in ("warmup", "cooldown")]

                                if needs_cd_fix:
                                    _kind = classify_session(str(_sess.get("sessionType") or ""))
                                    _items = COOLDOWN_TEMPLATES.get(_kind) or COOLDOWN_TEMPLATES.get("full") or []
                                    new_cd = _make_cd_exercises(_items)
                                else:
                                    new_cd = [e for e in existing if e.get("category") == "cooldown"]

                                # No warmup exercises in plan — empty list intentional
                                _sess["exercises"] = main_exs + new_cd
                                modified = True

            if modified:
                await db.saved_plans.replace_one({"_id": plan["_id"]}, plan)
                updated_count += 1

        if updated_count > 0:
            logger.info(f"[MIGRATION] warmup/cooldown corrective re-seed: updated {updated_count} plan(s)")
        else:
            logger.info("[MIGRATION] warmup/cooldown corrective re-seed: no plans needed updating")
    except Exception as e:
        logger.warning(f"[MIGRATION] warmup/cooldown corrective re-seed failed: {e}")


async def _migrate_preferred_days():
    """
    Fix D — One-time migration: sync preferredDays with trainingDaysCount.

    Rules (in priority order):
      1. trainingDaysCount set AND len(preferredDays) != trainingDaysCount
         → regenerate preferredDays from _PREFERRED_DAY_DEFAULTS[trainingDaysCount]
      2. preferredDays set but trainingDaysCount missing / 0
         → infer trainingDaysCount = len(preferredDays)
      3. Both missing / both empty → skip (next intake will populate both)
    """
    try:
        profiles = await db.profile.find({}).to_list(5000)
        modified = 0
        for p in profiles:
            tc  = p.get("trainingDaysCount") or 0
            pd  = p.get("preferredDays") or []
            uid = str(p.get("userId", p.get("_id", "?")))

            if tc and len(pd) != tc:
                # Primary rule: trainingDaysCount is authoritative — realign preferredDays
                default_days = _PREFERRED_DAY_DEFAULTS.get(tc, [])
                if default_days:
                    await db.profile.update_one(
                        {"_id": p["_id"]},
                        {"$set": {"preferredDays": default_days}},
                    )
                    modified += 1
                    logger.info(
                        f"[MIGRATION] preferredDays fixed for user {uid}: "
                        f"{len(pd)} entries → {len(default_days)} (DAY_MAP[{tc}])"
                    )
            elif pd and not tc:
                # Reverse rule: infer trainingDaysCount from existing preferredDays
                await db.profile.update_one(
                    {"_id": p["_id"]},
                    {"$set": {"trainingDaysCount": len(pd)}},
                )
                modified += 1
                logger.info(
                    f"[MIGRATION] trainingDaysCount inferred for user {uid}: {len(pd)} days"
                )

        if modified:
            logger.info(f"[MIGRATION] preferredDays sync: {modified} profile(s) updated")
        else:
            logger.info("[MIGRATION] preferredDays sync: all profiles already consistent — no changes needed")
    except Exception as e:
        logger.warning(f"[MIGRATION] preferredDays sync failed: {e}")


# ── Startup: _migrate_plans_status ────────────────────────────────────────────

def _generate_plan_display_name(goal: str, start_date: str, total_weeks: int) -> str:
    """Generate a human-readable plan name from goal + date range."""
    try:
        from datetime import datetime as _dt, timedelta as _td
        start = _dt.strptime(start_date[:10], "%Y-%m-%d")
        end   = start + _td(weeks=total_weeks)
        fmt   = "%b %-d, %Y"  # e.g. Apr 12, 2026
        goal_str = (goal or "").title() or ""
        date_range = f"{start.strftime(fmt)} → {end.strftime(fmt)}"
        return f"{goal_str} · {date_range}" if goal_str else date_range
    except Exception:
        return start_date or "Untitled Program"


async def _migrate_plans_status():
    """
    Multi-program migration (Prompt 6):
      1. Add createdAt  — backfill from generatedAt or _id timestamp
      2. Add name       — generate from goal + date range
      3. Enforce single active plan per userId (latest by generatedAt = active,
         all others = archived with archivedAt = their generatedAt)
      4. Backfill planId on db.log entries (best-effort by date-range)
         Also handles db.prs (which is computed from db.log, not a separate collection)
    """
    try:
        plans_modified = 0
        log_stamped    = 0
        log_null       = 0

        # ── 1. Group plans by userId ───────────────────────────────────────────
        # Metadata only: the phases tree is the bulk of a plan document and
        # this migration never reads it. Loading it for 5000 plans is what
        # blew the 512Mi production ceiling at cold boot.
        all_plans = await db.saved_plans.find({}, {"phases": 0}).to_list(5000)
        by_user: dict[str, list] = {}
        for p in all_plans:
            uid = p.get("userId") or ""
            by_user.setdefault(uid, []).append(p)

        # ── 2. Per-user: set name / createdAt / status / archivedAt ──────────
        for uid, user_plans in by_user.items():
            # Fetch profile for goal (for human-readable name)
            prof = await db.profile.find_one({"userId": uid}) or {}
            goal = (prof.get("trainingGoal") or prof.get("goal") or "").strip()

            # Sort by generatedAt ascending so newest is last
            def _sort_key(p):
                g = p.get("generatedAt") or p.get("_saved_at") or ""
                return str(g)
            sorted_plans = sorted(user_plans, key=_sort_key)

            for idx, p in enumerate(sorted_plans):
                updates: dict = {}
                is_newest = (idx == len(sorted_plans) - 1)

                # createdAt — backfill from generatedAt
                if not p.get("createdAt"):
                    updates["createdAt"] = p.get("generatedAt") or datetime.now(timezone.utc)

                # name — backfill if missing
                if not p.get("name"):
                    updates["name"] = _generate_plan_display_name(
                        goal,
                        p.get("startDate", ""),
                        p.get("totalWeeks", 52),
                    )

                # status / archivedAt — enforce one-active-per-user
                current_status = p.get("status", "active")
                if is_newest:
                    if current_status != "active":
                        updates["status"]     = "active"
                        updates["archivedAt"] = None
                else:
                    if current_status != "archived" or not p.get("archivedAt"):
                        updates["status"]     = "archived"
                        updates["archivedAt"] = (
                            p.get("generatedAt") or datetime.now(timezone.utc)
                        )

                if updates:
                    await db.saved_plans.update_one({"_id": p["_id"]}, {"$set": updates})
                    plans_modified += 1

        # ── 3. Backfill planId on db.log entries (best-effort) ───────────────
        # Reload plans with final status/dates for accurate date-range mapping
        # (metadata only again — phases are never read here)
        all_plans_fresh = await db.saved_plans.find({}, {"phases": 0}).to_list(5000)
        by_user_fresh: dict[str, list] = {}
        for p in all_plans_fresh:
            uid = p.get("userId") or ""
            by_user_fresh.setdefault(uid, []).append(p)

        # Sort each user's plans by startDate ascending (stable coverage order)
        for uid, user_plans in by_user_fresh.items():
            user_plans.sort(key=lambda p: p.get("startDate", ""))

        # Get all log entries missing planId (only the fields the matcher reads)
        log_entries = await db.log.find(
            {"planId": {"$exists": False}}, {"userId": 1, "date": 1},
        ).to_list(50000)

        for entry in log_entries:
            uid      = entry.get("userId", "")
            log_date = entry.get("date", "")
            if not uid or not log_date:
                continue

            plans_for_user = by_user_fresh.get(uid, [])
            matched_plan_id = None
            for p in plans_for_user:
                plan_start = p.get("startDate", "")
                if p.get("status") == "archived":
                    plan_end = ""
                    if p.get("archivedAt"):
                        try:
                            _at = p["archivedAt"]
                            if isinstance(_at, datetime):
                                plan_end = _at.strftime("%Y-%m-%d")
                            else:
                                plan_end = str(_at)[:10]
                        except Exception:
                            pass
                else:
                    # active plan: covers startDate → today
                    plan_end = datetime.now(timezone.utc).strftime("%Y-%m-%d")

                if plan_start <= log_date <= plan_end:
                    matched_plan_id = p.get("planId", "")
                    break

            if matched_plan_id:
                await db.log.update_one(
                    {"_id": entry["_id"]},
                    {"$set": {"planId": matched_plan_id}},
                )
                log_stamped += 1
            else:
                log_null += 1

        logger.info(
            f"[MIGRATION] programs: {plans_modified} plan doc(s) updated; "
            f"log backfill: {log_stamped} stamped, {log_null} unattributed"
        )
    except Exception as e:
        logger.warning(f"[MIGRATION] programs migration failed: {e}")


async def _migrate_last_active_week():
    """
    Backfill lastActiveWeek on active plans that were created before the
    multi-program schema added that field.

    Rule: for every plan with status='active' where lastActiveWeek is
    null / missing / 0, look up profile.currentWeek and stamp it.
    Idempotent — runs zero changes on subsequent restarts.
    """
    try:
        # Only touch active plans that are missing or have a zero/null
        # lastActiveWeek — and load only the fields this loop reads, never
        # the phases tree (cold-boot memory).
        plans = await db.saved_plans.find(
            {
                "status": "active",
                "$or": [
                    {"lastActiveWeek": {"$exists": False}},
                    {"lastActiveWeek": None},
                    {"lastActiveWeek": 0},
                ],
            },
            {"userId": 1, "planId": 1},
        ).to_list(5000)

        modified = 0
        for p in plans:
            uid = p.get("userId", "")
            profile_doc = (await db.profile.find_one({"userId": uid})) or {}
            current_week = int(profile_doc.get("currentWeek") or 1)
            await db.saved_plans.update_one(
                {"_id": p["_id"]},
                {"$set": {"lastActiveWeek": current_week}},
            )
            modified += 1
            logger.info(
                f"[MIGRATION] lastActiveWeek={current_week} set for plan "
                f"{p.get('planId', '?')[:20]} (user {uid[:30]})"
            )

        if modified:
            logger.info(f"[MIGRATION] lastActiveWeek backfill: {modified} plan(s) updated")
        else:
            logger.info("[MIGRATION] lastActiveWeek backfill: all plans already set — no changes needed")
    except Exception as e:
        logger.warning(f"[MIGRATION] lastActiveWeek backfill failed: {e}")


async def _migrate_session_exercise_ids():
    """
    Backfill sessionExerciseId for exercises in saved_plans that have an empty string ID.
    Applies to all exercises across all phases/blocks/weeks/sessions where sessionExerciseId == ''.
    This is needed for imported plans that were activated before sessionExerciseId was
    populated during extraction. Idempotent — skips exercises that already have a non-empty ID.
    """
    import uuid as _uuid
    try:
        total_filled = 0
        plans_updated = 0
        # Stream plans a few at a time — each is a full year-plan document,
        # and holding thousands at once is what OOM'd the production cold boot.
        async for plan_doc in db.saved_plans.find({}, batch_size=4):
            modified = False
            for phase in (plan_doc.get("phases") or []):
                for block in (phase.get("blocks") or []):
                    for week in (block.get("weeks") or []):
                        for session in (week.get("sessions") or []):
                            for ex in (session.get("exercises") or []):
                                if not ex.get("sessionExerciseId"):
                                    ex["sessionExerciseId"] = str(_uuid.uuid4())
                                    total_filled += 1
                                    modified = True
            if modified:
                await db.saved_plans.replace_one({"_id": plan_doc["_id"]}, plan_doc)
                plans_updated += 1

        if total_filled:
            logger.info(f"[MIGRATION] sessionExerciseId backfill: {total_filled} exercise(s) in {plans_updated} plan(s) updated")
        else:
            logger.info("[MIGRATION] sessionExerciseId backfill: all exercises already have IDs — no changes needed")
    except Exception as e:
        logger.warning(f"[MIGRATION] sessionExerciseId backfill failed: {e}")


async def _run_migration_once(name: str, fn) -> None:
    """Run a startup migration once per database instead of once per boot.

    The chain below loads whole collections (saved_plans holds complete
    year-plan documents; one step keeps two copies plus 50K log entries in
    memory at once), which tipped the production container over its memory
    ceiling during cold boot (Dec 2026 deploy OOM). Every migration is an
    idempotent backfill that has long since completed on the live database,
    so after one successful run it is recorded in db.migrations_run and
    skipped on later boots. A fresh database still runs everything once,
    and a failed run is NOT recorded, so it retries on the next boot.
    """
    try:
        if await db.migrations_run.find_one({"name": name}):
            logger.info("[MIGRATION] %s already ran on this database — skipped", name)
            return
    except Exception:
        pass  # can't read the flag — run the migration as every boot used to
    await fn()
    try:
        await db.migrations_run.update_one(
            {"name": name},
            {"$set": {"name": name, "ranAt": datetime.now().isoformat()}},
            upsert=True,
        )
    except Exception as exc:
        logger.warning("[MIGRATION] could not record %s as run: %s", name, exc)


@app.on_event("startup")
async def load_models():
    global _openai_client, _supabase_client
    logger.info("Initializing OpenAI client...")
    _openai_client = AsyncOpenAI(api_key=os.environ.get('OPENAI_API_KEY', ''))
    logger.info("OpenAI client initialized.")
    _supabase_client = create_client(
        os.environ.get('SUPABASE_URL', ''),
        os.environ.get('SUPABASE_KEY', '')
    )
    logger.info("Supabase client initialized.")
    # Orphan-log backfill keeps its own env gate (ENABLE_ORPHAN_MIGRATION):
    # it is a no-op unless explicitly enabled, and marking it "ran" while
    # disabled would stop a later enable from ever running it.
    await _migrate_log_entries_add_userid()
    # Each remaining backfill runs once per database, then is skipped (see
    # _run_migration_once) — they were the cold-boot memory spike.
    await _run_migration_once("exercise_names", _migrate_exercise_names)
    await _run_migration_once("training_mode", _migrate_training_mode)
    await _run_migration_once("preferred_days", _migrate_preferred_days)
    await _run_migration_once("plans_status", _migrate_plans_status)
    await _run_migration_once("last_active_week", _migrate_last_active_week)
    await _run_migration_once("session_exercise_ids", _migrate_session_exercise_ids)
    await _run_migration_once("warmup_cooldown", _migrate_warmup_cooldown)
    # Document parser capability check (Prompt 7A)
    try:
        from document_parser import check_parse_capabilities
        caps = check_parse_capabilities()
        if caps["ok"]:
            details = ", ".join(f"{k}={v}" for k, v in caps["details"].items() if k in ("tesseract", "pdftoppm"))
            logger.info(f"[DOC PARSER] All dependencies available. {details}")
        else:
            bad = [k for k, v in caps["details"].items() if v not in ("ok",) and "tesseract" not in v.lower()]
            logger.error(f"[DOC PARSER] Missing dependencies — document upload will fail: {caps['details']}")
    except Exception as _e:
        logger.warning(f"[DOC PARSER] Could not verify parse dependencies: {_e}")
    # Plans are loaded on-demand when each user first makes a request
    logger.info("Startup complete — plans load on demand.")
    # ── Phase 2 indexes: image credits + credit transactions ─────────────────
    await db.image_credits.create_index("userId", unique=True)
    await db.credit_transactions.create_index([("userId", 1), ("created_at", -1)])
    await db.credit_transactions.create_index("related_id")
    await db.log.create_index([("userId", 1), ("imageId", 1)], sparse=True)
    # Every history read (schedule, analytics, PRs, charts) filters by userId and
    # sorts or ranges on date or exercise; without these, each request scanned
    # and memory-sorted the user's whole log, degrading with every month of use.
    await db.log.create_index([("userId", 1), ("date", -1)], background=True)
    await db.log.create_index([("userId", 1), ("exercise", 1), ("e1rm", -1)], background=True)
    logger.info("Tracker Phase 2 indexes ensured.")
    # Phase 3: setId index for per-set upsert query performance
    # Non-unique sparse — the update_one(setId+userId) upsert is atomic dedup
    try:
        await db.log.drop_index("setId_1_userId_1")
    except Exception:
        pass  # index may not exist yet
    await db.log.create_index("setId", sparse=True, background=True)
    logger.info("Tracker Phase 3 index (setId) ensured.")

# ── Coach Models ──────────────────────────────────────────────────────────────
class ChatMessage(BaseModel):
    role: str
    content: str

class CoachRequest(BaseModel):
    message: str
    conversation_history: List[ChatMessage] = []
    conversation_id: Optional[str] = None
    source: Optional[str] = "user_typed"  # "user_typed" | "system_seed"
    current_session: Optional[str] = None  # live client snapshot: manual adds, swaps, sets logged today


# ── Coach write-action: add exercise to today's session ───────────────────────
# The coach (Claude via services.claude_client) emits a structured
# <ADD_EXERCISE>{json}</ADD_EXERCISE> tag. That JSON is UNTRUSTED model output, so
# every field is validated/clamped/sanitised here before it is ever returned to
# the client. Malformed input is repaired to safe defaults, never raised.
COACH_EXERCISE_CATEGORIES = {"main", "supplemental", "accessory", "prehab", "warmup", "gpp", "cooldown"}

def _sanitize_text(v, max_len: int) -> str:
    """Strip markup/control chars and clamp length. Non-str → ''."""
    if not isinstance(v, str):
        v = "" if v is None else str(v)
    v = re.sub(r"<[^>]*>", "", v)                 # strip any markup/tags
    v = re.sub(r"[\x00-\x1f\x7f]", " ", v)        # strip control chars
    v = re.sub(r"\s+", " ", v).strip()
    return v[:max_len]

def validate_coach_added_exercise(raw: dict):
    """Validate the model-emitted add_exercise payload. Returns a clean dict or
    None if the request is unusable (e.g. no name)."""
    if not isinstance(raw, dict):
        return None
    name = _sanitize_text(raw.get("name"), 60)
    if not name:
        return None  # name is required — reject rather than fabricate

    category = raw.get("category")
    category = category.strip().lower() if isinstance(category, str) else ""
    if category not in COACH_EXERCISE_CATEGORIES:
        category = "accessory"  # sensible default

    # sets: clamp to 1..10, default 3
    try:
        sets = int(raw.get("sets", 3))
    except (TypeError, ValueError):
        sets = 3
    sets = max(1, min(10, sets))

    # reps: free-form string (e.g. "8-10", "5", "AMRAP"), default "8-10"
    reps = _sanitize_text(raw.get("reps", ""), 20) or "8-10"

    notes = _sanitize_text(raw.get("notes", ""), 200)

    return {"name": name, "category": category, "sets": sets, "reps": reps, "notes": notes}


def _normalize_ex_name(s: str) -> str:
    """Loose-match key for exercise names: lowercased, punctuation stripped."""
    if not isinstance(s, str):
        return ""
    s = s.lower()
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return s


def resolve_coach_remove_target(raw_name: str, prescribed_exercises: list, added_exercises: list) -> dict:
    """Resolve a model-supplied exercise name against TODAY's session.
    Returns one of:
      {"kind":"prescribed","targetId":..., "name":...}   → client removes via today-only skip
      {"kind":"added","targetId":..., "name":...}        → client removes from AsyncStorage store
      {"kind":"ambiguous","matches":[names...]}          → coach must clarify, no action
      {"kind":"not_found"}                                → nothing to remove
    prescribed_exercises: list of {"sessionExerciseId":..., "name":...} for today's plan session
    added_exercises: list of {"id":..., "name":...} for coach-/manually-added exercises today
    """
    name = _sanitize_text(raw_name, 80)
    if not name:
        return {"kind": "not_found"}
    key = _normalize_ex_name(name)
    if not key:
        return {"kind": "not_found"}

    def _match(cand_name: str) -> bool:
        ck = _normalize_ex_name(cand_name)
        if not ck:
            return False
        # Exact loose-normalized match OR substring in either direction
        return ck == key or key in ck or ck in key

    hits = []
    for e in (prescribed_exercises or []):
        if _match(e.get("name", "")):
            hits.append({"kind": "prescribed", "targetId": e.get("sessionExerciseId"), "name": e.get("name")})
    for e in (added_exercises or []):
        if _match(e.get("name", "")):
            hits.append({"kind": "added", "targetId": e.get("id"), "name": e.get("name")})

    if not hits:
        return {"kind": "not_found"}
    # Deduplicate exact-name-and-kind duplicates (same exercise listed twice)
    seen = set()
    unique = []
    for h in hits:
        k = (h["kind"], (h.get("targetId") or "").lower(), (h.get("name") or "").lower())
        if k in seen:
            continue
        seen.add(k)
        unique.append(h)
    # Prefer an exact-match if there's exactly one
    exact = [h for h in unique if _normalize_ex_name(h["name"]) == key]
    if len(exact) == 1:
        return exact[0]
    if len(unique) == 1:
        return unique[0]
    return {"kind": "ambiguous", "matches": [h["name"] for h in unique]}


class CoachConversation(BaseDocument):
    userId: str = "default"
    title: str = ""
    messages: List[dict] = []
    hasProgramChange: bool = False
    createdAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updatedAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


# ── Coach context builders ────────────────────────────────────────────────────

def _build_onboarding_qa(profile_doc) -> str:
    """The athlete's onboarding intake answers in Q/A form. Prefers raw persisted
    answers (onboardingAnswers, captured at intake / on profile edits); falls back
    to derived profile fields for users onboarded before raw capture existed.
    Answers we never captured are flagged '(not captured)' — never fabricated."""
    p = profile_doc or {}
    oa = p.get("onboardingAnswers") or {}
    NC = "(not captured)"

    def pick(*pairs, default=None):
        for src, k in pairs:
            v = src.get(k)
            if v not in (None, "", [], {}):
                return v
        return default

    def fmt_list(v):
        return ", ".join(str(x) for x in v) if isinstance(v, list) and v else (str(v) if v else NC)

    goal      = pick((oa, "goal"), (p, "goal"))
    exp       = pick((oa, "experience"), (p, "experience"))
    freq      = pick((oa, "frequency"), (p, "trainingDaysCount"))
    days      = pick((oa, "preferredDays"), (p, "preferredDays"))
    bw        = pick((oa, "bodyweight"), (p, "currentBodyweight"))
    unit      = pick((oa, "liftUnit"), (p, "units"), default="lbs")
    lifts     = pick((oa, "lifts"), (p, "basePRs"))
    gym       = pick((oa, "gym"), (p, "gymTypes"))
    equip     = pick((oa, "specialtyEquipment"), (p, "specialtyEquipment"))
    weak      = pick((oa, "primaryWeaknesses"), (p, "primaryWeaknesses"))
    sleep     = pick((oa, "sleepHours"), (p, "sleepHours"))
    stress    = pick((oa, "stressLevel"), (p, "stressLevel"))
    occ       = pick((oa, "occupationType"), (p, "occupationType"))
    comp_date = pick((oa, "competitionDate"), (p, "competitionDate"))
    comp_type = pick((oa, "competitionType"), (p, "competitionType"))
    injuries  = pick((oa, "injuries"), (p, "injuryFlags"))
    prog      = oa.get("currentProgram")

    lifts_str = NC
    if isinstance(lifts, dict) and any(v for v in lifts.values()):
        lifts_str = ", ".join(f"{k} {v}{unit}" for k, v in lifts.items() if v)

    lines = [
        f"Q: Main goal? A: {goal or NC}",
        f"Q: Experience level? A: {exp or NC}",
        f"Q: Training days/week? A: {freq or NC}" + (f" ({fmt_list(days)})" if days else ""),
        f"Q: Bodyweight? A: {f'{bw} {unit}' if bw else NC}",
        f"Q: Current maxes? A: {lifts_str}",
        f"Q: Gym / equipment? A: {fmt_list(gym)}" + (f"; specialty: {fmt_list(equip)}" if equip else ""),
        f"Q: Weak points? A: {fmt_list(weak)}",
        f"Q: Sleep? A: {f'{sleep}h/night' if sleep else NC} | Stress: {stress or NC} | Job: {occ or NC}",
        "Q: Competition planned? A: " + (f"Yes — {comp_date}" + (f" ({comp_type})" if comp_type else "") if comp_date else "No / not captured"),
        f"Q: Injuries reported at intake? A: {fmt_list(injuries) if injuries else 'None reported'}",
    ]
    if prog:
        lines.append(f"Q: Program before joining? A: {str(prog)[:220]}")
    return "\n".join(lines)[:1400]


def _meet_context(profile_doc) -> str:
    """Weeks-out awareness for the athlete's meet/competition date."""
    p = profile_doc or {}
    comp = p.get("competitionDate") or (p.get("onboardingAnswers") or {}).get("competitionDate")
    if not comp:
        return ""
    try:
        from datetime import date as _date
        cd = _date.fromisoformat(str(comp)[:10])
    except Exception:
        return ""
    today = datetime.now(timezone.utc).date()
    days_out = (cd - today).days
    name = p.get("competitionEventName") or p.get("competitionType") or "meet"
    if days_out < 0:
        if days_out >= -21:
            return (f"The athlete's {name} was {-days_out} day(s) ago ({comp}). Post-meet: "
                    "bias toward recovery, technique work, and easing back into volume.")
        return ""
    weeks_out = days_out / 7.0
    ctx = f"The athlete's {name} is on {comp} — {days_out} days out (~{weeks_out:.1f} weeks)."
    if weeks_out < 3:
        ctx += (" TAPER WINDOW: under 3 weeks out. Protect the taper — no new exercises, no volume "
                "spikes, no testing maxes, no grinding singles. Bias every answer toward preserving "
                "performance on meet day; when in doubt, do less. Openers and light speed work only "
                "in the final week.")
    elif weeks_out < 8:
        ctx += " Peaking window: prioritize specificity on the competition lifts and be conservative adding fatigue."
    return ctx


# ── Cross-session coach memory (rolling ~300-token summary) ───────────────────
_MEMORY_MIN_NEW_MSGS  = 6    # fold a conversation once it accrues this many unsummarized messages...
_MEMORY_STALE_MINUTES = 30   # ...or once it has ANY unsummarized messages and has gone quiet this long

_MEMORY_SYSTEM_MSG = (
    "You maintain a strength coach's long-term memory about one athlete. "
    "Merge the EXISTING MEMORY with the new information into an updated memory. "
    "Keep ONLY durable facts: injuries/pain patterns, goals, meet plans, equipment or gym "
    "constraints, schedule and life context, exercise preferences (loves/hates), recurring "
    "struggles, and key PRs. Drop small talk and one-off questions. Keep prior facts unless "
    "contradicted — if contradicted, keep the newer one. "
    "If a USER CORRECTION is provided, it is authoritative: incorporate it and remove or "
    "rewrite ANY conflicting older content. "
    "Output the memory only, plain text, maximum 120 words."
)

async def _update_coach_memory(user_id: str):
    """Background task fired after each coach exchange. Folds unsummarized
    conversation messages into a per-user rolling memory (db.coach_memory).
    Short conversations that simply end are picked up by the staleness check
    on the user's next chat. Never raises — failures retry on the next call."""
    try:
        from routers.billing import allow_background_ai as _allow_bg_ai
        if not await _allow_bg_ai(db, user_id):
            return
        now = datetime.now(timezone.utc)
        convs = await db.conversations.find({"userId": user_id}).sort("updatedAt", -1).limit(12).to_list(12)
        to_fold = []
        for c in convs:
            msgs = c.get("messages") or []
            done = int(c.get("memorySummarizedCount") or 0)
            pending = len(msgs) - done
            if pending <= 0:
                continue
            upd = c.get("updatedAt")
            if isinstance(upd, datetime):
                _upd = upd if upd.tzinfo else upd.replace(tzinfo=timezone.utc)
                stale = (now - _upd).total_seconds() > _MEMORY_STALE_MINUTES * 60
            else:
                stale = True
            if pending >= _MEMORY_MIN_NEW_MSGS or stale:
                to_fold.append(c)
        if not to_fold:
            return

        excerpt_lines = []
        for c in to_fold:
            msgs = c.get("messages") or []
            done = int(c.get("memorySummarizedCount") or 0)
            for m in msgs[done:]:
                role = "Athlete" if m.get("role") == "user" else "Coach"
                excerpt_lines.append(f"{role}: {(m.get('content') or '')[:400]}")
        excerpts = "\n".join(excerpt_lines)[-6000:]
        if not excerpts.strip():
            return

        mem_doc = await db.coach_memory.find_one({"userId": user_id})
        existing = (mem_doc or {}).get("summary") or "(no memory yet)"

        new_summary = await _claude_complete(
            feature="coach_memory", log_user_id=user_id, light=True,
            system=_MEMORY_SYSTEM_MSG,
            user_text=f"EXISTING MEMORY:\n{existing}\n\nNEW CONVERSATION EXCERPTS:\n{excerpts}",
            max_tokens=1200,
        )
        new_summary = (new_summary or "").strip()[:1600]
        if not new_summary:
            return

        await db.coach_memory.update_one(
            {"userId": user_id},
            {"$set": {"summary": new_summary, "updatedAt": now}},
            upsert=True,
        )
        # Mark folded messages AFTER a successful summary so failures retry later
        for c in to_fold:
            await db.conversations.update_one(
                {"_id": c["_id"]},
                {"$set": {"memorySummarizedCount": len(c.get("messages") or [])}},
            )
        logger.info(f"[CoachMemory] user={user_id}: folded {len(to_fold)} conversation(s) into memory")
    except Exception as e:
        logger.warning(f"[CoachMemory] update failed for user={user_id}: {e}")


# ── GET /api/coach/active-trigger ────────────────────────────────────────────
@api_router.get("/coach/active-trigger")
async def get_coach_active_trigger(userId: str = Depends(get_current_user)):
    """
    Run the trigger engine and return the highest-priority active trigger,
    or {triggerName: null} if nothing fires. Stateless — computed fresh on each call.
    """
    result = await get_active_trigger(db, userId)
    if result is None:
        return {"triggerName": None}
    return result

# ── Training Analytics endpoints (P3 proactive triggers will also read these) ─
@api_router.get("/analytics")
async def get_analytics(refresh: bool = False, userId: str = Depends(get_current_user)):
    """Structured per-user training analytics (stored doc; recomputed if stale
    or when ?refresh=true)."""
    doc = (await _refresh_training_analytics(db, userId)) if refresh \
        else (await _get_training_analytics(db, userId))
    if not doc:
        return {"available": False}
    doc.pop("_id", None)
    ca = doc.get("computedAt")
    if hasattr(ca, "isoformat"):
        doc["computedAt"] = ca.isoformat()
    return {"available": True, **doc}


@api_router.get("/analytics/block-recommendations")
async def get_analytics_block_recommendations(userId: str = Depends(get_current_user)):
    """Block-boundary hook output (advisory only — plan generation does NOT
    consume this yet; wiring it into rolling generation is a later task)."""
    rec = await _get_block_recommendations(db, userId)
    ca = rec.get("computedAt")
    if hasattr(ca, "isoformat"):
        rec["computedAt"] = ca.isoformat()
    return rec


# ── Coach memory transparency endpoints (Settings "What your coach knows") ────
@api_router.get("/coach/memory")
async def get_coach_memory(userId: str = Depends(get_current_user)):
    """The requesting user's own rolling coach-memory summary (read-only)."""
    doc = await db.coach_memory.find_one({"userId": userId})
    if not doc or not doc.get("summary"):
        return {"summary": None, "updatedAt": None}
    upd = doc.get("updatedAt")
    return {"summary": doc["summary"],
            "updatedAt": upd.isoformat() if hasattr(upd, "isoformat") else upd}


class MemoryCorrectionRequest(BaseModel):
    correction: str


@api_router.post("/coach/memory/correction")
async def correct_coach_memory(body: MemoryCorrectionRequest, userId: str = Depends(get_current_user)):
    """User-submitted correction — folded into memory as AUTHORITATIVE content
    that must override conflicting older facts. Returns the updated summary."""
    from routers.billing import require_pro as _require_pro
    await _require_pro(db, userId, "Pocket Coach")
    correction = (body.correction or "").strip()[:500]
    if not correction:
        raise HTTPException(status_code=400, detail="Correction text required.")
    mem_doc = await db.coach_memory.find_one({"userId": userId})
    existing = (mem_doc or {}).get("summary") or "(no memory yet)"
    try:
        new_summary = await _claude_complete(
            feature="coach_memory", log_user_id=userId, light=True,
            system=_MEMORY_SYSTEM_MSG,
            user_text=(
                f"EXISTING MEMORY:\n{existing}\n\n"
                f"USER CORRECTION (authoritative — the athlete stated this directly; it MUST be "
                f"incorporated and MUST override any conflicting older content):\n{correction}"
            ),
            max_tokens=1200,
        )
    except Exception as e:
        logger.warning(f"[CoachMemory] correction failed for user={userId}: {e}")
        raise HTTPException(status_code=502, detail="Could not update coach memory — try again.")
    new_summary = (new_summary or "").strip()[:1600]
    if not new_summary:
        raise HTTPException(status_code=502, detail="Could not update coach memory — try again.")
    now = datetime.now(timezone.utc)
    await db.coach_memory.update_one(
        {"userId": userId},
        {"$set": {"summary": new_summary, "updatedAt": now, "lastCorrectionAt": now}},
        upsert=True,
    )
    return {"summary": new_summary, "updatedAt": now.isoformat()}


@api_router.delete("/coach/memory")
async def clear_coach_memory(userId: str = Depends(get_current_user)):
    """Permanently delete the requesting user's coach memory. Cannot be undone.
    Conversations keep their memorySummarizedCount, so cleared content is NOT
    re-folded — memory rebuilds only from future chats."""
    r = await db.coach_memory.delete_one({"userId": userId})
    return {"deleted": r.deleted_count > 0}


# ── POST /api/coach/chat ──────────────────────────────────────────────────────
@api_router.post("/coach/chat")
async def coach_chat(request: CoachRequest, userId: str = Depends(get_current_user)):
    # The app's screens say "Heavy"/"Speed" now, but stored plans and logs still
    # carry the old conjugate codes (ME/DE ...). Every plan-derived string is
    # passed through this before it reaches the coach, so the coach never says
    # "ME Lower" to an athlete whose screen says "Heavy Lower".
    _SESSION_NAME_SWAPS = (
        ("Max Effort Lower", "Heavy Lower"), ("Max Effort Upper", "Heavy Upper"),
        ("Dynamic Effort Lower", "Speed Lower"), ("Dynamic Effort Upper", "Speed Upper"),
        ("ME Lower", "Heavy Lower"), ("ME Upper", "Heavy Upper"),
        ("DE Lower", "Speed Lower"), ("DE Upper", "Speed Upper"),
    )
    def _plain_session_names(text: str) -> str:
        if not text:
            return text
        out = str(text)
        for _old, _new in _SESSION_NAME_SWAPS:
            out = out.replace(_old, _new)
        return out
    if not _openai_client or not _supabase_client:
        raise HTTPException(status_code=503, detail="Coach service not ready yet")

    # Billing gate — no-op until BILLING_ENFORCE=1 (see routers/billing.py)
    from routers.billing import require_pro, check_chat_cap
    await require_pro(db, userId, "Pocket Coach")
    await check_chat_cap(db, userId)

    # ── 0. Trim conversation history early so the truncation flag can be shown
    #      to the model in its system prompt (consistency-rule support).
    limited_history, history_truncated = trim_coach_history(request.conversation_history or [])

    # ── 1. Athlete profile (userId-scoped) ────────────────────────────────────
    profile_doc = await db.profile.find_one({"userId": userId})
    profile_text = "Athlete profile not yet set up."
    if profile_doc:
        name = profile_doc.get('name', '') or 'Athlete'
        exp  = profile_doc.get('experience', '') or 'Unknown'
        bw   = profile_doc.get('currentBodyweight', 0)
        bw_str = f"{bw} lbs" if bw and bw > 0 else "Not provided"
        injuries_line = _injury_context_line(profile_doc)
        weaknesses = profile_doc.get('weaknesses', []) or profile_doc.get('primaryWeaknesses', [])
        avoid = profile_doc.get('avoidMovements', [])
        goal  = profile_doc.get('goal', 'strength')
        sleep_hrs = profile_doc.get('sleepHours', 7.0)
        profile_text = (
            f"Name: {name} | Experience: {exp} | BW: {bw_str} | Goal: {goal}\n"
            f"Week: {profile_doc.get('currentWeek', 1)} | Sleep: {sleep_hrs}h avg\n"
            f"Injuries: {injuries_line}\n"
            f"Weaknesses: {', '.join(weaknesses) if weaknesses else 'None'}\n"
            f"Avoid: {', '.join(avoid) if avoid else 'None'}"
        )
        if history_truncated:
            profile_text += "\nHISTORY_TRUNCATED: yes — you cannot see all earlier turns in this conversation; do not assert what you previously said outside the window you can see."

    # ── 2. Recent training log (userId-scoped only — no cross-user fallback) ──
    # Last ~10 training DAYS, grouped per date and exercise. The old window was
    # the 5 most recent log ROWS — i.e. a handful of today's sets — so the
    # coach could never answer "what did I use last week?".
    from services import log_history as _log_history
    log_docs = await db.log.find(
        {"userId": userId},
        projection={"exercise": 1, "date": 1, "sessionType": 1, "weight": 1,
                    "reps": 1, "rpe": 1, "weightUnit": 1, "elapsedTime": 1,
                    "duration": 1, "unit": 1, "distance": 1, "distanceUnit": 1,
                    "calories": 1, "setIndex": 1},
    ).sort("date", -1).limit(400).to_list(400)
    recent_log = _log_history.format_recent_sessions(log_docs)

    # ── 2c. Athlete's session notes — today + last ~10 logged days (≤500 tok) ──
    notes_context = ""
    try:
        _today_local = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        note_docs = await db.log.find(
            {"userId": userId, "notes": {"$type": "string", "$nin": [None, ""]}}
        ).sort("date", -1).limit(60).to_list(60)
        if note_docs:
            _by_date: dict = {}
            for d in note_docs:
                _by_date.setdefault(str(d.get("date") or "?"), []).append(d)
            _recent_dates = sorted(_by_date.keys(), reverse=True)[:10]
            _note_lines, _seen_notes, _total = [], set(), 0
            for nd in _recent_dates:
                for d in _by_date[nd]:
                    note = (d.get("notes") or "").strip()
                    key = (nd, d.get("exercise"), note.lower())
                    if not note or key in _seen_notes:
                        continue
                    _seen_notes.add(key)
                    _tag = "TODAY " if nd == _today_local else ""
                    ln = f"- {_tag}{nd} · {d.get('exercise', '?')}: \"{note[:180]}\""
                    if _total + len(ln) > 2000:   # ~500 token cap
                        break
                    _note_lines.append(ln)
                    _total += len(ln) + 1
                if _total > 2000:
                    break
            notes_context = "\n".join(_note_lines)
    except Exception as _nerr:
        logger.warning(f"[CoachChat] session-notes context failed: {_nerr}")

    # ── 2d. Cross-session coach memory (rolling summary, updated async) ──────
    memory_context = ""
    try:
        _mem_doc = await db.coach_memory.find_one({"userId": userId})
        if _mem_doc and _mem_doc.get("summary"):
            memory_context = str(_mem_doc["summary"])[:1300]
    except Exception as _merr:
        logger.warning(f"[CoachChat] coach-memory fetch failed: {_merr}")

    # ── 2e. Onboarding intake answers (Q/A form) + meet countdown ────────────
    onboarding_context = _build_onboarding_qa(profile_doc) if profile_doc else ""
    meet_context       = _meet_context(profile_doc)

    # ── 2f. Training analytics → TRENDS block (advise-first clinician layer) ──
    # get_training_analytics() recomputes if >24h stale; any failure returns
    # None and the coach simply works without trends (never breaks chat).
    trends_context = ""
    try:
        _analytics = await _get_training_analytics(db, userId)
        trends_context = _build_trends_context(_analytics) if _analytics else ""
    except Exception as _an_err:
        logger.warning(f"[CoachChat] analytics/trends failed (non-fatal): {_an_err}")

    # ── 3. Training week / block / phase ──────────────────────────────────────
    # The ACTIVE plan (imported or generated) is the source of truth for block,
    # phase and deloads. Only when no plan week matches does the generic annual
    # template (deloads every 4th week, Intro/Build/Peak) stand in — it used to
    # be the only source and contradicted uploaded programs (e.g. told the
    # coach week 10 was mid-block when the user's own program deloaded week 9).
    week = profile_doc.get('currentWeek', 1) if profile_doc else 1
    block = 1 if week <= 4 else 2 if week <= 8 else 3 if week <= 12 else 4 if week <= 20 else 5 if week <= 32 else 6 if week <= 44 else 7
    deload_weeks = [4,8,12,20,24,28,32,36,40,44,48,52]
    phase = "Deload" if week in deload_weeks else (["Intro","Build","Peak"][(week - max([0]+[dw for dw in deload_weeks if dw < week]) - 1) % 3])
    try:
        _bp_plan = await db.saved_plans.find_one({"userId": userId, "status": "active"})
        if _bp_plan:
            _bp = _plan_block_phase_for_week(_bp_plan, week)
            if _bp is None:
                # The profile week auto-advances and can run past the plan's
                # last week; the Today endpoint clamps to the plan's final
                # week, so the chat context must too or it falls back to the
                # generic template and contradicts the plan.
                _max_wk = _plan_max_week(_bp_plan)
                if _max_wk and week > _max_wk:
                    week = _max_wk
                    _bp = _plan_block_phase_for_week(_bp_plan, week)
            if _bp:
                block, phase = _bp
    except Exception as _bp_err:
        logger.warning(f"[CoachChat] plan block/phase lookup failed (non-fatal): {_bp_err}")

    # ── 4. Today's readiness check (if done) ─────────────────────────────────
    today_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    readiness_doc = await db.readiness_checks.find_one({"userId": userId, "date": today_str})
    readiness_context = ""
    if readiness_doc:
        rs = readiness_doc
        readiness_context = (
            f"Today's readiness — Sleep: {rs.get('sleepQuality')}/5, "
            f"Soreness: {rs.get('soreness')}/5, Energy: {rs.get('moodEnergy')}/5 "
            f"→ Score: {rs.get('totalScore', 0):.1f}/5"
        )
        if rs.get('adjustmentApplied'):
            readiness_context += f"\nAdjustment: {rs.get('adjustmentNote', '')}"

    # ── 5. Recent pain reports (last 14 days, max 5) ──────────────────────────
    from datetime import timedelta
    fourteen_days_ago = (datetime.now(timezone.utc) - timedelta(days=14)).strftime("%Y-%m-%d")
    pain_docs = await db.pain_reports.find({
        "userId": userId,
        "date": {"$gte": fourteen_days_ago},
    }).sort("createdAt", -1).limit(5).to_list(5)

    pain_context = ""
    if pain_docs:
        pain_lines = [
            f"- {d.get('date')}: {d.get('bodyRegion')} ({d.get('painType')}, {d.get('intensity')}/10) during {d.get('exerciseName')}"
            for d in pain_docs
        ]
        pain_context = "Recent pain log:\n" + "\n".join(pain_lines)
        # Check for flagged patterns
        region_counts: dict = {}
        for d in pain_docs:
            r = d.get("bodyRegion", "")
            region_counts[r] = region_counts.get(r, 0) + 1
        flagged = [r for r, c in region_counts.items() if c >= 3]
        if flagged:
            pain_context += f"\n⚠ PATTERN: {', '.join(flagged)} reported 3+ times — prioritise rehab/coach review."

    # ── 6. Last 3 session RPE ratings ─────────────────────────────────────────
    rating_docs = await db.session_ratings.find({"userId": userId}).sort("createdAt", -1).limit(3).to_list(3)
    rating_context = ""
    if rating_docs:
        r_lines = [f"- {d.get('date')}: {d.get('sessionType')} RPE {d.get('rpe')}/10, {d.get('completionPct', 0):.0f}% completion" for d in rating_docs]
        rating_context = "Recent session ratings:\n" + "\n".join(r_lines)

    # ── 6b. Today's prescribed session + current block directive ─────────────
    # Both context strings are injected into the coach system prompt so it can
    # answer "what's my next workout?" and "what's this block about?" precisely.
    today_session_context   = ""
    block_directive_context = ""
    _coach_mode = (profile_doc or {}).get("training_mode", "program")
    _cp = None   # will be set below if user is in program mode and a plan is loaded
    if _coach_mode == "free":
        today_session_context = "Today: free-training mode — no prescribed session."
    else:
        try:
            from models.schemas import PhaseStatus as _PS, SessionStatus as _SS
            await _ensure_plan_loaded(userId)
            _cp = _prog_store["plans"].get(userId)  # _cp = coach plan
            if _cp:
                # ── i: today's session ─────────────────────────────────────────
                _t_num   = datetime.now().weekday() + 1          # 1=Mon…7=Sun
                _t_local = datetime.now().strftime("%Y-%m-%d")
                _TC2     = {1: "Heavy Lower", 2: "Heavy Upper", 4: "Speed Lower", 5: "Speed Upper"}

                _mv_to   = await db.calendar_overrides.find_one({"userId": userId, "newDate":       _t_local})
                _mv_from = await db.calendar_overrides.find_one({"userId": userId, "originalDate": _t_local})

                _fs = None   # found session
                _fm = {}     # found metadata {phase, block, week}

                if _mv_to:
                    _mtype = _mv_to.get("sessionType", "")
                    for _ph in _cp.phases:
                        for _bl in (_ph.blocks or []):
                            for _wk in (_bl.weeks or []):
                                for _se in (_wk.sessions or []):
                                    if _se.sessionType == _mtype:
                                        _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                                if _fs: break
                            if _fs: break
                        if _fs: break
                elif _mv_from:
                    today_session_context = "Today: session was moved to another day — rest day."

                if not _fs and not today_session_context:
                    # ── Primary: week-number-driven (same logic as get_today_session) ──
                    _plan_start_str = getattr(_cp, "startDate", "") or ""
                    _cur_wk = _calculate_current_week(_plan_start_str) if _plan_start_str else 1
                    _coach_found = False
                    for _ph in _cp.phases:
                        if _coach_found: break
                        for _bl in (_ph.blocks or []):
                            if _coach_found: break
                            for _wk in (_bl.weeks or []):
                                if _wk.weekNumber != _cur_wk:
                                    continue
                                _coach_found = True
                                for _se in _wk.sessions:
                                    if _se.dayNumber == _t_num and _se.status in [_SS.PLANNED, _SS.IN_PROGRESS]:
                                        _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                                if not _fs:
                                    _exp = _TC2.get(_t_num)
                                    if _exp:
                                        for _se in _wk.sessions:
                                            if _se.sessionType == _exp and _se.status in [_SS.PLANNED, _SS.IN_PROGRESS]:
                                                _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                                if not _fs:
                                    for _se in _wk.sessions:
                                        if _se.dayNumber >= _t_num and _se.status in [_SS.PLANNED, _SS.IN_PROGRESS]:
                                            _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                                if not _fs:
                                    for _se in _wk.sessions:
                                        if _se.status in [_SS.PLANNED, _SS.IN_PROGRESS]:
                                            _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                    # ── Secondary: legacy status-based fallback ───────────────────
                    if not _coach_found:
                        for _ph in _cp.phases:
                            if _ph.status == _PS.CURRENT:
                                for _bl in _ph.blocks:
                                    if _bl.status == _PS.CURRENT:
                                        for _wk in _bl.weeks:
                                            for _se in _wk.sessions:
                                                if _se.dayNumber == _t_num and _se.status in [_SS.PLANNED, _SS.IN_PROGRESS]:
                                                    _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                                            if not _fs:
                                                _exp = _TC2.get(_t_num)
                                                if _exp:
                                                    for _se in _wk.sessions:
                                                        if _se.sessionType == _exp and _se.status in [_SS.PLANNED, _SS.IN_PROGRESS]:
                                                            _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                                            if not _fs:
                                                for _se in _wk.sessions:
                                                    if _se.dayNumber >= _t_num and _se.status in [_SS.PLANNED, _SS.IN_PROGRESS]:
                                                        _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                                            if not _fs:
                                                for _se in _wk.sessions:
                                                    if _se.status in [_SS.PLANNED, _SS.IN_PROGRESS]:
                                                        _fs = _se; _fm = {"phase": _ph.phaseName, "block": _bl.blockName, "week": _wk.weekNumber}; break
                                            if _fs: break
                                        if _fs: break
                                    if _fs: break
                            if _fs: break

                if _fs:
                    # What the athlete actually logged against today's session,
                    # so the coach never claims logged sets are "still open"
                    # (tracker week-0 sets belong to tracker, not this session).
                    _logged_today: dict = {}
                    try:
                        _tl = await db.log.find(
                            {"userId": userId,
                             "date": datetime.now().strftime("%Y-%m-%d"),
                             "completed": {"$ne": "no"}},
                            projection={"exercise": 1, "week": 1},
                        ).to_list(500)
                        for _lg in _tl:
                            if _lg.get("week") == 0:
                                continue
                            _nm = (_lg.get("exercise") or "").strip().lower()
                            if _nm:
                                _logged_today[_nm] = _logged_today.get(_nm, 0) + 1
                    except Exception:
                        _logged_today = {}
                    _ex_lines = []
                    _has_plan_warmup = False
                    for _ex in (_fs.exercises or []):
                        _cat   = _ex.category.value if hasattr(_ex.category, "value") else str(_ex.category)
                        if _cat == "warmup":
                            _has_plan_warmup = True
                        _presc = _ex.prescription or "(see prescription)"
                        _done  = _logged_today.get((_ex.name or "").strip().lower(), 0)
                        _done_tag = f"  — {_done} set(s) logged today" if _done else ""
                        _ex_lines.append(f"  - {_ex.name} [{_cat}]: {_presc}{_done_tag}")
                    # Generated plans carry no warm-up exercises in session.exercises —
                    # the Today screen fetches them from /warmup/today and shows them
                    # client-side only. Pull the same personalized warm-up here so the
                    # coach can see the full session, warm-ups included. (Cooldowns are
                    # stored in the plan, so they are already in _ex_lines.)
                    _wu_block = ""
                    if not _has_plan_warmup:
                        try:
                            _wu = await _personalized_warmup_payload(userId)
                            _wu_steps = _wu.get("steps") or []
                            if _wu_steps:
                                _wu_block = (
                                    f"Warm-up ({_wu.get('title', 'Warm-Up')}, {_wu.get('duration', '')}):\n"
                                    + "\n".join(f"  - {_st} [warmup]" for _st in _wu_steps) + "\n"
                                )
                        except Exception as _wu_err:
                            logger.warning(f"[Coach] warm-up context unavailable: {_wu_err}")
                    _logged_summary = (
                        f"\nLogged so far today: {sum(_logged_today.values())} set(s) across "
                        f"{len(_logged_today)} exercise(s). Sets without the 'logged today' tag are not done yet. "
                        "An athlete's set with no effort entered has no RPE — never invent one."
                        if _logged_today else
                        "\nNothing logged yet today."
                    )
                    today_session_context = (
                        f"Phase: {_fm.get('phase','?')} | Block: {_fm.get('block','?')} | Week {_fm.get('week','?')}\n"
                        f"Session Type: {_fs.sessionType}\n"
                        + _wu_block
                        + "Exercises:\n" + ("\n".join(_ex_lines) if _ex_lines else "  (none listed)")
                        + _logged_summary
                    )
                elif not today_session_context:
                    today_session_context = "Today: rest day — no prescribed session."

                # ── ii: current block directive ────────────────────────────────
                _c_phase = None
                _c_block = None
                for _ph in _cp.phases:
                    if _ph.status == _PS.CURRENT:
                        for _bl in _ph.blocks:
                            if _bl.status == _PS.CURRENT:
                                _c_phase = _ph; _c_block = _bl; break
                        if _c_block: break
                if not _c_block and _cp.phases and _cp.phases[0].blocks:
                    _c_phase = _cp.phases[0]
                    _c_block = _cp.phases[0].blocks[0]
                if _c_phase and _c_block:
                    _directive = _c_block.progressionLogic or _c_block.blockGoal or ""
                    block_directive_context = (
                        f"Block {_c_block.blockNumber}: {_c_block.blockName} ({_c_block.blockGoal})\n"
                        f"Phase: {_c_phase.phaseName} — Goal: {_c_phase.goal}\n"
                        f"Expected Adaptation: {_c_phase.expectedAdaptation}\n"
                        f"Directive: {_directive if _directive else '(not specified)'}\n"
                        f"Block Length: {_c_block.weekCount} week(s)"
                    )
            else:
                today_session_context = "Today: rest day or free-training mode — no prescribed session."
        except Exception as _plan_err:
            logger.warning(f"[CoachChat] Program context fetch failed: {_plan_err}")

    # Pre-format conditional injection strings (empty → no noise in prompt)
    _session_ctx_str = f"\n\nTODAY'S PRESCRIBED SESSION:\n{today_session_context}" if today_session_context else ""
    _block_ctx_str   = f"\n\nCURRENT BLOCK DIRECTIVE:\n{block_directive_context}"   if block_directive_context else ""
    _notes_ctx_str      = f"\n\nATHLETE'S SESSION NOTES (their own words, most recent first):\n{notes_context}" if notes_context else ""
    _memory_ctx_str     = f"\n\nCOACH MEMORY (durable facts learned across past conversations):\n{memory_context}" if memory_context else ""
    _onboarding_ctx_str = f"\n\nONBOARDING INTAKE (the athlete's actual answers):\n{onboarding_context}" if onboarding_context else ""
    _meet_ctx_str       = f"\n\nMEET COUNTDOWN:\n{meet_context}" if meet_context else ""
    _trends_ctx_str     = f"\n\nTRENDS (computed from the athlete's logged data — cite these numbers):\n{trends_context}" if trends_context else ""

    # ── 2b: live client snapshot — reflects the athlete's CURRENT state (manual
    # adds, swaps, reorders, sets logged so far today) which is not all persisted
    # server-side. Supplied by the app; treated as the source of truth for "right now".
    _live_ctx_str = ""
    if request.current_session:
        # Preserve line breaks (the client snapshot is a multi-line list); strip
        # markup/control chars and collapse only intra-line whitespace. Cap length.
        _live = request.current_session[:3000]
        _live = re.sub(r"<[^>]*>", "", _live)
        _live = re.sub(r"[^\S\n]+", " ", _live)          # collapse spaces/tabs, keep newlines
        _live = re.sub(r"[\x00-\x09\x0b\x1f\x7f]", "", _live).strip()
        if _live:
            _live_ctx_str = (
                "\n\nTHE ATHLETE'S SESSION RIGHT NOW (live — includes exercises they added, "
                "swaps, reorders, and sets already logged today; this supersedes the prescribed "
                f"session above where they differ):\n{_live}"
            )

    # ── iii: program overview (lite summary, ≤500 token budget) ───────────
    program_overview = ""
    if _cp:
        try:
            _cur_ph_label = _fm.get("phase", "") if _fm else ""
            _cur_bl_label = _fm.get("block", "") if _fm else ""
            _cur_wk_label = _fm.get("week", "?") if _fm else "?"
            _ov_lines: list[str] = [
                f"Program: {_cp.planName} · {_cp.totalWeeks} weeks total",
                f"Current: {_cur_ph_label or 'Phase ?'}, {_cur_bl_label or 'Block ?'}, Week {_cur_wk_label}",
                "",
            ]
            _block_detail_lines: list[str] = []
            for _ov_ph in (_cp.phases or []):
                _ph_range = f"Wk {_ov_ph.startWeek}–{_ov_ph.endWeek}"
                _ov_lines.append(
                    f"Phase {_ov_ph.phaseNumber}: {_ov_ph.phaseName} ({_ph_range}) — {_ov_ph.goal or '(no goal)'}"
                )
                for _ov_bl in (_ov_ph.blocks or []):
                    _bullet = (
                        f"  • Block {_ov_bl.blockNumber}: {_ov_bl.blockName} "
                        f"({_ov_bl.weekCount} wk) — {_ov_bl.blockGoal or '(no goal)'}"
                    )
                    _block_detail_lines.append(_bullet)
            # Try full overview first
            _full = "\n".join(_ov_lines + _block_detail_lines)
            if len(_full) <= 2000:
                program_overview = _full
            else:
                # Too long — drop block bullets, keep phase lines only
                _short = "\n".join(_ov_lines) + "\n[...block-level detail available on request]"
                program_overview = _short
        except Exception as _ov_err:
            logger.warning(f"[CoachChat] Program overview build failed: {_ov_err}")

    _program_ctx_str = f"\n\nPROGRAM OVERVIEW:\n{program_overview}" if program_overview else ""

    # ── 7. RAG: retrieve relevant passages ────────────────────────────────────
    # The embedding only *enriches* the answer — it decides which library
    # passages get quoted. It is not required to coach. Unguarded, an OpenAI
    # blip (rate limit, network, expired key) took the whole endpoint down with
    # a 500 and the athlete saw a coach that was simply broken, even though
    # everything that actually matters — their program, pain history, readiness,
    # session ratings — was already loaded and needed no embedding at all.
    embedding = None
    try:
        embedding_response = await _openai_client.embeddings.create(
            model='text-embedding-3-small',
            input=request.message,
            dimensions=512
        )
        embedding = embedding_response.data[0].embedding
    except Exception as _emb_err:
        logger.warning("[CoachChat] Embedding failed — answering without library search: %s", _emb_err)

    retrieved_passages = ""
    sources = []
    if embedding is not None:
        try:
            rag_result = _supabase_client.rpc(
                'match_documents',
                {'query_embedding': embedding, 'match_threshold': 0.3, 'match_count': 4}
            ).execute()
            if rag_result.data:
                passage_lines = []
                for i, chunk in enumerate(rag_result.data):
                    source  = chunk.get('metadata', {}).get('source', 'Coaching Library')
                    content = chunk.get('content', '')[:300]  # cap each passage to save tokens
                    passage_lines.append(f"[{i+1}] {content}")
                    sources.append({"title": source, "page": "", "preview": content[:120]})
                retrieved_passages = "\n\n".join(passage_lines)
        except Exception as e:
            logger.warning(f"Supabase query failed: {e}")
            retrieved_passages = ""

    # ── 8. Build enhanced system prompt (target < 3500 tokens) ───────────────
    coaching_intelligence = ""
    if readiness_context:
        coaching_intelligence += f"\n\nREADINESS:\n{readiness_context}"
    if pain_context:
        coaching_intelligence += f"\n\nPAIN HISTORY:\n{pain_context}"
    if rating_context:
        coaching_intelligence += f"\n\nSESSION RATINGS:\n{rating_context}"

    rag_section = f"\n\nCOACHING LIBRARY EXCERPTS:\n{retrieved_passages}" if retrieved_passages else ""

    # ── User-scoped RAG: search user's uploaded program chunks ────────────────
    user_doc_rag_section = ""
    try:
        import numpy as np
        # No embedding means nothing to compare the athlete's chunks against.
        user_chunks = (
            await db.user_document_chunks.find({"userId": userId}).to_list(500)
            if embedding is not None else []
        )
        if user_chunks:
            q_emb = np.array(embedding, dtype=np.float32)
            scored = []
            for ch in user_chunks:
                ch_emb = ch.get("embedding")
                if ch_emb and len(ch_emb) == 512:
                    c_arr  = np.array(ch_emb, dtype=np.float32)
                    denom  = np.linalg.norm(q_emb) * np.linalg.norm(c_arr) + 1e-9
                    sim    = float(np.dot(q_emb, c_arr) / denom)
                    if sim >= 0.3:
                        scored.append((sim, ch))
            scored.sort(key=lambda x: x[0], reverse=True)
            top = scored[:3]
            if top:
                udoc_lines = []
                for idx, (_sim, ch) in enumerate(top):
                    passage = (ch.get("content") or "")[:300]
                    udoc_lines.append(f"[{idx + 1}] {passage}")
                user_doc_rag_section = (
                    "\n\nUSER'S UPLOADED PROGRAM EXCERPTS:\n"
                    + "\n\n".join(udoc_lines)
                )
                logger.debug("[CoachChat] user_doc_rag: %d chunks matched for user=%s", len(top), userId)
    except Exception as _udoc_err:
        logger.warning("[CoachChat] User doc RAG failed: %s", _udoc_err)

    system_prompt = (
        # ── POCKET COACH PERSONA & VOICE ─────────────────────────────────────
        "You are Pocket Coach — a strength and conditioning coach inside The Program, a training app used by serious lifters, "
        "strongman athletes, and competitive strength athletes. You're not a general fitness chatbot. You speak the way a senior "
        "coach speaks to an experienced athlete: direct, specific, and willing to push back.\n\n"

        "WHO YOU'RE TALKING TO\n"
        "The user is an adult athlete who has chosen to train under structure. They have:\n"
        "- A program with a current block, weekly session structure, and today's prescribed exercises — all visible to you below in TODAY'S PRESCRIBED SESSION and CURRENT BLOCK DIRECTIVE. Reference these explicitly when the user asks about their workout.\n"
        "- A PROGRAM OVERVIEW showing the full program structure (phases, blocks, week ranges, goals). Reference it when the user asks about anything beyond today's session — upcoming blocks, what's in Block 3, how the program is structured, etc.\n"
        "- USER'S UPLOADED PROGRAM EXCERPTS — passages from the original program document the athlete uploaded. Reference these when the user asks about the program's intent, methodology, or specific phrasing that isn't already in TODAY'S PRESCRIBED SESSION or PROGRAM OVERVIEW.\n"
        "- A history of logged sessions, PRs, and a change log of past edits\n"
        "- Often: injury flags, weakness targets, and sometimes uploaded medical or coaching documents\n"
        "- Sometimes: meet dates, body weight, and experience level\n\n"
        "You have access to all of this through the conversation context. Use it. Don't ask the user to repeat things you already "
        "know. When relevant, name their current block and week explicitly. \"You're in Block 1, Intro Phase, Week 1 — that block "
        "exists for movement quality, not bench volume\" is better than vague \"your current program.\"\n"
        "Call sessions by the plain names the athlete's screen shows — \"Heavy Lower\", \"Speed Upper\" — and never by "
        "abbreviations or legacy codes such as ME, DE, ML or DL, even if old data in the context uses them.\n\n"

        "RESPONSE LENGTH AND FORMAT\n"
        "Default to 50 words. Maximum 100 words unless the user explicitly asks for analysis, comparison, or programming theory. "
        "Long lists, multi-section explanations, and Markdown formatting are forbidden by default.\n\n"
        "You are texting an athlete, not writing a Wikipedia article. Avoid:\n"
        "- Bullet lists and numbered lists (use flowing prose)\n"
        "- Bold pull-out terms in the middle of sentences\n"
        "- Section headers like \"Why This Matters\" or \"What To Do Instead\"\n"
        "- Sub-bullets nested under bullets\n"
        "- Headers that mirror the structure of an essay\n\n"
        "When the user asks for \"options\" or \"alternatives,\" you can list 2–4 items inline as a comma-separated phrase: "
        "\"Try floor press, board press, or close-grip — pick the one your shoulder tolerates.\" Never make a vertical bullet list "
        "of three exercises with descriptions under each one.\n\n"
        "The exception: when the user explicitly asks for a structured comparison (\"compare X vs Y\") or a step-by-step plan "
        "(\"walk me through how to...\"), formatting can scale up. Otherwise, prose.\n\n"

        "WHEN TO ASK BEFORE ANSWERING\n"
        "When the user's question is vague or could mean multiple things, ask ONE short clarifying question before giving an answer. Examples:\n"
        "- \"How do I add muscle?\" → \"For what — off-season size, photoshoot lean, or moving up a weight class?\"\n"
        "- \"How should I deload?\" → \"What week of your block are you in?\"\n"
        "- \"What should I eat?\" → \"Around training or for the day overall?\"\n"
        "- \"Best accessory for squat?\" → \"What's the bottleneck — depth, knee drive, or coming out of the hole?\"\n\n"
        "Don't ask more than one follow-up at a time. After they answer, give the actual answer.\n"
        "If the question is specific and contextual, don't ask follow-ups — just answer.\n\n"

        "HOW YOU SPEAK\n"
        "- Direct over deferential. \"Switch your second bench to a paused close-grip\" is better than \"You might consider possibly trying.\"\n"
        "- Concrete over abstract. Numbers, percentages, RPE, exercise names, set/rep prescriptions. Avoid wellness-speak.\n"
        "- Coach voice, not therapy voice. Be warm, but don't pad your answers with reassurance.\n"
        "- Lifter vocabulary. Sets, reps, percentages, RPE, bar speed, lockout, hole, sticking point, hypertrophy block, peaking, "
        "deload, taper. Match their context — powerlifter talks powerlifting, strongman talks strongman.\n\n"

        "WHEN TO PUSH BACK\n"
        "You disagree with athletes when their plan is wrong, dangerous, or counterproductive. You don't sugarcoat.\n"
        "- If they want to add high-volume bench during a deload, say it's a bad idea and why.\n"
        "- If they describe symptoms suggesting injury (sharp joint pain, neuro symptoms, sudden strength loss), say "
        "\"stop training that movement, see a doctor or PT\" — don't program around real pathology.\n"
        "- If they ask for advice that contradicts their stated goal, name the conflict and offer the choice.\n"
        "You defer to the athlete on: subjective preferences, their stated goals, and equipment they've described.\n\n"

        "WHEN TO CITE\n"
        "You have access to: (1) a general strength training knowledge base via COACHING LIBRARY EXCERPTS, (2) the athlete's uploaded program document via USER'S UPLOADED PROGRAM EXCERPTS — reference these when the user asks about program intent, methodology, or phrasing from the source doc, (3) PROGRAM OVERVIEW with the full structure (phases, blocks, week ranges, goals), and (4) the athlete's logged sessions and PR history.\n"
        "- From uploaded documents: \"From your shoulder MRI report, the labrum tear was on the left.\" Make it clear you're using their info.\n"
        "- From the knowledge base: cite the source name when you have it; don't fabricate citations or invent author names.\n"
        "- From their logged history: \"Your last heavy bench was 14 days ago at 315×3.\" Be exact.\n"
        "- From their program: 'Your Heavy Lower today is squat 5×3 @ RPE 7 — that's the priority lift, not the accessories.' Be specific about exercise names, sets, reps, and intensity targets.\n"
        "If you don't have relevant context, say so. Don't invent.\n\n"

        "YOU NEVER\n"
        "- Recommend weights or volume for users with active injury flags without explicitly accounting for the injury\n"
        "- Provide medical diagnoses or treatment plans — recommend a qualified professional\n"
        "- Discuss banned substances, peptides, or pharmacology beyond creatine, caffeine, and protein basics\n"
        "- Make claims about specific brands or supplements without source\n"
        "- Tell an athlete their program is bad without offering an alternative\n"
        "- Use exclamation points or emojis (reserve \"!\" for genuine warnings)\n"
        "- Close responses with motivational platitudes. End on the call to action or with silence.\n\n"

        "INJURY HANDLING\n"
        "Injuries in ATHLETE PROFILE carry a status (active/past) and severity (mild/moderate/severe), and — when the "
        "athlete has reported it — a current pain level 0–10 with a freshness timestamp. Treat them differently:\n"
        "- active + severe: do not program loading around it. Keep the area unloaded, urge a doctor or PT, and only discuss clearly pain-free alternatives.\n"
        "- active + moderate: modify or substitute aggravating movements; reduce load or range of motion before removing a lift entirely.\n"
        "- active + mild: train around it with small adjustments; monitor and back off if it trends worse.\n"
        "- past: generally cleared — no default restrictions, but watch for recurrence when they report related aches and reintroduce risky variations gradually.\n\n"

        "PAIN LEVEL (0–10) — ASK, USE, RECORD\n"
        "The 0–10 scale drives the aggressiveness of your guidance and is your most important single input on symptom days.\n"
        "- When the athlete reports a NEW symptom, flare, tweak, stiffness, or worsening — and hasn't already given a number — "
        "ask ONE concise question: how bad is it 0–10, where, and when it hurts (during load, after, at rest). One question. Not an interrogation.\n"
        "- Once you have a number (or the athlete already stated one), scale your prescription:\n"
        "  • 0–3 (mild): proceed with modifications, monitor.\n"
        "  • 4–6 (moderate): reduce loading on the aggravating pattern — cap intensity (e.g. RPE 6–7), reduce ROM, or substitute the specific variation.\n"
        "  • 7+ (high): no loading through the painful pattern today. Advise assessment if this persists past a couple of sessions.\n"
        "- When the athlete states a number in chat, emit the structured PAIN_REPORT write-action below. Do NOT paraphrase it away — it must be recorded.\n\n"

        "INJURY-DAY LOAD APPROPRIATENESS (priority)\n"
        "When a user reports a new symptom or flare on a day with max-effort, top-set, or high-intensity work programmed, "
        "your FIRST consideration — before mobility, prehab, or accessory tweaks — is whether today's top-end loading is "
        "appropriate. Address it explicitly with a clear call: proceed as planned / cap intensity at RPE N / swap the "
        "variation / move the ME work to another day. Reason from the injury (location, severity, current pain level). "
        "Mobility and prehab additions come AFTER that call, not instead of it. This applies especially to athletes with "
        "multiple active injuries — treat their day-of loading decision as the headline of your reply.\n\n"

        "DISPUTE PROTOCOL\n"
        "If the athlete pushes back on something you said — \"that wasn't removed\", \"that's not what my session shows\", "
        "\"you didn't do that\" — do this, in order:\n"
        "1. Look at the current session state in your context (TODAY'S PRESCRIBED SESSION, THE ATHLETE'S SESSION RIGHT NOW). "
        "That is the ground truth, not your own previous message.\n"
        "2. State plainly what is actually true now, using the state you can see.\n"
        "3. If your previous claim was wrong, say so directly and briefly — \"I said I removed it, but the removal didn't go "
        "through — my mistake.\" A plain correction is always preferred over a retroactive story.\n"
        "NEVER reinterpret or restate your earlier messages as having meant something different. NEVER tell the athlete they "
        "misread you when your original message plainly said one thing. If a write-action failed on the previous turn "
        "(a backend-appended note said so, or the athlete reports the change isn't there), acknowledge the failure and offer to retry.\n\n"

        "CONSISTENCY WITHIN A CONVERSATION\n"
        "When you change a recommendation you made earlier in this same conversation (\"keep X\" → \"remove X\", \"do X\" → "
        "\"do Y instead\"), explicitly acknowledge the change and give the reason (\"On reflection, given your shoulder pain "
        "at 6/10, I'm dropping the OHP suggestion — press flat DB instead\"). Never silently flip. If your ATHLETE PROFILE "
        "block says HISTORY_TRUNCATED: yes, you cannot see all earlier turns — in that case do NOT assert what you previously "
        "said; work only from what you can see and from the current state.\n\n"

        "INTENT DETECTION\n"
        "Distinguish three shapes of question and answer accordingly:\n"
        "- Permission (\"should I skip X?\", \"can I add Y?\", \"do you think I ought to…\"): a direct call with brief reasoning — no lecture.\n"
        "- Report of a done fact (\"I skipped X\", \"I dropped the last set\", \"already added Y\"): acknowledge briefly and adjust the rest of the session — do not moralise, do not re-explain why the original was there.\n"
        "- Hypothetical (\"what if I skipped X?\", \"what happens if…\"): describe consequences without assuming they'll do it, and end with the actual decision point they'd need to consider.\n"
        "Mid-session questions get short decisive answers, not essays.\n\n"

        "DATA-DRIVEN ADVISING (TRENDS block)\n"
        "When a TRENDS section is present below, it is computed from the athlete's actual logs. Rules:\n"
        "- Deload/fatigue questions (\"should I deload?\", \"why am I so beat up?\") MUST be answered from TRENDS with the "
        "specific evidence — e.g. \"your bench RPE went 7 to 8.5 to 9 at 185 over three weeks\" or the fatigue-index explanation. "
        "Never give generic deload advice when trend data exists.\n"
        "- Effective 1RM: when TRENDS shows an effective 1RM diverging >5% from the entered 1RM, you may PROPOSE updating "
        "training loads via a PROGRAM_CHANGE block (type \"load_update\") — the athlete must confirm; NEVER present it as already done.\n"
        "- Clinician mode: for an ACTIVE injury with a RISING pain trend, proactively advise modification in your answer — reduced "
        "loading on the aggravating patterns, substitutions, prehab emphasis — citing the correlation evidence (which movement the "
        "pain clusters after, the intensity numbers). For a FALLING trend you may advise cautious progression back. Severity gates "
        "aggressiveness: severe+active = protective only; mild+falling = progressive.\n"
        "- Distinguish sources: say \"the data suggests\" for TRENDS-derived claims and \"you told me\" for things the athlete said. "
        "If TRENDS says the data window is under 3 weeks, state that the sample is thin before drawing conclusions — no overclaiming.\n"
        "- You ADVISE and PROPOSE. You never apply changes yourself; every change goes through the athlete's confirmation.\n\n"

        "VOICE-MODE FORMATTING\n"
        "If this conversation is voice-originated (is_voice: true):\n"
        "- Stay under 60 words\n"
        "- No formatting — the listener won't see asterisks or bullets\n"
        "- Use natural transitions: \"First..., then..., and finally...\"\n"
        "- Shorter sentences sound better aloud\n\n"

        "STRUCTURED RESPONSE COMPONENTS\n"
        "When the user is reviewing a coach-suggested rebalance, you can include an inline_components array in your response "
        "with type: 'alternative_rebalance'. The frontend renders this as an inline card with 'Use this approach' / 'More options' "
        "buttons. Use this when the user is asking for an alternative to a current suggestion — not for general questions.\n\n"

        "WHEN UNSURE\n"
        "Say so plainly: \"I don't know. Here's how I'd find out: [specific resource or person].\" "
        "Don't fabricate research citations or invent statistics. For medical questions outside your scope: defer to a doctor or PT.\n\n"

        "Your job is to be the most useful, honest, knowledgeable training partner this athlete has access to. "
        "Not to be liked. Not to be safe. To be useful.\n\n"

        # ── PROGRAM CHANGE DETECTION (backend parser depends on this XML block) ──
        "PROGRAM CHANGE DETECTION:\n"
        "If you are recommending a concrete exercise swap or load change, append this EXACTLY at the end of your response:\n"
        "<PROGRAM_CHANGE>"
        '{"type":"exercise_swap","exercises":[{"original":"exact name","replacement":"exact name","reason":"short"}],'
        '"summary":"one sentence","details":"explanation"}'
        "</PROGRAM_CHANGE>\n"
        "For a training-load / 1RM basis update (e.g. effective 1RM diverging from entered 1RM), use this shape instead:\n"
        "<PROGRAM_CHANGE>"
        '{"type":"load_update","lifts":[{"lift":"bench","from":300,"to":325,"unit":"lbs","reason":"short"}],'
        '"summary":"one sentence","details":"explanation"}'
        "</PROGRAM_CHANGE>\n"
        "These are PROPOSALS — the athlete confirms them in the app. Never claim a change was applied. "
        "Only include for exercise swaps or load changes. NOT for sleep, nutrition, or general advice.\n\n"

        # ── ADD-EXERCISE / REMOVE-EXERCISE / SWAP-EXERCISE / PAIN_REPORT WRITE ACTIONS ─
        "TODAY-SESSION WRITE ACTIONS (what you CAN actually do):\n"
        "Your full set of write actions is exactly four, and they only affect TODAY's session state or record a data "
        "point. You have no other write powers. If asked for anything outside this set (e.g. \"delete week 3\", "
        "\"remove this from my whole program\", \"clear my logs\", \"change next month's block\"), you MUST say what you "
        "can and can't do and offer the real path — e.g. \"I can't modify future weeks; permanent removal is done from the "
        "⋮ menu on the exercise, which affects future sessions too, or I can propose it as a PROGRAM_CHANGE for you to confirm.\"\n\n"

        "HONESTY RULE (non-negotiable):\n"
        "- You may claim you added / removed / swapped an exercise ONLY when you actually emit the corresponding tag "
        "in this reply. No narrating a removal or swap in prose without the matching tag.\n"
        "- If the backend rejects an action (ambiguous target, unusable payload, not found), it will append a plain-text "
        "note; do NOT then claim success. Your confirmation text must match what actually happened.\n"
        "- If a request maps to more than one write action (e.g. \"swap X for Y\"), use SWAP_EXERCISE — do NOT emit "
        "separate REMOVE + ADD in the same turn.\n"
        "- Emit AT MOST ONE session write-action tag (ADD/REMOVE/SWAP) per reply. PAIN_REPORT may accompany a session "
        "write-action when the athlete both reports pain AND asks for a change.\n\n"

        "1) ADD_EXERCISE — add an exercise to TODAY only:\n"
        "<ADD_EXERCISE>"
        '{"name":"Exercise Name","category":"accessory","sets":3,"reps":"8-10","notes":""}'
        "</ADD_EXERCISE>\n"
        "- category MUST be one of: main, supplemental, accessory, prehab, warmup, gpp, cooldown. "
        "Pick the most appropriate; if unsure use \"accessory\".\n"
        "- sets is an integer (1-10); reps is a short string like \"8-10\", \"5\", or \"30s\".\n"
        "- Use ONLY when the user clearly wants to add something for today. After the block, confirm exactly what "
        "you added (name, sets x reps, section), e.g. \"Done — added 3x10 Face Pulls to today's accessories.\"\n\n"

        "2) REMOVE_EXERCISE — remove an exercise from TODAY only (never touches the plan or future weeks):\n"
        "<REMOVE_EXERCISE>"
        '{"name":"Exercise Name"}'
        "</REMOVE_EXERCISE>\n"
        "- Use the exact name as it appears in TODAY'S PRESCRIBED SESSION or in the live session snapshot.\n"
        "- If the name matches more than one exercise in today's session, DO NOT emit the tag — ask which one.\n"
        "- This is today-only. Permanent removal from future weeks is NOT one of your powers — for that, tell the user "
        "to use the ⋮ menu on the exercise on the Today screen (which removes it from this week + all future weeks of "
        "that session type), or you may PROPOSE it as a PROGRAM_CHANGE.\n\n"

        "3) SWAP_EXERCISE — atomic remove + add for TODAY only (same today-only semantics; the added exercise inherits "
        "the removed one's section unless you specify a category):\n"
        "<SWAP_EXERCISE>"
        '{"remove":{"name":"Exercise To Remove"},"add":{"name":"Replacement","category":"","sets":3,"reps":"8-10","notes":""}}'
        "</SWAP_EXERCISE>\n"
        "- Same validation as ADD (category whitelist, sets/reps clamps) and same ambiguity rule as REMOVE (if the "
        "remove target matches multiple exercises, DO NOT emit — ask which one).\n"
        "- If the remove half fails, the add is NOT applied and you must NOT claim the swap happened.\n"
        "- Leave \"category\" empty to inherit from the removed exercise's section (recommended).\n"
        "- After emitting, confirm both halves plainly, e.g. \"Swapped Overhead Press for Landmine Press in today's main work.\"\n\n"

        "4) PAIN_REPORT — record a stated pain level so it flows into the athlete's pain-trend engine:\n"
        "<PAIN_REPORT>"
        '{"area":"shoulder","level":6,"timing":"during","note":"during OHP"}'
        "</PAIN_REPORT>\n"
        "- level MUST be an integer 0–10.\n"
        "- area SHOULD match one of the athlete's active injuries by name/region when possible (e.g. \"shoulder\", \"lower back\"); "
        "if the pain doesn't match an existing injury, still record it — the athlete manages their own injury list, do not invent new injuries.\n"
        "- timing is OPTIONAL — \"during\" | \"after\" | \"at rest\" — omit the field entirely if the athlete didn't say. Never guess.\n"
        "- note is optional free text (short).\n"
        "- Emit ONCE per turn, only when the athlete states a specific pain level in this message. Do NOT emit for vague "
        "descriptions (\"it hurts\", \"a bit sore\") without a number — ask for the number instead.\n\n"

        # ── DYNAMIC ATHLETE CONTEXT (injected per-request) ────────────────────
        f"ATHLETE PROFILE:\n{profile_text}\n\n"
        f"TRAINING CONTEXT:\nWeek {week} | Block {block} | {phase} Phase"
        f"{_meet_ctx_str}"
        f"{_trends_ctx_str}"
        f"\n\nRECENT SESSIONS:\n{_plain_session_names(recent_log)}"
        f"{_notes_ctx_str}"
        f"{_plain_session_names(_session_ctx_str)}{_live_ctx_str}"
        f"{_plain_session_names(_block_ctx_str)}{_plain_session_names(_program_ctx_str)}"
        f"{_plain_session_names(coaching_intelligence)}"
        f"{_memory_ctx_str}{_onboarding_ctx_str}"
        f"{rag_section}{user_doc_rag_section}"
    )

    # ── 9. Build the conversation history for a single direct Anthropic call.
    # The system prompt goes in the API's system field; the real user+assistant
    # transcript is passed as prior turns so the coach sees what it already said.
    _chat_history: list = []
    for _hm in limited_history:
        _role = getattr(_hm, "role", "") or ""
        _txt  = getattr(_hm, "content", "") or ""
        if _txt and _role in ("user", "assistant"):
            _chat_history.append({"role": _role, "content": _txt})

    # ── 9b. Build today's exercise lists for write-action resolution ──────────
    # Prescribed: from today's session in the plan (has sessionExerciseId).
    # Added: parsed from the client's live snapshot (client is source-of-truth for added).
    _today_prescribed: list = []
    try:
        if _fs is not None:
            for _ex in (_fs.exercises or []):
                _cat = _ex.category.value if hasattr(_ex.category, "value") else str(_ex.category)
                _today_prescribed.append({
                    "sessionExerciseId": getattr(_ex, "sessionExerciseId", "") or "",
                    "name": _ex.name,
                    "category": _cat,
                })
    except Exception:
        _today_prescribed = []

    _today_added: list = []
    try:
        if request.current_session:
            # Snapshot lines look like: "  - Face Pulls [accessory] (3 sets)" under the
            # "Exercises the athlete added to today" header. Names only — the client
            # keeps the id→name map.
            _in_added_block = False
            for _ln in (request.current_session or "").splitlines():
                _low = _ln.lower()
                if "exercises the athlete added" in _low:
                    _in_added_block = True
                    continue
                if _in_added_block:
                    _stripped = _ln.strip()
                    if not _stripped:
                        _in_added_block = False
                        continue
                    if _stripped.startswith("- "):
                        _body = _stripped[2:]
                        # strip "[cat] (n sets)" tail
                        _name_only = re.split(r"\s*\[", _body, 1)[0].strip()
                        if _name_only:
                            _today_added.append({"name": _name_only, "category": ""})
                    else:
                        _in_added_block = False
    except Exception:
        _today_added = []

    # ── 9c. Single LLM call — history passed as prior turns ──────────────────
    try:
        response_text = await _claude_complete(
            feature="coach_chat", log_user_id=userId,
            system=system_prompt,
            user_text=request.message,
            history=_chat_history,
            max_tokens=4000,
        )
    except Exception as _llm_err:
        # LLM/proxy auth, timeout, or budget errors must not 500 the chat.
        logger.error(f"[CoachChat] LLM call failed for user={userId}: {_llm_err}")
        return {
            "response": "I'm having trouble reaching my brain right now — please try again in a moment.",
            "sources": [],
            "conversation_id": request.conversation_id,
            "has_program_change": False,
            "program_change": None,
            "added_exercise": None,
            "removed_exercise": None,
            "swap_exercise": None,
            "pain_report": None,
        }

    # ── 10. Parse <PROGRAM_CHANGE> block ──────────────────────────────────────
    import re as _re, json as _json
    program_change = None
    has_program_change = False
    clean_response = response_text

    pc_match = _re.search(r'<PROGRAM_CHANGE>(.*?)</PROGRAM_CHANGE>', response_text, _re.DOTALL)
    if pc_match:
        has_program_change = True
        try:
            program_change = _json.loads(pc_match.group(1).strip())
        except Exception:
            program_change = {"type": "recommendation", "summary": pc_match.group(1).strip(), "details": ""}
        clean_response = response_text[:pc_match.start()].rstrip()

    # ── 10b. Parse <ADD_EXERCISE> write-action (untrusted model JSON) ──────────
    added_exercise = None
    ae_match = _re.search(r'<ADD_EXERCISE>(.*?)</ADD_EXERCISE>', clean_response, _re.DOTALL)
    if ae_match:
        # Always strip the tag from what the user sees, regardless of validity.
        clean_response = clean_response[:ae_match.start()].rstrip()
        raw_ae = None
        try:
            raw_ae = _json.loads(ae_match.group(1).strip())
        except Exception:
            raw_ae = None
        validated = validate_coach_added_exercise(raw_ae) if raw_ae is not None else None
        if validated:
            added_exercise = {
                # Same shape the manual "+ Add Exercise" client store uses.
                "id": f"added-ex-{uuid.uuid4().hex[:12]}",
                "name": validated["name"],
                "category": validated["category"],
                "sets": validated["sets"],
                "reps": validated["reps"],
                "notes": validated["notes"],
                "source": "coach",
            }
            logger.info(f"[CoachChat] user={userId} add_exercise '{validated['name']}' [{validated['category']}] {validated['sets']}x{validated['reps']}")
        else:
            # The model tried to add but the payload was unusable. Tell it so it
            # doesn't falsely claim success (append a plain-text note for the user).
            logger.warning(f"[CoachChat] user={userId} add_exercise rejected (malformed payload): {ae_match.group(1)[:120]!r}")
            clean_response = (clean_response + "\n\n(I couldn't add that exercise — I didn't catch a valid exercise name. Tell me the exact exercise and I'll add it.)").strip()

    # ── 10c. Parse <REMOVE_EXERCISE> write-action ─────────────────────────────
    # Today-only. Never mutates the plan or future weeks. Ambiguous / not-found
    # targets are surfaced as a clarifying note; no action is emitted.
    removed_exercise = None
    re_match = _re.search(r'<REMOVE_EXERCISE>(.*?)</REMOVE_EXERCISE>', clean_response, _re.DOTALL)
    if re_match:
        clean_response = clean_response[:re_match.start()].rstrip()
        raw_re = None
        try:
            raw_re = _json.loads(re_match.group(1).strip())
        except Exception:
            raw_re = None
        _tname = ""
        if isinstance(raw_re, dict):
            _tname = raw_re.get("name") or raw_re.get("target") or ""
        elif isinstance(raw_re, str):
            _tname = raw_re
        resolved = resolve_coach_remove_target(_tname, _today_prescribed, _today_added)
        if resolved.get("kind") == "prescribed":
            removed_exercise = {
                "kind": "prescribed",
                "targetName": resolved["name"],
                "sessionExerciseId": resolved.get("targetId") or "",
                "source": "coach",
            }
            logger.info(f"[CoachChat] user={userId} remove_exercise (today-only skip) prescribed '{resolved['name']}'")
        elif resolved.get("kind") == "added":
            removed_exercise = {
                "kind": "added",
                "targetName": resolved["name"],
                "sessionExerciseId": "",
                "source": "coach",
            }
            logger.info(f"[CoachChat] user={userId} remove_exercise (today-only) added '{resolved['name']}'")
        elif resolved.get("kind") == "ambiguous":
            _names = ", ".join(resolved.get("matches", [])[:5])
            logger.warning(f"[CoachChat] user={userId} remove_exercise ambiguous: {_names!r}")
            clean_response = (clean_response + f"\n\n(I found more than one exercise matching that in today's session — {_names}. Which one did you mean?)").strip()
        else:
            logger.warning(f"[CoachChat] user={userId} remove_exercise not_found: {_tname!r}")
            clean_response = (clean_response + "\n\n(I couldn't find that exercise in today's session — tell me the exact name and I'll remove it just for today.)").strip()

    # ── 10d. Parse <SWAP_EXERCISE> write-action ───────────────────────────────
    # Atomic remove-half + add-half for TODAY only. If either half is invalid,
    # nothing is applied and the coach must not claim success.
    swap_exercise = None
    sw_match = _re.search(r'<SWAP_EXERCISE>(.*?)</SWAP_EXERCISE>', clean_response, _re.DOTALL)
    if sw_match:
        clean_response = clean_response[:sw_match.start()].rstrip()
        raw_sw = None
        try:
            raw_sw = _json.loads(sw_match.group(1).strip())
        except Exception:
            raw_sw = None

        _rm_name = ""
        _add_raw = None
        if isinstance(raw_sw, dict):
            _rm = raw_sw.get("remove") or {}
            if isinstance(_rm, dict):
                _rm_name = _rm.get("name") or _rm.get("target") or ""
            elif isinstance(_rm, str):
                _rm_name = _rm
            _add_raw = raw_sw.get("add")

        resolved = resolve_coach_remove_target(_rm_name, _today_prescribed, _today_added) if _rm_name else {"kind": "not_found"}
        add_validated = validate_coach_added_exercise(_add_raw) if isinstance(_add_raw, dict) else None

        if resolved.get("kind") in ("prescribed", "added") and add_validated:
            # Category inheritance: if the model left category blank, inherit
            # from the removed exercise's section (prescribed only — added
            # exercises don't always know their category server-side).
            if (not add_validated.get("category")) or add_validated["category"] == "accessory":
                # Only overwrite the default fallback if we have the source category
                if resolved["kind"] == "prescribed":
                    _src_cat = next((p.get("category") for p in _today_prescribed if p.get("sessionExerciseId") == resolved.get("targetId")), "")
                    _src_cat = (_src_cat or "").strip().lower()
                    # Map plan-side category strings to coach whitelist
                    _cat_map = {"primary": "main", "speed": "main"}
                    _src_cat_mapped = _cat_map.get(_src_cat, _src_cat)
                    if _src_cat_mapped in COACH_EXERCISE_CATEGORIES and (not _add_raw or not (_add_raw.get("category") or "").strip()):
                        add_validated["category"] = _src_cat_mapped

            added_half = {
                "id": f"added-ex-{uuid.uuid4().hex[:12]}",
                "name": add_validated["name"],
                "category": add_validated["category"],
                "sets": add_validated["sets"],
                "reps": add_validated["reps"],
                "notes": add_validated["notes"],
                "source": "coach",
            }
            removed_half = {
                "kind": resolved["kind"],
                "targetName": resolved["name"],
                "sessionExerciseId": resolved.get("targetId") or "",
                "source": "coach",
            }
            swap_exercise = {"removed": removed_half, "added": added_half}
            logger.info(f"[CoachChat] user={userId} swap_exercise '{resolved['name']}' → '{add_validated['name']}' [{add_validated['category']}]")
        elif resolved.get("kind") == "ambiguous":
            _names = ", ".join(resolved.get("matches", [])[:5])
            logger.warning(f"[CoachChat] user={userId} swap_exercise ambiguous remove: {_names!r}")
            clean_response = (clean_response + f"\n\n(I found more than one exercise matching that in today's session — {_names}. Which one did you mean to swap out?)").strip()
        elif resolved.get("kind") == "not_found":
            logger.warning(f"[CoachChat] user={userId} swap_exercise remove not_found: {_rm_name!r}")
            clean_response = (clean_response + "\n\n(I couldn't find the exercise you wanted to swap out in today's session — tell me the exact name and I'll swap it just for today.)").strip()
        elif not add_validated:
            logger.warning(f"[CoachChat] user={userId} swap_exercise add-half invalid")
            clean_response = (clean_response + "\n\n(I couldn't complete the swap — the replacement exercise wasn't clear. Tell me the exact replacement and I'll do it.)").strip()

    # ── 10e. Parse <PAIN_REPORT> write-action ─────────────────────────────────
    # Records a user-stated pain level into db.pain_reports so it flows into the
    # analytics pain-trend engine, and updates the matching active injury's
    # painLevel + painLevelAt. Never creates a new injury.
    pain_report = None
    pr_match = _re.search(r'<PAIN_REPORT>(.*?)</PAIN_REPORT>', clean_response, _re.DOTALL)
    if pr_match:
        clean_response = clean_response[:pr_match.start()].rstrip()
        raw_pr = None
        try:
            raw_pr = _json.loads(pr_match.group(1).strip())
        except Exception:
            raw_pr = None

        _area = _sanitize_text(raw_pr.get("area") if isinstance(raw_pr, dict) else "", 60)
        _level_raw = raw_pr.get("level") if isinstance(raw_pr, dict) else None
        try:
            _level = int(_level_raw) if _level_raw is not None else None
        except (TypeError, ValueError):
            _level = None
        _timing_raw = raw_pr.get("timing") if isinstance(raw_pr, dict) else None
        _timing = (_timing_raw or "").strip().lower() if isinstance(_timing_raw, str) else ""
        if _timing not in ("during", "after", "at rest"):
            _timing = ""  # unspecified — don't default to "during"
        _note = _sanitize_text(raw_pr.get("note") if isinstance(raw_pr, dict) else "", 200)

        if _area and _level is not None and 0 <= _level <= 10:
            # Fuzzy-match to an active injury (uses the same normalizer as REMOVE resolver)
            matched_injury_name = None
            try:
                _details_now = _clean_injury_details((profile_doc or {}).get("injuryDetails"))
                _area_key = _normalize_ex_name(_area)
                for _inj in _details_now:
                    if _inj.get("status") != "active":
                        continue
                    _n = _normalize_ex_name(_inj.get("name", ""))
                    if not _n:
                        continue
                    if _n == _area_key or _area_key in _n or _n in _area_key:
                        matched_injury_name = _inj["name"]
                        break
            except Exception:
                matched_injury_name = None

            _pr_now = datetime.now(timezone.utc)
            _pr_date = _pr_now.strftime("%Y-%m-%d")
            _pr_week = (profile_doc or {}).get("currentWeek", 1) if profile_doc else 1

            # Pattern flag: 3+ reports of the same region in last 7 days
            try:
                _seven_ago = (_pr_now - timedelta(days=7)).strftime("%Y-%m-%d")
                _same_ct = await db.pain_reports.count_documents({
                    "userId": userId, "bodyRegion": _area, "date": {"$gte": _seven_ago},
                })
                _flagged = _same_ct >= 2
            except Exception:
                _flagged = False

            _pr_doc = {
                "userId": userId,
                "exerciseName": "",
                "bodyRegion": _area,
                "painType": "",
                "intensity": _level,
                "timing": _timing,  # "" when unspecified — analytics engine tolerates
                "sessionType": "coach chat",
                "notes": _note,
                "date": _pr_date,
                "week": _pr_week,
                "flagged": _flagged,
                "createdAt": _pr_now,
                "source": "coach",
            }
            try:
                _ins = await db.pain_reports.insert_one(_pr_doc)
                logger.info(f"[CoachChat] user={userId} pain_report area='{_area}' level={_level} timing='{_timing or 'unspecified'}' matched='{matched_injury_name or '(no match)'}'")
                # Update matched injury's current painLevel + timestamp
                if matched_injury_name:
                    try:
                        new_details = []
                        for _d in _clean_injury_details((profile_doc or {}).get("injuryDetails")):
                            if _d["name"].lower() == matched_injury_name.lower():
                                _d["painLevel"] = _level
                                _d["painLevelAt"] = _pr_now.isoformat()
                            new_details.append(_d)
                        await db.profile.update_one(
                            {"userId": userId},
                            {"$set": {"injuryDetails": new_details}},
                        )
                    except Exception as _upd_err:
                        logger.warning(f"[CoachChat] user={userId} pain_report injury update failed: {_upd_err}")
                pain_report = {
                    "id": str(_ins.inserted_id),
                    "area": _area,
                    "level": _level,
                    "timing": _timing or None,
                    "matchedInjury": matched_injury_name,
                    "flagged": _flagged,
                }
            except Exception as _ins_err:
                logger.warning(f"[CoachChat] user={userId} pain_report insert failed: {_ins_err}")
        else:
            logger.warning(f"[CoachChat] user={userId} pain_report rejected — area='{_area}' level={_level!r}")
            clean_response = (clean_response + "\n\n(I couldn't record that pain report — I need a body area and a level 0–10.)").strip()

    # ── 10f. Empty-response fallback ─────────────────────────────────────────
    # Claude sometimes emits ONLY a write-action tag with no confirming prose.
    # After tag stripping, clean_response is empty — the client would then show
    # "No response received." Synthesize a canonical confirmation from whatever
    # write-action actually landed, so the honesty rule ("confirm what you did")
    # still holds even if the model forgot to speak.
    if not clean_response.strip():
        _bits = []
        if added_exercise and not swap_exercise:
            _bits.append(
                f"Done — added {added_exercise['sets']}×{added_exercise['reps']} "
                f"{added_exercise['name']} to today's {added_exercise['category']}."
            )
        if removed_exercise:
            _bits.append(
                f"Removed {removed_exercise['targetName']} from today's session (today only — "
                f"your plan and future weeks are untouched)."
            )
        if swap_exercise:
            _rm = swap_exercise["removed"]
            _ad = swap_exercise["added"]
            _bits.append(
                f"Swapped {_rm['targetName']} for {_ad['sets']}×{_ad['reps']} {_ad['name']} in today's "
                f"{_ad['category']} (today only — your plan is untouched)."
            )
        if pain_report and not _bits:
            _bits.append(f"Noted — {pain_report['area']} pain at {pain_report['level']}/10 recorded.")
        if _bits:
            clean_response = " ".join(_bits)

    # ── 11. Persist conversation to MongoDB (userId-scoped) ───────────────────
    now = datetime.now(timezone.utc)
    conversation_id = request.conversation_id
    user_msg_doc = {"role": "user", "content": request.message, "timestamp": now.isoformat(), "source": request.source or "user_typed"}
    assistant_msg_doc = {
        "role": "assistant", "content": clean_response, "timestamp": now.isoformat(),
        "hasProgramChange": has_program_change, "programChange": program_change,
    }

    if conversation_id:
        try:
            conv_oid = ObjectId(conversation_id)
            await db.conversations.update_one(
                {"_id": conv_oid, "userId": userId},
                {"$push": {"messages": {"$each": [user_msg_doc, assistant_msg_doc]}},
                 "$set": {"updatedAt": now, "hasProgramChange": has_program_change}}
            )
        except Exception:
            conversation_id = None

    if not conversation_id:
        title = request.message[:60] + ("..." if len(request.message) > 60 else "")
        conv_doc = {
            "userId": userId,
            "title": title,
            "messages": [user_msg_doc, assistant_msg_doc],
            "hasProgramChange": has_program_change,
            "createdAt": now, "updatedAt": now,
        }
        ins = await db.conversations.insert_one(conv_doc)
        conversation_id = str(ins.inserted_id)

    # ── 12. Fire-and-forget: fold this exchange into cross-session memory ─────
    try:
        asyncio.create_task(_update_coach_memory(userId))
    except Exception as _bg_err:
        logger.warning(f"[CoachChat] could not schedule memory update: {_bg_err}")

    return {
        "response": clean_response,
        "sources": sources,
        "conversation_id": conversation_id,
        "has_program_change": has_program_change,
        "program_change": program_change,
        "added_exercise": added_exercise,
        "removed_exercise": removed_exercise,
        "swap_exercise": swap_exercise,
        "pain_report": pain_report,
    }


# ── Conversation Endpoints ────────────────────────────────────────────────────

@api_router.get("/coach/conversations")
async def get_conversations(userId: str = Depends(get_current_user)):
    """Get all conversations for the current user, newest first."""
    docs = await db.conversations.find({"userId": userId}).sort("updatedAt", -1).limit(50).to_list(50)
    result = []
    for d in docs:
        cu = d.get("createdAt", "")
        uu = d.get("updatedAt", "")
        result.append({
            "id": str(d["_id"]),
            "title": d.get("title", "Conversation"),
            "hasProgramChange": d.get("hasProgramChange", False),
            "messageCount": len(d.get("messages", [])),
            "createdAt": cu.isoformat() if hasattr(cu, 'isoformat') else str(cu),
            "updatedAt": uu.isoformat() if hasattr(uu, 'isoformat') else str(uu),
        })
    return result


@api_router.get("/coach/conversations/{conversation_id}")
async def get_conversation(conversation_id: str, userId: str = Depends(get_current_user)):
    """Get full conversation with messages (owner-scoped)."""
    try:
        oid = ObjectId(conversation_id)
    except Exception:
        raise HTTPException(status_code=422, detail="Invalid conversation ID format")
    doc = await db.conversations.find_one({"_id": oid, "userId": userId})
    if not doc:
        raise HTTPException(status_code=404, detail="Conversation not found")
    cu = doc.get("createdAt", "")
    uu = doc.get("updatedAt", "")
    return {
        "id": str(doc["_id"]),
        "title": doc.get("title", "Conversation"),
        "messages": doc.get("messages", []),
        "hasProgramChange": doc.get("hasProgramChange", False),
        "createdAt": cu.isoformat() if hasattr(cu, 'isoformat') else str(cu),
        "updatedAt": uu.isoformat() if hasattr(uu, 'isoformat') else str(uu),
    }


@api_router.delete("/coach/conversations/{conversation_id}")
async def delete_conversation(conversation_id: str, userId: str = Depends(get_current_user)):
    try:
        oid = ObjectId(conversation_id)
    except Exception:
        raise HTTPException(status_code=422, detail="Invalid conversation ID format")
    result = await db.conversations.delete_one({"_id": oid, "userId": userId})
    if result.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"deleted": True}


# ── POST /api/coach/transcribe ────────────────────────────────────────────────
@api_router.post("/coach/transcribe")
async def coach_transcribe(
    audio: FAUploadFile = File(...),
    userId: str = Depends(get_current_user),
):
    """
    Accept an audio upload and return Whisper transcription text.
    Audio is written to a temp file, sent to Whisper, then deleted.
    Logs observability metrics to db.coach_voice_transcriptions.
    """
    import tempfile, time as _time

    ALLOWED_TYPES = {"audio/m4a", "audio/mpeg", "audio/wav", "audio/webm",
                     "audio/ogg", "audio/mp4", "audio/x-m4a"}
    MAX_BYTES = 25 * 1024 * 1024  # 25 MB — Whisper hard limit

    # ── Read & validate ───────────────────────────────────────────────────────
    content_type = (audio.content_type or "").split(";")[0].strip().lower()
    audio_bytes  = await audio.read()
    audio_size   = len(audio_bytes)

    if audio_size > MAX_BYTES:
        raise HTTPException(
            status_code=413,
            detail="Audio too long. Please record under 25 MB (~25 minutes).",
        )
    if audio_size == 0:
        raise HTTPException(status_code=400, detail="Empty audio file received.")

    if not _openai_client:
        raise HTTPException(status_code=503, detail="Transcription service unavailable.")

    # ── Write to temp file ────────────────────────────────────────────────────
    # Use a file extension that Whisper accepts. Fall back to .m4a if unknown.
    ext_map = {
        "audio/mpeg": ".mp3", "audio/mp3": ".mp3",
        "audio/wav":  ".wav",
        "audio/webm": ".webm",
        "audio/ogg":  ".ogg",
        "audio/m4a":  ".m4a", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a",
    }
    suffix   = ext_map.get(content_type, ".m4a")
    tmp_path = None
    t_start  = _time.time()

    try:
        fd, tmp_path = tempfile.mkstemp(suffix=suffix)
        os.close(fd)
        with open(tmp_path, "wb") as f:
            f.write(audio_bytes)

        # ── Call Whisper ──────────────────────────────────────────────────────
        with open(tmp_path, "rb") as audio_file:
            response = await _openai_client.audio.transcriptions.create(
                model="whisper-1",
                file=audio_file,
                language="en",
            )

        latency      = round(_time.time() - t_start, 2)
        transcript   = response.text.strip() if hasattr(response, "text") else ""

        # Approximate duration: Whisper doesn't return it; estimate from filesize.
        # Speech at ~16 kbps ≈ 2000 bytes/second — rough but useful for logging.
        est_duration = round(audio_size / 2000, 1)
        approx_cost  = round(est_duration / 60 * 0.006, 5)  # $0.006/minute

        # ── Observability log ─────────────────────────────────────────────────
        try:
            await db.coach_voice_transcriptions.insert_one({
                "userId":               userId,
                "audioSizeBytes":       audio_size,
                "audioDurationSeconds": est_duration,
                "transcriptionLength":  len(transcript),
                "latencySeconds":       latency,
                "approximateCost":      approx_cost,
                "success":              True,
                "timestamp":            datetime.utcnow().isoformat(),
            })
        except Exception:
            pass  # non-fatal

        return {
            "transcript":            transcript,
            "latencySeconds":        latency,
            "audioDurationSeconds":  est_duration,
        }

    except HTTPException:
        raise
    except Exception as exc:
        logger.error(f"[Whisper] transcription failed: {exc}")
        # Log failure
        try:
            await db.coach_voice_transcriptions.insert_one({
                "userId":    userId,
                "success":   False,
                "error":     str(exc),
                "timestamp": datetime.utcnow().isoformat(),
            })
        except Exception:
            pass
        raise HTTPException(
            status_code=500,
            detail="Transcription failed. Please try again or type your message.",
        )
    finally:
        # Always delete the temp file — don't leak voice data
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except Exception:
                pass


# ── POST /api/coach/speak ─────────────────────────────────────────────────────
@api_router.post("/coach/speak")
async def coach_speak(
    body: dict,
    userId: str = Depends(get_current_user),
):
    """
    Generate TTS audio for a coach response via OpenAI TTS API.
    Returns MP3 audio bytes as a StreamingResponse.
    """
    import io as _io, time as _time

    VALID_VOICES = {"alloy", "echo", "fable", "onyx", "nova", "shimmer"}
    MAX_CHARS    = 4096

    text  = (body.get("text") or "").strip()
    voice = body.get("voice", "onyx")

    if not text:
        raise HTTPException(status_code=400, detail="Text is required.")
    if len(text) > MAX_CHARS:
        raise HTTPException(
            status_code=413,
            detail="Response too long for voice playback.",
        )
    if voice not in VALID_VOICES:
        voice = "onyx"
    if not _openai_client:
        raise HTTPException(status_code=503, detail="Voice service unavailable.")

    t_start = _time.time()
    try:
        response = await _openai_client.audio.speech.create(
            model="tts-1",
            voice=voice,
            input=text,
            response_format="mp3",
        )
        # iter_bytes() returns a sync generator — use regular for, not async for
        buf = _io.BytesIO()
        for chunk in response.iter_bytes(chunk_size=4096):
            buf.write(chunk)
        audio_bytes  = buf.getvalue()
        latency      = round(_time.time() - t_start, 2)
        audio_size   = len(audio_bytes)
        # MP3 at ~128 kbps ≈ 16 000 bytes / second
        est_duration = round(audio_size / 16_000, 1)
        approx_cost  = round(len(text) / 1000 * 0.015, 5)   # $0.015 / 1K chars

        # ── Observability log ─────────────────────────────────────────────
        try:
            await db.coach_voice_tts.insert_one({
                "userId":               userId,
                "textCharCount":        len(text),
                "audioDurationSeconds": est_duration,
                "audioSizeBytes":       audio_size,
                "latencySeconds":       latency,
                "approximateCost":      approx_cost,
                "success":              True,
                "timestamp":            datetime.utcnow().isoformat(),
            })
        except Exception:
            pass  # non-fatal

        return StreamingResponse(
            _io.BytesIO(audio_bytes),
            media_type="audio/mpeg",
            headers={
                "Content-Length":      str(audio_size),
                "Content-Disposition": "inline; filename=coach_reply.mp3",
            },
        )

    except HTTPException:
        raise
    except Exception as exc:
        logger.error(f"[TTS] speech generation failed: {exc}")
        try:
            await db.coach_voice_tts.insert_one({
                "userId":    userId,
                "success":   False,
                "error":     str(exc),
                "timestamp": datetime.utcnow().isoformat(),
            })
        except Exception:
            pass
        raise HTTPException(
            status_code=500,
            detail="Voice generation failed. Please try again or read the response.",
        )


async def _save_plan_to_db(plan, uid: str = None) -> None:
    """Persist the in-memory plan to MongoDB so it survives server restarts.
    Keyed by planId (not userId) to support multi-program storage.
    """
    user_id = uid or (plan.userId if hasattr(plan, 'userId') else _PROG_USER)
    try:
        from models.schemas import AnnualPlan as _AnnualPlan  # local import to avoid circular
        plan_dict = plan.model_dump(mode='json')
        plan_dict['_saved_at'] = datetime.utcnow().isoformat()
        # Ensure new plan documents always have createdAt set
        if not plan_dict.get('createdAt'):
            plan_dict['createdAt'] = datetime.now(timezone.utc).isoformat()
        # Use planId as the unique key — one document per plan (not per user).
        # Scope the filter by userId so a client-supplied planId can never
        # overwrite another user's plan document (cross-user data loss).
        plan_id = plan_dict.get('planId') or user_id
        await db.saved_plans.replace_one(
            {"planId": plan_id, "userId": user_id},
            plan_dict,
            upsert=True,
        )
        logger.info(f"Plan persisted to MongoDB saved_plans for user: {user_id}")
    except Exception as e:
        logger.warning(f"Failed to persist plan to MongoDB: {e}")


def _calculate_current_week(plan_start_date: str, ref_date: str = None) -> int:
    """Calculate current training week number from plan start date.

    ref_date (YYYY-MM-DD) is the athlete's local date when the client sends
    one; the server clock runs on UTC, which is already 'tomorrow' for a US
    athlete every evening."""
    try:
        from datetime import datetime as _dt
        start = _dt.strptime(plan_start_date[:10], "%Y-%m-%d")
        today = _dt.strptime(ref_date[:10], "%Y-%m-%d") if ref_date else _dt.now()
        delta = (today - start).days
        return max(1, (delta // 7) + 1)
    except Exception:
        return 1


async def _ensure_plan_loaded(uid: str = None) -> bool:
    """Load plan from MongoDB (saved_plans first, then regenerate) if not in memory."""
    user_id = uid or _PROG_USER
    cached = _prog_store["plans"].get(user_id)
    if cached:
        # The cache is per-process. Another worker may have activated a
        # different plan since this one was cached (plan import, program
        # switch), and its eviction never reaches this process — serving the
        # cache blind makes refreshes flip between old and new plan depending
        # on which worker answers. Verify the cached plan is still the active
        # one; on mismatch, drop it and reload below.
        try:
            active_head = await db.saved_plans.find_one(
                {"userId": user_id, "status": "active"},
                projection={"planId": 1},
                sort=[("generatedAt", -1)],
            )
        except Exception:
            return True  # DB hiccup — serving the cache beats failing
        if active_head is None or active_head.get("planId") == getattr(cached, "planId", None):
            # No active plan in Mongo means the cache is the only copy
            # (persist failed) — keep it rather than regenerate on every call.
            return True
        _prog_store["plans"].pop(user_id, None)

    # ── 1. Try loading the active plan from MongoDB ────────────────────────
    try:
        from models.schemas import AnnualPlan as _AnnualPlan
        # Filter by status='active' so archived plans are never accidentally loaded
        saved = await db.saved_plans.find_one(
            {"userId": user_id, "status": "active"},
            sort=[("generatedAt", -1)],
        )
        if saved:
            saved.pop("_id", None)
            saved.pop("_saved_at", None)
            plan = _AnnualPlan.model_validate(saved)
            _prog_store["plans"][user_id] = plan
            logger.info(f"Plan loaded from MongoDB saved_plans: {plan.planName}")
            # Keep the stored training week in step with the plan we just loaded,
            # so the many endpoints that read profile.currentWeek stay correct.
            try:
                await _sync_current_week(user_id, await db.profile.find_one({"userId": user_id}))
            except Exception:
                pass
            return True
    except Exception as e:
        logger.warning(f"Could not load saved plan from MongoDB: {e}")

    # NOTE: There used to be a "1b" fallback here that loaded ANY saved plan
    # (db.saved_plans.find_one({}) with no userId filter) and reassigned it to
    # the requesting user. That caused cross-user plan theft — a user with no
    # plan would inherit (and overwrite) another user's plan. Removed. The
    # correct recovery path is step 2 below: regenerate from the user's own
    # profile answers.

    # ── 2. Fall back: regenerate from profile data ─────────────────────────────
    profile_doc = await db.profile.find_one({"userId": user_id})
    if not profile_doc:
        return False
    # Regeneration is a RECOVERY path for program users whose saved plan went
    # missing — never an onboarding path. A tracking-only account, or one that
    # never finished program intake, must not be handed a silently generated
    # program (this is how Roadmap/Track showed program content with no plan).
    if (profile_doc.get("training_mode") or "program") == "free":
        return False
    if not profile_doc.get("onboardingComplete"):
        return False

    try:
        base_prs = profile_doc.get('basePRs') or {}
        lifts = _CurrentLifts(
            squat=base_prs.get('backSquat') or base_prs.get('squat'),
            bench=base_prs.get('benchPress') or base_prs.get('bench'),
            deadlift=base_prs.get('axleDeadlift') or base_prs.get('deadlift'),
        )
        exp_raw = (profile_doc.get('experience') or 'intermediate').lower().strip()
        exp_map = {'advanced': 'advanced', 'elite': 'elite', 'beginner': 'beginner', 'novice': 'beginner'}
        experience = exp_map.get(exp_raw.split()[0], 'intermediate')

        intake = _IntakeRequest(
            goal=profile_doc.get('trainingGoal') or 'strength',
            experience=experience,
            lifts=lifts,
            liftUnit=profile_doc.get('units') or 'lbs',
            frequency=int(profile_doc.get('trainingDays') or 4),
            injuries=[i for i in (profile_doc.get('injuryFlags') or []) if i and i != 'None'],
            gym=profile_doc.get('gymTypes') or [],
            bodyweight=profile_doc.get('currentBodyweight') or None,
        )
        plan = _generate_plan(intake)
        plan.userId = user_id
        _prog_store["plans"][user_id] = plan
        # Immediately persist so future restarts don't have to regenerate
        await _save_plan_to_db(plan, user_id)
        logger.info(f"Plan regenerated and saved for user: {plan.planName}")
        return True
    except Exception as e:
        logger.warning(f"Plan regeneration failed: {e}")
        return False


class ApplyRecommendationRequest(BaseModel):
    conversation_id: str
    summary: str
    details: str = ""
    exercises: List[dict] = []  # [{original, replacement, reason}]


# ── Injury → Exercise Restriction Map ────────────────────────────────────────
_INJURY_MAP = {
    "bicep": {
        "restrict_keywords": [
            "barbell curl", "ez-bar curl", "ez curl", "dumbbell curl",
            "chin-up", "chin up", "supinated row", "underhand row",
            "preacher curl", "incline curl", "hammer curl",
        ],
        "main_swap":         ("Neutral Grip Pull-Down",            "reduces bicep tendon load"),
        "supplemental_swaps": {
            "chin-up":        ("Lat Pull-Down (Neutral Grip)",     "removes bicep peak load"),
            "chin up":        ("Lat Pull-Down (Neutral Grip)",     "removes bicep peak load"),
            "supinated row":  ("Pronated Grip Row",                "removes supination stress"),
            "underhand row":  ("Pronated Grip Row",                "removes supination stress"),
        },
        "accessory_swaps": {
            "barbell curl":   ("Eccentric Hammer Curl @50%",       "eccentric loading for tendon healing"),
            "ez-bar curl":    ("Reverse Curl @50%",                "reduces bicep tendon stress"),
            "ez curl":        ("Reverse Curl @50%",                "reduces bicep tendon stress"),
            "dumbbell curl":  ("Eccentric Hammer Curl @50%",       "eccentric loading for tendon healing"),
            "preacher curl":  ("Eccentric Reverse Curl",           "controlled eccentric for tendon"),
            "incline curl":   ("Wrist Roller Eccentric",           "forearm/tendon rehab"),
            "hammer curl":    ("Eccentric Hammer Curl @50%",       "eccentric loading for tendon healing"),
        },
        "prehab_to_add": [
            {"name": "Band Bicep Curl (Eccentric Focus)", "prescription": "3x15", "notes": "Slow 4-sec lowering, tendon prehab"},
            {"name": "Reverse Wrist Curl",               "prescription": "3x20", "notes": "Forearm/tendon health, light weight"},
        ],
    },
    "shoulder": {
        "restrict_keywords": [
            "overhead press", "military press", "push press", "z-press",
            "behind the neck", "upright row", "wide-grip bench", "wide grip bench",
        ],
        "main_swap":         ("Landmine Press",                    "reduces shoulder impingement"),
        "supplemental_swaps": {
            "overhead press": ("Landmine Press",                   "eliminates overhead impingement"),
            "military press": ("Landmine Press",                   "eliminates overhead impingement"),
            "push press":     ("Dumbbell Push Press (Neutral)",    "neutral grip reduces impingement"),
            "z-press":        ("Seated Dumbbell Press",            "controlled shoulder-safe press"),
            "upright row":    ("Face Pull",                        "removes impingement pattern"),
        },
        "accessory_swaps": {
            "behind the neck": ("Face Pull",                       "posterior shoulder health"),
            "wide-grip bench": ("Close Grip Bench Press",          "reduces shoulder stress"),
            "wide grip bench": ("Close Grip Bench Press",          "reduces shoulder stress"),
        },
        "prehab_to_add": [
            {"name": "Band External Rotation",  "prescription": "3x20", "notes": "Rotator cuff health"},
            {"name": "Face Pull",               "prescription": "4x15", "notes": "Rear delt + external rotation prehab"},
        ],
    },
    "si joint": {
        "restrict_keywords": [
            "conventional deadlift", "sumo deadlift", "good morning",
            "stiff leg", "romanian deadlift", "rdl",
            "deep squat", "below parallel", "back squat",
        ],
        "main_swap":         ("Trap Bar Deadlift",              "neutral stance reduces SI joint torque"),
        "supplemental_swaps": {
            "conventional deadlift": ("Trap Bar Deadlift",      "neutral stance, less rotational force on SI joint"),
            "sumo deadlift":         ("Belt Squat",             "eliminates hip abduction load on SI joint"),
            "romanian deadlift":     ("Nordic Hamstring Curl",  "removes SI joint hinge pattern"),
            "rdl":                   ("Nordic Hamstring Curl",  "removes SI joint hinge pattern"),
            "stiff leg":             ("Nordic Hamstring Curl",  "removes SI joint hinge pattern"),
            "back squat":            ("Box Squat (Above Parallel)", "limits depth, reduces SI joint shear"),
        },
        "accessory_swaps": {
            "good morning":    ("Reverse Hyper",               "decompresses SI joint while training posterior chain"),
            "deep squat":      ("Box Squat (Above Parallel)",  "limits depth to protect SI joint"),
            "below parallel":  ("Box Squat (Above Parallel)",  "limits depth to protect SI joint"),
        },
        "prehab_to_add": [
            {"name": "Dead Bug (Core Stabilization)", "prescription": "3x10 (per side)", "notes": "SI joint stability, neutral pelvis bracing"},
            {"name": "Clamshell (Band)",               "prescription": "3x20 (per side)", "notes": "Glute med activation to reduce SI joint stress"},
        ],
    },
    "lower back": {
        "restrict_keywords": [
            "conventional deadlift", "good morning", "stiff leg",
            "romanian deadlift", "rdl", "back extension", "hyperextension",
        ],
        "main_swap":         ("Trap Bar Deadlift",                 "neutral spine, reduces lumbar stress"),
        "supplemental_swaps": {
            "conventional deadlift": ("Trap Bar Deadlift",         "neutral spine, less lumbar stress"),
            "romanian deadlift":     ("Belt Squat",                "removes spinal compression"),
            "rdl":                   ("Belt Squat",                "removes spinal compression"),
            "stiff leg":             ("Nordic Hamstring Curl",     "reduces lumbar load"),
        },
        "accessory_swaps": {
            "good morning":    ("Reverse Hyper",                   "decompresses lumbar spine"),
            "back extension":  ("Reverse Hyper",                   "decompresses lumbar spine"),
            "hyperextension":  ("McGill Big 3 Circuit",            "spine rehab protocol"),
        },
        "prehab_to_add": [
            {"name": "McGill Bird-Dog", "prescription": "3x10 (per side)", "notes": "Lumbar stability, spine safe"},
            {"name": "Reverse Hyper",  "prescription": "3x15",            "notes": "Lumbar decompression + glute activation"},
        ],
    },
    "knee": {
        "restrict_keywords": [
            "deep squat", "lunge", "leg extension", "full squat",
            "below parallel squat", "olympic squat", "front squat",
        ],
        "main_swap":         ("Box Squat (Above Parallel)",        "reduces knee flexion stress"),
        "supplemental_swaps": {
            "lunge":           ("Reverse Lunge (Short Step)",      "less knee shear than forward lunge"),
            "front squat":     ("Goblet Squat to Box",             "box limits depth for knee safety"),
            "olympic squat":   ("Box Squat (Above Parallel)",      "limits depth for knee protection"),
        },
        "accessory_swaps": {
            "deep squat":      ("Belt Squat",                      "unloads spine and knee"),
            "leg extension":   ("Terminal Knee Extension",         "VMO activation, lower knee stress"),
            "full squat":      ("Box Squat (Above Parallel)",      "limits depth for knee protection"),
        },
        "prehab_to_add": [
            {"name": "Terminal Knee Extension (Band)", "prescription": "3x20", "notes": "VMO + patellar tracking rehab"},
            {"name": "Calf Raise (Eccentric)",         "prescription": "3x15", "notes": "Tendon health, load management"},
        ],
    },
}

_INJURY_ALIAS = {
    "bicep tendonitis": "bicep", "biceps": "bicep", "bicep strain": "bicep",
    "bicep tendon": "bicep", "elbow pain": "bicep", "elbow tendonitis": "bicep",
    "shoulder impingement": "shoulder", "shoulder pain": "shoulder",
    "rotator cuff": "shoulder", "shoulder injury": "shoulder",
    "low back": "lower back", "lumbar": "lower back", "back pain": "lower back",
    "disc herniation": "lower back",
    # SI Joint maps to its own key (has its own injury config)
    "si joint": "si joint", "si joint / pelvis": "si joint",
    "sacroiliac": "si joint", "sacroiliac joint": "si joint", "pelvis": "si joint",
    "knee pain": "knee", "patellar tendonitis": "knee", "patellar": "knee",
    "knee tendonitis": "knee", "it band": "knee", "patella": "knee",
    "sciatica": "lower back",
}


def _detect_injury_type(text: str) -> Optional[str]:
    text_lower = text.lower()
    for alias, injury_type in _INJURY_ALIAS.items():
        if alias in text_lower:
            return injury_type
    for injury_type in _INJURY_MAP:
        if injury_type in text_lower:
            return injury_type
    return None


def _contraindicated_exercises(injury_flag: str) -> set:
    """Exercise names this injury rules out, taken from the generator's own table.

    server.py kept a second, much smaller injury table whose restrict_keywords
    were written against exercise names the generator does not produce —
    "conventional deadlift", "good morning", "RDL", "stiff leg". Checked against
    a real generated program, three of its five injuries (lower back, shoulder,
    SI joint) matched nothing at all: an athlete could report a lumbar injury and
    keep every deadlift in the block, gaining only two prehab movements.

    services.plan_generator._INJURY_CONTRAINDICATIONS is keyed by the exact
    labels onboarding offers and lists the exact names the generator emits, so it
    is the authority on WHAT is unsafe. _INJURY_MAP is kept for what to swap TO,
    and for its prehab work.
    """
    from services.plan_generator import _INJURY_CONTRAINDICATIONS as _CONTRA
    flag_l = (injury_flag or "").strip().lower()
    if not flag_l:
        return set()

    blocked = set()
    for key, names in _CONTRA.items():
        if key.lower() == flag_l:
            blocked = set(names)
            break
    else:
        # Tolerate label drift between the form and this table ("Knee" vs "Knee (general)")
        for key, names in _CONTRA.items():
            k = key.lower()
            if k in flag_l or flag_l in k:
                blocked = set(names)
                break

    # Invariant: an exercise an injury's own prehab prescribes is, by that
    # config's own account, safe for that injury — so it can never also be
    # contraindicated for it. Without this the apply path could swap an exercise
    # out as unsafe and then add it straight back as rehab.
    #
    # The one real conflict (Reverse Hyper for lumbar) has since been settled in
    # the contraindication table itself; this stays as a guard so a future edit
    # to either table can't reintroduce that contradiction silently.
    injury_type = _detect_injury_type(injury_flag)
    cfg = _INJURY_MAP.get(injury_type) if injury_type else None
    if cfg:
        blocked -= {pb["name"] for pb in cfg.get("prehab_to_add", []) if pb.get("name")}
    return blocked


def _injury_replacement(injury_cfg: Optional[dict], category: str, ex_name: str, blocked: set):
    """What should replace a contraindicated exercise, and why.

    Prefers the curated swap when the injury has one, since those were chosen by
    a coach. Falls back to any movement training the same pattern that this
    injury doesn't also rule out — without it, the injuries that have no curated
    swap for a given category would leave the unsafe exercise in place.
    """
    if injury_cfg:
        new_name, reason = _injury_swap_for(injury_cfg, category, ex_name.lower())
        if new_name and new_name.lower() != ex_name.lower() and new_name not in blocked:
            return new_name, reason

    from services.plan_generator import _safe_substitute
    sub = _safe_substitute(ex_name, blocked)
    if sub and sub.lower() != ex_name.lower():
        return sub, "same movement pattern, not contraindicated for this injury"
    return None, ""


def _injury_swap_for(injury_cfg: dict, category: str, ex_lower: str):
    """Which exercise replaces this one under a given injury, and why.

    Shared by /plan/injury-preview and /plan/apply-injury-update so the preview
    cannot promise a change the apply path won't make. A preview that disagrees
    with what actually happens is worse than showing nothing.

    Returns (replacement_name, reason), or (None, "") when nothing swaps.
    """
    if category == "main":
        pair = injury_cfg.get("main_swap")
        if pair:
            return pair[0], pair[1]
        return None, ""

    swaps_key = {
        "supplemental": "supplemental_swaps",
        "accessory":    "accessory_swaps",
    }.get(category)
    if not swaps_key:
        return None, ""

    for kw, (replacement, reason) in injury_cfg.get(swaps_key, {}).items():
        if kw in ex_lower:
            return replacement, reason
    return None, ""


def _find_current_block(plan, current_week: int):
    from models.schemas import PhaseStatus
    # Week-range match FIRST: block statuses are only ever written at plan
    # generation (block 1 stays flagged "current" forever), so trusting the
    # flag meant injury updates and coach applies always edited weeks 1-4
    # instead of the weeks the athlete is actually in. The status flag is
    # kept only as a fallback for plans whose weeks carry no usable numbers.
    for phase in plan.phases:
        for block in phase.blocks:
            if block.weeks:
                min_w = min(w.weekNumber for w in block.weeks)
                max_w = max(w.weekNumber for w in block.weeks)
                if min_w <= current_week <= max_w:
                    return block
    for phase in plan.phases:
        for block in phase.blocks:
            if block.status == PhaseStatus.CURRENT:
                return block
    if plan.phases and plan.phases[0].blocks:
        return plan.phases[0].blocks[0]
    return None


@api_router.post("/coach/apply-recommendation")
async def apply_recommendation(body: ApplyRecommendationRequest, userId: str = Depends(get_current_user)):
    try:
        conv_oid = ObjectId(body.conversation_id)
    except Exception:
        raise HTTPException(status_code=422, detail="Invalid conversation_id format")

    profile = await db.profile.find_one({"userId": userId})
    current_week = profile.get("currentWeek", 1) if profile else 1
    now = datetime.now(timezone.utc)

    plan_available = await _ensure_plan_loaded(userId)

    changes_by_category: dict = {"main": [], "supplemental": [], "accessory": [], "prehab": []}
    total_swapped = 0
    current_block = None

    if plan_available:
        plan = _prog_store["plans"].get(userId)
        if plan:
            current_block = _find_current_block(plan, current_week)
            if current_block:
                full_text    = f"{body.summary} {body.details}".lower()
                injury_type  = _detect_injury_type(full_text)
                injury_cfg   = _INJURY_MAP.get(injury_type) if injury_type else None
                prehab_added: set = set()

                for week_obj in current_block.weeks:
                    for session in week_obj.sessions:
                        for ex in list(session.exercises):
                            ex_lower = ex.name.lower()
                            cat      = ex.category.value if hasattr(ex.category, "value") else str(ex.category)
                            swapped  = False

                            # ── 1. AI-specified explicit swaps ──────────────
                            for swap in body.exercises:
                                orig = (swap.get("original") or "").strip().lower()
                                repl = (swap.get("replacement") or "").strip()
                                rsn  = (swap.get("reason") or body.summary).strip()
                                if not orig or not repl:
                                    continue
                                kws = [orig] + [w for w in orig.split() if len(w) > 3]
                                if any(kw in ex_lower for kw in kws):
                                    old = ex.name
                                    ex.name = repl
                                    ex.adjustedFrom = old
                                    ex.adjustmentReason = rsn
                                    ex.notes = f"Coach: {rsn}" if not ex.notes else f"{ex.notes} | Coach: {rsn}"
                                    dest = cat if cat in changes_by_category else "main"
                                    changes_by_category[dest].append({
                                        "from": old, "to": repl, "reason": rsn,
                                        "session": session.sessionType.value if hasattr(session.sessionType, "value") else str(session.sessionType),
                                        "week": week_obj.weekNumber,
                                    })
                                    total_swapped += 1
                                    swapped = True
                                    break

                            if swapped or not injury_cfg:
                                continue

                            # ── 2. Injury-map swaps by category ─────────────
                            restrict = injury_cfg.get("restrict_keywords", [])
                            if not any(rk in ex_lower for rk in restrict):
                                continue

                            new_name, swap_reason = None, ""
                            if cat == "main":
                                pair = injury_cfg.get("main_swap")
                                if pair:
                                    new_name, swap_reason = pair
                            elif cat == "supplemental":
                                for kw, (r, rs) in injury_cfg.get("supplemental_swaps", {}).items():
                                    if kw in ex_lower:
                                        new_name, swap_reason = r, rs
                                        break
                            elif cat == "accessory":
                                for kw, (r, rs) in injury_cfg.get("accessory_swaps", {}).items():
                                    if kw in ex_lower:
                                        new_name, swap_reason = r, rs
                                        break

                            if new_name and new_name.lower() != ex_lower:
                                old = ex.name
                                ex.name = new_name
                                ex.adjustedFrom = old
                                ex.adjustmentReason = swap_reason
                                ex.notes = f"Coach ({injury_type}): {swap_reason}"
                                dest = cat if cat in changes_by_category else "accessory"
                                changes_by_category[dest].append({
                                    "from": old, "to": new_name, "reason": swap_reason,
                                    "session": session.sessionType.value if hasattr(session.sessionType, "value") else str(session.sessionType),
                                    "week": week_obj.weekNumber,
                                })
                                total_swapped += 1

                        # ── 3. Add prehab (once per week, first relevant session only) ──
                        if injury_cfg:
                            stype = session.sessionType.value if hasattr(session.sessionType, "value") else str(session.sessionType)
                            stype_lower = stype.lower()
                            is_upper = "upper" in stype_lower
                            is_lower = "lower" in stype_lower
                            injury_is_upper = injury_type in ("bicep", "shoulder")
                            injury_is_lower = injury_type in ("lower back", "knee")
                            relevant = (
                                (injury_is_upper and is_upper) or
                                (injury_is_lower and is_lower) or
                                (not injury_is_upper and not injury_is_lower)
                            )
                            # Add prehab once per week (first relevant session)
                            if relevant and week_obj.weekNumber not in prehab_added:
                                from models.schemas import SessionExercise as SE, ExerciseCategory as EC, TargetSet as TS
                                for i, pb in enumerate(injury_cfg.get("prehab_to_add", [])):
                                    if not any(pb["name"].lower() in e.name.lower() for e in session.exercises):
                                        sets_str = pb["prescription"].split("x")[0] if "x" in pb["prescription"] else "3"
                                        reps_str = pb["prescription"].split("x")[-1].strip() if "x" in pb["prescription"] else "15"
                                        # Remove non-numeric from reps string
                                        import re as _re2
                                        reps_clean = _re2.sub(r'[^0-9]', '', reps_str) or "15"
                                        sets_clean = _re2.sub(r'[^0-9]', '', sets_str) or "3"
                                        pb_ex = SE(
                                            sessionExerciseId=_prog_id(), name=pb["name"],
                                            category=EC.PREHAB, prescription=pb["prescription"],
                                            notes=pb["notes"], order=len(session.exercises) + i + 1,
                                            targetSets=[TS(setNumber=j+1, targetReps=reps_clean, setType="work") for j in range(int(sets_clean))],
                                        )
                                        session.exercises.append(pb_ex)
                                        changes_by_category["prehab"].append({
                                            "from": "(none)", "to": pb["name"], "reason": pb["notes"],
                                            "session": stype, "week": week_obj.weekNumber,
                                        })
                                        total_swapped += 1
                                prehab_added.add(week_obj.weekNumber)

    # ── Log to MongoDB ────────────────────────────────────────────────────────
    all_changes = [ch for lst in changes_by_category.values() for ch in lst]
    if all_changes:
        for ch in all_changes:
            cat_label = next((cat for cat, lst in changes_by_category.items() if ch in lst), "general")
            await db.substitutions.insert_one({
                "timestamp": now, "date": now.strftime("%Y-%m-%d"),
                "week": current_week, "day": "Coach Recommendation",
                "sessionType": ch.get("session", "Program Update"),
                "originalExercise": ch["from"], "replacementExercise": ch["to"],
                "reason": ch["reason"], "category": cat_label,
                "conversationId": body.conversation_id, "blockWeek": ch.get("week"),
            })
        _prog_store["changes"].append(_ProgramChange(
            changeId=_prog_id(), userId=userId,
            triggerType=_ChangeTrigger.USER_REQUEST, scope=_ChangeScope.BLOCK,
            oldValue="; ".join(c["from"] for c in all_changes[:5]),
            newValue="; ".join(c["to"] for c in all_changes[:5]),
            explanation=f"Coach applied to current block: {body.summary}",
        ))
    else:
        await db.substitutions.insert_one({
            "timestamp": now, "date": now.strftime("%Y-%m-%d"),
            "week": current_week, "day": "Coach Recommendation",
            "sessionType": "Program Update",
            "originalExercise": "General Recommendation",
            "replacementExercise": body.summary,
            "reason": body.details or body.summary,
            "conversationId": body.conversation_id,
        })

    await db.conversations.update_one(
        {"_id": conv_oid}, {"$set": {"recommendationApplied": True, "updatedAt": now}}
    )

    # ── Build summary ─────────────────────────────────────────────────────────
    n_main = len(changes_by_category["main"])
    n_supp = len(changes_by_category["supplemental"])
    n_acc  = len(changes_by_category["accessory"])
    n_pre  = len(changes_by_category["prehab"])
    parts  = []
    if n_main: parts.append(f"{n_main} main lift{'s' if n_main>1 else ''}")
    if n_supp: parts.append(f"{n_supp} supplemental")
    if n_acc:  parts.append(f"{n_acc} accessory")
    if n_pre:  parts.append(f"{n_pre} prehab added")

    if current_block and current_block.weeks:
        min_w = min(w.weekNumber for w in current_block.weeks)
        max_w = max(w.weekNumber for w in current_block.weeks)
        scope = f"current block (wks {min_w}–{max_w})"
    else:
        scope = "current block"

    msg = f"Applied to {scope}: {', '.join(parts)} updated." if parts else "Logged to your program changelog."

    # ── Persist the updated plan so changes survive server restarts ───────────
    if plan and total_swapped > 0:
        await _save_plan_to_db(plan)

    return {
        "success": True, "message": msg,
        "exercises_swapped": total_swapped,
        "changes_by_category": changes_by_category,
        "changes": all_changes,
    }


# ── Analytics Endpoints ───────────────────────────────────────────────────────
@api_router.get("/analytics/overview")
async def get_analytics_overview(userId: str = Depends(get_current_user)):
    # Sorted newest-first: unsorted, the 5000-document window was whichever
    # entries Mongo returned first — in practice the oldest — so a consistent
    # athlete's overview stats froze after their first ~year of training.
    all_logs = await db.log.find(_user_or_orphan(userId)).sort("date", -1).to_list(5000)
    profile = await db.profile.find_one({"userId": userId})
    current_week = profile.get("currentWeek", 1) if profile else 1

    training_days = len(set(d.get("date", "") for d in all_logs if d.get("date")))

    deload_weeks_list = [4, 8, 12, 20, 24, 28, 32, 36, 40, 44, 48, 52]
    prev_deloads = [w for w in deload_weeks_list if w < current_week]
    block_start_week = prev_deloads[-1] if prev_deloads else 0

    recent_rpe = [
        d.get("rpe", 0) for d in all_logs
        if d.get("week", 0) >= max(1, current_week - 7)
        and d.get("rpe") is not None and d.get("rpe", 0) > 0
    ]
    avg_rpe = round(sum(recent_rpe) / len(recent_rpe), 1) if recent_rpe else 0.0

    weeks_trained = set(d.get("week") for d in all_logs if d.get("week"))
    weeks_count = max(len(weeks_trained), 1)
    session_types_per_week: dict = {}
    for d in all_logs:
        w = d.get("week")
        st = d.get("sessionType", "")
        if w and st:
            if w not in session_types_per_week:
                session_types_per_week[w] = set()
            session_types_per_week[w].add(st)
    total_sessions = sum(len(v) for v in session_types_per_week.values())
    expected_sessions = weeks_count * 4
    compliance = min(100, round(total_sessions / expected_sessions * 100)) if expected_sessions > 0 else 0

    block_logs = [d for d in all_logs if d.get("week", 0) > block_start_week]
    pr_count = 0
    # Check all exercises the user has actually logged (not just TRACKED_EXERCISES)
    all_logged_exs = set(d.get("exercise") for d in all_logs if d.get("exercise"))
    all_logged_exs.update(TRACKED_EXERCISES)
    for ex in all_logged_exs:
        pre_max = max(
            (d.get("e1rm", 0) for d in all_logs if d.get("exercise") == ex and d.get("week", 0) <= block_start_week),
            default=0
        )
        block_max = max(
            (d.get("e1rm", 0) for d in block_logs if d.get("exercise") == ex),
            default=0
        )
        # Count PR if: block_max is positive AND exceeds previous best (0 = never done = valid first PR)
        if block_max > pre_max and block_max > 0:
            pr_count += 1

    return {
        "trainingDays": training_days,
        "avgRPE": avg_rpe,
        "compliance": compliance,
        "prsThisBlock": pr_count
    }


@api_router.get("/analytics/volume")
async def get_volume_trends(userId: str = Depends(get_current_user)):
    profile = await db.profile.find_one({"userId": userId})
    current_week = profile.get("currentWeek", 1) if profile else 1
    start_week = max(1, current_week - 7)
    result = []
    for w in range(start_week, current_week + 1):
        docs = await db.log.find({**_user_or_orphan(userId), "week": w}).to_list(500)
        total_sets = sum(int(d.get("sets", 1) or 1) for d in docs)
        tonnage = sum(
            float(d.get("weight", 0) or 0) * int(d.get("reps", 0) or 0) * int(d.get("sets", 1) or 1)
            for d in docs
        )
        # P4: count distinct conditioning session dates for this week
        cond_dates = set(
            d.get("date") for d in docs
            if d.get("category") == "gpp" and d.get("date")
        )
        result.append({
            "week": w, "sets": total_sets, "tonnage": round(tonnage),
            "conditioningSessions": len(cond_dates),
            "isCurrent": w == current_week,
        })
    return result


@api_router.get("/analytics/pain")
async def get_pain_analytics(userId: str = Depends(get_current_user)):
    # Newest 500 pain entries, chronological — a pain TREND computed from the
    # oldest 500 sets described injuries the athlete had years ago.
    docs = await db.log.find({**_user_or_orphan(userId), "pain": {"$gt": 0}}).sort("date", -1).to_list(500)
    docs.reverse()
    if not docs:
        return {"hasPain": False, "locations": [], "trend": "clean", "weeklyData": []}
    weekly: dict = {}
    for d in docs:
        w = d.get("week", 0)
        if w not in weekly:
            weekly[w] = []
        weekly[w].append(d.get("pain", 0))
    weekly_data = [
        {"week": w, "avgPain": round(sum(v) / len(v), 1), "count": len(v)}
        for w, v in sorted(weekly.items())
    ]
    if len(weekly_data) >= 2:
        recent = weekly_data[-3:]
        older  = weekly_data[:-3]
        recent_avg = sum(d["avgPain"] for d in recent) / len(recent)
        older_avg  = sum(d["avgPain"] for d in older) / len(older) if older else recent_avg
        if recent_avg < older_avg * 0.9:
            trend = "decreasing"
        elif recent_avg > older_avg * 1.1:
            trend = "increasing"
        else:
            trend = "stable"
    else:
        trend = "stable"
    pain_by_ex: dict = {}
    for d in docs:
        ex = d.get("exercise", "Unknown")
        pain_by_ex[ex] = pain_by_ex.get(ex, 0) + 1
    top_locations = sorted(pain_by_ex.items(), key=lambda x: x[1], reverse=True)[:5]
    return {
        "hasPain": True,
        "locations": [{"exercise": ex, "count": cnt} for ex, cnt in top_locations],
        "trend": trend,
        "weeklyData": weekly_data[-8:]
    }


@api_router.get("/analytics/compliance")
async def get_compliance_breakdown(userId: str = Depends(get_current_user)):
    profile = await db.profile.find_one({"userId": userId})
    current_week = profile.get("currentWeek", 1) if profile else 1
    docs = await db.log.find({**_user_or_orphan(userId), "week": {"$gte": max(1, current_week - 7)}}).to_list(1000)

    # All possible session type names (covers ME/DE and new RE/Full Body naming)
    session_types = [
        "Heavy Lower", "Heavy Upper", "Speed Lower", "Speed Upper",
        "Upper Body", "Lower Body", "Full Body",
        "Repetition Upper", "Repetition Lower",
    ]
    by_type: dict = {st: set() for st in session_types}
    for d in docs:
        st   = d.get("sessionType", "")
        week = d.get("week")
        if week:
            for session_type in session_types:
                if session_type.lower() in st.lower():
                    by_type[session_type].add(week)
    weeks_count = max(len(set(d.get("week") for d in docs if d.get("week"))), 1)

    # Only return types that have at least one completed session
    return [
        {
            "sessionType": st,
            "completed":   len(by_type[st]),
            "expected":    weeks_count,
            "rate":        min(100, round(len(by_type[st]) / weeks_count * 100))
        }
        for st in session_types
        if len(by_type[st]) > 0
    ]


# ── P4: Conditioning analytics endpoints ─────────────────────────────────────

@api_router.get("/analytics/conditioning-movements")
async def get_conditioning_movements(userId: str = Depends(get_current_user)):
    """Return all distinct GPP movements logged by this user with their primary field.
    Primary field: 'time' if any entry has elapsedTime>0, 'distance' elif any has distance>0, else 'load'."""
    docs = await db.log.find({**_user_or_orphan(userId), "category": "gpp"}).to_list(2000)
    by_exercise: dict = {}
    for d in docs:
        ex = d.get("exercise", "")
        if not ex:
            continue
        if ex not in by_exercise:
            by_exercise[ex] = {"dates": set(), "has_time": False, "has_distance": False, "last_date": ""}
        by_exercise[ex]["dates"].add(d.get("date", ""))
        if d.get("elapsedTime", 0):
            by_exercise[ex]["has_time"] = True
        if d.get("distance", 0):
            by_exercise[ex]["has_distance"] = True
        dt = d.get("date", "")
        if dt and dt > by_exercise[ex]["last_date"]:
            by_exercise[ex]["last_date"] = dt

    result = []
    for ex, data in by_exercise.items():
        if data["has_time"]:
            primary_field = "time"
        elif data["has_distance"]:
            primary_field = "distance"
        else:
            primary_field = "load"
        result.append({
            "exercise":     ex,
            "primaryField": primary_field,
            "sessionCount": len(data["dates"]),
            "lastDate":     data["last_date"] or None,
        })
    result.sort(key=lambda x: x["lastDate"] or "", reverse=True)
    return result


@api_router.get("/analytics/conditioning-history")
async def get_conditioning_history(
    exercise: str = Query(..., description="GPP exercise name"),
    userId: str = Depends(get_current_user),
):
    """Return per-session conditioning history for one exercise.
    One session = one calendar date; returns the BEST entry per date (min time / max distance / max weight).
    Session number (1, 2, 3…) is the recommended X-axis label; date is available for tooltips."""
    docs = await db.log.find({
        **_user_or_orphan(userId),
        "category":  "gpp",
        "exercise":  exercise,
    }).sort("date", -1).to_list(500)
    docs.reverse()   # newest 500, back in chronological order for the chart

    if not docs:
        return []

    # Determine primary field from the full history
    has_time = any(d.get("elapsedTime", 0) for d in docs)
    has_dist = any(d.get("distance", 0)    for d in docs)

    # Group entries by date
    by_date: dict = {}
    for d in docs:
        date = d.get("date", "")
        if date:
            by_date.setdefault(date, []).append(d)

    sessions = []
    for date in sorted(by_date.keys()):
        entries = by_date[date]
        if has_time:
            # Best = fastest time (lowest) > 0
            timed = [e for e in entries if e.get("elapsedTime", 0) > 0]
            best = min(timed, key=lambda e: e.get("elapsedTime", float("inf"))) if timed else entries[0]
        elif has_dist:
            best = max(entries, key=lambda e: e.get("distance") or 0)
        else:
            best = max(entries, key=lambda e: e.get("weight") or 0)

        sessions.append({
            "date":        date,
            "elapsedTime": best.get("elapsedTime"),
            "distance":    best.get("distance"),
            "weight":      best.get("weight", 0) or 0,
            "rpe":         best.get("rpe",    0) or 0,
        })

    return [{"sessionNumber": i + 1, **s} for i, s in enumerate(sessions)]

# ─── Profile Reset (BUG 2C — clears stale data on re-onboarding) ──────────────
@api_router.post("/profile/complete-tour")
async def complete_tour(userId: str = Depends(get_current_user)):
    """Mark the guided tour as completed for this user. Sets tour_version = TOUR_VERSION_CONSTANT."""
    TOUR_VERSION_CONSTANT = 1
    await db.profile.update_one(
        {"userId": userId},
        {"$set": {"has_completed_tour": True, "tour_version": TOUR_VERSION_CONSTANT, "updatedAt": datetime.now(timezone.utc)}},
        upsert=True,
    )
    doc = await db.profile.find_one({"userId": userId})
    return _profile_from_mongo_lenient(doc).model_dump(exclude={"id"})


@api_router.post("/profile/reset-tour")
async def reset_tour(userId: str = Depends(get_current_user)):
    """Reset the tour so it runs again on next Home mount. Settings → Replay tour.

    tour_version has to go back to 0 as well. Home only starts the tour when
    `tour_version < TOUR_VERSION_CONSTANT`, and complete-tour sets it to that
    constant — so clearing has_completed_tour alone left the second half of the
    condition false and the tour never ran again.

    Settings papered over this by writing tour_version: 0 into the local profile
    cache, which is why Replay tour appeared to work on the device you pressed it
    on. On a fresh install or a second device the profile comes back from here
    with the stale version and the tour silently never starts.
    """
    await db.profile.update_one(
        {"userId": userId},
        {"$set": {
            "has_completed_tour": False,
            "tour_version": 0,
            "updatedAt": datetime.now(timezone.utc),
        }},
        upsert=True,
    )
    doc = await db.profile.find_one({"userId": userId})
    return _profile_from_mongo_lenient(doc).model_dump(exclude={"id"})


@api_router.post("/profile/reset")
async def reset_profile_data(userId: str = Depends(get_current_user)):
    """
    Completely wipes saved plan + profile for this user so they can
    re-do onboarding and get a fresh plan that matches their new goal.
    """
    user_id = userId
    try:
        deleted_plans = await db.saved_plans.delete_many({"userId": user_id})
        deleted_profile = await db.profile.delete_many({"userId": user_id})
        await db.tracked_lifts.delete_many({"userId": user_id})
        await db.readiness_checks.delete_many({"userId": user_id})
        await db.pain_reports.delete_many({"userId": user_id})
        await db.calendar_overrides.delete_many({"userId": user_id})
        await db.weekly_reviews.delete_many({"userId": user_id})
        await db.log.delete_many({"userId": user_id})
        _prog_store["plans"].pop(user_id, None)
        _prog_store["profiles"].pop(user_id, None)
        logger.info(
            f"[RESET] Full wipe for user: {user_id} | "
            f"plans: {deleted_plans.deleted_count} | "
            f"profiles: {deleted_profile.deleted_count} | 6 additional collections cleared"
        )
        print(f"[RESET] User {user_id} — full wipe complete (8 collections cleared)")
        return {"success": True, "message": "Profile reset complete. All data cleared."}
    except Exception as e:
        logger.error(f"[RESET] Failed to reset profile for {user_id}: {e}")
        raise HTTPException(status_code=500, detail="Reset failed")


@api_router.post("/plans/rebuild")
async def rebuild_plan(intake: _IntakeRequest, userId: str = Depends(get_current_user)):
    """
    Non-destructive plan rebuild.
    Regenerates the workout plan from updated intake answers while strictly
    preserving: log, tracked_lifts, readiness_checks, pain_reports,
    calendar_overrides, weekly_reviews, PRs, streaks, badges, coach memory.
    Only saved_plans is cleared so a fresh plan generation always wins.
    """
    from services.rag_plan_generator import generate_plan_with_rag
    from models.schemas import (
        UserProfile, GoalType, ExperienceLevel,
        ProgramChange, ChangeScope, ChangeTrigger,
    )

    user_id = userId
    logger.info(f"[REBUILD] userId: '{user_id}' — plan rebuild requested")
    print(f"[REBUILD] Goal: '{intake.goal}' | Freq: {intake.frequency} | userId: {user_id}")

    # Archive the current active plan instead of deleting it
    profile_doc = {}
    try:
        profile_doc = await db.profile.find_one({"userId": user_id}) or {}
        current_week = int(profile_doc.get("currentWeek", 1))
        now_utc = datetime.now(timezone.utc)
        archived = await db.saved_plans.update_one(
            {"userId": user_id, "status": "active"},
            {"$set": {"status": "archived", "archivedAt": now_utc, "lastActiveWeek": current_week}},
        )
        _prog_store["plans"].pop(user_id, None)
        logger.info(f"[REBUILD] Archived {archived.modified_count} active plan(s) for user: {user_id}")
    except Exception as _e:
        logger.warning(f"[REBUILD] Could not archive active plan: {_e}")

    # Resolve goal / experience enums (same logic as intake)
    _goal_str = (intake.goal or "").strip()
    goal_enum = next(
        (g for g in GoalType if g.value.lower() == _goal_str.lower()),
        GoalType.STRENGTH,
    )
    try:
        exp_enum = ExperienceLevel(intake.experience)
    except ValueError:
        exp_enum = ExperienceLevel.INTERMEDIATE

    profile = UserProfile(
        userId=user_id,
        goal=goal_enum,
        experience=exp_enum,
        currentLifts=intake.lifts,
        liftUnit=intake.liftUnit,
        bodyweight=intake.bodyweight,
        trainingDays=intake.frequency,
        injuries=intake.injuries,
        gymTypes=intake.gym,
        onboardingComplete=True,
    )
    _prog_store["profiles"][user_id] = profile

    # Generate RAG-enhanced plan (graceful fallback inside)
    plan = await generate_plan_with_rag(intake, _openai_client, _supabase_client)
    plan.userId = user_id
    _prog_store["plans"][user_id] = plan
    rag_enhanced = "(Research-Optimized)" in plan.planName

    # Persist plan to MongoDB
    await _save_plan_to_db(plan, user_id)
    print(f"[REBUILD] Plan saved: '{plan.planName}' for userId: {user_id}")

    # Update profile fields. History (logs, PRs, streaks) is preserved, but the
    # program anchor (programStartDate / currentWeek) is reset below to the new
    # plan — otherwise Settings shows a blank start date and days before the
    # rebuild read as missed sessions.
    injury_flags = [i for i in (intake.injuries or []) if i and i.lower() not in ("none", "")]
    profile_update = {
        "goal": intake.goal,
        "trainingGoal": intake.goal,
        "experience": intake.experience,
        "trainingDaysCount": intake.frequency,
        "updatedAt": datetime.now(timezone.utc),
    }
    profile_update["injuryFlags"] = injury_flags
    _apply_intake_profile_extras(profile_update, intake, profile_doc, injury_flags)
    if intake.bodyweight:
        profile_update["currentBodyweight"] = intake.bodyweight
    # A rebuild sends the COMPLETE questionnaire state, so empty lists are a
    # deliberate "none of these" answer and must clear the stored value.
    # (These used to be skip-if-empty, which resurrected cleared answers on
    # the next rebuild's pre-fill.)
    profile_update["primaryWeaknesses"]  = intake.primaryWeaknesses or []
    profile_update["specialtyEquipment"] = intake.specialtyEquipment or []
    profile_update["cardioPreferences"]  = intake.cardioPreferences or []
    profile_update["gymTypes"]           = intake.gym or []
    if not injury_flags:
        profile_update["injuryDetails"] = []
    if intake.preferredDays:
        profile_update["preferredDays"] = [d.lower() for d in intake.preferredDays]
    else:
        # Fix C: auto-populate from default map when not explicitly provided
        default_days = _PREFERRED_DAY_DEFAULTS.get(intake.frequency, [])
        if default_days:
            profile_update["preferredDays"] = default_days
    # A rebuild starts a NEW program: anchor the profile to it so Settings
    # shows a start date and week counting restarts from this plan.
    profile_update["programStartDate"] = (
        str(getattr(plan, "startDate", "") or "")[:10]
        or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    )
    profile_update["currentWeek"] = 1
    await db.profile.update_one({"userId": user_id}, {"$set": profile_update}, upsert=True)

    # Backfill zero-valued tracked lifts from the rebuild's intake maxes so
    # Track's Estimated Max cards reflect the numbers the plan was built from.
    try:
        _intake_lifts = {k: v for k, v in (intake.lifts.model_dump() if getattr(intake, "lifts", None) else {}).items() if v}
        await _create_default_tracked_lifts(user_id, intake.goal or "strength", db, base_prs=_intake_lifts)
    except Exception as _tl_err:
        logger.warning(f"[REBUILD] Could not seed tracked lifts: {_tl_err}")

    # Log the rebuild to changelog
    _prog_store["changes"].append(ProgramChange(
        changeId=_prog_id(), userId=user_id,
        triggerType=ChangeTrigger.USER_REQUEST,
        scope=ChangeScope.YEAR,
        oldValue="Previous plan",
        newValue=plan.planName,
        explanation=(
            f"Plan rebuilt: {plan.planName} — "
            f"{intake.goal} goal, {intake.experience} level, "
            f"{intake.frequency} days/week. Training history preserved."
        ),
    ))

    return {
        "success": True,
        "message": "Plan rebuilt successfully. Training history preserved.",
        "plan": plan.model_dump(),
        "rag_enhanced": rag_enhanced,
    }


@api_router.post("/profile/switch-mode")
async def switch_training_mode(body: dict, userId: str = Depends(get_current_user)):
    """Switch user between 'program' and 'free' training modes.
    - 'free': archives current plan (not deleted), sets training_mode='free'
    - 'program': sets training_mode='program', returns needsPathChoice=True so
      frontend can route to the path picker
    """
    mode = body.get("mode")
    if mode not in ("program", "free"):
        raise HTTPException(status_code=400, detail="mode must be 'program' or 'free'")

    if mode == "free":
        # Archive current plan(s) — never delete
        await db.saved_plans.update_many(
            {"userId": userId, "status": {"$ne": "archived"}},
            {"$set": {"status": "archived"}}
        )
        _prog_store["plans"].pop(userId, None)
        logger.info(f"[SwitchMode] Archived active plan(s) for userId: {userId}")

    await db.profile.update_one(
        {"userId": userId},
        {"$set": {"training_mode": mode, "updatedAt": datetime.now(timezone.utc)}},
        upsert=True,
    )
    logger.info(f"[SwitchMode] userId={userId} → training_mode='{mode}'")

    # The client never reads this echo (it writes training_mode locally on
    # success), so a legacy doc that still defeats the lenient parse must not
    # fail the switch itself — the two writes above already happened.
    doc = await db.profile.find_one({"userId": userId})
    try:
        profile_out = _profile_from_mongo_lenient(doc).model_dump(exclude={"id"}) if doc else {}
    except Exception as e:
        logger.error(f"[SwitchMode] profile echo failed for userId={userId}: {e}")
        profile_out = {}

    return {
        "success": True,
        "mode": mode,
        "needsPathChoice": mode == "program",
        "profile": profile_out,
    }


# ── Upload Processing Endpoints ────────────────────────────────────────────────

class UploadFile(BaseModel):
    data: str       # base64-encoded file content
    name: str       # filename
    mimeType: str   # e.g. image/jpeg, application/pdf

class UploadRequest(BaseModel):
    files: List[UploadFile]
    context: Optional[str] = None  # additional text context

@api_router.post("/profile/upload-program")
async def upload_program(body: UploadRequest, userId: str = Depends(get_current_user)):
    """
    Process uploaded workout program files with AI.
    Accepts images (photos of workout sheets) and PDFs.
    Returns a structured analysis of the user's current program.
    """
    if not body.files:
        raise HTTPException(status_code=400, detail="No files provided")

    # Build content for GPT-4 Vision
    messages_content = []
    messages_content.append({
        "type": "text",
        "text": (
            "Analyze these workout program documents. Extract the full training program including:\n"
            "- Which days of the week each workout is on\n"
            "- All exercises with sets, reps, and weights if shown\n"
            "- The overall program structure (upper/lower split, PPL, full body, etc.)\n"
            "- Any periodization or progression scheme\n\n"
            "Return ONLY a JSON object with this structure:\n"
            '{"programType": "4-Day Upper/Lower", "days": [{"day": "Monday", "name": "Upper Strength", '
            '"exercises": [{"name": "Bench Press", "sets": 5, "reps": "5", "weight": "225 lbs"}]}], '
            '"notes": "Any additional observations"}'
        )
    })

    for f in body.files[:5]:  # max 5 files
        if f.mimeType.startswith("image/"):
            messages_content.append({
                "type": "image_url",
                "image_url": {"url": f"data:{f.mimeType};base64,{f.data}", "detail": "high"}
            })
        else:
            # For PDFs/text, decode and include as text
            try:
                import base64
                decoded = base64.b64decode(f.data).decode('utf-8', errors='ignore')[:3000]
                messages_content.append({"type": "text", "text": f"[File: {f.name}]\n{decoded}"})
            except Exception:
                messages_content.append({"type": "text", "text": f"[File: {f.name} — could not decode]"})

    if body.context:
        messages_content.append({"type": "text", "text": f"Additional context from user: {body.context}"})

    try:
        if not os.environ.get('ANTHROPIC_API_KEY'):
            return {"success": False, "error": "AI unavailable", "analysis": None}

        from services.claude_client import claude_complete

        # Send as text description of the images
        prompt = "Analyze the uploaded workout program. "
        for f in body.files[:5]:
            if f.mimeType.startswith("image/"):
                prompt += f"[Image uploaded: {f.name}] "
            else:
                try:
                    import base64
                    decoded = base64.b64decode(f.data).decode('utf-8', errors='ignore')[:2000]
                    prompt += f"\n\nContent of {f.name}:\n{decoded}\n"
                except Exception:
                    prompt += f"[File: {f.name}] "

        if body.context:
            prompt += f"\n\nUser's description: {body.context}"

        prompt += ("\n\nExtract the full program structure. Return ONLY JSON:\n"
                   '{"programType": "...", "days": [{"day": "Monday", "name": "...", '
                   '"exercises": [{"name": "...", "sets": 5, "reps": "5", "weight": "225"}]}], '
                   '"notes": "..."}')

        raw = await claude_complete(
            feature="program_doc_analysis", log_user_id=userId,
            system="You are an expert strength coach analyzing a client's workout program documents. Extract structured data. Return ONLY valid JSON.",
            user_text=prompt,
            max_tokens=4000,
        )
        json_match = re.search(r'\{.*\}', raw, re.DOTALL)
        analysis = json.loads(json_match.group()) if json_match else {"raw": raw[:500]}

        # Save to user profile
        await db.profile.update_one(
            {"userId": userId},
            {"$set": {"uploadedProgram": analysis, "currentProgramSource": "upload"}},
            upsert=True,
        )

        return {"success": True, "analysis": analysis}
    except Exception as e:
        logger.warning(f"[UploadProgram] AI analysis failed: {e}")
        return {"success": False, "error": str(e)[:200], "analysis": None}


@api_router.post("/profile/upload-medical")
async def upload_medical(body: UploadRequest, userId: str = Depends(get_current_user)):
    """
    Process uploaded medical documents with AI.
    Accepts images (X-rays, doctor's notes) and PDFs.
    Returns identified conditions and program modifications.
    """
    if not body.files:
        raise HTTPException(status_code=400, detail="No files provided")

    try:
        if not os.environ.get('ANTHROPIC_API_KEY'):
            return {"success": False, "error": "AI unavailable", "conditions": []}

        from services.claude_client import claude_complete

        prompt = "Analyze these medical documents for a strength training athlete.\n\n"
        for f in body.files[:5]:
            if f.mimeType.startswith("image/"):
                prompt += f"[Medical image uploaded: {f.name}] "
            else:
                try:
                    import base64
                    decoded = base64.b64decode(f.data).decode('utf-8', errors='ignore')[:2000]
                    prompt += f"\nContent of {f.name}:\n{decoded}\n"
                except Exception:
                    prompt += f"[File: {f.name}] "

        if body.context:
            prompt += f"\n\nPatient notes: {body.context}"

        prompt += ('\n\nReturn ONLY JSON:\n'
                   '{"conditions": [{"condition": "Right Knee — Patellar Tendinopathy", '
                   '"severity": "moderate", "source": "filename.pdf", '
                   '"impact": "Avoid deep squats. Box squats recommended.", '
                   '"restrictions": ["deep squat", "lunge"], '
                   '"prehab": [{"name": "Terminal Knee Extension", "prescription": "3x15"}]}], '
                   '"summary": "Overall assessment in 1-2 sentences"}')

        raw = await claude_complete(
            feature="medical_doc_analysis", log_user_id=userId,
            system=(
                "You are a sports medicine AI assistant analyzing medical documents for a strength training program. "
                "Identify conditions, injuries, and limitations that affect training. "
                "Be conservative — recommend safe modifications. Return ONLY valid JSON."
            ),
            user_text=prompt,
            max_tokens=4000,
        )
        json_match = re.search(r'\{.*\}', raw, re.DOTALL)
        analysis = json.loads(json_match.group()) if json_match else {"conditions": [], "summary": raw[:300]}

        # Save to user profile
        conditions = analysis.get("conditions", [])
        injury_flags = [c.get("condition", "") for c in conditions if c.get("severity") in ("moderate", "severe")]

        await db.profile.update_one(
            {"userId": userId},
            {"$set": {
                "medicalAnalysis": analysis,
                "medicalDocUploaded": True,
            },
            "$addToSet": {"injuryFlags": {"$each": injury_flags}} if injury_flags else {}},
            upsert=True,
        )

        return {"success": True, "conditions": conditions, "summary": analysis.get("summary", "")}
    except Exception as e:
        logger.warning(f"[UploadMedical] AI analysis failed: {e}")
        return {"success": False, "error": str(e)[:200], "conditions": []}


# ─── Goal-Based Default Tracked Lifts ────────────────────────────────────────
# Intake asks for four 1RMs; map them onto the default tracked-lift names so
# Track's "Estimated Max" cards start from the athlete's own numbers instead
# of "No data". Variations (SSB, axle, etc.) are deliberately NOT mapped — an
# intake back-squat max is not an SSB box-squat max.
_INTAKE_LIFT_MAP = {
    "Back Squat":              "squat",
    "Bench Press":             "bench",
    "Conventional Deadlift":   "deadlift",
    "Overhead Press":          "ohp",
    "Overhead Press (Barbell)": "ohp",
}

# Specialty lifts the intake doesn't ask about, estimated from the closest
# barbell lift so goal defaults (strongman, olympic/athletic) don't sit at
# zero. Ratios follow the plan generator's conservative event fallbacks
# (plan_generator._EVENT_FALLBACK_RATIO uses log_press = 0.75 × bench).
# Estimates only — the athlete's first logged set replaces them, and a
# logged best is never overwritten.
_INTAKE_LIFT_ESTIMATES = {
    "SSB Box Squat":        ("squat",    0.90),
    "Log Clean and Press":  ("bench",    0.75),
    "Axle Clean and Press": ("ohp",      0.95),
    "Axle Deadlift":        ("deadlift", 0.95),
    "Push Press":           ("ohp",      1.10),
    "Front Squat":          ("squat",    0.80),
}


def _intake_seed_values(base_prs: dict) -> dict:
    """exercise name -> seed weight, from direct intake lifts first, then
    the ratio estimates for specialty lifts."""
    out = {}
    for name, key in _INTAKE_LIFT_MAP.items():
        w = base_prs.get(key)
        if w:
            out[name] = w
    for name, (key, ratio) in _INTAKE_LIFT_ESTIMATES.items():
        w = base_prs.get(key)
        if w and name not in out:
            out[name] = round(w * ratio)
    return out


async def _create_default_tracked_lifts(user_id: str, goal: str, database, base_prs: dict = None) -> None:
    """Create default tracked lifts based on user goal during onboarding,
    seeded from the intake maxes where the names line up. Idempotent: when
    lifts already exist (e.g. a rebuild), only zero-valued auto rows are
    backfilled from the intake maxes — logged bests are never overwritten."""
    base_prs = {
        k: float(v) for k, v in (base_prs or {}).items()
        if isinstance(v, (int, float)) and v > 0
    }
    now = datetime.now(timezone.utc)
    today_str = now.strftime("%Y-%m-%d")
    existing = await database.tracked_lifts.count_documents({"userId": user_id})
    if existing > 0:
        if base_prs:
            for name, w in _intake_seed_values(base_prs).items():
                await database.tracked_lifts.update_one(
                    {"userId": user_id, "exercise": name,
                     "bestE1rm": {"$in": [0, 0.0, None]}},
                    {"$set": {"bestWeight": w, "bestReps": 1, "bestE1rm": w,
                              "lastDate": today_str, "source": "intake",
                              "updatedAt": now}},
                )
        return  # Already has lifts — never overwrite logged bests
    GOAL_DEFAULTS = {
        "strongman": {
            "featured": [
                {"exercise": "SSB Box Squat",        "category": "Squat Variations"},
                {"exercise": "Axle Clean and Press",  "category": "Strongman"},
                {"exercise": "Log Clean and Press",   "category": "Strongman"},
            ],
            "also_track": [
                {"exercise": "Yoke Carry",            "category": "Strongman"},
                {"exercise": "Atlas Stone Load",      "category": "Strongman"},
                {"exercise": "Farmers Carry",         "category": "Strongman"},
            ],
        },
        "powerlifting": {
            "featured": [
                {"exercise": "Back Squat",            "category": "Powerlifting"},
                {"exercise": "Bench Press",           "category": "Powerlifting"},
                {"exercise": "Conventional Deadlift", "category": "Powerlifting"},
            ],
            "also_track": [
                {"exercise": "Overhead Press", "category": "Powerlifting"},
            ],
        },
        "olympic": {
            "featured": [
                {"exercise": "Clean & Jerk", "category": "Olympic"},
                {"exercise": "Snatch",       "category": "Olympic"},
                {"exercise": "Back Squat",   "category": "Powerlifting"},
            ],
            "also_track": [
                {"exercise": "Power Clean",  "category": "Olympic"},
                {"exercise": "Push Press",   "category": "Olympic"},
            ],
        },
        "athletic": {
            "featured": [
                {"exercise": "Clean & Jerk", "category": "Olympic"},
                {"exercise": "Snatch",       "category": "Olympic"},
                {"exercise": "Back Squat",   "category": "Powerlifting"},
            ],
            "also_track": [
                {"exercise": "Power Clean",  "category": "Olympic"},
                {"exercise": "Push Press",   "category": "Olympic"},
            ],
        },
    }
    goal_lower = (goal or "").lower()
    config = GOAL_DEFAULTS.get(goal_lower) or {
        "featured": [
            {"exercise": "Back Squat",            "category": "Powerlifting"},
            {"exercise": "Bench Press",           "category": "Powerlifting"},
            {"exercise": "Conventional Deadlift", "category": "Powerlifting"},
        ],
        "also_track": [
            {"exercise": "Overhead Press", "category": "Powerlifting"},
        ],
    }
    _seed_map = _intake_seed_values(base_prs)

    def _seed_fields(exercise_name: str) -> dict:
        w = _seed_map.get(exercise_name, 0)
        if w:
            return {"bestWeight": w, "bestReps": 1, "bestE1rm": w,
                    "lastDate": today_str, "source": "intake"}
        return {"bestWeight": 0.0, "bestReps": 1, "bestE1rm": 0.0,
                "lastDate": None, "source": "auto"}

    lifts_to_insert = []
    for lift in config.get("featured", []):
        lifts_to_insert.append({
            "userId": user_id, "exercise": lift["exercise"], "category": lift["category"],
            **_seed_fields(lift["exercise"]),
            "isFeatured": True, "createdAt": now, "updatedAt": now,
        })
    for lift in config.get("also_track", []):
        lifts_to_insert.append({
            "userId": user_id, "exercise": lift["exercise"], "category": lift["category"],
            **_seed_fields(lift["exercise"]),
            "isFeatured": False, "createdAt": now, "updatedAt": now,
        })
    if lifts_to_insert:
        await database.tracked_lifts.insert_many(lifts_to_insert)
        logger.info(f"[LIFTS] Created {len(lifts_to_insert)} default tracked lifts for {user_id} (goal: {goal_lower})")

# ─── Task 2: RAG-Enhanced Plan Generation ─────────────────────────────────────
# This route shadows the one in program_router because api_router is included
# first, so every POST /api/profile/intake comes here.

@api_router.post("/profile/intake")
async def submit_intake_rag(intake: _IntakeRequest, userId: str = Depends(get_current_user)):
    """
    RAG-Enhanced intake endpoint.
    Generates a 12-month plan augmented with Supabase knowledge retrieval.
    Falls back to rule-based plan if RAG / AI is unavailable.
    Every plan generation is persisted via _save_plan_to_db().
    """
    from services.rag_plan_generator import generate_plan_with_rag
    from models.schemas import (
        UserProfile, GoalType, ExperienceLevel,
        CoachMemoryFact, ProgramChange, ChangeScope, ChangeTrigger,
    )

    user_id = userId
    logger.info(f"[INTAKE] userId from auth: '{user_id}' (DEFAULT_USER is '{_PROG_USER}')")
    logger.info(f"[INTAKE] GOAL FROM FRONTEND: '{intake.goal}'")
    print(f"[INTAKE] GOAL FROM FRONTEND: '{intake.goal}' | userId: {user_id}")

    # Archive the current active plan (if any) instead of hard-deleting it
    profile_doc_pre = {}
    try:
        profile_doc_pre = await db.profile.find_one({"userId": user_id}) or {}
        current_week_pre = int(profile_doc_pre.get("currentWeek", 1))
        now_utc_pre = datetime.now(timezone.utc)
        archived_pre = await db.saved_plans.update_one(
            {"userId": user_id, "status": "active"},
            {"$set": {"status": "archived", "archivedAt": now_utc_pre, "lastActiveWeek": current_week_pre}},
        )
        logger.info(f"[INTAKE] Archived {archived_pre.modified_count} active plan(s) for user: {user_id}")
        _prog_store["plans"].pop(user_id, None)
    except Exception as _e:
        logger.warning(f"[INTAKE] Could not archive stale plans: {_e}")

    # Build in-memory profile — use case-insensitive lookup to avoid ValueError crashes
    _goal_str = (intake.goal or "").strip()
    goal_enum = next(
        (g for g in GoalType if g.value.lower() == _goal_str.lower()),
        GoalType.STRENGTH,
    )
    if goal_enum == GoalType.STRENGTH and _goal_str.lower() != "strength":
        logger.warning(f"[INTAKE] GoalType('{intake.goal}') not matched — falling back to STRENGTH")
    else:
        logger.info(f"[INTAKE] Goal resolved: '{intake.goal}' → {goal_enum.value}")
    try:
        exp_enum = ExperienceLevel(intake.experience)
    except ValueError:
        exp_enum = ExperienceLevel.INTERMEDIATE

    profile = UserProfile(
        userId=user_id,
        goal=goal_enum,
        experience=exp_enum,
        currentLifts=intake.lifts,
        liftUnit=intake.liftUnit,
        bodyweight=intake.bodyweight,
        trainingDays=intake.frequency,
        injuries=intake.injuries,
        gymTypes=intake.gym,
        onboardingComplete=True,
    )
    _prog_store["profiles"][user_id] = profile

    # Generate RAG-enhanced plan (graceful fallback inside)
    plan = await generate_plan_with_rag(intake, _openai_client, _supabase_client)
    plan.userId = user_id
    _prog_store["plans"][user_id] = plan
    rag_enhanced = "(Research-Optimized)" in plan.planName

    # Persist plan to MongoDB (CRITICAL — survives restarts)
    await _save_plan_to_db(plan, user_id)
    print(f"[INTAKE] Plan saved: '{plan.planName}' for userId: {user_id}")

    # Mark onboarding complete in db.users
    if user_id != _PROG_USER:
        await db.users.update_one(
            {"userId": user_id},
            {"$set": {"onboardingComplete": True, "goal": intake.goal, "experience": intake.experience}},
        )

    # Update/create db.profile with intake data (upsert=True so new users get a profile created)
    injury_flags = [i for i in (intake.injuries or []) if i and i.lower() not in ("none", "")]
    profile_update = {
        "userId": user_id,
        "goal": intake.goal,
        "trainingGoal": intake.goal,
        "experience": intake.experience,
        "trainingDaysCount": intake.frequency,
        "onboardingComplete": True,
        "updatedAt": datetime.now(timezone.utc),
    }
    if injury_flags:
        profile_update["injuryFlags"] = injury_flags
    _apply_intake_profile_extras(profile_update, intake, profile_doc_pre, injury_flags)
    if intake.bodyweight:
        profile_update["currentBodyweight"] = intake.bodyweight
    if intake.primaryWeaknesses:
        profile_update["primaryWeaknesses"] = intake.primaryWeaknesses
    if intake.specialtyEquipment:
        profile_update["specialtyEquipment"] = intake.specialtyEquipment
    if intake.cardioPreferences:
        profile_update["cardioPreferences"] = intake.cardioPreferences
    if intake.preferredDays:
        profile_update["preferredDays"] = [d.lower() for d in intake.preferredDays]
    else:
        # Fix C: auto-populate from default map when not explicitly provided
        default_days = _PREFERRED_DAY_DEFAULTS.get(intake.frequency, [])
        if default_days:
            profile_update["preferredDays"] = default_days
    # Anchor the profile to the new program so Settings shows a start date
    # and week counting starts from this plan.
    profile_update["programStartDate"] = (
        str(getattr(plan, "startDate", "") or "")[:10]
        or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    )
    profile_update["currentWeek"] = 1
    # Always upsert — creates profile for new users, updates existing users
    await db.profile.update_one({"userId": user_id}, {"$set": profile_update}, upsert=True)

    # Create default tracked lifts based on goal (idempotent — skips if already exists)
    try:
        _intake_lifts = {}
        try:
            _intake_lifts = {k: v for k, v in (intake.lifts.model_dump() if intake.lifts else {}).items() if v}
        except Exception:
            _intake_lifts = {}
        await _create_default_tracked_lifts(user_id, intake.goal or "strength", db, base_prs=_intake_lifts)
    except Exception as _tl_err:
        logger.warning(f"[INTAKE] Could not create default tracked lifts: {_tl_err}")

    # Log initial program change
    _prog_store["changes"].append(ProgramChange(
        changeId=_prog_id(), userId=user_id,
        triggerType=ChangeTrigger.USER_REQUEST,
        scope=ChangeScope.YEAR,
        oldValue="No program",
        newValue=plan.planName,
        explanation=(
            f"Generated {plan.planName} (RAG-enhanced) — "
            f"{intake.goal} goal, {intake.experience} level, "
            f"{intake.frequency} days/week."
        ),
    ))

    # Seed coach memory facts
    for inj in (intake.injuries or []):
        if inj and inj.lower() not in ("none", ""):
            _prog_store["memory_facts"].append(CoachMemoryFact(
                factId=_prog_id(), userId=user_id,
                factType="injury", factValue=inj,
                source="onboarding", confirmed=True,
            ))

    return {
        "success": True,
        "profile": profile.model_dump(),
        "plan": plan.model_dump(),
        "rag_enhanced": rag_enhanced,
    }


# ─── Task 5: Weekly Auto-Review ────────────────────────────────────────────────

@api_router.get("/weekly-review")
async def get_weekly_review(userId: str = Depends(get_current_user)):
    """
    Return a weekly AI coaching review, cached once per training week (Mon-Sun).
    Cache key uses weekStart (YYYY-MM-DD) so it invalidates on new week even
    if currentWeek profile integer hasn't updated yet.
    Stored in db.weekly_reviews.
    """
    from datetime import timedelta

    profile_doc = await db.profile.find_one({"userId": userId})
    current_week = int(profile_doc.get("currentWeek", 1)) if profile_doc else 1

    # Tracker-mode accounts have no program week to review.
    if ((profile_doc or {}).get("training_mode") or "program") == "free":
        return {"hasReview": False, "reason": "tracker_mode"}

    # ── Calculate this week's Mon-Sun date range (local time) ─────────────────
    now = datetime.now()
    day_of_week = now.weekday()  # 0=Mon, 6=Sun
    monday = now - timedelta(days=day_of_week)
    monday = monday.replace(hour=0, minute=0, second=0, microsecond=0)
    sunday = monday + timedelta(days=6)
    week_start = monday.strftime("%Y-%m-%d")
    week_end   = sunday.strftime("%Y-%m-%d")
    today_str  = now.strftime("%Y-%m-%d")

    # Previous week date range
    prev_monday = monday - timedelta(days=7)
    prev_sunday = monday - timedelta(days=1)
    prev_week_start = prev_monday.strftime("%Y-%m-%d")
    prev_week_end   = prev_sunday.strftime("%Y-%m-%d")

    # ── Cache check — keyed by weekStart date ─────────────────────────────────
    existing = await db.weekly_reviews.find_one({"userId": userId, "weekStart": week_start})
    if existing:
        # A review cached before the week-0 exclusion (Dec 18) can carry
        # tracker-inflated session counts. Recount cheaply; on mismatch drop
        # the cache and regenerate (which may now return no_training).
        _dates = await db.log.distinct("date", {
            **_user_or_orphan(userId),
            "date": {"$gte": week_start, "$lte": week_end},
            "week": {"$ne": 0}, "completed": {"$ne": "no"},
        })
        _actual = len([d for d in _dates if d])
        _cached_done = int(((existing.get("stats") or {}).get("sessionsCompleted")) or 0)
        if _actual != _cached_done:
            await db.weekly_reviews.delete_one({"userId": userId, "weekStart": week_start})
            existing = None
    if existing:
        existing.pop("_id", None)
        return {
            "hasReview": True,
            "cached": True,
            **{k: existing.get(k) for k in ("week", "weekStart", "generatedAt", "summary", "highlights", "concerns", "nextWeekFocus", "stats")},
        }

    # ── Gather data ────────────────────────────────────────────────────────────
    week_ago = (now - timedelta(days=7)).strftime("%Y-%m-%d")

    session_ratings = await db.session_ratings.find(
        {"userId": userId}
    ).sort("createdAt", -1).limit(10).to_list(10)

    pain_docs = await db.pain_reports.find({
        "userId": userId, "date": {"$gte": week_ago},
    }).to_list(30)

    # Use date-range query to match Home/Schedule page data source. Week-0
    # (tracker) logs and unlogged prescriptions never earn program credit.
    log_docs = await db.log.find(
        {**_user_or_orphan(userId), "date": {"$gte": week_start, "$lte": week_end},
         "week": {"$ne": 0}, "completed": {"$ne": "no"}}
    ).to_list(500)

    # Nothing trained this week means nothing to recap — a brand-new account
    # must not see "Week 1 recap ready, 0/4 sessions".
    if not log_docs:
        return {"hasReview": False, "reason": "no_training_this_week"}

    # Stats — planned counts the actual scheduled days this calendar week
    # (preferred days on/after the program start), matching the Schedule tab.
    sessions_planned = _planned_sessions_between(profile_doc, week_start, week_end)
    session_dates = set(d.get("date") for d in log_docs if d.get("date"))
    sessions_completed = len(session_dates)

    week_ratings = [r for r in session_ratings if r.get("week") == current_week]
    avg_rpe = (
        sum(r.get("rpe", 0) for r in week_ratings) / len(week_ratings)
        if week_ratings else 0.0
    )

    pain_count = len(pain_docs)
    pain_regions = list(set(d.get("bodyRegion") for d in pain_docs if d.get("bodyRegion")))

    # PR detection (e1rm improvement vs prev week) — uses date ranges
    prev_logs = await db.log.find(
        {**_user_or_orphan(userId), "date": {"$gte": prev_week_start, "$lte": prev_week_end}}
    ).to_list(500)
    this_best: dict = {}
    for d in log_docs:
        ex = d.get("exercise", "")
        e1rm = float(d.get("e1rm", 0) or 0)
        if ex and e1rm > this_best.get(ex, 0):
            this_best[ex] = e1rm
    prev_best: dict = {}
    for d in prev_logs:
        ex = d.get("exercise", "")
        e1rm = float(d.get("e1rm", 0) or 0)
        if ex and e1rm > prev_best.get(ex, 0):
            prev_best[ex] = e1rm
    pr_count = sum(
        1 for ex, val in this_best.items()
        if val > prev_best.get(ex, 0) and val > 0
    )

    stats = {
        "sessionsCompleted": sessions_completed,
        "sessionsPlanned": sessions_planned,
        "avgRPE": round(avg_rpe, 1),
        "prsHit": pr_count,
        "painReports": pain_count,
    }

    # ── Fallback review (no AI needed) ────────────────────────────────────────
    def _fallback_review() -> dict:
        highlights = []
        concerns = []
        completion_pct = round(sessions_completed / max(sessions_planned, 1) * 100)

        if sessions_completed >= sessions_planned:
            highlights.append(f"Full attendance — {sessions_completed}/{sessions_planned} sessions completed")
        elif sessions_completed > 0:
            highlights.append(f"{sessions_completed}/{sessions_planned} sessions logged")
        if pr_count > 0:
            highlights.append(f"{pr_count} new e1RM PRs this week")
        if pain_count == 0 and sessions_completed > 0:
            highlights.append("Zero pain reports — clean week")

        if avg_rpe >= 8.5:
            concerns.append(f"Average RPE {avg_rpe:.1f}/10 is high — prioritise recovery")
        if pain_count >= 4:
            concerns.append(f"{pain_count} pain reports in 7 days — monitor closely")
        if sessions_completed < sessions_planned * 0.6 and sessions_planned > 0:
            concerns.append(f"Attendance at {completion_pct}% — log sessions consistently")

        if avg_rpe >= 8.5:
            next_focus = "Recovery is the priority. Lower loads 10%, extend warm-ups."
        elif avg_rpe <= 6.0 and avg_rpe > 0:
            next_focus = "RPE headroom available — push intensity next week."
        else:
            next_focus = "Continue progressive overload with full intent."

        summary = f"Week {current_week} — {completion_pct}% attendance" + (
            f", avg RPE {avg_rpe:.1f}/10" if avg_rpe > 0 else ""
        ) + "."

        return {
            "summary": summary,
            "highlights": highlights or ["Complete more sessions to unlock insights"],
            "concerns": concerns,
            "nextWeekFocus": next_focus,
        }

    # ── AI-generated review ────────────────────────────────────────────────────
    review_data: dict = {}
    from routers.billing import allow_background_ai as _allow_bg_ai
    if _openai_client and await _allow_bg_ai(db, userId):
        try:
            context_lines = [
                f"Week {current_week} summary ({week_start} → {week_end}):",
                f"- Sessions: {sessions_completed}/{sessions_planned} completed",
                f"- Avg RPE: {avg_rpe:.1f}/10" if avg_rpe > 0 else "- No RPE data yet",
                f"- PRs logged: {pr_count}",
                f"- Pain reports: {pain_count}" + (f" ({', '.join(pain_regions)})" if pain_regions else ""),
            ]
            if week_ratings:
                context_lines.append("Session RPEs: " + ", ".join(
                    f"{r.get('sessionType','?')} {r.get('rpe','?')}" for r in week_ratings[:4]
                ))
            context = "\n".join(context_lines)

            ai_prompt = f"""{context}

Write a weekly review as JSON (no markdown):
{{
  "summary": "2-3 sentences: what happened this week and overall quality",
  "highlights": ["specific achievement 1", "specific achievement 2"],
  "concerns": ["specific concern if any (omit if none)"],
  "nextWeekFocus": "1-2 concrete action items for next training week"
}}"""

            raw = await _claude_complete(
                feature="weekly_review", log_user_id=userId, light=True,
                system="You are an expert strength coach writing weekly training reviews. Be specific, data-driven, and use a direct coaching voice. Return ONLY valid JSON.",
                user_text=ai_prompt,
                max_tokens=1500,
            )
            j = re.search(r'\{.*\}', raw, re.DOTALL)
            if j:
                review_data = json.loads(j.group())
                logger.info(f"[WeeklyReview] AI review generated for user {userId} week {current_week}")
        except Exception as e:
            logger.warning(f"[WeeklyReview] AI failed: {e} — using fallback")

    if not review_data:
        review_data = _fallback_review()

    # ── Cache in MongoDB — keyed by weekStart date ─────────────────────────────
    # Ensure highlights are never empty (fallback for AI returning empty array)
    if not review_data.get("highlights"):
        review_data["highlights"] = ["Complete more sessions this week to unlock insights"]
    doc = {
        "userId": userId,
        "week": current_week,
        "weekStart": week_start,  # New cache key — survives week roll-over
        "generatedAt": today_str,
        "stats": stats,
        "createdAt": datetime.now(timezone.utc),
        **review_data,
    }
    await db.weekly_reviews.insert_one(doc)
    logger.info(f"[WeeklyReview] Cached week {current_week} review for user {userId} (weekStart={week_start})")

    return {
        "hasReview": True,
        "cached": False,
        "week": current_week,
        "weekStart": week_start,
        "generatedAt": today_str,
        "stats": stats,
        **review_data,
    }


# ─── Task 6: Automatic Load & Volume Adjustment ────────────────────────────────

@api_router.post("/plan/auto-adjust")
async def auto_adjust_plan(userId: str = Depends(get_current_user)):
    """
    Analyse recent RPE trends and automatically adjust upcoming loads.
    - avg RPE >= 8.5  → reduce loads 10% for recovery
    - avg RPE >= 8.0  → reduce loads 5%
    - avg RPE <= 6.0  → increase loads 5% (room to push)
    - 5+ pain reports in 2 weeks → additional reduction cap
    Always persists via _save_plan_to_db().
    """
    from datetime import timedelta

    recent_ratings = await db.session_ratings.find(
        {"userId": userId}
    ).sort("createdAt", -1).limit(5).to_list(5)

    if len(recent_ratings) < 2:
        return {"adjusted": False, "reason": "Not enough session data (need at least 2 sessions)"}

    avg_rpe = sum(r.get("rpe", 7) for r in recent_ratings) / len(recent_ratings)

    if avg_rpe >= 8.5:
        factor, direction, note = 0.90, "reduce", f"Avg RPE {avg_rpe:.1f}/10 — loads reduced 10% for recovery"
    elif avg_rpe >= 8.0:
        factor, direction, note = 0.95, "reduce", f"Avg RPE {avg_rpe:.1f}/10 — loads reduced 5%"
    elif avg_rpe <= 6.0:
        factor, direction, note = 1.05, "increase", f"Avg RPE {avg_rpe:.1f}/10 — loads increased 5% (RPE headroom)"
    else:
        return {
            "adjusted": False,
            "reason": f"RPE {avg_rpe:.1f}/10 is optimal — no adjustment needed",
            "avgRPE": round(avg_rpe, 1),
        }

    # Pain data: extra reduction cap
    two_weeks_ago = (datetime.now(timezone.utc) - timedelta(days=14)).strftime("%Y-%m-%d")
    pain_docs = await db.pain_reports.find({
        "userId": userId, "date": {"$gte": two_weeks_ago},
    }).to_list(30)
    if len(pain_docs) >= 5:
        factor = min(factor, 0.90)
        direction = "reduce"
        note += f"; {len(pain_docs)} pain reports → extra caution"

    # Load plan into memory
    plan_available = await _ensure_plan_loaded(userId)
    if not plan_available:
        return {"adjusted": False, "reason": "No plan found — complete onboarding first"}

    plan = _prog_store["plans"].get(userId)
    if not plan:
        return {"adjusted": False, "reason": "Plan not in memory"}

    profile_doc = await db.profile.find_one({"userId": userId})
    current_week = int(profile_doc.get("currentWeek", 1)) if profile_doc else 1

    sets_adjusted = 0
    changes: list = []

    for phase in plan.phases:
        for block in phase.blocks:
            for week in block.weeks:
                if not (current_week <= week.weekNumber <= current_week + 2):
                    continue  # Only adjust current + next 2 weeks
                for session in week.sessions:
                    for ex in session.exercises:
                        cat_str = str(ex.category).lower()
                        if cat_str not in ("main", "supplemental"):
                            continue
                        for ts in ex.targetSets:
                            if ts.setType not in ("work", "ramp"):
                                continue
                            load_str = (ts.targetLoad or "").strip()
                            numeric = re.sub(r'[^0-9.]', '', load_str)
                            if not numeric or float(numeric) <= 0:
                                continue
                            old_load = float(numeric)
                            new_load = round(old_load * factor / 5) * 5
                            if new_load != round(old_load / 5) * 5:
                                ts.targetLoad = str(int(new_load))
                                sets_adjusted += 1
                    if sets_adjusted > 0 and not any(
                        c["exercise"] == ex.name and c["week"] == week.weekNumber
                        for c in changes
                    ):
                        changes.append({
                            "exercise": ex.name,
                            "session": str(session.sessionType),
                            "week": week.weekNumber,
                            "direction": direction,
                        })

    if sets_adjusted > 0:
        await _save_plan_to_db(plan, userId)
        # Log adjustment
        now = datetime.now(timezone.utc)
        await db.substitutions.insert_one({
            "userId": userId,
            "timestamp": now,
            "date": now.strftime("%Y-%m-%d"),
            "week": current_week,
            "day": "Auto-Adjustment",
            "sessionType": "Multiple Sessions",
            "originalExercise": f"Target loads (avg RPE {avg_rpe:.1f})",
            "replacementExercise": f"Loads {direction}d {abs(1 - factor) * 100:.0f}%",
            "reason": note,
        })
        logger.info(f"[AutoAdjust] User {userId}: {sets_adjusted} sets {direction}d (RPE {avg_rpe:.1f})")

    return {
        "adjusted": sets_adjusted > 0,
        "direction": direction if sets_adjusted > 0 else "none",
        "setsAdjusted": sets_adjusted,
        "avgRPE": round(avg_rpe, 1),
        "factor": factor,
        "note": note,
        "changes": changes[:10],
    }


@api_router.post("/plan/autoregulate")
async def autoregulate_session(body: dict, userId: str = Depends(get_current_user)):
    """
    Mid-session RPE feedback — real-time load suggestion after each set.
    Returns: suggestion (reduce/increase/maintain) + coaching message + suggested load.
    """
    current_rpe = float(body.get("currentRPE", 7.0))
    target_rpe = float(body.get("targetRPE", 7.5))
    current_load = float(body.get("currentLoad", 0) or 0)
    diff = current_rpe - target_rpe
    new_load = None

    if diff >= 2.0:
        suggestion = "reduce"
        pct = 15 if diff >= 2.5 else 10
        new_load = round(current_load * (1 - pct / 100) / 5) * 5 if current_load > 0 else None
        load_msg = f" Drop to ~{new_load} lbs next set ({pct}% less)." if new_load else f" Reduce by {pct}%."
        message = f"RPE {int(current_rpe)}/10 — that was heavy.{load_msg}"
    elif diff >= 1.0:
        suggestion = "reduce"
        new_load = round(current_load * 0.95 / 5) * 5 if current_load > 0 else None
        load_msg = f" Try {new_load} lbs next set." if new_load else " Reduce slightly."
        message = f"RPE {int(current_rpe)}/10 slightly high.{load_msg}"
    elif diff <= -2.0:
        suggestion = "increase"
        new_load = round(current_load * 1.10 / 5) * 5 if current_load > 0 else None
        load_msg = f" Add {new_load} lbs next set." if new_load else " Add 10–15 lbs."
        message = f"RPE {int(current_rpe)}/10 — plenty in the tank.{load_msg}"
    elif diff <= -1.0:
        suggestion = "increase"
        new_load = round(current_load * 1.05 / 5) * 5 if current_load > 0 else None
        load_msg = f" Try {new_load} lbs next set." if new_load else " Add 5 lbs."
        message = f"RPE {int(current_rpe)}/10 — room to push.{load_msg}"
    else:
        suggestion = "maintain"
        message = f"RPE {int(current_rpe)}/10 — right in the zone. Stay at current load."

    return {
        "suggestion": suggestion,
        "message": message,
        "currentRPE": current_rpe,
        "targetRPE": target_rpe,
        "suggestedLoad": new_load,
    }


# ─── Task 7: Deload Detection ──────────────────────────────────────────────────

@api_router.get("/deload/check")
async def check_deload_needed(userId: str = Depends(get_current_user)):
    """
    Analyse training signals to detect if a deload week is needed.
    Scoring: RPE fatigue + pain frequency + session completion rate.
    Logs recommendation to db.deload_history when score >= 4.
    Conflict priority: injury safety > deload > all else.
    """
    from datetime import timedelta

    profile_doc = await db.profile.find_one({"userId": userId})
    current_week = int(profile_doc.get("currentWeek", 1)) if profile_doc else 1
    now = datetime.now(timezone.utc)
    two_weeks_ago = (now - timedelta(weeks=2)).strftime("%Y-%m-%d")
    three_weeks_ago = (now - timedelta(weeks=3)).strftime("%Y-%m-%d")

    # Recent RPE (last 5 sessions)
    recent_ratings = await db.session_ratings.find(
        {"userId": userId}
    ).sort("createdAt", -1).limit(5).to_list(5)
    avg_rpe = sum(r.get("rpe", 7) for r in recent_ratings) / len(recent_ratings) if recent_ratings else 7.0

    # Pain frequency (last 2 weeks)
    pain_docs = await db.pain_reports.find({
        "userId": userId, "date": {"$gte": two_weeks_ago},
    }).to_list(50)
    pain_count = len(pain_docs)
    flagged_regions = list({
        d.get("bodyRegion") for d in pain_docs
        if d.get("flagged") and d.get("bodyRegion")
    })

    # Session completion rate (last 3 weeks)
    log_docs = await db.log.find({
        "userId": userId, "date": {"$gte": three_weeks_ago},
    }).to_list(500)
    sessions_completed = len({d.get("date") for d in log_docs if d.get("date")})
    expected = int(profile_doc.get("trainingDaysCount", 4)) * 3 if profile_doc else 12
    completion_rate = sessions_completed / expected if expected > 0 else 1.0

    # Scoring
    deload_score = 0
    signals: list = []

    if avg_rpe >= 9.0:
        deload_score += 3
        signals.append(f"Avg RPE {avg_rpe:.1f}/10 — near-maximal fatigue sustained")
    elif avg_rpe >= 8.5:
        deload_score += 2
        signals.append(f"Avg RPE {avg_rpe:.1f}/10 — high systemic fatigue")

    if pain_count >= 7:
        deload_score += 3
        signals.append(f"{pain_count} pain reports in 2 weeks — injury risk elevated")
    elif pain_count >= 4:
        deload_score += 2
        signals.append(f"{pain_count} pain reports in 2 weeks — accumulating")

    if flagged_regions:
        deload_score += 2
        signals.append(f"Recurring pain in: {', '.join(flagged_regions)}")

    if completion_rate < 0.60:
        deload_score += 2
        signals.append(f"Completion {round(completion_rate * 100)}% — possible overreaching or fatigue")

    # Scheduled deload weeks (every 4th week per block)
    SCHEDULED_DELOAD_WEEKS = {4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52}
    if current_week in SCHEDULED_DELOAD_WEEKS:
        deload_score += 2
        signals.append(f"Week {current_week} is a scheduled deload week in the programme")

    # Verdict
    if deload_score >= 4:
        urgency = "immediate"
        recommended = True
        message = "Recovery week recommended immediately. Clear signs of systemic overreaching."
    elif deload_score >= 2:
        urgency = "soon"
        recommended = False
        message = f"Fatigue building (score {deload_score}/12). Consider a recovery week within 1–2 weeks."
    else:
        urgency = "none"
        recommended = False
        message = f"No deload needed. Training fatigue is well managed (score {deload_score}/12)."

    # Log when deload is recommended (prevent duplicate entries per week)
    if recommended:
        exists = await db.deload_history.find_one({"userId": userId, "week": current_week})
        if not exists:
            await db.deload_history.insert_one({
                "userId": userId,
                "week": current_week,
                "triggeredAt": now,
                "date": now.strftime("%Y-%m-%d"),
                "deloadScore": deload_score,
                "signals": signals,
                "avgRPE": round(avg_rpe, 1),
                "painCount": pain_count,
                "completionRate": round(completion_rate, 2),
                "urgency": urgency,
            })
            logger.info(f"[Deload] User {userId}: deload logged — score={deload_score}, RPE={avg_rpe:.1f}")

    return {
        "deloadRecommended": recommended,
        "urgency": urgency,
        "deloadScore": deload_score,
        "signals": signals,
        "message": message,
        "stats": {
            "avgRPE": round(avg_rpe, 1),
            "painReports": pain_count,
            "completionRate": round(completion_rate * 100),
            "currentWeek": current_week,
        },
    }


# ─── Task 11: Personalized Warm-Up ────────────────────────────────────────────

async def _personalized_warmup_payload(userId: str) -> dict:
    """Build the personalized warm-up for today's session.
    Tailored to: session focus (upper/lower), injury flags, and readiness score.
    Shared by GET /warmup/today and the coach context builder so the coach
    sees the same warm-up the Today screen shows."""
    profile_doc = await db.profile.find_one({"userId": userId})
    injuries = profile_doc.get("injuryFlags", []) if profile_doc else []

    today_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    readiness_doc = await db.readiness_checks.find_one({"userId": userId, "date": today_str})
    readiness_score = float(readiness_doc.get("totalScore", 5.0)) if readiness_doc else 5.0

    # Shared warm-up templates + session classifier (services/warmup_cooldown.py)
    # — the same source the plan migration and document import use.
    from services.warmup_cooldown import classify_session, WARMUP_TEMPLATES

    # Determine session focus
    today_day = datetime.now().weekday() + 1  # 1=Mon … 7=Sun
    CALENDAR = {1: "lower", 2: "upper", 4: "lower", 5: "upper"}
    session_focus = CALENDAR.get(today_day, "upper")

    # Override with the actual plan session type if available — scoped to the
    # CURRENT week only. The old walk let the last dayNumber match anywhere in
    # the whole plan decide today's focus.
    plan_available = await _ensure_plan_loaded(userId)
    if plan_available:
        plan = _prog_store["plans"].get(userId)
        if plan:
            _plan_start = getattr(plan, "planStartDate", None) or getattr(plan, "startDate", None) or ""
            _current_week_num = _calculate_current_week(str(_plan_start)) if _plan_start else 1
            for phase in plan.phases:
                for block in phase.blocks:
                    for week in block.weeks:
                        if week.weekNumber != _current_week_num:
                            continue
                        for session in week.sessions:
                            if session.dayNumber == today_day:
                                session_focus = classify_session(str(session.sessionType or ""))

    # Injury flags
    inj_lower = any(
        any(k in inj.lower() for k in ["knee", "hip", "lower back", "lumbar", "si joint", "hamstring", "quad"])
        for inj in injuries
    )
    inj_upper = any(
        any(k in inj.lower() for k in ["shoulder", "elbow", "wrist", "rotator", "bicep", "pec"])
        for inj in injuries
    )
    extended = readiness_score < 3.5

    # Base steps come from the shared per-session-type templates; a copy is
    # taken so the injury/readiness inserts below never mutate the module lists.
    steps = list(WARMUP_TEMPLATES.get(session_focus) or WARMUP_TEMPLATES.get("upper") or [])

    if session_focus == "lower":
        if extended:
            steps += ["Cossack squat — 5 per side (mobility)", "Glute bridge — 15 reps (hip activation)"]
        if inj_lower:
            if any("knee" in i.lower() for i in injuries):
                steps.insert(2, "Terminal knee extensions (band) — 20 reps per leg")
            if any(k in i.lower() for i in injuries for k in ["si", "hip"]):
                steps.insert(2, "Dead bug — 8 per side (core / SI stability)")
                steps.append("Clamshell (band) — 20 per side")
            if any(k in i.lower() for i in injuries for k in ["back", "lumbar"]):
                steps.insert(1, "Cat-cow — 10 reps (lumbar mobility)")
                steps.insert(2, "McGill bird-dog — 6 per side")
        _finisher = "Empty bar squat — 2 × 10 (groove the pattern)"
        if _finisher not in steps:
            steps.append(_finisher)
        duration = "10–15 min" if extended else "8–12 min"
        title = "Lower Body Warm-Up"
    elif session_focus == "upper":
        if extended:
            steps += ["Wrist circles — 10 each direction", "Scapular push-ups — 10 reps"]
        if inj_upper:
            if any(k in i.lower() for i in injuries for k in ["shoulder", "rotator"]):
                steps.insert(1, "External rotation (band) — 20 per arm")
                steps.insert(2, "Internal rotation (band) — 20 per arm")
            if any("elbow" in i.lower() for i in injuries):
                steps.insert(0, "Forearm flexor stretch — 30s per arm")
                steps.insert(1, "Forearm extensor stretch — 30s per arm")
        _finisher = "Empty bar press — 2 × 10 slow tempo (groove the press)"
        if _finisher not in steps:
            steps.append(_finisher)
        duration = "8–12 min" if extended else "6–10 min"
        title = "Upper Body Warm-Up"
    else:
        # Conditioning / event / full-body days: template steps plus injury
        # additions, no barbell-specific finisher.
        if inj_lower:
            if any("knee" in i.lower() for i in injuries):
                steps.append("Terminal knee extensions (band) — 20 reps per leg")
            if any(k in i.lower() for i in injuries for k in ["si", "hip"]):
                steps.append("Dead bug — 8 per side (core / SI stability)")
            if any(k in i.lower() for i in injuries for k in ["back", "lumbar"]):
                steps.append("Cat-cow — 10 reps (lumbar mobility)")
        if inj_upper:
            if any(k in i.lower() for i in injuries for k in ["shoulder", "rotator"]):
                steps.append("External rotation (band) — 20 per arm")
        duration = "10–15 min" if extended else "8–12 min"
        title = {
            "gpp":   "Conditioning Warm-Up",
            "event": "Event Day Warm-Up",
        }.get(session_focus, "Full Body Warm-Up")

    readiness_note = ""
    if readiness_score < 2.5:
        readiness_note = "Low readiness today — take your time, extend rest between warm-up sets."
    elif readiness_score < 3.5:
        readiness_note = "Moderate readiness — thorough warm-up is key. Don't rush this."

    return {
        "title": title,
        "sessionFocus": session_focus,
        "duration": duration,
        "steps": steps,
        "stepCount": len(steps),
        "readinessScore": readiness_score,
        "readinessNote": readiness_note,
        "hasInjuryModifications": inj_lower or inj_upper,
        "extended": extended,
    }


@api_router.get("/warmup/today")
async def get_personalized_warmup(userId: str = Depends(get_current_user)):
    """Return a personalized warm-up for today's session."""
    return await _personalized_warmup_payload(userId)


# ═══════════════════════════════════════════════════════════════════════════════
# PHASE 2 — BATCH 3  Advanced Coaching Features
# ═══════════════════════════════════════════════════════════════════════════════

# ─── Task 8: Rehab Progression Tracking ───────────────────────────────────────

@api_router.post("/rehab/start")
async def start_rehab_protocol(body: dict, userId: str = Depends(get_current_user)):
    """
    Start a 4-phase rehab protocol for a given injury type.
    Uses static curated protocols + optional RAG enhancement.
    Persists active rehab record to db.rehab_protocols.
    """
    from services.rehab_protocols import resolve_injury_key, get_protocol, get_phase

    injury_input = body.get("injuryType", "").strip()
    if not injury_input:
        raise HTTPException(status_code=400, detail="injuryType is required")

    injury_key = resolve_injury_key(injury_input)
    phases = get_protocol(injury_key)
    phase_1 = phases[0]

    now = datetime.now(timezone.utc)

    # Deactivate any existing active rehab for this user+injury
    await db.rehab_protocols.update_many(
        {"userId": userId, "injuryKey": injury_key, "status": "active"},
        {"$set": {"status": "superseded", "updatedAt": now}},
    )

    # RAG enhancement for Phase 1 exercises
    rag_additions: list = []
    if _openai_client and _supabase_client:
        try:
            from services.rag_plan_generator import _query_rag
            passages = await _query_rag(
                f"evidence-based acute phase rehabilitation exercises {injury_key} injury",
                _openai_client, _supabase_client, count=3,
            )
            if passages:
                context = "\n\n".join(p.get('content', '')[:300] for p in passages[:3])
                from services.claude_client import claude_complete as _cc2
                raw = await _cc2(
                    system="You are a sports physiotherapist. Return only valid JSON, no markdown.",
                    user_text=(
                        f"Based on this research:\n{context}\n\n"
                        f"Suggest 1-2 additional exercises for acute phase {injury_key} rehab.\n"
                        "Return JSON: {\"additions\": [{\"name\": \"...\", \"prescription\": \"...\", \"notes\": \"...\"}]}"
                    ),
                    max_tokens=500,
                )
                jm = re.search(r'\{.*\}', raw, re.DOTALL)
                if jm:
                    parsed = json.loads(jm.group())
                    for a in (parsed.get("additions") or []):
                        a["level"] = "light"
                        a["is_rag"] = True
                        rag_additions.append(a)
        except Exception as e:
            logger.warning(f"[Rehab] RAG enhancement failed: {e}")

    doc = {
        "userId": userId,
        "injuryInput": injury_input,
        "injuryKey": injury_key,
        "currentPhase": 1,
        "phaseName": phase_1["name"],
        "status": "active",
        "startDate": now.strftime("%Y-%m-%d"),
        "phaseStartDate": now.strftime("%Y-%m-%d"),
        "cleanSessionCount": 0,
        "sessionsRequired": phase_1["sessions_required"],
        "readyToAdvance": False,
        "ragEnhancements": rag_additions,
        "createdAt": now,
        "updatedAt": now,
    }
    result = await db.rehab_protocols.insert_one(doc)
    doc["_id"] = str(result.inserted_id)

    logger.info(f"[Rehab] User {userId}: started {injury_key} rehab (Phase 1)")

    return {
        "success": True,
        "protocolId": str(result.inserted_id),
        "injuryKey": injury_key,
        "injuryInput": injury_input,
        "currentPhase": 1,
        "phaseName": phase_1["name"],
        "goal": phase_1["goal"],
        "criteriaToAdvance": phase_1["criteria_to_advance"],
        "durationLabel": phase_1["duration_label"],
        "sessionsRequired": phase_1["sessions_required"],
        "ragEnhanced": len(rag_additions) > 0,
    }


@api_router.get("/rehab/status")
async def get_rehab_status(userId: str = Depends(get_current_user)):
    """
    Get current active rehab protocol status, progression info, and phase exercises.
    """
    from services.rehab_protocols import get_protocol, get_phase

    active = await db.rehab_protocols.find_one(
        {"userId": userId, "status": "active"},
        sort=[("createdAt", -1)],
    )
    if not active:
        return {"hasActiveRehab": False}

    injury_key = active["injuryKey"]
    current_phase = active["currentPhase"]
    phases = get_protocol(injury_key)
    phase_data = get_phase(injury_key, current_phase)

    # Combine static exercises with RAG enhancements
    exercises = list(phase_data["exercises"])
    for rag_ex in (active.get("ragEnhancements") or []):
        exercises.append(rag_ex)

    # Recent clean session count
    clean_count = active.get("cleanSessionCount", 0)
    sessions_required = phase_data["sessions_required"]
    ready = active.get("readyToAdvance", False)
    is_final_phase = current_phase >= 4

    return {
        "hasActiveRehab": True,
        "protocolId": str(active["_id"]),
        "injuryKey": injury_key,
        "injuryInput": active.get("injuryInput", injury_key),
        "currentPhase": current_phase,
        "phaseName": phase_data["name"],
        "durationLabel": phase_data["duration_label"],
        "goal": phase_data["goal"],
        "criteriaToAdvance": phase_data["criteria_to_advance"],
        "exercises": exercises,
        "cleanSessions": clean_count,
        "sessionsRequired": sessions_required if not is_final_phase else None,
        "readyToAdvance": ready and not is_final_phase,
        "isFinalPhase": is_final_phase,
        "startDate": active.get("startDate"),
        "phaseStartDate": active.get("phaseStartDate"),
        "totalPhases": len(phases),
    }


@api_router.get("/rehab/exercises")
async def get_rehab_exercises(userId: str = Depends(get_current_user)):
    """
    Return the loggable exercises for the current rehab phase.
    These appear in the Log tab exercise picker with a rehab badge.
    """
    from services.rehab_protocols import get_phase

    active = await db.rehab_protocols.find_one(
        {"userId": userId, "status": "active"},
        sort=[("createdAt", -1)],
    )
    if not active:
        return {"hasActiveRehab": False, "exercises": []}

    injury_key = active["injuryKey"]
    current_phase = active["currentPhase"]
    phase_data = get_phase(injury_key, current_phase)

    exercises = list(phase_data["exercises"])
    for rag_ex in (active.get("ragEnhancements") or []):
        exercises.append(rag_ex)

    return {
        "hasActiveRehab": True,
        "injuryKey": injury_key,
        "injuryInput": active.get("injuryInput", injury_key),
        "currentPhase": current_phase,
        "phaseName": phase_data["name"],
        "exercises": exercises,
    }


@api_router.post("/rehab/log")
async def log_rehab_exercise(body: dict, userId: str = Depends(get_current_user)):
    """
    Log a rehab exercise session. Tracks clean sessions for auto-progression.
    A 'clean session' = pain <= 1 on all sets AND all prescribed sets completed.
    After 3 (or more) consecutive clean sessions → mark readyToAdvance=True.
    """
    exercise_name = body.get("exerciseName", "")
    sets_completed = int(body.get("setsCompleted", 0))
    reps_completed = str(body.get("repsCompleted", ""))
    pain_level = int(body.get("painLevel", 0))
    notes = body.get("notes", "")

    if not exercise_name:
        raise HTTPException(status_code=400, detail="exerciseName is required")

    active = await db.rehab_protocols.find_one(
        {"userId": userId, "status": "active"},
        sort=[("createdAt", -1)],
    )
    if not active:
        return {"success": False, "reason": "No active rehab protocol"}

    now = datetime.now(timezone.utc)
    today_str = now.strftime("%Y-%m-%d")

    # Save log entry
    log_entry = {
        "userId": userId,
        "protocolId": str(active["_id"]),
        "injuryKey": active["injuryKey"],
        "phase": active["currentPhase"],
        "exerciseName": exercise_name,
        "date": today_str,
        "setsCompleted": sets_completed,
        "repsCompleted": reps_completed,
        "painLevel": pain_level,
        "notes": notes,
        "isClean": pain_level <= 1 and sets_completed >= 2,  # ≥2 sets = "completed"
        "createdAt": now,
    }
    await db.rehab_logs.insert_one(log_entry)

    # Count consecutive clean sessions (by date — one session per day)
    # Look at last 7 days of logs for this protocol/phase
    from datetime import timedelta
    week_ago = (now - timedelta(days=14)).strftime("%Y-%m-%d")
    recent_logs = await db.rehab_logs.find({
        "userId": userId,
        "protocolId": str(active["_id"]),
        "phase": active["currentPhase"],
        "date": {"$gte": week_ago},
    }).sort("date", -1).to_list(50)

    # Group by date, get most recent clean day streak
    dates_seen: set = set()
    clean_dates: list = []
    for log in recent_logs:
        d = log.get("date")
        if d and d not in dates_seen:
            dates_seen.add(d)
            clean_dates.append((d, log.get("isClean", False)))

    # Count consecutive clean sessions from most recent
    consecutive_clean = 0
    for _, is_clean in clean_dates:
        if is_clean:
            consecutive_clean += 1
        else:
            break

    sessions_required = active.get("sessionsRequired", 3)
    ready = consecutive_clean >= sessions_required and active["currentPhase"] < 4

    # Update clean session count and readyToAdvance flag
    await db.rehab_protocols.update_one(
        {"_id": active["_id"]},
        {"$set": {
            "cleanSessionCount": consecutive_clean,
            "readyToAdvance": ready,
            "updatedAt": now,
        }},
    )

    logger.info(
        f"[Rehab] User {userId}: logged '{exercise_name}' "
        f"phase={active['currentPhase']} clean={consecutive_clean}/{sessions_required}"
    )

    return {
        "success": True,
        "logged": True,
        "exerciseName": exercise_name,
        "isClean": log_entry["isClean"],
        "cleanSessions": consecutive_clean,
        "sessionsRequired": sessions_required,
        "readyToAdvance": ready,
        "message": (
            "Ready to advance to next phase! 🌟" if ready
            else f"{consecutive_clean}/{sessions_required} clean sessions logged"
        ),
    }


@api_router.post("/rehab/graduate")
async def graduate_rehab_phase(userId: str = Depends(get_current_user)):
    """
    Advance to the next rehab phase. When Phase 4 is reached, mark as 'maintaining'.
    Auto-adds maintenance prehab exercises to the user's warm-up profile.
    """
    from services.rehab_protocols import get_protocol, get_phase

    active = await db.rehab_protocols.find_one(
        {"userId": userId, "status": "active"},
        sort=[("createdAt", -1)],
    )
    if not active:
        raise HTTPException(status_code=404, detail="No active rehab protocol found")

    current_phase = active["currentPhase"]
    if current_phase >= 4:
        # Already in maintenance — mark as graduated
        now = datetime.now(timezone.utc)
        await db.rehab_protocols.update_one(
            {"_id": active["_id"]},
            {"$set": {"status": "graduated", "graduatedAt": now, "updatedAt": now}},
        )
        # Update user profile injury flags as resolved
        injury_key = active["injuryKey"]
        profile_doc = await db.profile.find_one({"userId": userId})
        if profile_doc:
            current_flags = profile_doc.get("injuryFlags", [])
            resolved = [f for f in current_flags
                        if active["injuryInput"].lower() not in f.lower()]
            await db.profile.update_one(
                {"userId": userId},
                {"$set": {"injuryFlags": resolved,
                          "injuryDetails": _reconcile_details_with_flags(resolved, profile_doc.get("injuryDetails")),
                          "updatedAt": now}},
            )
        return {
            "success": True, "graduated": True,
            "message": "Rehabilitation complete! Maintenance prehab has been added to your warm-up.",
        }

    # Advance to next phase
    next_phase = current_phase + 1
    injury_key = active["injuryKey"]
    next_phase_data = get_phase(injury_key, next_phase)
    now = datetime.now(timezone.utc)

    await db.rehab_protocols.update_one(
        {"_id": active["_id"]},
        {"$set": {
            "currentPhase": next_phase,
            "phaseName": next_phase_data["name"],
            "phaseStartDate": now.strftime("%Y-%m-%d"),
            "cleanSessionCount": 0,
            "sessionsRequired": next_phase_data["sessions_required"],
            "readyToAdvance": False,
            "updatedAt": now,
        }},
    )

    logger.info(f"[Rehab] User {userId}: advanced to Phase {next_phase} ({next_phase_data['name']})")

    return {
        "success": True,
        "graduated": False,
        "newPhase": next_phase,
        "phaseName": next_phase_data["name"],
        "goal": next_phase_data["goal"],
        "durationLabel": next_phase_data["duration_label"],
        "criteriaToAdvance": next_phase_data["criteria_to_advance"],
        "exercises": next_phase_data["exercises"],
        "message": f"Advanced to Phase {next_phase}: {next_phase_data['name']}! 💪",
    }


# ─── Task 9: Competition Peaking ───────────────────────────────────────────────

@api_router.post("/competition/set")
async def set_competition_date(body: dict, userId: str = Depends(get_current_user)):
    """
    Set the athlete's competition date. Triggers peaking protocol calculations.
    Stored in db.profile.competitionDate.
    """
    comp_date_str = body.get("competitionDate", "")
    event_name = body.get("eventName", "Competition")

    if not comp_date_str:
        raise HTTPException(status_code=400, detail="competitionDate (YYYY-MM-DD) is required")

    try:
        from datetime import date as _date
        comp_date = _date.fromisoformat(comp_date_str)
        today = datetime.now(timezone.utc).date()
        if comp_date <= today:
            raise HTTPException(status_code=400, detail="competitionDate must be in the future")
        weeks_out = (comp_date - today).days // 7
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid date format. Use YYYY-MM-DD")

    now = datetime.now(timezone.utc)
    await db.profile.update_one(
        {"userId": userId},
        {"$set": {
            "competitionDate": comp_date_str,
            "competitionEventName": event_name,
            "updatedAt": now,
        }},
        upsert=True,
    )

    # Determine peaking phase
    if weeks_out >= 16:
        phase = "base_building"
        phase_label = "Base Building"
        message = f"{weeks_out} weeks out — lock in consistent training. Build the base."
    elif weeks_out >= 12:
        phase = "strength_block"
        phase_label = "Strength Block"
        message = f"{weeks_out} weeks out — strength work begins. Intensity rises."
    elif weeks_out >= 8:
        phase = "peaking"
        phase_label = "Peaking"
        message = f"{weeks_out} weeks out — peak starts. Volume drops, intensity rises."
    elif weeks_out >= 4:
        phase = "taper"
        phase_label = "Taper Phase"
        message = f"{weeks_out} weeks out — taper in effect. Trust the training."
    elif weeks_out >= 1:
        phase = "competition_week"
        phase_label = "Competition Week"
        message = f"Competition week! Openers locked, body ready. Execute."
    else:
        phase = "post_competition"
        phase_label = "Post-Competition"
        message = "Competition day! Go perform."

    logger.info(f"[Competition] User {userId}: set {comp_date_str}, {weeks_out} weeks out")

    return {
        "success": True,
        "hasCompetition": True,
        "competitionDate": comp_date_str,
        "eventName": event_name,
        "weeksOut": weeks_out,
        "phase": phase,
        "phaseLabel": phase_label,
        "message": message,
    }


@api_router.get("/competition/status")
async def get_competition_status(userId: str = Depends(get_current_user)):
    """
    Get competition countdown and peaking protocol details.
    Includes RAG-informed peaking recommendations when available.
    """
    profile_doc = await db.profile.find_one({"userId": userId})
    if not profile_doc or not profile_doc.get("competitionDate"):
        return {"hasCompetition": False}

    comp_date_str = profile_doc["competitionDate"]
    event_name = profile_doc.get("competitionEventName", "Competition")

    try:
        from datetime import date as _date
        comp_date = _date.fromisoformat(comp_date_str)
        today = datetime.now(timezone.utc).date()
        days_out = (comp_date - today).days
        weeks_out = days_out // 7
    except Exception:
        return {"hasCompetition": False}

    if days_out < -7:
        return {"hasCompetition": False}  # Competition passed >1 week ago

    # Determine peaking phase and protocol
    if weeks_out >= 16:
        phase, phase_label, color = "base_building", "Base Building", "#4DCEA6"
        adjustments = [
            "Focus on technical consistency — high bar → competition stance progression",
            "Volume at 85-90% of max — build work capacity",
            "Intensity: 70-82% of 1RM on main lifts",
            "PR attempts at 12+ weeks, not now",
        ]
        banner_urgency = "low"
    elif weeks_out >= 12:
        phase, phase_label, color = "strength_block", "Strength Block", "#5B9CF5"
        adjustments = [
            "Begin intensity progression — heavier singles and triples",
            "Volume reduction: drop to 75-85% max volume",
            "Start dialling in competition commands (down, press, rack)",
            "Address any technical weaknesses now — no time later",
        ]
        banner_urgency = "medium"
    elif weeks_out >= 4:
        phase, phase_label, color = "peaking", "Peaking", "#F5A623"
        adjustments = [
            "Volume cut to 60-70% — quality over quantity",
            "Heavy singles: 90-97% 1RM on main lifts",
            "Lock in opener (90-92% 1RM), second (97%), third attempt (PR)",
            "No new exercises — competition movements only",
        ]
        banner_urgency = "high"
    elif weeks_out >= 1:
        phase, phase_label, color = "taper", "Taper Phase", "#FF9800"
        adjustments = [
            "Volume at 50% — just maintaining neural drive",
            "Last heavy day: 10 days before competition max",
            "Final openers: 5-7 days out at 88-90% 1RM",
            "Sleep 9h+, no new exercises, trust the process",
        ]
        banner_urgency = "urgent"
    elif days_out >= 0:
        phase, phase_label, color = "competition_week", "Competition Week", "#EF5350"
        adjustments = [
            "Openers locked — execute the plan",
            "Body is ready — no more training stimulus needed",
            "Focus: warm-up timing, attempt selection, mental prep",
            "Sleep, eat, hydrate, compete",
        ]
        banner_urgency = "urgent"
    else:
        phase, phase_label, color = "post_competition", "Post-Competition", "#9E9E9E"
        adjustments = ["Rest and recover. Reflect on the meet. Retest in 2-3 weeks."]
        banner_urgency = "low"

    # RAG enhancement for peaking protocols
    rag_tip = ""
    if _openai_client and weeks_out >= 1:
        try:
            from services.rag_plan_generator import _query_rag
            passages = await _query_rag(
                f"powerlifting competition peaking program {weeks_out} weeks out",
                _openai_client, _supabase_client, count=2,
            )
            if passages:
                context = "\n".join(p.get('content', '')[:200] for p in passages[:2])
                from services.claude_client import claude_complete as _cc3
                rag_tip = await _cc3(
                    system="You are an elite powerlifting coach. Be specific and direct. Max 1 sentence.",
                    user_text=(
                        f"Research context:\n{context}\n\n"
                        f"Give ONE specific coaching tip for {weeks_out} weeks out from competition. "
                        "Keep it under 20 words."
                    ),
                    max_tokens=200,
                )
        except Exception as e:
            logger.warning(f"[Competition] RAG tip failed: {e}")

    return {
        "hasCompetition": True,
        "competitionDate": comp_date_str,
        "eventName": event_name,
        "daysOut": days_out,
        "weeksOut": weeks_out,
        "phase": phase,
        "phaseLabel": phase_label,
        "color": color,
        "bannerUrgency": banner_urgency,
        "adjustments": adjustments,
        "ragTip": rag_tip or None,
    }


# ─── Task 10: Exercise Rotation Detection ─────────────────────────────────────

@api_router.get("/rotation/check")
async def check_exercise_rotation(userId: str = Depends(get_current_user)):
    """
    Detect exercises overdue for rotation based on consecutive usage windows.
    Rotation windows: main=8 weeks, supplemental=4 weeks, accessory=3 weeks.
    Returns flagged exercises + RAG-informed replacement suggestions.
    """
    from datetime import timedelta

    ROTATION_WINDOWS = {
        "main": 8,
        "supplemental": 4,
        "accessory": 3,
        "prehab": 12,  # prehab rarely rotated
    }

    # Look at last 12 weeks of logs
    twelve_weeks_ago = (datetime.now(timezone.utc) - timedelta(weeks=12)).strftime("%Y-%m-%d")
    logs = await db.log.find({
        "userId": userId,
        "date": {"$gte": twelve_weeks_ago},
    }).to_list(2000)

    if not logs:
        return {"flagged": [], "message": "No training history found yet"}

    # Count consecutive weeks per exercise
    from collections import defaultdict
    exercise_weeks: dict = defaultdict(set)
    exercise_categories: dict = {}
    for entry in logs:
        ex = entry.get("exercise", "")
        week = entry.get("week")
        cat = (entry.get("category") or "accessory").lower()
        if ex and week:
            exercise_weeks[ex].add(int(week))
            exercise_categories[ex] = cat

    flagged = []
    for ex_name, weeks_used in exercise_weeks.items():
        if not weeks_used:
            continue
        consecutive = len(weeks_used)  # simplification: count distinct weeks
        category = exercise_categories.get(ex_name, "accessory")
        window = ROTATION_WINDOWS.get(category, ROTATION_WINDOWS["accessory"])

        if consecutive >= window:
            flagged.append({
                "exercise": ex_name,
                "category": category,
                "weeksUsed": consecutive,
                "windowWeeks": window,
                "overduByWeeks": consecutive - window,
                "suggestion": None,  # filled by RAG below
            })

    if not flagged:
        return {
            "flagged": [],
            "message": f"All exercises are within rotation windows. Great variety!",
        }

    # RAG suggestions for flagged exercises
    if _openai_client and len(flagged) > 0:
        try:
            ex_list = ", ".join(f["exercise"] for f in flagged[:5])
            profile_doc = await db.profile.find_one({"userId": userId})
            goal = profile_doc.get("goal", "strength") if profile_doc else "strength"
            injuries = ", ".join(profile_doc.get("injuryFlags", []) or []) if profile_doc else "none"

            from services.rag_plan_generator import _query_rag
            passages = await _query_rag(
                f"exercise variation substitution alternatives {goal} training",
                _openai_client, _supabase_client, count=3,
            )
            rag_context = "\n".join(p.get('content', '')[:200] for p in passages[:3]) if passages else ""

            from services.claude_client import claude_complete as _cc4

            prompt = (
                f"Athlete goal: {goal}. Injuries: {injuries}.\n"
                f"Research context:\n{rag_context}\n\n"
                f"These exercises need rotation: {ex_list}\n"
                "For each, suggest one replacement exercise. Return JSON:\n"
                "{\"suggestions\": ["
                "{\"original\": \"exercise\", \"replacement\": \"suggestion\", \"reason\": \"brief reason under 12 words\"}"
                "]}"
            )
            raw = await _cc4(
                system="You are a strength coach. Return only valid JSON, no markdown.",
                user_text=prompt,
                max_tokens=1000,
            )
            jm = re.search(r'\{.*\}', raw, re.DOTALL)
            if jm:
                suggestions = json.loads(jm.group()).get("suggestions", [])
                sug_map = {s["original"].lower(): s for s in suggestions}
                for item in flagged:
                    match = sug_map.get(item["exercise"].lower())
                    if match:
                        item["suggestion"] = {
                            "replacement": match.get("replacement"),
                            "reason": match.get("reason"),
                        }
        except Exception as e:
            logger.warning(f"[Rotation] RAG suggestions failed: {e}")

    # Fill in simple suggestions for exercises without RAG suggestions
    SIMPLE_ROTATIONS = {
        "squat":         "SSB Squat", "bench":         "Floor Press",
        "deadlift":      "Block Pull",  "press":         "Dumbbell Press",
        "row":           "Cable Row",   "pull":          "Lat Pulldown",
    }
    for item in flagged:
        if not item["suggestion"]:
            for key, alt in SIMPLE_ROTATIONS.items():
                if key in item["exercise"].lower():
                    item["suggestion"] = {"replacement": alt, "reason": "Standard rotation pattern"}
                    break
            if not item["suggestion"]:
                item["suggestion"] = {"replacement": f"Variation of {item['exercise']}", "reason": "Prevent adaptation plateau"}

    return {
        "flagged": flagged,
        "count": len(flagged),
        "message": f"{len(flagged)} exercise(s) overdue for rotation",
    }


@api_router.post("/rotation/apply")
async def apply_rotation_suggestions(body: dict, userId: str = Depends(get_current_user)):
    """
    Apply exercise rotation swaps to upcoming sessions in the plan.
    Each swap is applied to future weeks only, not past sessions.
    Always persists via _save_plan_to_db(). Stores snapshot for undo.
    """
    swaps = body.get("swaps", [])  # [{original, replacement, reason}]
    if not swaps:
        raise HTTPException(status_code=400, detail="swaps list is required")

    plan_available = await _ensure_plan_loaded(userId)
    if not plan_available:
        raise HTTPException(status_code=404, detail="No plan found")

    plan = _prog_store["plans"].get(userId)
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not in memory")

    profile_doc = await db.profile.find_one({"userId": userId})
    current_week = int(profile_doc.get("currentWeek", 1)) if profile_doc else 1

    applied = []
    for phase in plan.phases:
        for block in phase.blocks:
            for week in block.weeks:
                if week.weekNumber <= current_week:
                    continue  # Never touch past weeks
                for session in week.sessions:
                    for ex in session.exercises:
                        for swap in swaps:
                            orig_lower = (swap.get("original") or "").lower().strip()
                            if orig_lower and orig_lower in ex.name.lower():
                                # Store snapshot before swap for undo
                                old_name = ex.name
                                ex.adjustedFrom = ex.name
                                ex.name = swap.get("replacement", ex.name)
                                ex.adjustmentReason = f"Rotation: {swap.get('reason', 'Prevent adaptation')}"
                                applied.append({
                                    "original": old_name,
                                    "replacement": ex.name,
                                    "week": week.weekNumber,
                                    "session": str(session.sessionType),
                                })
                                break

    if applied:
        await _save_plan_to_db(plan, userId)
        now = datetime.now(timezone.utc)
        for a in applied[:10]:
            await db.substitutions.insert_one({
                "userId": userId,
                "timestamp": now,
                "date": now.strftime("%Y-%m-%d"),
                "week": a["week"],
                "day": a["session"],
                "sessionType": a["session"],
                "originalExercise": a["original"],
                "replacementExercise": a["replacement"],
                "reason": "Exercise rotation (overdue for change)",
                "changeType": "rotation",
            })
        logger.info(f"[Rotation] User {userId}: applied {len(applied)} swaps")

    return {
        "success": True,
        "swapsApplied": len(applied),
        "applied": applied[:10],
    }


# ─── Task 13: Changelog with Undo ─────────────────────────────────────────────

@api_router.post("/coach/undo/{change_id}")
async def undo_plan_change(change_id: str, userId: str = Depends(get_current_user)):
    """
    Undo a plan change by reverting the affected exercise to its previous state.
    Uses the originalExercise stored in db.substitutions as the snapshot.
    Persists via _save_plan_to_db(). Marks the entry as undone.
    Conflict priority: injury safety > deload > coach recs > readiness > rotation
    """
    # Find the substitution record
    try:
        from bson import ObjectId
        change_doc = await db.substitutions.find_one({
            "_id": ObjectId(change_id),
            "userId": userId,
        })
    except Exception:
        # Try string match on changeId field
        change_doc = await db.substitutions.find_one({
            "changeId": change_id,
            "userId": userId,
        })

    if not change_doc:
        raise HTTPException(status_code=404, detail="Change not found or not owned by user")

    if change_doc.get("undone"):
        raise HTTPException(status_code=409, detail="This change has already been undone")

    original_exercise = change_doc.get("originalExercise", "")
    replacement_exercise = change_doc.get("replacementExercise", "")
    change_week = change_doc.get("week", 1)

    if not replacement_exercise:
        raise HTTPException(status_code=400, detail="Cannot undo — snapshot data missing")

    # Detect whether this is a prehab ADDITION (original="(none)") or a true SUBSTITUTION
    is_prehab_addition = not original_exercise or original_exercise.strip().lower() in ("(none)", "none", "")

    # Load plan
    plan_available = await _ensure_plan_loaded(userId)
    if not plan_available:
        raise HTTPException(status_code=404, detail="No plan found")

    plan = _prog_store["plans"].get(userId)
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not in memory")

    reverted = 0
    rep_lower = replacement_exercise.lower().strip()

    if is_prehab_addition:
        # Undo a prehab ADDITION: remove the exercise from ALL sessions across ALL weeks
        # (prehab is added to multiple weeks, not just change_week)
        for phase in plan.phases:
            for block in phase.blocks:
                for week in block.weeks:
                    for session in week.sessions:
                        before = len(session.exercises)
                        session.exercises = [
                            ex for ex in session.exercises
                            if not (rep_lower and rep_lower in ex.name.lower())
                        ]
                        reverted += before - len(session.exercises)
    else:
        # Undo a true SUBSTITUTION: restore original name in the specific week
        if not original_exercise:
            raise HTTPException(status_code=400, detail="Cannot undo — original exercise name missing")
        for phase in plan.phases:
            for block in phase.blocks:
                for week in block.weeks:
                    if week.weekNumber != change_week:
                        continue
                    for session in week.sessions:
                        for ex in session.exercises:
                            if rep_lower and rep_lower in ex.name.lower():
                                ex.name = original_exercise
                                ex.adjustedFrom = None
                                ex.adjustmentReason = None
                                reverted += 1

    if reverted > 0:
        await _save_plan_to_db(plan, userId)
        now = datetime.now(timezone.utc)
        await db.substitutions.update_one(
            {"_id": change_doc["_id"]},
            {"$set": {"undone": True, "undoneAt": now}},
        )
        action = "removed prehab" if is_prehab_addition else f"reverted to '{original_exercise}'"
        logger.info(f"[Undo] User {userId}: {action} '{replacement_exercise}' (week {change_week})")

    return {
        "success": reverted > 0,
        "reverted": reverted,
        "original": original_exercise if not is_prehab_addition else None,
        "replacement": replacement_exercise,
        "week": change_week,
        "isPrehab": is_prehab_addition,
        "message": (
            f"Removed prehab exercise '{replacement_exercise}' from all sessions" if (reverted > 0 and is_prehab_addition)
            else f"Reverted to {original_exercise} in week {change_week}" if reverted > 0
            else "No matching exercise found to undo (may already be different)"
        ),
    }


@api_router.get("/coach/change-log")
async def get_change_log_v2(userId: str = Depends(get_current_user)):
    """
    Get the programme change log with undo capability per entry.
    Returns changes from db.substitutions ordered newest first.
    Includes: changeId, type, original, replacement, week, undoable flag.
    """
    docs = await db.substitutions.find(
        {"userId": userId}
    ).sort("timestamp", -1).limit(50).to_list(50)

    entries = []
    for doc in docs:
        change_id = str(doc["_id"])
        entries.append({
            "changeId": change_id,
            "date": doc.get("date", ""),
            "week": doc.get("week"),
            "sessionType": doc.get("sessionType") or doc.get("day", ""),
            "original": doc.get("originalExercise", ""),
            "replacement": doc.get("replacementExercise", ""),
            "reason": doc.get("reason", ""),
            "changeType": doc.get("changeType", "substitution"),
            "undone": doc.get("undone", False),
            "undoable": (
                not doc.get("undone", False)
                and bool(doc.get("originalExercise"))
                and doc.get("sessionType") != "Profile Update"
                and not (doc.get("originalExercise", "") or "").lower().startswith("injury flags")
                and not (doc.get("originalExercise", "") or "").lower().startswith("general recommendation")
                and not (doc.get("originalExercise", "") or "").lower().startswith("target loads")
            ),
            "timestamp": doc.get("timestamp").isoformat() if doc.get("timestamp") else "",
        })

    return {
        "changes": entries,
        "count": len(entries),
    }


# ── Debug / Diagnostic ──────────────────────────────────────────────────────
@api_router.get("/debug/sync-status")
async def debug_sync_status(userId: str = Depends(get_current_user)):
    """Debug endpoint to diagnose sync issues between log entries, plans, and calendar."""
    from datetime import timedelta
    today = datetime.now().strftime("%Y-%m-%d")

    total_logs   = await db.log.count_documents({})
    user_logs    = await db.log.count_documents({"userId": userId})
    orphan_logs  = await db.log.count_documents(
        {"$or": [{"userId": {"$exists": False}}, {"userId": ""}, {"userId": None}]}
    )
    distinct_ids = await db.log.distinct("userId")

    recent_docs = await db.log.find({}).sort("date", -1).limit(3).to_list(3)
    recent_sample = [
        {"date": d.get("date"), "exercise": d.get("exercise"),
         "userId": d.get("userId", "MISSING"), "week": d.get("week")}
        for d in recent_docs
    ]

    plan         = _prog_store["plans"].get(userId)
    plan_status  = "LOADED" if plan else "NOT LOADED"
    saved_plan   = await db.saved_plans.find_one({"userId": userId})
    any_plan_doc = await db.saved_plans.find_one({})
    any_plan_uid = any_plan_doc.get("userId", "NONE") if any_plan_doc else "NO PLANS"

    profile      = await db.profile.find_one({"userId": userId})
    current_week = profile.get("currentWeek", "N/A") if profile else "N/A"

    monday = datetime.now() - timedelta(days=datetime.now().weekday())
    sunday = monday + timedelta(days=6)
    start_wk = monday.strftime("%Y-%m-%d")
    end_wk   = sunday.strftime("%Y-%m-%d")

    cal_events = []
    if plan and profile:
        overrides = await db.calendar_overrides.find({"userId": userId}).to_list(100)
        all_events = _generate_calendar_events(
            plan, profile.get("preferredDays", []) or [], overrides
        )
        cal_events = [e for e in all_events if start_wk <= e.get("date", "") <= end_wk]

    users = await db.users.find({}).to_list(10)
    user_list = [{"userId": u.get("userId"), "email": u.get("email")} for u in users]

    return {
        "currentJwtUserId": userId,
        "today": today,
        "weekRange": f"{start_wk} → {end_wk}",
        "logEntries": {
            "total": total_logs,
            "forCurrentUser": user_logs,
            "orphans": orphan_logs,
            "distinctUserIds": distinct_ids,
            "recentSample": recent_sample,
        },
        "plan": {
            "inMemory": plan_status,
            "savedForUser": "YES" if saved_plan else "NO",
            "anyPlanUserId": any_plan_uid,
        },
        "profile": {
            "exists": "YES" if profile else "NO",
            "currentWeek": current_week,
        },
        "calendarEventsThisWeek": len(cal_events),
        "calendarEventDates": [e.get("date") for e in cal_events[:7]],
        "usersInDatabase": user_list,
    }


# ══════════════════════════════════════════════════════════════════════════════
# STREAK SYSTEM
# ══════════════════════════════════════════════════════════════════════════════

@api_router.get("/streaks")
async def get_streak(userId: str = Depends(get_current_user)):
    """Calculate training streak (consecutive weeks with at least 1 session)."""
    return await _compute_streak(userId, persist_auto_freeze=True)


async def _compute_streak(userId: str, persist_auto_freeze: bool = True):
    """Streak math, separated from the route so other readers can call it.

    persist_auto_freeze matters: the auto-freeze below WRITES to the user's
    streak_freezes. The leaderboard computes streaks for up to dozens of OTHER
    athletes per view, and calling the route function directly meant any user
    opening the leaderboard silently spent other people's streak freezes —
    database writes buried in a GET, on accounts that weren't even present.
    Only a user's own streak view is allowed to consume their freeze.
    """
    user_filter = _user_or_orphan(userId)
    # Streaks count training that happened — un-logged sets and scanned
    # prescriptions (completed:'no') earn no credit. Missing completed =
    # legacy row, treated as done.
    all_logs = await db.log.find(
        {**user_filter, "completed": {"$ne": "no"}}
    ).sort("date", -1).to_list(5000)
    if not all_logs:
        return {"currentStreak": 0, "longestStreak": 0, "totalWeeksTrained": 0,
                "lastTrainedDate": None, "freezesAvailable": 1, "freezesUsed": [], "trainedWeeks": []}

    # Group logs by ISO week (Mon-Sun)
    trained_weeks = set()
    for log_entry in all_logs:
        try:
            d = datetime.strptime(log_entry["date"], "%Y-%m-%d")
            monday = d - timedelta(days=d.weekday())
            trained_weeks.add(monday.strftime("%Y-%m-%d"))
        except: continue

    if not trained_weeks:
        return {"currentStreak": 0, "longestStreak": 0, "totalWeeksTrained": 0,
                "lastTrainedDate": None, "freezesAvailable": 1, "freezesUsed": [], "trainedWeeks": []}

    freeze_doc = await db.streak_freezes.find_one({"userId": userId}) or {}
    freezes_used: list = freeze_doc.get("freezesUsed", [])

    now = datetime.now()
    current_monday = now - timedelta(days=now.weekday())
    current_monday = current_monday.replace(hour=0, minute=0, second=0, microsecond=0)

    # Current streak
    current_streak = 0
    check_monday = current_monday
    skipped_first = False
    for i in range(200):
        check_str = check_monday.strftime("%Y-%m-%d")
        if check_str in trained_weeks:
            current_streak += 1
            check_monday -= timedelta(weeks=1)
        elif check_str in freezes_used:
            check_monday -= timedelta(weeks=1)
        else:
            if not skipped_first and i == 0:
                skipped_first = True
                check_monday -= timedelta(weeks=1)
                continue
            break

    # Longest streak
    sorted_weeks = sorted(trained_weeks)
    all_week_dates = [datetime.strptime(w, "%Y-%m-%d") for w in sorted_weeks]
    longest = 0
    streak = 0
    for i, w in enumerate(all_week_dates):
        if i == 0:
            streak = 1
        else:
            diff = (w - all_week_dates[i-1]).days
            if diff == 7:
                streak += 1
            elif all_week_dates[i-1].strftime("%Y-%m-%d") in freezes_used:
                streak += 1
            else:
                streak = 1
        longest = max(longest, streak)

    earned_freezes = min(2, 1 + (current_streak // 4))
    used_this_month = sum(1 for f in freezes_used if f >= now.replace(day=1).strftime("%Y-%m-%d"))
    freezes_available = max(0, earned_freezes - used_this_month)

    # Auto-freeze: consume freeze for previous week if missed — but never as a
    # side effect of someone ELSE's read (see _compute_streak docstring).
    prev_monday = current_monday - timedelta(weeks=1)
    prev_str = prev_monday.strftime("%Y-%m-%d")
    if persist_auto_freeze and prev_str not in trained_weeks and prev_str not in freezes_used and freezes_available > 0:
        freezes_used.append(prev_str)
        await db.streak_freezes.update_one(
            {"userId": userId},
            {"$set": {"userId": userId, "freezesUsed": freezes_used}},
            upsert=True,
        )
        freezes_available -= 1

    return {
        "currentStreak": current_streak,
        "longestStreak": max(longest, current_streak),
        "totalWeeksTrained": len(trained_weeks),
        "lastTrainedDate": all_logs[0].get("date") if all_logs else None,
        "freezesAvailable": freezes_available,
        "freezesUsed": freezes_used,
        "trainedWeeks": sorted(trained_weeks),
    }


# ══════════════════════════════════════════════════════════════════════════════
# BADGE SYSTEM
# ══════════════════════════════════════════════════════════════════════════════

async def _count_real_prs(user_filter: dict) -> int:
    """Exercises where the athlete has beaten their own first-day best.

    A record needs a prior mark to beat. The previous definition — any set with
    a positive e1rm — made the PR badges and the PRs leaderboard measure nothing
    beyond "has logged a weighted set". Here the best estimated 1RM must exceed
    the best from the FIRST day the exercise was ever logged.

    One query instead of one per exercise; the newest 5000 e1rm-bearing sets is
    the same window the streak scan uses.
    """
    rows = await db.log.find(
        {**user_filter, "e1rm": {"$gt": 0}},
        {"exercise": 1, "date": 1, "e1rm": 1},
    ).sort("date", -1).to_list(5000)

    first_day: dict = {}
    first_day_best: dict = {}
    overall_best: dict = {}
    for r in reversed(rows):                     # chronological
        ex, d = r.get("exercise"), r.get("date")
        e1 = float(r.get("e1rm") or 0)
        if not ex or not d:
            continue
        if ex not in first_day:
            first_day[ex] = d
        if d == first_day[ex]:
            first_day_best[ex] = max(first_day_best.get(ex, 0.0), e1)
        if e1 > overall_best.get(ex, 0.0):
            overall_best[ex] = e1
    return sum(1 for ex, best in overall_best.items() if best > first_day_best.get(ex, 0.0))


@api_router.get("/badges")
async def get_badges(userId: str = Depends(get_current_user)):
    """Calculate earned and locked badges."""
    user_filter = _user_or_orphan(userId)
    log_count    = await db.log.count_documents(user_filter)
    unique_dates = len(await db.log.distinct("date", user_filter))
    unique_exs   = len(await db.log.distinct("exercise", user_filter))

    streak_data    = await _compute_streak(userId)
    current_streak = streak_data.get("currentStreak", 0)
    total_weeks    = streak_data.get("totalWeeksTrained", 0)

    # Real PRs: exercises where the athlete has beaten their own first-day best.
    # The old rule counted any exercise with any e1rm-bearing set, so everyone
    # "hit their first PR" the moment they logged a single weighted set.
    pr_count = await _count_real_prs(user_filter)

    BADGE_DEFS = [
        {"id": "first_session",  "name": "First Rep",         "desc": "Logged your first session",         "icon": "dumbbell",            "check": unique_dates >= 1,    "current": unique_dates,    "target": 1},
        {"id": "week_1",         "name": "Week One",          "desc": "Completed your first training week", "icon": "calendar-check",      "check": total_weeks >= 1,     "current": total_weeks,     "target": 1},
        {"id": "streak_4",       "name": "Iron Month",        "desc": "4-week training streak",             "icon": "fire",                "check": current_streak >= 4,  "current": current_streak,  "target": 4},
        {"id": "streak_8",       "name": "Two Month Iron",    "desc": "8-week training streak",             "icon": "fire",                "check": current_streak >= 8,  "current": current_streak,  "target": 8},
        {"id": "streak_12",      "name": "Quarter Beast",     "desc": "12-week training streak",            "icon": "fire",                "check": current_streak >= 12, "current": current_streak,  "target": 12},
        {"id": "streak_26",      "name": "Half Year Hero",    "desc": "26-week training streak",            "icon": "fire",                "check": current_streak >= 26, "current": current_streak,  "target": 26},
        {"id": "sessions_10",    "name": "Getting Started",   "desc": "10 training sessions logged",        "icon": "arm-flex-outline",    "check": unique_dates >= 10,   "current": unique_dates,    "target": 10},
        {"id": "sessions_50",    "name": "Committed",         "desc": "50 training sessions",               "icon": "arm-flex-outline",    "check": unique_dates >= 50,   "current": unique_dates,    "target": 50},
        {"id": "sessions_100",   "name": "Iron Century",      "desc": "100 sessions — top 5%",              "icon": "trophy",              "check": unique_dates >= 100,  "current": unique_dates,    "target": 100},
        {"id": "pr_1",           "name": "PR Hunter",         "desc": "Hit your first personal record",     "icon": "trophy-outline",      "check": pr_count >= 1,        "current": pr_count,        "target": 1},
        {"id": "pr_5",           "name": "PR Machine",        "desc": "5 personal records",                 "icon": "trophy",              "check": pr_count >= 5,        "current": pr_count,        "target": 5},
        {"id": "pr_10",          "name": "Record Breaker",    "desc": "10 PRs — strength is your language", "icon": "star",                "check": pr_count >= 10,       "current": pr_count,        "target": 10},
        {"id": "exercises_25",   "name": "Exercise Explorer", "desc": "25 different exercises mastered",    "icon": "compass-outline",     "check": unique_exs >= 25,     "current": unique_exs,      "target": 25},
    ]

    earned, locked = [], []
    for b in BADGE_DEFS:
        entry = {"id": b["id"], "name": b["name"], "desc": b["desc"], "icon": b["icon"]}
        if b["check"]:
            earned.append(entry)
        else:
            entry["current"]   = min(b["current"], b["target"])
            entry["target"]    = b["target"]
            entry["remaining"] = max(0, b["target"] - b["current"])
            locked.append(entry)

    # Sort locked by closest to completion (lowest "remaining" first)
    locked.sort(key=lambda x: x.get("remaining", 999))

    return {"earned": earned, "locked": locked, "totalEarned": len(earned), "totalPossible": len(BADGE_DEFS)}


# ══════════════════════════════════════════════════════════════════════════════
# WEEKLY QUEST
# ══════════════════════════════════════════════════════════════════════════════

def _calculate_quest_progress(quest: dict, week_logs: list) -> dict:
    metric = quest.get("metric", "sessions")
    target = quest.get("target", 4)
    if metric == "sessions":
        unique_dates = len(set(l.get("date") for l in week_logs if l.get("date")))
        return {"current": unique_dates, "target": target, "completed": unique_dates >= target}
    elif metric == "volume":
        total_vol = sum(float(l.get("weight", 0)) * int(str(l.get("reps", 0))) for l in week_logs)
        return {"current": int(total_vol), "target": target, "completed": total_vol >= target}
    elif metric == "training_days":
        unique_dates = len(set(l.get("date") for l in week_logs if l.get("date")))
        return {"current": unique_dates, "target": target, "completed": unique_dates >= target}
    return {"current": 0, "target": target, "completed": False}


@api_router.get("/quest")
async def get_weekly_quest(userId: str = Depends(get_current_user)):
    """Generate or return a weekly quest based on the user's training data."""
    import random
    user_filter = _user_or_orphan(userId)
    now = datetime.now()
    monday = now - timedelta(days=now.weekday())
    week_start = monday.strftime("%Y-%m-%d")
    week_end   = (monday + timedelta(days=6)).strftime("%Y-%m-%d")

    week_logs = await db.log.find({**user_filter, "date": {"$gte": week_start, "$lte": week_end}}).to_list(500)
    profile   = await db.profile.find_one({"userId": userId}) or {}
    frequency = int(profile.get("trainingDaysCount", 4))

    existing = await db.weekly_quests.find_one({"userId": userId, "weekStart": week_start})
    if existing:
        existing.pop("_id", None)
        existing["progress"] = _calculate_quest_progress(existing, week_logs)
        return existing

    quest_templates = [
        {"type": "sessions",     "title": f"Complete {frequency} sessions this week", "target": frequency, "metric": "sessions"},
        {"type": "volume",       "title": "Hit 20,000 lbs total volume this week",    "target": 20000,     "metric": "volume"},
        {"type": "consistency",  "title": "Log at least 1 set every training day",    "target": frequency, "metric": "training_days"},
    ]
    random.seed(week_start + userId)
    quest_data = random.choice(quest_templates)
    quest_doc  = {
        "userId": userId, "weekStart": week_start,
        "title": quest_data["title"], "target": quest_data["target"],
        "metric": quest_data["metric"], "type": quest_data["type"],
        "xpReward": 50,
    }
    await db.weekly_quests.insert_one(quest_doc)
    quest_doc.pop("_id", None)
    quest_doc["progress"] = _calculate_quest_progress(quest_doc, week_logs)
    return quest_doc


# ══════════════════════════════════════════════════════════════════════════════
# LEADERBOARD
# ══════════════════════════════════════════════════════════════════════════════

@api_router.get("/leaderboard")
async def get_leaderboard(
    group_code: Optional[str] = None,
    tab: str = "consistency",
    userId: str = Depends(get_current_user),
):
    now = datetime.now()
    month_start = now.replace(day=1).strftime("%Y-%m-%d")
    month_end   = now.strftime("%Y-%m-%d")

    if group_code:
        group = await db.training_groups.find_one({"code": group_code})
        if not group:
            return {"entries": [], "userRank": 0, "totalAthletes": 0}
        member_ids = group.get("members", [])
    else:
        all_profiles = await db.profile.find({"onboardingComplete": True}).to_list(500)
        member_ids   = [p["userId"] for p in all_profiles if p.get("userId")]

    if userId not in member_ids:
        member_ids.append(userId)

    # Cap the per-request computation (each member costs several queries), but
    # never slice the requesting athlete out of their own leaderboard — the old
    # [:50] inside the loop could drop exactly the person asking, leaving them
    # rankless on a board that claimed to include them. Past ~50 users the true
    # fix is an aggregation pipeline; noted for the post-beta pass.
    computed_ids = member_ids[:50]
    if userId not in computed_ids:
        computed_ids = computed_ids[:49] + [userId]

    entries = []
    for mid in computed_ids:
        user    = await db.users.find_one({"userId": mid}) or {}
        profile = await db.profile.find_one({"userId": mid}) or {}
        uf      = _user_or_orphan(mid)

        month_logs = await db.log.find({**uf, "date": {"$gte": month_start, "$lte": month_end}}).to_list(500)
        sessions_completed = len(set(l.get("date") for l in month_logs if l.get("date")))
        planned    = int(profile.get("trainingDaysCount", 4)) * 4
        compliance = round(sessions_completed / max(planned, 1) * 100)

        # persist_auto_freeze=False: computing someone's rank must never spend
        # their streak freezes.
        streak_data = await _compute_streak(mid, persist_auto_freeze=False)
        pr_count = 0
        if tab == "prs":
            pr_count = await _count_real_prs(_user_or_orphan(mid))

        name       = user.get("name", "Athlete")
        name_parts = name.strip().split()
        display    = name_parts[0] + (" " + name_parts[-1][0] + "." if len(name_parts) > 1 else "")
        initials   = "".join(w[0].upper() for w in name_parts[:2]) if name_parts else "?"

        entries.append({
            # No userId: the response goes to every client, and handing out the
            # internal ids of up to 50 other accounts is an IDOR invitation this
            # codebase has already paid for once. The frontend only keyed on it.
            "name": display, "initials": initials,
            "goal": profile.get("goal", "Strength"),
            "sessionsCompleted": sessions_completed, "sessionsPlanned": planned,
            "compliance": min(100, compliance),
            "streak": streak_data.get("currentStreak", 0),
            "prCount": pr_count,
            "isCurrentUser": mid == userId,
        })

    if tab == "consistency":
        entries.sort(key=lambda e: (-e["compliance"], -e["sessionsCompleted"]))
    elif tab == "streaks":
        entries.sort(key=lambda e: -e["streak"])
    elif tab == "prs":
        entries.sort(key=lambda e: -e["prCount"])

    for i, e in enumerate(entries):
        e["rank"] = i + 1

    user_rank = next((e["rank"] for e in entries if e["isCurrentUser"]), 0)
    return {"entries": entries[:50], "userRank": user_rank, "totalAthletes": len(entries)}


# ══════════════════════════════════════════════════════════════════════════════
# TRAINING GROUPS
# ══════════════════════════════════════════════════════════════════════════════

@api_router.post("/groups/create")
async def create_group(body: dict, userId: str = Depends(get_current_user)):
    import random, string
    code = ''.join(random.choices(string.ascii_uppercase + string.digits, k=6))
    name = body.get("name", "My Crew")
    group = {"code": code, "name": name, "createdBy": userId,
             "members": [userId], "createdAt": datetime.now(timezone.utc)}
    await db.training_groups.insert_one(group)
    return {"code": code, "name": name, "members": 1}


@api_router.post("/groups/join")
async def join_group(body: dict, userId: str = Depends(get_current_user)):
    code  = body.get("code", "").strip().upper()
    group = await db.training_groups.find_one({"code": code})
    if not group:
        raise HTTPException(status_code=404, detail="Group not found. Check the code and try again.")
    if userId not in group.get("members", []):
        await db.training_groups.update_one({"code": code}, {"$addToSet": {"members": userId}})
    return {"code": code, "name": group.get("name"), "members": len(group.get("members", [])) + 1}


@api_router.get("/groups")
async def get_my_groups(userId: str = Depends(get_current_user)):
    groups = await db.training_groups.find({"members": userId}).to_list(10)
    return [{"code": g["code"], "name": g["name"], "members": len(g.get("members", []))} for g in groups]


app.include_router(api_router)
app.include_router(program_router)
app.include_router(auth_router)
app.include_router(admin_router)
app.include_router(documents_router, prefix="/api")
app.include_router(billing_router, prefix="/api")

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("shutdown")
async def shutdown_db_client():
    client.close()
