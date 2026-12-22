/**
 * (tabs)/coach.tsx — Pocket Coach as a first-class tab (center slot).
 *
 * The screen itself lives at app/tools/coach.tsx and still serves the
 * seeded deep links (AskCoachButton etc. push /tools/coach with params);
 * this tab renders the same component, so conversations stay in sync
 * through the same stored state and APIs.
 */
export { default } from '../tools/coach';
