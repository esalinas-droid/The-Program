/**
 * sessionNames.ts — user-facing session titles.
 *
 * Internally sessions keep types like "Heavy Lower" / "Speed Upper" (colors,
 * filters and logs key off those strings and must not change). For display,
 * each session is titled by what it trains — "Lower Body", "Upper Body",
 * "Full Body" — with the intensity word (Heavy / Speed / Volume) shown only
 * as a small tag, and only on programs that really run heavy and light days.
 * On a program where every day infers "Heavy X", the word is noise and the
 * tag is dropped.
 */

/** Imported plans can store enum-style types ("SessionType.ME_LOWER",
 *  "FULL_BODY") whose dots/underscores defeat the word-boundary regexes
 *  below. Match against a spaced copy; display still uses the raw string. */
const matchable = (s: string): string =>
  (s || '').replace(/^SessionType\./i, '').replace(/[._]+/g, ' ').trim();

const INTENSITY_RULES: Array<{ re: RegExp; tag: string }> = [
  { re: /speed|dynamic effort|\bde\b/i,                    tag: 'Speed'  },
  { re: /repetition|rep effort|hypertrophy|volume/i,       tag: 'Volume' },
  { re: /heavy|max effort|\bme\b/i,                        tag: 'Heavy'  },
];

const FOCUS_RULES: Array<{ re: RegExp; title: string }> = [
  { re: /lower/i,                                  title: 'Lower Body' },
  { re: /upper/i,                                  title: 'Upper Body' },
  { re: /full body|total body/i,                   title: 'Full Body' },
  { re: /recovery|conditioning|gpp|mobility/i,     title: 'Conditioning' },
  { re: /event|strongman/i,                        title: 'Event Training' },
];

export function intensityOf(sessionType: string): string | null {
  const t = matchable(sessionType);
  for (const { re, tag } of INTENSITY_RULES) if (re.test(t)) return tag;
  return null;
}

/** True when the plan's session types span more than one intensity class
 *  (e.g. Heavy days alongside Speed or Volume days). */
export function planHasIntensitySplit(planSessionTypes?: string[] | null): boolean {
  if (!planSessionTypes || planSessionTypes.length === 0) return false;
  const classes = new Set<string>();
  for (const t of planSessionTypes) {
    const i = intensityOf(t);
    if (i) classes.add(i);
  }
  return classes.size >= 2;
}

export interface SessionDisplay {
  /** What the session trains: "Lower Body", "Upper Body", "Full Body", … */
  title: string;
  /** Small intensity tag ("Heavy" / "Speed" / "Volume") or null to hide. */
  tag: string | null;
}

/**
 * Display parts for a sessionType.
 * - Unknown types (imported objectives, "Tracker Session") pass through as-is.
 * - The tag shows when the plan is known to run heavy and light days
 *   (planSessionTypes spans 2+ intensity classes). Without plan context,
 *   Speed/Volume still show (they only exist on split programs) but a bare
 *   "Heavy" is dropped.
 */
export function sessionDisplay(
  sessionType: string,
  planSessionTypes?: string[] | null,
): SessionDisplay {
  const raw = (sessionType || '').trim();
  if (!raw) return { title: 'Training', tag: null };

  const m = matchable(raw);
  let title: string | null = null;
  for (const { re, title: t } of FOCUS_RULES) {
    if (re.test(m)) { title = t; break; }
  }
  if (!title) return { title: raw, tag: null };

  const intensity = intensityOf(raw);
  if (!intensity) return { title, tag: null };

  const split = planSessionTypes != null
    ? planHasIntensitySplit(planSessionTypes)
    : intensity !== 'Heavy';
  return { title, tag: split ? intensity : null };
}

/** One-line label: "Lower Body" or "Lower Body · Speed". */
export function sessionDisplayLabel(
  sessionType: string,
  planSessionTypes?: string[] | null,
): string {
  const { title, tag } = sessionDisplay(sessionType, planSessionTypes);
  return tag ? `${title} · ${tag}` : title;
}
