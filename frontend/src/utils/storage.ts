import AsyncStorage from '@react-native-async-storage/async-storage';
import { AthleteProfile } from '../types';

const KEYS = {
  PROFILE: 'profile',
  SETTINGS: 'settings',
  ONBOARDING_COMPLETE: 'onboardingComplete',
  LOG_CACHE: 'logCache',
  UNIT: 'unit',
};

export async function getProfile(): Promise<AthleteProfile | null> {
  try {
    const raw = await AsyncStorage.getItem(KEYS.PROFILE);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export async function saveProfile(profile: Partial<AthleteProfile>): Promise<void> {
  try {
    const existing = await getProfile();
    const merged = { ...existing, ...profile };
    await AsyncStorage.setItem(KEYS.PROFILE, JSON.stringify(merged));
  } catch (e) { console.error('saveProfile error', e); }
}

export async function isOnboardingComplete(): Promise<boolean> {
  try {
    const profile = await getProfile();
    return profile?.onboardingComplete === true;
  } catch { return false; }
}

export async function getUnit(): Promise<'lbs' | 'kg'> {
  try {
    const profile = await getProfile();
    return (profile?.units as 'lbs' | 'kg') || 'lbs';
  } catch { return 'lbs'; }
}

export async function setUnit(unit: 'lbs' | 'kg'): Promise<void> {
  await saveProfile({ units: unit });
}

export async function clearAll(): Promise<void> {
  await AsyncStorage.clear();
}

/**
 * Wipe athlete-scoped local state (profile + the Today screen's per-day keys)
 * on sign-out, account deletion, or beta reset, so the next account on this
 * device doesn't inherit the previous user's profile, units, mode, or
 * today-screen state. Deliberately does NOT touch notification-ID or
 * push-token keys.
 */
/**
 * Overwrite-only variant of clearAthleteLocalState for sign-out and account
 * deletion: writes '' to every athlete-scoped key instead of removing it.
 * Every reader of these keys truthiness-guards before JSON.parse or compare,
 * so '' behaves exactly like absent — and setItem avoids the native delete
 * path implicated in every Dec 25 sign-out crash variant.
 */
export async function blankAthleteLocalState(): Promise<void> {
  const keys = [
    KEYS.PROFILE,
    'today_set_values',
    'today_logged_sets',
    'today_added_sets',
    'today_finished_date',
    'tracker_finished_date',
    'today_field_overrides',
    'today_added_exercises',
    'today_skipped_exercises',
    'today_swaps',
    'today_pending_invalidation',
    'today_workout_timer',
  ];
  for (const k of keys) {
    try { await AsyncStorage.setItem(k, ''); } catch (e) { console.error('blankAthleteLocalState error', k, e); }
  }
}

export async function clearAthleteLocalState(): Promise<void> {
  // One key at a time instead of multiRemove — see clearAuth in auth.ts:
  // the batched wipe is where every native sign-out crash originated.
  const keys = [
    KEYS.PROFILE,
    'today_set_values',
    'today_logged_sets',
    'today_added_sets',
    'today_finished_date',
    'tracker_finished_date',
    'today_field_overrides',
    'today_added_exercises',
    'today_skipped_exercises',
    'today_swaps',
    'today_pending_invalidation',
    'today_workout_timer',
  ];
  for (const k of keys) {
    try { await AsyncStorage.removeItem(k); } catch (e) { console.error('clearAthleteLocalState error', k, e); }
  }
}

/**
 * Force the Today tab to fully rebuild (refetch /plan/session/today) on its
 * next focus. Today only rebuilds on the first load of a day, so after the
 * active plan changes mid-day (imported-plan activation, saved-program
 * reactivation, coach program changes) this flag is the only way the new
 * plan reaches an already-loaded Today screen.
 */
export async function invalidateTodayScreen(): Promise<void> {
  try {
    await AsyncStorage.setItem('today_pending_invalidation', String(Date.now()));
  } catch { /* non-fatal — Today still rebuilds on the next day's first load */ }
}

export { KEYS };
