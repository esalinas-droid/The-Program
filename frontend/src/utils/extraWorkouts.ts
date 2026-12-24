/**
 * Extra workouts (week-0 quick-logger entries) — shared display helpers.
 */

/**
 * The chosen name of an extra workout, from its logs' sessionType.
 * The quick logger's default session title is just the date ("Thu Dec 24") —
 * that's not a chosen name, so surfaces fall back to their generic label then.
 */
export function extraWorkoutName(logs?: any[]): string | undefined {
  const t = String(logs?.[0]?.sessionType || '').trim();
  if (!t || t === 'Tracker Session') return undefined;
  if (/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}$/i.test(t)) return undefined;
  return t;
}
