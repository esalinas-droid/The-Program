import { router } from 'expo-router';
import {
  AthleteProfile,
  IntakeData, AnnualPlan, TodaySessionResponse, LogSetData,
  PostWorkoutReviewData, ExerciseAlternative, ProgramChangeEntry
} from '../types';
import { getAuthToken, clearAuth } from './auth';
import { getLocalDateString } from './dateHelpers';

const BASE = process.env.EXPO_PUBLIC_BACKEND_URL || '';

// ── 401 handling ─────────────────────────────────────────────────────────────
// On any 401 from the backend (token missing/invalid/expired), we clear stored
// auth and redirect to the login screen. We guard against multiple concurrent
// 401s firing the redirect more than once with a module-level flag.
let _redirectingToAuth = false;
async function handleUnauthorized(): Promise<void> {
  if (_redirectingToAuth) return;
  _redirectingToAuth = true;
  try {
    await clearAuth();
  } catch {/* ignore */}
  try {
    router.replace('/auth');
  } catch {/* ignore — router may not be mounted yet */}
  // Reset the guard after a tick so subsequent fresh sessions can redirect again
  setTimeout(() => { _redirectingToAuth = false; }, 1500);
}

// ── Retry config ─────────────────────────────────────────────────────────────
// The hosting proxy occasionally returns 404 "404 page not found" (Go default)
// or 502/503/504 when the backend container is cold-starting. These are
// distinguishable from real app errors because:
//   • Real FastAPI 404s return JSON like {"detail":"Not Found"}
//   • Real app 404s have content-type: application/json
//   • Proxy 404s are plain text and originate from outside the app
// We retry transient gateway errors and proxy-style 404s, but never real app 4xx.
type ApiOptions = RequestInit & { retry?: { attempts?: number; baseDelayMs?: number } };

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function isProxy404(status: number, contentType: string | null, body: string): boolean {
  // Proxy returns plain text "404 page not found" rather than JSON.
  if (status !== 404) return false;
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('application/json')) return false; // real FastAPI 404
  return /404\s*page\s*not\s*found/i.test(body);
}

async function api(path: string, options?: ApiOptions) {
  const attempts     = options?.retry?.attempts     ?? 1;   // 1 = no retry by default
  const baseDelayMs  = options?.retry?.baseDelayMs  ?? 1500;

  // Strip our custom fields so they aren't passed verbatim to fetch().
  // Extract `headers` separately so we can MERGE them with auth headers
  // rather than letting them override the Authorization header.
  const { retry: _retry, headers: customHeaders, ...fetchOptions } = options || {};

  const token = await getAuthToken();
  const authHeader = token ? { 'Authorization': `Bearer ${token}` } : {};

  // Merge order: default Content-Type → caller overrides → auth LAST.
  // Auth comes last so the Authorization header can never be clobbered by a
  // caller that passes a custom `headers` object (e.g. a stale redundant
  // Content-Type — exactly the class of bug that broke activatePlan in prod).
  const mergedHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(customHeaders as Record<string, string> | undefined),
    ...authHeader,  // auth LAST → Authorization is always the live token
  };

  let lastErr: Error | null = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(`${BASE}/api${path}`, {
        headers: mergedHeaders,
        ...fetchOptions,
      });

      if (res.ok) {
        return res.json();
      }

      // 401 = expired/invalid token. Clear auth, redirect to login, and stop.
      // Never retry a 401 — retrying with the same dead token is pointless.
      if (res.status === 401) {
        await handleUnauthorized();
        const text = await res.text().catch(() => '');
        throw new Error(`API ${path} error 401: ${text || 'unauthorized'}`);
      }

      const text = await res.text();
      const ct   = res.headers.get('content-type');
      const transient =
        TRANSIENT_GATEWAY_STATUSES.has(res.status) ||
        isProxy404(res.status, ct, text);

      if (transient && attempt < attempts) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1); // 1.5s, 3s, 6s...
        console.log(`[API] Transient ${res.status} on ${path} — retry ${attempt}/${attempts - 1} in ${delay}ms`);
        await sleep(delay);
        continue;
      }

      throw new Error(`API ${path} error ${res.status}: ${text}`);
    } catch (err: any) {
      // fetch() throws TypeError on network failure — retry those too
      const isNetworkErr = err instanceof TypeError;
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (isNetworkErr && attempt < attempts) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1);
        console.log(`[API] Network error on ${path} — retry ${attempt}/${attempts - 1} in ${delay}ms`);
        await sleep(delay);
        continue;
      }
      throw lastErr;
    }
  }
  // Unreachable, but TS wants it
  throw lastErr ?? new Error(`API ${path} failed after ${attempts} attempts`);
}

// Profile
export const profileApi = {
  get: () => api('/profile'),
  create: (data: Partial<AthleteProfile>) => api('/profile', { method: 'POST', body: JSON.stringify(data) }),
  update: (data: Partial<AthleteProfile>) => api('/profile', { method: 'PUT', body: JSON.stringify(data) }),
  reset: () => api('/profile/reset', { method: 'POST' }),
  switchMode: (mode: 'program' | 'free'): Promise<{ success: boolean; mode: string; needsPathChoice: boolean; profile: any }> =>
    api('/profile/switch-mode', { method: 'POST', body: JSON.stringify({ mode }) }),
  completeTour: (): Promise<AthleteProfile> => api('/profile/complete-tour', { method: 'POST' }),
  /** Everything the athlete owns, as one JSON document — the counterpart to delete-account. */
  exportData: (): Promise<any> => api('/export'),
  resetTour:    (): Promise<AthleteProfile> => api('/profile/reset-tour',    { method: 'POST' }),
};

// Auth — endpoints under /api/auth that aren't login/register (those are
// handled separately because they need to return the JWT for caller storage).
export const authApi = {
  /**
   * Update user preferences (marketing opt-in, etc.). Goes through the api()
   * helper so it picks up retry, 401 handling, and auth headers automatically.
   * Audit Bug #7 fix: settings.tsx previously used raw fetch() which bypassed
   * all of that — errors were silently swallowed and a 401 wouldn't redirect.
   */
  updatePreferences: (data: { marketingOptIn?: boolean }) =>
    api('/auth/preferences', { method: 'PUT', body: JSON.stringify(data) }),

  /** Request a reset code. Always succeeds — the response never reveals
   *  whether the address is registered. */
  forgotPassword: (email: string) =>
    api('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),

  /** Complete a reset with the emailed code. Returns a session on success. */
  resetPassword: (email: string, code: string, newPassword: string) =>
    api('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email, code, newPassword }),
    }),
};

// Log
export const logApi = {
  list: (params?: { week?: number; exercise?: string; startDate?: string; endDate?: string }) => {
    if (!params) return api('/log');
    const entries = Object.entries(params)
      .filter(([, v]) => v != null)
      .map(([k, v]) => {
        const key = k === 'startDate' ? 'start_date' : k === 'endDate' ? 'end_date' : k;
        return [key, String(v)] as [string, string];
      });
    const qs = entries.length > 0 ? '?' + new URLSearchParams(entries).toString() : '';
    return api(`/log${qs}`);
  },
  /**
   * History listing with an explicit cap. The server default of 200 silently
   * truncated a month view for a consistent tracker user — the oldest days in
   * the window rendered as "no training" and tapping one started a blank
   * duplicate session. Server clamps to 1000.
   */
  listWithLimit: (params: { startDate?: string; endDate?: string; week?: number }, limit = 1000) => {
    const q = new URLSearchParams();
    if (params.startDate) q.set('start_date', params.startDate);
    if (params.endDate)   q.set('end_date', params.endDate);
    if (params.week !== undefined) q.set('week', String(params.week));
    q.set('limit', String(limit));
    return api(`/log?${q.toString()}`);
  },
  create: (entry: any) => api('/log', { method: 'POST', body: JSON.stringify(entry) }),
  update: (id: string, entry: any) => api(`/log/${id}`, { method: 'PUT', body: JSON.stringify(entry) }),
  delete: (id: string) => api(`/log/${id}`, { method: 'DELETE' }),
  /**
   * Bulk-insert session entries.
   * imageId and sessionTitle (optional) are injected into every entry so the
   * backend can link log records back to the Supabase image and user-edited title.
   */
  createBulk: (entries: any[], imageId?: string, sessionTitle?: string, sessionId?: string) => {
    const enriched = entries.map(e => ({
      ...e,
      ...(imageId      ? { imageId }      : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(sessionId    ? { sessionId }    : {}),
    }));
    return api('/log/session-bulk', { method: 'POST', body: JSON.stringify({ entries: enriched }) });
  },
  weekStats: (week: number, startDate?: string, endDate?: string) => {
    let qs = `/log/stats/week/${week}`;
    if (startDate && endDate) {
      qs += `?start_date=${startDate}&end_date=${endDate}`;
    }
    return api(qs);
  },
  /**
   * Fetch specific entries by their MongoDB _id strings.
   * Used by tracker-review edit mode to pre-populate the form.
   */
  /**
   * "What did I use last time?" for a batch of exercise names.
   * Matches on normalized names server-side, with a fuzzy same-movement
   * fallback (exact:false + matchedName) because program exercise names
   * drift between sessions.
   */
  lastUsed: (exerciseNames: string[]): Promise<Record<string, LastUsedEntry | null>> =>
    api(`/log/last-used?exercises=${encodeURIComponent(exerciseNames.join(','))}`),
  byIds: (ids: string[]) =>
    api(`/log/by-ids?ids=${encodeURIComponent(ids.join(','))}`),
  /**
   * Atomically replace a saved tracker session.
   * Deletes the listed entry IDs and inserts the new entries.
   */
  updateSession: (deleteLogIds: string[], newEntries: any[]) =>
    api('/log/session-update', {
      method: 'POST',
      body: JSON.stringify({ delete_log_ids: deleteLogIds, new_entries: newEntries }),
    }),
  // ── Phase 6: patch effort signal (reps_in_tank) onto a logged set ─────────
  patchEffort: (id: string, repsInTank: number | null) =>
    api(`/log/${id}/effort`, { method: 'PATCH', body: JSON.stringify({ reps_in_tank: repsInTank }) }),
  /**
   * Persist the display order of exercises within a tracker session.
   * orderedExerciseNames must be the complete ordered list (index = new exerciseOrder).
   * Only works for sessions with a real sessionId (not '__legacy__').
   */
  reorderTrackerExercises: (sessionId: string, orderedExerciseNames: string[]) =>
    api('/tracker/reorder', {
      method: 'PATCH',
      body: JSON.stringify({ sessionId, orderedExerciseNames }),
    }),
  /**
   * Persist the notes field on a single log entry.
   * Pass notes=null to clear/remove the note.
   */
  patchNote: (id: string, notes: string | null) =>
    api(`/log/${id}/notes`, { method: 'PATCH', body: JSON.stringify({ notes }) }),
  /**
   * Persist chosen fieldShape (FieldSpec[]) to ALL sets of a tracker exercise in a session.
   * Uses update_many keyed on userId + sessionId + exerciseName + week=0.
   */
  patchTrackerExerciseFields: (sessionId: string, exerciseName: string, fields: Array<{type: string; unit?: string}>) =>
    api('/tracker/exercise-fields', {
      method: 'PATCH',
      body: JSON.stringify({ sessionId, exerciseName, fields }),
    }),
  /**
   * Patch fieldShape on a single log entry.
   * Used for __legacy__ tracker sessions that have no sessionId.
   */
  patchLogFieldShape: (id: string, fields: Array<{type: string; unit?: string}>) =>
    api(`/log/${id}/fieldshape`, { method: 'PATCH', body: JSON.stringify({ fields }) }),
  /**
   * Parse a pasted workout text into structured exercises.
   * FREE — no image credits charged.
   * Returns {session_title, session_date, confidence, exercises, error?}.
   */
  parseWorkoutText: (text: string) =>
    api('/tracker/parse-session-text', { method: 'POST', body: JSON.stringify({ text }) }),
  // ── Tracker Phase 3: per-set upsert ─────────────────────────────────────
  commitTrackerSet: (entry: {
    setId: string; date: string; sessionTitle: string;
    exercise: string; setIndex: number; prescriptionType: string;
    notes?: string;
    weight?: number; reps?: number; rpe?: number;
    weightUnit?: 'lb' | 'kg';
    duration?: number; durationUnit?: string; side?: string;
    load?: number; distance?: number; distanceUnit?: string;
    heightVal?: number; heightUnit?: string;
    calories?: number; elapsedTime?: string;
  }) =>
    api('/tracker/commit-set', { method: 'POST', body: JSON.stringify(entry) }),
};

// PRs
export const prApi = {
  getAll: () => api('/prs'),
  getHistory: (exercise: string) => api(`/prs/${encodeURIComponent(exercise)}`),
  getBests: () => api('/prs/bests/overview'),
};

// Bodyweight
export const bwApi = {
  getHistory: () => api('/bodyweight'),
};

// Check-in
export const checkinApi = {
  list: () => api('/checkin'),
  create: (data: any) => api('/checkin', { method: 'POST', body: JSON.stringify(data) }),
  getByWeek: (week: number) => api(`/checkin/week/${week}`),
};

// Seed
export const seedApi = {
  seed: () => api('/seed', { method: 'POST' }),
};

// Coach
export const coachApi = {
  chat: (message: string, history: { role: string; content: string }[], conversationId?: string | null, source: string = 'user_typed', currentSession?: string | null) =>
    api('/coach/chat', {
      method: 'POST',
      body: JSON.stringify({
        message,
        conversation_history: history,
        conversation_id: conversationId ?? null,
        source,
        current_session: currentSession ?? null,
      }),
    }),
  activeTrigger: () => api('/coach/active-trigger'),
  getConversations: () => api('/coach/conversations'),
  getConversation: (id: string) => api(`/coach/conversations/${id}`),
  deleteConversation: (id: string) => api(`/coach/conversations/${id}`, { method: 'DELETE' }),
  applyRecommendation: (conversationId: string, summary: string, details: string, exercises?: any[]) =>
    api('/coach/apply-recommendation', {
      method: 'POST',
      body: JSON.stringify({ conversation_id: conversationId, summary, details, exercises: exercises || [] }),
    }),
  // Coach memory transparency (Settings card)
  getMemory: () => api('/coach/memory'),
  correctMemory: (correction: string) =>
    api('/coach/memory/correction', { method: 'POST', body: JSON.stringify({ correction }) }),
  clearMemory: () => api('/coach/memory', { method: 'DELETE' }),
};

// ─── Stage 1: Program API ───────────────────────────────────────────────────

export const programApi = {
  // Intake → generates 12-month plan
  // Uses retry-with-backoff because this is a heavy first-touch call that often
  // hits a cold-starting backend; transient proxy 404s/502s are common here.
  submitIntake: (data: IntakeData): Promise<{ success: boolean; profile: any; plan: AnnualPlan }> =>
    api('/profile/intake', {
      method: 'POST',
      body: JSON.stringify(data),
      retry: { attempts: 4, baseDelayMs: 2000 }, // ~2s, 4s, 8s = up to ~14s of recovery time
    }),

  // Planning
  getYearPlan: (): Promise<AnnualPlan> => api('/plan/year'),
  getCurrentBlock: (): Promise<{ phase: any; block: any }> => api('/plan/block/current'),
  // client_date: the device's local date — the server runs on UTC, which is
  // already "tomorrow" for a US athlete every evening and served the wrong day.
  getTodaySession: (): Promise<TodaySessionResponse> =>
    api(`/plan/session/today?client_date=${getLocalDateString()}`),

  // Session execution
  startSession: (sessionId: string) =>
    api('/session/start', { method: 'POST', body: JSON.stringify({ sessionId }) }),
  logSet: (data: LogSetData) =>
    api('/session/log-set', { method: 'POST', body: JSON.stringify(data) }),
  adjustExercise: (exerciseId: string, exerciseName: string, reason: string): Promise<{ exercise: string; reason: string; alternatives: ExerciseAlternative[] }> =>
    api('/session/adjust-exercise', { method: 'POST', body: JSON.stringify({ exerciseId, exerciseName, reason }) }),
  applyAdjustment: (sessionId: string, oldExercise: string, newExercise: string, reason: string) =>
    api('/session/apply-adjustment', { method: 'POST', body: JSON.stringify({ sessionId, oldExercise, newExercise, reason }) }),
  finishSession: (sessionId: string, date?: string, durationSeconds?: number, mode: 'program' | 'tracker' = 'program'): Promise<PostWorkoutReviewData> =>
    api('/session/finish', { method: 'POST', body: JSON.stringify({ sessionId, date, mode, ...(durationSeconds !== undefined && { durationSeconds }) }) }),
  /**
   * Whether the athlete already finished training on a date. Server-side so the
   * answer follows them to another device and survives a reinstall — the local
   * 'today_finished_date' flag only ever knew about one phone.
   */
  getSessionFinished: (date?: string): Promise<{ date: string; finished: boolean; sessionId: string; mode?: string; durationSeconds?: number }> =>
    api(`/session/finished${date ? `?date=${encodeURIComponent(date)}` : ''}`),
  /** Reopen a day the athlete had marked finished — they logged another set. */
  unfinishSession: (date?: string) =>
    api(`/session/finish${date ? `?date=${encodeURIComponent(date)}` : ''}`, { method: 'DELETE' }),
  /**
   * Mirror the day's hand-added exercises to the server. Passing an empty list
   * clears the day. Local storage stays the fast path; this is what survives a
   * reinstall and reaches a second device.
   */
  saveAddedExercises: (exercises: any[], date?: string) =>
    api('/session/added-exercises', { method: 'POST', body: JSON.stringify({ exercises, date }) }),
  /**
   * Mirror of the today-only skip list (prescribed exercises removed/replaced
   * for one day). Same record as added exercises; the server only overwrites
   * the half that is sent.
   */
  saveSkippedExercises: (skipped: any[], date?: string) =>
    api('/session/added-exercises', { method: 'POST', body: JSON.stringify({ skipped, date }) }),
  getAddedExercises: (date?: string): Promise<{ date: string; exercises: any[]; skipped?: any[] }> =>
    api(`/session/added-exercises${date ? `?date=${encodeURIComponent(date)}` : ''}`),

  // Pain
  logPain: (data: { exerciseId?: string; sessionId?: string; location: string; score: number; note?: string }) =>
    api('/pain', { method: 'POST', body: JSON.stringify(data) }),
  getPainTrends: () => api('/pain/trends'),

  // Coach intelligence
  getChangeLog: (): Promise<{ changes: ProgramChangeEntry[] }> => api('/coach/change-log'),
  getCoachMemory: () => api('/coach/memory'),

  // Progress
  getPRs: () => api('/progress/prs'),
  getE1RM: (exercise: string) => api(`/progress/e1rm/${encodeURIComponent(exercise)}`),
  getVolumeTrends: () => api('/progress/volume'),
  getCompliance: () => api('/progress/compliance'),
  getBodyweight: () => api('/progress/bodyweight'),

  // Uploads
  confirmFacts: (facts: Array<{ type: string; value: string }>) =>
    api('/uploads/confirm', { method: 'POST', body: JSON.stringify({ facts }) }),
};

// Analytics
export const analyticsApi = {
  overview: () => api('/analytics/overview'),
  volume:   () => api('/analytics/volume'),
  pain:     () => api('/analytics/pain'),
  compliance: () => api('/analytics/compliance'),
  // Trends screen — full training_analytics doc (server recomputes if >24h stale)
  trends: () => api('/analytics'),
  // P4: conditioning progression endpoints
  conditioningMovements: () => api('/analytics/conditioning-movements'),
  conditioningHistory:   (exercise: string) =>
    api(`/analytics/conditioning-history?exercise=${encodeURIComponent(exercise)}`),
};

// Upload Processing
export const uploadApi = {
  analyzeProgram: (files: Array<{data: string; name: string; mimeType: string}>, context?: string) =>
    api('/profile/upload-program', { method: 'POST', body: JSON.stringify({ files, context }) }),
  analyzeMedical: (files: Array<{data: string; name: string; mimeType: string}>, context?: string) =>
    api('/profile/upload-medical', { method: 'POST', body: JSON.stringify({ files, context }) }),
};

// Substitutions
export const substitutionApi = {
  log: (data: {
    date: string; week: number; day: string; sessionType: string;
    originalExercise: string; replacementExercise: string; reason: string;
  }) => api('/substitutions', { method: 'POST', body: JSON.stringify(data) }),
  list: (week?: number) => {
    const qs = week != null ? `?week=${week}` : '';
    return api(`/substitutions${qs}`);
  },
};

// Injury sync / plan intelligence
/** One historical set from GET /log/last-used. */
export interface LastUsedSet {
  weight: number;
  reps: number;
  rpe?: number;
  weightUnit?: string;
  elapsedTime?: number;
  duration?: number;
  distance?: number;
  distanceUnit?: string;
  calories?: number;
  setIndex?: number;
}

/** The most recent logged session for one requested exercise name. */
export interface LastUsedEntry {
  matchedName: string;
  date: string;
  exact: boolean;   // false = similar-named exercise (movement-family fallback)
  sets: LastUsedSet[];
}

export interface InjuryPreviewResult {
  addedInjuries: string[];
  removedInjuries: string[];
  exercisesRestricted: { name: string; category: string; reason: string }[];
  exercisesRestored: { name: string; category: string; reason: string }[];
  hasChanges: boolean;
  summary: string;
}

export const planApi = {
  injuryPreview: (newInjuryFlags: string[]): Promise<InjuryPreviewResult> =>
    api('/plan/injury-preview', { method: 'POST', body: JSON.stringify({ newInjuryFlags }) }),
  applyInjuryUpdate: (newInjuryFlags: string[]): Promise<{ success: boolean; message: string; added: string[]; removed: string[] }> =>
    api('/plan/apply-injury-update', { method: 'POST', body: JSON.stringify({ newInjuryFlags }) }),
  rebuild: (data: any): Promise<{ success: boolean; message: string; plan: any; rag_enhanced: boolean }> =>
    api('/plans/rebuild', {
      method: 'POST',
      body: JSON.stringify(data),
      retry: { attempts: 4, baseDelayMs: 2000 },
    }),
};

// Pain Reports
export const painReportApi = {
  create: (data: {
    exerciseName: string;
    bodyRegion: string;
    painType: string;
    intensity: number;
    timing: string;
    sessionType?: string;
    notes?: string;
  }) => api('/pain-report', { method: 'POST', body: JSON.stringify(data) }),
  getRecent: (days?: number) => api(`/pain-report${days ? `?days=${days}` : ''}`),
};

// Billing / entitlements (RevenueCat is the source of truth; the backend
// mirrors it so AI features can gate server-side)
export const billingApi = {
  entitlement: (): Promise<{ plan: 'free' | 'pro'; expiresAt: string | null }> =>
    api('/billing/entitlement'),
};

// Readiness Checks
export const readinessApi = {
  submit: (data: { sleepQuality: number; soreness: number; moodEnergy: number }) =>
    api('/readiness', { method: 'POST', body: JSON.stringify(data) }),
  getToday: (): Promise<{
    hasCheckedIn: boolean;
    readiness: {
      sleepQuality: number; soreness: number; moodEnergy: number;
      totalScore: number; adjustmentApplied: boolean; adjustmentNote: string;
    } | null;
  }> => api('/readiness/today'),
};

// Session Ratings
export const sessionRatingApi = {
  submit: (data: {
    sessionType: string;
    week: number;
    rpe: number;
    notes?: string;
    setsLogged?: number;
    totalSets?: number;
  }): Promise<{ id: string; aiInsight: string; rpe: number; completionPct: number }> =>
    api('/session-rating', { method: 'POST', body: JSON.stringify(data) }),
  getLatest: () => api('/session-rating/latest'),
};

// ─── Phase 2 Batch 2 APIs ──────────────────────────────────────────────────────

// Task 5: Weekly Auto-Review
export const weeklyReviewApi = {
  get: (): Promise<{
    hasReview: boolean;
    cached: boolean;
    week: number;
    generatedAt: string;
    summary: string;
    highlights: string[];
    concerns: string[];
    nextWeekFocus: string;
    stats: {
      sessionsCompleted: number;
      sessionsPlanned: number;
      avgRPE: number;
      prsHit: number;
      painReports: number;
    };
  }> => api('/weekly-review'),
};

// Task 6: Auto Load/Volume Adjustment
export const autoAdjustApi = {
  adjust: (): Promise<{
    adjusted: boolean;
    direction: string;
    setsAdjusted: number;
    avgRPE: number;
    note: string;
    changes: Array<{ exercise: string; session: string; week: number; direction: string }>;
  }> => api('/plan/auto-adjust', { method: 'POST' }),

  autoregulate: (data: {
    currentRPE: number;
    targetRPE: number;
    exercise?: string;
    setNumber?: number;
    currentLoad?: number;
  }): Promise<{
    suggestion: 'reduce' | 'increase' | 'maintain';
    message: string;
    currentRPE: number;
    targetRPE: number;
    suggestedLoad: number | null;
  }> => api('/plan/autoregulate', { method: 'POST', body: JSON.stringify(data) }),
};

// Task 7: Deload Detection
export const deloadApi = {
  check: (): Promise<{
    deloadRecommended: boolean;
    urgency: 'immediate' | 'soon' | 'none';
    deloadScore: number;
    signals: string[];
    message: string;
    stats: {
      avgRPE: number;
      painReports: number;
      completionRate: number;
      currentWeek: number;
    };
  }> => api('/deload/check'),
};

// Task 11: Personalized Warm-Up
export const warmupApi = {
  getToday: (): Promise<{
    title: string;
    sessionFocus: 'upper' | 'lower';
    duration: string;
    steps: string[];
    stepCount: number;
    readinessScore: number;
    readinessNote: string;
    hasInjuryModifications: boolean;
    extended: boolean;
  }> => api('/warmup/today'),
};

// ─── Phase 2 Batch 3 APIs ──────────────────────────────────────────────────────

// Task 8: Rehab Progression Tracking
export const rehabApi = {
  start: (injuryType: string) =>
    api('/rehab/start', { method: 'POST', body: JSON.stringify({ injuryType }) }),
  getStatus: (): Promise<{
    hasActiveRehab: boolean;
    protocolId?: string;
    injuryKey?: string;
    injuryInput?: string;
    currentPhase?: number;
    phaseName?: string;
    durationLabel?: string;
    goal?: string;
    criteriaToAdvance?: string;
    exercises?: Array<{ name: string; prescription: string; level: string; notes: string; is_rag: boolean }>;
    cleanSessions?: number;
    sessionsRequired?: number;
    readyToAdvance?: boolean;
    isFinalPhase?: boolean;
  }> => api('/rehab/status'),
  getExercises: (): Promise<{
    hasActiveRehab: boolean;
    injuryKey?: string;
    injuryInput?: string;
    currentPhase?: number;
    phaseName?: string;
    exercises?: Array<{ name: string; prescription: string; level: string; notes: string; is_rag: boolean }>;
  }> => api('/rehab/exercises'),
  log: (data: {
    exerciseName: string;
    setsCompleted: number;
    repsCompleted?: string;
    painLevel: number;
    notes?: string;
  }) => api('/rehab/log', { method: 'POST', body: JSON.stringify(data) }),
  graduate: () => api('/rehab/graduate', { method: 'POST' }),
};

// Task 9: Competition Peaking
export const competitionApi = {
  set: (competitionDate: string, eventName?: string) =>
    api('/competition/set', {
      method: 'POST',
      body: JSON.stringify({ competitionDate, eventName: eventName || 'Competition' }),
    }),
  getStatus: (): Promise<{
    hasCompetition: boolean;
    competitionDate?: string;
    eventName?: string;
    daysOut?: number;
    weeksOut?: number;
    phase?: string;
    phaseLabel?: string;
    color?: string;
    bannerUrgency?: 'low' | 'medium' | 'high' | 'urgent';
    adjustments?: string[];
    ragTip?: string | null;
  }> => api('/competition/status'),
};

// Task 10: Exercise Rotation Detection
export const calendarApi = {
  getEvents:   (start?: string, end?: string) =>
    api(`/calendar/events${start && end ? `?start_date=${start}&end_date=${end}` : ''}`, {
      retry: { attempts: 3 }, // read-only GET — safe to retry through cold-start 502s (~1.5s, 3s)
    }),
  reschedule:  (body: { originalDate: string; newDate: string; sessionType?: string; reason?: string }) =>
    api('/calendar/reschedule', { method: 'POST', body: JSON.stringify(body) }),
  undoReschedule: (originalDate: string) =>
    api(`/calendar/reschedule/${originalDate}`, { method: 'DELETE' }),
  updatePreferredDays: (body: { preferredDays: string[]; notificationHour?: number; notificationMinute?: number }) =>
    api('/profile/preferred-days', { method: 'PUT', body: JSON.stringify(body) }),
};

// Task 10: Exercise Rotation Detection
export const rotationApi = {
  check: (): Promise<{
    flagged: Array<{
      exercise: string;
      category: string;
      weeksUsed: number;
      windowWeeks: number;
      overduByWeeks: number;
      suggestion: { replacement: string; reason: string } | null;
    }>;
    count: number;
    message: string;
  }> => api('/rotation/check'),
  apply: (swaps: Array<{ original: string; replacement: string; reason?: string }>) =>
    api('/rotation/apply', { method: 'POST', body: JSON.stringify({ swaps }) }),
};

// Task 13: Changelog with Undo
export const changeLogApi = {
  get: (): Promise<{
    changes: Array<{
      changeId: string;
      date: string;
      week: number;
      sessionType: string;
      original: string;
      replacement: string;
      reason: string;
      changeType: string;
      undone: boolean;
      undoable: boolean;
      timestamp: string;
    }>;
    count: number;
  }> => api('/coach/change-log'),
  undo: (changeId: string) =>
    api(`/coach/undo/${changeId}`, { method: 'POST' }),
};

// Tracked Lifts
export const liftsApi = {
  list:        ()                                             => api('/lifts'),
  add:         (data: { exercise: string; category: string; bestWeight?: number; bestReps?: number; lastDate?: string }) =>
                 api('/lifts', { method: 'POST', body: JSON.stringify(data) }),
  update:      (id: string, data: any)                       => api(`/lifts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete:      (id: string)                                  => api(`/lifts/${id}`, { method: 'DELETE' }),
  setFeatured: (featuredIds: string[])                       => api('/lifts/featured', { method: 'PUT', body: JSON.stringify({ featuredIds }) }),
  catalog:     ()                                            => api('/lifts/catalog'),
};

// Training maxes — the numbers every prescribed load is calculated from.
// Saving rescales the athlete's live program (future weeks only).
export interface PrSuggestion {
  maxKey: string;
  exercise: string;
  currentMax: number;
  loggedWeight: number;
  increase: number;
  reason: string;
  requiresConfirmation: boolean;
}
export interface MaxesResponse {
  maxes: Record<string, number>;
  programmingKeys: string[];
  units: 'lbs' | 'kg';
  prSuggestions: PrSuggestion[];
}
// ── Load suggestions (autoregulation) ────────────────────────────────────────
// The server compares logged RPE against prescribed RPE and suggests a change;
// nothing is applied until the athlete taps Apply (requiresConfirmation).
export interface LoadSuggestion {
  exercise: string;
  direction: 'increase' | 'decrease';
  targetRPE: number;
  avgLoggedRPE: number;
  sessionsUsed: number;
  currentWeight: number | null;
  suggestedWeight: number | null;
  percentChange: number;
  reason: string;
  requiresConfirmation: boolean;
}

export const progressionApi = {
  suggestions: (): Promise<{ suggestions: LoadSuggestion[]; sessionType?: string }> =>
    api('/progression/suggestions'),
  apply: (exercise: string, percentChange: number): Promise<{ applied: boolean; fromWeek: number; exercisesUpdated: number }> =>
    api('/progression/apply', {
      method: 'POST',
      body: JSON.stringify({ exercise, percentChange }),
    }),
};

export const maxesApi = {
  get:    (): Promise<MaxesResponse> => api('/profile/maxes'),
  update: (maxes: Record<string, number>, rescaleProgram = true) =>
            api('/profile/maxes', {
              method: 'PATCH',
              body: JSON.stringify({ maxes, rescaleProgram }),
            }),
};

// Streak
export const streakApi = {
  get: () => api('/streaks'),
};

// Badges
export const badgesApi = {
  get: () => api('/badges'),
};

// Quest
export const questApi = {
  get: () => api('/quest'),
};

// Leaderboard
export const leaderboardApi = {
  get: (tab = 'consistency', groupCode?: string) => {
    const qs = groupCode ? `?tab=${tab}&group_code=${groupCode}` : `?tab=${tab}`;
    return api(`/leaderboard${qs}`);
  },
};

// Groups
export const groupsApi = {
  create: (name: string) => api('/groups/create', { method: 'POST', body: JSON.stringify({ name }) }),
  join:   (code: string) => api('/groups/join',   { method: 'POST', body: JSON.stringify({ code }) }),
  list:   ()             => api('/groups'),
};

// Custom Exercises (user_exercises collection)
export interface UserExercise {
  id: string;
  name: string;
  category: string;
  defaultPrescription: string;
  notes: string;
  createdAt: string;
  isArchived?: boolean;
  // Tracker-mode extended fields
  prescriptionType?: string;
  primaryMuscles?: string[];
  equipment?: string;
  videoUrl?: string;
}

export interface UserExerciseCreatePayload {
  name: string;
  category?: string;
  defaultPrescription?: string;
  notes?: string;
  prescriptionType?: string;
  primaryMuscles?: string[];
  equipment?: string;
  videoUrl?: string;
}

export const userExercisesApi = {
  list: (): Promise<{ exercises: UserExercise[] }> =>
    api('/user-exercises'),
  create: (data: UserExerciseCreatePayload): Promise<UserExercise> =>
    api('/user-exercises', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: string, data: Partial<UserExerciseCreatePayload>) =>
    api(`/user-exercises/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  delete: (id: string) =>
    api(`/user-exercises/${id}`, { method: 'DELETE' }),
};

// Generic api export for one-off calls
export { api };

// ── Documents API (Prompt 7A) ──────────────────────────────────────────────────
export interface UserDocument {
  documentId:   string;
  userId:       string;
  filename:     string;
  contentType:  string;
  sizeBytes:    number;
  storagePath:  string;
  uploadedAt:   string;
  parsedText?:  string;
  parseStatus:  'pending' | 'parsing' | 'complete' | 'failed';
  parseError?:  string | null;
  parsedAt?:    string | null;
  pageCount?:   number | null;
  documentType: string;
  // Form-example videos (documentType === 'form_video')
  displayName?:     string | null;
  matchedExercise?: string | null;
}

/** URL of a document's original file (video playback, image preview).
 *  The endpoint requires auth — pass documentFileHeaders() with it. */
export const documentFileUrl = (docId: string): string =>
  `${BASE}/api/documents/${docId}/file`;

export const documentFileHeaders = async (): Promise<Record<string, string>> => {
  const token = await getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

export const documentsApi = {
  list: (): Promise<UserDocument[]> =>
    api('/documents'),
  get: (docId: string): Promise<UserDocument> =>
    api(`/documents/${docId}`),
  reparse: (docId: string): Promise<{ documentId: string; parseStatus: string }> =>
    api(`/documents/${docId}/reparse`, { method: 'POST' }),
  delete: (docId: string): Promise<{ deleted: boolean; documentId: string }> =>
    api(`/documents/${docId}`, { method: 'DELETE' }),
  // Prompt 7B
  buildPlan: (docId: string): Promise<BuildPlanResponse> =>
    api(`/documents/${docId}/build-plan`, { method: 'POST' }),
  activatePlan: (docId: string, body: ActivatePlanBody): Promise<{ success: boolean; planId: string }> =>
    api(`/documents/${docId}/activate-extracted-plan`, {
      method: 'POST',
      body:   JSON.stringify(body),
    }),
};

export interface BuildPlanResponse {
  proposedPlan:   Record<string, any>;
  confidence:     ExtractionConfidence;
  documentId:     string;
  skeletonMode:   boolean;
  approxCostUsd:  number;
  latencySeconds: number;
}

export interface ExtractionConfidence {
  summary:                   string;
  high:                      string[];
  low:                       string[];
  assumptions:               Array<{ field: string; what_you_assumed: string; why: string }>;
  couldn_extract_sessions?:  boolean;
}

export interface ActivatePlanBody {
  planName?:    string;
  proposedPlan: Record<string, any>;
  startWeek?:   number;   // 1-based; omit to start from Week 1
  clientDate?:  string;   // athlete's local YYYY-MM-DD; anchors week boundaries
}

// ── Programs Library API ──────────────────────────────────────────────────────
export const programsApi = {
  list: (): Promise<{ active: any | null; archived: any[] }> =>
    api('/programs'),
  activate: (planId: string): Promise<{
    plan: any;
    prompt_resume_choice: boolean;
    last_active_week: number;
    total_weeks: number;
  }> =>
    api(`/programs/${planId}/activate`, { method: 'POST' }),
  /** Bug 1 fix: re-anchor saved_plans.startDate to a chosen week + sync profile.currentWeek */
  reactivate: (planId: string, startWeek: number): Promise<{ success: boolean; startDate: string; startWeek: number }> =>
    api(`/programs/${planId}/reactivate`, { method: 'POST', body: JSON.stringify({ startWeek }) }),
  rename: (planId: string, name: string): Promise<any> =>
    api(`/programs/${planId}`, { method: 'PUT', body: JSON.stringify({ name }) }),
  delete: (planId: string): Promise<{ deleted: boolean }> =>
    api(`/programs/${planId}`, { method: 'DELETE' }),
};

export const exerciseApi = {
  updateCategory: (
    programId: string, sessionId: string, exerciseId: string, category: string
  ): Promise<{ success: boolean; updatedSessions: number; category: string }> =>
    api(`/programs/${programId}/sessions/${sessionId}/exercises/${exerciseId}/category`, {
      method: 'PATCH', body: JSON.stringify({ category }),
    }),
  reorderExercise: (
    programId: string, sessionId: string, exerciseId: string,
    move: 'up' | 'down' | { newIndex: number }
  ): Promise<{ success: boolean; updatedSessions: number; direction: string | null; newIndex: number | null }> =>
    api(`/programs/${programId}/sessions/${sessionId}/exercises/${exerciseId}/order`, {
      method: 'PATCH',
      body: JSON.stringify(typeof move === 'string' ? { direction: move } : { newIndex: move.newIndex }),
    }),
  removeExercise: (
    programId: string, sessionId: string, exerciseId: string
  ): Promise<{ success: boolean; removedFromSessions: number; exercise: string }> =>
    api(`/programs/${programId}/sessions/${sessionId}/exercises/${exerciseId}`, {
      method: 'DELETE',
    }),
  /** P2b: Persist full fields[] array to current + future sessions. */
  updateExerciseFields: (
    programId: string, sessionId: string, exerciseId: string,
    fields: Array<{ type: string; unit?: string }>
  ): Promise<{ success: boolean; updatedSessions: number; fields: Array<{ type: string; unit?: string }> }> =>
    api(`/programs/${programId}/sessions/${sessionId}/exercises/${exerciseId}/fields`, {
      method: 'PATCH', body: JSON.stringify({ fields }),
    }),
};
