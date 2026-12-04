import AsyncStorage from '@react-native-async-storage/async-storage';
import { programApi } from './api';

// Keys owned by the Today screen (frontend/app/(tabs)/today.tsx). This module
// is STRICTLY READ-ONLY: it never writes, caches back or clears these keys.
// Today's own persist/restore effects are the single writer — a second writer
// here could race Today's restore guard and wipe an override it was about to
// restore, or resurrect yesterday's data after Today's day-roll cleanup.
const ADDED_EXERCISES_KEY   = 'today_added_exercises';
const SKIPPED_EXERCISES_KEY = 'today_skipped_exercises';

export interface TodayOverrides {
  /** Exercise rows (id 'added-ex-*') added on the Today screen — "+ Add Exercise" or a scanned/uploaded workout. */
  added: any[];
  /** Ids of prescribed exercises removed for today (coach remove, or "replace with my own workout"). */
  skippedIds: Set<string>;
  /** Lower-cased names of the skipped exercises. Ids drift when a session is
   *  rebuilt (fresh sessionExerciseIds, api-ex-N index fallbacks, offline
   *  local-* ids), so names are the durable half of the match. */
  skippedNames: Set<string>;
}

/**
 * Read today's session overrides — the exercises the athlete added and the
 * prescribed exercises they removed for today — without touching them.
 *
 * Envelope semantics mirror the Today screen: both keys store a date-stamped
 * object ({ date, exercises } / { date, skipped }) and anything from another
 * day is ignored, so yesterday's upload can never leak into today. Both halves
 * fall back to the server mirror when there is nothing local (reinstall /
 * second device) — they live in one record, so one fetch serves both.
 */
export async function getTodayOverrides(todayStr: string): Promise<TodayOverrides> {
  let added: any[] = [];
  let skipped: any[] = [];
  const skippedIds = new Set<string>();
  const skippedNames = new Set<string>();

  try {
    const raw = await AsyncStorage.getItem(ADDED_EXERCISES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.date === todayStr && Array.isArray(parsed?.exercises) && parsed.exercises.length > 0) {
        added = parsed.exercises;
      }
    }
  } catch { /* fall through to the server */ }

  try {
    const rawSkipped = await AsyncStorage.getItem(SKIPPED_EXERCISES_KEY);
    if (rawSkipped) {
      const parsed = JSON.parse(rawSkipped);
      if (parsed?.date === todayStr && Array.isArray(parsed?.skipped) && parsed.skipped.length > 0) {
        skipped = parsed.skipped;
      }
    }
  } catch { /* unreadable skip list — treat as empty */ }

  if (added.length === 0 || skipped.length === 0) {
    try {
      const remote = await programApi.getAddedExercises(todayStr);
      if (added.length === 0 && Array.isArray(remote?.exercises)) added = remote.exercises;
      if (skipped.length === 0 && Array.isArray(remote?.skipped)) skipped = remote.skipped;
      // Deliberately NOT cached back to AsyncStorage — Today owns those keys.
    } catch { /* offline — the empty local answer stands */ }
  }

  for (const s of skipped) {
    if (!s) continue;
    if (typeof s === 'string') { skippedIds.add(s); continue; }
    if (s.sessionExerciseId) skippedIds.add(String(s.sessionExerciseId));
    if (s.name) skippedNames.add(String(s.name).trim().toLowerCase());
  }

  return { added, skippedIds, skippedNames };
}

/**
 * Apply today's overrides to a prescribed exercise list: drop the skipped
 * exercises, then append the added ones. Ids are matched the way Today builds
 * its rows — sessionExerciseId when the API provides one, 'api-ex-<index>'
 * otherwise, with the list sorted by `order` first so the fallback indices
 * line up (today.tsx buildTodayExercisesFromApi). The input array is never
 * mutated.
 */
export function applyOverridesToSession(exercises: any[], overrides: TodayOverrides): any[] {
  const prescribed = Array.isArray(exercises)
    ? [...exercises].sort((a: any, b: any) => (a?.order ?? 0) - (b?.order ?? 0))
    : [];
  const hasSkips = overrides.skippedIds.size > 0 || overrides.skippedNames.size > 0;
  const kept = hasSkips
    ? prescribed.filter((ex: any, idx: number) =>
        !overrides.skippedIds.has(String(ex?.sessionExerciseId || `api-ex-${idx}`)) &&
        !overrides.skippedNames.has(String(ex?.name ?? '').trim().toLowerCase()))
    : prescribed;
  return overrides.added.length > 0 ? [...kept, ...overrides.added] : kept;
}
