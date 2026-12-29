import React, { useState, useCallback, useRef, useEffect } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, SafeAreaView,
  ActivityIndicator, Animated, Pressable, Modal, TextInput, KeyboardAvoidingView, Platform,
  RefreshControl, Alert, Linking, AppState,
} from 'react-native';
import * as Notifications from 'expo-notifications';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { captureRef } from 'react-native-view-shot';
import * as Sharing from 'expo-sharing';
import * as ImagePicker from 'expo-image-picker';
import { useFocusEffect, useRouter } from 'expo-router';
import { getAuthToken } from '../../src/utils/auth';
import { extraWorkoutName } from '../../src/utils/extraWorkouts';
import { requestNotificationPermissions, scheduleStandingRestRemindersUtil, cancelStandingRestRemindersUtil } from '../../src/utils/notifications';
import { setParsedSession } from '../../src/utils/parsedSessionStore';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { GestureDetector, type GestureType } from 'react-native-gesture-handler';
import * as Haptics from 'expo-haptics';
import { COLORS, SPACING, FONTS, RADIUS } from '../../src/constants/theme';
import { DragSection } from '../../src/components/DragSection';
import { getProfile, saveProfile } from '../../src/utils/storage';
import { substitutionApi, programApi, readinessApi, painReportApi, logApi, streakApi, badgesApi, prApi, exerciseApi, warmupApi, analyticsApi, progressionApi, calendarApi, LoadSuggestion } from '../../src/utils/api';
import { getProgramSession, getTodayDayName, getTodaySession } from '../../src/data/programData';
import { getLocalDateString } from '../../src/utils/dateHelpers';
import { sessionDisplay, sessionDisplayLabel, planHasIntensitySplit } from '../../src/utils/sessionNames';
import { getBlock } from '../../src/utils/calculations';
import {
  ADJUST_REASONS, REASON_ICONS, AdjustReason, Alternative,
  getAlternatives, extractExerciseName,
} from '../../src/data/substitutions';
import { ProgramSession, TodaySessionResponse } from '../../src/types';
import ExercisePicker, { PickedExercise } from '../../src/components/ExercisePicker';
import AskCoachButton from '../../src/components/AskCoachButton';
import HowToModal from '../../src/components/HowToModal';
import ExerciseTimer from '../../src/components/ExerciseTimer';

// ── Skip-list matcher ─────────────────────────────────────────────────────────
// The today-only skip list ('today_skipped_exercises') stores entries written
// at different times by different paths: legacy bare-id strings, and
// { sessionExerciseId, name } objects. Ids drift when the session is rebuilt
// (fresh sessionExerciseIds from the server, api-ex-N index fallbacks, local-*
// offline template ids) — which used to resurrect a replaced session after a
// reload. Matching falls back to the exercise NAME for prescribed rows; rows
// the athlete added (added-ex-*) are never name-matched, so an uploaded
// exercise that shares a name with a replaced programmed one survives.
function buildSkipMatcher(skipped: any[]): (e: any) => boolean {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const s0 of skipped || []) {
    if (!s0) continue;
    if (typeof s0 === 'string') { ids.add(s0); continue; }
    if (s0.sessionExerciseId) ids.add(String(s0.sessionExerciseId));
    if (s0.name) names.add(String(s0.name).trim().toLowerCase());
  }
  return (e: any) => {
    if (!e) return false;
    const id = String(e.id ?? '');
    if (ids.has(id)) return true;
    if (id.startsWith('added-ex-')) return false;
    return names.has(String(e.name ?? '').trim().toLowerCase());
  };
}

// ── Additional palette ────────────────────────────────────────────────────────
const TEAL = '#4DCEA6';
const BLUE = '#5B9CF5';
const RED  = '#EF5350';

// ── Types ─────────────────────────────────────────────────────────────────────
type SetType     = 'warmup' | 'ramp' | 'work';
type ExCategory  = 'primary' | 'speed' | 'supplemental' | 'accessory' | 'prehab' | 'warmup' | 'cooldown' | 'gpp';

// ── Display-group mapping ────────────────────────────────────────────────────
// Program mode renders exercises in 4 visual sections. Reorder must stay isolated
// to the section the user sees. All "main" sub-categories collapse into 'main'
// so they match the single rendered "EXERCISES" section exactly. Any unexpected
// or missing category safely defaults to 'main'.
type DisplayGroup = 'warmup' | 'main' | 'gpp' | 'cooldown';
const displayGroupOf = (cat?: string | null): DisplayGroup => {
  switch (cat) {
    case 'warmup':   return 'warmup';
    case 'cooldown': return 'cooldown';
    case 'gpp':      return 'gpp';
    default:         return 'main';
  }
};
// Swap an exercise with its neighbor *within the same display group*.
// Returns the list unchanged when the move would cross a group edge (no-op).
const swapWithinGroup = <T extends { id: string; category?: string }>(
  list: T[], exerciseId: string, direction: 'up' | 'down',
): T[] => {
  const idx = list.findIndex(e => e.id === exerciseId);
  if (idx === -1) return list;
  const group = displayGroupOf(list[idx].category);
  const groupIdxs = list.reduce<number[]>((acc, e, i) => {
    if (displayGroupOf(e.category) === group) acc.push(i);
    return acc;
  }, []);
  const pos = groupIdxs.indexOf(idx);
  const targetPos = direction === 'up' ? pos - 1 : pos + 1;
  if (targetPos < 0 || targetPos >= groupIdxs.length) return list; // section edge → no-op
  const j = groupIdxs[targetPos];
  const next = [...list];
  [next[idx], next[j]] = [next[j], next[idx]];
  return next;
};

// Added-for-today exercises (`added-ex-*`, from "+ Add Exercise" or a photo
// scan) exist only on this device/day — the plan on the server has never heard
// of them, so its reorder endpoint 404s on their ids. Reordering them is
// local-only, and reordering a PLAN exercise past one must translate the
// on-screen index into the plan-only index the backend's group actually has.
const isLocalOnlyExercise = (id: string) => id.startsWith('added-ex-');
const planOnlyGroupIndex = <T extends { id: string; category?: string }>(
  list: T[], exerciseId: string,
): number => {
  const idx = list.findIndex(e => e.id === exerciseId);
  if (idx === -1) return -1;
  const group = displayGroupOf(list[idx].category);
  return list
    .filter(e => displayGroupOf(e.category) === group && !isLocalOnlyExercise(e.id))
    .findIndex(e => e.id === exerciseId);
};
const groupHasLocalAdds = <T extends { id: string; category?: string }>(
  list: T[], exerciseId: string,
): boolean => {
  const idx = list.findIndex(e => e.id === exerciseId);
  if (idx === -1) return false;
  const group = displayGroupOf(list[idx].category);
  return list.some(e => displayGroupOf(e.category) === group && isLocalOnlyExercise(e.id));
};

// An added exercise keeps the SPOT the user dragged it to: each one is saved
// with `anchorAfterId` — the id of the exercise directly above it in its own
// section (null = top of the section). On restore it is re-inserted there, not
// appended. Anchor missing (older save) or anchor gone from the plan → fall
// back to the end of its section, the old behavior.
const withAddedAnchors = (list: any[]): any[] => {
  const out: any[] = [];
  list.forEach((e: any, i: number) => {
    if (!isLocalOnlyExercise(e.id)) return;
    const grp = displayGroupOf(e.category);
    let anchor: string | null = null;
    for (let j = i - 1; j >= 0; j--) {
      if (displayGroupOf(list[j].category) === grp) { anchor = list[j].id; break; }
    }
    out.push({ ...e, anchorAfterId: anchor });
  });
  return out;
};
const insertAddedExercises = (base: any[], added: any[]): any[] => {
  const out = [...base];
  for (const a of added) {
    const grp = displayGroupOf(a.category);
    let insertAt = -1;
    if (a.anchorAfterId === null) {
      const first = out.findIndex((e: any) => displayGroupOf(e.category) === grp);
      insertAt = first === -1 ? out.length : first;
    } else if (typeof a.anchorAfterId === 'string') {
      const i = out.findIndex((e: any) => e.id === a.anchorAfterId);
      if (i !== -1) insertAt = i + 1;
    }
    if (insertAt === -1) { // no/stale anchor → end of its own section
      let last = -1;
      out.forEach((e: any, i: number) => { if (displayGroupOf(e.category) === grp) last = i; });
      insertAt = last === -1 ? out.length : last + 1;
    }
    out.splice(insertAt, 0, a);
  }
  return out;
};

// Move an exercise to an absolute position *within its own display group*.
// The group's flat-array slots are preserved (non-group exercises keep their
// positions), mirroring the backend's within-group order reassignment.
const moveWithinGroup = <T extends { id: string; category?: string }>(
  list: T[], exerciseId: string, toIndex: number,
): T[] => {
  const idx = list.findIndex(e => e.id === exerciseId);
  if (idx === -1) return list;
  const group = displayGroupOf(list[idx].category);
  const groupIdxs = list.reduce<number[]>((acc, e, i) => {
    if (displayGroupOf(e.category) === group) acc.push(i);
    return acc;
  }, []);
  const pos = groupIdxs.indexOf(idx);
  const clamped = Math.max(0, Math.min(toIndex, groupIdxs.length - 1));
  if (pos === clamped) return list;
  const groupItems = groupIdxs.map(i => list[i]);
  const [moved] = groupItems.splice(pos, 1);
  groupItems.splice(clamped, 0, moved);
  const next = [...list];
  groupIdxs.forEach((slot, k) => { next[slot] = groupItems[k]; });
  return next;
};



// ── P2b: unified field model (replaces P1/P2a fieldShape + conditioningFields) ──
type FieldType = 'reps' | 'weight' | 'rpe' | 'time' | 'distance' | 'calories' | 'empty';
type FieldSpec = { type: FieldType; unit?: string };
/** Return the default field list for an exercise based on its category.
 *  P2b field picker lets users change this at will. */
function defaultFields(cat: ExCategory, prescriptionType?: string): FieldSpec[] {
  if (cat === 'gpp')                       return [{ type: 'weight' }, { type: 'time' }];
  if (prescriptionType === 'timed')        return [{ type: 'time' }];
  if (cat === 'warmup' || cat === 'cooldown') return [{ type: 'reps' }];
  return [{ type: 'weight' }, { type: 'reps' }];     // strength default
}
/** Label shown on the header pill for a field type */
function fieldLabel(f: FieldSpec, units: 'lbs' | 'kgs' = 'lbs'): string {
  switch (f.type) {
    case 'weight':   return units === 'kgs' ? 'Kg' : 'Lb';
    case 'reps':     return 'Reps';
    case 'rpe':      return 'RPE';
    case 'time':     return f.unit === 'min' ? 'Min' : 'Sec';
    case 'distance': return f.unit === 'm' ? 'M' : f.unit === 'yd' ? 'Yd' : 'Ft';
    case 'calories': return 'Cal';
    case 'empty':    return '—';
    default:         return 'Field';
  }
}
/** The setValues key that stores this field's typed value */
function fieldValueKey(f: FieldSpec): 'weight' | 'reps' | 'rpe' | 'timeElapsed' | 'distance' | 'calories' {
  switch (f.type) {
    case 'weight':   return 'weight';
    case 'reps':     return 'reps';
    case 'rpe':      return 'rpe';
    case 'time':     return 'timeElapsed';
    case 'distance': return 'distance';
    case 'calories': return 'calories';
    default:         return 'reps';
  }
}
function fieldKeyboardType(_f: FieldSpec): 'numeric' | 'default' {
  // All current field types (weight, reps, rpe, time, distance, calories) are numeric
  return 'numeric';
}
function fieldPlaceholder(f: FieldSpec): string {
  switch (f.type) {
    case 'weight':   return 'lb';
    case 'reps':     return 'reps';
    case 'rpe':      return '1–10';
    case 'time':     return 'sec';
    case 'distance': return f.unit ?? 'ft';
    case 'calories': return 'cal';
    default:         return '';
  }
}

// ── P2b: setValues map type (all possible field keys) ────────────────────────
type SetValueMap = {
  weight: string; reps: string;
  timeElapsed?: string; distance?: string; calories?: string; rpe?: string;
  /** P4: per-set weight unit override ('lb' | 'kg'); undefined = use profile default */
  weightUnit?: string;
};

// ── Phase 5: Structured warm-up/cooldown drills ──────────────────────────────
type WarmupDrill = {
  name: string;
  scheme: string;
  durationSeconds?: number;   // set → timed drill; used by Phase 4 Hold timer
  prescriptionType: 'reps' | 'timed';
  isInjuryModified?: boolean;
};

interface ExSet {
  id: string;
  type: SetType;
  weight: number;
  reps: string;
  label: string;
  // P1/P2a fieldShape and conditioningFields removed in P2b — shape now lives on Exercise.fields
}
interface Exercise {
  id: string;
  name: string;
  category: ExCategory;
  prescription: string;
  lastSession: string;
  cues: string[];
  notes: string;
  sets: ExSet[];
  /** P2b: ordered list of ≤2 typed fields driving SetRow inputs.
   *  Set at load time from defaultFields(); changed by the picker. */
  fields: FieldSpec[];
  /** Optional custom How-To video link (falls back to YouTube search). */
  videoUrl?: string;
}
type SwapInfo = { original: string; replacement: string; reason: string };
type SwapMap  = Record<string, SwapInfo>;

// ── Offline Fallback Exercise Data (generic — no user-specific numbers) ────────
const EXERCISES: Exercise[] = [
  {
    id: 'fallback-main',
    name: 'Main Lift',
    category: 'primary',
    prescription: 'Build to top set',
    lastSession: '—',
    cues: [],
    notes: '',
    fields: [{ type: 'weight' }, { type: 'reps' }],
    sets: [
      { id: 'fb-w-1', type: 'warmup', weight: 0, reps: '5', label: 'Warm-Up' },
      { id: 'fb-w-2', type: 'warmup', weight: 0, reps: '3', label: 'Warm-Up' },
      { id: 'fb-w-3', type: 'ramp',   weight: 0, reps: '2', label: 'Ramp'    },
      { id: 'fb-w-4', type: 'work',   weight: 0, reps: '1', label: 'Work'    },
    ],
  },
  {
    id: 'fallback-sup',
    name: 'Support',
    category: 'supplemental',
    prescription: '4 × 6-8',
    lastSession: '—',
    cues: [],
    notes: '',
    fields: [{ type: 'weight' }, { type: 'reps' }],
    sets: [
      { id: 'fbs-w-1', type: 'work', weight: 0, reps: '6-8', label: 'Work' },
      { id: 'fbs-w-2', type: 'work', weight: 0, reps: '6-8', label: 'Work' },
      { id: 'fbs-w-3', type: 'work', weight: 0, reps: '6-8', label: 'Work' },
      { id: 'fbs-w-4', type: 'work', weight: 0, reps: '6-8', label: 'Work' },
    ],
  },
  {
    id: 'fallback-acc',
    name: 'Accessory',
    category: 'accessory',
    prescription: '3 × 10-12',
    lastSession: '—',
    cues: [],
    notes: '',
    fields: [{ type: 'weight' }, { type: 'reps' }],
    sets: [
      { id: 'fba-w-1', type: 'work', weight: 0, reps: '10-12', label: 'Work' },
      { id: 'fba-w-2', type: 'work', weight: 0, reps: '10-12', label: 'Work' },
      { id: 'fba-w-3', type: 'work', weight: 0, reps: '10-12', label: 'Work' },
    ],
  },
];

// ── Build Exercise list from local programData (offline fallback) ──────────────
function buildTodayExercisesFromLocal(session: ProgramSession | null): Exercise[] {
  if (!session || session.sessionType === 'Off') return EXERCISES;
  const hasMainLift = !!session.mainLift && session.mainLift !== 'Rest Day';
  const exs: Exercise[] = [];

  if (hasMainLift) {
    const schemeMatch = session.topSetScheme.match(/^(\d+)[×x](\S+)/);
    const setCount = schemeMatch ? parseInt(schemeMatch[1]) : 4;
    const reps = schemeMatch ? schemeMatch[2].replace(/@.*$/, '').trim() : '3';
    const weightMatch = session.topSetScheme.match(/@\s*~?(\d+)/);
    const weight = weightMatch ? parseInt(weightMatch[1]) : 0;
    const liftName = session.mainLift.split('—')[0].split('(')[0].trim();
    // Determine badge: Speed days get 'speed', Heavy days get 'primary'
    const isDynamic = session.sessionType.toLowerCase().includes('de') ||
                      session.sessionType.toLowerCase().includes('dynamic') ||
                      session.sessionType.toLowerCase().includes('speed');
    exs.push({
      id: 'local-main',
      name: liftName,
    category: (isDynamic ? 'speed' : 'primary') as ExCategory,
      prescription: session.topSetScheme,
      lastSession: '—',
      cues: [],
      notes: session.coachingNotes || '',
      fields: [{ type: 'weight' }, { type: 'reps' }],
      sets: Array.from({ length: setCount }, (_, i) => ({
        id: `local-main-s${i}`,
        type: 'work' as SetType,
        weight,
        reps,
        label: 'Work',
      })),
    });
  }

  (session.supplementalWork || []).forEach((sup, idx) => {
    const m = sup.match(/^(.+?)\s+(\d+)[×x]([\d\-]+)/);
    if (!m) return;
    exs.push({
      id: `local-sup-${idx}`,
      name: m[1].trim(),
      category: 'supplemental' as ExCategory,
      prescription: `${m[2]}×${m[3]}`,
      lastSession: '—', cues: [], notes: '',
      fields: [{ type: 'weight' }, { type: 'reps' }],
      sets: Array.from({ length: parseInt(m[2]) }, (_, i) => ({
        id: `local-sup-${idx}-s${i}`, type: 'work' as SetType, weight: 0, reps: m[3], label: 'Work',
      })),
    });
  });

  (session.accessories || []).forEach((acc, idx) => {
    const m = acc.match(/^(.+?)\s+(\d+)[×x]([\d\-]+)/);
    if (!m) return;
    exs.push({
      id: `local-acc-${idx}`,
      name: m[1].trim(),
      category: 'accessory' as ExCategory,
      prescription: `${m[2]}×${m[3]}`,
      lastSession: '—', cues: [], notes: '',
      fields: [{ type: 'weight' }, { type: 'reps' }],
      sets: Array.from({ length: parseInt(m[2]) }, (_, i) => ({
        id: `local-acc-${idx}-s${i}`, type: 'work' as SetType, weight: 0, reps: m[3], label: 'Work',
      })),
    });
  });

  return exs.length > 0 ? exs : EXERCISES;
}

// ── Build Exercise list from API session data ──────────────────────────────────
function buildTodayExercisesFromApi(apiExercises: any[], sessionType?: string): Exercise[] {
  if (!apiExercises?.length) return EXERCISES;
  // Determine if this is a Speed session so main lift gets the right badge
  const isDynamic = sessionType
    ? sessionType.toLowerCase().includes('dynamic') || sessionType.toLowerCase().includes('speed')
    : false;

  return apiExercises
    .sort((a: any, b: any) => (a.order ?? 0) - (b.order ?? 0))
    .map((ex: any, idx: number) => {
      const mappedCategory = (ex.category === 'main'
        ? (isDynamic ? 'speed' : 'primary')
        : ex.category === 'supplemental' ? 'supplemental'
        : ex.category === 'prehab' ? 'prehab'
        : ex.category === 'warmup' ? 'warmup'
        : ex.category === 'cooldown' ? 'cooldown'
        : ex.category === 'gpp' ? 'gpp'
        : 'accessory') as ExCategory;

      // P2b: use stored fields[] first; fall back to defaultFields derivation
      const storedFields: FieldSpec[] | null = Array.isArray(ex.fields) && ex.fields.length > 0
        ? ex.fields as FieldSpec[]
        : null;
      const derivedFields = defaultFields(mappedCategory, ex.prescriptionType);
      const fields: FieldSpec[] = storedFields ?? derivedFields;

      return {
        id: ex.sessionExerciseId || `api-ex-${idx}`,
        name: (() => {
          const n = ex.name;
          const valid = n && typeof n === 'string' && n.trim().length >= 2 && /[a-zA-Z]/.test(n);
          if (!valid) console.log('[Today] Invalid exercise name from API:', JSON.stringify(n), 'category:', ex.category);
          return valid ? n.trim() : 'Exercise';
        })(),
        category: mappedCategory,
        prescription: ex.prescription || '',
        lastSession: ex.lastPerformance || ex.recentBest || '—',
        cues: ex.cues || [],
        notes: ex.notes || '',
        fields,
        sets: (() => {
          const builtSets = (ex.targetSets || []).map((s: any, si: number) => ({
            id: `${ex.sessionExerciseId || idx}-s${si}`,
            type: (s.setType === 'warmup' ? 'warmup' : 'work') as SetType,
            weight: parseFloat(s.targetLoad) || 0,
            reps: s.targetReps || '3',
            label: s.setType === 'warmup' ? 'Warm-Up' : 'Work',
          }));
          // BUG 3 fix: cooldown (and any category) may have no targetSets — synthesise one
          // so every exercise has at least one loggable row with an input box
          if (builtSets.length > 0) return builtSets;
          return [{
            id: `${ex.sessionExerciseId || idx}-s0`,
            type: 'work' as SetType,
            weight: 0,
            reps: ex.prescription?.match(/\d+/)?.[0] || '',
            label: 'Work',
          }];
        })(),
      };
    });
}

const WARMUP_STEPS = [
  { name: 'Band Pull-Aparts',      sets: '3 × 20',       note: 'Light band, scapular retraction focus' },
  { name: 'Shoulder Dislocates',   sets: '3 × 10',       note: 'Dowel or light band, full ROM' },
  { name: 'Scapular Wall Slides',  sets: '2 × 15',       note: 'Press low back firmly into wall' },
  { name: 'Face Pulls (warm-up)',  sets: '2 × 20',       note: 'High cable, external rotation at peak' },
  { name: 'Rotator Cuff ER / IR', sets: '2 × 15 each',  note: '3–5 lbs only, controlled tempo' },
];

// ── Phase 5: Parse API step strings → structured WarmupDrill objects ───────────
// Handles: "Hip circles — 10 reps each direction" and "Hip flexor stretch — 30s per side"
// Dual-format safe: accepts both string[] (API/fallback) and existing step objects.
function parseWarmupDrillsFromSteps(steps: string[]): WarmupDrill[] {
  return steps.map(step => {
    // Split on em-dash or double-hyphen separator
    const sepIdx = step.search(/\s+[—\-]{1,2}\s+/);
    const name   = sepIdx >= 0 ? step.slice(0, sepIdx).trim() : step.trim();
    const scheme = sepIdx >= 0 ? step.slice(sepIdx).replace(/^\s*[—\-]+\s*/, '').trim() : '';

    // Detect timed: "30s", "45 s", "1 min", etc.
    const timedMatch = scheme.match(/(\d+)\s*s\b/i);
    const minMatch   = scheme.match(/(\d+)\s*min/i);
    let durationSeconds: number | undefined;
    if (timedMatch)    durationSeconds = parseInt(timedMatch[1], 10);
    else if (minMatch) durationSeconds = parseInt(minMatch[1], 10) * 60;

    return {
      name,
      scheme,
      durationSeconds,
      prescriptionType: durationSeconds !== undefined ? 'timed' : 'reps',
    };
  });
}

// ── Phase 5: Generic/placeholder detection by name ────────────────────────────
const GENERIC_WARMUP_NAMES = new Set([
  'general warm-up', 'dynamic mobility', 'static stretching',
  'foam rolling', 'light cardio', 'general warm up',
]);
function isGenericWarmupName(name: string): boolean {
  return GENERIC_WARMUP_NAMES.has(name.toLowerCase().trim());
}

// ── P1 helper removed in P2b: fieldShape now lives on Exercise.fields ─────────
// (deriveFieldShape was here — deleted)

/** Convert WarmupDrill[] (warmupApi format) → Exercise[] (unified exercises format).
 *  Each drill gets one default set driven by the P2b fields model. */
function convertWarmupDrillsToExercises(drills: WarmupDrill[]): Exercise[] {
  return drills.map((drill, i) => {
    const fields: FieldSpec[] = drill.prescriptionType === 'timed'
      ? [{ type: 'time' }]
      : [{ type: 'reps' }];
    return {
      id: `warmup-api-${i}`,
      name: drill.name,
      category: 'warmup' as ExCategory,
      prescription: drill.scheme || '',
      lastSession: '—',
      cues: [],
      notes: '',
      fields,
      sets: [
        {
          id: `warmup-api-${i}-s0`,
          type: 'work' as SetType,
          weight: 0,
          reps: drill.scheme || '',
          label: 'Work',
        },
      ],
    };
  });
}

const BLOCK_LABELS: Record<number, string> = {
  1: 'FOUNDATION', 2: 'STRENGTH', 3: 'INTENSITY',
  4: 'VOLUME',     5: 'STRENGTH EMPHASIS', 6: 'PEAK PREP', 7: 'PIVOT',
};

const DAY_NUM: Record<string, number> = {
  Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6, Sunday: 7,
};

const SESSION_OBJECTIVES: Record<string, string> = {
  // ── New terminology (forward-compatible) ───────────────────────────────────
  'Heavy Upper':            'Build to a top set on a pressing variation. Add supplemental and accessory volume.',
  'Heavy Lower':            'Build to a top set on a lower body pattern. Build posterior chain supplemental volume.',
  'Speed Upper':            'Speed work at 50–60% of max. 8–10 sets of 3. Focus on bar speed and lockout.',
  'Speed Lower':            'Speed squats at ~55% and speed pulls at ~65%. Low reps, many sets. Explosive hip drive.',
  'Recovery / Conditioning':'Light aerobic conditioning. Maintain movement quality. Keep intensity low.',
  'Event Training':         'Event day. Train the implements themselves — technique and confidence before load.',
  // ── Legacy (backward-compatible for existing saved plans) ─────────────────
  'Max Effort Upper':       'Build to a top set on a pressing variation. Add support and accessory volume.',
  'Max Effort Lower':       'Build to a top set on a lower body pattern. Build posterior chain support volume.',
  'Dynamic Effort Upper':   'Speed work at 50–60% of max. 8–10 sets of 3. Focus on bar speed and lockout.',
  'Dynamic Effort Lower':   'Speed squats at ~55% and speed pulls at ~65%. Low reps, many sets. Explosive hip drive.',
  'Event Day':              'Strongman event training. Prioritize technique and confidence across all implements.',
  'Boxing / Recovery':      'Light aerobic conditioning. Maintain movement quality. Keep intensity low.',
};

const INJURY_MAP: Record<string, string[]> = {
  'Right hamstring / nerve compression': ['conventional deadlift', 'romanian deadlift', 'rdl', 'stiff-leg'],
  'Low back':          ['jefferson curl', 'spinal flexion', 'good morning'],
  'Left knee':         ['split squat', 'lunge', 'step-up', 'single-leg press'],
  'Left bicep strain': ['stone to shoulder', 'stone lap', 'axle clean'],
  'Shoulder history':  ['behind-neck', 'behind neck', 'snatch grip'],
};

// ── Helper Functions ──────────────────────────────────────────────────────────
// Takes the names of the exercises actually rendered on screen — the warning
// must reflect what the athlete is about to train, not a template session.
function getInjuryWarnings(exerciseNames: string[], injuryFlags: string[]): string[] {
  const warnings: string[] = [];
  const allWork = exerciseNames.join(' ').toLowerCase();
  for (const flag of injuryFlags) {
    const triggers = INJURY_MAP[flag];
    if (triggers?.some(t => allWork.includes(t))) {
      warnings.push(`⚠ ${flag.split('/')[0].trim()} — Review flagged movements in this session`);
    }
  }
  return warnings;
}

function getSetCircleColor(type: SetType, logged: boolean): string {
  if (logged) return TEAL;
  if (type === 'warmup') return '#666666';
  if (type === 'ramp') return BLUE;
  return COLORS.accent;
}

// ── Tracker mode helpers ────────────────────────────────────────────────────
const TRACKER_TYPE_ICONS: Record<string, string> = {
  weighted: 'weight-lifter',   timed: 'timer-outline',
  distance: 'run-fast',        height: 'arrow-up-bold-circle-outline',
  calories: 'fire',            emom: 'clock-outline',
  amrap: 'repeat-variant',     for_time: 'timer-sand',
};

function formatTrackerSummary(sets: any[], prescriptionType: string): string {
  const n  = sets.length;
  const pt = prescriptionType || 'weighted';
  if (n === 0) return '0 sets';
  switch (pt) {
    case 'weighted': case 'emom': case 'amrap': case 'for_time': {
      const ws  = sets.map((s: any) => s.weight).filter((w: number) => w > 0);
      const rs  = sets.map((s: any) => s.rpe).filter((r: number) => r > 0);
      const wStr = ws.length === 0 ? '' : ws.length === 1 || Math.min(...ws) === Math.max(...ws)
        ? `${Math.max(...ws)} lbs` : `${Math.min(...ws)}–${Math.max(...ws)} lbs`;
      const rStr = rs.length > 0 ? ` · top RPE ${Math.max(...rs)}` : '';
      return `${n} set${n !== 1 ? 's' : ''}${wStr ? ' · ' + wStr : ''}${rStr}`;
    }
    case 'timed': {
      const ds = sets.map((s: any) => s.duration || 0).filter((d: number) => d > 0);
      const fmt = (d: number) => d >= 60 ? `${Math.round(d / 60)}min` : `${d}sec`;
      if (ds.length === 0) return `${n} set${n !== 1 ? 's' : ''}`;
      const lo = Math.min(...ds); const hi = Math.max(...ds);
      return `${n} set${n !== 1 ? 's' : ''} · ${lo === hi ? fmt(lo) : `${fmt(lo)}–${fmt(hi)}`}`;
    }
    case 'distance': {
      const ds = sets.map((s: any) => s.distance || 0).filter((d: number) => d > 0);
      if (ds.length === 0) return `${n} set${n !== 1 ? 's' : ''}`;
      const unit = sets[0]?.unit || 'ft';
      const lo = Math.min(...ds); const hi = Math.max(...ds);
      return `${n} set${n !== 1 ? 's' : ''} · ${lo === hi ? `${lo} ${unit}` : `${lo}–${hi} ${unit}`}`;
    }
    case 'height': {
      const hs = sets.map((s: any) => s.weight || 0).filter((h: number) => h > 0);
      if (hs.length === 0) return `${n} set${n !== 1 ? 's' : ''}`;
      const unit = sets[0]?.unit || 'in';
      const lo = Math.min(...hs); const hi = Math.max(...hs);
      return `${n} set${n !== 1 ? 's' : ''} · ${lo === hi ? `${lo} ${unit}` : `${lo}–${hi} ${unit}`}`;
    }
    case 'calories': {
      const total = sets.reduce((a: number, s: any) => a + (s.reps || 0), 0);
      return `${n} set${n !== 1 ? 's' : ''}${total > 0 ? ` · ${total} cal` : ''}`;
    }
    default: return `${n} set${n !== 1 ? 's' : ''}`;
  }
}

// ── Tracker ↔ ExerciseCard conversion helpers ─────────────────────────────────
/** Infer FieldSpec[] for a tracker exercise from its prescriptionType */
function inferFieldsFromPrescriptionType(pt: string, log?: any): FieldSpec[] {
  switch (pt) {
    case 'timed':    return [{ type: 'time' }];
    case 'distance': return [{ type: 'distance', unit: (log?.unit as string) || 'ft' }, { type: 'weight' }];
    case 'calories': return [{ type: 'calories' }];
    case 'height':   return [{ type: 'weight' }, { type: 'reps' }];
    default:         return [{ type: 'weight' }, { type: 'reps' }]; // weighted/emom/amrap/for_time
  }
}

/** Convert week-0 log records into Exercise[] + session groupings + pre-populated state maps.
 *  text_note entries are excluded — they stay as read-only note cards.
 *  For tracker sets: setId === logEntryId (the MongoDB _id string).
 *  Logs are grouped first by sessionId (fallback '__legacy__' for pre-sessionId entries),
 *  then by exercise name within each session — matching the DB insertion order. */
function trackerLogsToExercises(logs: any[]): {
  exercises: Exercise[];
  sessionGroups: TrackerSessionGroup[];
  loggedSetIds: Set<string>;
  setValuesMap: Record<string, SetValueMap>;
  logEntryIdsMap: Record<string, string>;
  notesByExerciseId: Record<string, string>;
} {
  const LEGACY_SESSION_ID = '__legacy__';
  const exerciseLogs = logs.filter((l: any) => l.prescriptionType !== 'text_note');

  // ── Step 1: Group logs by sessionId, preserving DB insertion order ──────
  const sessionMap = new Map<string, { title: string | null; logs: any[] }>();
  for (const log of exerciseLogs) {
    const sid = (log.sessionId as string | undefined) || LEGACY_SESSION_ID;
    if (!sessionMap.has(sid)) {
      sessionMap.set(sid, { title: (log.sessionTitle as string | null) || null, logs: [] });
    }
    sessionMap.get(sid)!.logs.push(log);
  }

  const exercises: Exercise[] = [];
  const sessionGroups: TrackerSessionGroup[] = [];
  const loggedSetIds   = new Set<string>();
  const setValuesMap:     Record<string, SetValueMap> = {};
  const logEntryIdsMap:   Record<string, string>      = {};
  const notesByExerciseId: Record<string, string>     = {};

  for (const [sid, { title, logs: sessionLogs }] of sessionMap.entries()) {
    // ── Step 2: Within session, group by exercise name preserving order ──
    const groupMap = new Map<string, any[]>();
    for (const log of sessionLogs) {
      const key = (log.exercise as string) || '__unknown__';
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key)!.push(log);
    }

    // ── Step 2b: Sort exercises within session by exerciseOrder ─────────────
    // Falls back to DB insertion order when exerciseOrder is null/undefined
    // (legacy entries or entries added before this feature).
    const sortedGroups = [...groupMap.entries()].sort(([, logsA], [, logsB]) => {
      const orderA = (logsA[0]?.exerciseOrder as number | null | undefined) ?? Number.MAX_SAFE_INTEGER;
      const orderB = (logsB[0]?.exerciseOrder as number | null | undefined) ?? Number.MAX_SAFE_INTEGER;
      return orderA - orderB;
    });

    const sessionExerciseIds: string[] = [];

    for (const [exerciseName, exLogs] of sortedGroups) {
      const pt = (exLogs[0]?.prescriptionType as string) || 'weighted';
      // Include sessionId in exId so the same exercise name in different sessions
      // gets distinct IDs and doesn't collide in state maps.
      const exId  = `tracker-ex-${sid}-${exerciseName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
      // Read stored fieldShape first — falls back to inference for new/legacy exercises.
      // This is how user-chosen fields (e.g. reps → RPE) survive a reload.
      const storedFields = exLogs[0]?.fieldShape as FieldSpec[] | null | undefined;
      const fields: FieldSpec[] = (Array.isArray(storedFields) && storedFields.length > 0)
        ? storedFields
        : inferFieldsFromPrescriptionType(pt, exLogs[0]);
      const category: ExCategory = (pt === 'timed' || pt === 'distance' || pt === 'calories') ? 'gpp' : 'supplemental';

      const sets: ExSet[] = exLogs.map((log: any, i: number) => {
        const setId      = (log.id || log._id) as string;
        const isCompleted = log.completed === 'yes';

        // Only mark as logged when the DB entry is confirmed completed.
        // Entries saved as 'no' (scanned prescriptions) render as fillable targets.
        if (isCompleted) loggedSetIds.add(setId);

        // Always register in logEntryIdsMap — needed for update path in handleTrackerLog.
        logEntryIdsMap[setId] = setId; // tracker: setId IS the log entry id

        // Always pre-fill values: for completed sets these are the recorded actuals;
        // for incomplete sets these are the prescribed targets shown as starting inputs.
        // Timed sets from the New Session screen store duration + durationUnit,
        // not elapsedTime — read both so the time never renders blank here.
        const timedSecs = log.elapsedTime
          ? Number(log.elapsedTime)
          : (log.duration
              ? (String(log.durationUnit || 'sec').startsWith('min')
                  ? Number(log.duration) * 60
                  : Number(log.duration))
              : 0);
        setValuesMap[setId] = {
          weight:  log.weight > 0   ? String(log.weight)       : '',
          reps:    log.reps > 0     ? String(log.reps)         : '',
          ...(log.rpe > 0           ? { rpe:         String(log.rpe)          } : {}),
          ...(timedSecs > 0         ? { timeElapsed:  String(Math.round(timedSecs)) } : {}),
          ...(log.distance          ? { distance:     String(log.distance)     } : {}),
          ...(log.calories          ? { calories:     String(log.calories)     } : {}),
          ...(log.weightUnit        ? { weightUnit:   log.weightUnit           } : {}),
        };

        return {
          id:     setId,
          type:   'work' as SetType,
          weight: log.weight || 0,
          reps:   String(log.reps || ''),
          label:  `Set ${i + 1}`,
        };
      });

      exercises.push({
        id: exId, name: exerciseName, category,
        prescription: '', lastSession: '', cues: [], notes: '',
        sets, fields,
      });

      // Persist the first non-empty note found for this exercise (fire-and-forget on load)
      const savedNote = exLogs.find((l: any) => l.notes)?.notes || '';
      if (savedNote) notesByExerciseId[exId] = savedNote;

      sessionExerciseIds.push(exId);
    }

    sessionGroups.push({ sessionId: sid, sessionTitle: title, exerciseIds: sessionExerciseIds });
  }

  return { exercises, sessionGroups, loggedSetIds, setValuesMap, logEntryIdsMap, notesByExerciseId };
}

// ── Tracker session group (maps a session's exercises for multi-session rendering) ──
interface TrackerSessionGroup {
  sessionId: string;         // stable key from DB ('__legacy__' for entries without one)
  sessionTitle: string | null;
  exerciseIds: string[];     // ordered exercise IDs within this session
}

function getCategoryStyle(cat: ExCategory): { bg: string; text: string; label: string } {
  return ({
    primary:      { bg: COLORS.accent + '25',      text: COLORS.accent,         label: 'Primary' },
    speed:        { bg: BLUE + '25',               text: BLUE,                  label: 'Speed' },
    supplemental: { bg: COLORS.text.muted + '25',  text: COLORS.text.secondary, label: 'Support' },
    accessory:    { bg: COLORS.surfaceHighlight,   text: COLORS.text.secondary, label: 'Accessory' },
    prehab:       { bg: TEAL + '25',              text: TEAL,                  label: 'Injury Prevention' },
    warmup:       { bg: '#4DCEA620',              text: '#4DCEA6',             label: 'Warm Up' },
    cooldown:     { bg: '#5B9CF520',              text: '#5B9CF5',             label: 'Cooldown' },
    gpp:          { bg: '#FFA72625',              text: '#FFA726',             label: 'Conditioning' },
  } as Record<ExCategory, { bg: string; text: string; label: string }>)[cat] || { bg: COLORS.surfaceHighlight, text: COLORS.text.secondary, label: cat };
}

// ── REST Period Configuration ─────────────────────────────────────────────────
const REST_CONFIG: Record<ExCategory, { options: number[]; default: number; color: string }> = {
  primary:      { options: [180, 300, 420, 600], default: 300, color: '#C9A84C' },
  speed:        { options: [30, 45, 60, 90],     default: 45,  color: '#5B9CF5' },
  supplemental: { options: [60, 120, 180, 300],  default: 120, color: '#888888' },
  accessory:    { options: [45, 60, 75, 90],     default: 60,  color: '#888888' },
  prehab:       { options: [30, 45, 60],         default: 45,  color: '#4DCEA6' },
  warmup:       { options: [30, 45, 60],         default: 30,  color: '#4DCEA6' },
  cooldown:     { options: [30, 45, 60],         default: 45,  color: '#5B9CF5' },
  gpp:          { options: [60, 120, 180, 300],  default: 120, color: '#FFA726' },
};

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Whole-workout elapsed display — grows into h:mm:ss past the hour, where the
// rest timer's mm:ss would read as a (very long) set of minutes.
function formatElapsed(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

// ── ReadinessModal ────────────────────────────────────────────────────────────
interface ReadinessModalProps {
  visible: boolean;
  onSubmit: (data: { sleepQuality: number; soreness: number; moodEnergy: number }) => void;
  onSkip: () => void;
}
function ReadinessModal({ visible, onSubmit, onSkip }: ReadinessModalProps) {
  const [sleep, setSleep]   = useState(3);
  const [sore, setSore]     = useState(3);
  const [mood, setMood]     = useState(3);
  const slideAnim = useRef(new Animated.Value(800)).current;

  const handleShow = () => {
    setSleep(3); setSore(3); setMood(3);
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, damping: 20, stiffness: 200 }).start();
  };
  const handleHide = (cb?: () => void) =>
    Animated.timing(slideAnim, { toValue: 800, duration: 220, useNativeDriver: true }).start(() => cb?.());

  const handleSubmit = () => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    handleHide(() => onSubmit({ sleepQuality: sleep, soreness: sore, moodEnergy: mood }));
  };
  const handleSkip = () => handleHide(onSkip);

  const SCORE_LABELS = ['', 'Poor', 'Below avg', 'Average', 'Good', 'Great'];

  const SliderRow = ({
    label, emoji, value, setValue, leftLabel, rightLabel,
  }: { label: string; emoji: string; value: number; setValue: (v: number) => void; leftLabel: string; rightLabel: string }) => (
    <View style={rm.sliderBlock}>
      <View style={rm.sliderHeader}>
        <Text style={rm.sliderEmoji}>{emoji}</Text>
        <Text style={rm.sliderLabel}>{label}</Text>
        <View style={[rm.scorePill, { backgroundColor: value >= 4 ? TEAL + '30' : value <= 2 ? '#EF535025' : COLORS.accent + '25' }]}>
          <Text style={[rm.scoreText, { color: value >= 4 ? TEAL : value <= 2 ? '#EF5350' : COLORS.accent }]}>
            {SCORE_LABELS[value]}
          </Text>
        </View>
      </View>
      <View style={rm.dotRow}>
        {[1, 2, 3, 4, 5].map(v => (
          <TouchableOpacity
            key={v}
            style={[rm.dot, value === v && rm.dotActive, { backgroundColor: value >= v ? (v >= 4 ? TEAL : v <= 2 ? '#EF5350' : COLORS.accent) : COLORS.border }]}
            onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); setValue(v); }}
            activeOpacity={0.7}
          >
            <Text style={[rm.dotNum, { color: value >= v ? COLORS.primary : COLORS.text.muted }]}>{v}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <View style={rm.dotLabels}>
        <Text style={rm.dotLabelText}>{leftLabel}</Text>
        <Text style={rm.dotLabelText}>{rightLabel}</Text>
      </View>
    </View>
  );

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onShow={handleShow}>
      <View style={rm.overlay}>
        <Animated.View style={[rm.sheet, { transform: [{ translateY: slideAnim }] }]}>
          <View style={rm.handleWrap}><View style={rm.handle} /></View>

          <View style={rm.header}>
            <View style={rm.headerIcon}>
              <MaterialCommunityIcons name="lightning-bolt" size={18} color={COLORS.accent} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={rm.headerTitle}>Pre-Session Check-In</Text>
              <Text style={rm.headerSub}>How are you feeling today?</Text>
            </View>
            <TouchableOpacity onPress={handleSkip} style={rm.skipBtn}>
              <Text style={rm.skipText}>Skip</Text>
            </TouchableOpacity>
          </View>

          <ScrollView style={rm.body} showsVerticalScrollIndicator={false}>
            <SliderRow
              label="Sleep Quality"  emoji="😴"
              value={sleep}  setValue={setSleep}
              leftLabel="Poor"  rightLabel="Great"
            />
            <SliderRow
              label="Muscle Soreness"  emoji="💪"
              value={sore}  setValue={setSore}
              leftLabel="Very sore"  rightLabel="Fully fresh"
            />
            <SliderRow
              label="Mood & Energy"  emoji="⚡"
              value={mood}  setValue={setMood}
              leftLabel="Low"  rightLabel="Fired up"
            />
            <TouchableOpacity style={rm.submitBtn} onPress={handleSubmit} activeOpacity={0.85}>
              <MaterialCommunityIcons name="flag-checkered" size={18} color={COLORS.primary} />
              <Text style={rm.submitText}>READY — START SESSION</Text>
            </TouchableOpacity>
            <View style={{ height: 24 }} />
          </ScrollView>
        </Animated.View>
      </View>
    </Modal>
  );
}

const rm = StyleSheet.create({
  overlay:    { flex: 1, backgroundColor: 'rgba(0,0,0,0.8)', justifyContent: 'flex-end' },
  sheet:      { backgroundColor: COLORS.surface, borderTopLeftRadius: 28, borderTopRightRadius: 28, maxHeight: '88%' },
  handleWrap: { alignItems: 'center', paddingTop: 12, paddingBottom: 4 },
  handle:     { width: 40, height: 4, borderRadius: 2, backgroundColor: COLORS.border },
  header:     { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.lg, gap: SPACING.md, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  headerIcon: { width: 36, height: 36, borderRadius: 18, backgroundColor: COLORS.accent + '20', justifyContent: 'center', alignItems: 'center' },
  headerTitle:{ fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary },
  headerSub:  { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginTop: 2 },
  skipBtn:    { padding: 8 },
  skipText:   { fontSize: FONTS.sizes.sm, color: COLORS.text.muted },
  body:       { paddingHorizontal: SPACING.lg, paddingTop: SPACING.lg },
  sliderBlock:{ marginBottom: SPACING.xl },
  sliderHeader:{ flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: SPACING.md },
  sliderEmoji:{ fontSize: 20 },
  sliderLabel:{ fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, flex: 1 },
  scorePill:  { paddingHorizontal: 10, paddingVertical: 3, borderRadius: RADIUS.full },
  scoreText:  { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, letterSpacing: 0.5 },
  dotRow:     { flexDirection: 'row', gap: SPACING.sm, justifyContent: 'space-between' },
  dot:        { flex: 1, height: 44, borderRadius: RADIUS.md, justifyContent: 'center', alignItems: 'center', borderWidth: 1.5, borderColor: 'transparent' },
  dotActive:  { borderWidth: 2 },
  dotNum:     { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy },
  dotLabels:  { flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 },
  dotLabelText:{ fontSize: 10, color: COLORS.text.muted },
  submitBtn:  { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.accent, borderRadius: RADIUS.lg, paddingVertical: 16, gap: SPACING.sm, marginTop: SPACING.md },
  submitText: { color: COLORS.primary, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, letterSpacing: 1 },
});

// ── PainReportModal ───────────────────────────────────────────────────────────
const BODY_REGIONS = [
  'Lower Back', 'Upper Back', 'Knee', 'Hip / Glute', 'Shoulder',
  'Elbow', 'Wrist', 'Hamstring', 'Quad', 'Calf / Achilles',
  'Neck / Traps', 'Pec / Chest', 'SI Joint / Pelvis',
];
const PAIN_TYPES = [
  { label: 'Sharp',   color: '#EF5350', desc: 'Stabbing or acute' },
  { label: 'Dull',    color: '#FF9800', desc: 'Deep persistent ache' },
  { label: 'Aching',  color: '#FFC107', desc: 'Broad soreness' },
  { label: 'Burning', color: '#FF7043', desc: 'Heat / nerve-like' },
];
const PAIN_TIMINGS = [
  { value: 'during', label: 'During', icon: 'timer-outline' },
  { value: 'after',  label: 'After',  icon: 'clock-outline' },
  { value: 'both',   label: 'Both',   icon: 'clock-alert-outline' },
];

interface PainModalProps {
  visible: boolean;
  exerciseName: string;
  sessionType: string;
  onClose: () => void;
  onSubmit: (data: { bodyRegion: string; painType: string; intensity: number; timing: string }) => void;
}
function PainReportModal({ visible, exerciseName, sessionType, onClose, onSubmit }: PainModalProps) {
  const [step, setStep]         = useState<1 | 2 | 3>(1);
  const [region, setRegion]     = useState('');
  const [painType, setPainType] = useState('');
  const [intensity, setIntensity] = useState(5);
  const [timing, setTiming]     = useState('during');
  const [submitting, setSubmitting] = useState(false);
  const slideAnim = useRef(new Animated.Value(800)).current;

  const handleShow = () => {
    setStep(1); setRegion(''); setPainType(''); setIntensity(5); setTiming('during');
    setSubmitting(false);
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, damping: 20, stiffness: 200 }).start();
  };
  const handleHide = (cb?: () => void) =>
    Animated.timing(slideAnim, { toValue: 800, duration: 220, useNativeDriver: true }).start(() => cb?.());

  const handleClose = () => handleHide(onClose);

  const handleRegionSelect = (r: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setRegion(r); setStep(2);
  };
  const handleTypeSelect = (t: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setPainType(t); setStep(3);
  };
  const handleSubmit = () => {
    if (submitting) return;
    setSubmitting(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    handleHide(() => onSubmit({ bodyRegion: region, painType, intensity, timing }));
  };

  const INTENSITY_COLOR = intensity >= 7 ? '#EF5350' : intensity >= 4 ? '#FF9800' : TEAL;

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onShow={handleShow}>
      <Pressable style={pm.overlay} onPress={step === 1 ? handleClose : undefined}>
        <Animated.View style={[pm.sheet, { transform: [{ translateY: slideAnim }] }]}>
          <Pressable onPress={e => e.stopPropagation()}>
            <View style={pm.handleWrap}><View style={pm.handle} /></View>
            <View style={pm.header}>
              {step > 1 ? (
                <TouchableOpacity onPress={() => setStep(s => Math.max(1, s - 1) as 1 | 2 | 3)} style={pm.backBtn}>
                  <MaterialCommunityIcons name="arrow-left" size={20} color={COLORS.text.secondary} />
                </TouchableOpacity>
              ) : <View style={pm.backBtn} />}
              <View style={pm.headerCenter}>
                <Text style={pm.headerTitle}>Report Pain</Text>
                <Text style={pm.headerSub} numberOfLines={1}>{exerciseName}</Text>
              </View>
              <TouchableOpacity onPress={handleClose} style={pm.backBtn}>
                <MaterialCommunityIcons name="close" size={20} color={COLORS.text.muted} />
              </TouchableOpacity>
            </View>

            {/* Step indicator */}
            <View style={pm.stepRow}>
              {[1, 2, 3].map(s => (
                <View key={s} style={[pm.stepDot, step >= s && pm.stepDotActive]} />
              ))}
            </View>

            <ScrollView style={pm.body} showsVerticalScrollIndicator={false}>
              {step === 1 && (
                <View>
                  <Text style={pm.prompt}>Where does it hurt?</Text>
                  <View style={pm.chipGrid}>
                    {BODY_REGIONS.map(r => (
                      <TouchableOpacity
                        key={r}
                        style={[pm.chip, region === r && pm.chipActive]}
                        onPress={() => handleRegionSelect(r)}
                        activeOpacity={0.8}
                      >
                        <Text style={[pm.chipText, region === r && pm.chipTextActive]}>{r}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
              )}

              {step === 2 && (
                <View>
                  <Text style={pm.prompt}>What kind of pain?</Text>
                  <View style={pm.typeGrid}>
                    {PAIN_TYPES.map(t => (
                      <TouchableOpacity
                        key={t.label}
                        style={[pm.typeCard, painType === t.label && { borderColor: t.color, backgroundColor: t.color + '15' }]}
                        onPress={() => handleTypeSelect(t.label)}
                        activeOpacity={0.8}
                      >
                        <Text style={[pm.typeLabel, { color: t.color }]}>{t.label}</Text>
                        <Text style={pm.typeDesc}>{t.desc}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
              )}

              {step === 3 && (
                <View>
                  <Text style={pm.prompt}>Intensity & timing</Text>

                  {/* Intensity bubbles */}
                  <Text style={pm.subLabel}>How bad is it? ({intensity}/10)</Text>
                  <View style={pm.intensityRow}>
                    {[1,2,3,4,5,6,7,8,9,10].map(v => (
                      <TouchableOpacity
                        key={v}
                        style={[
                          pm.intBubble,
                          intensity === v && { backgroundColor: INTENSITY_COLOR, borderColor: INTENSITY_COLOR },
                          intensity > v && { backgroundColor: INTENSITY_COLOR + '40', borderColor: INTENSITY_COLOR + '80' },
                        ]}
                        onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); setIntensity(v); }}
                        activeOpacity={0.7}
                      >
                        <Text style={[pm.intNum, intensity >= v && { color: intensity === v ? COLORS.primary : INTENSITY_COLOR }]}>{v}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                  <View style={pm.intensityLabels}>
                    <Text style={pm.intLabel}>Mild</Text>
                    <Text style={pm.intLabel}>Severe</Text>
                  </View>

                  {/* Timing */}
                  <Text style={pm.subLabel}>When did it occur?</Text>
                  <View style={pm.timingRow}>
                    {PAIN_TIMINGS.map(t => (
                      <TouchableOpacity
                        key={t.value}
                        style={[pm.timingChip, timing === t.value && pm.timingChipActive]}
                        onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); setTiming(t.value); }}
                        activeOpacity={0.8}
                      >
                        <MaterialCommunityIcons name={t.icon as any} size={15} color={timing === t.value ? COLORS.primary : COLORS.text.secondary} />
                        <Text style={[pm.timingText, timing === t.value && pm.timingTextActive]}>{t.label}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  <TouchableOpacity style={pm.submitBtn} onPress={handleSubmit} disabled={submitting} activeOpacity={0.85}>
                    <MaterialCommunityIcons name="alert-circle" size={17} color={COLORS.primary} />
                    <Text style={pm.submitText}>LOG PAIN REPORT</Text>
                  </TouchableOpacity>
                </View>
              )}
              <View style={{ height: 40 }} />
            </ScrollView>
          </Pressable>
        </Animated.View>
      </Pressable>
    </Modal>
  );
}

const pm = StyleSheet.create({
  overlay:   { flex: 1, backgroundColor: 'rgba(0,0,0,0.78)', justifyContent: 'flex-end' },
  sheet:     { backgroundColor: COLORS.surface, borderTopLeftRadius: 28, borderTopRightRadius: 28, maxHeight: '88%' },
  handleWrap:{ alignItems: 'center', paddingTop: 12, paddingBottom: 4 },
  handle:    { width: 40, height: 4, borderRadius: 2, backgroundColor: COLORS.border },
  header:    { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  backBtn:   { width: 36, height: 36, justifyContent: 'center', alignItems: 'center' },
  headerCenter:{ flex: 1, alignItems: 'center' },
  headerTitle: { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary },
  headerSub:   { fontSize: FONTS.sizes.xs, color: '#EF5350', fontWeight: FONTS.weights.semibold, marginTop: 2 },
  stepRow:   { flexDirection: 'row', justifyContent: 'center', gap: 6, paddingVertical: 10 },
  stepDot:   { width: 6, height: 6, borderRadius: 3, backgroundColor: COLORS.border },
  stepDotActive:{ backgroundColor: '#EF5350' },
  body:      { paddingHorizontal: SPACING.lg, paddingTop: SPACING.sm },
  prompt:    { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, marginBottom: SPACING.md },
  subLabel:  { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.secondary, marginBottom: SPACING.sm, marginTop: SPACING.md },
  chipGrid:  { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  chip:      { paddingHorizontal: 14, paddingVertical: 9, borderRadius: RADIUS.full, borderWidth: 1.5, borderColor: COLORS.border, backgroundColor: COLORS.primary },
  chipActive:{ borderColor: '#EF5350', backgroundColor: '#EF535020' },
  chipText:  { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, fontWeight: FONTS.weights.semibold },
  chipTextActive:{ color: '#EF5350' },
  typeGrid:  { gap: SPACING.sm },
  typeCard:  { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, padding: SPACING.md, borderRadius: RADIUS.lg, borderWidth: 1.5, borderColor: COLORS.border, backgroundColor: COLORS.primary },
  typeLabel: { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, width: 70 },
  typeDesc:  { fontSize: FONTS.sizes.sm, color: COLORS.text.muted },
  intensityRow:  { flexDirection: 'row', gap: 4, flexWrap: 'wrap' },
  intBubble:     { width: 36, height: 36, borderRadius: 18, borderWidth: 1.5, borderColor: COLORS.border, justifyContent: 'center', alignItems: 'center' },
  intNum:        { fontSize: 12, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted },
  intensityLabels:{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 },
  intLabel:  { fontSize: 10, color: COLORS.text.muted },
  timingRow: { flexDirection: 'row', gap: SPACING.sm },
  timingChip:{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10, borderRadius: RADIUS.lg, borderWidth: 1.5, borderColor: COLORS.border, backgroundColor: COLORS.primary },
  timingChipActive: { borderColor: '#EF5350', backgroundColor: '#EF535020' },
  timingText:{ fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.secondary },
  timingTextActive: { color: '#EF5350' },
  submitBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, backgroundColor: '#EF5350', borderRadius: RADIUS.lg, paddingVertical: 15, marginTop: SPACING.lg },
  submitText:{ color: COLORS.primary, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, letterSpacing: 1 },
});

// ── AdjustModal ───────────────────────────────────────────────────────────────
interface AdjustModalProps {
  visible: boolean;
  exerciseKey: string;
  exerciseName: string;
  onClose: () => void;
  onConfirm: (key: string, original: string, replacement: string, reason: AdjustReason) => void;
}
function AdjustModal({ visible, exerciseKey, exerciseName, onClose, onConfirm }: AdjustModalProps) {
  const [step, setStep]                 = useState<1 | 2>(1);
  const [selectedReason, setReason]     = useState<AdjustReason | null>(null);
  const [alternatives, setAlternatives] = useState<Alternative[]>([]);
  const [selectedAlt, setSelectedAlt]   = useState<Alternative | null>(null);
  const slideAnim = useRef(new Animated.Value(700)).current;

  const handleShow = () => {
    setStep(1); setReason(null); setAlternatives([]); setSelectedAlt(null);
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, damping: 20, stiffness: 200 }).start();
  };
  const handleHide = (cb?: () => void) => {
    Animated.timing(slideAnim, { toValue: 700, duration: 220, useNativeDriver: true }).start(() => cb?.());
  };
  const handleClose = () => handleHide(onClose);

  const handleReasonSelect = (r: AdjustReason) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setReason(r);
    setAlternatives(getAlternatives(extractExerciseName(exerciseName), r));
    setSelectedAlt(null);
    setStep(2);
  };
  const handleAltSelect = (alt: Alternative) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setSelectedAlt(alt);
  };
  const handleConfirm = () => {
    if (!selectedAlt || !selectedReason) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    handleHide(() => onConfirm(exerciseKey, exerciseName, selectedAlt.name, selectedReason));
  };

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onShow={handleShow} onRequestClose={handleClose}>
      <Pressable style={m.overlay} onPress={step === 1 ? handleClose : undefined}>
        <Animated.View style={[m.sheet, { transform: [{ translateY: slideAnim }] }]}>
          <Pressable onPress={e => e.stopPropagation()}>
            <View style={m.handleWrap}><View style={m.handle} /></View>
            <View style={m.header}>
              {step === 2 ? (
                <TouchableOpacity onPress={() => { setStep(1); setSelectedAlt(null); }} style={m.backBtn}>
                  <MaterialCommunityIcons name="arrow-left" size={20} color={COLORS.text.secondary} />
                </TouchableOpacity>
              ) : <View style={m.backBtn} />}
              <View style={m.headerCenter}>
                <Text style={m.headerTitle}>Adjust Exercise</Text>
                <Text style={m.headerSub} numberOfLines={1}>{extractExerciseName(exerciseName)}</Text>
              </View>
              <TouchableOpacity onPress={handleClose} style={m.closeBtn}>
                <MaterialCommunityIcons name="close" size={20} color={COLORS.text.muted} />
              </TouchableOpacity>
            </View>

            {step === 1 && (
              <View style={m.body}>
                <Text style={m.prompt}>Why are you swapping this one?</Text>
                <View style={m.pillGrid}>
                  {ADJUST_REASONS.map(r => (
                    <TouchableOpacity key={r} style={[m.reasonPill, selectedReason === r && m.reasonPillActive]} onPress={() => handleReasonSelect(r)}>
                      <MaterialCommunityIcons name={REASON_ICONS[r] as any} size={16} color={selectedReason === r ? COLORS.primary : COLORS.accent} style={{ marginRight: 6 }} />
                      <Text style={[m.reasonPillText, selectedReason === r && m.reasonPillTextActive]}>{r}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>
            )}

            {step === 2 && selectedReason && (
              <View style={m.body}>
                <View style={m.reasonChip}>
                  <MaterialCommunityIcons name={REASON_ICONS[selectedReason] as any} size={13} color={COLORS.accent} />
                  <Text style={m.reasonChipText}>{selectedReason}</Text>
                </View>
                <Text style={m.prompt}>Your coach&apos;s picks:</Text>
                <View style={m.altList}>
                  {alternatives.map((alt, i) => {
                    const isSel = selectedAlt?.name === alt.name;
                    return (
                      <TouchableOpacity key={alt.name} style={[m.altCard, isSel && m.altCardSelected]} onPress={() => handleAltSelect(alt)} activeOpacity={0.8}>
                        <View style={m.altRankBadge}><Text style={m.altRankText}>{i + 1}</Text></View>
                        <View style={m.altInfo}>
                          <Text style={[m.altName, isSel && m.altNameSelected]}>{alt.name}</Text>
                          <View style={m.altEquipRow}>
                            <MaterialCommunityIcons name="dumbbell" size={11} color={COLORS.text.muted} />
                            <Text style={m.altEquip}> {alt.equipment}</Text>
                          </View>
                          <Text style={m.altIntentNote}>{alt.intentNote}</Text>
                        </View>
                        <View style={[m.altRadio, isSel && m.altRadioSelected]}>
                          {isSel && <View style={m.altRadioInner} />}
                        </View>
                      </TouchableOpacity>
                    );
                  })}
                </View>
                <TouchableOpacity style={[m.confirmBtn, !selectedAlt && m.confirmBtnDisabled]} onPress={handleConfirm} disabled={!selectedAlt} activeOpacity={0.85}>
                  <MaterialCommunityIcons name="swap-horizontal" size={18} color={selectedAlt ? COLORS.primary : COLORS.text.muted} />
                  <Text style={[m.confirmBtnText, !selectedAlt && m.confirmBtnTextDisabled]}>CONFIRM SWAP</Text>
                </TouchableOpacity>
              </View>
            )}
          </Pressable>
        </Animated.View>
      </Pressable>
    </Modal>
  );
}

// ── RestSelector ──────────────────────────────────────────────────────────────
// ── RestSelector — Phase 3: single REST pill (tap → CustomRestModal) ──────────
function RestSelector({
  category, selectedSeconds, onCustom,
}: {
  category: ExCategory;
  selectedSeconds: number | undefined;
  onSelect: (seconds: number) => void; // kept for type-compat, unused in pill
  onCustom: () => void;
}) {
  const cfg      = REST_CONFIG[category];
  const active   = selectedSeconds !== undefined ? selectedSeconds : cfg.default;
  const isCustom = selectedSeconds !== undefined && selectedSeconds !== cfg.default;

  return (
    <TouchableOpacity
      style={rs.row}
      onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); onCustom(); }}
      activeOpacity={0.7}
    >
      <MaterialCommunityIcons name="timer-sand" size={12} color={COLORS.text.muted} />
      <Text style={rs.label}>REST</Text>
      <View style={[rs.pill, isCustom && { borderColor: cfg.color }]}>
        <Text style={[rs.pillTime, { color: isCustom ? cfg.color : COLORS.text.secondary }]}>
          {formatTime(active)}
        </Text>
        <MaterialCommunityIcons
          name="pencil-outline"
          size={11}
          color={isCustom ? cfg.color : COLORS.text.muted}
        />
      </View>
      {isCustom && (
        <Text style={rs.defaultNote}>default: {formatTime(cfg.default)}</Text>
      )}
    </TouchableOpacity>
  );
}
const rs = StyleSheet.create({
  row:         { flexDirection: 'row', alignItems: 'center', paddingVertical: SPACING.sm, paddingHorizontal: SPACING.lg, borderTopWidth: 1, borderTopColor: COLORS.border + '60', gap: SPACING.sm },
  label:       { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 1.5 },
  pill:        { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 5, borderRadius: RADIUS.full, borderWidth: 1, borderColor: COLORS.border, backgroundColor: COLORS.primary },
  pillTime:    { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, fontVariant: ['tabular-nums'] as any },
  defaultNote: { fontSize: 9, color: COLORS.text.muted, fontStyle: 'italic' },
});

// ── CustomRestModal ───────────────────────────────────────────────────────────
function CustomRestModal({
  visible, currentSeconds, defaultSeconds, onConfirm, onClose,
}: {
  visible: boolean;
  currentSeconds: number;
  defaultSeconds?: number;  // Phase 3: shows "Reset to default" link when provided
  onConfirm: (seconds: number) => void;
  onClose: () => void;
}) {
  const [mins, setMins]       = useState('');
  const [secs, setSecsVal]    = useState('');
  const slideAnim = useRef(new Animated.Value(600)).current;

  const handleShow = () => {
    const m = Math.floor(currentSeconds / 60);
    const sc = currentSeconds % 60;
    setMins(String(m));
    setSecsVal(String(sc).padStart(2, '0'));
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, damping: 20, stiffness: 200 }).start();
  };
  const handleHide = (cb?: () => void) =>
    Animated.timing(slideAnim, { toValue: 600, duration: 220, useNativeDriver: true }).start(() => cb?.());

  const handleConfirm = () => {
    const total = (parseInt(mins) || 0) * 60 + (parseInt(secs) || 0);
    if (total > 0) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      handleHide(() => onConfirm(total));
    }
  };

  const handleReset = () => {
    if (!defaultSeconds) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    handleHide(() => onConfirm(defaultSeconds));
  };

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onShow={handleShow} onRequestClose={() => handleHide(onClose)}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1 }}>
        <Pressable style={crm.overlay} onPress={() => handleHide(onClose)}>
          <Animated.View style={[crm.sheet, { transform: [{ translateY: slideAnim }] }]}>
            <Pressable onPress={e => e.stopPropagation()}>
              <View style={crm.handleWrap}><View style={crm.handle} /></View>
              <View style={crm.header}>
                <MaterialCommunityIcons name="timer-cog-outline" size={20} color={COLORS.accent} />
                <Text style={crm.title}>Set Rest Period</Text>
              </View>
              <View style={crm.body}>
                <View style={crm.inputRow}>
                  <View style={crm.inputGroup}>
                    <TextInput
                      style={crm.input}
                      value={mins}
                      onChangeText={setMins}
                      keyboardType="number-pad"
                      maxLength={2}
                      selectTextOnFocus
                      placeholder="0"
                      placeholderTextColor={COLORS.text.muted}
                    />
                    <Text style={crm.inputLabel}>min</Text>
                  </View>
                  <Text style={crm.colon}>:</Text>
                  <View style={crm.inputGroup}>
                    <TextInput
                      style={crm.input}
                      value={secs}
                      onChangeText={v => setSecsVal(v.replace(/[^0-9]/g, '').slice(0, 2))}
                      keyboardType="number-pad"
                      maxLength={2}
                      selectTextOnFocus
                      placeholder="00"
                      placeholderTextColor={COLORS.text.muted}
                    />
                    <Text style={crm.inputLabel}>sec</Text>
                  </View>
                </View>
                <TouchableOpacity style={crm.confirmBtn} onPress={handleConfirm} activeOpacity={0.85}>
                  <Text style={crm.confirmBtnText}>SET REST PERIOD</Text>
                </TouchableOpacity>
                {defaultSeconds !== undefined && (
                  <TouchableOpacity style={crm.resetBtn} onPress={handleReset} activeOpacity={0.75}>
                    <MaterialCommunityIcons name="refresh" size={13} color={COLORS.text.muted} />
                    <Text style={crm.resetBtnText}>Reset to program default ({formatTime(defaultSeconds)})</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity style={crm.cancelBtn} onPress={() => handleHide(onClose)} activeOpacity={0.85}>
                  <Text style={crm.cancelBtnText}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </Pressable>
          </Animated.View>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}
const crm = StyleSheet.create({
  overlay:        { flex: 1, backgroundColor: 'rgba(0,0,0,0.78)', justifyContent: 'flex-end' },
  sheet:          { backgroundColor: COLORS.surface, borderTopLeftRadius: 28, borderTopRightRadius: 28 },
  handleWrap:     { alignItems: 'center', paddingTop: 12, paddingBottom: 4 },
  handle:         { width: 40, height: 4, borderRadius: 2, backgroundColor: COLORS.border },
  header:         { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, paddingHorizontal: SPACING.xl, paddingVertical: SPACING.md, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  title:          { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary },
  body:           { paddingHorizontal: SPACING.xl, paddingTop: SPACING.xl, paddingBottom: 40 },
  inputRow:       { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.md, marginBottom: SPACING.xl },
  inputGroup:     { alignItems: 'center', gap: SPACING.xs },
  input:          { width: 80, height: 64, backgroundColor: COLORS.primary, borderRadius: RADIUS.lg, borderWidth: 1.5, borderColor: COLORS.border, textAlign: 'center', color: COLORS.text.primary, fontSize: 28, fontWeight: FONTS.weights.heavy },
  inputLabel:     { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold, letterSpacing: 0.5 },
  colon:          { fontSize: 32, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, marginBottom: 16 },
  confirmBtn:     { backgroundColor: COLORS.accent, borderRadius: RADIUS.lg, paddingVertical: 15, alignItems: 'center', marginBottom: SPACING.sm },
  confirmBtnText: { color: COLORS.primary, fontWeight: FONTS.weights.heavy, fontSize: FONTS.sizes.base, letterSpacing: 1 },
  resetBtn:       { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, paddingVertical: SPACING.sm, marginBottom: 2 },
  resetBtnText:   { fontSize: FONTS.sizes.xs, color: COLORS.text.muted },
  cancelBtn:      { alignItems: 'center', paddingVertical: SPACING.md },
  cancelBtnText:  { color: COLORS.text.muted, fontSize: FONTS.sizes.sm },
});

// ── RestTimerBar ──────────────────────────────────────────────────────────────
function RestTimerBar({
  running, seconds, targetSeconds, exerciseName, onToggle, onSkip, onAdjust, onOpenPicker,
  timerMode, timerPhase, timerRound, timerSide, workoutElapsed,
}: {
  running: boolean;
  seconds: number;
  targetSeconds: number;
  exerciseName: string;
  onToggle: () => void;
  onSkip: () => void;
  onAdjust: () => void;
  onOpenPicker?: () => void;
  timerMode?: 'rest' | 'hold' | 'stopwatch' | 'for_time' | 'emom' | 'amrap' | 'custom_interval';
  timerPhase?: 'work' | 'rest';
  timerRound?: number;
  timerSide?: 'left' | 'right' | null;
  workoutElapsed?: string | null; // whole-workout stopwatch — independent of the rest countdown
}) {
  const isIdle   = targetSeconds === 0 && !running;
  const isDone   = !running && targetSeconds > 0 && seconds === 0 && timerMode !== 'stopwatch' && timerMode !== 'for_time';
  const isCountUp = timerMode === 'stopwatch' || timerMode === 'for_time';
  const progress  = (!isCountUp && targetSeconds > 0) ? Math.max(0, (targetSeconds - seconds) / targetSeconds) : 0;

  // ── Mode-aware label ──────────────────────────────────────────────────────
  const modeLabel = timerMode === 'hold'
    ? (timerSide === 'left' ? 'HOLD L' : timerSide === 'right' ? 'HOLD R' : 'HOLD')
    : timerMode === 'emom'            ? 'EMOM'
    : timerMode === 'amrap'           ? 'AMRAP'
    : timerMode === 'stopwatch'       ? 'WATCH'
    : timerMode === 'for_time'        ? 'TIME'
    : timerMode === 'custom_interval' ? (timerPhase === 'work' ? 'WORK' : 'REST')
    : 'REST';

  const isNonRest = timerMode && timerMode !== 'rest';

  // Sub-context line: round number for EMOM, phase hint for intervals
  const contextLine = timerMode === 'emom' && timerRound
    ? `Round ${timerRound}`
    : timerMode === 'custom_interval'
    ? (timerPhase === 'work' ? 'Work' : 'Rest')
    : exerciseName || '';

  const timeColor = isDone            ? TEAL
    : (running && !isCountUp && seconds <= 10) ? RED
    : running                         ? COLORS.accent
    : COLORS.text.muted;

  const totalTime = (!isCountUp && targetSeconds > 0) ? formatTime(targetSeconds) : '';

  return (
    <View style={rt.bar}>
      {/* Progress track */}
      {!isIdle && !isCountUp && (
        <View style={rt.progressTrack}>
          <View style={[rt.progressFill, {
            width: `${Math.round(progress * 100)}%` as any,
            backgroundColor: isDone ? TEAL : (running && seconds <= 10) ? RED : (isNonRest ? COLORS.accentBlue : COLORS.accent),
          }]} />
        </View>
      )}
      <View style={rt.content}>
        <View style={rt.left}>
          <MaterialCommunityIcons
            name={isDone ? 'check-circle' : isCountUp ? 'stopwatch' : 'timer-outline'}
            size={18}
            color={timeColor}
          />
          <View style={rt.textStack}>
            {workoutElapsed ? (
              <Text style={rt.workoutElapsed} numberOfLines={1}>WORKOUT  {workoutElapsed}</Text>
            ) : null}
            {contextLine && !isIdle ? (
              <Text style={rt.exerciseName} numberOfLines={1}>{contextLine}</Text>
            ) : null}
            <View style={rt.timeRow}>
              <Text style={[rt.label, isNonRest && running && { color: COLORS.accentBlue }]}>{modeLabel}</Text>
              <Text style={[rt.time, { color: timeColor }]}>
                {isIdle ? '—  —' : formatTime(seconds)}
              </Text>
              {totalTime ? <Text style={rt.totalTime}> / {totalTime}</Text> : null}
              {isDone ? <Text style={rt.doneText}>DONE ✓</Text> : null}
              {running ? <View style={[rt.activeDot, isNonRest && { backgroundColor: COLORS.accentBlue }]} /> : null}
            </View>
          </View>
        </View>
        <View style={rt.controls}>
          {/* Cog: open Phase 4 timer picker (never kills running timer) */}
          <TouchableOpacity onPress={onOpenPicker} style={rt.controlBtn} activeOpacity={0.75}>
            <MaterialCommunityIcons
              name="timer-cog-outline"
              size={20}
              color={isNonRest ? COLORS.accent : COLORS.text.muted}
            />
          </TouchableOpacity>
          {/* Pencil: adjust active timer duration */}
          <TouchableOpacity onPress={onAdjust} style={rt.controlBtn} activeOpacity={0.75} disabled={isIdle}>
            <MaterialCommunityIcons
              name="pencil-outline"
              size={18}
              color={isIdle ? COLORS.border : COLORS.text.muted}
            />
          </TouchableOpacity>
          {/* Play/Pause */}
          <TouchableOpacity onPress={onToggle} style={rt.controlBtn} activeOpacity={0.75} disabled={isIdle}>
            <MaterialCommunityIcons
              name={running ? 'pause-circle' : 'play-circle'}
              size={28}
              color={isIdle ? COLORS.border : COLORS.accent}
            />
          </TouchableOpacity>
          {/* Skip: end rest, jump to done/green state */}
          <TouchableOpacity onPress={onSkip} style={rt.controlBtn} activeOpacity={0.75} disabled={isIdle}>
            <MaterialCommunityIcons
              name="skip-next"
              size={24}
              color={isIdle ? COLORS.border : COLORS.text.muted}
            />
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}
const rt = StyleSheet.create({
  bar:          { marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border, overflow: 'hidden' },
  progressTrack:{ height: 2, backgroundColor: COLORS.border },
  progressFill: { height: 2 },
  content:      { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md },
  left:         { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, flex: 1 },
  textStack:    { flex: 1 },
  exerciseName: { fontSize: FONTS.sizes.xs, color: COLORS.text.secondary, fontWeight: FONTS.weights.semibold, marginBottom: 1 },
  workoutElapsed: { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.heavy, letterSpacing: 1.5, marginBottom: 2, fontVariant: ['tabular-nums'] as any },
  timeRow:      { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs },
  label:        { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 2 },
  time:         { fontSize: FONTS.sizes.xxl, fontWeight: FONTS.weights.heavy, fontVariant: ['tabular-nums'] as any, letterSpacing: -0.5 },
  totalTime:    { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold, fontVariant: ['tabular-nums'] as any },
  doneText:     { fontSize: FONTS.sizes.xs, color: TEAL, fontWeight: FONTS.weights.heavy, letterSpacing: 0.5 },
  activeDot:    { width: 6, height: 6, borderRadius: 3, backgroundColor: TEAL, marginLeft: 2 },
  controls:     { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  controlBtn:   { padding: 4 },
});

// ── TimerPickerModal — Phase 4: 7-mode timer selector ─────────────────────────
type TimerMode = 'rest' | 'hold' | 'stopwatch' | 'for_time' | 'emom' | 'amrap' | 'custom_interval';

interface TimerPickerProps {
  visible: boolean;
  selectedMode: TimerMode;
  // Rest context (for updating per-exercise rest duration)
  restExerciseId?: string;
  restCurrentSecs?: number;
  restDefaultSecs?: number;
  // Confirm callbacks
  onConfirmRest:   (secs: number) => void;
  onConfirmHold:   (secs: number, hasSides: boolean) => void;
  onConfirmCountUp:(mode: TimerMode) => void;                         // stopwatch / for_time
  onConfirmAmrap:  (secs: number) => void;
  onConfirmEmom:   (periodSecs: number, totalRounds: number) => void;
  onConfirmCustom: (workSecs: number, restSecs: number, rounds: number) => void;
  onClose: () => void;
}

const TIMER_MODES: { id: TimerMode; icon: string; label: string; sub: string }[] = [
  { id: 'rest',             icon: 'timer-sand',        label: 'Rest',            sub: 'Countdown' },
  { id: 'hold',             icon: 'arm-flex-outline',  label: 'Hold',            sub: 'Work timer' },
  { id: 'stopwatch',        icon: 'stopwatch',          label: 'Stopwatch',       sub: 'Count up' },
  { id: 'for_time',         icon: 'run-fast',           label: 'For Time',        sub: 'Count up' },
  { id: 'emom',             icon: 'repeat',             label: 'EMOM',            sub: 'Every min on min' },
  { id: 'amrap',            icon: 'counter',            label: 'AMRAP',           sub: 'As many as possible' },
  { id: 'custom_interval',  icon: 'tune',               label: 'Custom',          sub: 'Work / Rest cycles' },
];

function TimerPickerModal({
  visible, selectedMode,
  restCurrentSecs = 300, restDefaultSecs, restExerciseId,
  onConfirmRest, onConfirmHold, onConfirmCountUp, onConfirmAmrap, onConfirmEmom, onConfirmCustom,
  onClose,
}: TimerPickerProps) {
  const slideAnim = useRef(new Animated.Value(700)).current;
  // Grid → Setup navigation
  const [screen, setScreen] = useState<'grid' | 'setup'>('grid');
  const [pendingMode, setPendingMode] = useState<TimerMode>(selectedMode);
  // Setup field state
  const [sMin, setSMin]     = useState('');
  const [sSec, setSSec]     = useState('');
  const [hasSides, setHasSides] = useState(false);
  const [amMin, setAmMin]   = useState('');
  const [amSec, setAmSec]   = useState('');
  const [emomPeriod, setEmomPeriod]   = useState('60');
  const [emomRounds, setEmomRounds]   = useState('0');
  const [cwMin, setCwMin]   = useState('0');
  const [cwSec, setCwSec]   = useState('40');
  const [crMin, setCrMin]   = useState('0');
  const [crSec, setCrSec]   = useState('20');
  const [ciRounds, setCiRounds]       = useState('0');

  const handleShow = () => {
    setPendingMode(selectedMode);
    setScreen('grid');
    const m = Math.floor(restCurrentSecs / 60);
    const s = restCurrentSecs % 60;
    setSMin(String(m)); setSSec(String(s).padStart(2, '0'));
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, damping: 20, stiffness: 200 }).start();
  };
  const handleHide = (cb?: () => void) =>
    Animated.timing(slideAnim, { toValue: 700, duration: 220, useNativeDriver: true }).start(() => cb?.());

  const selectMode = (mode: TimerMode) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setPendingMode(mode);
    if (mode === 'stopwatch' || mode === 'for_time') {
      // No setup needed — confirm immediately
      handleHide(() => onConfirmCountUp(mode));
    } else {
      setScreen('setup');
    }
  };

  const confirmSetup = () => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    if (pendingMode === 'rest') {
      const total = (parseInt(sMin) || 0) * 60 + (parseInt(sSec) || 0);
      if (total > 0) handleHide(() => onConfirmRest(total));
    } else if (pendingMode === 'hold') {
      const total = (parseInt(sMin) || 0) * 60 + (parseInt(sSec) || 0);
      if (total > 0) handleHide(() => onConfirmHold(total, hasSides));
    } else if (pendingMode === 'amrap') {
      const total = (parseInt(amMin) || 0) * 60 + (parseInt(amSec) || 0);
      if (total > 0) handleHide(() => onConfirmAmrap(total));
    } else if (pendingMode === 'emom') {
      const period = parseInt(emomPeriod) || 60;
      const rounds = parseInt(emomRounds) || 0;
      handleHide(() => onConfirmEmom(period, rounds));
    } else if (pendingMode === 'custom_interval') {
      const ws = (parseInt(cwMin) || 0) * 60 + (parseInt(cwSec) || 0);
      const rs = (parseInt(crMin) || 0) * 60 + (parseInt(crSec) || 0);
      const rds = parseInt(ciRounds) || 0;
      if (ws > 0) handleHide(() => onConfirmCustom(ws, rs, rds));
    }
  };

  const renderSetupScreen = () => {
    switch (pendingMode) {
      case 'rest':
      case 'hold': {
        const isHold = pendingMode === 'hold';
        return (
          <View style={tp.setupBody}>
            <Text style={tp.setupTitle}>{isHold ? 'Hold Duration' : 'Rest Duration'}</Text>
            <View style={crm.inputRow}>
              <View style={crm.inputGroup}>
                <TextInput style={crm.input} value={sMin} onChangeText={setSMin} keyboardType="number-pad" maxLength={2} selectTextOnFocus placeholder="0" placeholderTextColor={COLORS.text.muted} />
                <Text style={crm.inputLabel}>min</Text>
              </View>
              <Text style={crm.colon}>:</Text>
              <View style={crm.inputGroup}>
                <TextInput style={crm.input} value={sSec} onChangeText={v => setSSec(v.replace(/\D/g,'').slice(0,2))} keyboardType="number-pad" maxLength={2} selectTextOnFocus placeholder="00" placeholderTextColor={COLORS.text.muted} />
                <Text style={crm.inputLabel}>sec</Text>
              </View>
            </View>
            {isHold && (
              <TouchableOpacity
                style={[tp.sidesToggle, hasSides && { borderColor: COLORS.accent }]}
                onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); setHasSides(v => !v); }}
                activeOpacity={0.8}
              >
                <MaterialCommunityIcons name={hasSides ? 'checkbox-marked' : 'checkbox-blank-outline'} size={18} color={hasSides ? COLORS.accent : COLORS.text.muted} />
                <Text style={[tp.sidesToggleText, hasSides && { color: COLORS.accent }]}>Two sides (auto-advance left → right)</Text>
              </TouchableOpacity>
            )}
            {pendingMode === 'rest' && restDefaultSecs !== undefined && (
              <TouchableOpacity style={crm.resetBtn} onPress={() => { const m = Math.floor(restDefaultSecs! / 60); const s = restDefaultSecs! % 60; setSMin(String(m)); setSSec(String(s).padStart(2,'0')); }} activeOpacity={0.75}>
                <MaterialCommunityIcons name="refresh" size={13} color={COLORS.text.muted} />
                <Text style={crm.resetBtnText}>Reset to default ({formatTime(restDefaultSecs!)})</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity style={tp.confirmBtn} onPress={confirmSetup} activeOpacity={0.85}>
              <Text style={tp.confirmBtnText}>{isHold ? 'START HOLD' : 'SET REST'}</Text>
            </TouchableOpacity>
          </View>
        );
      }
      case 'amrap':
        return (
          <View style={tp.setupBody}>
            <Text style={tp.setupTitle}>AMRAP Duration</Text>
            <View style={crm.inputRow}>
              <View style={crm.inputGroup}><TextInput style={crm.input} value={amMin} onChangeText={setAmMin} keyboardType="number-pad" maxLength={2} selectTextOnFocus placeholder="0" placeholderTextColor={COLORS.text.muted} /><Text style={crm.inputLabel}>min</Text></View>
              <Text style={crm.colon}>:</Text>
              <View style={crm.inputGroup}><TextInput style={crm.input} value={amSec} onChangeText={v => setAmSec(v.replace(/\D/g,'').slice(0,2))} keyboardType="number-pad" maxLength={2} selectTextOnFocus placeholder="00" placeholderTextColor={COLORS.text.muted} /><Text style={crm.inputLabel}>sec</Text></View>
            </View>
            <TouchableOpacity style={tp.confirmBtn} onPress={confirmSetup} activeOpacity={0.85}><Text style={tp.confirmBtnText}>START AMRAP</Text></TouchableOpacity>
          </View>
        );
      case 'emom':
        return (
          <View style={tp.setupBody}>
            <Text style={tp.setupTitle}>EMOM Setup</Text>
            <View style={tp.fieldRow}>
              <View style={tp.fieldGroup}>
                <Text style={tp.fieldLabel}>PERIOD (sec)</Text>
                <TextInput style={tp.fieldInput} value={emomPeriod} onChangeText={setEmomPeriod} keyboardType="number-pad" maxLength={4} selectTextOnFocus />
              </View>
              <View style={tp.fieldGroup}>
                <Text style={tp.fieldLabel}>ROUNDS (0=∞)</Text>
                <TextInput style={tp.fieldInput} value={emomRounds} onChangeText={setEmomRounds} keyboardType="number-pad" maxLength={3} selectTextOnFocus />
              </View>
            </View>
            <Text style={tp.setupHint}>Each round counts down {parseInt(emomPeriod)||60}s. Beep fires at the top of every minute.</Text>
            <TouchableOpacity style={tp.confirmBtn} onPress={confirmSetup} activeOpacity={0.85}><Text style={tp.confirmBtnText}>START EMOM</Text></TouchableOpacity>
          </View>
        );
      case 'custom_interval':
        return (
          <View style={tp.setupBody}>
            <Text style={tp.setupTitle}>Custom Interval</Text>
            <View style={tp.dualRow}>
              <View style={tp.dualCol}>
                <Text style={[tp.fieldLabel, { color: COLORS.accent }]}>WORK</Text>
                <View style={tp.miniTimeRow}>
                  <TextInput style={tp.miniInput} value={cwMin} onChangeText={setCwMin} keyboardType="number-pad" maxLength={2} selectTextOnFocus placeholder="0" placeholderTextColor={COLORS.text.muted} />
                  <Text style={tp.miniSep}>:</Text>
                  <TextInput style={tp.miniInput} value={cwSec} onChangeText={v => setCwSec(v.replace(/\D/g,'').slice(0,2))} keyboardType="number-pad" maxLength={2} selectTextOnFocus placeholder="40" placeholderTextColor={COLORS.text.muted} />
                </View>
              </View>
              <View style={tp.dualCol}>
                <Text style={[tp.fieldLabel, { color: TEAL }]}>REST</Text>
                <View style={tp.miniTimeRow}>
                  <TextInput style={tp.miniInput} value={crMin} onChangeText={setCrMin} keyboardType="number-pad" maxLength={2} selectTextOnFocus placeholder="0" placeholderTextColor={COLORS.text.muted} />
                  <Text style={tp.miniSep}>:</Text>
                  <TextInput style={tp.miniInput} value={crSec} onChangeText={v => setCrSec(v.replace(/\D/g,'').slice(0,2))} keyboardType="number-pad" maxLength={2} selectTextOnFocus placeholder="20" placeholderTextColor={COLORS.text.muted} />
                </View>
              </View>
            </View>
            <View style={tp.fieldRow}>
              <View style={tp.fieldGroup}>
                <Text style={tp.fieldLabel}>ROUNDS (0=∞)</Text>
                <TextInput style={tp.fieldInput} value={ciRounds} onChangeText={setCiRounds} keyboardType="number-pad" maxLength={3} selectTextOnFocus />
              </View>
            </View>
            <TouchableOpacity style={tp.confirmBtn} onPress={confirmSetup} activeOpacity={0.85}><Text style={tp.confirmBtnText}>START INTERVALS</Text></TouchableOpacity>
          </View>
        );
      default: return null;
    }
  };

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onShow={handleShow} onRequestClose={() => handleHide(onClose)}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1 }}>
        <Pressable style={tp.overlay} onPress={() => handleHide(onClose)}>
          <Animated.View style={[tp.sheet, { transform: [{ translateY: slideAnim }] }]}>
            <Pressable onPress={e => e.stopPropagation()}>
              {/* Handle */}
              <View style={tp.handleWrap}><View style={tp.handle} /></View>

              {/* Header row: back arrow + title */}
              <View style={tp.headerRow}>
                {screen === 'setup' ? (
                  <TouchableOpacity onPress={() => setScreen('grid')} style={tp.backBtn} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                    <MaterialCommunityIcons name="arrow-left" size={22} color={COLORS.text.secondary} />
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity onPress={() => handleHide(onClose)} style={tp.backBtn} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                    <MaterialCommunityIcons name="arrow-left" size={22} color={COLORS.text.secondary} />
                  </TouchableOpacity>
                )}
                <Text style={tp.headerTitle}>
                  {screen === 'grid' ? 'Set Timer' : TIMER_MODES.find(m => m.id === pendingMode)?.label ?? 'Setup'}
                </Text>
                <View style={{ width: 40 }} />
              </View>

              {screen === 'grid' ? (
                /* ── GRID (7 tiles) ── */
                <View style={tp.grid}>
                  {TIMER_MODES.map(m => {
                    const active = selectedMode === m.id;
                    return (
                      <TouchableOpacity
                        key={m.id}
                        style={[tp.tile, active && tp.tileActive]}
                        onPress={() => selectMode(m.id)}
                        activeOpacity={0.7}
                      >
                        <MaterialCommunityIcons
                          name={m.icon as any}
                          size={28}
                          color={active ? COLORS.accent : COLORS.text.secondary}
                        />
                        <Text style={[tp.tileLabel, active && { color: COLORS.accent }]}>{m.label}</Text>
                        <Text style={tp.tileSub}>{m.sub}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              ) : (
                /* ── SETUP SCREEN ── */
                <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
                  {renderSetupScreen()}
                </KeyboardAvoidingView>
              )}
            </Pressable>
          </Animated.View>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}
const tp = StyleSheet.create({
  overlay:     { flex: 1, backgroundColor: 'rgba(0,0,0,0.78)', justifyContent: 'flex-end' },
  sheet:       { backgroundColor: COLORS.surface, borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingBottom: 34 },
  handleWrap:  { alignItems: 'center', paddingTop: 12, paddingBottom: 4 },
  handle:      { width: 40, height: 4, borderRadius: 2, backgroundColor: COLORS.border },
  headerRow:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: SPACING.md, paddingVertical: SPACING.sm, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  backBtn:     { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, flex: 1, textAlign: 'center' },
  grid:        { flexDirection: 'row', flexWrap: 'wrap', padding: SPACING.md, gap: SPACING.sm },
  tile:        { width: '30%', aspectRatio: 1, borderRadius: RADIUS.lg, borderWidth: 1.5, borderColor: COLORS.border, backgroundColor: COLORS.primary, alignItems: 'center', justifyContent: 'center', padding: SPACING.xs, gap: 4 },
  tileActive:  { borderColor: COLORS.accent, backgroundColor: COLORS.accent + '18' },
  tileLabel:   { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.text.secondary, textAlign: 'center' },
  tileSub:     { fontSize: 9, color: COLORS.text.muted, textAlign: 'center', letterSpacing: 0.2 },
  setupBody:   { paddingHorizontal: SPACING.xl, paddingTop: SPACING.lg, paddingBottom: SPACING.xl },
  setupTitle:  { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy, color: COLORS.text.secondary, letterSpacing: 1, marginBottom: SPACING.md, textAlign: 'center' },
  sidesToggle: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, padding: SPACING.sm, marginBottom: SPACING.md },
  sidesToggleText: { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, flex: 1 },
  setupHint:   { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, textAlign: 'center', marginBottom: SPACING.md, lineHeight: 16 },
  confirmBtn:  { backgroundColor: COLORS.accent, borderRadius: RADIUS.lg, paddingVertical: 15, alignItems: 'center', marginTop: SPACING.sm },
  confirmBtnText: { color: COLORS.primary, fontWeight: FONTS.weights.heavy, fontSize: FONTS.sizes.base, letterSpacing: 1 },
  fieldRow:    { flexDirection: 'row', gap: SPACING.md, marginBottom: SPACING.md },
  fieldGroup:  { flex: 1, gap: SPACING.xs },
  fieldLabel:  { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 1.5 },
  fieldInput:  { backgroundColor: COLORS.primary, borderRadius: RADIUS.md, borderWidth: 1.5, borderColor: COLORS.border, color: COLORS.text.primary, fontSize: FONTS.sizes.lg, fontWeight: FONTS.weights.heavy, textAlign: 'center', paddingVertical: SPACING.sm },
  dualRow:     { flexDirection: 'row', gap: SPACING.lg, marginBottom: SPACING.md, justifyContent: 'center' },
  dualCol:     { alignItems: 'center', gap: SPACING.xs },
  miniTimeRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  miniInput:   { width: 52, height: 52, backgroundColor: COLORS.primary, borderRadius: RADIUS.md, borderWidth: 1.5, borderColor: COLORS.border, textAlign: 'center', color: COLORS.text.primary, fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy },
  miniSep:     { fontSize: 24, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted },
});

// ═══════════════════════════════════════════════════════════════════════════════
// HowToModal — imported from src/components/HowToModal (shared with tracker-session)

// ═══════════════════════════════════════════════════════════════════════════════
// PHASE 5 — WARM-UP DRILLS CARD
// Source-aware: API success → "programmed ✓"; fallback → ⚠ generic banner
// ═══════════════════════════════════════════════════════════════════════════════
function WarmupDrillsCard({
  drills, isFromApi, title, sessionFocus, duration, isGeneric,
  onReload, onHowTo, onStartHold,
}: {
  drills: WarmupDrill[];
  isFromApi: boolean;
  title: string;
  sessionFocus: string;
  duration: string;
  isGeneric: boolean;
  onReload: () => void;
  onHowTo: (name: string) => void;
  onStartHold: (secs: number) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);

  if (drills.length === 0) return null;

  return (
    <View style={wd.card}>
      {/* ── Card header: toggle, title, badges ───────────────────────────── */}
      <TouchableOpacity
        style={wd.header}
        onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); setCollapsed(c => !c); }}
        activeOpacity={0.8}
      >
        <View style={wd.headerLeft}>
          <MaterialCommunityIcons name="run-fast" size={16} color={COLORS.accent} />
          <Text style={wd.headerTitle}>{title.toUpperCase()}</Text>
        </View>
        <View style={wd.headerRight}>
          {/* Source badge */}
          {isFromApi && !isGeneric ? (
            <View style={wd.apiChip}>
              <MaterialCommunityIcons name="check-circle-outline" size={11} color={TEAL} />
              <Text style={wd.apiChipText}>programmed ✓</Text>
            </View>
          ) : null}
          {/* Session type chip */}
          <View style={wd.focusChip}>
            <Text style={wd.focusChipText}>{sessionFocus.toUpperCase()}</Text>
          </View>
          {duration ? <Text style={wd.duration}>{duration}</Text> : null}
          <MaterialCommunityIcons name={collapsed ? 'chevron-down' : 'chevron-up'} size={18} color={COLORS.text.muted} />
        </View>
      </TouchableOpacity>

      {/* ── Generic placeholder banner ─────────────────────────────────── */}
      {!collapsed && isGeneric && (
        <View style={wd.genericBanner}>
          <MaterialCommunityIcons name="alert-circle-outline" size={14} color="#FF9800" />
          <Text style={wd.genericText}>Showing generic drills — programme didn&apos;t load</Text>
          <TouchableOpacity onPress={onReload} style={wd.reloadBtn} activeOpacity={0.75}>
            <MaterialCommunityIcons name="refresh" size={14} color={COLORS.accent} />
            <Text style={wd.reloadText}>Reload</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* ── Drill list ─────────────────────────────────────────────────── */}
      {!collapsed && (
        <View style={wd.body}>
          {drills.map((drill, i) => (
            <View key={i} style={[wd.drillRow, i < drills.length - 1 && wd.drillRowBorder]}>
              {/* Step number */}
              <View style={wd.numBadge}>
                <Text style={wd.numText}>{i + 1}</Text>
              </View>
              {/* Drill info */}
              <View style={wd.drillInfo}>
                <Text style={wd.drillName}>{drill.name}</Text>
                {drill.scheme ? <Text style={wd.drillScheme}>{drill.scheme}</Text> : null}
              </View>
              {/* Action buttons: ? (how-to) + Hold (if timed) */}
              <View style={wd.drillActions}>
                {drill.durationSeconds !== undefined && (
                  <TouchableOpacity
                    style={wd.holdBtn}
                    onPress={() => onStartHold(drill.durationSeconds!)}
                    activeOpacity={0.8}
                  >
                    <MaterialCommunityIcons name="timer-outline" size={13} color={COLORS.accent} />
                    <Text style={wd.holdBtnText}>{drill.durationSeconds}s</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  style={wd.howtoBtn}
                  onPress={() => onHowTo(drill.name)}
                  activeOpacity={0.8}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={wd.howtoBtnText}>?</Text>
                </TouchableOpacity>
              </View>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
const wd = StyleSheet.create({
  card:           { marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border, overflow: 'hidden' },
  header:         { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md },
  headerLeft:     { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, flex: 1 },
  headerTitle:    { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy, color: COLORS.text.secondary, letterSpacing: 0.8 },
  headerRight:    { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  apiChip:        { flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: TEAL + '20', borderRadius: RADIUS.full, paddingHorizontal: 7, paddingVertical: 2 },
  apiChipText:    { fontSize: 9, fontWeight: FONTS.weights.heavy, color: TEAL },
  focusChip:      { backgroundColor: COLORS.surfaceHighlight, borderRadius: RADIUS.full, paddingHorizontal: 8, paddingVertical: 2 },
  focusChipText:  { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 0.5 },
  duration:       { fontSize: FONTS.sizes.xs, color: COLORS.text.muted },
  genericBanner:  { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, backgroundColor: '#FF980018', borderRadius: RADIUS.md, paddingHorizontal: SPACING.md, paddingVertical: SPACING.sm },
  genericText:    { flex: 1, fontSize: FONTS.sizes.xs, color: '#FF9800' },
  reloadBtn:      { flexDirection: 'row', alignItems: 'center', gap: 3 },
  reloadText:     { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold },
  body:           { paddingHorizontal: SPACING.lg, paddingBottom: SPACING.md },
  drillRow:       { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, paddingVertical: SPACING.md },
  drillRowBorder: { borderBottomWidth: 1, borderBottomColor: COLORS.border },
  numBadge:       { width: 24, height: 24, borderRadius: 12, backgroundColor: COLORS.surfaceHighlight, alignItems: 'center', justifyContent: 'center' },
  numText:        { fontSize: 11, fontWeight: FONTS.weights.heavy, color: COLORS.accent },
  drillInfo:      { flex: 1 },
  drillName:      { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.primary },
  drillScheme:    { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginTop: 1, lineHeight: 16 },
  drillActions:   { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs },
  holdBtn:        { flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: COLORS.accent + '20', borderRadius: RADIUS.md, paddingHorizontal: 8, paddingVertical: 5 },
  holdBtnText:    { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.heavy },
  howtoBtn:       { width: 28, height: 28, borderRadius: 14, borderWidth: 1.5, borderColor: COLORS.border, alignItems: 'center', justifyContent: 'center' },
  howtoBtnText:   { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy, color: COLORS.text.secondary },
});


function SetRow({ set, setNum, logged, fields, setValues, onValueChange, onLog, onUnlog, isLast,
  removeMode, editMode, onRemove, onEditSave, adjustActive, isActive, units = 'lbs' }: {
  set: ExSet;
  setNum: number;
  logged: boolean;
  /** P2b: ordered ≤2 typed fields; 0 fields = completion-only */
  fields: FieldSpec[];
  /** P2b: all editable values for this set, keyed by fieldValueKey */
  setValues: SetValueMap;
  onValueChange: (key: keyof SetValueMap, value: string) => void;
  onLog: () => void;
  /** Tapping the logged checkmark reverses an accidental log (tester item 8). */
  onUnlog?: () => void;
  isLast?: boolean;
  removeMode?: boolean;
  editMode?: boolean;
  onRemove?: () => void;
  onEditSave?: () => void;
  adjustActive?: boolean;
  isActive?: boolean;
  units?: 'lbs' | 'kgs';
}) {
  const circleColor = getSetCircleColor(set.type, logged);
  const typeTag = set.type === 'warmup' ? 'WU' : set.type === 'ramp' ? 'RM' : 'W';
  const ORANGE = '#FFA726';
  const isGPP = fields.some(f => f.type === 'time') && fields.some(f => f.type === 'weight');
  const activeCircle = isGPP ? ORANGE : circleColor;
  // Timed exercises get a live stopwatch/countdown (testing note 2)
  const timeField = fields.find(f => f.type === 'time');
  const [timerOpen, setTimerOpen] = useState(false);

  // ── REMOVE MODE ──
  if (removeMode) {
    return (
      <TouchableOpacity
        style={[sr.row, !isLast && sr.rowBorder, { backgroundColor: RED + '08' }]}
        onPress={onRemove}
        activeOpacity={0.7}
      >
        <View style={[sr.circle, { borderColor: RED, backgroundColor: RED + '20' }]}>
          <MaterialCommunityIcons name="close" size={11} color={RED} />
        </View>
        <Text style={[sr.typeTag, { color: RED + '70' }]}>{typeTag}</Text>
        <View style={{ flex: 1 }} />
        <View style={sr.doneWrap}>
          <Text style={{ color: RED, fontSize: 9, fontWeight: '800', letterSpacing: 0.3, textAlign: 'center' }}>{'TAP TO\nDELETE'}</Text>
        </View>
      </TouchableOpacity>
    );
  }

  // ── EDIT MODE (logged set becomes editable) ──
  if (editMode && logged) {
    const f0 = fields[0];
    const f1 = fields[1];
    return (
      <View style={[sr.row, !isLast && sr.rowBorder]}>
        <View style={[sr.circle, { borderColor: BLUE, backgroundColor: BLUE + '20' }]}>
          <MaterialCommunityIcons name="pencil" size={11} color={BLUE} />
        </View>
        <Text style={sr.typeTag}>{typeTag}</Text>
        {f0 ? (
          <TextInput
            style={[sr.input, { borderColor: BLUE + '40', color: BLUE }]}
            value={setValues[fieldValueKey(f0)] ?? ''}
            onChangeText={v => onValueChange(fieldValueKey(f0), v)}
            keyboardType={fieldKeyboardType(f0)}
            editable
            selectTextOnFocus
            returnKeyType="done"
            placeholder={fieldPlaceholder(f0)}
            placeholderTextColor={COLORS.text.muted}
          />
        ) : null}
        {f0 && f1 ? <Text style={sr.sep}>×</Text> : null}
        {f1 ? (
          <TextInput
            style={[sr.input, sr.repsInput, { borderColor: BLUE + '40', color: BLUE }]}
            value={setValues[fieldValueKey(f1)] ?? ''}
            onChangeText={v => onValueChange(fieldValueKey(f1), v)}
            keyboardType={fieldKeyboardType(f1)}
            editable
            selectTextOnFocus
            returnKeyType="done"
            placeholder={fieldPlaceholder(f1)}
            placeholderTextColor={COLORS.text.muted}
          />
        ) : null}
        <TouchableOpacity onPress={onEditSave} style={[sr.logBtn, { backgroundColor: BLUE }]} activeOpacity={0.8}>
          <Text style={sr.logBtnText}>SAVE</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ── NORMAL MODE: 0, 1, or 2 fields ──
  return (
    <View style={[sr.row, !isLast && sr.rowBorder, logged && sr.rowLogged, isActive && !logged && sr.rowActive]}>
      {/* Set circle */}
      <View style={[sr.circle, { borderColor: activeCircle, backgroundColor: activeCircle + '20' }]}>
        {logged
          ? <MaterialCommunityIcons name="check" size={11} color={TEAL} />
          : <Text style={[sr.circleNum, { color: activeCircle }]}>{setNum}</Text>
        }
      </View>
      <Text style={[sr.typeTag, isGPP && { color: ORANGE + '80' }]}>{typeTag}</Text>

      {/* 0 fields: full-width DONE button */}
      {fields.length === 0 ? null : fields.length === 1 ? (
        /* 1 field: single wide input */
        <TextInput
          style={[sr.input, sr.repsOnlyInput, logged && sr.inputLogged, isGPP && { borderColor: ORANGE + '50' }]}
          value={setValues[fieldValueKey(fields[0])] ?? ''}
          onChangeText={v => onValueChange(fieldValueKey(fields[0]), v)}
          keyboardType={fieldKeyboardType(fields[0])}
          editable={!logged}
          placeholder={fieldPlaceholder(fields[0])}
          placeholderTextColor={COLORS.text.muted}
          selectTextOnFocus
          returnKeyType="done"
        />
      ) : (
        /* 2 fields */
        <>
          {/* P4: weight field gets lb/kg toggle.
              Weight case: wrap all inputs in alignItems:'flex-start' so weight box and
              reps box share the same top baseline regardless of unit-toggle height below. */}
          {fields[0].type === 'weight' ? (
            <View style={{ flex: 1, flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
              {/* Weight column — input + lb/kg toggle stacked below */}
              <View style={{ flex: 1, gap: 2 }}>
                {adjustActive && set.type === 'work' && set.weight > 0 && !logged ? (
                  <View style={sr.weightCol}>
                    <Text style={sr.strikeWeight}>{set.weight}</Text>
                    <TextInput
                      style={[sr.input, sr.inputFull, logged && sr.inputLogged]}
                      value={setValues[fieldValueKey(fields[0])] ?? ''}
                      onChangeText={v => onValueChange(fieldValueKey(fields[0]), v)}
                      keyboardType={fieldKeyboardType(fields[0])}
                      editable={!logged}
                      placeholder={fieldPlaceholder(fields[0])}
                      placeholderTextColor={COLORS.text.muted}
                      selectTextOnFocus
                      returnKeyType="next"
                    />
                  </View>
                ) : (
                  <TextInput
                    style={[sr.input, logged && sr.inputLogged]}
                    value={setValues[fieldValueKey(fields[0])] ?? ''}
                    onChangeText={v => onValueChange(fieldValueKey(fields[0]), v)}
                    keyboardType={fieldKeyboardType(fields[0])}
                    editable={!logged}
                    placeholder={fieldPlaceholder(fields[0])}
                    placeholderTextColor={COLORS.text.muted}
                    selectTextOnFocus
                    returnKeyType="next"
                  />
                )}
                {!logged && (
                  <View style={sr.unitToggleRow}>
                    {(['lb', 'kg'] as const).map(u => {
                      // P4 FIX: use || not ?? — empty string ('') and undefined both mean "no explicit override",
                      // so the global unit (units prop) is always the source of truth for un-overridden sets.
                      const effectiveUnit = (setValues.weightUnit as string) || (units === 'kgs' ? 'kg' : 'lb');
                      const active = effectiveUnit === u;
                      return (
                        <TouchableOpacity
                          key={u}
                          style={[sr.unitBtn, active && sr.unitBtnActive]}
                          onPress={() => {
                            const globalDefault = units === 'kgs' ? 'kg' : 'lb';
                            // Only persist a per-set override when the chosen unit DIFFERS from the global.
                            // Tapping the same unit as global writes '' (no override) so the global
                            // remains the source of truth and future global changes are respected.
                            onValueChange('weightUnit', u !== globalDefault ? u : '');
                          }}
                          activeOpacity={0.7}
                        >
                          <Text style={[sr.unitBtnTxt, active && sr.unitBtnTxtActive]}>{u}</Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                )}
              </View>
              {/* × separator — paddingTop centers it within the 36px input height */}
              <Text style={[sr.sep, isGPP && { color: ORANGE + '60' }, { paddingTop: 9 }]}>×</Text>
              {/* Reps input — top-aligned with weight input */}
              <TextInput
                style={[sr.input, sr.repsInput, logged && sr.inputLogged]}
                value={setValues[fieldValueKey(fields[1])] ?? ''}
                onChangeText={v => onValueChange(fieldValueKey(fields[1]), v)}
                keyboardType={fieldKeyboardType(fields[1])}
                editable={!logged}
                placeholder={fieldPlaceholder(fields[1])}
                placeholderTextColor={COLORS.text.muted}
                selectTextOnFocus
                returnKeyType="done"
              />
            </View>
          ) : (
            /* Non-weight field (time, distance, etc.) — no unit toggle, both inputs same height */
            <>
              {adjustActive && set.type === 'work' && set.weight > 0 && !logged ? (
                <View style={sr.weightCol}>
                  <Text style={sr.strikeWeight}>{set.weight}</Text>
                  <TextInput
                    style={[sr.input, sr.inputFull, logged && sr.inputLogged]}
                    value={setValues[fieldValueKey(fields[0])] ?? ''}
                    onChangeText={v => onValueChange(fieldValueKey(fields[0]), v)}
                    keyboardType={fieldKeyboardType(fields[0])}
                    editable={!logged}
                    placeholder={fieldPlaceholder(fields[0])}
                    placeholderTextColor={COLORS.text.muted}
                    selectTextOnFocus
                    returnKeyType="next"
                  />
                </View>
              ) : (
                <TextInput
                  style={[sr.input, logged && sr.inputLogged]}
                  value={setValues[fieldValueKey(fields[0])] ?? ''}
                  onChangeText={v => onValueChange(fieldValueKey(fields[0]), v)}
                  keyboardType={fieldKeyboardType(fields[0])}
                  editable={!logged}
                  placeholder={fieldPlaceholder(fields[0])}
                  placeholderTextColor={COLORS.text.muted}
                  selectTextOnFocus
                  returnKeyType="next"
                />
              )}
              <Text style={[sr.sep, isGPP && { color: ORANGE + '60' }]}>×</Text>
              <TextInput
                style={[sr.input, sr.repsInput, logged && sr.inputLogged]}
                value={setValues[fieldValueKey(fields[1])] ?? ''}
                onChangeText={v => onValueChange(fieldValueKey(fields[1]), v)}
                keyboardType={fieldKeyboardType(fields[1])}
                editable={!logged}
                placeholder={fieldPlaceholder(fields[1])}
                placeholderTextColor={COLORS.text.muted}
                selectTextOnFocus
                returnKeyType="done"
              />
            </>
          )}
        </>
      )}

      {/* Timed exercise: stopwatch/countdown that fills the seconds field */}
      {timeField && !logged ? (
        <TouchableOpacity
          onPress={() => setTimerOpen(true)}
          style={sr.timerBtn}
          activeOpacity={0.75}
          hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
          accessibilityLabel="Open exercise timer"
        >
          <MaterialCommunityIcons name="timer-outline" size={18} color={COLORS.accent} />
        </TouchableOpacity>
      ) : null}
      {timeField ? (
        <ExerciseTimer
          visible={timerOpen}
          onClose={() => setTimerOpen(false)}
          initialTarget={(() => {
            const cur = parseFloat(setValues.timeElapsed ?? '');
            if (!cur || cur <= 0) return undefined;
            return timeField.unit === 'min' ? Math.round(cur * 60) : Math.round(cur);
          })()}
          onUse={(seconds) => {
            const v = timeField.unit === 'min'
              ? String(Math.round((seconds / 60) * 10) / 10)
              : String(seconds);
            onValueChange('timeElapsed', v);
          }}
        />
      ) : null}

      {/* LOG / Done — the checkmark is a button too: tapping it un-logs the set,
          so an accidental tap doesn't force the athlete through edit mode. */}
      {!logged ? (
        <TouchableOpacity
          onPress={onLog}
          style={[sr.logBtn, isGPP && { backgroundColor: ORANGE }, fields.length === 0 && { flex: 1 }]}
          activeOpacity={0.8}
        >
          <Text style={sr.logBtnText}>{fields.length === 0 ? 'DONE' : 'LOG'}</Text>
        </TouchableOpacity>
      ) : (
        <TouchableOpacity
          onPress={onUnlog}
          style={sr.doneWrap}
          activeOpacity={0.6}
          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          accessibilityLabel="Un-log this set"
        >
          <MaterialCommunityIcons name="check-circle" size={22} color={TEAL} />
        </TouchableOpacity>
      )}
    </View>
  );
}

const sr = StyleSheet.create({
  row:        { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, gap: 6, paddingHorizontal: 4, borderRadius: RADIUS.md },
  rowBorder:  { borderBottomWidth: 1, borderBottomColor: COLORS.border + '60' },
  // Logged: success-green tint strip
  rowLogged:  { backgroundColor: TEAL + '14', borderBottomColor: 'transparent' },
  // Active (first unlogged): gold border + tint
  rowActive:  { borderWidth: 1, borderColor: COLORS.accent + '55', backgroundColor: COLORS.accent + '08', borderRadius: RADIUS.md },
  circle:    { width: 26, height: 26, borderRadius: 13, borderWidth: 1.5, justifyContent: 'center', alignItems: 'center', flexShrink: 0 },
  circleNum: { fontSize: 10, fontWeight: FONTS.weights.heavy },
  typeTag:   { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, width: 20, letterSpacing: 0.3 },
  input:     { flex: 1, minWidth: 0, height: 36, backgroundColor: COLORS.primary, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, textAlign: 'center', color: COLORS.text.primary, fontSize: 13, fontWeight: FONTS.weights.semibold },
  repsInput: { flex: 1.3, minWidth: 0 },
  // Logged input: green tint, no strikethrough
  inputLogged: { color: TEAL, borderColor: TEAL + '35', backgroundColor: TEAL + '08' },
  // Timed input: single wider field
  timedInput:  { flex: 2.5, minWidth: 0 },
  // Reps-only input: wider than standard reps since there is no weight column
  repsOnlyInput: { flex: 2.5, minWidth: 0 },
  sep:       { fontSize: 14, color: COLORS.text.muted, fontWeight: FONTS.weights.heavy },
  timerBtn:  { width: 34, height: 36, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.accent + '55', backgroundColor: COLORS.accent + '10', alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  logBtn:    { backgroundColor: COLORS.accent, paddingHorizontal: 14, paddingVertical: 8, borderRadius: RADIUS.md, minWidth: 52, alignItems: 'center' },
  logBtnText:{ color: COLORS.primary, fontSize: 11, fontWeight: FONTS.weights.heavy, letterSpacing: 1 },
  doneWrap:  { width: 52, alignItems: 'center' },
  // Adjustment styles
  weightCol:    { flex: 1, alignItems: 'center', justifyContent: 'center' },
  inputFull:    { alignSelf: 'stretch', flex: 0 },
  strikeWeight: { fontSize: 9, color: '#EF5350', textDecorationLine: 'line-through', fontWeight: '600', marginBottom: 2, textAlign: 'center' },
  // P4: per-set weight unit toggle
  unitToggleRow:    { flexDirection: 'row', gap: 3, justifyContent: 'center' },
  unitBtn:          { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 3, backgroundColor: '#1E1E22', borderWidth: 1, borderColor: 'transparent' },
  unitBtnActive:    { borderColor: '#C9A84C60', backgroundColor: '#C9A84C20' },
  unitBtnTxt:       { fontSize: 8, fontWeight: '700', color: '#555', letterSpacing: 0.3 },
  unitBtnTxtActive: { color: '#C9A84C' },
});

// ── Detect timed prescription (e.g. "45 sec", "2 min hold") ─────────────────
function isTimedPrescription(prescription: string): boolean {
  if (!prescription) return false;
  const lower = prescription.toLowerCase().trim();
  // Has a time unit and no set×rep pattern
  return (lower.includes('sec') || lower.includes('min')) && !lower.includes('×') && !/ x /i.test(lower);
}

// ── DragHandle ────────────────────────────────────────────────────────────────
// Grip icon in the card header. Wraps the per-row Pan gesture so ONLY the handle
// (long-press ~400ms) starts a drag — taps, arrows, kebab and body inputs are
// untouched. Program mode only.
function DragHandle({ gesture }: { gesture: GestureType }) {
  return (
    <GestureDetector gesture={gesture}>
      <View
        style={{ paddingHorizontal: 4, paddingVertical: 6, justifyContent: 'center', alignItems: 'center' }}
        hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
      >
        <MaterialCommunityIcons name="drag-horizontal-variant" size={20} color={COLORS.text.muted} />
      </View>
    </GestureDetector>
  );
}


// ── ExerciseCard ──────────────────────────────────────────────────────────────
function ExerciseCard({
  exercise, expanded, loggedSets, onToggle, onLog, onUnlog, onAdjust,
  onReportPain, onAddSet, swap, setValues, onSetValueChange,
  inRemoveMode, inEditMode, onRemoveSet, onEditSave, onEnterRemoveMode, onEnterEditMode, onExitMode,
  restConfig, adjustActive, previousData, prExercises, onKebab,
  onMoveUp, onMoveDown, canMoveUp, canMoveDown, onHowTo,
  exerciseNote, onNoteSave, onNoteRemove, pendingEffortLogId, onEffortSelect,
  profileUnits, onFieldsChange,
  onRemoveExercise, dragHandle,
}: {
  exercise: Exercise;
  expanded: boolean;
  loggedSets: Set<string>;
  onToggle: () => void;
  onLog: (setId: string, exerciseName: string, set: ExSet) => void;
  onUnlog?: (setId: string) => void;
  onAdjust: (id: string, name: string) => void;
  onReportPain: (exerciseName: string) => void;
  onAddSet: (exerciseId: string) => void;
  swap?: SwapInfo;
  setValues: Record<string, SetValueMap>;
  onSetValueChange: (setId: string, field: keyof SetValueMap, value: string) => void;
  inRemoveMode: boolean;
  inEditMode: boolean;
  onRemoveSet: (setId: string) => void;
  onEditSave: (setId: string) => void;
  onEnterRemoveMode: () => void;
  onEnterEditMode: () => void;
  onExitMode: () => void;
  restConfig?: {
    selectedSeconds: number | undefined;
    onSelect: (seconds: number) => void;
    onCustom: () => void;
  };
  adjustActive?: boolean;
  previousData?: Record<string, {weight: number; reps: number; date: string; weightUnit?: string; elapsedTime?: number; name?: string; exact?: boolean}[]>;
  prExercises?: Set<string>;
  onKebab?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onHowTo?: () => void;
  // ── Phase 6 ───────────────────────────────────────────────────────────────
  exerciseNote?: string;
  onNoteSave?: (note: string) => void;
  onNoteRemove?: () => void;
  pendingEffortLogId?: string | null;
  onEffortSelect?: (repsInTank: number | null) => void;
  // ── P2b ───────────────────────────────────────────────────────────────────
  profileUnits?: 'lbs' | 'kgs';
  onFieldsChange?: (newFields: FieldSpec[], scope: 'today' | 'everyTime') => void;
  // ── Tracker: whole-exercise removal ──────────────────────────────────────
  onRemoveExercise?: () => void;
  // ── Drag-to-reorder handle (program mode only; wraps a Pan gesture) ───────
  dragHandle?: React.ReactNode;
}) {
  const catStyle    = getCategoryStyle(exercise.category);
  const loggedCount = exercise.sets.filter(s => loggedSets.has(s.id)).length;
  const total       = exercise.sets.length;
  const allDone     = loggedCount === total;
  const rawName = swap?.replacement ?? exercise.name;
  const nameIsValid = rawName && typeof rawName === 'string' && rawName.trim().length >= 2 && /[a-zA-Z]/.test(rawName);
  if (!nameIsValid && exercise.name) console.log('[Today] ExerciseCard invalid name:', JSON.stringify(exercise.name), 'category:', exercise.category);
  const displayName = nameIsValid ? rawName : getCategoryStyle(exercise.category).label;
  const progColor   = allDone ? TEAL : loggedCount > 0 ? COLORS.accent : COLORS.text.muted;
  const cardBorderColor = inRemoveMode ? RED + '40' : inEditMode ? BLUE + '40' : COLORS.border;
  const units = profileUnits ?? 'lbs';

  // ── P2b: field picker state ────────────────────────────────────────────────
  const [pickingFieldIdx, setPickingFieldIdx] = React.useState<number | null>(null);
  const [pendingFields, setPendingFields] = React.useState<FieldSpec[] | null>(null);

  // ── Phase 6: per-exercise note — add/edit/remove state machine ────────────
  const [noteEditing, setNoteEditing] = React.useState(false);
  const [noteInputText, setNoteInputText] = React.useState('');
  // Reset editing mode whenever the card collapses (cancel any in-progress edit)
  React.useEffect(() => {
    if (!expanded) { setNoteEditing(false); setNoteInputText(''); }
  }, [expanded]);

  /** Renders the note section at the bottom of the expanded card.
   *  Three states: idle (no note) → editing (input open) → saved (text + Edit/Remove). */
  const renderNoteSection = () => {
    const hasNote = !!(exerciseNote && exerciseNote.trim());
    if (noteEditing) {
      return (
        <View style={ec.noteEditArea}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: 6 }}>
            <MaterialCommunityIcons name="comment-text-outline" size={12} color={COLORS.accent} />
            <Text style={{ fontSize: 9, fontWeight: '800', color: COLORS.accent, letterSpacing: 1.2 }}>NOTE</Text>
          </View>
          <TextInput
            style={ec.noteEditInput}
            value={noteInputText}
            onChangeText={setNoteInputText}
            placeholder="Add a note for this exercise…"
            placeholderTextColor={COLORS.text.muted}
            multiline
            numberOfLines={3}
            maxLength={300}
            autoFocus
          />
          <View style={ec.noteEditActions}>
            <TouchableOpacity onPress={() => { setNoteEditing(false); setNoteInputText(''); }} activeOpacity={0.7}>
              <Text style={{ fontSize: FONTS.sizes.xs, color: COLORS.text.muted }}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => {
                const trimmed = noteInputText.trim();
                if (!trimmed) return;
                onNoteSave?.(trimmed);
                setNoteEditing(false);
                setNoteInputText('');
              }}
              style={[ec.noteEditSaveBtn, !noteInputText.trim() && { opacity: 0.4 }]}
              activeOpacity={0.8}
              disabled={!noteInputText.trim()}
            >
              <Text style={ec.noteEditSaveBtnText}>Save</Text>
            </TouchableOpacity>
          </View>
        </View>
      );
    }
    if (hasNote) {
      return (
        <View style={ec.noteSaved}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: 4 }}>
            <MaterialCommunityIcons name="comment-text-outline" size={12} color={COLORS.accent} />
            <Text style={{ fontSize: 9, fontWeight: '800', color: COLORS.accent, letterSpacing: 1.2 }}>NOTE</Text>
            <View style={{ flex: 1 }} />
            <TouchableOpacity
              onPress={() => { setNoteInputText(exerciseNote ?? ''); setNoteEditing(true); }}
              activeOpacity={0.7}
              style={{ paddingHorizontal: 6, paddingVertical: 2 }}
            >
              <Text style={ec.noteActionText}>Edit</Text>
            </TouchableOpacity>
            <Text style={{ color: COLORS.text.muted, fontSize: 10, marginHorizontal: 2 }}>·</Text>
            <TouchableOpacity
              onPress={() => onNoteRemove?.()}
              activeOpacity={0.7}
              style={{ paddingHorizontal: 6, paddingVertical: 2 }}
            >
              <Text style={[ec.noteActionText, { color: RED }]}>Remove</Text>
            </TouchableOpacity>
          </View>
          <Text style={ec.noteSavedText}>{exerciseNote}</Text>
        </View>
      );
    }
    // No note, not editing — subtle gold affordance
    return (
      <TouchableOpacity style={ec.noteAddBtn} onPress={() => { setNoteEditing(true); setNoteInputText(''); }} activeOpacity={0.7}>
        <MaterialCommunityIcons name="plus" size={12} color={COLORS.accent} />
        <Text style={ec.noteAddText}>Add note</Text>
      </TouchableOpacity>
    );
  };

  const handlePillPress = (idx: number) => { setPickingFieldIdx(idx); };

  const handleFieldTypePick = (type: FieldType, unit?: string) => {
  // ── Phase 1: Hero mode for Primary/Speed cards ────────────────────────────
    const current = exercise.fields ?? [];
    let newFields: FieldSpec[];
    if (type === 'empty') {
      // Remove this field
      newFields = current.filter((_, i) => i !== pickingFieldIdx);
    } else if (pickingFieldIdx !== null && pickingFieldIdx < current.length) {
      // Replace existing
      newFields = current.map((f, i) => i === pickingFieldIdx ? { type, ...(unit ? { unit } : {}) } : f);
    } else {
      // Add new (+ button)
      if (current.length >= 2) return; // cap
      newFields = [...current, { type, ...(unit ? { unit } : {}) }];
    }
    setPendingFields(newFields);
    setPickingFieldIdx(null);
    Alert.alert(
      'Apply field change to…',
      undefined,
      [
        { text: 'Just Today', onPress: () => { onFieldsChange?.(newFields, 'today'); setPendingFields(null); } },
        { text: 'Every Time This Exercise Appears', onPress: () => { onFieldsChange?.(newFields, 'everyTime'); setPendingFields(null); } },
        { text: 'Cancel', style: 'cancel', onPress: () => setPendingFields(null) },
      ]
    );
  };

  // ── Active set tracking (first unlogged set gets the gold "active" border) ──
  const activeSetIdx  = exercise.sets.findIndex(s => !loggedSets.has(s.id));
  const activeSetId   = activeSetIdx >= 0 ? exercise.sets[activeSetIdx].id : null;

  return (
    <View style={[ec.card, { borderColor: cardBorderColor }]}>
      {/* ── Collapsible header: [badge | SWAPPED | ...] left — [PR | progress | ↑ | ↓ | ⋮ | chevron] right ── */}
      <TouchableOpacity onPress={onToggle} style={ec.header} activeOpacity={0.8}>
        <View style={ec.headerLeft}>
          <View style={[ec.catBadge, { backgroundColor: catStyle.bg }]}>
            <Text style={[ec.catBadgeText, { color: catStyle.text }]}>{catStyle.label.toUpperCase()}</Text>
          </View>
          {inRemoveMode && (
            <View style={ec.modeBadge}>
              <Text style={ec.modeBadgeRemoveText}>REMOVING</Text>
            </View>
          )}
          {inEditMode && (
            <View style={[ec.modeBadge, ec.modeBadgeEdit]}>
              <Text style={ec.modeBadgeEditText}>EDITING</Text>
            </View>
          )}
          {swap && !inRemoveMode && !inEditMode && (
            <View style={ec.swapPill}>
              <MaterialCommunityIcons name="swap-horizontal" size={10} color={COLORS.accent} />
              <Text style={ec.swapPillText}>SWAPPED</Text>
            </View>
          )}
        </View>
        <View style={ec.headerRight}>
          {/* PR badge */}
          {prExercises.has(exercise.name) && (
            <View style={{ backgroundColor: '#C9A84C20', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 }}>
              <Text style={{ fontSize: 9, fontWeight: '700', color: '#C9A84C' }}>PR</Text>
            </View>
          )}
          <View style={[ec.progressPill, { backgroundColor: progColor + '20' }]}>
            <Text style={[ec.progressText, { color: progColor }]}>{loggedCount}/{total}</Text>
          </View>
          {/* ⠿ drag handle — long-press to reorder within section (program mode) */}
          {dragHandle}
          {/* ↑↓ reorder arrows — ONLY when there's no drag handle AND no kebab
              (i.e. Tracker mode, where arrows are the sole reorder affordance).
              Program mode reorders via drag + kebab, so arrows are hidden there. */}
          {!dragHandle && !onKebab && (
            <>
              {onMoveUp && canMoveUp && (
                <TouchableOpacity
                  onPress={onMoveUp}
                  style={ec.arrowBtn}
                  hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                  activeOpacity={0.6}
                >
                  <MaterialCommunityIcons name="arrow-up" size={16} color={COLORS.text.secondary} />
                </TouchableOpacity>
              )}
              {onMoveDown && canMoveDown && (
                <TouchableOpacity
                  onPress={onMoveDown}
                  style={ec.arrowBtn}
                  hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                  activeOpacity={0.6}
                >
                  <MaterialCommunityIcons name="arrow-down" size={16} color={COLORS.text.secondary} />
                </TouchableOpacity>
              )}
            </>
          )}
          {/* ⋮ kebab */}
          {onKebab && (
            <TouchableOpacity
              onPress={onKebab}
              style={ec.arrowBtn}
              hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
              activeOpacity={0.6}
            >
              <MaterialCommunityIcons name="dots-vertical" size={19} color={COLORS.text.secondary} />
            </TouchableOpacity>
          )}
          {/* ✕ tracker whole-exercise remove */}
          {onRemoveExercise && (
            <TouchableOpacity
              onPress={onRemoveExercise}
              style={ec.arrowBtn}
              hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
              activeOpacity={0.6}
            >
              <MaterialCommunityIcons name="close" size={16} color={RED + 'B0'} />
            </TouchableOpacity>
          )}
          <MaterialCommunityIcons
            name={expanded ? 'chevron-up' : 'chevron-down'}
            size={20}
            color={COLORS.text.muted}
          />
        </View>
      </TouchableOpacity>

      {/* ── Name + Prescription (always visible) ── */}
      <TouchableOpacity onPress={onToggle} style={ec.nameRow} activeOpacity={0.8}>
        <Text style={ec.name} numberOfLines={2}>{displayName}</Text>
        <Text style={ec.prescription}>{exercise.prescription}</Text>
      </TouchableOpacity>

      {/* ── Expanded body ── */}
      {expanded && (
        <>
          {/* ── FORM chip — Phase 5: opens HowToModal ── */}
          <TouchableOpacity
            onPress={() => onHowTo?.()}
            style={ec.formChip}
            activeOpacity={0.7}
          >
            <MaterialCommunityIcons name="dumbbell" size={13} color={COLORS.accent} />
            <Text style={ec.formChipText}>FORM</Text>
          </TouchableOpacity>

          {/* ── Rest Period Selector ── */}
          {restConfig && (
            <RestSelector
              category={exercise.category}
              selectedSeconds={restConfig.selectedSeconds}
              onSelect={restConfig.onSelect}
              onCustom={restConfig.onCustom}
            />
          )}

          {/* ══════════════════════════════════════════════════════════════════
              SET LOGGING — all sets shown (Primary / Speed / Support / Accessory
              / Prehab / Warm-up / Cooldown). Hero single-set mode was removed so
              completed sets stay visible and editable.
          ══════════════════════════════════════════════════════════════════ */}
          <View style={ec.body}>
          {/* Previous workout reference */}
          {previousData?.[exercise.name]?.length ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#1A1A1E', marginBottom: 4 }}>
              <MaterialCommunityIcons name="history" size={12} color="#555" />
              <Text style={{ fontSize: 11, color: '#555', flexShrink: 1 }} numberOfLines={1}>
                Last ({previousData?.[exercise.name]?.[0]?.date?.slice(5)?.replace('-', '/')}
                {previousData?.[exercise.name]?.[0]?.exact === false ? ` · ${previousData?.[exercise.name]?.[0]?.name}` : ''}):
              </Text>
              <Text style={{ fontSize: 11, color: '#888', fontWeight: '600', flexShrink: 1 }} numberOfLines={1}>
                {previousData?.[exercise.name]?.map(s =>
                  s.weight ? `${s.weight}${(s.weightUnit || '').toLowerCase() === 'kg' ? 'kg' : ''}×${s.reps}`
                  : s.elapsedTime ? `${s.elapsedTime}s`
                  : s.reps ? `${s.reps} reps` : '✓'
                ).join(' · ')}
              </Text>
            </View>
          ) : exercise.lastSession !== '—' ? (
            <View style={ec.lastRow}>
              <MaterialCommunityIcons name="history" size={12} color={COLORS.text.muted} />
              <Text style={ec.lastText}>Last: {exercise.lastSession}</Text>
            </View>
          ) : null}

          {/* Coaching cues */}
          {exercise.cues.length > 0 && (
            <View style={ec.cuesRow}>
              <MaterialCommunityIcons name="lightbulb-on-outline" size={12} color={COLORS.accent} style={{ marginTop: 1 }} />
              <Text style={ec.cuesText}>{exercise.cues.join('  ·  ')}</Text>
            </View>
          )}

          {/* ── P2b: Field header row (replaces "SETS" label) ──────────── */}
          {(() => {
            const exFields = exercise.fields ?? [];
            return (
              <View style={ec.fieldHeaderRow}>
                {/* Left spacer to align with set circle + typeTag */}
                <View style={{ width: 52 }} />
                {exFields.map((f, idx) => (
                  <React.Fragment key={idx}>
                    {idx > 0 && <Text style={ec.fieldHeaderSep}>×</Text>}
                    <TouchableOpacity
                      style={[ec.fieldHeaderPill, f.type !== 'weight' && f.type !== 'reps' && { borderColor: '#FFA72640' }]}
                      onPress={() => handlePillPress(idx)}
                      activeOpacity={0.7}
                    >
                      <Text style={[ec.fieldHeaderPillText, f.type !== 'weight' && f.type !== 'reps' && { color: '#FFA726' }]}>
                        {fieldLabel(f, units)}
                      </Text>
                      <MaterialCommunityIcons name="chevron-down" size={9} color={COLORS.text.muted} />
                    </TouchableOpacity>
                  </React.Fragment>
                ))}
                {/* + ADD pill (hidden when 2 fields exist) */}
                {exFields.length < 2 && (
                  <TouchableOpacity
                    style={ec.addFieldPill}
                    onPress={() => handlePillPress(exFields.length)}
                    activeOpacity={0.7}
                  >
                    <MaterialCommunityIcons name="plus" size={10} color={COLORS.text.muted} />
                    <Text style={ec.addFieldPillText}>ADD</Text>
                  </TouchableOpacity>
                )}
              </View>
            );
          })()}

          {/* Set rows — active set (first unlogged) gets gold border */}
          <View>
            {exercise.sets.map((set, idx) => {
              const isActive = set.id === activeSetId;
              return (
                <SetRow
                  key={set.id}
                  set={set}
                  setNum={idx + 1}
                  logged={loggedSets.has(set.id)}
                  fields={exercise.fields ?? []}
                  setValues={setValues[set.id] ?? { weight: '', reps: '' }}
                  onValueChange={(key, v) => onSetValueChange(set.id, key as keyof SetValueMap, v)}
                  onLog={() => onLog(set.id, displayName, set)}
                  onUnlog={onUnlog ? () => onUnlog(set.id) : undefined}
                  isLast={idx === exercise.sets.length - 1}
                  removeMode={inRemoveMode}
                  editMode={inEditMode}
                  onRemove={() => onRemoveSet(set.id)}
                  onEditSave={() => onEditSave(set.id)}
                  adjustActive={adjustActive}
                  isActive={isActive}
                  units={units}
                />
              );
            })}
          </View>

          {/* ── Phase 6: Off-row effort prompt (normal card) ─────────── */}
          {pendingEffortLogId && (
            <View style={ec.effortPrompt}>
              <Text style={ec.effortPromptLabel}>Reps left in the tank?</Text>
              <View style={ec.effortBtnRow}>
                {(['0', '1', '2', '3+'] as const).map((label, i) => (
                  <TouchableOpacity
                    key={label}
                    style={ec.effortBtn}
                    onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); onEffortSelect?.(i < 3 ? i : 3); }}
                    activeOpacity={0.75}
                  >
                    <Text style={ec.effortBtnText}>{label}</Text>
                  </TouchableOpacity>
                ))}
                <TouchableOpacity style={ec.effortSkipBtn} onPress={() => onEffortSelect?.(null)} activeOpacity={0.7}>
                  <Text style={ec.effortSkipText}>skip</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {/* ── Phase 6: Per-exercise note (add/edit/remove) ─────────── */}
          {renderNoteSection()}

          {/* ── Pill action buttons ── */}
          <View style={ec.actionRow}>
            <TouchableOpacity
              style={ec.actionPill}
              onPress={() => onAdjust(exercise.id, displayName)}
              activeOpacity={0.75}
            >
              <MaterialCommunityIcons name="swap-horizontal" size={13} color={COLORS.text.muted} />
              <Text style={ec.actionPillText}>Swap</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[ec.actionPill, ec.actionPillPain]}
              onPress={() => onReportPain(displayName)}
              activeOpacity={0.75}
            >
              <MaterialCommunityIcons name="alert-circle-outline" size={13} color={RED} />
              <Text style={[ec.actionPillText, { color: RED }]}>Pain</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[ec.actionPill, ec.actionPillAdd]}
              onPress={() => onAddSet(exercise.id)}
              activeOpacity={0.75}
            >
              <MaterialCommunityIcons name="plus" size={13} color={COLORS.accent} />
              <Text style={[ec.actionPillText, { color: COLORS.accent }]}>Add Set</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[ec.actionPill, ec.actionPillRemove, inRemoveMode && ec.actionPillRemoveActive]}
              onPress={inRemoveMode ? onExitMode : onEnterRemoveMode}
              activeOpacity={0.75}
            >
              <MaterialCommunityIcons name="minus-circle-outline" size={13} color={RED} />
              <Text style={[ec.actionPillText, { color: RED }]}>Remove set</Text>
            </TouchableOpacity>

            {loggedCount > 0 && (
              <TouchableOpacity
                style={[ec.actionPill, ec.actionPillEdit, inEditMode && ec.actionPillEditActive]}
                onPress={inEditMode ? onExitMode : onEnterEditMode}
                activeOpacity={0.75}
              >
                <MaterialCommunityIcons name="pencil-outline" size={13} color={BLUE} />
                <Text style={[ec.actionPillText, { color: BLUE }]}>Edit logged</Text>
              </TouchableOpacity>
            )}
          </View>

          {/* ── DONE REMOVING button ── */}
          {inRemoveMode && (
            <TouchableOpacity style={ec.doneRemoveBtn} onPress={onExitMode} activeOpacity={0.85}>
              <Text style={ec.doneRemoveBtnText}>DONE REMOVING</Text>
            </TouchableOpacity>
          )}

          {/* ── DONE EDITING button ── */}
          {inEditMode && (
            <TouchableOpacity style={ec.doneEditBtn} onPress={onExitMode} activeOpacity={0.85}>
              <Text style={ec.doneEditBtnText}>DONE EDITING</Text>
            </TouchableOpacity>
          )}

          {/* Coach notes */}
          {exercise.notes ? (
            <Text style={ec.notes}>{exercise.notes}</Text>
          ) : null}
        </View>
        </>
      )}

      {/* ── P2b: Field Type Picker bottom sheet ──────────────────────────── */}
      <Modal
        visible={pickingFieldIdx !== null}
        transparent
        animationType="slide"
        onRequestClose={() => setPickingFieldIdx(null)}
      >
        <TouchableOpacity
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)' }}
          activeOpacity={1}
          onPress={() => setPickingFieldIdx(null)}
        />
        <View style={{
          backgroundColor: COLORS.surface,
          borderTopLeftRadius: 20, borderTopRightRadius: 20,
          paddingHorizontal: SPACING.lg, paddingTop: SPACING.lg, paddingBottom: 32,
          position: 'absolute', left: 0, right: 0, bottom: 0,
        }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: SPACING.lg }}>
            <Text style={{ color: COLORS.text.primary, fontSize: FONTS.sizes.lg, fontWeight: FONTS.weights.heavy, flex: 1 }}>
              Choose Field Type
            </Text>
            <TouchableOpacity onPress={() => setPickingFieldIdx(null)} activeOpacity={0.7} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
              <MaterialCommunityIcons name="close" size={20} color={COLORS.text.muted} />
            </TouchableOpacity>
          </View>
          {/* Grid of field options */}
          {[
            [
              { label: 'Reps',    type: 'reps'     as FieldType, unit: undefined },
              { label: 'Weight',  type: 'weight'   as FieldType, unit: undefined },
              { label: 'RPE',     type: 'rpe'      as FieldType, unit: undefined },
            ],
            [
              { label: 'Sec',     type: 'time'     as FieldType, unit: 'sec'  },
              { label: 'Min',     type: 'time'     as FieldType, unit: 'min'  },
              { label: 'Cal',     type: 'calories' as FieldType, unit: undefined },
            ],
            [
              { label: 'Ft',      type: 'distance' as FieldType, unit: 'ft'  },
              { label: 'M',       type: 'distance' as FieldType, unit: 'm'   },
              { label: 'Yd',      type: 'distance' as FieldType, unit: 'yd'  },
            ],
            [
              { label: 'Empty (–)', type: 'empty' as FieldType, unit: undefined },
            ],
          ].map((row, rowIdx) => (
            <View key={rowIdx} style={{ flexDirection: 'row', gap: 10, marginBottom: 10 }}>
              {row.map((opt) => {
                const isRemoveOpt = opt.type === 'empty';
                return (
                  <TouchableOpacity
                    key={`${opt.type}-${opt.unit ?? ''}`}
                    style={{
                      flex: 1,
                      paddingVertical: 12,
                      borderRadius: RADIUS.md,
                      borderWidth: 1,
                      alignItems: 'center',
                      backgroundColor: isRemoveOpt ? '#EF535010' : COLORS.primary,
                      borderColor: isRemoveOpt ? '#EF535040' : COLORS.border,
                    }}
                    onPress={() => { handleFieldTypePick(opt.type, opt.unit); }}
                    activeOpacity={0.7}
                  >
                    <Text style={{
                      fontSize: FONTS.sizes.sm,
                      fontWeight: FONTS.weights.heavy,
                      color: isRemoveOpt ? '#EF5350' : COLORS.text.primary,
                      letterSpacing: 0.3,
                    }}>
                      {opt.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          ))}
        </View>
      </Modal>
    </View>
  );
}
const ec = StyleSheet.create({
  card:          { marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border, overflow: 'hidden' },
  header:        { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: SPACING.lg, paddingTop: SPACING.md, paddingBottom: SPACING.sm },
  headerLeft:    { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, flex: 1 },
  headerRight:   { flexDirection: 'row', alignItems: 'center', gap: 2 },
  catBadge:      { paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.full },
  catBadgeText:  { fontSize: 10, fontWeight: FONTS.weights.heavy, letterSpacing: 0.5 },
  swapPill:      { flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: COLORS.accent + '20', paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.full },
  swapPillText:  { fontSize: 9, color: COLORS.accent, fontWeight: FONTS.weights.heavy },
  progressPill:  { paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.full },
  progressText:  { fontSize: 11, fontWeight: FONTS.weights.heavy },
  // Arrow / kebab buttons in header
  arrowBtn:      { padding: 5 },
  nameRow:       { paddingHorizontal: SPACING.lg, paddingBottom: SPACING.md },
  name:          { fontSize: FONTS.sizes.lg, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, lineHeight: 23, marginBottom: 2 },
  prescription:  { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold },
  body:          { paddingHorizontal: SPACING.lg, paddingBottom: SPACING.lg },
  lastRow:       { flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: SPACING.sm },
  lastText:      { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontStyle: 'italic' },
  cuesRow:       { flexDirection: 'row', alignItems: 'flex-start', gap: 5, marginBottom: SPACING.md, backgroundColor: COLORS.accent + '10', borderRadius: RADIUS.md, padding: SPACING.sm },
  cuesText:      { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold, flex: 1, lineHeight: 17 },
  setsHeader:    { paddingBottom: SPACING.xs, marginBottom: SPACING.xs, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  setsLabel:     { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 1.5 },
  notes:         { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontStyle: 'italic', marginTop: SPACING.sm, lineHeight: 17 },
  // ── Form chip (gold, silent)
  formChip:      { flexDirection: 'row', alignItems: 'center', gap: 5, marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, backgroundColor: COLORS.accent + '15', borderWidth: 1, borderColor: COLORS.accent + '45', borderRadius: RADIUS.full, paddingVertical: 6, paddingHorizontal: 14, alignSelf: 'flex-start' },
  formChipText:  { fontSize: 11, color: COLORS.accent, fontWeight: FONTS.weights.heavy, letterSpacing: 0.8 },
  // ── Effort selector
  effortRow:         { flexDirection: 'row', alignItems: 'center', marginTop: SPACING.md, paddingTop: SPACING.md, borderTopWidth: 1, borderTopColor: COLORS.border, opacity: 0.4 },
  effortLabel:       { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 1.5, flex: 1, textDecorationLine: 'line-through' },
  effortCircles:     { flexDirection: 'row', gap: 7 },
  effortCircle:      { width: 34, height: 34, borderRadius: 17, backgroundColor: '#1A1A1E', borderWidth: 1.5, borderColor: COLORS.border, justifyContent: 'center', alignItems: 'center' },
  effortCircleSelected: { backgroundColor: '#C9A84C', borderColor: '#C9A84C' },
  effortNum:         { fontSize: 13, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted },
  effortNumSelected: { color: '#0A0A0C' },
  // ── Phase 6: note section (add/edit/remove) + off-row effort ────────────
  noteEditArea:     { paddingHorizontal: SPACING.lg, paddingTop: SPACING.sm, paddingBottom: SPACING.md, borderTopWidth: 1, borderTopColor: COLORS.border + '50', marginTop: SPACING.xs },
  noteEditInput:    { fontSize: FONTS.sizes.sm, color: COLORS.text.primary, backgroundColor: COLORS.background, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: COLORS.border, padding: SPACING.sm, minHeight: 60, textAlignVertical: 'top', lineHeight: 20 },
  noteEditActions:  { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: SPACING.md, marginTop: SPACING.sm },
  noteEditSaveBtn:  { backgroundColor: COLORS.accent, borderRadius: RADIUS.md, paddingHorizontal: 16, paddingVertical: 7 },
  noteEditSaveBtnText: { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold as 'bold', color: '#0A0A0C' },
  noteSaved:        { paddingHorizontal: SPACING.lg, paddingTop: SPACING.sm, paddingBottom: SPACING.md, borderTopWidth: 1, borderTopColor: COLORS.accent + '30', marginTop: SPACING.xs, backgroundColor: COLORS.accent + '08' },
  noteSavedText:    { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, lineHeight: 19 },
  noteActionText:   { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold as 'bold' },
  noteAddBtn:       { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: SPACING.lg, paddingTop: SPACING.sm, paddingBottom: SPACING.sm + 2, borderTopWidth: 1, borderTopColor: COLORS.border + '30', marginTop: SPACING.xs },
  noteAddText:      { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold as 'bold' },
  effortPrompt:      { margin: SPACING.md, backgroundColor: COLORS.accent + '12', borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.accent + '40', padding: SPACING.md },
  effortPromptLabel: { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.accent, letterSpacing: 0.5, marginBottom: SPACING.sm },
  effortBtnRow:      { flexDirection: 'row', gap: SPACING.sm, alignItems: 'center' },
  effortBtn:         { flex: 1, height: 40, backgroundColor: COLORS.surface, borderRadius: RADIUS.md, borderWidth: 1.5, borderColor: COLORS.border, alignItems: 'center', justifyContent: 'center' },
  effortBtnText:     { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary },
  effortSkipBtn:     { paddingHorizontal: SPACING.sm },
  effortSkipText:    { fontSize: FONTS.sizes.xs, color: COLORS.text.muted },
  // ── Action pills
  actionRow:     { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginTop: SPACING.md, flexWrap: 'wrap' },
  actionPill:    { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 12, paddingVertical: 8, borderRadius: RADIUS.full, borderWidth: 1, borderColor: COLORS.border, backgroundColor: COLORS.primary },
  actionPillText:{ fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold },
  actionPillPain:{ borderColor: '#EF535035' },
  actionPillAdd: { borderColor: COLORS.accent + '45' },
  actionPillRemove:       { borderColor: '#EF535035' },
  actionPillRemoveActive: { backgroundColor: '#EF535020' },
  actionPillEdit:         { borderColor: '#5B9CF535' },
  actionPillEditActive:   { backgroundColor: '#5B9CF520' },
  // Mode badges
  modeBadge:          { paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.full, backgroundColor: '#EF535020' },
  modeBadgeEdit:      { backgroundColor: '#5B9CF520' },
  modeBadgeRemoveText:{ fontSize: 9, fontWeight: FONTS.weights.heavy, letterSpacing: 0.5, color: '#EF5350' },
  modeBadgeEditText:  { fontSize: 9, fontWeight: FONTS.weights.heavy, letterSpacing: 0.5, color: '#5B9CF5' },
  // Done mode buttons
  doneRemoveBtn:     { marginTop: SPACING.sm, paddingVertical: 10, borderRadius: 8, backgroundColor: '#EF535020', borderWidth: 1, borderColor: '#EF535040', alignItems: 'center' },
  doneRemoveBtnText: { color: '#EF5350', fontWeight: FONTS.weights.heavy, fontSize: FONTS.sizes.sm, letterSpacing: 0.5 },
  doneEditBtn:       { marginTop: SPACING.sm, paddingVertical: 10, borderRadius: 8, backgroundColor: '#5B9CF520', borderWidth: 1, borderColor: '#5B9CF540', alignItems: 'center' },
  doneEditBtnText:   { color: '#5B9CF5', fontWeight: FONTS.weights.heavy, fontSize: FONTS.sizes.sm, letterSpacing: 0.5 },
  // ── P2b: field-header row ──────────────────────────────────────────────────
  fieldHeaderRow:      { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: COLORS.border + '40', marginBottom: 2 },
  fieldHeaderSep:      { fontSize: 11, color: COLORS.text.muted, fontWeight: FONTS.weights.heavy },
  fieldHeaderPill:     { flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 9, paddingVertical: 4, borderRadius: RADIUS.full, borderWidth: 1, borderColor: COLORS.accent + '50', backgroundColor: COLORS.accent + '10' },
  fieldHeaderPillText: { fontSize: 10, fontWeight: FONTS.weights.heavy, color: COLORS.accent, letterSpacing: 0.3 },
  addFieldPill:        { flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 8, paddingVertical: 4, borderRadius: RADIUS.full, borderWidth: 1, borderColor: COLORS.border, backgroundColor: COLORS.primary },
  addFieldPillText:    { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 0.5 },
});

// ── Shared scan-photo upload (program + tracker modes) ────────────────────────
// Uses XMLHttpRequest instead of fetch so the request carries an explicit
// timeout: RN maps xhr.timeout onto the native request timeout, lifting iOS's
// 60-second NSURLSession default that killed long vision parses mid-flight.
const SCAN_UPLOAD_TIMEOUT_MS = 120000;
const SCAN_TIMEOUT_MESSAGE   = 'The scan took too long. Try a smaller photo or better connection.';
function uploadScanImage(formData: FormData, token: string | null): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const baseUrl = process.env.EXPO_PUBLIC_BACKEND_URL || '';
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${baseUrl}/api/tracker/parse-session-image`);
    xhr.timeout = SCAN_UPLOAD_TIMEOUT_MS;
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.onload    = () => resolve({ status: xhr.status, body: xhr.responseText || '' });
    xhr.onerror   = () => reject(new Error('Network request failed'));
    xhr.ontimeout = () => reject(new Error(SCAN_TIMEOUT_MESSAGE));
    xhr.send(formData as any);
  });
}

// Must mirror TEXT_PARSE_MAX_CHARS in backend (see tracker-paste.tsx)
const PROGRAM_PASTE_MAX_LEN = 4000;

// ── Main Screen ───────────────────────────────────────────────────────────────
export default function TodayScreen() {
  const router = useRouter();

  // Session data
  const [week, setWeek]               = useState(1);
  const [todaySession, setTodaySession] = useState<ProgramSession | null>(null);
  const [apiSession, setApiSession]   = useState<TodaySessionResponse | null>(null);
  // null = not determined yet; false = plan fetch failed, offline template shown
  const [sessionIsFromApi, setSessionIsFromApi] = useState<boolean | null>(null);
  const [injuryFlags, setInjuryFlags] = useState<string[]>([]);
  const [loading, setLoading]         = useState(true);
  const [refreshing, setRefreshing]   = useState(false);
  const [scrollEnabled, setScrollEnabled] = useState(true);  // disabled during drag-reorder
  const [sessionFinished, setSessionFinished] = useState(false);
  // B1 fix: initialize as null; never default to 'program' to prevent UI flash
  const [trainingMode, setTrainingMode] = useState<'program' | 'free' | null>(null);
  const [profileLoaded, setProfileLoaded] = useState(false);
  // Extra workouts (week-0 quick-logger entries) logged for today — one small
  // line under the coach note in program mode; purely additive.
  const [extraToday, setExtraToday] = useState<any[]>([]);
  // Rest-day screen: show the other-day session only on explicit request,
  // and remember today's rest-day reminder time (label like "3:00 PM").
  const [showRestPreview, setShowRestPreview] = useState(false);
  // Imported-plan honesty (Eric, Dec 25): when the today-session fetch fails
  // for a user whose active plan is imported, show a retry card instead of
  // silently substituting the built-in template (which also drags in the
  // auto warm-up drills the real plan never had).
  const [planLoadFailed, setPlanLoadFailed] = useState(false);
  // Server said the current week isn't in the plan (week-by-week import that
  // hasn't been topped up yet). Holds the server's message for an honest card.
  const [planWeekGap, setPlanWeekGap] = useState<string | null>(null);
  const [restReminderLabel, setRestReminderLabel] = useState<string | null>(null);
  const [standingRestLabel, setStandingRestLabel] = useState<string | null>(null);
  // Inline time picker for the rest-day reminders: which reminder it is
  // setting, and the hour/minute being composed.
  const [restPickerFor, setRestPickerFor] = useState<null | 'once' | 'standing'>(null);
  const [restPickHour, setRestPickHour] = useState(15);   // 24h
  const [restPickMinute, setRestPickMinute] = useState(0);
  const restResyncRequest = useRef<{ hour: number; minute: number; label: string } | null>(null);
  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem('today_rest_reminder');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed?.date === getLocalDateString() && parsed?.label) {
            setRestReminderLabel(parsed.label);
          } else {
            await AsyncStorage.removeItem('today_rest_reminder');
          }
        }
      } catch {}
      try {
        const rawStanding = await AsyncStorage.getItem('rest_reminder_standing');
        if (rawStanding) {
          const parsed = JSON.parse(rawStanding);
          if (parsed?.label) setStandingRestLabel(parsed.label);
          // Re-derive the rest weekdays once a day so plan changes carry over.
          if (parsed?.label && parsed?.lastSync !== getLocalDateString()) {
            restResyncRequest.current = { hour: parsed.hour, minute: parsed.minute, label: parsed.label };
          }
        }
      } catch {}
    })();
  }, []);
  useFocusEffect(useCallback(() => {
    let alive = true;
    (async () => {
      try {
        const todayStr = getLocalDateString();
        const resp: any = await logApi.listWithLimit({ startDate: todayStr, endDate: todayStr });
        const all: any[] = Array.isArray(resp) ? resp : (resp?.logs || []);
        const extras = all.filter((l: any) => (l.week ?? 1) === 0);
        if (alive) setExtraToday(extras);
        // Pick up a standing-reminder change made in Settings while this tab
        // was out of focus.
        try {
          const rawStanding = await AsyncStorage.getItem('rest_reminder_standing');
          const parsedStanding = rawStanding ? JSON.parse(rawStanding) : null;
          if (alive) setStandingRestLabel(parsedStanding?.label || null);
        } catch {}
        // Eric, Dec 24: once something is logged on a rest day the reminder's
        // job is done — drop today's one-time reminder and today's firing of
        // the standing one. (Runs after render, so the suppressor below is
        // initialized by the time this executes.)
        if (alive && extras.length > 0) await suppressRestRemindersForToday();
      } catch { if (alive) setExtraToday([]); }
    })();
    return () => { alive = false; };
  }, []));
  // P2b: profile units for field-header labels
  const [profileUnits, setProfileUnits] = useState<'lbs' | 'kgs'>('lbs');

  // Tracker mode: today's logged exercises
  const [trackerLogs, setTrackerLogs] = useState<any[]>([]);
  const [trackerLogsLoading, setTrackerLogsLoading] = useState(false);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  // Program mode: advisory load suggestions (autoregulation — athlete decides)
  const [loadSuggestions, setLoadSuggestions] = useState<Record<string, LoadSuggestion>>({});
  const [applyingSuggestion, setApplyingSuggestion] = useState<string | null>(null);
  // Program mode: paste workout text (free — no image credits)
  const [showProgramPaste, setShowProgramPaste] = useState(false);
  const [programPasteText, setProgramPasteText] = useState('');
  const [isParsingPaste,   setIsParsingPaste]   = useState(false);
  // ── Tracker Mode: interactive exercise cards ──────────────────────────────────
  const [trackerExercises, setTrackerExercises] = useState<Exercise[]>([]);
  // ── Tracker Mode: session groupings (parallel to trackerExercises) ────────────
  const [trackerSessionGroups, setTrackerSessionGroups] = useState<TrackerSessionGroup[]>([]);

  // Dynamic exercise list — initialized from local programData (correct day, instant)
  // then overridden by API exercises when the plan loads
  const [exercises, setExercises] = useState<Exercise[]>(() => {
    const s = getTodaySession(week || 1);
    return buildTodayExercisesFromLocal(s);
  });

  // Exercise interaction
  const [loggedSets, setLoggedSets]   = useState<Set<string>>(new Set());
  const [setValues, setSetValues]     = useState<Record<string, SetValueMap>>({});
  const [efforts, setEfforts]         = useState<Record<string, number>>({});

  // ── Phase 6: per-exercise notes + off-row effort ─────────────────────────
  const [notesByExercise,  setNotesByExercise]  = useState<Record<string, string>>({});
  const [repsInTank,       setRepsInTank]        = useState<Record<string, number | null>>({});   // key=logEntryId, null=skipped/timeout
  const [pendingEffort,    setPendingEffort]     = useState<{ exerciseId: string; logEntryId: string } | null>(null);
  const pendingEffortTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // P2b fix B1: deferred auto-advance — set when last set logged without RPE field
  const pendingAdvance = useRef<{ currentExId: string; nextEx: Exercise; nextRestDur: number } | null>(null);
  const [expanded, setExpanded]       = useState<Set<string>>(() => {
    // Default expand the first exercise based on local data
    const s = getTodaySession(week || 1);
    const exs = buildTodayExercisesFromLocal(s);
    return new Set([exs[0]?.id || 'local-main']);
  });
  const [swaps, setSwaps]             = useState<SwapMap>({});
  const [removeModeExId, setRemoveModeExId] = useState<string | null>(null);
  const [editModeExId, setEditModeExId]     = useState<string | null>(null);
  const [logEntryIds, setLogEntryIds]       = useState<Record<string, string>>({});

  // ── Kebab menu state (Phase 1C) ───────────────────────────────────────────────
  const [kebabMenuExId, setKebabMenuExId] = useState<string | null>(null);
  const [kebabSaving, setKebabSaving]     = useState(false);
  // Bug 3: two-level category picker
  const [showSubCatSheet, setShowSubCatSheet] = useState(false);
  // Phase 2: kebab action sub-sheets
  const [showAdjustSheet, setShowAdjustSheet] = useState(false);
  const [adjustDraftWeights, setAdjustDraftWeights] = useState<Record<string, string>>({});
  const [adjustFillAll, setAdjustFillAll]     = useState('');
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
  // Testing note (Dec 18): Timer in the kebab ACTIONS — opens the stopwatch /
  // countdown for any exercise, not only sets that carry a time field.
  const [kebabTimerExId, setKebabTimerExId] = useState<string | null>(null);
  // Reset sub-sheets whenever the kebab closes
  React.useEffect(() => {
    if (!kebabMenuExId) {
      setShowSubCatSheet(false);
      setShowAdjustSheet(false);
      setShowRemoveConfirm(false);
      setAdjustDraftWeights({});
      setAdjustFillAll('');
    }
  }, [kebabMenuExId]);

  // Rest timer
  const [timerRunning, setTimerRunning] = useState(false);
  const [timerSeconds, setTimerSeconds] = useState(0);
  const [timerTarget, setTimerTarget]   = useState(0);
  const [timerAdjustVisible, setTimerAdjustVisible] = useState(false);  // kept for compat (now routes to picker)

  // Phase 4 — timer mode system
  type TimerMode = 'rest' | 'hold' | 'stopwatch' | 'for_time' | 'emom' | 'amrap' | 'custom_interval';
  const [timerMode,        setTimerMode]        = useState<TimerMode>('rest');
  const [timerPickerVisible, setTimerPickerVisible] = useState(false);
  const [timerIsCountUp,   setTimerIsCountUp]   = useState(false);
  // EMOM
  const [timerRound,       setTimerRound]       = useState(1);
  const [timerTotalRounds, setTimerTotalRounds] = useState(0);  // 0 = infinite
  // Custom Interval
  const [timerPhase,       setTimerPhase]       = useState<'work' | 'rest'>('work');
  const [timerWorkSecs,    setTimerWorkSecs]     = useState(40);
  const [timerRestIntervalSecs, setTimerRestIntervalSecs] = useState(20);
  // Hold
  const [timerSide,        setTimerSide]        = useState<'left' | 'right' | null>(null);
  const [timerHasSides,    setTimerHasSides]    = useState(false);
  // Refs for transition useEffect (avoids stale closure)
  const timerModeRef    = useRef<TimerMode>('rest');
  const timerPhaseRef   = useRef<'work'|'rest'>('work');
  const timerRoundRef   = useRef(1);
  const timerTotalRef   = useRef(0);
  const timerWorkRef    = useRef(40);
  const timerRestIntRef = useRef(20);
  const timerSideRef    = useRef<'left'|'right'|null>(null);
  const timerHasSidesRef = useRef(false);
  const timerTargetRef  = useRef(0);
  const timerIsCountUpRef = useRef(false);
  // Sync refs
  useEffect(() => { timerModeRef.current = timerMode; },        [timerMode]);
  useEffect(() => { timerPhaseRef.current = timerPhase; },      [timerPhase]);
  useEffect(() => { timerRoundRef.current = timerRound; },      [timerRound]);
  useEffect(() => { timerTotalRef.current = timerTotalRounds; }, [timerTotalRounds]);
  useEffect(() => { timerWorkRef.current = timerWorkSecs; },    [timerWorkSecs]);
  useEffect(() => { timerRestIntRef.current = timerRestIntervalSecs; }, [timerRestIntervalSecs]);
  useEffect(() => { timerSideRef.current = timerSide; },        [timerSide]);
  useEffect(() => { timerHasSidesRef.current = timerHasSides; }, [timerHasSides]);
  useEffect(() => { timerTargetRef.current = timerTarget; },    [timerTarget]);
  useEffect(() => { timerIsCountUpRef.current = timerIsCountUp; }, [timerIsCountUp]);
  const timerSecondsRef = useRef(0);
  const timerRunningRef = useRef(false);
  useEffect(() => { timerSecondsRef.current = timerSeconds; },  [timerSeconds]);
  useEffect(() => { timerRunningRef.current = timerRunning; },  [timerRunning]);
  const [timerExerciseName, setTimerExerciseName] = useState('');
  const timerExerciseNameRef = useRef('');
  useEffect(() => { timerExerciseNameRef.current = timerExerciseName; }, [timerExerciseName]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Wall-clock anchor for the tick effect — lets the timer catch up after the
  // JS thread was suspended in the background (intervals don't fire there).
  const timerLastTickRef = useRef(0);
  // Scheduled "rest complete" local notification (set while backgrounded)
  const restNotifIdRef = useRef<string | null>(null);

  // ── Whole-workout stopwatch (separate from the rest timer) ────────────────
  // Timestamp-anchored: elapsed is always "now − startedAt", never a ticking
  // counter, so it survives backgrounding, the lock screen, and even the OS
  // killing the app (the anchor is restored from AsyncStorage on mount).
  // Auto-starts on the first logged set of the day; the duration is written to
  // the server with the day's finish marker.
  const [workoutStartedAt,   setWorkoutStartedAt]   = useState<number | null>(null);
  const [workoutElapsedSecs, setWorkoutElapsedSecs] = useState(0);
  const workoutStartedAtRef = useRef<number | null>(null);
  useEffect(() => { workoutStartedAtRef.current = workoutStartedAt; }, [workoutStartedAt]);
  const workoutLastLogAtRef = useRef(0);
  // Which mode the current stopwatch anchor belongs to — a tracker workout's
  // clock must never carry over into program mode (or vice versa).
  const workoutTimerModeRef = useRef<string | null>(null);

  // Rest period selector state
  const [exerciseRestDurations, setExerciseRestDurations] = useState<Record<string, number>>({});
  // Session-sticky rest default: the last rest the user set anywhere carries to
  // later sets and exercises until changed. In-session only — never persisted.
  const [sessionRestDefault, setSessionRestDefault] = useState<number | null>(null);
  // Which exercise the running timer belongs to, so the timer-bar pencil and the
  // picker's Rest confirm can write their adjustment back to that exercise.
  const [timerExerciseId, setTimerExerciseId] = useState('');
  const [customRestExerciseId, setCustomRestExerciseId]   = useState('');
  const [customRestVisible, setCustomRestVisible]         = useState(false);
  const initialLoadDone   = useRef(false);
  const exercisesRef      = useRef<Exercise[]>([]);
  // P2b: ref mirror of setValues so handleLog always reads latest keystrokes (stale closure fix)
  const setValuesRef      = useRef<Record<string, SetValueMap>>({});
  const lastLoadDate      = useRef('');

  // ── Phase 5: Warmup drills state ──────────────────────────────────────────
  const [warmupDrills,    setWarmupDrills]    = useState<WarmupDrill[]>([]);
  const [warmupIsFromApi, setWarmupIsFromApi] = useState(false);
  const [warmupIsGeneric, setWarmupIsGeneric] = useState(false);
  const [warmupTitle,     setWarmupTitle]     = useState('Warm-Up Drills');
  const [warmupFocus,     setWarmupFocus]     = useState('upper');
  const [warmupDuration,  setWarmupDuration]  = useState('');

  // ── Phase 5: How-to modal state ───────────────────────────────────────────
  const [howToVisible,  setHowToVisible]  = useState(false);
  const [howToExercise, setHowToExercise] = useState('');
  const [howToVideoUrl, setHowToVideoUrl] = useState<string>('');
  const mountRestoreDone  = useRef(false); // Fix 5: prevent mount/focus race
  const addedExercisesRestored = useRef(false); // guards destructive persist until a restore has run today
  const userEditedSets    = useRef<Set<string>>(new Set()); // Fix: track user-edited set IDs
  // Ref mirror for trainingMode — lets the memoised useFocusEffect callback
  // read the CURRENT mode without a stale closure (loadKey deps never change).
  const trainingModeRef   = useRef<'program' | 'free' | null>(null);
  // Increment to force full reload even while screen is already focused (pull-to-refresh)
  const [loadKey, setLoadKey] = useState(0);

  // ── AsyncStorage keys for persisting today's set values & logged state ───────
  const SET_VALUES_KEY      = 'today_set_values';
  const LOGGED_SETS_KEY     = 'today_logged_sets';
  const ADDED_SETS_KEY      = 'today_added_sets';
  const REMOVED_SETS_KEY    = 'today_removed_sets'; // prescribed sets removed today (Eric, Dec 24)
  const REST_REMINDER_KEY   = 'today_rest_reminder'; // one-time rest-day reminder {id, date, label}
  const STANDING_REST_KEY   = 'rest_reminder_standing'; // every-rest-day reminder {hour, minute, label, ids, lastSync}
  const FINISHED_DATE_KEY   = 'today_finished_date';           // program-mode finish
  const TRACKER_FINISHED_DATE_KEY = 'tracker_finished_date';    // tracker-mode finish
  const FIELD_OVERRIDES_KEY = 'today_field_overrides'; // P2b: "just today" field choices
  const ADDED_EXERCISES_KEY = 'today_added_exercises'; // exercises added via "Add Exercise"
  const SKIPPED_EXERCISES_KEY = 'today_skipped_exercises'; // today-only prescribed skip list (coach REMOVE/SWAP)
  const SWAPS_KEY             = 'today_swaps'; // today-only exercise swaps ({date, data} envelope)
  const TODAY_INVALIDATE_KEY  = 'today_pending_invalidation'; // set by coach → force re-load on next focus
  const SUGGESTIONS_DISMISSED_KEY = 'today_suggestions_dismissed'; // {date, names[]} — "Not now" lasts the day
  const WORKOUT_TIMER_KEY = 'today_workout_timer'; // {date, startedAt, lastLogAt} — whole-workout stopwatch anchor

  /**
   * Record "finished training today", locally and on the server.
   *
   * The local key is written first and never waits on the network, so the button
   * flips to SESSION COMPLETE instantly and still reads correctly offline. The
   * server call is what makes the answer survive a reinstall and show up on a
   * second device — the local key only ever knew about one phone.
   */
  const markFinishedToday = useCallback((sessionIdForToday: string = '', durationSeconds?: number, mode: 'program' | 'tracker' = 'program') => {
    const day = getLocalDateString();
    // A tracker finish lives under its own key so the program's Today page
    // never reads a tracker session as "program day DONE" (and vice versa).
    AsyncStorage.setItem(mode === 'tracker' ? TRACKER_FINISHED_DATE_KEY : FINISHED_DATE_KEY, day).catch(() => {});
    programApi.finishSession(sessionIdForToday, day, durationSeconds, mode)
      .catch(err => console.warn('[Today] Could not record finish on the server:', err));
  }, []);

  /** The athlete logged or added another set, so the day is no longer finished. */
  const clearFinishedToday = useCallback(() => {
    AsyncStorage.removeItem(FINISHED_DATE_KEY).catch(() => {});
    AsyncStorage.removeItem(TRACKER_FINISHED_DATE_KEY).catch(() => {});
    programApi.unfinishSession(getLocalDateString())
      .catch(err => console.warn('[Today] Could not reopen the day on the server:', err));
  }, []);

  /**
   * Whole-workout stopwatch bookkeeping, called on every logged set (both
   * modes). First set of the day anchors startedAt; every set refreshes
   * lastLogAt, which is what caps the duration when someone forgets to tap
   * FINISH and comes back hours later.
   */
  const noteWorkoutActivity = useCallback(() => {
    const now = Date.now();
    workoutLastLogAtRef.current = now;
    if (workoutStartedAtRef.current == null) {
      workoutStartedAtRef.current = now;
      setWorkoutStartedAt(now);
    }
    workoutTimerModeRef.current = trainingModeRef.current ?? 'program';
    AsyncStorage.setItem(WORKOUT_TIMER_KEY, JSON.stringify({
      date: getLocalDateString(),
      mode: workoutTimerModeRef.current,
      startedAt: workoutStartedAtRef.current,
      lastLogAt: now,
    })).catch(() => {});
  }, []);

  /** Drop the day's stopwatch anchor (used when the training mode changes). */
  const resetWorkoutAnchor = useCallback(() => {
    workoutStartedAtRef.current = null;
    workoutLastLogAtRef.current = 0;
    workoutTimerModeRef.current = null;
    setWorkoutStartedAt(null);
    setWorkoutElapsedSecs(0);
    AsyncStorage.removeItem(WORKOUT_TIMER_KEY).catch(() => {});
  }, []);

  /**
   * Duration to record at finish. If the last set was logged more than 30
   * minutes ago, the workout is credited only up to that set — leaving the
   * app open overnight must never produce a 9-hour session on record.
   */
  const computeWorkoutDuration = useCallback((): number | undefined => {
    const start = workoutStartedAtRef.current;
    if (start == null) return undefined;
    const now = Date.now();
    const lastLog = workoutLastLogAtRef.current || now;
    const IDLE_CAP_MS = 30 * 60 * 1000;
    const end = now - lastLog > IDLE_CAP_MS ? lastLog : now;
    return Math.max(0, Math.round((end - start) / 1000));
  }, []);

  // Restore today's stopwatch anchor after a relaunch; a stale (yesterday's)
  // anchor is discarded so day two never inherits day one's start time.
  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(WORKOUT_TIMER_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed?.date === getLocalDateString() && typeof parsed.startedAt === 'number') {
          workoutStartedAtRef.current = parsed.startedAt;
          workoutLastLogAtRef.current = typeof parsed.lastLogAt === 'number' ? parsed.lastLogAt : parsed.startedAt;
          workoutTimerModeRef.current = parsed.mode ?? null;
          setWorkoutStartedAt(parsed.startedAt);
        } else {
          AsyncStorage.removeItem(WORKOUT_TIMER_KEY).catch(() => {});
        }
      } catch { /* anchor is a convenience — never block load on it */ }
    })();
  }, []);

  // Drive the on-screen elapsed chip. Pauses while the day is finished (the
  // anchor stays, so logging another set resumes from true elapsed time).
  useEffect(() => {
    if (workoutStartedAt == null || sessionFinished) return;
    const tick = () => setWorkoutElapsedSecs(Math.max(0, Math.floor((Date.now() - workoutStartedAt) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [workoutStartedAt, sessionFinished]);

  /**
   * Today's hand-added exercises, local first and falling back to the server.
   *
   * These used to live only in this phone's storage, so a reinstall or a second
   * device lost the cards — while the sets logged against them stayed in the
   * log, leaving the athlete with logged work for an exercise that appeared
   * nowhere in their session.
   *
   * Local stays the fast path: it is instant and correct offline. The server
   * copy is consulted only when there is nothing local for today, and is cached
   * on the way back so the next read costs nothing.
   */
  const loadAddedExercisesForToday = useCallback(async (todayStr: string): Promise<any[]> => {
    try {
      const raw = await AsyncStorage.getItem(ADDED_EXERCISES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.date === todayStr && Array.isArray(parsed?.exercises) && parsed.exercises.length > 0) {
          return parsed.exercises;
        }
      }
    } catch { /* fall through to the server */ }

    try {
      const remote = await programApi.getAddedExercises(todayStr);
      const exs = Array.isArray(remote?.exercises) ? remote.exercises : [];
      if (exs.length > 0) {
        AsyncStorage.setItem(
          ADDED_EXERCISES_KEY,
          JSON.stringify({ date: todayStr, exercises: exs }),
        ).catch(() => {});
      }
      return exs;
    } catch {
      return [];   // offline — the empty local answer stands
    }
  }, []);

  /**
   * Today's skip list (prescribed exercises removed or replaced for today),
   * local first with a server fallback — the same durability contract as
   * added exercises, and the other half of the same server record. Without
   * the server copy, anything that cleared local storage (reinstall, second
   * device, sign-out) restored the uploaded workout but not the removal,
   * leaving BOTH the programmed and the uploaded session on Today.
   */
  const loadSkippedForToday = useCallback(async (todayStr: string): Promise<any[]> => {
    try {
      const raw = await AsyncStorage.getItem(SKIPPED_EXERCISES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.date === todayStr && Array.isArray(parsed?.skipped) && parsed.skipped.length > 0) {
          return parsed.skipped;
        }
      }
    } catch { /* fall through to the server */ }

    try {
      const remote = await programApi.getAddedExercises(todayStr);
      const sk = Array.isArray(remote?.skipped) ? remote.skipped : [];
      if (sk.length > 0) {
        AsyncStorage.setItem(
          SKIPPED_EXERCISES_KEY,
          JSON.stringify({ date: todayStr, skipped: sk }),
        ).catch(() => {});
      }
      return sk;
    } catch {
      return [];   // offline — the empty local answer stands
    }
  }, []);

  /** Debounce handle for mirroring added exercises to the server. */
  const addedExsSyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const saveSetValuesToStorage = useCallback(async (
    values: Record<string, { weight: string; reps: string }>
  ) => {
    try { await AsyncStorage.setItem(SET_VALUES_KEY, JSON.stringify(values)); } catch {}
  }, []);

  const saveLoggedSetsToStorage = useCallback(async (
    logged: Set<string>, ids: Record<string, string>
  ) => {
    try {
      await AsyncStorage.setItem(LOGGED_SETS_KEY, JSON.stringify({
        loggedSetIds: Array.from(logged),
        entryIds:     ids,
        date:         getLocalDateString(),
      }));
    } catch {}
  }, []);

  // ── Persist added sets (keyed by exercise NAME — IDs can change between loads) ─
  const saveAddedSetsToStorage = useCallback(async (addedByName: Record<string, any[]>) => {
    try {
      const payload = { date: getLocalDateString(), addedByName };
      await AsyncStorage.setItem(ADDED_SETS_KEY, JSON.stringify(payload));
      console.log('[Today] Saved added sets for:', Object.keys(addedByName).join(', '));
    } catch (err) {
      console.warn('[Today] FAILED to save added sets:', err);
    }
  }, []);

  // ── Removed PRESCRIBED sets (per-day, keyed by exercise NAME like added sets).
  // Removing an ADDED set needs no record — the added-sets persistence
  // recomputes from state — but a prescribed set is rebuilt from the plan on
  // every full reload, so its removal must be remembered or it resurrects on
  // close/reopen (Eric, Dec 24). The set-logged count and SESSION COMPLETE
  // state derive from the exercises state, so they follow the filter.
  // Exercise ids can CHANGE between loads (same reason added sets are keyed by
  // NAME), and set ids embed the exercise id — so removals are stored as the
  // set's stable positional key ("s3" from "...-s3" or "...-set-3") under the
  // exercise's name, with the full id only as a fallback for unparsable ids.
  const removedSetKey = (setId: string): string => {
    const m = /-s(?:et-)?(\d+)$/.exec(setId);
    return m ? `s${m[1]}` : setId;
  };

  const recordRemovedSet = useCallback(async (exName: string, setId: string) => {
    try {
      const todayStr = getLocalDateString();
      const raw = await AsyncStorage.getItem(REMOVED_SETS_KEY);
      let payload: any = { date: todayStr, removedByName: {} };
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.date === todayStr && parsed.removedByName) payload = parsed;
      }
      const key = removedSetKey(setId);
      const list: string[] = payload.removedByName[exName] || [];
      if (!list.includes(key)) list.push(key);
      payload.removedByName[exName] = list;
      await AsyncStorage.setItem(REMOVED_SETS_KEY, JSON.stringify(payload));
    } catch { /* non-fatal */ }
  }, []);

  // Reads today's removed-set record and drops those sets from a freshly built
  // exercise list. Matches by set id (which embeds the exercise id), under the
  // exercise's name key — same convention as the added-sets store. Clears the
  // key itself when it is from another day.
  const applyRemovedSets = useCallback(async (exs: any[]): Promise<any[]> => {
    try {
      const raw = await AsyncStorage.getItem(REMOVED_SETS_KEY);
      if (!raw) return exs;
      const parsed = JSON.parse(raw);
      if (parsed?.date !== getLocalDateString() || !parsed?.removedByName) {
        await AsyncStorage.removeItem(REMOVED_SETS_KEY);
        return exs;
      }
      const byName: Record<string, string[]> = parsed.removedByName;
      return exs.map((ex: any) => {
        const removed = byName[ex.name];
        if (!removed?.length) return ex;
        const gone = new Set(removed);
        const kept = ex.sets.filter((s: any) =>
          s.id.includes('-added-') || !(gone.has(removedSetKey(s.id)) || gone.has(s.id)));
        return kept.length === ex.sets.length ? ex : { ...ex, sets: kept };
      });
    } catch { return exs; }
  }, []);

  // Adjust / Add-Exercise modal
  const [modalVisible, setModal]   = useState(false);
  const [adjustKey, setAdjustKey]  = useState('');
  const [adjustName, setAdjustName] = useState('');
  const [pickerMode, setPickerMode] = useState<'swap' | 'add' | 'tracker-add'>('swap');

  // ── Readiness check state ────────────────────────────────────────────────────
  const [showReadiness, setShowReadiness]       = useState(false);
  const [readinessAdjustment, setReadinessAdjustment] = useState<string | null>(null);
  const [readinessScore, setReadinessScore]     = useState<number | null>(null);
  const [loadMultiplier, setLoadMultiplier]     = useState(1.0);
  const [adjustmentPercent, setAdjustmentPercent] = useState(0);
  const [autoAdjustOverride, setAutoAdjustOverride] = useState(false);

  // ── Pain report state ────────────────────────────────────────────────────────
  const [showPainModal, setShowPainModal]   = useState(false);
  const [painExerciseName, setPainExerciseName] = useState('');
  const [painAlert, setPainAlert]           = useState<string | null>(null);

  // ── Gamification state ───────────────────────────────────────────────────────
  const [previousData, setPreviousData] = useState<Record<string, {weight: number; reps: number; date: string; weightUnit?: string; elapsedTime?: number; name?: string; exact?: boolean}[]>>({});
  const [prCelebration, setPrCelebration] = useState<any>(null);
  const [prExercises, setPrExercises]     = useState<Set<string>>(new Set());
  const [showSessionComplete, setShowSessionComplete] = useState(false);
  const [sessionStats, setSessionStats]   = useState<any>(null);
  const prCardRef = useRef<View>(null);
  const sessionCardRef = useRef<View>(null);

  // ── PR particle animation ─────────────────────────────────────────────────────
  const prParticles = useRef(
    Array.from({ length: 15 }, () => ({
      x: Math.random() * 300,
      animY: new Animated.Value(-20),
      animOpacity: new Animated.Value(1),
      size: 4 + Math.random() * 8,
      delay: Math.random() * 1500,
    }))
  ).current;

  // ── Previous workout data fetch ──────────────────────────────────────────────
  const fetchPreviousData = useCallback(async (exerciseNames: string[]) => {
    // One batched call. The server matches on normalized names and falls back
    // to a similar-named exercise (same movement family) when the program has
    // renamed the exercise since last time — the old per-name exact-match
    // lookup returned nothing as soon as a name changed, so "Last:" was
    // almost always missing.
    const prevMap: Record<string, {weight: number; reps: number; date: string; weightUnit?: string; elapsedTime?: number; name?: string; exact?: boolean}[]> = {};
    try {
      const res = await logApi.lastUsed(exerciseNames);
      for (const name of exerciseNames) {
        const entry = res?.[name];
        if (entry?.sets?.length) {
          prevMap[name] = entry.sets.map(s => ({
            weight: Number(s.weight) || 0,
            reps:   Number(s.reps)   || 0,
            date:   entry.date,
            weightUnit: s.weightUnit || undefined,   // P4: carry unit for normalized e1RM
            ...(s.elapsedTime != null ? { elapsedTime: s.elapsedTime } : {}),
            name:  entry.matchedName,
            exact: entry.exact,
          }));
        }
      }
    } catch { /* Non-critical */ }
    setPreviousData(prevMap);
  }, []);

  // ── PR detection helper (async — fetches backend history as fallback) ─────────
  // P4: unit normalization helper — always compare e1RM in lbs
  const toLbs = (w: number, unit?: string | null): number =>
    unit && unit.toLowerCase() === 'kg' ? w * 2.20462 : w;

  const checkForPR = useCallback(async (exerciseName: string, weight: number, reps: number, weightUnit?: string) => {
    // P4: normalize to lbs before e1RM so kg-logged entries don't read as lighter
    const weightLbs = toLbs(weight, weightUnit);
    const e1rm = weightLbs * (1 + reps / 30);
    if (e1rm <= 0 || weightLbs <= 0) return null;

    let historicalBest = 0;

    // 1. Check previousData (prior days, from local state).
    // Fuzzy-matched entries (exact === false) come from a similar-named
    // exercise, not this one — they must not anchor PR comparisons.
    const prevEntries = (previousData?.[exerciseName] || []).filter(s => s.exact !== false);
    const prevBestE1rm = prevEntries.reduce((mx, s) => {
      const wLbs = toLbs(s.weight, s.weightUnit);    // P4: normalize stored unit
      const prev = wLbs * (1 + s.reps / 30);
      return prev > mx ? prev : mx;
    }, 0);
    historicalBest = Math.max(historicalBest, prevBestE1rm);

    // 2. Check earlier sets logged TODAY for this exercise
    const ex = exercises.find(e => e.name === exerciseName);
    if (ex) {
      for (const s of ex.sets) {
        if (loggedSets.has(s.id)) {
          const sv = setValuesRef.current[s.id] ?? setValues[s.id];
          if (sv) {
            const w = parseFloat(sv.weight) || 0;
            const r = parseInt(sv.reps) || 0;
            const wLbs = toLbs(w, sv.weightUnit);    // P4: normalize
            const se1rm = wLbs * (1 + r / 30);
            if (se1rm > historicalBest) historicalBest = se1rm;
          }
        }
      }
    }

    // 3. If still no comparison data, fetch from backend PR history
    if (historicalBest === 0) {
      try {
        const history = await prApi.getHistory(exerciseName);
        const entries = Array.isArray(history) ? history : (history?.history || []);
        for (const h of entries) {
          const hWLbs = toLbs(h.weight || 0, h.weightUnit);   // P4: normalize
          const he1rm = h.e1rm || (hWLbs && h.reps ? hWLbs * (1 + h.reps / 30) : 0);
          if (he1rm > historicalBest) historicalBest = he1rm;
        }
      } catch {} // Non-critical — skip if no history
    }

    // Fire PR only if we beat a previous record AND there IS a record to beat
    if (historicalBest > 0 && e1rm > historicalBest) {
      return {
        exercise: exerciseName,
        weight,
        weightUnit,
        reps,
        e1rm:         Math.round(e1rm),
        previousBest: Math.round(historicalBest),
      };
    }
    return null;
  }, [previousData, exercises, loggedSets, setValues]);

  // ── P4: Conditioning PR detection ─────────────────────────────────────────────
  // Bucket comparisons: time PR requires same distance; distance PR requires same-or-higher load.
  const checkForConditioningPR = useCallback(async (
    exerciseName: string,
    elapsedTime: number | undefined,
    distance: number | undefined,
    weight: number | undefined,
  ) => {
    const hasTime = (elapsedTime ?? 0) > 0;
    const hasDist = !hasTime && (distance ?? 0) > 0;
    const hasLoad = !hasTime && !hasDist && (weight ?? 0) > 0;
    if (!hasTime && !hasDist && !hasLoad) return null;

    // Fetch all historical conditioning sessions for this exercise
    let history: any[] = [];
    try {
      const data = await analyticsApi.conditioningHistory(exerciseName);
      // Exclude today — conditioning-history returns ALL dates including today
      const todayStr = getLocalDateString();
      history = (Array.isArray(data) ? data : []).filter((s: any) => s.date < todayStr);
    } catch { return null; }

    // Also include today's already-logged earlier sets (for intra-session PRs)
    const exNode = exercises.find(e => e.name === exerciseName);
    if (exNode) {
      for (const s of exNode.sets) {
        if (loggedSets.has(s.id)) {
          const sv = setValuesRef.current[s.id] ?? setValues[s.id];
          if (sv) {
            const timed = parseFloat(sv.timeElapsed ?? '') || 0;
            const dist  = parseFloat(sv.distance  ?? '') || 0;
            const load  = parseFloat(sv.weight    ?? '') || 0;
            if (timed > 0 || dist > 0 || load > 0) {
              history.push({ elapsedTime: timed || undefined, distance: dist || undefined, weight: load });
            }
          }
        }
      }
    }

    if (history.length === 0) return null;

    if (hasTime && elapsedTime) {
      // Time PR: faster (lower) is better.
      // Must be same-distance bucket AND current load >= historical load.
      const thisDist = distance ?? 0;
      const thisLoad = weight ?? 0;
      const comparable = history.filter(h => {
        const hDist = h.distance ?? 0;
        const hLoad = h.weight   ?? 0;
        return Math.abs(hDist - thisDist) < 0.01 && thisLoad >= hLoad;
      }).filter(h => (h.elapsedTime ?? 0) > 0);
      if (comparable.length === 0) return null;
      const bestTime = Math.min(...comparable.map((h: any) => h.elapsedTime as number));
      if (elapsedTime < bestTime) {
        return {
          exercise: exerciseName,
          weight: 0, reps: 0, e1rm: 0, previousBest: 0,
          prType: 'conditioning',
          condMetric: 'time',
          condValue: elapsedTime,
          condUnit: 'sec',
          condPreviousBest: bestTime,
          condImprovement: parseFloat((bestTime - elapsedTime).toFixed(1)),
        };
      }
    } else if (hasDist && distance) {
      // Distance PR: more is better; current load >= historical load.
      const thisLoad = weight ?? 0;
      const comparable = history
        .filter(h => thisLoad >= (h.weight ?? 0))
        .filter(h => (h.distance ?? 0) > 0);
      if (comparable.length === 0) return null;
      const bestDist = Math.max(...comparable.map((h: any) => h.distance as number));
      if (distance > bestDist) {
        return {
          exercise: exerciseName,
          weight: 0, reps: 0, e1rm: 0, previousBest: 0,
          prType: 'conditioning',
          condMetric: 'distance',
          condValue: distance,
          condUnit: 'm',
          condPreviousBest: bestDist,
          condImprovement: parseFloat((distance - bestDist).toFixed(1)),
        };
      }
    } else if (hasLoad && weight) {
      // Load PR: heavier carry is better (conditioning-only; no reps).
      const comparable = history.filter(h => (h.weight ?? 0) > 0);
      if (comparable.length === 0) return null;
      const bestLoad = Math.max(...comparable.map((h: any) => h.weight as number));
      if (weight > bestLoad) {
        return {
          exercise: exerciseName,
          weight: 0, reps: 0, e1rm: 0, previousBest: 0,
          prType: 'conditioning',
          condMetric: 'load',
          condValue: weight,
          condUnit: 'lbs',
          condPreviousBest: bestLoad,
          condImprovement: parseFloat((weight - bestLoad).toFixed(1)),
        };
      }
    }
    return null;
  }, [exercises, loggedSets, setValues]);

  // ── Share PR card ─────────────────────────────────────────────────────────────
  const sharePRCard = useCallback(async (data: any) => {
    try {
      const uri = await captureRef(prCardRef, { format: 'png', quality: 1 });
      await Sharing.shareAsync(uri, { mimeType: 'image/png' });
    } catch (err) {
      console.warn('Share failed:', err);
    }
  }, []);

  // ── Share Session card (BUG 3) ────────────────────────────────────────────────
  const shareSessionCard = useCallback(async () => {
    try {
      const uri = await captureRef(sessionCardRef, { format: 'png', quality: 1 });
      await Sharing.shareAsync(uri, { mimeType: 'image/png' });
    } catch (err) {
      console.warn('Session share failed:', err);
    }
  }, []);

  // ── Defensive: clear invalid PR celebration state ──────────────────────────
  useEffect(() => {
    // P4: conditioning PRs have weight=0/reps=0 by design — guard only clears strength PRs
    if (prCelebration && prCelebration.prType !== 'conditioning' && (prCelebration.weight <= 0 || prCelebration.reps <= 0)) {
      console.warn('[Today] Invalid PR celebration detected — clearing', prCelebration);
      setPrCelebration(null);
    }
  }, [prCelebration]);

  // ── PR particle animation trigger (BUG 1) ─────────────────────────────────────
  useEffect(() => {
    if (prCelebration) {
      prParticles.forEach(p => {
        p.animY.setValue(-20);
        p.animOpacity.setValue(1);
        Animated.sequence([
          Animated.delay(p.delay),
          Animated.parallel([
            Animated.timing(p.animY, { toValue: 700, duration: 2500, useNativeDriver: true }),
            Animated.timing(p.animOpacity, { toValue: 0, duration: 2500, useNativeDriver: true }),
          ]),
        ]).start();
      });
      // Auto-dismiss after 8 seconds
      const timer = setTimeout(() => setPrCelebration(null), 8000);
      return () => clearTimeout(timer);
    }
  }, [prCelebration, prParticles]);

  const todayName = getTodayDayName();

  // Pull-to-refresh handler — force a full session reload
  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    initialLoadDone.current = false;
    lastLoadDate.current = '';
    setLoadKey(k => k + 1);          // Triggers useFocusEffect to re-run (while screen is focused)
    // setRefreshing(false) is handled by the load effect after data arrives
  }, []);

  // ── Load suggestions (autoregulation) ───────────────────────────────────────
  // The server compares logged RPE against prescribed RPE for today's lifts and
  // suggests a change. Advisory by design: nothing moves until the athlete taps
  // Apply. "Not now" silences a suggestion for the rest of the day.
  const refreshLoadSuggestions = useCallback(async () => {
    try {
      const res = await progressionApi.suggestions();
      const list = res?.suggestions || [];
      if (!list.length) { setLoadSuggestions({}); return; }
      let dismissed: string[] = [];
      try {
        const raw = await AsyncStorage.getItem(SUGGESTIONS_DISMISSED_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed?.date === getLocalDateString()) dismissed = parsed.names || [];
      } catch {}
      const map: Record<string, LoadSuggestion> = {};
      for (const sg of list) {
        if (!dismissed.includes(sg.exercise)) map[sg.exercise] = sg;
      }
      setLoadSuggestions(map);
    } catch { /* advisory only — never disturb the session */ }
  }, []);

  useEffect(() => {
    if (trainingMode === 'program' && !loading) refreshLoadSuggestions();
  }, [trainingMode, loading, loadKey, refreshLoadSuggestions]);

  const handleApplySuggestion = useCallback(async (sg: LoadSuggestion) => {
    if (applyingSuggestion) return;
    setApplyingSuggestion(sg.exercise);
    try {
      await progressionApi.apply(sg.exercise, sg.percentChange);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setLoadSuggestions(prev => {
        const next = { ...prev };
        delete next[sg.exercise];
        return next;
      });
      // Full reload so the new prescribed loads appear immediately.
      initialLoadDone.current = false;
      lastLoadDate.current = '';
      setLoadKey(k => k + 1);
    } catch (err: any) {
      Alert.alert('Could not apply', String(err?.message || 'Please try again.').slice(0, 180));
    } finally {
      setApplyingSuggestion(null);
    }
  }, [applyingSuggestion]);

  const handleDismissSuggestion = useCallback(async (name: string) => {
    setLoadSuggestions(prev => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
    try {
      const today = getLocalDateString();
      const raw = await AsyncStorage.getItem(SUGGESTIONS_DISMISSED_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      const names: string[] = parsed?.date === today ? (parsed.names || []) : [];
      if (!names.includes(name)) names.push(name);
      await AsyncStorage.setItem(SUGGESTIONS_DISMISSED_KEY, JSON.stringify({ date: today, names }));
    } catch {}
  }, []);

  // Advisory chip above a lift's card when the engine has something to say.
  const renderLoadSuggestionBar = (ex: Exercise) => {
    const sg = loadSuggestions[ex.name];
    if (!sg || sessionFinished) return null;
    const up = sg.direction === 'increase';
    return (
      <View style={[s.suggestionBar, up ? s.suggestionBarUp : s.suggestionBarDown]}>
        <MaterialCommunityIcons
          name={up ? 'trending-up' : 'trending-down'}
          size={16}
          color={up ? COLORS.accent : '#5B9CF5'}
        />
        <View style={{ flex: 1 }}>
          <Text style={s.suggestionTitle}>{up ? 'Coming up easy' : 'Running heavy'}</Text>
          <Text style={s.suggestionDetail}>
            Avg RPE {sg.avgLoggedRPE} vs {sg.targetRPE} target over {sg.sessionsUsed} sessions — {up ? 'raise' : 'lower'} {Math.abs(sg.percentChange)}%{sg.suggestedWeight ? ` (~${sg.suggestedWeight})` : ''}?
          </Text>
        </View>
        <TouchableOpacity
          style={s.suggestionApplyBtn}
          onPress={() => handleApplySuggestion(sg)}
          disabled={!!applyingSuggestion}
          activeOpacity={0.85}
        >
          {applyingSuggestion === sg.exercise
            ? <ActivityIndicator size="small" color="#000" />
            : <Text style={s.suggestionApplyText}>Apply</Text>}
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => handleDismissSuggestion(sg.exercise)}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          <MaterialCommunityIcons name="close" size={16} color={COLORS.text.muted} />
        </TouchableOpacity>
      </View>
    );
  };

  // ── Restore edited values from AsyncStorage on component mount ──────────────
  useEffect(() => {
    (async () => {
      try {
        const todayStr    = getLocalDateString();

        // Audit Bug #9 fix: previously, stale setValues from a prior day
        // would only get cleared if LOGGED_SETS_KEY existed AND its date was
        // stale. If LOGGED_SETS_KEY was missing entirely (e.g., user closed
        // the app before logging anything), the prior-day weights/reps would
        // get restored into today's session. Now we check loggedSets date
        // first and use it to decide whether to keep ANY stored state.
        const savedLogged = await AsyncStorage.getItem(LOGGED_SETS_KEY);
        let dateValid = false;
        let parsedLogged: any = null;
        if (savedLogged) {
          parsedLogged = JSON.parse(savedLogged);
          dateValid = parsedLogged?.date === todayStr;
        }

        if (!dateValid) {
          // No valid same-day session data — wipe all related keys to avoid
          // leaking yesterday's weights/reps into today's UI.
          // NOTE: ADDED_EXERCISES_KEY is intentionally NOT wiped here — it carries
          // its own date and must survive a cold start even when the user added an
          // exercise but logged no sets (so LOGGED_SETS_KEY never got written).
          // NOTE: REMOVED_SETS_KEY likewise — its payload carries its own date and
          // applyRemovedSets clears it when stale. Wiping it here erased a set
          // removal on every cold start with nothing logged yet (Eric, Dec 24).
          await AsyncStorage.multiRemove([SET_VALUES_KEY, LOGGED_SETS_KEY, ADDED_SETS_KEY, FINISHED_DATE_KEY, TRACKER_FINISHED_DATE_KEY, FIELD_OVERRIDES_KEY]);
          setSetValues({});
        } else {
          // Same-day data — restore both setValues and loggedSets.
          const savedVals = await AsyncStorage.getItem(SET_VALUES_KEY);
          if (savedVals) {
            const parsed = JSON.parse(savedVals);
            if (parsed && typeof parsed === 'object') {
              setSetValues(prev => ({ ...prev, ...parsed }));
            }
          }
          setLoggedSets(new Set(parsedLogged.loggedSetIds  || []));
          setLogEntryIds(parsedLogged.entryIds            || {});
        }

        // Restore sessionFinished state (SESSION COMPLETE ✓ button persists across remounts)
        const savedFinishedDate = await AsyncStorage.getItem(FINISHED_DATE_KEY);
        if (savedFinishedDate === todayStr) {
          setSessionFinished(true);
        } else {
          // Nothing local — but the athlete may have finished on another phone,
          // or reinstalled since. Ask the server, and cache the answer so the
          // next cold start doesn't need the network.
          try {
            const remote = await programApi.getSessionFinished(todayStr);
            if (remote?.finished && remote?.mode !== 'tracker') {
              setSessionFinished(true);
              AsyncStorage.setItem(FINISHED_DATE_KEY, todayStr).catch(() => {});
            }
          } catch {
            // Offline or endpoint unavailable — local state stands.
          }
        }
        // Added exercises carry their OWN date — clear only when genuinely stale
        // (a prior day), never as collateral of a missing/stale LOGGED_SETS_KEY.
        try {
          const savedAddedExsRaw = await AsyncStorage.getItem(ADDED_EXERCISES_KEY);
          if (savedAddedExsRaw) {
            const parsedAE = JSON.parse(savedAddedExsRaw);
            if (parsedAE?.date !== todayStr) {
              await AsyncStorage.removeItem(ADDED_EXERCISES_KEY);
            }
          }
        } catch { /* leave key intact on parse error */ }
        // Same for the today-only skip list — clear when stale (different day).
        try {
          const savedSkippedRaw = await AsyncStorage.getItem(SKIPPED_EXERCISES_KEY);
          if (savedSkippedRaw) {
            const parsedSk = JSON.parse(savedSkippedRaw);
            if (parsedSk?.date !== todayStr) {
              await AsyncStorage.removeItem(SKIPPED_EXERCISES_KEY);
            }
          }
        } catch { /* leave key intact on parse error */ }
        // Today's exercise swaps — restore same-day, clear stale. Merge keeps
        // precedence with any in-memory swap made before this restore ran.
        try {
          const savedSwapsRaw = await AsyncStorage.getItem(SWAPS_KEY);
          if (savedSwapsRaw) {
            const parsedSw = JSON.parse(savedSwapsRaw);
            if (parsedSw?.date !== todayStr) {
              await AsyncStorage.removeItem(SWAPS_KEY);
            } else if (parsedSw?.data && typeof parsedSw.data === 'object') {
              setSwaps(prev => ({ ...parsedSw.data, ...prev }));
            }
          }
        } catch { /* leave key intact on parse error */ }
        // (Added sets are now restored inline in useFocusEffect — no race condition)
        mountRestoreDone.current = true;
        console.log('[Today] Mount restore complete');
      } catch (err) {
        mountRestoreDone.current = true; // unblock focusEffect even on error
        console.warn('[Today] Mount restore failed:', err);
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Persist setValues to AsyncStorage on every change ─────────────────────
  useEffect(() => {
    if (Object.keys(setValues).length > 0) {
      saveSetValuesToStorage(setValues);
    }
  }, [setValues, saveSetValuesToStorage]);

  // ── Persist loggedSets + logEntryIds to AsyncStorage on every change ───────
  // This replaces the manual save inside handleLog (closure-value bug removed)
  useEffect(() => {
    if (loggedSets.size > 0 || Object.keys(logEntryIds).length > 0) {
      saveLoggedSetsToStorage(loggedSets, logEntryIds);
    }
  }, [loggedSets, logEntryIds, saveLoggedSetsToStorage]);

  // ── Auto-persist added sets whenever exercises change (Fix 2+3) ──────────────
  // Same pattern as setValues/loggedSets persistence — runs after every state commit.
  // Eliminates: async saves inside state updaters, setSetValues nested inside setExercises.
  useEffect(() => {
    if (!initialLoadDone.current) return; // skip during initial build
    const addedByName: Record<string, any[]> = {};
    exercises.forEach(ex => {
      const added = ex.sets.filter((s: any) => s.id.includes('-added-'));
      if (added.length > 0) addedByName[ex.name] = added;
    });
    if (Object.keys(addedByName).length > 0) {
      saveAddedSetsToStorage(addedByName);
    } else {
      // No added sets — clear stale data so it doesn't resurrect on reload
      AsyncStorage.removeItem(ADDED_SETS_KEY).catch(() => {});
    }
  }, [exercises, saveAddedSetsToStorage]);

  // ── Auto-persist added exercises (exercises added via "+ Add Exercise") ────────
  useEffect(() => {
    if (!initialLoadDone.current) return;
    // Saved WITH their position: anchorAfterId pins each one to the exercise
    // above it, so a dragged spot survives reloads.
    const addedExs = withAddedAnchors(exercises);
    const day = getLocalDateString();
    if (addedExs.length > 0) {
      AsyncStorage.setItem(ADDED_EXERCISES_KEY, JSON.stringify({ date: day, exercises: addedExs }))
        .catch(() => {});
    } else if (addedExercisesRestored.current) {
      // Only clear once a restore has actually run for today — otherwise a cold
      // start whose exercises array hasn't yet merged saved adds would wipe them.
      AsyncStorage.removeItem(ADDED_EXERCISES_KEY).catch(() => {});
    } else {
      // Nothing local yet and no restore has run: saying "no added exercises" to
      // the server here would delete the very list a cold start is about to
      // restore from it.
      return;
    }

    // Mirror to the server, debounced — this effect fires on every change to the
    // exercises array, and the local write above is what keeps the UI instant.
    if (addedExsSyncTimer.current) clearTimeout(addedExsSyncTimer.current);
    addedExsSyncTimer.current = setTimeout(() => {
      programApi.saveAddedExercises(addedExs, day)
        .catch(err => console.warn('[Today] Could not sync added exercises:', err));
    }, 1200);
  }, [exercises]);

  // ── Load session ────────────────────────────────────────────────────────────
  useFocusEffect(useCallback(() => {
    (async () => {
      // Fix 5: Wait for mount useEffect to finish AsyncStorage restore before running.
      // On real Expo Go devices, 3 sequential AsyncStorage reads can take 60-300ms.
      // Without this wait, useFocusEffect (which starts network calls concurrently)
      // can complete before mountRestoreDone is true, causing a state race.
      if (!mountRestoreDone.current) {
        let waited = 0;
        while (!mountRestoreDone.current && waited < 500) {
          await new Promise(r => setTimeout(r, 25));
          waited += 25;
        }
        if (waited > 0) console.log('[Today] Waited', waited, 'ms for mount restore');
      }

      const todayStr = getLocalDateString();

      // ── EARLY UNITS REFRESH ──────────────────────────────────────────────────
      // Must run before any early-return branches so Settings lbs↔kgs is
      // reflected immediately on focus-return (the full-rebuild path is NOT
      // reached when the screen is already loaded for the current day).
      try {
        const profEarly = await getProfile();
        setProfileUnits(profEarly?.units === 'kg' ? 'kgs' : 'lbs');
        // Mode re-check: Settings may have switched program ↔ tracker since this
        // screen last loaded. On mismatch, clear the "already loaded" guards the
        // same way onRefresh does, so THIS pass falls through to the full rebuild
        // and adopts the new mode. No per-day AsyncStorage keys are touched.
        const modeEarly: 'program' | 'free' = profEarly?.training_mode === 'free' ? 'free' : 'program';
        if (workoutTimerModeRef.current && workoutTimerModeRef.current !== modeEarly) {
          resetWorkoutAnchor();
        }
        if (trainingModeRef.current !== null && modeEarly !== trainingModeRef.current) {
          console.log('[Today] Training mode changed →', modeEarly, '— forcing full rebuild');
          initialLoadDone.current = false;
          lastLoadDate.current = '';
        }
      } catch {} // non-critical — stale value is worse than a silent skip

      // ── Targeted invalidation (coach mutations) ─────────────────────────────
      // The Coach screen writes `today_pending_invalidation` after Add / Remove /
      // Swap / applied PROGRAM_CHANGE. Consume the flag once and force a full
      // rebuild by clearing the "already loaded today" guard. Nothing else in
      // the cache is touched (added sets + logged state still restore normally).
      let forceInvalidate = false;
      try {
        const flag = await AsyncStorage.getItem(TODAY_INVALIDATE_KEY);
        if (flag) {
          forceInvalidate = true;
          await AsyncStorage.removeItem(TODAY_INVALIDATE_KEY);
          console.log('[Today] Focus invalidation flag consumed → forcing rebuild');
        }
      } catch {}
      if (forceInvalidate) {
        initialLoadDone.current = false;
        lastLoadDate.current = '';
      }

      if (initialLoadDone.current && lastLoadDate.current === todayStr) {
        // Safety net: re-verify added sets are present in exercises state
        // (On Expo Go, a background/foreground cycle can reset state while
        //  AsyncStorage still has the persisted data)
        try {
          const savedAdded = await AsyncStorage.getItem(ADDED_SETS_KEY);
          if (savedAdded) {
            const parsed = JSON.parse(savedAdded);
            // Support both old format (addedByEx keyed by ID) and new (addedByName keyed by name)
            const addedMap = parsed?.addedByName || parsed?.addedByEx || {};
            const useNameKey = !!parsed?.addedByName;
            if (parsed?.date === todayStr && Object.keys(addedMap).length > 0) {
              console.log('[Today] Re-sync: found added sets, keys:', Object.keys(addedMap), 'byName:', useNameKey);
              setExercises(prev => {
                let changed = false;
                const next = prev.map((ex: any) => {
                  const added = useNameKey ? addedMap[ex.name] : addedMap[ex.id];
                  if (!added || added.length === 0) return ex;
                  // Only add sets that are not already present
                  const existingIds = new Set(ex.sets.map((s: any) => s.id));
                  const missing = added.filter((s: any) => !existingIds.has(s.id));
                  if (missing.length === 0) return ex;
                  changed = true;
                  return { ...ex, sets: [...ex.sets, ...missing] };
                });
                return changed ? next : prev;
              });
            }
          }
        } catch (err) { console.warn('[Today] Re-sync added sets failed:', err); }

        // ── Re-sync added exercises (exercises added via "+ Add Exercise") ────
        try {
          const storedAdded = await loadAddedExercisesForToday(todayStr);
          if (storedAdded.length > 0) {
            setExercises(prev => {
              const existingIds = new Set(prev.map(e => e.id));
              const newOnes = storedAdded.filter((e: any) => !existingIds.has(e.id));
              // Also drop coach-removed added exercises that are still in prev
              const addedNamesInStore = new Set(storedAdded.map((e: any) => (e?.name || '').trim().toLowerCase()));
              const pruned = prev.filter((e: any) => {
                if (!e?.id?.startsWith?.('added-ex-')) return true;
                return addedNamesInStore.has((e?.name || '').trim().toLowerCase());
              });
              return newOnes.length > 0 ? insertAddedExercises(pruned, newOnes) : (pruned.length !== prev.length ? pruned : prev);
            });
          } else {
            // Nothing stored for today → drop any lingering added-ex-* rows
            setExercises(prev => {
              const pruned = prev.filter((e: any) => !e?.id?.startsWith?.('added-ex-'));
              return pruned.length !== prev.length ? pruned : prev;
            });
          }
        } catch (err) { console.warn('[Today] Re-sync added exercises failed:', err); }
        addedExercisesRestored.current = true;  // restore ran → persist may now prune

        // ── Re-sync today-only prescribed skip list ────────────────────────────
        try {
          const skippedEntries = await loadSkippedForToday(todayStr);
          if (skippedEntries.length > 0) {
            const isSkipped = buildSkipMatcher(skippedEntries);
            setExercises(prev => {
              const next = prev.filter((e: any) => !isSkipped(e));
              return next.length !== prev.length ? next : prev;
            });
          }
        } catch (err) { console.warn('[Today] Re-sync skip list failed:', err); }

        try {
          const logsResp = await logApi.list({ startDate: todayStr, endDate: todayStr });
          const allLogs = Array.isArray(logsResp) ? logsResp : (logsResp?.logs || []);
          // Tracker ("Free Session") logs are stamped week 0 — never match
          // them against today's program exercises (a tracker plank set must
          // not mark the program's plank set as logged).
          const todayLogs = allLogs.filter((lg: any) => (lg.week ?? 1) !== 0);

          // Build per-exercise lookup: name -> list of entries; name -> setIndex->backendId
          const logsByEx = new Map<string, any[]>();
          const bySetIdx = new Map<string, Map<number, string>>();
          for (const lg of todayLogs) {
            const exName = (lg.exercise || '').toLowerCase();
            if (!logsByEx.has(exName)) logsByEx.set(exName, []);
            logsByEx.get(exName)!.push(lg);
            if (lg.setIndex !== undefined && lg.setIndex !== null) {
              if (!bySetIdx.has(exName)) bySetIdx.set(exName, new Map());
              bySetIdx.get(exName)!.set(lg.setIndex as number, lg.id || lg._id);
            }
          }

          // Fix 4: Build exercise list with added sets for accurate log matching.
          // exercisesRef.current may be stale if setExercises above hasn't committed yet.
          let currentExs = [...exercisesRef.current];
          try {
            const savedAddedForSync = await AsyncStorage.getItem(ADDED_SETS_KEY);
            if (savedAddedForSync) {
              const parsedSync = JSON.parse(savedAddedForSync);
              const addedMapSync = parsedSync?.addedByName || parsedSync?.addedByEx || {};
              const useNameSync = !!parsedSync?.addedByName;
              if (parsedSync?.date === todayStr && Object.keys(addedMapSync).length > 0) {
                currentExs = currentExs.map(ex => {
                  const added = useNameSync ? addedMapSync[ex.name] : addedMapSync[ex.id];
                  if (!added || added.length === 0) return ex;
                  const existingIds = new Set(ex.sets.map(s => s.id));
                  const missing = added.filter((s: any) => !existingIds.has(s.id));
                  return missing.length > 0 ? { ...ex, sets: [...ex.sets, ...missing] } : ex;
                });
              }
            }
          } catch {}
          const recovered = new Set<string>();
          const recoveredIds: Record<string, string> = {};
          const recoveredValues: Record<string, { weight: string; reps: string }> = {};
          for (const ex of currentExs) {
            const exName = ex.name.toLowerCase();
            const idxMap = bySetIdx.get(exName);
            const exEntries = logsByEx.get(exName) || [];
            if (idxMap && idxMap.size > 0) {
              // ── Precise: exact per-set matching via stored setIndex ──
              ex.sets.forEach((s, i) => {
                if (idxMap!.has(i)) {
                  recovered.add(s.id);
                  const entryId = idxMap!.get(i)!;
                  recoveredIds[s.id] = entryId;
                  // ── Restore actual logged weight/reps into input fields ──
                  const logEntry = allLogs.find((l: any) => (l.id || l._id) === entryId);
                  if (logEntry) {
                    recoveredValues[s.id] = {
                      weight: String(logEntry.weight ?? 0),
                      reps:   String(logEntry.reps   ?? 1),
                      ...(logEntry.rpe         != null && logEntry.rpe > 0 ? { rpe: String(logEntry.rpe) } : {}),
                      ...(logEntry.elapsedTime != null ? { timeElapsed: String(logEntry.elapsedTime) } : {}),
                      ...(logEntry.distance    != null ? { distance: String(logEntry.distance) } : {}),
                      ...(logEntry.calories    != null ? { calories: String(logEntry.calories) } : {}),
                      ...(logEntry.weightUnit  ? { weightUnit: logEntry.weightUnit } : {}),
                    };
                  }
                }
              });
            } else {
              // ── Fallback: count-based for legacy entries without setIndex ──
              const sorted = exEntries
                .sort((a: any, b: any) => String(a.id || '').localeCompare(String(b.id || '')));
              for (let i = 0; i < Math.min(sorted.length, ex.sets.length); i++) {
                recovered.add(ex.sets[i].id);
                if (sorted[i]?.id || sorted[i]?._id) {
                  recoveredIds[ex.sets[i].id] = sorted[i].id || sorted[i]._id;
                }
                if (sorted[i]) {
                  recoveredValues[ex.sets[i].id] = {
                    weight: String(sorted[i].weight ?? 0),
                    reps:   String(sorted[i].reps   ?? 1),
                    ...(sorted[i].rpe         != null && sorted[i].rpe > 0 ? { rpe: String(sorted[i].rpe) } : {}),
                    ...(sorted[i].elapsedTime != null ? { timeElapsed: String(sorted[i].elapsedTime) } : {}),
                    ...(sorted[i].distance    != null ? { distance: String(sorted[i].distance) } : {}),
                    ...(sorted[i].calories    != null ? { calories: String(sorted[i].calories) } : {}),
                    ...(sorted[i].weightUnit  ? { weightUnit: sorted[i].weightUnit } : {}),
                  };
                }
              }
            }
          }
          // Fix 2C: MERGE with existing state — don't clobber sets just logged locally
          setLoggedSets(prev => {
            const merged = new Set(prev);
            recovered.forEach(id => merged.add(id));
            return merged;
          });
          setLogEntryIds(prev => ({ ...prev, ...recoveredIds }));
          // ── Restore actual logged values so inputs show what was logged ──
          if (Object.keys(recoveredValues).length > 0) {
            setSetValues(prev => ({ ...prev, ...recoveredValues }));
          }
          // ── Reload per-exercise notes from DB into notesByExercise ──────────
          const recoveredNotes: Record<string, string> = {};
          for (const ex of currentExs) {
            const exLogs = logsByEx.get(ex.name.toLowerCase()) || [];
            const firstWithNote = (exLogs as any[]).find((l: any) => l.notes);
            if (firstWithNote?.notes) recoveredNotes[ex.id] = firstWithNote.notes;
          }
          if (Object.keys(recoveredNotes).length > 0) {
            setNotesByExercise(prev => ({ ...prev, ...recoveredNotes }));
          }
        } catch (err) { console.warn('[Today] Re-sync log fetch failed:', err); }

        // ── Tracker mode: always refresh today's logs on re-focus ────────────
        // (This block is reached on every navigation-back within the same day.
        //  The tracker log fetch below the outer `if` is only reached on the
        //  very first load. We must also refresh here so cards appear after save.
        //  IMPORTANT: read trainingModeRef.current — not the trainingMode state
        //  variable — because the useCallback is memoised on [loadKey] and
        //  trainingMode would always be null (stale closure) here otherwise.)
        if (trainingModeRef.current === 'free') {
          setTrackerLogsLoading(true);
          try {
            const tLogs = await logApi.list({ startDate: todayStr, endDate: todayStr });
            const rawLogs = Array.isArray(tLogs) ? tLogs : [];
            const newLogs = rawLogs.filter((l: any) => Number(l.week) === 0);
            setTrackerLogs(newLogs);
            // Rebuild interactive tracker exercises from refreshed logs
            const { exercises: tExs, sessionGroups: tGroups, loggedSetIds: tLogged, setValuesMap: tVals, logEntryIdsMap: tEntryIds, notesByExerciseId: tNotes } = trackerLogsToExercises(newLogs);
            setTrackerExercises(tExs);
            setTrackerSessionGroups(tGroups);
            setLoggedSets(tLogged);
            setSetValues(prev => ({ ...prev, ...tVals }));
            setLogEntryIds(prev => ({ ...prev, ...tEntryIds }));
            setNotesByExercise(tNotes);
            if (tExs.length > 0) setExpanded(new Set([tExs[0].id]));
            // Tracker finish lives under its own key — a program finish must
            // not read as tracker-complete, and vice versa.
            try {
              const trackerFinished = await AsyncStorage.getItem(TRACKER_FINISHED_DATE_KEY);
              setSessionFinished(trackerFinished === todayStr);
            } catch {}
          } catch { setTrackerLogs([]); setTrackerExercises([]); setTrackerSessionGroups([]); }
          finally { setTrackerLogsLoading(false); }
          return;
        }
        return; // skip full rebuild — program mode
      }

      // ── Step F: Clear stale AsyncStorage data when a new workout day starts ──
      if (lastLoadDate.current && lastLoadDate.current !== todayStr) {
        await AsyncStorage.multiRemove([SET_VALUES_KEY, LOGGED_SETS_KEY, ADDED_SETS_KEY, REMOVED_SETS_KEY, FINISHED_DATE_KEY, TRACKER_FINISHED_DATE_KEY, ADDED_EXERCISES_KEY, SWAPS_KEY]).catch(() => {});
        setSetValues({});
        setLoggedSets(new Set());
        setLogEntryIds({});
        setSessionFinished(false);
        setSwaps({});
        userEditedSets.current.clear(); // Fix 4: reset edit tracking for new day
      }

      const prof = await getProfile();
      const w    = prof?.currentWeek || 1;
      setWeek(w);
      setInjuryFlags(prof?.injuryFlags || []);
      // P2b: wire profile units for field-header labels
      setProfileUnits(prof?.units === 'kg' ? 'kgs' : 'lbs');

      // B1 fix: never fall back to 'program' while profile is loading.
      // Set the ACTUAL mode from profile, then mark profileLoaded.
      const mode = (prof?.training_mode as 'program' | 'free') ?? 'program';
      if (workoutTimerModeRef.current && workoutTimerModeRef.current !== mode) {
        resetWorkoutAnchor();
      }
      setTrainingMode(mode);
      setProfileLoaded(true);

      const day  = todayName === 'Sunday' ? 'Monday' : todayName;
      const sess = getProgramSession(w, day);
      setTodaySession(sess);

      // B2 fix: tracker mode users skip all program-specific API calls.
      // The if (trainingMode === 'free') empty-state renders once loading=false.
      if (mode === 'free') {
        // Load today's tracker logs on every focus (covers save → return to Today)
        setTrackerLogsLoading(true);
        try {
          const logs = await logApi.list({ startDate: todayStr, endDate: todayStr });
          const newLogs2 = Array.isArray(logs) ? logs.filter((l: any) => Number(l.week) === 0) : [];
          setTrackerLogs(newLogs2);
          // Build interactive tracker exercises from logs
          const { exercises: tExs, sessionGroups: tGroups, loggedSetIds: tLogged, setValuesMap: tVals, logEntryIdsMap: tEntryIds, notesByExerciseId: tNotes } = trackerLogsToExercises(newLogs2);
          setTrackerExercises(tExs);
          setTrackerSessionGroups(tGroups);
          setLoggedSets(tLogged);
          setSetValues(prev => ({ ...prev, ...tVals }));
          setLogEntryIds(prev => ({ ...prev, ...tEntryIds }));
          setNotesByExercise(tNotes);
          if (tExs.length > 0) setExpanded(new Set([tExs[0].id]));
        } catch {
          setTrackerLogs([]);
          setTrackerExercises([]);
          setTrackerSessionGroups([]);
        } finally {
          setTrackerLogsLoading(false);
        }
        setLoading(false);
        setRefreshing(false);
        return;
      }

      // Load exercises from API — override hardcoded EXERCISES with plan-generated ones
      let sessionHasOwnWarmup = false;  // uploaded plan carries its own warm-up exercises
      let sessionIsImported   = false;  // today's session comes from an imported plan
      let planFailedImported  = false;  // fetch failed AND the active plan is imported
      setPlanLoadFailed(false);         // each rebuild attempt starts clean
      try {
        const session = await programApi.getTodaySession();
        setApiSession(session);
        sessionHasOwnWarmup = Array.isArray(session?.session?.exercises)
          && (session!.session!.exercises as any[]).some((e: any) => e?.category === 'warmup');
        sessionIsImported = (session as any)?.isImported === true;
        // Remember what kind of plan is active, so a FAILED fetch later can
        // tell an imported-plan user the truth instead of showing the template.
        AsyncStorage.setItem('active_plan_imported', sessionIsImported ? 'true' : 'false').catch(() => {});
        // Adopt the server's week. The local profile only ever learns currentWeek
        // at onboarding (week 1), so without this every set logs as week 1 forever.
        try {
          const serverWeek = Number((session as any)?.currentWeek);
          if (Number.isFinite(serverWeek) && serverWeek >= 1 && serverWeek !== w) {
            setWeek(serverWeek);
            // saveProfile MERGES — persist only this one field, nothing else.
            await saveProfile({ currentWeek: serverWeek });
          }
        } catch { /* non-critical — week adoption retries on the next rebuild */ }
        const apiExs = buildTodayExercisesFromApi(
          session?.session?.exercises,
          session?.session?.sessionType  // pass session type so DE days get 'Dynamic Effort' badge
        );
        setSessionIsFromApi(apiExs.length > 0);
        if (apiExs.length > 0) {
          // A1 fix: apply any "Just today" field overrides before building set rows
          let apiExsBase = apiExs;
          try {
            const raw = await AsyncStorage.getItem(FIELD_OVERRIDES_KEY);
            if (raw) {
              const overrides = JSON.parse(raw);
              const today = getLocalDateString();
              apiExsBase = apiExs.map((ex: any) => {
                const ov = overrides[ex.id];
                return (ov && ov.date === today) ? { ...ex, fields: ov.fields } : ex;
              });
            }
          } catch { /* non-fatal */ }

          // Fix: Read ADDED_SETS_KEY inline to avoid race with mount useEffect
          // (On real Expo Go devices, AsyncStorage reads can take 20-100ms each,
          //  causing pendingAddedSets to still be null when this merge runs)
          let exsWithAdded = apiExsBase;
          try {
            const todayStr2 = getLocalDateString();
            const savedAdded = await AsyncStorage.getItem(ADDED_SETS_KEY);
            if (savedAdded) {
              const parsed = JSON.parse(savedAdded);
              // Support both old (addedByEx keyed by ID) and new (addedByName keyed by name) format
              const addedMap2 = parsed?.addedByName || parsed?.addedByEx || {};
              const useNameKey2 = !!parsed?.addedByName;
              if (parsed?.date === todayStr2 && Object.keys(addedMap2).length > 0) {
                console.log('[Today] Full-rebuild: found added sets, keys:', Object.keys(addedMap2), 'byName:', useNameKey2);
                console.log('[Today] Full-rebuild: exercise names:', apiExs.map((e: any) => e.name));
                const merged = apiExs.map((ex: any) => {
                  const added = useNameKey2 ? addedMap2[ex.name] : addedMap2[ex.id];
                  if (added?.length > 0) console.log('[Today] Full-rebuild: merging', added.length, 'sets into', ex.name);
                  return added?.length > 0 ? { ...ex, sets: [...ex.sets, ...added] } : ex;
                });
                // Only use merge if we actually found added sets
                if (merged.some((ex: any, i: number) => ex.sets.length > apiExs[i].sets.length)) {
                  exsWithAdded = merged;
                }
              }
            }
          } catch (err) {
            console.warn('[Today] Failed to restore added sets:', err);
          }

          // ── Restore added exercises (from "+ Add Exercise") ─────────────────
          try {
            const storedAdded = await loadAddedExercisesForToday(todayStr);
            if (storedAdded.length > 0) {
              const existingIds = new Set(exsWithAdded.map((e: any) => e.id));
              const newOnes = storedAdded.filter((e: any) => !existingIds.has(e.id));
              if (newOnes.length > 0) {
                exsWithAdded = insertAddedExercises(exsWithAdded, newOnes);
                console.log('[Today] Full-rebuild: restored', newOnes.length, 'added exercises at their saved spots');
              }
            }
          } catch (err) {
            console.warn('[Today] Failed to restore added exercises:', err);
          }
          addedExercisesRestored.current = true;  // restore ran → persist may now prune

          // ── Apply today-only skip list (coach REMOVE / replace-with-upload) ──
          // Filters out prescribed exercises removed for today. Plan-side data
          // is never touched; the list clears itself at day roll.
          try {
            const skippedEntries = await loadSkippedForToday(todayStr);
            if (skippedEntries.length > 0) {
              const isSkipped = buildSkipMatcher(skippedEntries);
              const before = exsWithAdded.length;
              exsWithAdded = exsWithAdded.filter((e: any) => !isSkipped(e));
              console.log('[Today] Full-rebuild: skipped', before - exsWithAdded.length, 'removed exercise(s) for today');
            }
          } catch (err) {
            console.warn('[Today] Failed to apply skip list:', err);
          }

          // ── Drop prescribed sets the athlete removed today ────────────────
          exsWithAdded = await applyRemovedSets(exsWithAdded);

          setExercises(exsWithAdded);
          // Expand only the first exercise by default
          setExpanded(new Set([exsWithAdded[0].id]));

          // Part 2B: Fetch previous workout data for all exercises
          const exNames = apiExs.map((e: any) => e.name).filter(Boolean);
          fetchPreviousData(exNames);

          // Reload logged state + entry IDs from backend
          try {
            const todayStr  = getLocalDateString();
            const logsResp  = await logApi.list({ startDate: todayStr, endDate: todayStr });
            const allLogs   = Array.isArray(logsResp) ? logsResp : (logsResp?.logs || []);
            // Week-0 tracker logs must not match program exercises.
            const todayLogs = allLogs.filter((lg: any) => (lg.week ?? 1) !== 0);

            // Build per-exercise lookup: setIndex-based first, count-based fallback
            const logsByEx = new Map<string, any[]>();
            const bySetIdx = new Map<string, Map<number, string>>();
            for (const lg of todayLogs) {
              const exName = (lg.exercise || '').toLowerCase();
              if (!logsByEx.has(exName)) logsByEx.set(exName, []);
              logsByEx.get(exName)!.push(lg);
              if (lg.setIndex !== undefined && lg.setIndex !== null) {
                if (!bySetIdx.has(exName)) bySetIdx.set(exName, new Map());
                bySetIdx.get(exName)!.set(lg.setIndex as number, lg.id || lg._id);
              }
            }

            const recovered = new Set<string>();
            const recoveredIds: Record<string, string> = {};
            const recoveredValues: Record<string, { weight: string; reps: string }> = {};
            for (const ex of exsWithAdded) {
              const exName = ex.name.toLowerCase();
              const idxMap = bySetIdx.get(exName);
              const exEntries = logsByEx.get(exName) || [];
              if (idxMap && idxMap.size > 0) {
                ex.sets.forEach((s: any, i: number) => {
                  if (idxMap!.has(i)) {
                    recovered.add(s.id);
                    const entryId = idxMap!.get(i)!;
                    recoveredIds[s.id] = entryId;
                    // ── Restore actual logged weight/reps into inputs ──
                    const logEntry = allLogs.find((l: any) => (l.id || l._id) === entryId);
                    if (logEntry) {
                      recoveredValues[s.id] = {
                        weight: String(logEntry.weight ?? 0),
                        reps:   String(logEntry.reps   ?? 1),
                        ...(logEntry.rpe         != null && logEntry.rpe > 0 ? { rpe: String(logEntry.rpe) } : {}),
                        ...(logEntry.elapsedTime != null ? { timeElapsed: String(logEntry.elapsedTime) } : {}),
                        ...(logEntry.distance    != null ? { distance: String(logEntry.distance) } : {}),
                        ...(logEntry.calories    != null ? { calories: String(logEntry.calories) } : {}),
                        ...(logEntry.weightUnit  ? { weightUnit: logEntry.weightUnit } : {}),
                      };
                    }
                  }
                });
              } else {
                const sorted = exEntries
                  .sort((a: any, b: any) => String(a.id || '').localeCompare(String(b.id || '')));
                for (let i = 0; i < Math.min(sorted.length, ex.sets.length); i++) {
                  recovered.add(ex.sets[i].id);
                  if (sorted[i]?.id || sorted[i]?._id) {
                    recoveredIds[ex.sets[i].id] = sorted[i].id || sorted[i]._id;
                  }
                  if (sorted[i]) {
                    recoveredValues[ex.sets[i].id] = {
                      weight: String(sorted[i].weight ?? 0),
                      reps:   String(sorted[i].reps   ?? 1),
                      ...(sorted[i].rpe         != null && sorted[i].rpe > 0 ? { rpe: String(sorted[i].rpe) } : {}),
                      ...(sorted[i].elapsedTime != null ? { timeElapsed: String(sorted[i].elapsedTime) } : {}),
                      ...(sorted[i].distance    != null ? { distance: String(sorted[i].distance) } : {}),
                      ...(sorted[i].calories    != null ? { calories: String(sorted[i].calories) } : {}),
                      ...(sorted[i].weightUnit  ? { weightUnit: sorted[i].weightUnit } : {}),
                    };
                  }
                }
              }
            }
            // Fix 2C: MERGE with existing state — don't clobber sets just logged locally
            setLoggedSets(prev => {
              const merged = new Set(prev);
              recovered.forEach(id => merged.add(id));
              return merged;
            });
            setLogEntryIds(prev => ({ ...prev, ...recoveredIds }));
            // ── Restore actual logged values so inputs show what was logged ──
            if (Object.keys(recoveredValues).length > 0) {
              setSetValues(prev => ({ ...prev, ...recoveredValues }));
            }
          } catch (err) { console.warn('[Today] Full-rebuild log fetch failed:', err); }
        }
      } catch (err) {
        console.warn('[Today] API session fetch failed:', err);
        setSessionIsFromApi(false);  // offline template is on screen — say so
        // Week-gap honesty (Eric, Dec 29): the server now 404s with a clear
        // message when today falls past the plan's last uploaded week, instead
        // of quietly serving Week 1. Show that message, whatever plan kind.
        let weekGap: string | null = null;
        try {
          const msg = String((err as Error)?.message || '');
          if (msg.includes("isn't in your plan yet")) {
            const m = msg.match(/\{.*\}/s);
            weekGap = (m ? JSON.parse(m[0])?.detail : null) || "This week isn't in your plan yet.";
          }
        } catch { /* fall through to generic handling */ }
        if (weekGap) {
          setPlanWeekGap(weekGap);
          planFailedImported = true;    // suppress template + warm-up injection
          setPlanLoadFailed(true);
          setExercises([]);
          setApiSession(null);
        }
        // Imported-plan honesty: a user whose active plan is imported gets a
        // retry card, never the built-in template masquerading as their plan.
        try {
          const wasImported = await AsyncStorage.getItem('active_plan_imported');
          if (!weekGap && wasImported === 'true') {
            planFailedImported = true;
            setPlanLoadFailed(true);
            setExercises([]);   // drop the template that pre-filled the screen
            setApiSession(null);
          }
        } catch { /* flag unreadable → keep legacy template behavior */ }
      }

      // ── Path-independent restore of added exercises ──────────────────────────
      // The inline restore above only runs when the plan API returns exercises.
      // If getTodaySession 404s (e.g. free-training day) or fails (offline),
      // apiExs is empty and the fallback/template session renders — but stored
      // added exercises must STILL be re-hydrated on cold start, and the skip
      // list must STILL be applied. Without the skip here, an API failure left
      // the programmed template on screen and then appended the uploaded
      // workout on top of it — the "both sessions after reload" bug.
      try {
        const storedAdded = await loadAddedExercisesForToday(todayStr);
        const skippedEntries = await loadSkippedForToday(todayStr);
        if (storedAdded.length > 0 || skippedEntries.length > 0) {
          const isSkipped = buildSkipMatcher(skippedEntries);
          setExercises(prev => {
            const ids = new Set(prev.map((e: any) => e.id));
            const missing = storedAdded.filter((e: any) => !ids.has(e.id));
            const merged = missing.length ? [...prev, ...missing] : prev;
            const filtered = skippedEntries.length ? merged.filter((e: any) => !isSkipped(e)) : merged;
            if (!missing.length && filtered.length === prev.length) return prev;
            console.log('[Today] Path-independent: restored', missing.length, 'added,', merged.length - filtered.length, 'skipped');
            return filtered;
          });
        }
      } catch (err) { console.warn('[Today] Path-independent added-exercise restore failed:', err); }
      addedExercisesRestored.current = true;  // a restore attempt ran → persist may now prune

      // ── Path-independent: drop prescribed sets the athlete removed today ────
      // Covers the legacy/API-failure template too, so a removed set stays
      // removed whichever build path rendered the session.
      try {
        const rawRemoved = await AsyncStorage.getItem(REMOVED_SETS_KEY);
        if (rawRemoved) {
          const parsedRm = JSON.parse(rawRemoved);
          if (parsedRm?.date !== todayStr || !parsedRm?.removedByName) {
            await AsyncStorage.removeItem(REMOVED_SETS_KEY);
          } else {
            const byName: Record<string, string[]> = parsedRm.removedByName;
            setExercises(prev => {
              let changed = false;
              const next = prev.map((ex: any) => {
                const removed = byName[ex.name];
                if (!removed?.length) return ex;
                const gone = new Set(removed);
                const kept = ex.sets.filter((s: any) =>
                  s.id.includes('-added-') || !(gone.has(removedSetKey(s.id)) || gone.has(s.id)));
                if (kept.length === ex.sets.length) return ex;
                changed = true;
                return { ...ex, sets: kept };
              });
              return changed ? next : prev;
            });
          }
        }
      } catch (err) { console.warn('[Today] Removed-sets restore failed:', err); }

      // ── Restore today's exercise swaps (date-guarded) ────────────────────────
      // Merge with in-memory state LAST so a swap made just before this rebuild
      // committed is never clobbered by the stored copy.
      try {
        const savedSwaps = await AsyncStorage.getItem(SWAPS_KEY);
        if (savedSwaps) {
          const parsedSw = JSON.parse(savedSwaps);
          if (parsedSw?.date === todayStr && parsedSw?.data && typeof parsedSw.data === 'object') {
            setSwaps(prev => ({ ...parsedSw.data, ...prev }));
          }
        }
      } catch (err) { console.warn('[Today] Swap restore failed:', err); }

      // ── Check today's readiness ──────────────────────────────────────────
      try {
        const rResult = await readinessApi.getToday();
        if (!rResult.hasCheckedIn) {
          // Slight delay so screen renders first
          setTimeout(() => setShowReadiness(true), 600);
        } else if (rResult.readiness) {
          setReadinessScore(rResult.readiness.totalScore);
          const lm = rResult.readiness.loadMultiplier ?? 1.0;
          const ap = rResult.readiness.adjustmentPercent ?? 0;
          setLoadMultiplier(lm);
          setAdjustmentPercent(ap);
          if (rResult.readiness.adjustmentApplied) {
            setReadinessAdjustment(rResult.readiness.adjustmentNote);
          }
        }
      } catch { /* Readiness check not critical */ }

      // ── Phase 5: Load personalised warm-up drills ─────────────────────────
      // Source truth: if API succeeds → isFromApi=true (real programmed drills).
      // If API 404s/throws → isFromApi=false (local fallback — show ⚠ banner).
      // Name-matching is secondary signal only (isGeneric).
      const loadWarmupDrills = async () => {
        // Gate auto-injection:
        //  (a) a plan that carries its own warm-up (category 'warmup' from the
        //      API session) keeps it — never inject a second one;
        //  (b) imported plans get no auto warm-up unless the Settings toggle
        //      ('auto_warmup_imported') opts back in;
        //  (c) warm-ups removed by "Replace session" (on today's skip list)
        //      stay removed instead of resurrecting on the next focus.
        try {
          if (planFailedImported) return;  // retry card is on screen — inject nothing
          if (sessionHasOwnWarmup) return;
          if (sessionIsImported) {
            const optIn = await AsyncStorage.getItem('auto_warmup_imported');
            if (optIn !== 'true') return;
          }
          const savedSkipped = await AsyncStorage.getItem(SKIPPED_EXERCISES_KEY);
          if (savedSkipped) {
            const parsedSk = JSON.parse(savedSkipped);
            if (parsedSk?.date === todayStr && Array.isArray(parsedSk?.skipped)
                && parsedSk.skipped.some((sk: any) => String(sk?.sessionExerciseId || '').startsWith('warmup-api-'))) {
              return;
            }
          }
        } catch { /* gating is best-effort — fall through to normal injection */ }
        try {
          const wu = await warmupApi.getToday();
          const parsed = parseWarmupDrillsFromSteps(wu.steps || []);
          const generic = parsed.length === 0 || parsed.every(d => isGenericWarmupName(d.name));
          setWarmupDrills(parsed);
          setWarmupIsFromApi(true);
          setWarmupIsGeneric(generic);
          setWarmupTitle(wu.title || 'Warm-Up Drills');
          setWarmupFocus(wu.sessionFocus || 'upper');
          setWarmupDuration(wu.duration || '');
          // P1: route warm-up drills into unified exercises array as category='warmup'
          // Removed-sets filter applies here too: this merge REPLACES the warmup
          // exercises wholesale on every load, which silently resurrected a
          // removed warm-up set (Eric, Dec 24).
          const warmupExs = await applyRemovedSets(convertWarmupDrillsToExercises(parsed));
          if (warmupExs.length > 0) {
            setExercises(prev => {
              const withoutWarmupApi = prev.filter(e => !e.id.startsWith('warmup-api-'));
              return [...warmupExs, ...withoutWarmupApi];
            });
          }
        } catch {
          // API failed (404 or network) → use hardcoded fallback, flag as NOT from API
          const fallback = WARMUP_STEPS.map(s => ({
            name: s.name,
            scheme: s.sets + (s.note ? ` · ${s.note}` : ''),
            prescriptionType: 'reps' as const,
          }));
          setWarmupDrills(fallback);
          setWarmupIsFromApi(false);
          setWarmupIsGeneric(true);
          setWarmupTitle('Warm-Up Drills');
          setWarmupFocus('upper');
          setWarmupDuration('');
          // P1: also route fallback drills into exercises (removed-sets filtered)
          const fallbackExs = await applyRemovedSets(convertWarmupDrillsToExercises(fallback));
          if (fallbackExs.length > 0) {
            setExercises(prev => {
              const withoutWarmupApi = prev.filter(e => !e.id.startsWith('warmup-api-'));
              return [...fallbackExs, ...withoutWarmupApi];
            });
          }
        }
      };
      loadWarmupDrills();

      initialLoadDone.current = true;
      lastLoadDate.current = todayStr;
      setLoading(false);
      setRefreshing(false);
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadKey])); 
  // ── Initialize setValues when exercises load/change ─────────────────────────
  useEffect(() => {
    setSetValues(prev => {
      const init: Record<string, { weight: string; reps: string }> = {};
      exercises.forEach(ex => {
        ex.sets.forEach(s => {
          if (!prev[s.id]) {
            // Phase 1: inputs start empty — no pre-fill from target loads or prescription
            init[s.id] = { weight: '', reps: '' };
          }
        });
      });
      return { ...init, ...prev };
    });
  }, [exercises]);

  // ── Apply load multiplier ONLY when loadMultiplier value actually changes ────
  // CRITICAL: Do NOT include `exercises` in deps — that causes it to fire on
  // every add-set, remove-set, and tab-switch, overwriting user-entered values.
  // Use exercisesRef to read current exercises without creating a dependency.
  useEffect(() => {
    if (loadMultiplier >= 1.0 || autoAdjustOverride) return;
    const currentExs = exercisesRef.current;
    if (currentExs.length === 0) return;
    setSetValues(prev => {
      const updated = { ...prev };
      let changed = false;
      currentExs.forEach(ex => {
        ex.sets.forEach(s => {
          // Skip sets the user has manually edited or already logged
          if (userEditedSets.current.has(s.id) || loggedSets.has(s.id)) return;
          if (s.type === 'work' && s.weight > 0) {
            const adjusted = Math.round((s.weight * loadMultiplier) / 5) * 5;
            if (adjusted > 0) {
              updated[s.id] = { ...(prev[s.id] || { reps: s.reps || '' }), weight: String(adjusted) };
              changed = true;
            }
          }
        });
      });
      return changed ? updated : prev;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadMultiplier, autoAdjustOverride]);

  // ── Restore original weights when override is activated ──────────────────────
  useEffect(() => {
    if (!autoAdjustOverride) return;
    const currentExs = exercisesRef.current;
    if (currentExs.length === 0) return;
    setSetValues(prev => {
      const restored = { ...prev };
      currentExs.forEach(ex => {
        ex.sets.forEach(s => {
          // Skip logged sets — don't overwrite values the user already committed
          if (loggedSets.has(s.id)) return;
          if (s.type === 'work' && s.weight > 0) {
            restored[s.id] = { ...(prev[s.id] || { reps: s.reps || '' }), weight: String(s.weight) };
          }
        });
      });
      // Clear user-edited tracking since we're explicitly resetting to plan weights
      userEditedSets.current.clear();
      return restored;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoAdjustOverride]);

  // ── Keep exercisesRef in sync with latest exercises state ────────────────────
  useEffect(() => { exercisesRef.current = exercises; }, [exercises]);
  // ── Keep setValuesRef in sync (stale closure fix for handleLog / handleEditSave) ─
  useEffect(() => { setValuesRef.current = setValues; }, [setValues]);
  // ── Keep trainingModeRef in sync — needed because useFocusEffect callback
  //    is memoised on [loadKey] and would see a stale null if we read the
  //    trainingMode state variable directly inside the callback. ───────────────
  useEffect(() => { trainingModeRef.current = trainingMode; }, [trainingMode]);

  // ── Warm-up reload handler (lifted from WarmupDrillsCard inline prop) ────────
  const handleWarmupReload = useCallback(() => {
    setWarmupIsFromApi(false);
    warmupApi.getToday().then(async wu => {
      const parsed = parseWarmupDrillsFromSteps(wu.steps || []);
      const generic = parsed.length === 0 || parsed.every(d => isGenericWarmupName(d.name));
      setWarmupDrills(parsed);
      setWarmupIsFromApi(true);
      setWarmupIsGeneric(generic);
      setWarmupTitle(wu.title || 'Warm-Up Drills');
      setWarmupFocus(wu.sessionFocus || 'upper');
      setWarmupDuration(wu.duration || '');
      // P1: also refresh exercises (removed-sets filtered — this merge replaces
      // the warmup exercises wholesale and would resurrect removed sets)
      const warmupExs = await applyRemovedSets(convertWarmupDrillsToExercises(parsed));
      if (warmupExs.length > 0) {
        setExercises(prev => {
          const withoutWarmupApi = prev.filter(e => !e.id.startsWith('warmup-api-'));
          return [...warmupExs, ...withoutWarmupApi];
        });
      }
    }).catch(() => { /* stay on fallback */ });
  }, [applyRemovedSets]);

  // ── Readiness submit handler ─────────────────────────────────────────────────
  const handleReadinessSubmit = async (data: { sleepQuality: number; soreness: number; moodEnergy: number }) => {
    setShowReadiness(false);
    try {
      const result = await readinessApi.submit(data);
      setReadinessScore(result.readinessScore);
      const lm = result.loadMultiplier ?? 1.0;
      const ap = result.adjustmentPercent ?? 0;
      setLoadMultiplier(lm);
      setAdjustmentPercent(ap);
      setAutoAdjustOverride(false); // reset override on new readiness check
      if (result.adjustmentApplied) {
        setReadinessAdjustment(result.adjustmentNote);
      }
    } catch (e) { console.warn('Readiness submit failed:', e); }
  };

  // ── Pain report submit handler ───────────────────────────────────────────────
  const handlePainSubmit = async (data: { bodyRegion: string; painType: string; intensity: number; timing: string }) => {
    setShowPainModal(false);
    try {
      const result = await painReportApi.create({
        exerciseName: painExerciseName,
        bodyRegion: data.bodyRegion,
        painType: data.painType,
        intensity: data.intensity,
        timing: data.timing,
        sessionType,
      });
      if (result.flagged && result.alertMessage) {
        setPainAlert(result.alertMessage);
      }
    } catch (e) { console.warn('Pain report failed:', e); }
  };

  const openPainModal = (exerciseName: string) => {
    setPainExerciseName(exerciseName);
    setShowPainModal(true);
  };

  // ── Phase 4: audio beep on interval transitions ─────────────────────────────
  const playBeep = useCallback(async (type: 'round' | 'done' = 'round') => {
    try {
      Haptics.notificationAsync(
        type === 'done'
          ? Haptics.NotificationFeedbackType.Success
          : Haptics.NotificationFeedbackType.Warning
      );
      // expo-av beep (foreground reliable; background requires UIBackgroundModes:audio)
      const { Audio } = require('expo-av');
      await Audio.setAudioModeAsync({ staysActiveInBackground: true, playsInSilentModeIOS: true });
      const { sound } = await Audio.Sound.createAsync(
        require('../../assets/audio/beep.wav'),
        { volume: type === 'done' ? 0.9 : 0.7 }
      );
      await sound.playAsync();
      sound.setOnPlaybackStatusUpdate((s: any) => { if (s.didJustFinish) sound.unloadAsync(); });
    } catch (_) { /* haptics already fired */ }
  }, []);

  // ── Rest timer: COUNT-DOWN (supports count-up for Stopwatch / For Time) ──────
  // Timestamp-based: each tick applies the WALL-CLOCK time elapsed since the
  // last tick instead of assuming exactly 1s. While the app is backgrounded or
  // the phone is locked, JS intervals don't fire — on return the first tick
  // sees the full gap and catches the timer up, so rest keeps real time.
  useEffect(() => {
    if (timerRunning) {
      timerLastTickRef.current = Date.now();
      timerRef.current = setInterval(() => {
        const now = Date.now();
        const elapsedMs = now - timerLastTickRef.current;
        const whole = Math.floor(elapsedMs / 1000);
        if (whole <= 0) return;                       // < 1s since last applied tick
        timerLastTickRef.current += whole * 1000;     // keep the sub-second remainder
        if (timerIsCountUpRef.current) {
          setTimerSeconds(s => s + whole);
        } else {
          setTimerSeconds(s => Math.max(0, s - whole));
        }
      }, 250);
    } else {
      if (timerRef.current) clearInterval(timerRef.current);
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [timerRunning]);

  // ── Rest-complete notification while backgrounded ───────────────────────────
  // When the app leaves the foreground with a rest countdown running, schedule
  // a local notification for the moment rest ends (the in-app beep can't fire
  // while JS is suspended). Cancelled on return to foreground — in-app the
  // existing beep/haptic handles it, so there's never a double alert.
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const cancelRestNotif = () => {
      const id = restNotifIdRef.current;
      if (id) {
        restNotifIdRef.current = null;
        Notifications.cancelScheduledNotificationAsync(id).catch(() => {});
      }
    };
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        cancelRestNotif();
        return;
      }
      // background / inactive
      const isRestCountdown =
        timerRunningRef.current && !timerIsCountUpRef.current && timerModeRef.current === 'rest';
      const secsLeft = timerSecondsRef.current;
      if (!isRestCountdown || secsLeft <= 0 || restNotifIdRef.current) return;
      (async () => {
        try {
          // Never prompt for permission here (the app is mid-background) —
          // only use it if the user already granted notifications.
          const perm = await Notifications.getPermissionsAsync();
          if (!perm.granted) return;
          // Sound is user-controlled: Settings → Notifications → "Rest timer
          // sound" writes this key; absent = on. (A custom beep file would
          // need a native build — app.json sounds config — so this uses the
          // system notification sound.)
          let soundOn = true;
          try { soundOn = (await AsyncStorage.getItem('rest_notif_sound')) !== 'off'; } catch {}
          const exName = timerExerciseNameRef.current;
          const id = await Notifications.scheduleNotificationAsync({
            content: {
              title: 'Rest complete',
              body: exName ? `Next set: ${exName}` : 'Time for your next set.',
              sound: soundOn,
            },
            trigger: {
              type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
              seconds: Math.max(1, secsLeft),
            },
          });
          restNotifIdRef.current = id;
        } catch {}
      })();
    });
    return () => {
      sub.remove();
      cancelRestNotif();
    };
  }, []);

  // ── Timer zero-crossing: mode transitions ────────────────────────────────────
  useEffect(() => {
    if (timerSeconds !== 0 || !timerRunning || timerIsCountUpRef.current) return;

    const mode = timerModeRef.current;

    if (mode === 'emom') {
      const nextRound = timerRoundRef.current + 1;
      const total     = timerTotalRef.current;
      if (total === 0 || nextRound <= total) {
        playBeep('round');
        setTimerRound(nextRound);
        setTimerSeconds(60);
        setTimerTarget(60);
      } else {
        playBeep('done');
        setTimerRunning(false);
      }

    } else if (mode === 'custom_interval') {
      const phase = timerPhaseRef.current;
      playBeep('round');
      if (phase === 'work') {
        setTimerPhase('rest');
        const rs = timerRestIntRef.current;
        setTimerSeconds(rs);
        setTimerTarget(rs);
      } else {
        const nextRound = timerRoundRef.current + 1;
        const total     = timerTotalRef.current;
        if (total === 0 || nextRound <= total) {
          setTimerPhase('work');
          setTimerRound(nextRound);
          const ws = timerWorkRef.current;
          setTimerSeconds(ws);
          setTimerTarget(ws);
        } else {
          playBeep('done');
          setTimerRunning(false);
        }
      }

    } else if (mode === 'hold' && timerHasSidesRef.current && timerSideRef.current === 'left') {
      // Auto-advance left → right
      playBeep('round');
      setTimerSide('right');
      setTimerSeconds(timerTargetRef.current);
      // keep timerRunning = true

    } else {
      // rest, amrap, for_time (user stops), hold (done)
      setTimerRunning(false);
      playBeep('done');
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timerSeconds, timerRunning]);

  // ── Computed values ──────────────────────────────────────────────────────────
  const totalSets   = exercises.reduce((sum, ex) => sum + ex.sets.length, 0);
  const loggedCount = loggedSets.size;
  const progressPct = totalSets > 0 ? (loggedCount / totalSets) * 100 : 0;
  // Allow finish if user has logged at least 1 set (not percentage-based).
  // An athlete who can't complete the whole workout still closes out what they
  // did — the old >=50% gate greyed the button for exactly the sessions where
  // finishing early matters most (tester item 7). The code now matches this
  // comment, which had been promising one-set behaviour all along.
  const canFinish   = loggedCount > 0;

  // Session header values
  const block        = getBlock(week);
  // Prefer the plan's block name ("Intro Phase — Block 1"), which is what the
  // Track tab and Current Block show, then the phase name, then the hardcoded
  // 7-block labels for plan-less sessions.
  const blockLabel   = (((apiSession as any)?.block as string) || ((apiSession as any)?.phase as string) || BLOCK_LABELS[block] || `BLOCK ${block}`).toUpperCase();
  const dayNum       = DAY_NUM[todayName] || 1;
  const sessionType  = apiSession?.session?.sessionType || todaySession?.sessionType || 'Heavy Upper';
  // Display: title the session by what it trains; the intensity word becomes
  // a small tag, shown only when this plan really has heavy and light days.
  const planSessionTypes = ((apiSession as any)?.planSessionTypes as string[] | undefined) ?? null;
  const sessionDisp = sessionDisplay(sessionType, planSessionTypes);
  // The legacy scripted objective/note (todaySession, from programData.ts)
  // belongs ONLY to the built-in program: keyed by weekday, it described the
  // wrong workout on a real plan (yoke/carry conditioning talk on an imported
  // upper-body day). When the athlete has a plan session from the API, speak
  // from that session's own fields — or stay silent, never from the script.
  const planSess: any = apiSession?.session;
  const sessionObj   = SESSION_OBJECTIVES[sessionType]
    || (planSess ? String(planSess.objective || '') : (todaySession?.intentRPETarget || ''));
  const coachNote    = planSess
    ? String(planSess.coachNote || '')
    : (todaySession?.coachingNotes
       || "Drive through today's session with full intent. Build deliberately to your peak and leave no doubt in those supplemental sets.");

  // ── Rest-day preview detection (Eric, Dec 24) ─────────────────────────────
  // Imported plans label each session with its real weekday in the objective
  // ("Friday Deep Knee Flex RPulls"). The server has no session for a rest
  // day and falls back to the nearest one, so Thursday silently showed
  // Friday's workout as if it were today's. When the session's own weekday
  // label disagrees with today, say so instead of pretending.
  const sessionDayLabel = (() => {
    if ((apiSession as any)?.isImported !== true) return null;
    // Only a LEADING weekday counts as a day label — a weekday mentioned
    // mid-sentence in coaching prose must not trigger the banner.
    const txt = String(planSess?.objective || '').trim().toLowerCase();
    for (const w of ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']) {
      if (txt.startsWith(w)) return w;
    }
    return null;
  })();
  const isOtherDayPreview = !!sessionDayLabel && sessionDayLabel !== todayName.toLowerCase();
  // Rest-day screen (Eric, Dec 24): on a plan rest day Today shows a rest
  // card — recovery copy, quick ways to log cardio / light work / stretching
  // (the existing extra-workout logger), an optional phone reminder — instead
  // of presenting another day's session as today's. The real session stays
  // one tap away as an explicit preview.
  const restDayActive = isOtherDayPreview && !showRestPreview;

  const scheduleRestReminder = async (hour: number, minute: number, label: string) => {
    try {
      const ok = await requestNotificationPermissions();
      if (!ok) {
        Alert.alert('Notifications are off', 'Enable notifications for The Program in your phone settings to get rest-day reminders.');
        return;
      }
      const when = new Date();
      when.setHours(hour, minute, 0, 0);
      if (when.getTime() <= Date.now()) {
        Alert.alert('That time has passed', 'Pick a later time today.');
        return;
      }
      // One rest-day reminder at a time — replace any earlier one.
      const prev = await AsyncStorage.getItem(REST_REMINDER_KEY);
      if (prev) {
        try { await Notifications.cancelScheduledNotificationAsync(JSON.parse(prev).id); } catch {}
      }
      const id = await Notifications.scheduleNotificationAsync({
        content: {
          title: 'Rest-day activity',
          body: 'Time for your cardio, light work or stretching — log it in The Program.',
          sound: true,
        },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: when } as any,
      });
      await AsyncStorage.setItem(REST_REMINDER_KEY, JSON.stringify({ id, date: getLocalDateString(), label }));
      setRestReminderLabel(label);
    } catch (err) {
      console.warn('[Today] Rest reminder failed:', err);
    }
  };

  const cancelRestReminder = async () => {
    try {
      const prev = await AsyncStorage.getItem(REST_REMINDER_KEY);
      if (prev) {
        try { await Notifications.cancelScheduledNotificationAsync(JSON.parse(prev).id); } catch {}
        await AsyncStorage.removeItem(REST_REMINDER_KEY);
      }
      setRestReminderLabel(null);
    } catch {}
  };

  // ── Standing rest-day reminder (Eric, Dec 24) ─────────────────────────────
  // "Every rest day at <time>": weekly local notifications on the plan's rest
  // weekdays, so an active rest day (walk, light cardio, stretching) gets its
  // nudge even if the app stays closed. Rest weekdays come from the week's
  // calendar events (a weekday with no plan session); the set is re-derived
  // once a day on Today load so plan changes are picked up.
  // skipJsDay (JS getDay(), 0=Sun…6=Sat): leave that weekday out of this
  // scheduling round — used to silence today's firing once something is
  // already logged; the daily resync restores the full set tomorrow.
  // Core logic lives in utils/notifications so Settings can drive it too.
  const scheduleStandingRestReminders = async (hour: number, minute: number, label: string, silent = false, skipJsDay: number | null = null) => {
    const res = await scheduleStandingRestRemindersUtil(hour, minute, label, skipJsDay);
    if (res.status === 'ok') {
      setStandingRestLabel(label);
      if (!silent) Alert.alert('Standing reminder set', `Every rest day (${res.restCount} day${res.restCount === 1 ? '' : 's'} this week) at ${label}.`);
    } else if (!silent) {
      if (res.status === 'no-permission') Alert.alert('Notifications are off', 'Enable notifications for The Program in your phone settings to get rest-day reminders.');
      else if (res.status === 'no-plan') Alert.alert('No plan sessions found this week', 'A standing rest-day reminder needs a plan to know which days are rest days.');
      else Alert.alert('Could not read your schedule', 'Try again in a moment.');
    }
  };

  // Once the athlete has logged something today, today's reminders are moot:
  // cancel the one-time one, and re-schedule the standing set without today's
  // weekday (restored by tomorrow's daily resync). Idempotent per day.
  const suppressRestRemindersForToday = async () => {
    const todayStr = getLocalDateString();
    try {
      const rawOnce = await AsyncStorage.getItem(REST_REMINDER_KEY);
      if (rawOnce) {
        const parsed = JSON.parse(rawOnce);
        if (parsed?.date === todayStr) {
          try { await Notifications.cancelScheduledNotificationAsync(parsed.id); } catch {}
          await AsyncStorage.removeItem(REST_REMINDER_KEY);
          setRestReminderLabel(null);
        }
      }
    } catch {}
    try {
      const rawStanding = await AsyncStorage.getItem(STANDING_REST_KEY);
      if (rawStanding) {
        const parsed = JSON.parse(rawStanding);
        if (parsed?.label && parsed?.skippedFor !== todayStr) {
          await scheduleStandingRestReminders(parsed.hour, parsed.minute, parsed.label, true, new Date().getDay());
        }
      }
    } catch {}
  };

  const cancelStandingRestReminders = async (clearLabel = true) => {
    await cancelStandingRestRemindersUtil();
    if (clearLabel) setStandingRestLabel(null);
  };

  // Once a day, quietly re-derive the standing reminder's rest weekdays
  // (request is parked by the storage-load effect, which runs before these
  // helpers exist).
  useEffect(() => {
    if (restResyncRequest.current) {
      const { hour, minute, label } = restResyncRequest.current;
      restResyncRequest.current = null;
      scheduleStandingRestReminders(hour, minute, label, true);
    }
  });

  const fmtReminderTime = (h: number, m: number) =>
    `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;

  // Inline hour/minute picker for the rest-day reminders. JS-only on purpose:
  // the installed native build has no date-picker module, and this must ship
  // over the air.
  const renderRestTimePicker = (onSet: (h: number, m: number, label: string) => void) => (
    <View style={{ marginTop: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: '#5B9CF555', backgroundColor: '#5B9CF508' }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
        {Array.from({ length: 17 }, (_, i) => i + 5).map(h => (
          <TouchableOpacity
            key={h}
            onPress={() => setRestPickHour(h)}
            style={{ paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: restPickHour === h ? '#5B9CF5' : COLORS.border, backgroundColor: restPickHour === h ? '#5B9CF522' : 'transparent' }}
          >
            <Text style={{ fontSize: 12, fontWeight: '700', color: restPickHour === h ? '#5B9CF5' : COLORS.text.muted }}>
              {((h + 11) % 12) + 1} {h < 12 ? 'AM' : 'PM'}
            </Text>
          </TouchableOpacity>
        ))}
      </ScrollView>
      <View style={{ flexDirection: 'row', gap: 6, marginTop: 8 }}>
        {[0, 15, 30, 45].map(m => (
          <TouchableOpacity
            key={m}
            onPress={() => setRestPickMinute(m)}
            style={{ flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: restPickMinute === m ? '#5B9CF5' : COLORS.border, backgroundColor: restPickMinute === m ? '#5B9CF522' : 'transparent' }}
          >
            <Text style={{ fontSize: 12, fontWeight: '700', color: restPickMinute === m ? '#5B9CF5' : COLORS.text.muted }}>:{String(m).padStart(2, '0')}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
        <TouchableOpacity
          onPress={() => setRestPickerFor(null)}
          style={{ flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 8, borderWidth: 1, borderColor: COLORS.border }}
        >
          <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.text.muted }}>Cancel</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => {
            setRestPickerFor(null);
            onSet(restPickHour, restPickMinute, fmtReminderTime(restPickHour, restPickMinute));
          }}
          style={{ flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 8, backgroundColor: '#5B9CF5' }}
        >
          <Text style={{ fontSize: 12, fontWeight: '800', color: COLORS.primary }}>Set {fmtReminderTime(restPickHour, restPickMinute)}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  // ── Handlers ─────────────────────────────────────────────────────────────────
  // Audit Bug #8 fix: exerciseName and set were typed as optional, but the
  // optimistic UI update on line below this happens BEFORE the if-guard that
  // checks for exerciseName. If a future caller is added without those args,
  // the set would appear logged on screen but never persist to the server.
  // Tightening the types so TypeScript catches that mistake at compile time.
  const handleLog = async (setId: string, exerciseName: string, set: ExSet) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setLoggedSets(prev => new Set([...prev, setId]));
    noteWorkoutActivity(); // whole-workout stopwatch: first set anchors it, every set refreshes lastLogAt

    // If user logs more sets after finishing, allow them to re-finish
    if (sessionFinished) {
      setSessionFinished(false);
      clearFinishedToday();
    }

    // A new log supersedes any advance still waiting on an unanswered effort
    // prompt — without this a stale pendingAdvance from an earlier set fires
    // on the next prompt answer and expands/collapses the wrong cards.
    pendingAdvance.current = null;

    // Determine rest duration: user selection > session-sticky default > category default
    const exForSet = exercises.find(e => e.sets.some(s => s.id === setId));
    const restDuration = exForSet
      ? (exerciseRestDurations[exForSet.id] ?? sessionRestDefault ?? REST_CONFIG[exForSet.category].default)
      : 120;
    const logName = exForSet ? (swaps[exForSet.id]?.replacement ?? exForSet.name) : (exerciseName ?? '');
    // Hoist hasRpe above auto-advance so both blocks can reference it
    const exFieldsForLog = exForSet?.fields ?? [{ type: 'weight' }, { type: 'reps' }];
    const hasRpe = exFieldsForLog.some(f => f.type === 'rpe');

    // Start count-DOWN timer from rest duration — unless this was the LAST
    // unlogged set of the whole session (Eric, Dec 29): nothing follows, so
    // there is no rest to time. Counts sets globally, so out-of-order logging
    // and removed/skipped exercises (already absent from `exercises`) are
    // handled. A rest countdown still running from the previous set stops;
    // hand-started timer modes (stopwatch, EMOM, ...) are left alone.
    const loggedAfterThis = new Set([...loggedSets, setId]);
    const sessionHasSetsLeft = exercises.some(ex => ex.sets.some(st => !loggedAfterThis.has(st.id)));
    if (sessionHasSetsLeft) {
      setTimerSeconds(restDuration);
      setTimerTarget(restDuration);
      setTimerExerciseName(logName);
      setTimerExerciseId(exForSet?.id ?? '');
      setTimerRunning(true);
    } else if (timerMode === 'rest' && !timerIsCountUp) {
      setTimerRunning(false);
      setTimerSeconds(0);
      setTimerTarget(0);
    }

    // ── Auto-advance: collapse current exercise + expand next when all sets done ──
    const currentEx = exForSet;
    if (currentEx) {
      const updatedLoggedSets = new Set([...loggedSets, setId]);
      const allDone = currentEx.sets.every(s => updatedLoggedSets.has(s.id));
      if (allDone) {
        const currentIdx = exercises.findIndex(e => e.id === currentEx.id);
        const nextEx = exercises.slice(currentIdx + 1).find(ex =>
          ex.sets.some(s => !updatedLoggedSets.has(s.id))
        );
        if (nextEx) {
          const nextRestDur = exerciseRestDurations[nextEx.id] ?? sessionRestDefault ?? REST_CONFIG[nextEx.category].default;
          if (hasRpe) {
            // RPE field present → no effort prompt → advance immediately as before
            setTimeout(() => {
              setExpanded(prev => {
                const next = new Set(prev);
                next.delete(currentEx.id);
                next.add(nextEx.id);
                return next;
              });
              setTimerSeconds(nextRestDur);
              setTimerTarget(nextRestDur);
              setTimerExerciseName(nextEx.name);
              setTimerExerciseId(nextEx.id);
              setTimerRunning(true);
            }, 600);
          } else {
            // B1 fix: effort prompt will appear → defer advance until prompt is answered/skipped
            pendingAdvance.current = { currentExId: currentEx.id, nextEx, nextRestDur };
          }
        }
      }
    }

    // Use edited input values if available, fall back to set defaults
    // Read from ref so latest keystrokes are always captured regardless of React commit timing
    const currentVals = setValuesRef.current[setId] ?? setValues[setId];

    if (exerciseName) {
      let postSucceeded = false;
      let logName = exerciseName;
      // Hoist these so PR detection (outside try) can read them
      let payloadWeight = 0;
      let payloadReps   = 0;
      let payloadElapsedTime: number | undefined = undefined;  // P4 hoist
      let payloadDistance:    number | undefined = undefined;  // P4 hoist
      let setWeightUnit: string = profileUnits === 'kgs' ? 'kg' : 'lb'; // P4 hoist
      let exForSet: typeof exercises[0] | undefined;
      try {
        const todayStr  = getLocalDateString();
        const dayOfWeek = new Date().toLocaleDateString('en-US', { weekday: 'long' });
        exForSet  = exercises.find(e => e.sets.some(s => s.id === setId));
        const setIdx    = exForSet ? exForSet.sets.findIndex(s => s.id === setId) : -1;
        // A swapped exercise logs under the lift the athlete actually did
        logName = exForSet ? (swaps[exForSet.id]?.replacement ?? exForSet.name) : exerciseName;

        // P2b: unified payload — read from exercise.fields
        const exFields = exForSet?.fields ?? [{ type: 'weight' }, { type: 'reps' }];
        const hasWeight = exFields.some(f => f.type === 'weight');
        const hasReps   = exFields.some(f => f.type === 'reps');
        const hasTime   = exFields.some(f => f.type === 'time');
        const hasDist   = exFields.some(f => f.type === 'distance');
        const hasCal    = exFields.some(f => f.type === 'calories');
        // hasRpe is hoisted above the auto-advance block — reuse it here

        // P4: per-set weight unit — user's row toggle or profile default
        // P4 FIX: use || so '' (cleared override) falls back to global setting, not empty string
        setWeightUnit = (currentVals as any)?.weightUnit || (profileUnits === 'kgs' ? 'kg' : 'lb');

        // P2b: send 0 for absent fields so backend e1RM guard works correctly
        payloadWeight = hasWeight
          ? (parseFloat((currentVals as any)?.weight ?? '') || (set?.weight || 0))
          : 0;
        payloadReps = hasReps
          ? (parseInt((currentVals as any)?.reps ?? '') || 0)
          : 0;
        // P4: use let so hoisted vars are set here inside try
        payloadElapsedTime = hasTime
          ? (parseFloat((currentVals as any)?.timeElapsed ?? '') || undefined)
          : undefined;
        payloadDistance = hasDist
          ? (parseFloat((currentVals as any)?.distance ?? '') || undefined)
          : undefined;
        const payloadCalories = hasCal
          ? (parseFloat((currentVals as any)?.calories ?? '') || undefined)
          : undefined;
        // rpe 0 = "not entered" — both when the exercise has no RPE field
        // (planks, carries, cardio) AND when the field was left blank. Never
        // invent a 7 the athlete didn't give: averages and the coach read 0
        // as unrated.
        const payloadRpe = hasRpe
          ? (parseFloat((currentVals as any)?.rpe ?? '') || 0)
          : 0;

        // Derive prescriptionType for analytics (informational — not used for e1RM)
        const prescriptionType = hasTime && !hasReps ? 'timed'
          : !hasWeight && hasReps ? 'reps'
          : undefined;

        const result = await logApi.create({
          date:     todayStr,
          week:     week || 1,
          day:      dayOfWeek,
          sessionType: sessionType || 'Training',
          exercise: logName,
          sets:     1,
          weight:   payloadWeight,
          reps:     payloadReps,
          rpe:      payloadRpe,
          pain:     0,
          completed: 'yes',
          setIndex: setIdx >= 0 ? setIdx : undefined,
          notes:    notesByExercise[exForSet?.id ?? ''] || undefined,
          category: exForSet?.category,
          prescriptionType,
          weightUnit: setWeightUnit,                              // P4: per-set unit
          ...(payloadElapsedTime !== undefined && { elapsedTime: payloadElapsedTime }),
          ...(payloadDistance !== undefined && { distance: payloadDistance }),
          ...(payloadCalories !== undefined && { calories: payloadCalories }),
        });
        if (result?._id || result?.id) {
          const entryId = result._id || result.id;
          setLogEntryIds(prev => ({ ...prev, [setId]: entryId }));
          // ── Phase 6: trigger off-row effort prompt ──────────────────────────
          // P2b: skip prompt when exercise has an explicit RPE field — effort already captured
          if (exForSet?.id && !hasRpe) {
            if (pendingEffortTimer.current) clearTimeout(pendingEffortTimer.current);
            setPendingEffort({ exerciseId: exForSet.id, logEntryId: entryId });
            // B2 fix: no auto-dismiss timer — prompt persists until user answers or taps skip
          }
          // Persistence is handled by the dedicated loggedSets useEffect above
        }
        postSucceeded = true;
      } catch (err: any) {
        console.warn('[Today] Backend log failed:', err);
        // Rollback the optimistic local state so the UI reflects reality
        setLoggedSets(prev => { const next = new Set(prev); next.delete(setId); return next; });
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        Alert.alert(
          'Log Failed',
          `Could not save your set. Check your connection and try again.\n\n${err?.message || ''}`,
          [{ text: 'OK' }]
        );
      }

      // ── PR detection (runs only if POST succeeded; errors here are non-fatal) ──
      // Skip PR detection for warmup/cooldown/prehab — they must not write to e1RM or PR board
      if (postSucceeded) {
        try {
          const exCat = exForSet?.category;
          if (exCat !== 'warmup' && exCat !== 'cooldown' && exCat !== 'prehab') {
            let prData: any = null;
            if (exCat === 'gpp') {
              // P4: conditioning PR — time/distance/load comparison with bucketing
              prData = await checkForConditioningPR(logName, payloadElapsedTime, payloadDistance, payloadWeight);
            } else {
              // Strength PR — normalized e1RM comparison
              prData = await checkForPR(logName, payloadWeight, payloadReps, setWeightUnit);
            }
            if (prData) {
              setPrCelebration(prData);
              setPrExercises(prev => new Set([...prev, logName]));
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            }
          }
        } catch (prErr) {
          console.warn('[Today] PR detection failed (non-fatal):', prErr);
        }
      }
    }
  };

  const handleSetValueChange = (setId: string, field: keyof SetValueMap, value: string) => {
    userEditedSets.current.add(setId); // Fix: track user-edited sets to protect from auto-adjust
    setSetValues(prev => ({
      ...prev,
      [setId]: { ...(prev[setId] || { weight: '', reps: '' }), [field]: value },
    }));
  };

  // ── P2b: handle fields change from ExerciseCard (scope: today or everyTime) ─
  const handleFieldsChange = async (exercise: Exercise, newFields: FieldSpec[], scope: 'today' | 'everyTime') => {
    // Always update local state immediately
    setExercises(prev => prev.map(ex => ex.id === exercise.id ? { ...ex, fields: newFields } : ex));
    if (scope === 'everyTime' && planId && sessionId && exercise.id) {
      try {
        await exerciseApi.updateExerciseFields(planId, sessionId, exercise.id, newFields);
      } catch (err) {
        console.warn('[Today] Failed to persist exercise fields:', err);
      }
    } else {
      // A1 fix: 'today' scope — persist locally so it survives tab switches and reloads
      try {
        const today = getLocalDateString();
        const raw = await AsyncStorage.getItem(FIELD_OVERRIDES_KEY);
        const overrides = raw ? JSON.parse(raw) : {};
        overrides[exercise.id] = { fields: newFields, date: today };
        await AsyncStorage.setItem(FIELD_OVERRIDES_KEY, JSON.stringify(overrides));
      } catch (err) {
        console.warn('[Today] local field override save failed:', err);
      }
    }
  };

  // ── Phase 6: effort selection → PATCH endpoint + repsInTank→RPE mapping ───
  // Null = timed out / skipped (coach sees null, NOT confusion with 0=max effort)
  const REPS_IN_TANK_TO_RPE: Record<number, number> = { 0: 10, 1: 9, 2: 8, 3: 7 };

  const handleEffortSelect = async (repsInTankValue: number | null) => {
    if (!pendingEffort) return;
    const { exerciseId, logEntryId } = pendingEffort;

    // Clear the pending prompt immediately (null = didn't answer; value = answered)
    if (pendingEffortTimer.current) clearTimeout(pendingEffortTimer.current);
    setPendingEffort(null);

    // B1 fix: execute deferred auto-advance now that the prompt is answered/skipped.
    // Advance the cards ONLY — the rest timer already started when the set was
    // logged, and answering/skipping the prompt must never restart it (the
    // athlete may answer seconds or minutes into their rest).
    if (pendingAdvance.current) {
      const { currentExId, nextEx: pa_nextEx } = pendingAdvance.current;
      pendingAdvance.current = null;
      setTimeout(() => {
        setExpanded(prev => {
          const next = new Set(prev);
          next.delete(currentExId);
          next.add(pa_nextEx.id);
          return next;
        });
      }, 300); // brief delay so dismissal animation plays first
    }

    // Store locally (for session avgRPE) and PATCH to DB (for coach context)
    setRepsInTank(prev => ({ ...prev, [logEntryId]: repsInTankValue }));

    // Map reps_in_tank → RPE proxy for session rating (0→10, 1→9, 2→8, 3+→7)
    const rpeProxy = repsInTankValue !== null ? (REPS_IN_TANK_TO_RPE[repsInTankValue] ?? 7) : null;
    if (rpeProxy !== null) {
      setEfforts(prev => ({ ...prev, [exerciseId]: rpeProxy }));
    }

    // PATCH to DB — reps_in_tank null=timed out/no-answer, never confused with 0=max
    try {
      await logApi.patchEffort(logEntryId, repsInTankValue);
    } catch { /* non-critical — coach context gracefully handles missing field */ }
  };

  const handleEffortChange = (exerciseId: string, v: number) => {
    setEfforts(prev => ({ ...prev, [exerciseId]: v }));
  };

  const handleAddSet = (exerciseId: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

    // If user adds sets after finishing, re-enable the FINISH button
    if (sessionFinished) {
      setSessionFinished(false);
      clearFinishedToday();
    }

    const ex = exercises.find(e => e.id === exerciseId);
    if (!ex) return;
    const lastSet  = ex.sets[ex.sets.length - 1];
    const newSetId = `${exerciseId}-added-${Date.now()}`;
    const newSet: ExSet = {
      id:     newSetId,
      type:   'work',
      weight: lastSet?.weight || 0,
      reps:   lastSet?.reps || '5',
      label:  'Work',
    };
    // Pure state update — no side effects inside updater.
    // Persistence is handled by the dedicated useEffect above (exercises dependency).
    setExercises(prev => prev.map(e =>
      e.id !== exerciseId ? e : { ...e, sets: [...e.sets, newSet] }
    ));
    // Initialize setValues for the new set (separate call, outside updater — Fix 3)
    setSetValues(prev => ({
      ...prev,
      [newSetId]: {
        weight: lastSet?.weight > 0 ? String(lastSet.weight) : '',
        reps:   lastSet?.reps || '',
      },
    }));
  };

  const handlePain = (setId: string) => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    // Pain per-set tracking removed — use card-level Pain button instead
  };

  const handleRemoveSet = (exId: string, setId: string) => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    const wasLogged = loggedSets.has(setId);
    setLoggedSets(prev => { const next = new Set(prev); next.delete(setId); return next; });
    // A removed PRESCRIBED set must be remembered, or the plan rebuild brings
    // it back on close/reopen. Added-set removals need no record: the
    // added-sets persistence recomputes from state.
    if (!setId.includes('-added-')) {
      const exName = exercises.find(e => e.id === exId)?.name;
      if (exName) recordRemovedSet(exName, setId);
    }
    // Pure state update — persistence handled by the exercises useEffect (Fix 2+3)
    setExercises(prev => prev.map(e =>
      e.id !== exId ? e : { ...e, sets: e.sets.filter(s => s.id !== setId) }
    ));
    if (wasLogged && logEntryIds[setId]) {
      logApi.delete(logEntryIds[setId]).catch(() => {});
      setLogEntryIds(prev => { const n = { ...prev }; delete n[setId]; return n; });
    }
  };

  /**
   * Build the field-derived half of a log payload for one set.
   *
   * Logging and editing have to produce the same shape. The edit handlers used
   * to send a bare {weight, reps, rpe: 7}, which dropped the per-set unit tag —
   * and the server reads a missing weightUnit as pounds (`entry.weightUnit or
   * "lbs"`), so an edited kilo set was scored as though the number were pounds.
   * The flat rpe: 7 was just as bad: it overwrote the effort the athlete
   * actually entered, which is the signal the load suggestions read.
   */
  const buildSetFieldPayload = (
    ex: { fields?: FieldSpec[]; category?: string } | undefined,
    setId: string,
  ) => {
    const vals     = setValuesRef.current[setId] ?? setValues[setId];
    const exFields = ex?.fields ?? [{ type: 'weight' }, { type: 'reps' }];
    const flags = {
      hasWeight: exFields.some(f => f.type === 'weight'),
      hasReps:   exFields.some(f => f.type === 'reps'),
      hasTime:   exFields.some(f => f.type === 'time'),
      hasDist:   exFields.some(f => f.type === 'distance'),
      hasCal:    exFields.some(f => f.type === 'calories'),
      hasRpe:    exFields.some(f => f.type === 'rpe'),
    };
    const elapsedTime = flags.hasTime ? (parseFloat((vals as any)?.timeElapsed ?? '') || undefined) : undefined;
    const distance    = flags.hasDist ? (parseFloat((vals as any)?.distance    ?? '') || undefined) : undefined;
    const calories    = flags.hasCal  ? (parseFloat((vals as any)?.calories    ?? '') || undefined) : undefined;

    const values = {
      sets:       1,
      weight:     flags.hasWeight ? (parseFloat((vals as any)?.weight ?? '') || 0) : 0,
      reps:       flags.hasReps   ? (parseInt((vals as any)?.reps     ?? '') || 0) : 0,
      rpe:        flags.hasRpe    ? (parseFloat((vals as any)?.rpe    ?? '') || 0) : 0, // 0 = not entered (blank field or no RPE field)
      pain:       0,
      completed:  'yes',
      category:   ex?.category,
      // P4: per-set toggle wins; '' (cleared override) falls back to the profile default
      weightUnit: (vals as any)?.weightUnit || (profileUnits === 'kgs' ? 'kg' : 'lb'),
      ...(elapsedTime !== undefined && { elapsedTime }),
      ...(distance    !== undefined && { distance }),
      ...(calories    !== undefined && { calories }),
    };
    return { values, flags };
  };

  const handleEditSave = async (exId: string, setId: string) => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    const ex = exercises.find(e => e.id === exId);
    if (!ex) return;
    const setIdx  = ex.sets.findIndex(s => s.id === setId);
    const entryId = logEntryIds[setId];
    const { values, flags } = buildSetFieldPayload(ex, setId);
    const todayStr  = getLocalDateString();
    const dayOfWeek = new Date().toLocaleDateString('en-US', { weekday: 'long' });
    const payload = {
      date: todayStr, week: week || 1, day: dayOfWeek,
      sessionType: sessionType || 'Training',
      exercise: ex.name,
      setIndex: setIdx >= 0 ? setIdx : undefined,
      notes: notesByExercise[ex.id] || undefined,
      prescriptionType: flags.hasTime && !flags.hasReps ? 'timed'
        : !flags.hasWeight && flags.hasReps ? 'reps'
        : undefined,
      ...values,
    };
    try {
      if (entryId) {
        // Edit in place rather than delete-then-recreate. The entry keeps its
        // id, so it stays attached to its session, and a failure here leaves
        // the original row untouched instead of destroying it — there is no
        // longer a window where the set exists nowhere.
        await logApi.update(entryId, payload);
      } else {
        const result = await logApi.create(payload);
        if (result?._id || result?.id) {
          setLogEntryIds(prev => ({ ...prev, [setId]: result._id || result.id }));
        }
      }
    } catch (e) {
      console.warn('[Today] Edit save failed:', e);
      // The row on the server is still the pre-edit one, so logEntryIds stays
      // valid — don't drop it. Tell the athlete their change didn't land.
      Alert.alert('Edit not saved', 'Your change could not be saved. Please try again.');
    }
  };

  // ── Un-log: tapping a logged set's checkmark reverses it (tester item 8) ─────
  // Guarded per-set so a double-tap can't race the server write.
  const unlogInFlight = useRef<Set<string>>(new Set());

  const handleUnlog = async (setId: string) => {
    if (unlogInFlight.current.has(setId) || !loggedSets.has(setId)) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    unlogInFlight.current.add(setId);
    const entryId = logEntryIds[setId];
    // Optimistic: the row flips back instantly; restored below if the server says no.
    setLoggedSets(prev => { const n = new Set(prev); n.delete(setId); return n; });
    // A finished session with a set withdrawn isn't finished any more.
    if (sessionFinished) { setSessionFinished(false); clearFinishedToday(); }
    try {
      if (entryId) {
        await logApi.delete(entryId);
        setLogEntryIds(prev => { const n = { ...prev }; delete n[setId]; return n; });
      }
    } catch (e) {
      console.warn('[Today] Unlog failed:', e);
      setLoggedSets(prev => new Set([...prev, setId]));
    } finally {
      unlogInFlight.current.delete(setId);
    }
  };

  const handleToggleExpand = (exId: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // Exit remove/edit mode when switching to a different card
    if (removeModeExId && removeModeExId !== exId) setRemoveModeExId(null);
    if (editModeExId && editModeExId !== exId) setEditModeExId(null);
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(exId)) next.delete(exId); else next.add(exId);
      return next;
    });
  };

  const openAdjust = (id: string, name: string) => {
    setPickerMode('swap'); setAdjustKey(id); setAdjustName(name); setModal(true);
  };

  // ── Kebab menu handlers (Phase 1C) ──────────────────────────────────────────
  const planId    = apiSession?.planId ?? '';
  const sessionId = (apiSession?.session as any)?.sessionId ?? '';
  const isDynamicSession = ((apiSession?.session?.sessionType as string) || '')
    .toLowerCase().includes('speed');

  const handleKebabCategory = async (backendCategory: string) => {
    if (!kebabMenuExId) return;
    // Added/uploaded exercises (added-ex-*) don't exist in the plan document —
    // the plan endpoint can't move them, and the old unconditional call made
    // "change category" silently do nothing for scanned/uploaded exercises.
    // Their category lives in the added-exercise record: updating state here
    // is enough, the existing debounced persist mirrors it to storage and the
    // server.
    const isAddedRow = kebabMenuExId.startsWith('added-ex-');
    if (!isAddedRow && (!planId || !sessionId)) return;
    setKebabSaving(true);
    try {
      if (!isAddedRow) {
        await exerciseApi.updateCategory(planId, sessionId, kebabMenuExId, backendCategory);
      }
      // Map backend category → frontend display category
      const frontendCat =
        backendCategory === 'warmup'       ? 'warmup' :
        backendCategory === 'cooldown'     ? 'cooldown' :
        backendCategory === 'main'         ? (isDynamicSession ? 'speed' : 'primary') :
        backendCategory === 'supplemental' ? 'supplemental' :
        backendCategory === 'prehab'       ? 'prehab' : 'accessory';
      setExercises(prev => prev.map(ex =>
        ex.id === kebabMenuExId ? { ...ex, category: frontendCat as any } : ex
      ));
    } catch (e) { console.warn('[Kebab] Category update failed:', e); }
    setKebabSaving(false);
    setKebabMenuExId(null);
  };

  // One up/down move, added-exercise-aware: local-only exercises never hit the
  // API (the server 404s on their ids), and a plan exercise stepping over an
  // added row translates to the plan-only index — or to no API call at all
  // when the plan order didn't actually change.
  const stepReorder = async (exerciseId: string, direction: 'up' | 'down'): Promise<void> => {
    const next = swapWithinGroup(exercises, exerciseId, direction);
    if (next === exercises) return; // at section edge → no-op
    if (isLocalOnlyExercise(exerciseId)) { setExercises(next); return; }
    if (groupHasLocalAdds(exercises, exerciseId)) {
      const planAfter = planOnlyGroupIndex(next, exerciseId);
      if (planAfter >= 0 && planAfter !== planOnlyGroupIndex(exercises, exerciseId)) {
        await exerciseApi.reorderExercise(planId!, sessionId!, exerciseId, { newIndex: planAfter });
      }
      setExercises(next);
      return;
    }
    await exerciseApi.reorderExercise(planId!, sessionId!, exerciseId, direction);
    setExercises(next);
  };

  const handleKebabOrder = async (direction: 'up' | 'down') => {
    if (!kebabMenuExId || !planId || !sessionId) return;
    setKebabSaving(true);
    try {
      await stepReorder(kebabMenuExId, direction);
    } catch (e) { console.warn('[Kebab] Reorder failed:', e); }
    setKebabSaving(false);
    setKebabMenuExId(null);
  };

  // ── Direct inline reorder (↑↓ arrows on card header) ────────────────────────
  const handleDirectOrder = useCallback(async (exerciseId: string, direction: 'up' | 'down') => {
    if (!planId || !sessionId) return;
    try {
      await stepReorder(exerciseId, direction);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (e) { console.warn('[Reorder] Failed:', e); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planId, sessionId, exercises]);

  // ── Drag-to-reorder: move an exercise to an absolute slot within its section ──
  const handleDragReorder = useCallback(async (exerciseId: string, toIndex: number) => {
    if (!planId || !sessionId) return;
    const prevSnapshot = exercises;
    const next = moveWithinGroup(exercises, exerciseId, toIndex);
    if (next === exercises) return;
    setExercises(next);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // Added-for-today exercises: the local move is the whole job (auto-persist
    // saves the new order); the server would 404 on their ids.
    if (isLocalOnlyExercise(exerciseId)) return;
    // Translate the on-screen drop slot into the plan-only index. When the
    // move only crossed added rows, the plan order didn't change: skip the API.
    const planIndexAfter = planOnlyGroupIndex(next, exerciseId);
    if (planIndexAfter < 0 || planIndexAfter === planOnlyGroupIndex(exercises, exerciseId)) return;
    try {
      await exerciseApi.reorderExercise(planId, sessionId, exerciseId, { newIndex: planIndexAfter });
    } catch (e) {
      console.warn('[DragReorder] Failed, rolling back:', e);
      setExercises(prevSnapshot);
      Alert.alert('Reorder failed', 'Could not save the new order. Please try again.');
    }
  }, [planId, sessionId, exercises]);

  // Program-mode display-group arrays (drive rendering AND drag-reorder isolation).
  const warmupExercises   = exercises.filter(ex => ex.category === 'warmup');
  const mainExercises     = exercises.filter(ex => ex.category !== 'warmup' && ex.category !== 'cooldown' && ex.category !== 'gpp');
  const gppExercises      = exercises.filter(ex => ex.category === 'gpp');
  const cooldownExercises = exercises.filter(ex => ex.category === 'cooldown');

  // ── Phase 2: Kebab action handlers ────────────────────────────────────────────

  // SWAP — close kebab, open ExercisePicker with this exercise
  const handleKebabSwap = useCallback(() => {
    const ex = exercises.find(e => e.id === kebabMenuExId);
    if (!ex) return;
    const name = swaps[ex.id]?.replacement ?? ex.name;
    setKebabMenuExId(null);
    openAdjust(ex.id, name);
  }, [exercises, kebabMenuExId, swaps]);

  // REPORT PAIN — close kebab, open PainReportModal
  const handleKebabPain = useCallback(() => {
    const ex = exercises.find(e => e.id === kebabMenuExId);
    if (!ex) return;
    const name = swaps[ex.id]?.replacement ?? ex.name;
    setKebabMenuExId(null);
    openPainModal(name);
  }, [exercises, kebabMenuExId, swaps]);

  // ADJUST WEIGHT — open adjust-weight sub-sheet with current weights as draft
  const handleKebabAdjustOpen = useCallback(() => {
    const ex = exercises.find(e => e.id === kebabMenuExId);
    if (!ex) return;
    const draft: Record<string, string> = {};
    ex.sets.forEach(s => { draft[s.id] = setValues[s.id]?.weight ?? ''; });
    setAdjustDraftWeights(draft);
    setAdjustFillAll('');
    setShowSubCatSheet(false);
    setShowAdjustSheet(true);
  }, [exercises, kebabMenuExId, setValues]);

  // ADJUST WEIGHT APPLY — write draft weights to setValues
  const handleKebabAdjustApply = useCallback(() => {
    setSetValues(prev => {
      const next = { ...prev };
      Object.entries(adjustDraftWeights).forEach(([setId, weight]) => {
        next[setId] = { ...(next[setId] ?? { weight: '', reps: '' }), weight };
      });
      return next;
    });
    setShowAdjustSheet(false);
    setKebabMenuExId(null);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  }, [adjustDraftWeights]);

  // REMOVE — show in-modal confirmation sheet (works on web + native)
  const handleKebabRemove = useCallback(() => {
    setShowRemoveConfirm(true);
  }, []);

  // REMOVE CONFIRMED — delete from state + API
  const handleKebabRemoveConfirmed = useCallback(async () => {
    if (!kebabMenuExId) return;
    setShowRemoveConfirm(false);
    setKebabSaving(true);
    try {
      if (planId && sessionId && kebabMenuExId) {
        await exerciseApi.removeExercise(planId, sessionId, kebabMenuExId);
      }
      setExercises(prev => prev.filter(e => e.id !== kebabMenuExId));
      setKebabMenuExId(null);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    } catch (e) {
      console.warn('[Kebab] Remove failed:', e);
      // Still remove locally even if API fails
      setExercises(prev => prev.filter(e => e.id !== kebabMenuExId));
      setKebabMenuExId(null);
    }
    setKebabSaving(false);
  }, [exercises, kebabMenuExId, swaps, planId, sessionId]);

  const handleConfirmSwap = async (picked: PickedExercise) => {
    setModal(false);
    const key = adjustKey;
    const original = adjustName;
    const replacement = picked.name;
    const reason: AdjustReason = (picked.reason as AdjustReason) || 'Preference';
    setSwaps(prev => ({ ...prev, [key]: { original, replacement, reason } }));
    // Persist today's swaps so they survive reloads (date-keyed, clears at day roll)
    try {
      const nextSwaps = { ...swaps, [key]: { original, replacement, reason } };
      await AsyncStorage.setItem(SWAPS_KEY, JSON.stringify({ date: getLocalDateString(), data: nextSwaps }));
    } catch (e) { console.warn('[Today] Failed to persist swaps:', e); }
    try {
      const day = todayName === 'Sunday' ? 'Monday' : todayName;
      await substitutionApi.log({
        date: getLocalDateString(),
        week, day, sessionType,
        originalExercise: extractExerciseName(original),
        replacementExercise: replacement,
        reason,
      });
    } catch (e) { console.warn('Substitution log failed:', e); }
  };

  // ── Add Exercise (program mode only) ─────────────────────────────────────────
  const handleAddExercise = (picked: PickedExercise) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const newExId  = `added-ex-${Date.now()}`;
    const newSetId = `${newExId}-set-0`;
    // Honour the section the user chose (custom exercises); built-in 'main' → primary.
    const catMap: Record<string, ExCategory> = {
      warmup: 'warmup', cooldown: 'cooldown', gpp: 'gpp',
      primary: 'primary', main: 'primary', speed: 'speed',
      supplemental: 'supplemental', accessory: 'accessory', prehab: 'prehab',
    };
    const displayCat: ExCategory = catMap[picked.category] ?? 'supplemental';
    const fields: FieldSpec[] = (picked.fields && picked.fields.length
      ? picked.fields.map(f => ({ type: f.type as FieldType }))
      : defaultFields(displayCat));
    const newEx: Exercise = {
      id:           newExId,
      name:         picked.name,
      category:     displayCat,
      prescription: '',
      lastSession:  '',
      cues:         [],
      notes:        '',
      videoUrl:     picked.videoUrl,
      fields,
      sets: [{
        id:     newSetId,
        type:   'work',
        weight: 0,
        reps:   '5',
        label:  'Set 1',
      }],
    };
    setExercises(prev => [...prev, newEx]);
    // Expand the newly added exercise so it's immediately usable
    setExpanded(prev => { const next = new Set(prev); next.add(newExId); return next; });
    setModal(false);
    console.log('[Today] Added exercise:', picked.name, newExId, displayCat);
  };

  // ── Program Mode: scan a workout photo into today's session ──────────────────
  // Parses the photo with the same vision endpoint tracker mode uses, then asks
  // whether the scanned work should be ADDED alongside the programmed session or
  // REPLACE it for today. Replace uses the existing today-only skip list, so the
  // plan itself is never modified and the override clears at day roll.
  const scannedToExercises = (parsed: any[]): Exercise[] =>
    parsed.map((px: any, i: number) => {
      const pType: string = px.prescriptionType || px.prescription_type || 'weighted';
      // Honour the category the vision parser read off the photo when there is
      // one; 'supplemental' only as the fallback. The athlete can change it
      // later from the card's ⋮ menu.
      const scanCatMap: Record<string, ExCategory> = {
        warmup: 'warmup', main: 'primary', supplemental: 'supplemental',
        accessory: 'accessory', cooldown: 'cooldown', prehab: 'prehab', gpp: 'gpp',
      };
      const cat: ExCategory = scanCatMap[String(px.category || '').toLowerCase()] ?? 'supplemental';
      let fields: FieldSpec[];
      if (pType === 'timed')          fields = [{ type: 'time' }];
      else if (pType === 'distance')  fields = [{ type: 'distance' }];
      else if (pType === 'calories')  fields = [{ type: 'calories' }];
      else                            fields = [{ type: 'weight' }, { type: 'reps' }];
      const rawSets: any[] = Array.isArray(px.sets) && px.sets.length ? px.sets : [{}];
      const exId = `added-ex-${Date.now()}-${i}`;
      return {
        id:           exId,
        name:         px.name || 'Exercise',
        category:     cat,
        prescription: '',
        lastSession:  '',
        cues:         [],
        notes:        '',
        videoUrl:     undefined,
        fields,
        sets: rawSets.map((st: any, j: number) => ({
          id:     `${exId}-set-${j}`,
          type:   'work' as const,
          weight: Number(st.weight) || 0,
          reps:   st.reps != null ? String(st.reps) : '',
          label:  `Set ${j + 1}`,
        })),
      } as Exercise;
    });

  const applyScannedToProgramSession = useCallback(async (parsed: any[], mode: 'add' | 'replace') => {
    const newExs = scannedToExercises(parsed);
    if (mode === 'replace') {
      // Push every currently-shown programmed exercise onto the today-only skip
      // list so the scanned session stands alone. Plan data is untouched.
      // Entries carry the NAME too — ids drift across session rebuilds, and
      // the name is what keeps the replacement durable (see buildSkipMatcher).
      try {
        const todayStr = getLocalDateString();
        const programmedIds = exercises
          .filter((e: any) => !String(e.id).startsWith('added-ex-'))
          .map((e: any) => ({ sessionExerciseId: e.id, name: e.name }));
        const raw = await AsyncStorage.getItem(SKIPPED_EXERCISES_KEY);
        const prev = raw ? JSON.parse(raw) : null;
        const existing = prev?.date === todayStr && Array.isArray(prev?.skipped) ? prev.skipped : [];
        const merged = [...existing, ...programmedIds].filter(
          (s: any, i: number, arr: any[]) => arr.findIndex(x => x.sessionExerciseId === s.sessionExerciseId) === i,
        );
        await AsyncStorage.setItem(SKIPPED_EXERCISES_KEY, JSON.stringify({ date: todayStr, skipped: merged }));
        // Mirror to the server so a reinstall / second device that restores the
        // uploaded exercises also restores the removal — previously only the
        // added half survived, which brought BOTH workouts back.
        programApi.saveSkippedExercises(merged, todayStr)
          .catch((err: any) => console.warn('[Today] Skip-list server mirror failed:', err));
      } catch (err) {
        console.warn('[Today] Failed to write skip list for scanned replace:', err);
      }
      setExercises(newExs);
    } else {
      setExercises(prev => [...prev, ...newExs]);
    }
    setExpanded(prev => {
      const next = new Set(prev);
      newExs.forEach(e => next.add(e.id));
      return next;
    });
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
  }, [exercises]);

  // Shared post-parse confirm — the photo-scan and paste-text paths both land
  // here with the same parsed-exercises shape and the same Add/Replace choice.
  const confirmAndApplyParsed = useCallback((parsed: any[]) => {
    const names = parsed.slice(0, 4).map((p: any) => `• ${p.name}`).join('\n');
    const more  = parsed.length > 4 ? `\n…and ${parsed.length - 4} more` : '';
    Alert.alert(
      `Found ${parsed.length} exercise${parsed.length === 1 ? '' : 's'}`,
      `${names}${more}\n\nHow should this go into today?`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Add to today', onPress: () => applyScannedToProgramSession(parsed, 'add') },
        {
          text: 'Replace session',
          style: 'destructive',
          onPress: () => applyScannedToProgramSession(parsed, 'replace'),
        },
      ],
    );
  }, [applyScannedToProgramSession]);

  const handleProgramImageScan = useCallback(async () => {
    // The system photo picker (PHPicker on iOS, Photo Picker on Android 13+)
    // needs no library permission. Gating on requestMediaLibraryPermissionsAsync
    // dead-ended athletes who denied the prompt once: iOS never re-asks, so
    // scans stayed blocked until the app was reinstalled. Ask only where it can
    // still matter (older Android) and never block on the answer.
    if (Platform.OS === 'android') {
      await ImagePicker.requestMediaLibraryPermissionsAsync().catch(() => null);
    }
    let result: ImagePicker.ImagePickerResult;
    try {
      result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        quality: 0.8,
        allowsEditing: false,
      });
    } catch {
      Alert.alert('Could not open photos', 'If this keeps happening, check photo access for The Program in your phone\'s Settings.');
      return;
    }
    if (result.canceled || !result.assets?.length) return;
    const asset = result.assets[0];

    setIsUploadingImage(true);
    try {
      const formData = new FormData();
      formData.append('image', {
        uri:  asset.uri,
        type: asset.mimeType || 'image/jpeg',
        name: 'workout.jpg',
      } as any);
      const token = await getAuthToken();
      const { status, body } = await uploadScanImage(formData, token);

      if (status < 200 || status >= 300) {
        if (status === 402) {
          Alert.alert('No credits', 'You\'ve used all 3 free image scans. More credits coming in a future update.');
        } else {
          throw new Error(body || 'Upload failed');
        }
        return;
      }

      const data = JSON.parse(body || '{}');
      const parsed = data.exercises || [];
      if (!parsed.length) {
        Alert.alert(
          'Couldn\'t read that image',
          data.error
            ? `Parse error: ${data.error}`
            : 'No exercises were found in this image. Try a clearer photo of your workout.',
        );
        return;
      }

      confirmAndApplyParsed(parsed);
    } catch (err: any) {
      console.error('[Today] Program scan failed:', err);
      Alert.alert('Scan failed', err?.message || 'Could not scan that image. Please try again.');
    } finally {
      setIsUploadingImage(false);
    }
  }, [confirmAndApplyParsed]);

  // ── Program Mode: paste workout text into today's session (free) ─────────────
  // Same parse shape and the same Add/Replace confirm as the photo scan; the
  // text endpoint costs no image credits.
  const handleProgramTextPaste = useCallback(async () => {
    const trimmed = programPasteText.trim();
    if (!trimmed) {
      Alert.alert('Nothing to parse', 'Paste or type your workout first.');
      return;
    }
    if (trimmed.length > PROGRAM_PASTE_MAX_LEN) {
      Alert.alert(
        'Text too long',
        `Your workout text is ${trimmed.length} characters. Please trim it to ${PROGRAM_PASTE_MAX_LEN} characters or fewer.`,
      );
      return;
    }
    setIsParsingPaste(true);
    try {
      const data: any = await logApi.parseWorkoutText(trimmed);
      const parsed = data?.exercises || [];
      if (!parsed.length) {
        Alert.alert(
          'No exercises found',
          data?.error
            ? `Parse error: ${data.error}`
            : 'We couldn\'t find any exercises in that text. Try a more structured format (e.g., "Squat 3x5 @ 225 lbs").',
        );
        return;
      }
      setShowProgramPaste(false);
      setProgramPasteText('');
      confirmAndApplyParsed(parsed);
    } catch (err: any) {
      Alert.alert('Parse failed', err?.message || 'Could not parse the workout text. Please try again.');
    } finally {
      setIsParsingPaste(false);
    }
  }, [programPasteText, confirmAndApplyParsed]);

  // ── Tracker Mode: manually add an exercise via picker (persists as week-0) ──────
  const handleTrackerAddExerciseManual = async (picked: PickedExercise) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setModal(false); // close picker immediately

    const todayStr = getLocalDateString();

    // Target the last/current session; fall back to creating a new one if none exist
    const lastSession = trackerSessionGroups.length > 0
      ? trackerSessionGroups[trackerSessionGroups.length - 1]
      : null;
    const targetSessionId    = lastSession?.sessionId ?? `manual-${Date.now()}`;
    const targetSessionTitle = lastSession?.sessionTitle ?? null;
    // '__legacy__' means no real sessionId in DB — pass null so it stays legacy on reload
    const dbSessionId = targetSessionId === '__legacy__' ? null : targetSessionId;

    // ExerciseId uses the same formula as trackerLogsToExercises → reload-consistent
    const exId = `tracker-ex-${targetSessionId}-${picked.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

    // exerciseOrder: only for brand-new exercises (append-to-end).
    // Adding a 2nd set to an existing exercise inherits the already-stored order.
    const existingEx = trackerExercises.find(e => e.id === exId);
    const exerciseOrderForNew = existingEx ? undefined : (lastSession?.exerciseIds.length ?? 0);

    try {
      // Create an uncompleted week-0 log entry (prescription-style, log-as-you-go)
      const result = await logApi.create({
        date: todayStr,
        week: 0,
        day: todayName,
        sessionType: 'free',
        exercise: picked.name,
        sets: 1,
        weight: 0,
        reps: 0,
        rpe: 0,
        pain: 0,
        completed: 'no',           // ← UNCOMPLETED: shows as fillable target
        prescriptionType: 'weighted',
        setIndex: 0,
        sessionId:    dbSessionId,
        sessionTitle: targetSessionTitle,
        ...(exerciseOrderForNew !== undefined ? { exerciseOrder: exerciseOrderForNew } : {}),
      });

      const dbId  = String(result.id ?? result._id);
      const newSet: ExSet = { id: dbId, type: 'work', weight: 0, reps: '0', label: 'Set 1' };

      // Register in logEntryIds: handleTrackerLog will UPDATE (not insert) this entry
      setLogEntryIds(prev => ({ ...prev, [dbId]: dbId }));

      // Check if the exercise already exists in this session (same name → same exId)
      const existingEx = trackerExercises.find(e => e.id === exId);
      if (existingEx) {
        // Append the new set to the existing card (mirrors reload behavior)
        setTrackerExercises(prev => prev.map(e =>
          e.id === exId
            ? { ...e, sets: [...e.sets, { ...newSet, label: `Set ${e.sets.length + 1}` }] }
            : e
        ));
      } else {
        // Brand-new exercise — add card + session group entry
        const newEx: Exercise = {
          id: exId, name: picked.name, category: 'supplemental',
          prescription: '', lastSession: '', cues: [], notes: '',
          fields: defaultFields('supplemental'),
          sets: [newSet],
        };
        setTrackerExercises(prev => [...prev, newEx]);
        setTrackerSessionGroups(prev => {
          if (prev.length === 0) {
            return [{ sessionId: targetSessionId, sessionTitle: targetSessionTitle, exerciseIds: [exId] }];
          }
          const last = prev[prev.length - 1];
          return [
            ...prev.slice(0, -1),
            { ...last, exerciseIds: [...last.exerciseIds, exId] },
          ];
        });
      }

      // Expand the exercise so it's ready to log immediately
      setExpanded(prev => { const next = new Set(prev); next.add(exId); return next; });
      console.log('[Today] Tracker added exercise manually:', picked.name, 'dbId:', dbId);
    } catch (err) {
      console.error('[Today] handleTrackerAddExerciseManual failed:', err);
      Alert.alert('Error', 'Failed to add exercise. Please try again.');
    }
  };

  // ── Tracker Mode: finish the day's session ───────────────────────────────────
  // Tracker mode had no way to close out a session — sets were logged and the
  // screen simply stayed open, with no completion state, no recap and no streak
  // credit. Mirrors the program-mode finish, but titled for tracker and gated on
  // a single logged set rather than a percentage of a prescribed total (tracker
  // sessions have no prescribed total to be a percentage of).
  const handleTrackerFinish = async () => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

    let volume = 0;
    let setCount = 0;
    for (const ex of trackerExercises) {
      for (const st of ex.sets) {
        if (!loggedSets.has(st.id)) continue;
        const sv = setValues[st.id] || {};
        volume += (parseFloat(sv.weight as any) || 0) * (parseInt(sv.reps as any) || 0);
        setCount += 1;
      }
    }
    const effortVals = Object.values(efforts);
    const avgRPE = effortVals.length
      ? effortVals.reduce((a, b) => a + b, 0) / effortVals.length
      : 0;

    let streakData = null;
    try { streakData = await streakApi.get(); } catch {}
    let badgeData = null;
    try { badgeData = await badgesApi.get(); } catch {}

    const trackerWorkoutDuration = computeWorkoutDuration();
    setSessionStats({
      sessionType: 'Tracker Session',
      sets: setCount,
      volume,
      rpe: avgRPE,
      streak: streakData,
      badges: badgeData,
      durationSeconds: trackerWorkoutDuration,
    });
    setShowSessionComplete(true);
    setSessionFinished(true);
    markFinishedToday('', trackerWorkoutDuration, 'tracker');
  };

  const handleFinish = async () => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

    // ── Step 1: Capture stats BEFORE clearing state ──────────────────────────
    const allSetValues = Object.values(setValues);
    const totalVolume = allSetValues.reduce((sum, sv) => {
      return sum + (parseFloat(sv.weight) || 0) * (parseInt(sv.reps) || 0);
    }, 0);
    const avgRPE = Object.values(efforts).length > 0
      ? Object.values(efforts).reduce((a, b) => a + b, 0) / Object.values(efforts).length
      : 0;
    const finalLoggedCount = loggedSets.size;
    const finalSessionType = sessionType;

    // ── Step 2: Keep visual state intact ─────────────────────────────────────
    // DO NOT clear loggedSets, logEntryIds, or setValues here.
    // The green checks and user-entered values should remain visible behind
    // the celebration modal — user can see their completed workout on dismiss.
    // Mark session as finished to prevent persistence useEffects from re-writing.
    userEditedSets.current.clear();

    // ── Step 3: Clear AsyncStorage for the NEXT session ──────────────────────

    // ── Step 4: Record the finish server-side ────────────────────────────────
    // db.log stays the source of truth for what was done — the calendar reads
    // that, not session.status. /session/finish now only writes a date-keyed
    // marker and no longer touches session.status, which is what used to make
    // GET /plan/session/today skip this session and hand back a different one
    // (its exercises wouldn't match the sets just logged, so it read as data
    // loss). The marker is what lets "session complete" follow the athlete to
    // another device. See markFinishedToday.

    // ── Step 5: Fetch streak + badges for celebration ─────────────────────────
    let streakData = null;
    try { streakData = await streakApi.get(); } catch {}
    let badgeData = null;
    try { badgeData = await badgesApi.get(); } catch {}

    const workoutDuration = computeWorkoutDuration();
    setSessionStats({
      sessionType: finalSessionType,
      sets: finalLoggedCount,
      volume: totalVolume,
      rpe: avgRPE,
      streak: streakData,
      badges: badgeData,
      durationSeconds: workoutDuration,
    });
    setShowSessionComplete(true);
    setSessionFinished(true); // hide FINISH SESSION button after completion
    markFinishedToday(sessionId, workoutDuration);

    // ── Step 6: Do NOT reset load flags ─────────────────────────────────────────
    // CRITICAL: Resetting initialLoadDone = false here causes any subsequent
    // re-render or focus event to trigger a full-rebuild, which calls
    // GET /api/plan/session/today. That endpoint SKIPS completed sessions →
    // returns a DIFFERENT session → re-sync can't match log entries to the new
    // exercises → data appears lost to the user.
    //
    // Keep initialLoadDone = true so tab switches use the RE-SYNC path instead:
    // it keeps the current exercises and refreshes logged state from db.log.
    // The stale-date cleanup (Step F) handles loading a new session the next day.
    // Pull-to-refresh is the explicit way to load the next session immediately.
    console.log('[Today] Finish: keeping initialLoadDone=true to prevent wrong-session rebuild');
  };

  // ── Injury warnings — computed from the exercises actually on screen, with
  //    swapped-in replacements, never from the hardcoded template session ───────
  const warnings = getInjuryWarnings(
    exercises.map(ex => swaps[ex.id]?.replacement ?? ex.name),
    injuryFlags,
  );

  // ── Tracker Mode: Image upload handler ───────────────────────────────────────
  const handleImageUpload = useCallback(async () => {
    // 1. Launch the system photo picker — no library permission needed (see
    //    handleProgramImageScan). Blocking on a denied permission left scans
    //    dead until the app was reinstalled.
    if (Platform.OS === 'android') {
      await ImagePicker.requestMediaLibraryPermissionsAsync().catch(() => null);
    }
    let result: ImagePicker.ImagePickerResult;
    try {
      result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        quality: 0.8,
        allowsEditing: false,
      });
    } catch {
      Alert.alert('Could not open photos', 'If this keeps happening, check photo access for The Program in your phone\'s Settings.');
      return;
    }

    if (result.canceled || !result.assets?.length) return;
    const asset = result.assets[0];

    setIsUploadingImage(true);
    try {
      // 3. Build FormData
      const formData = new FormData();
      formData.append('image', {
        uri: asset.uri,
        type: asset.mimeType || 'image/jpeg',
        name: 'workout.jpg',
      } as any);

      // 4. Upload to backend (multipart — do NOT set Content-Type header)
      const token = await getAuthToken();
      const { status, body } = await uploadScanImage(formData, token);

      if (status < 200 || status >= 300) {
        if (status === 402) {
          Alert.alert('No credits', 'You\'ve used all 3 free image scans. More credits coming in a future update.');
        } else {
          throw new Error(body || 'Upload failed');
        }
        return;
      }

      const data = JSON.parse(body || '{}');

      // Guard: if parse returned nothing, show a readable error — do NOT navigate to an empty review screen
      if (!data.exercises || data.exercises.length === 0) {
        Alert.alert(
          'Couldn\'t read that image',
          data.error
            ? `Parse error: ${data.error}`
            : 'No exercises were found in this image. Try a clearer photo of your workout log.',
        );
        return;
      }

      // 5. Store parsed data and navigate to review
      setParsedSession({
        session_title: data.session_title || null,
        session_date:  data.session_date  || null,
        confidence:    data.confidence    || 'low',
        exercises:     data.exercises     || [],
        image_id:      data.image_id,
      });

      router.push({
        pathname: '/tracker-review',
        params: {
          source: 'tracker_upload',
          imageId: data.image_id || '',
          userHasActiveProgram: 'false',
        },
      } as any);

    } catch (e: any) {
      Alert.alert('Scan failed', e?.message || 'Could not parse the image. Please try again.');
    } finally {
      setIsUploadingImage(false);
    }
  }, [router]);

  // ── Tracker Mode: save a free-text note entry ─────────────────────────────────
  // ── Tracker Mode: per-exercise note persist ──────────────────────────────────
  const handleTrackerNoteSave = (exId: string, note: string) => {
    setNotesByExercise(prev => ({ ...prev, [exId]: note }));
    const ex = trackerExercises.find(e => e.id === exId);
    const firstSetId = ex?.sets[0]?.id;
    if (firstSetId) {
      logApi.patchNote(firstSetId, note)
        .catch(err => console.error('[Today] Failed to save tracker note:', err));
    }
  };
  const handleTrackerNoteRemove = (exId: string) => {
    setNotesByExercise(prev => ({ ...prev, [exId]: '' }));
    const ex = trackerExercises.find(e => e.id === exId);
    const firstSetId = ex?.sets[0]?.id;
    if (firstSetId) {
      logApi.patchNote(firstSetId, null)
        .catch(err => console.error('[Today] Failed to remove tracker note:', err));
    }
  };

  // ── Program Mode: per-exercise note persist ───────────────────────────────────
  const handleProgramNoteSave = (exId: string, note: string) => {
    setNotesByExercise(prev => ({ ...prev, [exId]: note }));
    const ex = exercises.find(e => e.id === exId);
    if (!ex) return;
    for (const s of ex.sets) {
      const entryId = logEntryIds[s.id];
      if (entryId) {
        logApi.patchNote(entryId, note)
          .catch(err => console.error('[Today] Failed to save program note:', err));
        break;
      }
    }
  };
  const handleProgramNoteRemove = (exId: string) => {
    setNotesByExercise(prev => ({ ...prev, [exId]: '' }));
    const ex = exercises.find(e => e.id === exId);
    if (!ex) return;
    for (const s of ex.sets) {
      const entryId = logEntryIds[s.id];
      if (entryId) {
        logApi.patchNote(entryId, null)
          .catch(err => console.error('[Today] Failed to remove program note:', err));
        break;
      }
    }
  };

  // ── Tracker Mode: log a set (week 0, no PR detection) ─────────────────────────
  const handleTrackerLog = async (setId: string, exerciseName: string, _set: ExSet) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setLoggedSets(prev => new Set([...prev, setId]));
    noteWorkoutActivity(); // whole-workout stopwatch: first set anchors it, every set refreshes lastLogAt

    const currentVals = setValuesRef.current[setId] ?? setValues[setId];
    const exForSet    = trackerExercises.find(e => e.sets.some(s => s.id === setId));
    if (!exForSet) return;

    // Start the rest timer, exactly as program mode does on every logged set —
    // the timer machinery lived entirely in the other branch, so tracker mode
    // never started one and its REST pill was inert (tester item 1). Mode is
    // reset to 'rest' deliberately: a leftover stopwatch/EMOM mode must not
    // hijack the between-sets countdown.
    const trackerRestDuration = exerciseRestDurations[exForSet.id] ?? sessionRestDefault ?? REST_CONFIG[exForSet.category]?.default ?? 120;
    // Same last-set rule as program mode (Eric, Dec 29): after the session's
    // final set there is no rest to time — skip the start and stop a running
    // rest countdown; hand-started timer modes are left alone.
    const trackerLoggedAfterThis = new Set([...loggedSets, setId]);
    const trackerHasSetsLeft = trackerExercises.some(e2 => e2.sets.some(st => !trackerLoggedAfterThis.has(st.id)));
    if (trackerHasSetsLeft) {
      setTimerMode('rest');
      setTimerIsCountUp(false);
      setTimerSeconds(trackerRestDuration);
      setTimerTarget(trackerRestDuration);
      setTimerExerciseName(exForSet.name);
      setTimerExerciseId(exForSet.id);
      setTimerRunning(true);
    } else if (timerMode === 'rest' && !timerIsCountUp) {
      setTimerRunning(false);
      setTimerSeconds(0);
      setTimerTarget(0);
    }

    const exFields   = exForSet.fields ?? [{ type: 'weight' as FieldType }, { type: 'reps' as FieldType }];
    const hasWeight  = exFields.some(f => f.type === 'weight');
    const hasReps    = exFields.some(f => f.type === 'reps');
    const hasTime    = exFields.some(f => f.type === 'time');
    const hasDist    = exFields.some(f => f.type === 'distance');
    const hasCal     = exFields.some(f => f.type === 'calories');
    const hasRpe     = exFields.some(f => f.type === 'rpe');
    const setIdx     = exForSet.sets.findIndex(s => s.id === setId);

    const setWeightUnit     = (currentVals as any)?.weightUnit || (profileUnits === 'kgs' ? 'kg' : 'lb');
    const payloadWeight     = hasWeight ? (parseFloat((currentVals as any)?.weight     ?? '') || 0) : 0;
    const payloadReps       = hasReps   ? (parseInt((currentVals as any)?.reps         ?? '') || 0) : 0;
    const payloadRpe        = hasRpe    ? (parseFloat((currentVals as any)?.rpe        ?? '') || 0) : 0; // 0 = not entered (blank field or no RPE field)
    const payloadElapsed    = hasTime   ? (parseFloat((currentVals as any)?.timeElapsed ?? '') || undefined) : undefined;
    const payloadDistance   = hasDist   ? (parseFloat((currentVals as any)?.distance   ?? '') || undefined) : undefined;
    const payloadCalories   = hasCal    ? (parseFloat((currentVals as any)?.calories   ?? '') || undefined) : undefined;

    const todayStr  = getLocalDateString();
    const dayOfWeek = new Date().toLocaleDateString('en-US', { weekday: 'long' });

    // Derive prescriptionType that mirrors the existing entry so analytics stay consistent
    const prescriptionType = exForSet.category === 'gpp'
      ? (hasTime && !hasReps ? 'timed' : hasDist ? 'distance' : hasCal ? 'calories' : undefined)
      : undefined;

    try {
      const existingEntryId = logEntryIds[setId]; // set if this came from a saved prescription

      const payload: any = {
        date:        todayStr,
        week:        0,            // ← TRACKER: always week 0
        day:         dayOfWeek,
        sessionType: 'Tracker',
        exercise:    exerciseName,
        sets:        1,
        weight:      payloadWeight,
        reps:        payloadReps,
        rpe:         payloadRpe,
        pain:        0,
        completed:   'yes',        // ← logging = marking done
        setIndex:    setIdx >= 0 ? setIdx : undefined,
        category:    exForSet.category,
        prescriptionType,
        weightUnit:  setWeightUnit,
        ...(payloadElapsed   !== undefined && { elapsedTime: payloadElapsed  }),
        ...(payloadDistance  !== undefined && { distance:    payloadDistance }),
        ...(payloadCalories  !== undefined && { calories:    payloadCalories }),
      };

      if (existingEntryId) {
        // UPDATE the existing incomplete prescription entry → mark it completed
        // (no new entry created; logEntryIds[setId] stays the same DB id)
        await logApi.update(existingEntryId, payload);
      } else {
        // INSERT: fresh set added in-session (no prior DB entry)
        const result = await logApi.create(payload);
        if (result?._id || result?.id) {
          setLogEntryIds(prev => ({ ...prev, [setId]: result._id || result.id }));
        }
      }
      // Refresh trackerLogs to keep DB scope in sync; card stays interactive in-memory
      const tLogs = await logApi.list({ startDate: todayStr, endDate: todayStr });
      const raw   = Array.isArray(tLogs) ? tLogs : [];
      setTrackerLogs(raw.filter((l: any) => Number(l.week) === 0));
      // PR detection: SKIPPED in tracker mode (confirmed)
    } catch (err: any) {
      console.warn('[Today] Tracker log failed:', err);
      setLoggedSets(prev => { const next = new Set(prev); next.delete(setId); return next; });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Alert.alert('Log Failed', `Could not save your set.\n\n${err?.message || ''}`);
    }
  };

  // ── Tracker Mode: add a set to a card ─────────────────────────────────────────
  const handleTrackerAddSet = (exerciseId: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const ex = trackerExercises.find(e => e.id === exerciseId);
    if (!ex) return;
    const lastSet  = ex.sets[ex.sets.length - 1];
    const newSetId = `${exerciseId}-added-${Date.now()}`;
    const newSet: ExSet = {
      id:     newSetId,
      type:   'work',
      weight: lastSet?.weight || 0,
      reps:   lastSet?.reps   || '5',
      label:  'Work',
    };
    setTrackerExercises(prev => prev.map(e =>
      e.id !== exerciseId ? e : { ...e, sets: [...e.sets, newSet] }
    ));
    setSetValues(prev => ({
      ...prev,
      [newSetId]: {
        weight: lastSet?.weight > 0 ? String(lastSet.weight) : '',
        reps:   String(lastSet?.reps || ''),
      },
    }));
  };

  // ── Tracker Mode: remove a set (also deletes from DB if logged) ───────────────
  const handleTrackerRemoveSet = (exId: string, setId: string) => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    const wasLogged = loggedSets.has(setId);
    setLoggedSets(prev => { const next = new Set(prev); next.delete(setId); return next; });
    setTrackerExercises(prev => prev.map(e =>
      e.id !== exId ? e : { ...e, sets: e.sets.filter(s => s.id !== setId) }
    ));
    if (wasLogged && logEntryIds[setId]) {
      logApi.delete(logEntryIds[setId]).catch(() => {});
      setLogEntryIds(prev => { const n = { ...prev }; delete n[setId]; return n; });
    }
  };

  // ── Tracker Mode: edit-save (updates the existing week-0 entry in place) ─────
  const handleTrackerEditSave = async (exId: string, setId: string) => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    const ex = trackerExercises.find(e => e.id === exId);
    if (!ex) return;
    const setIdx  = ex.sets.findIndex(s => s.id === setId);
    const entryId = logEntryIds[setId];
    const { values, flags } = buildSetFieldPayload(ex, setId);
    const todayStr  = getLocalDateString();
    const dayOfWeek = new Date().toLocaleDateString('en-US', { weekday: 'long' });
    const payload = {
      date: todayStr, week: 0, day: dayOfWeek,  // ← TRACKER: week 0
      sessionType: 'Tracker',
      exercise: ex.name,
      setIndex: setIdx >= 0 ? setIdx : undefined,
      prescriptionType: ex.category === 'gpp'
        ? (flags.hasTime && !flags.hasReps ? 'timed'
          : flags.hasDist ? 'distance'
          : flags.hasCal  ? 'calories'
          : undefined)
        : undefined,
      ...values,
    };
    try {
      // Update in place: deleting and recreating detached the set from its
      // tracker session, so an edited set fell out of the session it belonged to.
      if (entryId) {
        await logApi.update(entryId, payload);
      } else {
        const result = await logApi.create(payload);
        if (result?._id || result?.id) {
          setLogEntryIds(prev => ({ ...prev, [setId]: result._id || result.id }));
        }
      }
    } catch (e) {
      console.warn('[Today] Tracker edit-save failed:', e);
      Alert.alert('Edit not saved', 'Your change could not be saved. Please try again.');
    }
  };

  // ── Tracker un-log (tester item 8) ────────────────────────────────────────────
  // Unlike program mode, the tracker row is kept on the server as an uncompleted
  // prescription (completed: 'no') rather than deleted, so the set survives a
  // reload as a fillable target instead of vanishing from the session.
  const handleTrackerUnlog = async (setId: string) => {
    if (unlogInFlight.current.has(setId) || !loggedSets.has(setId)) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    unlogInFlight.current.add(setId);
    const ex = trackerExercises.find(e => e.sets.some(s => s.id === setId));
    const entryId = logEntryIds[setId];
    setLoggedSets(prev => { const n = new Set(prev); n.delete(setId); return n; });
    if (sessionFinished) { setSessionFinished(false); clearFinishedToday(); }
    try {
      if (entryId && ex) {
        const setIdx = ex.sets.findIndex(s => s.id === setId);
        const { values } = buildSetFieldPayload(ex, setId);
        await logApi.update(entryId, {
          date: getLocalDateString(),
          week: 0,
          day: new Date().toLocaleDateString('en-US', { weekday: 'long' }),
          sessionType: 'Tracker',
          exercise: ex.name,
          setIndex: setIdx >= 0 ? setIdx : undefined,
          ...values,
          completed: 'no',   // after the spread, so it wins over values.completed
        });
      }
    } catch (e) {
      console.warn('[Today] Tracker unlog failed:', e);
      setLoggedSets(prev => new Set([...prev, setId]));
    } finally {
      unlogInFlight.current.delete(setId);
    }
  };

  // ── Tracker Mode: field change — persist fieldShape so the choice survives reload ──
  const handleTrackerFieldsChange = (exercise: Exercise, newFields: FieldSpec[], _scope: 'today' | 'everyTime') => {
    // 1. Update local state immediately so UI feels instant
    setTrackerExercises(prev => prev.map(ex => ex.id === exercise.id ? { ...ex, fields: newFields } : ex));

    // 2. Persist fieldShape to DB so the converter reads it back on next load
    const sg = trackerSessionGroups.find(sg => sg.exerciseIds.includes(exercise.id));
    const sessionId = sg?.sessionId;

    if (sessionId && sessionId !== '__legacy__') {
      // Real session: update all sets at once via session-keyed update_many
      logApi.patchTrackerExerciseFields(sessionId, exercise.name, newFields)
        .catch(err => console.error('[Today] Failed to persist tracker fields:', err));
    } else {
      // Legacy session (no real sessionId): patch each set entry individually
      for (const s of exercise.sets) {
        if (s.id) {
          logApi.patchLogFieldShape(s.id, newFields)
            .catch(err => console.error('[Today] Failed to persist tracker fields (legacy):', err));
        }
      }
    }
  };

  // ── Tracker Mode: reorder exercise within its session group (session-local) ───
  const handleTrackerMoveExercise = (exerciseId: string, direction: 'up' | 'down') => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

    const sessionIdx = trackerSessionGroups.findIndex(sg => sg.exerciseIds.includes(exerciseId));
    if (sessionIdx === -1) return;

    const session   = trackerSessionGroups[sessionIdx];
    const exIdx     = session.exerciseIds.indexOf(exerciseId);
    const targetIdx = direction === 'up' ? exIdx - 1 : exIdx + 1;
    if (targetIdx < 0 || targetIdx >= session.exerciseIds.length) return;

    // Swap within the session group's exerciseIds
    const newExIds = [...session.exerciseIds];
    [newExIds[exIdx], newExIds[targetIdx]] = [newExIds[targetIdx], newExIds[exIdx]];
    setTrackerSessionGroups(prev =>
      prev.map((sg, i) => i === sessionIdx ? { ...sg, exerciseIds: newExIds } : sg)
    );

    // Mirror the swap in the flat trackerExercises array
    const idA = session.exerciseIds[exIdx];
    const idB = session.exerciseIds[targetIdx];
    setTrackerExercises(prev => {
      const next = [...prev];
      const iA = next.findIndex(e => e.id === idA);
      const iB = next.findIndex(e => e.id === idB);
      if (iA === -1 || iB === -1) return prev;
      [next[iA], next[iB]] = [next[iB], next[iA]];
      return next;
    });

    // ── Persist to DB (fire-and-forget; UI is already updated above) ─────────
    // Skip '__legacy__' sessions — they have no sessionId to key the update on.
    const realSessionId = session.sessionId;
    if (realSessionId && realSessionId !== '__legacy__') {
      const orderedExerciseNames = newExIds
        .map(exId => trackerExercises.find(e => e.id === exId)?.name ?? '')
        .filter(n => n !== '');
      logApi.reorderTrackerExercises(realSessionId, orderedExerciseNames)
        .catch(err => console.error('[Today] Failed to persist tracker reorder:', err));
    }
  };

  // ── Tracker Mode: remove an entire exercise (deletes all its DB log entries) ──
  const handleTrackerRemoveExercise = (exerciseId: string) => {
    const ex = trackerExercises.find(e => e.id === exerciseId);
    if (!ex) return;

    Alert.alert(
      'Remove Exercise',
      `Remove "${ex.name}" and all its logged sets? This cannot be undone.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => {
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);

            // ── 1. Optimistic state removal ──────────────────────────────────
            setTrackerExercises(prev => prev.filter(e => e.id !== exerciseId));
            setTrackerSessionGroups(prev =>
              prev
                .map(sg => ({ ...sg, exerciseIds: sg.exerciseIds.filter(id => id !== exerciseId) }))
                .filter(sg => sg.exerciseIds.length > 0)
            );
            setLoggedSets(prev => {
              const next = new Set(prev);
              ex.sets.forEach(s => next.delete(s.id));
              return next;
            });
            setLogEntryIds(prev => {
              const n = { ...prev };
              ex.sets.forEach(s => { delete n[s.id]; });
              return n;
            });
            setSetValues(prev => {
              const n = { ...prev };
              ex.sets.forEach(s => { delete n[s.id]; });
              return n;
            });

            // ── 2. Delete from DB (fire-and-forget; errors logged, not surfaced) ──
            // For DB-sourced sets: set.id === logEntryId (via logEntryIdsMap[setId] = setId).
            // For locally-added-then-logged sets: logEntryIds[set.id] holds the real DB id.
            // Guard: only attempt DELETE if the id is a valid MongoDB ObjectId (24-char hex)
            //        — locally-added unlogged sets have synthetic ids that would cause a 500.
            const MONGO_OID_RE = /^[0-9a-fA-F]{24}$/;
            ex.sets.forEach(s => {
              const entryId = logEntryIds[s.id] ?? s.id;
              if (!MONGO_OID_RE.test(entryId)) return; // skip non-DB entries
              logApi.delete(entryId).catch(err =>
                console.warn('[Today] Tracker remove exercise: delete failed for', entryId, err)
              );
            });
          },
        },
      ]
    );
  };

  // ── Loading guard (B1/B2 fix) ────────────────────────────────────────────────
  // Block render until profile is loaded: prevents mode flicker and keeps
  // the loading state while tracker-mode users skip program API calls.
  if (loading || !profileLoaded) {
    return (
      <View style={s.loading}>
        <ActivityIndicator color={COLORS.accent} size="large" />
      </View>
    );
  }

  // ── Tracker Mode: smart Today view (shows logged exercises or empty state) ───
  // ── Overlays shared by BOTH mode branches ────────────────────────────────────
  // This screen has two top-level returns: tracker mode exits early, program mode
  // follows. Anything rendered in only one branch simply does not exist in the
  // other — which is exactly how tracker mode shipped with a REST pill that
  // opened an unmounted modal and a finish handler whose completion stats set
  // state no mounted overlay was reading (tester items 1 and 6).
  const renderTimerModals = (timerExList: Exercise[]) => (
    <>
      {/* ── CUSTOM REST MODAL (on-card: per-exercise rest duration) ── */}
      <CustomRestModal
        visible={customRestVisible}
        currentSeconds={(() => {
          const ex = timerExList.find(e => e.id === customRestExerciseId);
          if (!ex) return 120;
          return exerciseRestDurations[customRestExerciseId] ?? REST_CONFIG[ex.category]?.default ?? 120;
        })()}
        defaultSeconds={(() => {
          const ex = timerExList.find(e => e.id === customRestExerciseId);
          return ex ? (REST_CONFIG[ex.category]?.default ?? 120) : undefined;
        })()}
        onConfirm={(secs) => {
          setExerciseRestDurations(prev => ({ ...prev, [customRestExerciseId]: secs }));
          // Sticky: carries to later exercises until the user picks a new rest
          setSessionRestDefault(secs);
          setCustomRestVisible(false);
        }}
        onClose={() => setCustomRestVisible(false)}
      />

      {/* ── TIMER ADJUST MODAL (bar pencil: re-target active timer, keep elapsed) ── */}
      <CustomRestModal
        visible={timerAdjustVisible}
        currentSeconds={timerTarget}
        onConfirm={(secs) => {
          // Phase 3: adjust target only, keep elapsed seconds → timer continues toward new target
          if (timerRunning) {
            setTimerTarget(secs);
          } else {
            // Paused or done: fresh start with new target
            setTimerSeconds(secs);
            setTimerTarget(secs);
          }
          // Sticky: remember this rest for the exercise the timer belongs to,
          // and carry it to later sets and exercises until changed.
          setSessionRestDefault(secs);
          if (timerExerciseId) {
            setExerciseRestDurations(prev => ({ ...prev, [timerExerciseId]: secs }));
          }
          setTimerAdjustVisible(false);
        }}
        onClose={() => setTimerAdjustVisible(false)}
      />

      {/* ── PHASE 4: TIMER PICKER MODAL (cog button — 7 modes flat grid) ─────── */}
      {/* NOTE: onClose only hides the picker, it does NOT touch timerRunning.       */}
      {/* Closing/tapping-outside never kills a running timer.                        */}
      <TimerPickerModal
        visible={timerPickerVisible}
        selectedMode={timerMode}
        restCurrentSecs={timerTarget > 0 ? timerTarget : 300}
        onClose={() => setTimerPickerVisible(false)}

        onConfirmRest={(secs) => {
          setTimerMode('rest');
          setTimerIsCountUp(false);
          setTimerSeconds(secs);
          setTimerTarget(secs);
          setTimerExerciseName('');
          setTimerRunning(true);
          // Sticky: remember this rest for the exercise the timer belongs to,
          // and carry it to later sets and exercises until changed.
          setSessionRestDefault(secs);
          if (timerExerciseId) {
            setExerciseRestDurations(prev => ({ ...prev, [timerExerciseId]: secs }));
          }
          setTimerPickerVisible(false);
        }}

        onConfirmHold={(secs, hasSides) => {
          setTimerMode('hold');
          setTimerIsCountUp(false);
          setTimerHasSides(hasSides);
          setTimerSide(hasSides ? 'left' : null);
          setTimerSeconds(secs);
          setTimerTarget(secs);
          setTimerExerciseName('');
          setTimerRunning(true);
          setTimerPickerVisible(false);
        }}

        onConfirmCountUp={(mode) => {
          setTimerMode(mode);
          setTimerIsCountUp(true);
          setTimerSeconds(0);
          setTimerTarget(0);
          setTimerExerciseName('');
          setTimerRunning(true);
          setTimerPickerVisible(false);
        }}

        onConfirmAmrap={(secs) => {
          setTimerMode('amrap');
          setTimerIsCountUp(false);
          setTimerSeconds(secs);
          setTimerTarget(secs);
          setTimerExerciseName('');
          setTimerRunning(true);
          setTimerPickerVisible(false);
        }}

        onConfirmEmom={(periodSecs, totalRounds) => {
          setTimerMode('emom');
          setTimerIsCountUp(false);
          setTimerRound(1);
          setTimerTotalRounds(totalRounds);
          setTimerSeconds(periodSecs);
          setTimerTarget(periodSecs);
          setTimerExerciseName('');
          setTimerRunning(true);
          setTimerPickerVisible(false);
        }}

        onConfirmCustom={(workSecs, restSecs, rounds) => {
          setTimerMode('custom_interval');
          setTimerIsCountUp(false);
          setTimerPhase('work');
          setTimerWorkSecs(workSecs);
          setTimerRestIntervalSecs(restSecs);
          setTimerRound(1);
          setTimerTotalRounds(rounds);
          setTimerSeconds(workSecs);
          setTimerTarget(workSecs);
          setTimerExerciseName('');
          setTimerRunning(true);
          setTimerPickerVisible(false);
        }}
      />
    </>
  );

  const renderRestTimerBar = () => (
    <RestTimerBar
      running={timerRunning}
      seconds={timerSeconds}
      targetSeconds={timerTarget}
      exerciseName={timerExerciseName}
      onToggle={() => setTimerRunning(r => !r)}
      onSkip={() => { setTimerRunning(false); setTimerSeconds(0); setTimerMode('rest'); setTimerIsCountUp(false); }}
      onAdjust={() => setTimerAdjustVisible(true)}
      onOpenPicker={() => setTimerPickerVisible(true)}
      timerMode={timerMode}
      timerPhase={timerPhase}
      timerRound={timerRound}
      timerSide={timerSide}
      workoutElapsed={workoutStartedAt != null && !sessionFinished ? formatElapsed(workoutElapsedSecs) : null}
    />
  );

  const renderSessionCompleteOverlay = () => (
    <>
      {/* ── Part 4B: SESSION COMPLETE OVERLAY ── */}
      {showSessionComplete && sessionStats && (
        <Modal transparent visible animationType="slide" onRequestClose={() => setShowSessionComplete(false)}>
          <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.95)', justifyContent: 'center', alignItems: 'center', padding: 24 }}>
            <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: '#C9A84C20', borderWidth: 2, borderColor: '#C9A84C', alignItems: 'center', justifyContent: 'center', marginBottom: 12 }}>
              <MaterialCommunityIcons name="check" size={32} color="#C9A84C" />
            </View>
            <Text style={{ fontSize: 11, color: '#C9A84C', letterSpacing: 2, fontWeight: '700', marginBottom: 6 }}>SESSION COMPLETE</Text>
            <Text style={{ fontSize: 24, fontWeight: '800', color: '#E8E8E6', marginBottom: 20 }}>{sessionDisplayLabel(sessionStats.sessionType, planSessionTypes)}</Text>
            {/* Stats row */}
            <View style={{ flexDirection: 'row', gap: 24, marginBottom: 20 }}>
              {[
                { label: 'SETS',   value: String(sessionStats.sets) },
                { label: 'VOLUME', value: sessionStats.volume > 0 ? `${(sessionStats.volume/1000).toFixed(1)}k` : '0' },
                { label: 'RPE',    value: sessionStats.rpe > 0 ? sessionStats.rpe.toFixed(1) : '—' },
                ...(sessionStats.durationSeconds > 0
                  ? [{ label: 'TIME', value: formatElapsed(sessionStats.durationSeconds) }]
                  : []),
              ].map(({ label, value }) => (
                <View key={label} style={{ alignItems: 'center' }}>
                  <Text style={{ fontSize: 22, fontWeight: '700', color: '#E8E8E6' }}>{value}</Text>
                  <Text style={{ fontSize: 9, color: '#555', fontWeight: '700', letterSpacing: 0.8 }}>{label}</Text>
                </View>
              ))}
            </View>
            {/* Streak info */}
            {sessionStats.streak?.currentStreak > 0 && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#FF6B3515', borderRadius: 12, paddingHorizontal: 16, paddingVertical: 10, marginBottom: 12, borderWidth: 1, borderColor: '#FF6B3530' }}>
                <MaterialCommunityIcons name="fire" size={18} color="#FF6B35" />
                <Text style={{ fontSize: 14, fontWeight: '700', color: '#FF6B35' }}>{sessionStats.streak.currentStreak}-week streak!</Text>
                <Text style={{ fontSize: 11, color: '#888' }}>Keep it going</Text>
              </View>
            )}
            {/* Badge info (BUG 1B) */}
            {sessionStats.badges?.earned?.length > 0 && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#C9A84C15', borderRadius: 12, paddingHorizontal: 16, paddingVertical: 10, marginBottom: 12, borderWidth: 1, borderColor: '#C9A84C30' }}>
                <MaterialCommunityIcons name="trophy" size={18} color="#C9A84C" />
                <Text style={{ fontSize: 14, fontWeight: '700', color: '#C9A84C' }}>{sessionStats.badges.totalEarned} badge{sessionStats.badges.totalEarned !== 1 ? 's' : ''} earned</Text>
              </View>
            )}
            {/* Buttons (BUG 3) */}
            <View style={{ flexDirection: 'row', gap: 12, width: '100%' }}>
              <TouchableOpacity
                style={{ flex: 1, backgroundColor: COLORS.accent, borderRadius: 12, paddingVertical: 14, alignItems: 'center' }}
                onPress={() => shareSessionCard()}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: '#0A0A0C' }}>SHARE SESSION</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{ flex: 1, borderWidth: 1, borderColor: '#444', borderRadius: 12, paddingVertical: 14, alignItems: 'center' }}
                onPress={() => {
                  setShowSessionComplete(false);
                  router.push({ pathname: '/review', params: { setsLogged: String(sessionStats.sets), totalSets: String(totalSets), sessionType: sessionStats.sessionType, week: String(week), duration: String(sessionStats.durationSeconds ?? 0), hasSplit: planHasIntensitySplit(planSessionTypes) ? '1' : '0' } } as any);
                }}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: '#E8E8E6' }}>DONE</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity style={{ marginTop: 12 }} onPress={() => { setShowSessionComplete(false); (router as any).push('/leaderboard'); }}>
              <Text style={{ fontSize: 12, color: '#888', textAlign: 'center' }}>Train with friends? <Text style={{ color: COLORS.accent }}>Create a group</Text></Text>
            </TouchableOpacity>
          </View>
        </Modal>
      )}
    </>
  );

  if (trainingMode === 'free') {
    const GOLD = COLORS.accent;
    const todayFormatted = (() => {
      const d = new Date();
      const DAYS   = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`;
    })();
    const todayStr = getLocalDateString();

    // Text-note entries (shown as note cards; never passed to ExerciseCard)
    const noteLogs = trackerLogs.filter((l: any) => l.prescriptionType === 'text_note');

    return (
      <SafeAreaView style={s.safe}>
        {/* Header */}
        <View style={{ paddingHorizontal: SPACING.lg, paddingTop: SPACING.md, paddingBottom: SPACING.sm, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
          <Text style={{ color: COLORS.text.muted, fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, letterSpacing: 1.2 }}>TRACKER MODE</Text>
          <View style={{ flexDirection: 'row', alignItems: 'baseline', marginTop: 2, gap: SPACING.md }}>
            <Text style={{ color: COLORS.text.primary, fontSize: FONTS.sizes.xxxl, fontWeight: FONTS.weights.heavy }}>Today</Text>
            <Text style={{ color: COLORS.text.muted, fontSize: FONTS.sizes.base }}>{todayFormatted}</Text>
          </View>
        </View>

        {/* Loading */}
        {trackerLogsLoading && (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color={GOLD} size="large" />
          </View>
        )}

        {/* Interactive cards + note cards */}
        {!trackerLogsLoading && (trackerExercises.length > 0 || noteLogs.length > 0) && (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: SPACING.lg, paddingBottom: SPACING.xxl ?? 48 }} showsVerticalScrollIndicator={false}>
            {/* ── Note cards (text_note entries only) ── */}
            {noteLogs.map((note: any, idx: number) => (
              <View
                key={`note-${note.id || idx}`}
                style={{ backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: GOLD + '30', borderLeftWidth: 3, borderLeftColor: GOLD, padding: SPACING.lg, gap: 6, marginBottom: SPACING.sm }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <MaterialCommunityIcons name="text" size={13} color={GOLD} />
                  <Text style={{ color: GOLD, fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, letterSpacing: 0.9 }}>NOTE</Text>
                </View>
                <Text style={{ color: COLORS.text.primary, fontSize: FONTS.sizes.base, lineHeight: 22 }}>{note.notes}</Text>
              </View>
            ))}

            {/* ── Interactive ExerciseCards grouped by session ── */}
            {trackerSessionGroups.map((session, sIdx) => (
              <View key={session.sessionId}>
                {/* Session divider — only rendered when more than one session exists */}
                {trackerSessionGroups.length > 1 && (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: SPACING.sm, ...(sIdx > 0 ? { marginTop: SPACING.lg } : {}) }}>
                    <View style={{ flex: 1, height: 1, backgroundColor: COLORS.border }} />
                    <Text style={{ color: GOLD, fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, letterSpacing: 1, paddingHorizontal: SPACING.xs }}>
                      {session.sessionTitle || `SESSION ${sIdx + 1}`}
                    </Text>
                    <View style={{ flex: 1, height: 1, backgroundColor: COLORS.border }} />
                  </View>
                )}
                {session.exerciseIds.map((exId, exIdx) => {
                  const ex = trackerExercises.find(e => e.id === exId);
                  if (!ex) return null;
                  const totalInSession = session.exerciseIds.length;
                  return (
                    <ExerciseCard
                      key={ex.id}
                      exercise={ex}
                      expanded={expanded.has(ex.id)}
                      loggedSets={loggedSets}
                      onToggle={() => handleToggleExpand(ex.id)}
                      onLog={handleTrackerLog} onUnlog={handleTrackerUnlog}
                      onAdjust={() => {}}
                      onReportPain={() => {}}
                      onAddSet={handleTrackerAddSet}
                      swap={undefined}
                      setValues={setValues}
                      onSetValueChange={handleSetValueChange}
                      inRemoveMode={removeModeExId === ex.id}
                      inEditMode={editModeExId === ex.id}
                      onRemoveSet={(setId) => handleTrackerRemoveSet(ex.id, setId)}
                      onEditSave={(setId) => handleTrackerEditSave(ex.id, setId)}
                      onEnterRemoveMode={() => { setRemoveModeExId(ex.id); setEditModeExId(null); }}
                      onEnterEditMode={() => { setEditModeExId(ex.id); setRemoveModeExId(null); }}
                      onExitMode={() => { setRemoveModeExId(null); setEditModeExId(null); }}
                      adjustActive={false}
                      previousData={{}}
                      prExercises={new Set<string>()}
                      restConfig={{
                        selectedSeconds: exerciseRestDurations[ex.id] ?? sessionRestDefault ?? REST_CONFIG[ex.category]?.default ?? 120,
                        onSelect: (secs) => setExerciseRestDurations(prev => ({ ...prev, [ex.id]: secs })),
                        onCustom: () => { setCustomRestExerciseId(ex.id); setCustomRestVisible(true); },
                      }}
                      onKebab={undefined}
                      onMoveUp={() => handleTrackerMoveExercise(ex.id, 'up')}
                      onMoveDown={() => handleTrackerMoveExercise(ex.id, 'down')}
                      canMoveUp={exIdx > 0}
                      canMoveDown={exIdx < totalInSession - 1}
                      onHowTo={() => { setHowToExercise(ex.name); setHowToVideoUrl((ex as any).videoUrl ?? ''); setHowToVisible(true); }}
                      exerciseNote={notesByExercise[ex.id] ?? ''}
                      onNoteSave={(note) => handleTrackerNoteSave(ex.id, note)}
                      onNoteRemove={() => handleTrackerNoteRemove(ex.id)}
                      pendingEffortLogId={null}
                      onEffortSelect={handleEffortSelect}
                      profileUnits={profileUnits}
                      onFieldsChange={(newFields, scope) => handleTrackerFieldsChange(ex, newFields, scope)}
                      onRemoveExercise={() => handleTrackerRemoveExercise(ex.id)}
                    />
                  );
                })}
              </View>
            ))}

            {/* ── Action buttons ── */}
            <View style={{ marginTop: SPACING.md, gap: SPACING.sm }}>
              {/* Finish session — appears once anything has been logged. Tracker
                  mode previously had no way to close out a session: sets were
                  logged and the screen just stayed open, with no completion
                  state, no recap and no streak credit. */}
              {loggedSets.size > 0 && (
                <TouchableOpacity
                  style={{
                    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
                    gap: SPACING.sm, paddingVertical: SPACING.lg, borderRadius: RADIUS.lg,
                    backgroundColor: sessionFinished ? COLORS.surfaceHighlight : GOLD,
                  }}
                  onPress={sessionFinished ? undefined : handleTrackerFinish}
                  activeOpacity={sessionFinished ? 1 : 0.85}
                >
                  <MaterialCommunityIcons
                    name={sessionFinished ? 'check-circle' : 'flag-checkered'}
                    size={18}
                    color={sessionFinished ? COLORS.text.muted : COLORS.surface}
                  />
                  <Text style={{
                    color: sessionFinished ? COLORS.text.muted : COLORS.surface,
                    fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold, letterSpacing: 0.5,
                  }}>
                    {sessionFinished ? 'SESSION COMPLETE' : 'FINISH SESSION'}
                  </Text>
                </TouchableOpacity>
              )}

              {/* Ask Coach about what was logged today */}
              <AskCoachButton
                seedPrompt={
                  `I just logged a tracker session: ` +
                  `${trackerExercises.map(e => e.name).join(', ') || 'no exercises yet'}. ` +
                  `How did that look, and what should I watch for next time?`
                }
                triggerName="tracker_session_review"
                label="Ask Coach"
                size="md"
                style={{ alignSelf: 'stretch', justifyContent: 'center' }}
              />

              {/* Add another exercise */}
              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, paddingVertical: SPACING.lg, borderRadius: RADIUS.lg, borderWidth: 1.5, borderStyle: 'dashed', borderColor: GOLD }}
                onPress={() => { setPickerMode('tracker-add'); setAdjustKey(''); setAdjustName(''); setModal(true); }}
                activeOpacity={0.75}
              >
                <MaterialCommunityIcons name="plus" size={18} color={GOLD} />
                <Text style={{ color: GOLD, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.semibold }}>Add another exercise</Text>
              </TouchableOpacity>

              {/* Scan a workout photo */}
              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, paddingVertical: SPACING.lg, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: GOLD + '50', backgroundColor: GOLD + '10' }}
                onPress={handleImageUpload}
                disabled={isUploadingImage}
                activeOpacity={0.75}
              >
                {isUploadingImage
                  ? <ActivityIndicator size="small" color={GOLD} />
                  : <MaterialCommunityIcons name="camera-outline" size={18} color={GOLD} />}
                <Text style={{ color: GOLD, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold }}>
                  {isUploadingImage ? 'Scanning image…' : 'Scan workout photo'}
                </Text>
              </TouchableOpacity>

              {/* Paste workout text (free) */}
              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, paddingVertical: SPACING.lg, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: GOLD + '40', backgroundColor: GOLD + '08' }}
                onPress={() => router.push('/tracker-paste' as any)}
                activeOpacity={0.75}
              >
                <MaterialCommunityIcons name="text-box-edit-outline" size={18} color={GOLD} />
                <Text style={{ color: GOLD, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold }}>Paste workout text</Text>
              </TouchableOpacity>

              {/* Upload a workout file (coach file: one day or a full program) */}
              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, paddingVertical: SPACING.lg, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: GOLD + '40', backgroundColor: GOLD + '08' }}
                onPress={() => router.push({ pathname: '/import-document', params: { intent: 'today' } } as any)}
                activeOpacity={0.75}
              >
                <MaterialCommunityIcons name="file-upload-outline" size={18} color={GOLD} />
                <Text style={{ color: GOLD, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold }}>Upload workout file</Text>
              </TouchableOpacity>

              {/* Log different session */}
              <TouchableOpacity
                style={{ alignItems: 'center', paddingVertical: SPACING.md }}
                onPress={() => router.push('/tracker-session')}
                activeOpacity={0.75}
              >
                <Text style={{ color: COLORS.text.muted, fontSize: FONTS.sizes.sm }}>Log a different session</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        )}

        {/* Empty state */}
        {!trackerLogsLoading && trackerExercises.length === 0 && noteLogs.length === 0 && (
          <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 32, gap: 16 }}>
            <MaterialCommunityIcons name="notebook-outline" size={48} color="#2A9D8F" />
            <Text style={{ fontSize: 20, fontWeight: '700', color: COLORS.text.primary, textAlign: 'center' }}>
              Tracker Mode
            </Text>
            <Text style={{ fontSize: 15, color: COLORS.text.muted, textAlign: 'center', lineHeight: 22 }}>
              No session logged today.{'\n'}Tap below to record a workout.
            </Text>
            <TouchableOpacity
              style={{ marginTop: 8, backgroundColor: '#2A9D8F', borderRadius: 14, paddingHorizontal: 24, paddingVertical: 14 }}
              onPress={() => router.push('/tracker-session')}
              activeOpacity={0.85}
            >
              <Text style={{ fontSize: 15, fontWeight: '700', color: '#fff' }}>Log Session</Text>
            </TouchableOpacity>
            {/* Scan workout photo */}
            <TouchableOpacity
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 14, borderWidth: 1, borderColor: GOLD + '50', backgroundColor: GOLD + '12', paddingHorizontal: 20, paddingVertical: 12 }}
              onPress={handleImageUpload}
              disabled={isUploadingImage}
              activeOpacity={0.8}
            >
              {isUploadingImage
                ? <ActivityIndicator size="small" color={GOLD} />
                : <MaterialCommunityIcons name="camera-outline" size={18} color={GOLD} />}
              <Text style={{ color: GOLD, fontSize: 14, fontWeight: '600' }}>
                {isUploadingImage ? 'Scanning image…' : 'Scan workout photo'}
              </Text>
            </TouchableOpacity>
            {/* Paste workout text (free) */}
            <TouchableOpacity
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 14, borderWidth: 1, borderColor: GOLD + '40', backgroundColor: GOLD + '0D', paddingHorizontal: 20, paddingVertical: 12 }}
              onPress={() => router.push('/tracker-paste' as any)}
              activeOpacity={0.8}
            >
              <MaterialCommunityIcons name="text-box-edit-outline" size={18} color={GOLD} />
              <Text style={{ color: GOLD, fontSize: 14, fontWeight: '600' }}>Paste workout text</Text>
            </TouchableOpacity>
            {/* Upload a workout file (coach file: one day or a full program) */}
            <TouchableOpacity
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 14, borderWidth: 1, borderColor: GOLD + '40', backgroundColor: GOLD + '0D', paddingHorizontal: 20, paddingVertical: 12 }}
              onPress={() => router.push({ pathname: '/import-document', params: { intent: 'today' } } as any)}
              activeOpacity={0.8}
            >
              <MaterialCommunityIcons name="file-upload-outline" size={18} color={GOLD} />
              <Text style={{ color: GOLD, fontSize: 14, fontWeight: '600' }}>Upload workout file</Text>
            </TouchableOpacity>
            {/* Add text note */}
          </View>
        )}

        {/* ── ExercisePicker for tracker "Add another exercise" ──────────────── */}
        <ExercisePicker
          visible={modalVisible && pickerMode === 'tracker-add'}
          onClose={() => { setModal(false); setPickerMode('swap'); }}
          onSelect={(picked) => {
            handleTrackerAddExerciseManual(picked);
            setModal(false);
            setPickerMode('swap');
          }}
          title="Add Exercise"
        />

        {/* ── STICKY REST TIMER + its modals — tracker mode never mounted these,
            so logging a set started nothing and the REST pill opened nothing
            (tester item 1). Shared with the program branch. ── */}
        {renderRestTimerBar()}
        {renderTimerModals(trackerExercises)}

        {/* ── SESSION COMPLETE overlay — handleTrackerFinish has always set its
            state; the modal just wasn't mounted in this branch (tester item 6). ── */}
        {renderSessionCompleteOverlay()}
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={s.safe}>

      {/* ── Thin progress bar at very top ── */}
      <View style={s.progressTrack}>
        <View style={[s.progressFill, { width: `${progressPct}%` as any }]} />
      </View>

      {/* ── Scrollable content ── */}
      <ScrollView
        style={s.scroll}
        contentContainerStyle={s.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        scrollEnabled={scrollEnabled}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={COLORS.accent}
            colors={[COLORS.accent]}
          />
        }
      >

        {planLoadFailed && (
          <View style={{ marginHorizontal: SPACING.lg, marginTop: SPACING.xl, padding: SPACING.lg, borderRadius: 12, borderWidth: 1, borderColor: COLORS.border, backgroundColor: '#141418', alignItems: 'center' }}>
            <MaterialCommunityIcons name={planWeekGap ? 'calendar-clock' : 'cloud-off-outline'} size={28} color={COLORS.text.muted} />
            <Text style={[s.sessionTitle, { marginTop: 10, fontSize: 17 }]}>
              {planWeekGap ? "This week isn't in your plan yet" : "Couldn't load today's session"}
            </Text>
            <Text style={{ fontSize: 13, color: COLORS.text.muted, marginTop: 6, lineHeight: 19, textAlign: 'center' }}>
              {planWeekGap || "Your plan is safe — the app just couldn't reach it. Pull down to retry."}
            </Text>
            {!!planWeekGap && (
              <TouchableOpacity
                onPress={() => router.push('/import-document')}
                activeOpacity={0.8}
                style={{ marginTop: 12, paddingVertical: 8, paddingHorizontal: 18, borderRadius: 20, borderWidth: 1, borderColor: COLORS.accent }}
              >
                <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.accent }}>Import this week</Text>
              </TouchableOpacity>
            )}
          </View>
        )}
        {!planLoadFailed && restDayActive && (
          <View style={{ marginHorizontal: SPACING.lg, marginTop: SPACING.md }}>
            {/* ── REST DAY CARD ── */}
            <Text style={s.contextLine}>{blockLabel}  ·  WEEK {week}</Text>
            <Text style={[s.sessionTitle, { marginTop: 4 }]}>Rest Day</Text>
            <Text style={{ fontSize: 13, color: COLORS.text.muted, marginTop: 6, lineHeight: 19 }}>
              No session scheduled for {todayName}. Recovery is part of the program — easy movement is optional, not owed.
            </Text>

            {extraToday.length > 0 && (
              <TouchableOpacity
                testID="rest-day-extra-line"
                onPress={() => {
                  const ids = extraToday.map((l: any) => l.id || l._id).filter(Boolean);
                  router.push({ pathname: '/tracker-review', params: { editingLogIds: JSON.stringify(ids) } } as any);
                }}
                style={{ marginTop: SPACING.md, padding: 10, borderRadius: 8, backgroundColor: COLORS.accent + '14', borderWidth: 1, borderColor: COLORS.accent + '55', flexDirection: 'row', alignItems: 'center', gap: 8 }}
              >
                <MaterialCommunityIcons name="check-circle-outline" size={15} color={COLORS.accent} />
                <Text style={{ flex: 1, fontSize: 12, color: COLORS.accent }}>
                  {(extraWorkoutName(extraToday) || 'Extra workout')} logged today · {new Set(extraToday.map((l: any) => l.exercise)).size} exercise(s)
                </Text>
              </TouchableOpacity>
            )}

            {/* Log a rest-day activity — routes into the extra-workout logger */}
            <Text style={{ fontSize: 11, fontWeight: '800', letterSpacing: 1.1, color: COLORS.text.muted, marginTop: SPACING.lg }}>LOG SOMETHING LIGHT</Text>
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              {([
                { label: 'Cardio',        icon: 'run' },
                { label: 'Light workout', icon: 'dumbbell' },
                { label: 'Stretching',    icon: 'meditation' },
              ] as const).map(opt => (
                <TouchableOpacity
                  key={opt.label}
                  onPress={() => router.push({ pathname: '/tracker-session', params: { date: getLocalDateString(), title: opt.label } } as any)}
                  style={{ flex: 1, alignItems: 'center', paddingVertical: 12, borderRadius: 10, borderWidth: 1, borderColor: COLORS.accent + '66', backgroundColor: COLORS.accent + '10' }}
                >
                  <MaterialCommunityIcons name={opt.icon as any} size={18} color={COLORS.accent} />
                  <Text style={{ fontSize: 11, fontWeight: '700', color: COLORS.accent, marginTop: 4, textAlign: 'center' }}>{opt.label}</Text>
                </TouchableOpacity>
              ))}
            </View>

            {/* One-time rest-day reminder (today) */}
            <Text style={{ fontSize: 11, fontWeight: '800', letterSpacing: 1.1, color: COLORS.text.muted, marginTop: SPACING.lg }}>REMIND ME TODAY</Text>
            {extraToday.length > 0 ? (
              <View style={{ marginTop: 8, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: COLORS.border, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <MaterialCommunityIcons name="check" size={15} color={COLORS.text.muted} />
                <Text style={{ flex: 1, fontSize: 12, color: COLORS.text.muted }}>Something's already logged today — no reminder needed.</Text>
              </View>
            ) : restReminderLabel ? (
              <TouchableOpacity
                onPress={cancelRestReminder}
                style={{ marginTop: 8, padding: 10, borderRadius: 8, backgroundColor: '#1A2430', borderWidth: 1, borderColor: '#5B9CF555', flexDirection: 'row', alignItems: 'center', gap: 8 }}
              >
                <MaterialCommunityIcons name="bell-check-outline" size={15} color="#5B9CF5" />
                <Text style={{ flex: 1, fontSize: 12, color: '#5B9CF5' }}>Reminder set for {restReminderLabel} — tap to cancel.</Text>
              </TouchableOpacity>
            ) : restPickerFor === 'once' ? (
              renderRestTimePicker((h, m, label) => scheduleRestReminder(h, m, label))
            ) : (
              <TouchableOpacity
                onPress={() => setRestPickerFor('once')}
                style={{ marginTop: 8, alignItems: 'center', paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: '#5B9CF555', backgroundColor: '#5B9CF510', flexDirection: 'row', justifyContent: 'center', gap: 6 }}
              >
                <MaterialCommunityIcons name="bell-outline" size={15} color="#5B9CF5" />
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#5B9CF5' }}>Pick a time</Text>
              </TouchableOpacity>
            )}

            {/* Standing reminder: every rest day */}
            <Text style={{ fontSize: 11, fontWeight: '800', letterSpacing: 1.1, color: COLORS.text.muted, marginTop: SPACING.lg }}>EVERY REST DAY</Text>
            {standingRestLabel ? (
              <TouchableOpacity
                onPress={() => cancelStandingRestReminders()}
                style={{ marginTop: 8, padding: 10, borderRadius: 8, backgroundColor: '#1A2430', borderWidth: 1, borderColor: '#5B9CF555', flexDirection: 'row', alignItems: 'center', gap: 8 }}
              >
                <MaterialCommunityIcons name="bell-ring-outline" size={15} color="#5B9CF5" />
                <Text style={{ flex: 1, fontSize: 12, color: '#5B9CF5' }}>Every rest day at {standingRestLabel} — tap to turn off.</Text>
              </TouchableOpacity>
            ) : restPickerFor === 'standing' ? (
              renderRestTimePicker((h, m, label) => scheduleStandingRestReminders(h, m, label))
            ) : (
              <TouchableOpacity
                onPress={() => setRestPickerFor('standing')}
                style={{ marginTop: 8, alignItems: 'center', paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: '#5B9CF555', flexDirection: 'row', justifyContent: 'center', gap: 6 }}
              >
                <MaterialCommunityIcons name="repeat" size={15} color="#5B9CF5" />
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#5B9CF5' }}>Remind me every rest day</Text>
              </TouchableOpacity>
            )}

            {/* Peek at the next session without pretending it is today's */}
            <TouchableOpacity
              onPress={() => setShowRestPreview(true)}
              style={{ marginTop: SPACING.lg, alignItems: 'center', paddingVertical: 12, borderRadius: 10, borderWidth: 1, borderColor: COLORS.text.muted + '55' }}
            >
              <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.text.muted }}>
                View {sessionDayLabel ? sessionDayLabel.charAt(0).toUpperCase() + sessionDayLabel.slice(1) + "'s" : 'the next'} session
              </Text>
            </TouchableOpacity>
            <View style={{ height: SPACING.xl }} />
          </View>
        )}

        {!planLoadFailed && !restDayActive && (<>
        {/* ── SESSION HEADER ── */}
        <View style={s.sessionHeader}>
          <Text style={s.contextLine}>
            {blockLabel}  ·  WEEK {week}  ·  DAY {dayNum}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Text style={s.sessionTitle}>{sessionDisp.title}</Text>
            {sessionDisp.tag ? (
              <View style={{ borderWidth: 1, borderColor: COLORS.accent + '66', backgroundColor: COLORS.accent + '14', borderRadius: 6, paddingHorizontal: 7, paddingVertical: 2 }}>
                <Text style={{ fontSize: 10, fontWeight: '800', letterSpacing: 1.2, color: COLORS.accent }}>{sessionDisp.tag.toUpperCase()}</Text>
              </View>
            ) : null}
          </View>
          {sessionObj ? <Text style={s.sessionObj}>{sessionObj}</Text> : null}
          {/* ── Ask Coach about today's session ── */}
          <AskCoachButton
            seedPrompt={`I'm about to start my ${sessionType} session. Anything I should focus on or watch out for?`}
            triggerName="today_session_inquiry"
            label="Ask Coach"
            style={{ marginTop: 8 }}
          />
        </View>

        {isOtherDayPreview && (
          <TouchableOpacity
            onPress={() => setShowRestPreview(false)}
            style={{ marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, padding: 10, borderRadius: 8, backgroundColor: '#1A2430', borderWidth: 1, borderColor: '#5B9CF555', flexDirection: 'row', alignItems: 'center', gap: 8 }}
          >
            <MaterialCommunityIcons name="sleep" size={15} color="#5B9CF5" />
            <Text style={{ flex: 1, fontSize: 12, color: '#5B9CF5' }}>
              {todayName} is a rest day on your plan — this is {sessionDayLabel!.charAt(0).toUpperCase() + sessionDayLabel!.slice(1)}'s session, shown as a preview. Logging it today is up to you. Tap to go back to your rest day.
            </Text>
          </TouchableOpacity>
        )}

        {sessionIsFromApi === false && (
          <View style={{ marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, padding: 10, borderRadius: 8, backgroundColor: '#2A2208', borderWidth: 1, borderColor: '#C9A84C55', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <MaterialCommunityIcons name="wifi-off" size={15} color={COLORS.accent} />
            <Text style={{ flex: 1, fontSize: 12, color: COLORS.accent }}>
              Couldn't load your plan — showing an offline template. Pull down to retry.
            </Text>
          </View>
        )}

        {/* ── Part 2F: SESSION PROGRESS BAR ── */}
        {totalSets > 0 && (
          <View style={{ paddingHorizontal: 16, paddingBottom: 4, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <View style={{ flex: 1, height: 4, backgroundColor: '#1E1E22', borderRadius: 2 }}>
              <View style={{ width: `${progressPct}%` as any, height: '100%', backgroundColor: COLORS.accent, borderRadius: 2 }} />
            </View>
            <Text style={{ fontSize: 11, color: COLORS.accent, fontWeight: '600' }}>
              {loggedCount}/{totalSets}
            </Text>
          </View>
        )}

        {/* ── COMPACT READINESS STRIP ── */}
        {readinessScore !== null && (
          <View style={s.readinessStrip}>
            <MaterialCommunityIcons
              name="lightning-bolt"
              size={12}
              color={readinessScore >= 4.0 ? TEAL : readinessScore >= 3.0 ? COLORS.accent : '#EF5350'}
            />
            <Text style={[s.readinessStripStatus, {
              color: readinessScore >= 4.0 ? TEAL : readinessScore >= 3.0 ? COLORS.accent : '#EF5350',
            }]}>
              {readinessScore >= 4.0 ? 'GOOD TO GO' : readinessScore >= 3.0 ? 'MODERATE' : 'LOW READINESS'}
            </Text>
            <Text style={s.readinessStripScore}>{readinessScore.toFixed(1)}/5</Text>
          </View>
        )}

        {/* ── INJURY WARNING BANNERS ── */}
        {warnings.map((w, i) => (
          <View key={i} style={s.injuryBanner}>
            <MaterialCommunityIcons name="alert" size={15} color="#FFF" />
            <Text style={s.injuryBannerText}>{w}</Text>
          </View>
        ))}

        {/* ── READINESS ADJUSTMENT BANNER ── */}
        {readinessScore !== null && loadMultiplier < 1.0 && !autoAdjustOverride && (
          <View style={[
            s.readinessBanner,
            {
              backgroundColor: readinessScore >= 3.0 ? '#F5A62312' : '#EF535012',
              borderLeftColor: readinessScore >= 3.0 ? '#F5A623' : '#EF5350',
              borderColor: readinessScore >= 3.0 ? '#F5A62340' : '#EF535040',
            }
          ]}>
            <MaterialCommunityIcons
              name={readinessScore >= 3.0 ? 'lightning-bolt' : 'alert-circle-outline'}
              size={15}
              color={readinessScore >= 3.0 ? '#F5A623' : '#EF5350'}
            />
            <Text style={[s.readinessBannerText, {
              color: readinessScore >= 3.0 ? '#F5A623' : '#EF5350',
              flex: 1,
            }]}>
              {readinessScore >= 3.0 ? 'MODERATE READINESS' : 'LOW READINESS'} — Loads auto-adjusted -{adjustmentPercent}%
            </Text>
            <TouchableOpacity
              onPress={() => setAutoAdjustOverride(true)}
              style={s.overrideBtnWrap}
              activeOpacity={0.7}
            >
              <Text style={s.overrideBtnText}>OVERRIDE</Text>
            </TouchableOpacity>
          </View>
        )}
        {readinessScore !== null && loadMultiplier < 1.0 && autoAdjustOverride && (
          <View style={[s.readinessBanner, { backgroundColor: '#4DCEA612', borderLeftColor: TEAL, borderColor: '#4DCEA640' }]}>
            <MaterialCommunityIcons name="check-circle-outline" size={15} color={TEAL} />
            <Text style={[s.readinessBannerText, { color: TEAL, flex: 1 }]}>OVERRIDE ACTIVE — Using original prescribed loads</Text>
            <TouchableOpacity onPress={() => setAutoAdjustOverride(false)} style={{ padding: 4 }}>
              <MaterialCommunityIcons name="close" size={14} color={COLORS.text.muted} />
            </TouchableOpacity>
          </View>
        )}

        {/* ── PAIN ALERT BANNER ── */}
        {painAlert && (
          <View style={s.painAlertBanner}>
            <MaterialCommunityIcons name="alert-circle" size={15} color="#FFF" />
            <Text style={s.painAlertText}>{painAlert}</Text>
            <TouchableOpacity onPress={() => setPainAlert(null)} style={{ padding: 4 }}>
              <MaterialCommunityIcons name="close" size={14} color="#FFF" />
            </TouchableOpacity>
          </View>
        )}

        {/* ── SLIM ITALIC COACH NOTE ── */}
        {coachNote ? (
          <View style={s.coachNote}>
            <Text style={s.coachNoteText}>✦  {coachNote}</Text>
          </View>
        ) : null}

        {/* Extra workout logged today — one line, tap to view/edit the entries */}
        {extraToday.length > 0 && (
          <TouchableOpacity
            testID="today-extra-logged-line"
            style={s.extraLoggedRow}
            activeOpacity={0.75}
            onPress={() => {
              const ids = extraToday.map((l: any) => l._id || l.id).filter(Boolean);
              if (ids.length) router.push({ pathname: '/tracker-review', params: { editingLogIds: JSON.stringify(ids) } } as any);
            }}
          >
            <MaterialCommunityIcons name="check-circle" size={13} color={COLORS.accent} />
            <Text style={s.extraLoggedText} numberOfLines={1}>
              {(extraWorkoutName(extraToday) || 'Extra workout')} logged today · {[...new Set(extraToday.map((l: any) => l.exercise).filter(Boolean))].length} exercise(s)
            </Text>
            <MaterialCommunityIcons name="chevron-right" size={15} color={COLORS.text.muted} />
          </TouchableOpacity>
        )}

        {/* ── WARM-UP SECTION — P1: now rendered via ExerciseCard ──────────── */}
        {exercises.filter(ex => ex.category === 'warmup').length > 0 && (
          <>
            {/* Guardrail banner — lifted from WarmupDrillsCard; shown when falling back to generic */}
            {warmupIsGeneric && (
              <View style={s.warmupGenericBanner}>
                <MaterialCommunityIcons name="alert-circle-outline" size={14} color="#FF9800" />
                <Text style={s.warmupGenericText}>Generic drills — programme didn&apos;t load</Text>
                <TouchableOpacity onPress={handleWarmupReload} style={s.warmupReloadBtn} activeOpacity={0.75}>
                  <MaterialCommunityIcons name="refresh" size={13} color={COLORS.accent} />
                  <Text style={s.warmupReloadText}>Reload</Text>
                </TouchableOpacity>
              </View>
            )}
            <Text style={s.sectionLabel}>WARM-UP</Text>
            <DragSection
              data={warmupExercises}
              keyExtractor={(e) => e.id}
              onActiveChange={(a) => setScrollEnabled(!a)}
              onReorder={(from, to) => handleDragReorder(warmupExercises[from].id, to)}
              renderItem={(ex, gi, gesture) => {
              const fullIdx = gi;
              const groupLen = warmupExercises.length;
              return (
                <ExerciseCard
                  key={ex.id}
                  exercise={ex}
                  expanded={expanded.has(ex.id)}
                  loggedSets={loggedSets}
                  onToggle={() => handleToggleExpand(ex.id)}
                  onLog={handleLog} onUnlog={handleUnlog}
                  onAdjust={openAdjust}
                  onReportPain={openPainModal}
                  onAddSet={handleAddSet}
                  swap={swaps[ex.id]}
                  setValues={setValues}
                  onSetValueChange={handleSetValueChange}
                  effort={efforts[ex.id]}
                  onEffortChange={(v) => handleEffortChange(ex.id, v)}
                  inRemoveMode={removeModeExId === ex.id}
                  inEditMode={editModeExId === ex.id}
                  onRemoveSet={(setId) => handleRemoveSet(ex.id, setId)}
                  onEditSave={(setId) => handleEditSave(ex.id, setId)}
                  onEnterRemoveMode={() => { setRemoveModeExId(ex.id); setEditModeExId(null); }}
                  onEnterEditMode={() => { setEditModeExId(ex.id); setRemoveModeExId(null); }}
                  onExitMode={() => { setRemoveModeExId(null); setEditModeExId(null); }}
                  adjustActive={false}
                  previousData={previousData}
                  prExercises={prExercises}
                  restConfig={{
                    selectedSeconds: exerciseRestDurations[ex.id] ?? sessionRestDefault ?? REST_CONFIG['warmup'].default,
                    onSelect: (secs) => setExerciseRestDurations(prev => ({ ...prev, [ex.id]: secs })),
                    onCustom: () => { setCustomRestExerciseId(ex.id); setCustomRestVisible(true); },
                  }}
                  onKebab={() => setKebabMenuExId(ex.id)}
                  onMoveUp={() => handleDirectOrder(ex.id, 'up')}
                  onMoveDown={() => handleDirectOrder(ex.id, 'down')}
                  canMoveUp={fullIdx > 0}
                  canMoveDown={fullIdx < groupLen - 1}
                  onHowTo={() => { setHowToExercise(swaps[ex.id]?.replacement ?? ex.name); setHowToVideoUrl((ex as any).videoUrl ?? ''); setHowToVisible(true); }}
                  exerciseNote={notesByExercise[ex.id] ?? ''}
                  onNoteSave={(note) => handleProgramNoteSave(ex.id, note)}
                      onNoteRemove={() => handleProgramNoteRemove(ex.id)}
                  pendingEffortLogId={pendingEffort?.exerciseId === ex.id ? pendingEffort.logEntryId : null}
                  onEffortSelect={handleEffortSelect}
                  profileUnits={profileUnits}
                  onFieldsChange={(newFields, scope) => handleFieldsChange(ex, newFields, scope)}
                  dragHandle={<DragHandle gesture={gesture} />}
                />
              );
            }}
            />
          </>
        )}

        {/* ── PHASE 5: WARM-UP DRILLS CARD — P1: retired from render; definition kept for rollback */}
        {/* {warmupDrills.length > 0 && (
          <WarmupDrillsCard
            drills={warmupDrills}
            isFromApi={warmupIsFromApi}
            title={warmupTitle}
            sessionFocus={warmupFocus}
            duration={warmupDuration}
            isGeneric={warmupIsGeneric}
            onReload={handleWarmupReload}
            onHowTo={(name) => { setHowToExercise(name); setHowToVideoUrl(''); setHowToVisible(true); }}
            onStartHold={(secs) => {
              setTimerMode('hold');
              setTimerIsCountUp(false);
              setTimerHasSides(false);
              setTimerSide(null);
              setTimerSeconds(secs);
              setTimerTarget(secs);
              setTimerExerciseName('');
              setTimerRunning(true);
            }}
          />
        )} */}

        {/* ── EXERCISES LABEL ── */}
        <Text style={s.sectionLabel}>EXERCISES</Text>

        {/* ── MAIN/SUPPLEMENTAL/ACCESSORY/PREHAB EXERCISE CARDS ── */}
        <DragSection
          data={mainExercises}
          keyExtractor={(e) => e.id}
          onActiveChange={(a) => setScrollEnabled(!a)}
          onReorder={(from, to) => handleDragReorder(mainExercises[from].id, to)}
          renderItem={(ex, gi, gesture) => {
          const fullIdx = gi;
          const groupLen = mainExercises.length;
          return (
          <View key={ex.id}>
          {renderLoadSuggestionBar(ex)}
          <ExerciseCard
            exercise={ex}
            expanded={expanded.has(ex.id)}
            loggedSets={loggedSets}
            onToggle={() => handleToggleExpand(ex.id)}
            onLog={handleLog} onUnlog={handleUnlog}
            onAdjust={openAdjust}
            onReportPain={openPainModal}
            onAddSet={handleAddSet}
            swap={swaps[ex.id]}
            setValues={setValues}
            onSetValueChange={handleSetValueChange}
            effort={efforts[ex.id]}
            onEffortChange={(v) => handleEffortChange(ex.id, v)}
            inRemoveMode={removeModeExId === ex.id}
            inEditMode={editModeExId === ex.id}
            onRemoveSet={(setId) => handleRemoveSet(ex.id, setId)}
            onEditSave={(setId) => handleEditSave(ex.id, setId)}
            onEnterRemoveMode={() => { setRemoveModeExId(ex.id); setEditModeExId(null); }}
            onEnterEditMode={() => { setEditModeExId(ex.id); setRemoveModeExId(null); }}
            onExitMode={() => { setRemoveModeExId(null); setEditModeExId(null); }}
            adjustActive={loadMultiplier < 1.0 && !autoAdjustOverride}
            previousData={previousData}
            prExercises={prExercises}
            restConfig={{
              selectedSeconds: exerciseRestDurations[ex.id] ?? sessionRestDefault ?? undefined,
              onSelect: (secs) => {
                setExerciseRestDurations(prev => ({ ...prev, [ex.id]: secs }));
              },
              onCustom: () => {
                setCustomRestExerciseId(ex.id);
                setCustomRestVisible(true);
              },
            }}
            onKebab={() => setKebabMenuExId(ex.id)}
            onMoveUp={() => handleDirectOrder(ex.id, 'up')}
            onMoveDown={() => handleDirectOrder(ex.id, 'down')}
            canMoveUp={fullIdx > 0}
            canMoveDown={fullIdx < groupLen - 1}
            onHowTo={() => { setHowToExercise(swaps[ex.id]?.replacement ?? ex.name); setHowToVideoUrl((ex as any).videoUrl ?? ''); setHowToVisible(true); }}
            exerciseNote={notesByExercise[ex.id] ?? ''}
            onNoteSave={(note) => handleProgramNoteSave(ex.id, note)}
                      onNoteRemove={() => handleProgramNoteRemove(ex.id)}
            pendingEffortLogId={pendingEffort?.exerciseId === ex.id ? pendingEffort.logEntryId : null}
            onEffortSelect={handleEffortSelect}
            profileUnits={profileUnits}
            onFieldsChange={(newFields, scope) => handleFieldsChange(ex, newFields, scope)}
            dragHandle={<DragHandle gesture={gesture} />}
          />
          </View>
          );
        }}
        />

        {/* ── CONDITIONING SECTION (P2a: category=gpp, orange #FFA726) ──────── */}
        {exercises.filter(ex => ex.category === 'gpp').length > 0 && (
          <>
            <Text style={s.sectionLabel}>CONDITIONING</Text>
            <DragSection
              data={gppExercises}
              keyExtractor={(e) => e.id}
              onActiveChange={(a) => setScrollEnabled(!a)}
              onReorder={(from, to) => handleDragReorder(gppExercises[from].id, to)}
              renderItem={(ex, gi, gesture) => {
              const fullIdx = gi;
              const groupLen = gppExercises.length;
              return (
                <ExerciseCard
                  key={ex.id}
                  exercise={ex}
                  expanded={expanded.has(ex.id)}
                  loggedSets={loggedSets}
                  onToggle={() => handleToggleExpand(ex.id)}
                  onLog={handleLog} onUnlog={handleUnlog}
                  onAdjust={openAdjust}
                  onReportPain={openPainModal}
                  onAddSet={handleAddSet}
                  swap={swaps[ex.id]}
                  setValues={setValues}
                  onSetValueChange={handleSetValueChange}
                  effort={efforts[ex.id]}
                  onEffortChange={(v) => handleEffortChange(ex.id, v)}
                  inRemoveMode={removeModeExId === ex.id}
                  inEditMode={editModeExId === ex.id}
                  onRemoveSet={(setId) => handleRemoveSet(ex.id, setId)}
                  onEditSave={(setId) => handleEditSave(ex.id, setId)}
                  onEnterRemoveMode={() => { setRemoveModeExId(ex.id); setEditModeExId(null); }}
                  onEnterEditMode={() => { setEditModeExId(ex.id); setRemoveModeExId(null); }}
                  onExitMode={() => { setRemoveModeExId(null); setEditModeExId(null); }}
                  adjustActive={false}
                  previousData={previousData}
                  prExercises={prExercises}
                  restConfig={{
                    selectedSeconds: exerciseRestDurations[ex.id] ?? sessionRestDefault ?? REST_CONFIG['gpp'].default,
                    onSelect: (secs) => setExerciseRestDurations(prev => ({ ...prev, [ex.id]: secs })),
                    onCustom: () => { setCustomRestExerciseId(ex.id); setCustomRestVisible(true); },
                  }}
                  onKebab={() => setKebabMenuExId(ex.id)}
                  onMoveUp={() => handleDirectOrder(ex.id, 'up')}
                  onMoveDown={() => handleDirectOrder(ex.id, 'down')}
                  canMoveUp={fullIdx > 0}
                  canMoveDown={fullIdx < groupLen - 1}
                  onHowTo={() => { setHowToExercise(swaps[ex.id]?.replacement ?? ex.name); setHowToVideoUrl((ex as any).videoUrl ?? ''); setHowToVisible(true); }}
                  exerciseNote={notesByExercise[ex.id] ?? ''}
                  onNoteSave={(note) => handleProgramNoteSave(ex.id, note)}
                      onNoteRemove={() => handleProgramNoteRemove(ex.id)}
                  pendingEffortLogId={pendingEffort?.exerciseId === ex.id ? pendingEffort.logEntryId : null}
                  onEffortSelect={handleEffortSelect}
                  profileUnits={profileUnits}
                  onFieldsChange={(newFields, scope) => handleFieldsChange(ex, newFields, scope)}
                  dragHandle={<DragHandle gesture={gesture} />}
                />
              );
            }}
            />
          </>
        )}

        {/* ── COOLDOWN SECTION (C4: unified exercises array, category=cooldown) ── */}
        {exercises.filter(ex => ex.category === 'cooldown').length > 0 && (
          <>
            <Text style={s.sectionLabel}>COOLDOWN</Text>
            <DragSection
              data={cooldownExercises}
              keyExtractor={(e) => e.id}
              onActiveChange={(a) => setScrollEnabled(!a)}
              onReorder={(from, to) => handleDragReorder(cooldownExercises[from].id, to)}
              renderItem={(ex, gi, gesture) => {
              const fullIdx = gi;
              const groupLen = cooldownExercises.length;
              return (
              <ExerciseCard
                key={ex.id}
                exercise={ex}
                expanded={expanded.has(ex.id)}
                loggedSets={loggedSets}
                onToggle={() => handleToggleExpand(ex.id)}
                onLog={handleLog} onUnlog={handleUnlog}
                onAdjust={openAdjust}
                onReportPain={openPainModal}
                onAddSet={handleAddSet}
                swap={swaps[ex.id]}
                setValues={setValues}
                onSetValueChange={handleSetValueChange}
                effort={efforts[ex.id]}
                onEffortChange={(v) => handleEffortChange(ex.id, v)}
                inRemoveMode={removeModeExId === ex.id}
                inEditMode={editModeExId === ex.id}
                onRemoveSet={(setId) => handleRemoveSet(ex.id, setId)}
                onEditSave={(setId) => handleEditSave(ex.id, setId)}
                onEnterRemoveMode={() => { setRemoveModeExId(ex.id); setEditModeExId(null); }}
                onEnterEditMode={() => { setEditModeExId(ex.id); setRemoveModeExId(null); }}
                onExitMode={() => { setRemoveModeExId(null); setEditModeExId(null); }}
                adjustActive={false}
                previousData={previousData}
                prExercises={prExercises}
                restConfig={{
                  selectedSeconds: exerciseRestDurations[ex.id] ?? sessionRestDefault ?? REST_CONFIG['cooldown'].default,
                  onSelect: (secs) => setExerciseRestDurations(prev => ({ ...prev, [ex.id]: secs })),
                  onCustom: () => { setCustomRestExerciseId(ex.id); setCustomRestVisible(true); },
                }}
                onKebab={() => setKebabMenuExId(ex.id)}
                onMoveUp={() => handleDirectOrder(ex.id, 'up')}
                onMoveDown={() => handleDirectOrder(ex.id, 'down')}
                canMoveUp={fullIdx > 0}
                canMoveDown={fullIdx < groupLen - 1}
                onHowTo={() => { setHowToExercise(swaps[ex.id]?.replacement ?? ex.name); setHowToVideoUrl((ex as any).videoUrl ?? ''); setHowToVisible(true); }}
                exerciseNote={notesByExercise[ex.id] ?? ''}
                onNoteSave={(note) => handleProgramNoteSave(ex.id, note)}
                      onNoteRemove={() => handleProgramNoteRemove(ex.id)}
                pendingEffortLogId={pendingEffort?.exerciseId === ex.id ? pendingEffort.logEntryId : null}
                onEffortSelect={handleEffortSelect}
                profileUnits={profileUnits}
                onFieldsChange={(newFields, scope) => handleFieldsChange(ex, newFields, scope)}
                dragHandle={<DragHandle gesture={gesture} />}
              />
              );
            }}
            />
          </>
        )}

        {/* ── ADD EXERCISE BUTTON (program mode — below all exercise sections) ── */}
        <TouchableOpacity
          style={s.addExerciseBtn}
          onPress={() => {
            setPickerMode('add');
            setAdjustKey('');
            setAdjustName('');
            setModal(true);
          }}
          activeOpacity={0.7}
        >
          <MaterialCommunityIcons name="plus-circle-outline" size={15} color={COLORS.accent} />
          <Text style={s.addExerciseBtnText}>Add Exercise</Text>
        </TouchableOpacity>

        {/* ── SCAN WORKOUT PHOTO (program mode — logs a scanned workout into today) ── */}
        <TouchableOpacity
          style={s.addExerciseBtn}
          onPress={handleProgramImageScan}
          disabled={isUploadingImage}
          activeOpacity={0.7}
        >
          {isUploadingImage
            ? <ActivityIndicator size="small" color={COLORS.accent} />
            : <MaterialCommunityIcons name="camera-outline" size={15} color={COLORS.accent} />}
          <Text style={s.addExerciseBtnText}>
            {isUploadingImage ? 'Scanning image…' : 'Scan Workout Photo'}
          </Text>
        </TouchableOpacity>

        {/* ── PASTE WORKOUT TEXT (program mode — free, no image credits) ── */}
        <TouchableOpacity
          style={s.addExerciseBtn}
          onPress={() => setShowProgramPaste(true)}
          disabled={isParsingPaste}
          activeOpacity={0.7}
        >
          <MaterialCommunityIcons name="text-box-edit-outline" size={15} color={COLORS.accent} />
          <Text style={s.addExerciseBtnText}>Paste Workout Text</Text>
        </TouchableOpacity>

        {/* ── UPLOAD WORKOUT FILE (program mode — a coach file for today, or a
             full program; the import flow routes each to the right place) ── */}
        <TouchableOpacity
          style={s.addExerciseBtn}
          onPress={() => router.push({ pathname: '/import-document', params: { intent: 'today' } } as any)}
          activeOpacity={0.7}
        >
          <MaterialCommunityIcons name="file-upload-outline" size={15} color={COLORS.accent} />
          <Text style={s.addExerciseBtnText}>Upload Workout File</Text>
        </TouchableOpacity>

        {/* ── ASK COACH (program mode — beside the session actions, where an
             athlete already is when something needs adjusting mid-session) ── */}
        <AskCoachButton
          seedPrompt={
            `I'm partway through my ${sessionType} session (week ${week}). ` +
            `Exercises today: ${exercises.map(e => e.name).join(', ')}. ` +
            `Something isn't working — can you help me adjust it?`
          }
          triggerName="today_session_adjust"
          label="Ask Coach"
          size="md"
          style={{ alignSelf: 'stretch', justifyContent: 'center', marginTop: SPACING.sm }}
        />

        <View style={{ height: SPACING.xl }} />
        </>)}
      </ScrollView>

      {/* ── STICKY REST TIMER (between scroll and bottom bar) ── */}
      {renderRestTimerBar()}

      {/* ── FIXED BOTTOM BAR ── (hidden on the rest-day screen: there is no
          session to finish, and "0/42 sets" belongs to another day's preview) */}
      {!planLoadFailed && !restDayActive && (
      <View style={s.bottomBar}>
        <View style={s.bottomLeft}>
          <Text style={s.setsCount}>{loggedCount}/{totalSets}</Text>
          <Text style={s.setsLabel}>sets logged</Text>
          <View style={s.pctPill}>
            <Text style={s.pctText}>{Math.round(progressPct)}%</Text>
          </View>
        </View>
        <TouchableOpacity
          style={[s.finishBtn, (!canFinish || sessionFinished) && s.finishBtnDisabled]}
          onPress={canFinish && !sessionFinished ? handleFinish : undefined}
          activeOpacity={canFinish && !sessionFinished ? 0.85 : 1}
        >
          <Text style={[s.finishBtnText, (!canFinish || sessionFinished) && s.finishBtnTextDisabled]}>
            {sessionFinished ? 'SESSION COMPLETE ✓' : 'FINISH SESSION'}
          </Text>
          <MaterialCommunityIcons
            name="flag-checkered"
            size={16}
            color={canFinish ? COLORS.primary : COLORS.text.muted}
          />
        </TouchableOpacity>
      </View>
      )}

      {/* ── ADJUST / ADD EXERCISE MODAL (ExercisePicker) ── */}
      <ExercisePicker
        visible={modalVisible}
        onClose={() => setModal(false)}
        onSelect={(picked) => {
          if (pickerMode === 'tracker-add') {
            handleTrackerAddExerciseManual(picked);
          } else if (pickerMode === 'add') {
            handleAddExercise(picked);
          } else {
            handleConfirmSwap(picked);
          }
        }}
        originalExerciseName={pickerMode === 'swap' && adjustName ? extractExerciseName(adjustName) : undefined}
        title={pickerMode === 'tracker-add' || pickerMode === 'add' ? 'Add Exercise' : 'Swap Exercise'}
      />

      {/* ── PASTE WORKOUT TEXT MODAL (program mode — free) ── */}
      <Modal
        visible={showProgramPaste}
        animationType="slide"
        transparent
        onRequestClose={() => setShowProgramPaste(false)}
      >
        <KeyboardAvoidingView
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' }}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          {/* flexShrink keeps the sheet inside the space above the keyboard;
              the input scrolls internally instead of growing the sheet, so the
              Parse/Cancel buttons below always stay reachable on screen. */}
          <View style={{ backgroundColor: COLORS.surface, borderTopLeftRadius: RADIUS.xl, borderTopRightRadius: RADIUS.xl, padding: SPACING.lg, gap: SPACING.sm, flexShrink: 1 }}>
            <Text style={{ color: COLORS.text.primary, fontSize: FONTS.sizes.lg, fontWeight: FONTS.weights.bold }}>
              Paste Workout Text
            </Text>
            <Text style={{ color: COLORS.text.secondary, fontSize: FONTS.sizes.sm, lineHeight: 20 }}>
              Paste or type your workout below and we'll turn it into exercises for today — free.
            </Text>
            <ScrollView
              style={{ flexGrow: 0, flexShrink: 1 }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              <View style={{ backgroundColor: COLORS.primary, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: programPasteText.length > PROGRAM_PASTE_MAX_LEN ? RED : COLORS.border }}>
                <TextInput
                  style={{ minHeight: 140, maxHeight: 200, padding: SPACING.md, color: COLORS.text.primary, fontSize: FONTS.sizes.base, lineHeight: 22 }}
                  value={programPasteText}
                  onChangeText={setProgramPasteText}
                  placeholder={'Squat 3x5 @ 225 lbs'}
                  placeholderTextColor={COLORS.text.muted}
                  multiline
                  textAlignVertical="top"
                  autoCorrect={false}
                  autoCapitalize="sentences"
                />
              </View>
            </ScrollView>
            <Text style={{ textAlign: 'right', fontSize: FONTS.sizes.xs, color: programPasteText.length > PROGRAM_PASTE_MAX_LEN ? RED : COLORS.text.muted }}>
              {programPasteText.length} / {PROGRAM_PASTE_MAX_LEN}
            </Text>
            <View style={{ flexDirection: 'row', gap: SPACING.sm }}>
              <TouchableOpacity
                style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: SPACING.md, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border }}
                onPress={() => setShowProgramPaste(false)}
                disabled={isParsingPaste}
                activeOpacity={0.8}
              >
                <Text style={{ color: COLORS.text.secondary, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.semibold }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{ flex: 2, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, paddingVertical: SPACING.md, borderRadius: RADIUS.lg, backgroundColor: COLORS.accent }}
                onPress={handleProgramTextPaste}
                disabled={isParsingPaste}
                activeOpacity={0.85}
              >
                {isParsingPaste
                  ? <ActivityIndicator size="small" color="#000" />
                  : <MaterialCommunityIcons name="brain" size={16} color="#000" />}
                <Text style={{ color: '#000', fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold }}>
                  {isParsingPaste ? 'Parsing…' : 'Parse Workout'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* ── READINESS CHECK MODAL — suppressed while celebration is visible ── */}
      <ReadinessModal
        visible={showReadiness && !showSessionComplete}
        onSubmit={handleReadinessSubmit}
        onSkip={() => setShowReadiness(false)}
      />

      {/* ── PAIN REPORT MODAL ── */}
      <PainReportModal
        visible={showPainModal}
        exerciseName={painExerciseName}
        sessionType={sessionType}
        onClose={() => setShowPainModal(false)}
        onSubmit={handlePainSubmit}
      />

      {/* ── KEBAB MENU MODAL — Phase 2: 3-level sheet (main → subcat / adjust weight) ── */}
      {(() => {
        const kebabEx  = kebabMenuExId ? exercises.find(e => e.id === kebabMenuExId) : null;
        const kebabGroup = kebabEx ? displayGroupOf(kebabEx.category) : null;
        const kebabGroupList = kebabGroup ? exercises.filter(e => displayGroupOf(e.category) === kebabGroup) : [];
        const kebabGroupPos = kebabEx ? kebabGroupList.findIndex(e => e.id === kebabEx.id) : -1;
        const canMoveUp   = kebabGroupPos > 0;
        const canMoveDown = kebabGroupPos >= 0 && kebabGroupPos < kebabGroupList.length - 1;

        const TOP_CATS = [
          { key: 'warmup',   label: 'Warm-up',   icon: 'run' },
          { key: 'main',     label: 'Exercises', icon: 'weight-lifter' },
          { key: 'cooldown', label: 'Cooldown',  icon: 'meditation' },
        ] as const;
        const SUB_CATS = [
          { key: 'main',         label: 'Main Lift',         icon: 'weight-lifter' },
          { key: 'supplemental', label: 'Supplemental',      icon: 'dumbbell' },
          { key: 'accessory',    label: 'Accessory',         icon: 'arm-flex-outline' },
          { key: 'prehab',       label: 'Injury Prevention', icon: 'shield-check-outline' },
        ] as const;

        const getTopLevel = (cat: string) =>
          cat === 'warmup' ? 'warmup' : cat === 'cooldown' ? 'cooldown' : 'main';
        const getSubCat = (cat: string) =>
          (cat === 'primary' || cat === 'speed') ? 'main' : cat;

        const currentTop = kebabEx ? getTopLevel(kebabEx.category) : 'main';
        const currentSub = kebabEx ? getSubCat(kebabEx.category) : 'main';
        const displayName = kebabEx ? (swaps[kebabEx.id]?.replacement ?? kebabEx.name) : '';

        // Shared back arrow for sub-sheets
        const BackRow = ({ onBack, title }: { onBack: () => void; title: string }) => (
          <View style={{ paddingHorizontal: 22, paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <TouchableOpacity onPress={onBack} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
              <MaterialCommunityIcons name="arrow-left" size={20} color={COLORS.text.secondary} />
            </TouchableOpacity>
            <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text.primary, flex: 1 }}>{title}</Text>
          </View>
        );

        const sheetContent = () => {
          // ── Level 3B: REMOVE CONFIRMATION ─────────────────────────────────────────
          if (showRemoveConfirm && kebabEx) {
            const name = swaps[kebabEx.id]?.replacement ?? kebabEx.name;
            return (
              <>
                <BackRow onBack={() => setShowRemoveConfirm(false)} title="Remove Exercise?" />
                <View style={{ paddingHorizontal: 22, paddingTop: 20, paddingBottom: 8 }}>
                  <MaterialCommunityIcons name="delete-alert-outline" size={36} color={RED} style={{ alignSelf: 'center', marginBottom: 12 }} />
                  <Text style={{ fontSize: 15, color: COLORS.text.primary, textAlign: 'center', marginBottom: 6, fontWeight: '600' }}>
                    {name}
                  </Text>
                  <Text style={{ fontSize: 13, color: COLORS.text.secondary, textAlign: 'center', marginBottom: 24, lineHeight: 20 }}>
                    This will remove the exercise from today&apos;s session and all future sessions of this type.
                  </Text>
                  <TouchableOpacity
                    style={{ paddingVertical: 14, backgroundColor: RED, borderRadius: 12, alignItems: 'center', marginBottom: 10 }}
                    onPress={handleKebabRemoveConfirmed}
                    disabled={kebabSaving}
                    activeOpacity={0.85}
                  >
                    {kebabSaving
                      ? <ActivityIndicator size="small" color="#fff" />
                      : <Text style={{ fontSize: 15, fontWeight: '700', color: '#fff' }}>Remove Exercise</Text>
                    }
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={{ paddingVertical: 14, backgroundColor: '#141416', borderRadius: 12, alignItems: 'center', borderWidth: 1, borderColor: COLORS.border }}
                    onPress={() => setShowRemoveConfirm(false)}
                    activeOpacity={0.7}
                  >
                    <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text.muted }}>Cancel</Text>
                  </TouchableOpacity>
                </View>
              </>
            );
          }

          // ── Level 3A: ADJUST WEIGHT ──────────────────────────────────────────────
          if (showAdjustSheet && kebabEx) {
            return (
              <>
                <BackRow onBack={() => setShowAdjustSheet(false)} title="Adjust Weights" />
                <View style={{ paddingHorizontal: 22, paddingTop: 14 }}>
                  {/* Quick fill-all */}
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 18, backgroundColor: '#141416', borderRadius: 12, padding: 12 }}>
                    <Text style={{ fontSize: 13, color: COLORS.text.secondary, flex: 1 }}>Fill all sets:</Text>
                    <TextInput
                      style={{ width: 90, height: 38, backgroundColor: COLORS.primary, borderRadius: 8, borderWidth: 1, borderColor: COLORS.border, textAlign: 'center', color: COLORS.text.primary, fontSize: 15, fontWeight: '700' }}
                      value={adjustFillAll}
                      onChangeText={(v) => {
                        setAdjustFillAll(v);
                        if (v) {
                          const updated: Record<string, string> = {};
                          kebabEx.sets.forEach(s => { updated[s.id] = v; });
                          setAdjustDraftWeights(updated);
                        }
                      }}
                      keyboardType="numeric"
                      placeholder="lbs"
                      placeholderTextColor={COLORS.text.muted}
                      returnKeyType="done"
                    />
                  </View>
                  {/* Per-set rows */}
                  {kebabEx.sets.map((s, i) => {
                    const tag = s.type === 'warmup' ? 'WU' : s.type === 'ramp' ? 'RM' : `Set ${i + 1}`;
                    const isLogged = loggedSets.has(s.id);
                    return (
                      <View key={s.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, borderBottomWidth: i < kebabEx.sets.length - 1 ? 1 : 0, borderBottomColor: COLORS.border + '40' }}>
                        <Text style={{ fontSize: 13, color: isLogged ? TEAL : COLORS.text.muted, width: 52, fontWeight: '600' }}>{tag}{isLogged ? ' ✓' : ''}</Text>
                        <View style={{ flex: 1 }}>
                          <TextInput
                            style={[{ height: 40, backgroundColor: COLORS.primary, borderRadius: 8, borderWidth: 1, borderColor: isLogged ? TEAL + '40' : COLORS.border, textAlign: 'center', color: isLogged ? TEAL : COLORS.text.primary, fontSize: 15, fontWeight: '600' }]}
                            value={adjustDraftWeights[s.id] ?? ''}
                            onChangeText={(v) => setAdjustDraftWeights(prev => ({ ...prev, [s.id]: v }))}
                            keyboardType="numeric"
                            placeholder="lbs"
                            placeholderTextColor={COLORS.text.muted}
                            editable={!isLogged}
                            returnKeyType="done"
                          />
                        </View>
                      </View>
                    );
                  })}
                  {/* Apply button */}
                  <TouchableOpacity
                    style={{ marginTop: 18, paddingVertical: 14, backgroundColor: COLORS.accent, borderRadius: 12, alignItems: 'center' }}
                    onPress={handleKebabAdjustApply}
                    activeOpacity={0.85}
                  >
                    <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.primary, letterSpacing: 0.5 }}>Apply Weights</Text>
                  </TouchableOpacity>
                </View>
              </>
            );
          }

          // ── Level 2: SUB-CATEGORY (exercises) ───────────────────────────────────
          if (showSubCatSheet) {
            return (
              <>
                <BackRow onBack={() => setShowSubCatSheet(false)} title="Exercise Category" />
                <View style={{ paddingHorizontal: 22, paddingTop: 12 }}>
                  {SUB_CATS.map((cat, idx) => {
                    const isCurr = cat.key === currentSub;
                    return (
                      <TouchableOpacity
                        key={cat.key}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14, borderBottomWidth: idx < SUB_CATS.length - 1 ? 1 : 0, borderBottomColor: COLORS.border + '50' }}
                        onPress={() => { handleKebabCategory(cat.key); setShowSubCatSheet(false); }}
                        disabled={kebabSaving}
                        activeOpacity={0.7}
                      >
                        <MaterialCommunityIcons name={cat.icon as any} size={18} color={isCurr ? COLORS.accent : COLORS.text.secondary} />
                        <Text style={{ fontSize: 15, color: isCurr ? COLORS.accent : COLORS.text.primary, flex: 1, fontWeight: isCurr ? '700' : '400' as any }}>{cat.label}</Text>
                        {isCurr && <MaterialCommunityIcons name="check" size={16} color={COLORS.accent} />}
                        {kebabSaving && <ActivityIndicator size="small" color={COLORS.accent} />}
                      </TouchableOpacity>
                    );
                  })}
                </View>
                <TouchableOpacity style={{ marginHorizontal: 22, marginTop: 16, paddingVertical: 14, alignItems: 'center', backgroundColor: '#141416', borderRadius: 12, borderWidth: 1, borderColor: COLORS.border }} onPress={() => { setShowSubCatSheet(false); setKebabMenuExId(null); }} activeOpacity={0.7}>
                  <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text.muted }}>Cancel</Text>
                </TouchableOpacity>
              </>
            );
          }

          // ── Level 1: MAIN SHEET ──────────────────────────────────────────────────
          return (
            <>
              {/* Exercise title */}
              {kebabEx && (
                <View style={{ paddingHorizontal: 22, paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
                  <Text style={{ fontSize: 10, color: COLORS.text.muted, fontWeight: '700', letterSpacing: 1.2, marginBottom: 4 }}>EDITING</Text>
                  <Text style={{ fontSize: 17, fontWeight: '700', color: COLORS.text.primary }} numberOfLines={1}>{displayName}</Text>
                </View>
              )}

              {/* REORDER */}
              <View style={{ paddingHorizontal: 22, paddingTop: 18 }}>
                <Text style={{ fontSize: 10, fontWeight: '700', color: COLORS.text.muted, letterSpacing: 1.5, marginBottom: 10 }}>REORDER</Text>
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  {(['up', 'down'] as const).map(dir => {
                    const enabled = dir === 'up' ? canMoveUp : canMoveDown;
                    return (
                      <TouchableOpacity
                        key={dir}
                        style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 13, backgroundColor: enabled ? '#1E1E22' : '#141416', borderRadius: 12, borderWidth: 1, borderColor: enabled ? COLORS.border : COLORS.border + '40', opacity: enabled ? 1 : 0.4 }}
                        onPress={() => enabled && handleKebabOrder(dir)}
                        disabled={!enabled || kebabSaving}
                        activeOpacity={0.7}
                      >
                        <MaterialCommunityIcons name={dir === 'up' ? 'arrow-up' : 'arrow-down'} size={16} color={enabled ? COLORS.text.primary : COLORS.text.muted} />
                        <Text style={{ fontSize: 13, fontWeight: '600', color: enabled ? COLORS.text.primary : COLORS.text.muted }}>{dir === 'up' ? 'Move Up' : 'Move Down'}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>

              {/* CHANGE CATEGORY */}
              <View style={{ paddingHorizontal: 22, paddingTop: 18 }}>
                <Text style={{ fontSize: 10, fontWeight: '700', color: COLORS.text.muted, letterSpacing: 1.5, marginBottom: 6 }}>CHANGE CATEGORY</Text>
                {TOP_CATS.map((cat, catIdx) => {
                  const isCurr = cat.key === currentTop;
                  const showChevron = cat.key === 'main';
                  const subLabel = isCurr && cat.key === 'main' ? ` — ${SUB_CATS.find(s => s.key === currentSub)?.label ?? ''}` : '';
                  return (
                    <TouchableOpacity
                      key={cat.key}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14, borderBottomWidth: catIdx < TOP_CATS.length - 1 ? 1 : 0, borderBottomColor: COLORS.border + '50' }}
                      onPress={() => cat.key === 'main' ? setShowSubCatSheet(true) : handleKebabCategory(cat.key)}
                      disabled={kebabSaving}
                      activeOpacity={0.7}
                    >
                      <MaterialCommunityIcons name={cat.icon as any} size={18} color={isCurr ? COLORS.accent : COLORS.text.secondary} />
                      <Text style={{ fontSize: 15, color: isCurr ? COLORS.accent : COLORS.text.primary, flex: 1, fontWeight: isCurr ? '700' : '400' as any }}>{cat.label}{subLabel}</Text>
                      {isCurr && !showChevron && <MaterialCommunityIcons name="check" size={16} color={COLORS.accent} />}
                      {showChevron && <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />}
                      {kebabSaving && <ActivityIndicator size="small" color={COLORS.accent} />}
                    </TouchableOpacity>
                  );
                })}
              </View>

              {/* ACTIONS — Phase 2 */}
              <View style={{ paddingHorizontal: 22, paddingTop: 18 }}>
                <Text style={{ fontSize: 10, fontWeight: '700', color: COLORS.text.muted, letterSpacing: 1.5, marginBottom: 6 }}>ACTIONS</Text>

                {/* Timer — testing note Dec 18: stopwatch/countdown from the kebab */}
                <TouchableOpacity
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border + '50' }}
                  onPress={() => { setKebabTimerExId(kebabMenuExId); setKebabMenuExId(null); }}
                  activeOpacity={0.7}
                >
                  <MaterialCommunityIcons name="timer-outline" size={18} color={COLORS.text.secondary} />
                  <Text style={{ fontSize: 15, color: COLORS.text.primary, flex: 1 }}>Timer</Text>
                  <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />
                </TouchableOpacity>

                {/* Swap */}
                <TouchableOpacity
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border + '50' }}
                  onPress={handleKebabSwap}
                  activeOpacity={0.7}
                >
                  <MaterialCommunityIcons name="swap-horizontal" size={18} color={COLORS.text.secondary} />
                  <Text style={{ fontSize: 15, color: COLORS.text.primary, flex: 1 }}>Swap Exercise</Text>
                  <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />
                </TouchableOpacity>

                {/* Adjust Weight */}
                <TouchableOpacity
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border + '50' }}
                  onPress={handleKebabAdjustOpen}
                  activeOpacity={0.7}
                >
                  <MaterialCommunityIcons name="tune-vertical" size={18} color={COLORS.text.secondary} />
                  <Text style={{ fontSize: 15, color: COLORS.text.primary, flex: 1 }}>Adjust Weights</Text>
                  <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />
                </TouchableOpacity>

                {/* Report Pain */}
                <TouchableOpacity
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border + '50' }}
                  onPress={handleKebabPain}
                  activeOpacity={0.7}
                >
                  <MaterialCommunityIcons name="alert-circle-outline" size={18} color={RED} />
                  <Text style={{ fontSize: 15, color: RED, flex: 1 }}>Report Pain</Text>
                </TouchableOpacity>

                {/* Remove Exercise */}
                <TouchableOpacity
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14 }}
                  onPress={handleKebabRemove}
                  disabled={kebabSaving}
                  activeOpacity={0.7}
                >
                  <MaterialCommunityIcons name="delete-outline" size={18} color={RED} />
                  <Text style={{ fontSize: 15, color: RED, flex: 1 }}>Remove Exercise</Text>
                  {kebabSaving && <ActivityIndicator size="small" color={RED} />}
                </TouchableOpacity>
              </View>

              {/* Cancel */}
              <TouchableOpacity
                style={{ marginHorizontal: 22, marginTop: 16, paddingVertical: 14, alignItems: 'center', backgroundColor: '#141416', borderRadius: 12, borderWidth: 1, borderColor: COLORS.border }}
                onPress={() => setKebabMenuExId(null)}
                disabled={kebabSaving}
                activeOpacity={0.7}
              >
                <Text style={{ fontSize: 15, fontWeight: '600', color: COLORS.text.muted }}>Cancel</Text>
              </TouchableOpacity>
            </>
          );
        };

        return (
          <Modal
            visible={kebabMenuExId !== null}
            transparent
            animationType="slide"
            onRequestClose={() => setKebabMenuExId(null)}
          >
            <Pressable
              style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.65)' }}
              onPress={() => {
                if (!kebabSaving) {
                  if (showAdjustSheet) { setShowAdjustSheet(false); return; }
                  if (showSubCatSheet) { setShowSubCatSheet(false); return; }
                  if (showRemoveConfirm) { setShowRemoveConfirm(false); return; }
                  setKebabMenuExId(null);
                }
              }}
            >
              <View style={{ flex: 1 }} />
              <Pressable onPress={() => {}} style={{ backgroundColor: COLORS.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingBottom: 34, maxHeight: '92%' }}>
                {/* Handle */}
                <View style={{ alignItems: 'center', paddingTop: 14, paddingBottom: 10 }}>
                  <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: COLORS.border }} />
                </View>
                <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
                  {sheetContent()}
                  <View style={{ height: 8 }} />
                </ScrollView>
              </Pressable>
            </Pressable>
          </Modal>
        );
      })()}

      {/* ── KEBAB TIMER — three-dots → Timer (testing note Dec 18) ──
          Opens the same stopwatch/countdown as a timed set's timer button.
          For a timed exercise, "Log" writes the measured time into the first
          un-logged set; for everything else it is a free-standing timer. */}
      {(() => {
        const tEx = kebabTimerExId ? exercises.find(e => e.id === kebabTimerExId) : null;
        const tField = tEx?.fields?.find(f => f.type === 'time');
        const firstOpenTimedSet = (tEx && tField) ? tEx.sets.find(st => !loggedSets.has(st.id)) : null;
        return (
          <ExerciseTimer
            visible={kebabTimerExId !== null}
            exerciseName={tEx ? (swaps[tEx.id]?.replacement ?? tEx.name) : undefined}
            useLabel={tField && firstOpenTimedSet ? undefined : 'Done'}
            onClose={() => setKebabTimerExId(null)}
            onUse={(seconds) => {
              if (tField && firstOpenTimedSet) {
                const v = tField.unit === 'min'
                  ? String(Math.round((seconds / 60) * 10) / 10)
                  : String(seconds);
                handleSetValueChange(firstOpenTimedSet.id, 'timeElapsed', v);
              }
              setKebabTimerExId(null);
            }}
          />
        );
      })()}

      {/* Timer modals are shared with tracker mode — see renderTimerModals. */}
      {renderTimerModals(exercises)}

      {/* ── PHASE 5: HOW-TO MODAL (YouTube WebView + in-app browser fallback) ── */}
      <HowToModal
        visible={howToVisible}
        exercise={howToExercise}
        videoUrl={howToVideoUrl}
        onClose={() => setHowToVisible(false)}
      />

      {/* ── Part 3B: PR CELEBRATION OVERLAY ── */}
      {prCelebration && (prCelebration.prType === 'conditioning' || (prCelebration.weight > 0 && prCelebration.reps > 0)) && (
        <Modal transparent visible animationType="fade" onRequestClose={() => setPrCelebration(null)}>
          <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.92)', justifyContent: 'center', alignItems: 'center', padding: 24 }}>
            {/* Particle confetti — gold for strength, orange for conditioning */}
            {prParticles.map((p, i) => (
              <Animated.View
                key={i}
                style={{
                  position: 'absolute',
                  left: p.x,
                  top: 0,
                  width: p.size,
                  height: p.size,
                  borderRadius: p.size / 2,
                  backgroundColor: prCelebration.prType === 'conditioning'
                    ? (i % 3 === 0 ? '#FFA726' : i % 3 === 1 ? '#FFB74D' : '#FF8F00')
                    : (i % 3 === 0 ? '#C9A84C' : i % 3 === 1 ? '#E8C868' : '#FFD700'),
                  opacity: p.animOpacity,
                  transform: [{ translateY: p.animY }],
                }}
              />
            ))}

            {prCelebration.prType === 'conditioning' ? (
              /* ── Conditioning PR content ── */
              <>
                <Text style={{ fontSize: 12, color: '#FFA726', letterSpacing: 3, marginBottom: 8, fontWeight: '700' }}>NEW PERSONAL RECORD</Text>
                <Text style={{ fontSize: 32, fontWeight: '800', color: '#E8E8E6', marginBottom: 4, textAlign: 'center' }}>{prCelebration.exercise}</Text>
                <Text style={{ fontSize: 52, fontWeight: '800', color: '#FFA726', lineHeight: 60 }}>{prCelebration.condValue?.toFixed(1)}</Text>
                <Text style={{ fontSize: 16, color: '#888', marginBottom: 20 }}>
                  {prCelebration.condUnit}
                  {' · '}
                  {prCelebration.condMetric === 'time'     ? 'fastest time'   :
                   prCelebration.condMetric === 'distance' ? 'best distance'  : 'heaviest load'}
                </Text>
                <View style={{ width: '100%', backgroundColor: '#111114', borderRadius: 16, padding: 20, gap: 8 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 14, color: '#E8E8E6' }}>Previous Best</Text>
                    <Text style={{ fontSize: 16, fontWeight: '700', color: '#888' }}>{prCelebration.condPreviousBest?.toFixed(1)} {prCelebration.condUnit}</Text>
                  </View>
                  <View style={{ height: 1, backgroundColor: '#1E1E22' }} />
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 14, color: '#E8E8E6' }}>Improvement</Text>
                    <Text style={{ fontSize: 16, fontWeight: '700', color: '#4DCEA6' }}>
                      {prCelebration.condMetric === 'time' ? '−' : '+'}{prCelebration.condImprovement} {prCelebration.condUnit}
                    </Text>
                  </View>
                </View>
              </>
            ) : (
              /* ── Strength PR content ── */
              <>
                <Text style={{ fontSize: 12, color: COLORS.accent, letterSpacing: 3, marginBottom: 8, fontWeight: '700' }}>NEW PERSONAL RECORD</Text>
                <Text style={{ fontSize: 32, fontWeight: '800', color: '#E8E8E6', marginBottom: 4, textAlign: 'center' }}>{prCelebration.exercise}</Text>
                <Text style={{ fontSize: 52, fontWeight: '800', color: COLORS.accent, lineHeight: 60 }}>{prCelebration.weight}</Text>
                <Text style={{ fontSize: 16, color: '#888', marginBottom: 20 }}>
                  {prCelebration.weightUnit === 'kg' ? 'kg' : 'lbs'} × {prCelebration.reps} reps
                </Text>
                <View style={{ width: '100%', backgroundColor: '#111114', borderRadius: 16, padding: 20, gap: 8 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 14, color: '#E8E8E6' }}>Est. Max</Text>
                    <Text style={{ fontSize: 16, fontWeight: '700', color: COLORS.accent }}>{prCelebration.e1rm} lbs</Text>
                  </View>
                  <View style={{ height: 1, backgroundColor: '#1E1E22' }} />
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ fontSize: 14, color: '#E8E8E6' }}>Improvement</Text>
                    <Text style={{ fontSize: 16, fontWeight: '700', color: '#4DCEA6' }}>+{prCelebration.e1rm - prCelebration.previousBest} lbs</Text>
                  </View>
                </View>
              </>
            )}

            <View style={{ flexDirection: 'row', gap: 12, marginTop: 20, width: '100%' }}>
              <TouchableOpacity
                style={{ flex: 1, backgroundColor: prCelebration.prType === 'conditioning' ? '#FFA726' : COLORS.accent, borderRadius: 12, paddingVertical: 14, alignItems: 'center' }}
                onPress={() => sharePRCard(prCelebration)}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: '#0A0A0C' }}>SHARE</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{ flex: 1, borderWidth: 1, borderColor: '#444', borderRadius: 12, paddingVertical: 14, alignItems: 'center' }}
                onPress={() => setPrCelebration(null)}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: '#E8E8E6' }}>DISMISS</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity style={{ marginTop: 12 }} onPress={() => { setPrCelebration(null); (router as any).push('/leaderboard'); }}>
              <Text style={{ fontSize: 12, color: '#888', textAlign: 'center' }}>Challenge a friend — <Text style={{ color: COLORS.accent }}>invite them to your group</Text></Text>
            </TouchableOpacity>
          </View>
        </Modal>
      )}

      {/* Session-complete overlay is shared with tracker mode. */}
      {renderSessionCompleteOverlay()}

      {/* ── Part 3C: Hidden PR share card — P4: handles conditioning PRs too ── */}
      <View style={{ height: 0, overflow: 'hidden' }}>
        <View ref={prCardRef} collapsable={false} style={{ width: 360, height: 640, backgroundColor: '#0A0A0C', padding: 40, justifyContent: 'center', alignItems: 'center' }}>
          <Text style={{ fontSize: 12, color: COLORS.accent, letterSpacing: 3, marginBottom: 20, fontWeight: '700' }}>THE PROGRAM</Text>
          <Text style={{ fontSize: 14, color: prCelebration?.prType === 'conditioning' ? '#FFA726' : COLORS.accent, letterSpacing: 2, marginBottom: 8, fontWeight: '700' }}>NEW PERSONAL RECORD</Text>
          <Text style={{ fontSize: 28, fontWeight: '800', color: '#E8E8E6', marginBottom: 4 }}>{prCelebration?.exercise || '—'}</Text>
          {prCelebration?.prType === 'conditioning' ? (
            <>
              <Text style={{ fontSize: 56, fontWeight: '800', color: '#FFA726' }}>{prCelebration.condValue?.toFixed(1)}</Text>
              <Text style={{ fontSize: 16, color: '#888' }}>{prCelebration.condUnit} · {prCelebration.condMetric === 'time' ? 'fastest time' : prCelebration.condMetric === 'distance' ? 'best distance' : 'heaviest load'}</Text>
              <View style={{ height: 1, backgroundColor: '#1E1E22', width: '100%', marginVertical: 20 }} />
              <Text style={{ fontSize: 16, color: '#E8E8E6' }}>Best: {prCelebration.condPreviousBest?.toFixed(1)} → {prCelebration.condValue?.toFixed(1)} {prCelebration.condUnit}</Text>
              <Text style={{ fontSize: 14, color: '#4DCEA6', marginTop: 4 }}>{prCelebration.condMetric === 'time' ? '−' : '+'}{prCelebration.condImprovement} {prCelebration.condUnit} improvement</Text>
            </>
          ) : (
            <>
              <Text style={{ fontSize: 56, fontWeight: '800', color: COLORS.accent }}>{prCelebration?.weight || 0}</Text>
              <Text style={{ fontSize: 16, color: '#888' }}>{prCelebration?.weightUnit === 'kg' ? 'kg' : 'lbs'} × {prCelebration?.reps || 0} reps</Text>
              <View style={{ height: 1, backgroundColor: '#1E1E22', width: '100%', marginVertical: 20 }} />
              <Text style={{ fontSize: 16, color: '#E8E8E6' }}>Est. Max: {prCelebration?.e1rm || 0} lbs</Text>
              {prCelebration && <Text style={{ fontSize: 14, color: '#4DCEA6', marginTop: 4 }}>+{prCelebration.e1rm - prCelebration.previousBest} lbs improvement</Text>}
            </>
          )}
          <Text style={{ fontSize: 11, color: '#444', marginTop: 40 }}>Coached by The Program · theprogramapp.com</Text>
        </View>
      </View>

      {/* ── Part 3D: Hidden Session share card (BUG 3) ── */}
      <View style={{ height: 0, overflow: 'hidden' }}>
        <View ref={sessionCardRef} collapsable={false} style={{ width: 360, height: 640, backgroundColor: '#0A0A0C', padding: 40, justifyContent: 'center', alignItems: 'center' }}>
          <Text style={{ fontSize: 12, color: COLORS.accent, letterSpacing: 3, marginBottom: 20, fontWeight: '700' }}>THE PROGRAM</Text>
          <Text style={{ fontSize: 14, color: COLORS.accent, letterSpacing: 2, marginBottom: 8, fontWeight: '700' }}>SESSION COMPLETE</Text>
          <Text style={{ fontSize: 28, fontWeight: '800', color: '#E8E8E6', marginBottom: 4 }}>{sessionStats?.sessionType ? sessionDisplayLabel(sessionStats.sessionType, planSessionTypes) : 'Training'}</Text>
          <View style={{ flexDirection: 'row', gap: 24, marginTop: 20 }}>
            <View style={{ alignItems: 'center' }}>
              <Text style={{ fontSize: 32, fontWeight: '800', color: '#E8E8E6' }}>{sessionStats?.sets || 0}</Text>
              <Text style={{ fontSize: 11, color: '#555' }}>SETS</Text>
            </View>
            <View style={{ alignItems: 'center' }}>
              <Text style={{ fontSize: 32, fontWeight: '800', color: '#E8E8E6' }}>{sessionStats?.volume > 0 ? `${(sessionStats.volume / 1000).toFixed(1)}k` : '0'}</Text>
              <Text style={{ fontSize: 11, color: '#555' }}>VOLUME</Text>
            </View>
          </View>
          <Text style={{ fontSize: 11, color: '#444', marginTop: 40 }}>Coached by The Program · theprogramapp.com</Text>
        </View>
      </View>

    </SafeAreaView>
  );
}

// ── Main Styles ───────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  safe:         { flex: 1, backgroundColor: COLORS.background },
  loading:      { flex: 1, backgroundColor: COLORS.background, justifyContent: 'center', alignItems: 'center' },
  scroll:       { flex: 1 },
  scrollContent:{ paddingBottom: SPACING.xl },

  // Progress bar
  progressTrack:{ height: 3, backgroundColor: COLORS.surfaceHighlight, width: '100%' },
  progressFill: { height: 3, backgroundColor: COLORS.accent },

  // Session header
  sessionHeader:{ paddingHorizontal: SPACING.lg, paddingTop: SPACING.lg, paddingBottom: SPACING.sm },
  contextLine:  { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.accent, letterSpacing: 2, marginBottom: SPACING.xs },
  sessionTitle: { fontSize: 26, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, lineHeight: 32, marginBottom: SPACING.xs },
  sessionObj:   { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, lineHeight: 20 },

  // Compact readiness strip
  readinessStrip:      { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs, marginHorizontal: SPACING.lg, marginTop: SPACING.sm, marginBottom: SPACING.xs },
  readinessStripStatus:{ fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, letterSpacing: 1 },
  readinessStripScore: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold },

  // Injury banners
  injuryBanner:     { flexDirection: 'row', alignItems: 'center', backgroundColor: '#8B2222', borderRadius: RADIUS.md, padding: SPACING.md, marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, gap: SPACING.sm },
  injuryBannerText: { color: '#FFF', fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, flex: 1, lineHeight: 18 },

  // Readiness & pain banners
  readinessBanner:    { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, backgroundColor: COLORS.accent + '18', borderRadius: RADIUS.md, padding: SPACING.md, borderLeftWidth: 3, borderLeftColor: COLORS.accent, borderWidth: 1, borderColor: COLORS.accent + '30' },
  readinessBannerText:{ fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold, lineHeight: 17 },
  overrideBtnWrap:    { backgroundColor: COLORS.primary, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.sm, paddingHorizontal: 8, paddingVertical: 4 },
  overrideBtnText:    { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.secondary, letterSpacing: 0.5 },
  painAlertBanner:    { flexDirection: 'row', alignItems: 'flex-start', gap: SPACING.sm, marginHorizontal: SPACING.lg, marginBottom: SPACING.sm, backgroundColor: '#EF535022', borderRadius: RADIUS.md, padding: SPACING.md, borderLeftWidth: 3, borderLeftColor: '#EF5350' },
  painAlertText:      { flex: 1, fontSize: FONTS.sizes.sm, color: '#EF5350', fontWeight: FONTS.weights.semibold, lineHeight: 18 },

  // Slim italic coach note (replaced old coachCard)
  coachNote:     { marginHorizontal: SPACING.lg, marginTop: SPACING.sm, marginBottom: SPACING.md, paddingVertical: SPACING.sm, paddingHorizontal: SPACING.md, borderLeftWidth: 2, borderLeftColor: COLORS.accent + '70' },
  coachNoteText: { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, fontStyle: 'italic', lineHeight: 20 },
  extraLoggedRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginHorizontal: SPACING.lg, marginBottom: SPACING.md, paddingHorizontal: SPACING.md, paddingVertical: 8, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.accent + '30', backgroundColor: COLORS.accent + '0A' },
  extraLoggedText: { flex: 1, fontSize: FONTS.sizes.xs, fontWeight: '600', color: COLORS.text.secondary },

  // AI Program panel (visible when annual plan exists)
  aiPanel:        { marginHorizontal: SPACING.lg, marginBottom: SPACING.md, backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.accentBlue + '50', borderLeftWidth: 3, borderLeftColor: COLORS.accentBlue, overflow: 'hidden' },
  aiPanelHeader:  { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs, padding: SPACING.md, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  aiPanelTitle:   { flex: 1, fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.accentBlue, letterSpacing: 1 },
  aiPanelBadge:   { backgroundColor: COLORS.accentBlue + '25', paddingHorizontal: SPACING.sm, paddingVertical: 2, borderRadius: RADIUS.sm },
  aiPanelBadgeText: { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.accentBlue, letterSpacing: 0.8 },
  aiCoachNote:    { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, paddingHorizontal: SPACING.md, paddingVertical: SPACING.sm, fontStyle: 'italic', borderBottomWidth: 1, borderBottomColor: COLORS.border },
  aiExRow:        { padding: SPACING.md },
  aiExRowBorder:  { borderBottomWidth: 1, borderBottomColor: COLORS.border },
  aiExTop:        { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 3 },
  aiExName:       { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.bold, color: COLORS.text.primary },
  aiExPrescription: { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold },
  aiExCategory:   { fontSize: 9, color: COLORS.text.muted, fontWeight: FONTS.weights.heavy, letterSpacing: 1, marginBottom: SPACING.sm },
  aiSetBadges:    { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.xs, marginBottom: SPACING.xs },
  aiSetBadge:     { backgroundColor: COLORS.background, borderRadius: RADIUS.sm, paddingHorizontal: SPACING.sm, paddingVertical: 3, borderWidth: 1, borderColor: COLORS.border },
  aiSetBadgeWork: { backgroundColor: COLORS.accent + '15', borderColor: COLORS.accent + '50' },
  aiSetBadgeText: { fontSize: 10, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold },
  aiSetBadgeWorkText: { color: COLORS.accent },
  aiExCues:       { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontStyle: 'italic' },

  // Warm-up section
  warmupBar:      { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginHorizontal: SPACING.lg, marginBottom: 0, backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border, paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md },
  warmupBarLeft:  { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, flex: 1 },
  warmupBarRight: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  warmupBarTitle: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.secondary },
  warmupDurationBadge: { backgroundColor: COLORS.surfaceHighlight, paddingHorizontal: 8, paddingVertical: 3, borderRadius: RADIUS.full },
  warmupDurationText:  { fontSize: 10, color: COLORS.text.muted, fontWeight: FONTS.weights.heavy },
  warmupContent:  { marginHorizontal: SPACING.lg, backgroundColor: COLORS.surface, borderBottomLeftRadius: RADIUS.lg, borderBottomRightRadius: RADIUS.lg, borderWidth: 1, borderTopWidth: 0, borderColor: COLORS.border, paddingHorizontal: SPACING.lg, paddingBottom: SPACING.lg, marginBottom: SPACING.sm },
  warmupStep:     { flexDirection: 'row', alignItems: 'flex-start', gap: SPACING.md, paddingTop: SPACING.md },
  warmupStepNum:  { width: 24, height: 24, borderRadius: 12, backgroundColor: COLORS.surfaceHighlight, justifyContent: 'center', alignItems: 'center', marginTop: 1 },
  warmupStepNumText: { fontSize: 11, fontWeight: FONTS.weights.heavy, color: COLORS.accent },
  warmupStepInfo: { flex: 1 },
  warmupStepTop:  { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 },
  warmupStepName: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.primary, flex: 1 },
  warmupStepSets: { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.heavy },
  warmupStepNote: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, lineHeight: 16 },
  warmupInjuryBadge: { width: 16, height: 16, borderRadius: 8, backgroundColor: '#4DCEA620', justifyContent: 'center', alignItems: 'center', marginLeft: 4 },
  warmupReadinessNote: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, paddingVertical: SPACING.sm, paddingHorizontal: SPACING.md, backgroundColor: '#FF980015', borderRadius: RADIUS.md, marginBottom: SPACING.sm },
  warmupReadinessNoteText: { flex: 1, fontSize: FONTS.sizes.xs, color: '#FF9800', lineHeight: 16 },

  // Exercises section label
  sectionLabel:  { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 2, paddingHorizontal: SPACING.lg, marginTop: SPACING.md, marginBottom: SPACING.sm },
  // P1: warm-up guardrail banner (shown when falling back to generic drills)
  warmupGenericBanner: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginHorizontal: SPACING.lg, marginBottom: SPACING.xs, backgroundColor: '#FF980018', borderRadius: RADIUS.md, paddingHorizontal: SPACING.md, paddingVertical: 6 },
  warmupGenericText:   { flex: 1, fontSize: FONTS.sizes.xs, color: '#FF9800' },
  warmupReloadBtn:     { flexDirection: 'row', alignItems: 'center', gap: 3 },
  warmupReloadText:    { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold },

  // Bottom bar
  bottomBar:     { flexDirection: 'row', alignItems: 'center', backgroundColor: COLORS.surface, borderTopWidth: 1, borderTopColor: COLORS.border, paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md, gap: SPACING.md },
  bottomLeft:    { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, flex: 1 },
  setsCount:     { fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary },
  setsLabel:     { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold },
  pctPill:       { backgroundColor: COLORS.surfaceHighlight, paddingHorizontal: 7, paddingVertical: 3, borderRadius: RADIUS.full },
  pctText:       { fontSize: 10, color: COLORS.accent, fontWeight: FONTS.weights.heavy },
  finishBtn:     {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    backgroundColor: COLORS.accent, borderRadius: RADIUS.lg, paddingVertical: 13,
    paddingHorizontal: SPACING.lg, gap: SPACING.sm,
    shadowColor: COLORS.accent, shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.4, shadowRadius: 10, elevation: 6,
  },
  finishBtnDisabled: { backgroundColor: COLORS.surfaceHighlight, shadowOpacity: 0 },
  finishBtnText:     { color: COLORS.primary, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy, letterSpacing: 1 },
  finishBtnTextDisabled: { color: COLORS.text.muted },

  // ── Add Exercise button ──────────────────────────────────────────────────────
  addExerciseBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: SPACING.xs, marginHorizontal: SPACING.lg, marginTop: SPACING.sm, marginBottom: SPACING.xs,
    paddingVertical: 11, borderRadius: RADIUS.lg,
    borderWidth: 1, borderStyle: 'dashed', borderColor: COLORS.accent + '50',
    backgroundColor: COLORS.accent + '08',
  },
  addExerciseBtnText: { color: COLORS.accent, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, letterSpacing: 0.3 },
  // ── Load suggestion chip (autoregulation — advisory, athlete decides)
  suggestionBar:      { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: 6, paddingHorizontal: SPACING.md, paddingVertical: 10, borderRadius: RADIUS.md, borderWidth: 1 },
  suggestionBarUp:    { backgroundColor: COLORS.accent + '10', borderColor: COLORS.accent + '40' },
  suggestionBarDown:  { backgroundColor: '#5B9CF510', borderColor: '#5B9CF540' },
  suggestionTitle:    { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, letterSpacing: 0.3 },
  suggestionDetail:   { fontSize: FONTS.sizes.xs, color: COLORS.text.secondary, marginTop: 1 },
  suggestionApplyBtn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: RADIUS.full, backgroundColor: COLORS.accent },
  suggestionApplyText:{ fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, color: '#000' },
});

// ── AdjustModal Styles ────────────────────────────────────────────────────────
const m = StyleSheet.create({
  overlay:        { flex: 1, backgroundColor: 'rgba(0,0,0,0.75)', justifyContent: 'flex-end' },
  sheet:          { backgroundColor: COLORS.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingBottom: 40, maxHeight: '85%' },
  handleWrap:     { alignItems: 'center', paddingTop: 12, paddingBottom: 4 },
  handle:         { width: 40, height: 4, borderRadius: 2, backgroundColor: COLORS.border },
  header:         { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  backBtn:        { width: 32, height: 32, justifyContent: 'center', alignItems: 'center' },
  headerCenter:   { flex: 1, alignItems: 'center' },
  headerTitle:    { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary },
  headerSub:      { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold, marginTop: 2 },
  closeBtn:       { width: 32, height: 32, justifyContent: 'center', alignItems: 'center' },
  body:           { paddingHorizontal: SPACING.lg, paddingTop: SPACING.lg },
  prompt:         { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, marginBottom: SPACING.md },
  pillGrid:       { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  reasonPill:     { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 14, borderRadius: RADIUS.full, borderWidth: 1.5, borderColor: COLORS.border, backgroundColor: COLORS.primary },
  reasonPillActive:   { borderColor: COLORS.accent, backgroundColor: COLORS.accent },
  reasonPillText:     { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.secondary },
  reasonPillTextActive: { color: COLORS.primary },
  reasonChip:     { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 4, borderRadius: RADIUS.full, backgroundColor: COLORS.surfaceHighlight, alignSelf: 'flex-start', marginBottom: SPACING.md, borderWidth: 1, borderColor: COLORS.accent + '55' },
  reasonChipText: { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.semibold },
  altList:        { gap: SPACING.sm, marginBottom: SPACING.lg },
  altCard:        { flexDirection: 'row', alignItems: 'flex-start', backgroundColor: COLORS.primary, borderRadius: RADIUS.lg, padding: SPACING.md, borderWidth: 1.5, borderColor: COLORS.border, gap: SPACING.sm },
  altCardSelected:{ borderColor: COLORS.accent, backgroundColor: COLORS.surface },
  altRankBadge:   { width: 22, height: 22, borderRadius: 11, backgroundColor: COLORS.surfaceHighlight, justifyContent: 'center', alignItems: 'center', marginTop: 2 },
  altRankText:    { fontSize: 10, fontWeight: FONTS.weights.heavy, color: COLORS.accent },
  altInfo:        { flex: 1 },
  altName:        { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold, color: COLORS.text.primary, marginBottom: 3 },
  altNameSelected:{ color: COLORS.accent },
  altEquipRow:    { flexDirection: 'row', alignItems: 'center', marginBottom: 5 },
  altEquip:       { fontSize: FONTS.sizes.xs, color: COLORS.text.muted },
  altIntentNote:  { fontSize: FONTS.sizes.xs, color: COLORS.text.secondary, lineHeight: 16, fontStyle: 'italic' },
  altRadio:       { width: 20, height: 20, borderRadius: 10, borderWidth: 1.5, borderColor: COLORS.border, justifyContent: 'center', alignItems: 'center', marginTop: 2 },
  altRadioSelected:{ borderColor: COLORS.accent },
  altRadioInner:  { width: 10, height: 10, borderRadius: 5, backgroundColor: COLORS.accent },
  confirmBtn:     { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.accent, borderRadius: RADIUS.lg, paddingVertical: 15, gap: SPACING.sm },
  confirmBtnDisabled: { backgroundColor: COLORS.surfaceHighlight },
  confirmBtnText:     { color: COLORS.primary, fontWeight: FONTS.weights.heavy, fontSize: FONTS.sizes.base, letterSpacing: 1 },
  confirmBtnTextDisabled: { color: COLORS.text.muted },
});
