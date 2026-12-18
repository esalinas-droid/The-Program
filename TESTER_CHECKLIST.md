# The Program — Tester Checklist

Updated Dec 18. Covers the full app, with the newest changes marked **[NEW]**.
Test on a phone with the TestFlight build (iOS) or APK (Android) — fully close
and reopen the app twice first so it picks up the latest update. Where noted,
also check the web preview in a browser.

For every item: note what you expected, what happened, and the screen you were
on. Screenshots help.

---

## 1. Sign-up & sign-in

- [ ] Create a new account with email + password. Password under 8 characters is rejected with a clear message; missing name is rejected.
- [ ] **[NEW]** The Create Account screen shows an **unchecked** box: "Email me training tips, updates and offers." Leave it unchecked, register, then check Settings — marketing emails should show OFF.
- [ ] **[NEW]** Register a second account with the box ticked — Settings should show marketing emails ON.
- [ ] **[NEW]** Tap Terms of Service and Privacy Policy on the sign-in screen — both open pages at theprogramapp.com.
- [ ] Welcome email arrives; **[NEW]** its "Open The Program" button links to theprogramapp.com.
- [ ] Sign in with Apple (iOS only) and Google work.
- [ ] Wrong password shows "Invalid email or password," not a crash or silence.
- [ ] Forgot-password flow sends a reset and the reset works.
- [ ] Sign out and sign back in — your data is still there.
- [ ] **[NEW]** With a screen reader (VoiceOver/TalkBack), the sign-in screen reads every button, link, and input by name; password fields offer autofill.

## 2. Onboarding — "Build me a program"

- [ ] Pick Build, answer the intake (goal, experience, lifts, training days, equipment), and a 12-month program is generated.
- [ ] **[NEW]** Choose "None of the above" for specialty equipment — the finished program contains NO belt squats, bands, chains, specialty bars, sleds, reverse hypers, or GHRs anywhere. Spot-check several weeks.
- [ ] Choose equipment you do have — those movements appear.
- [ ] **[NEW]** Your intake lifts (e.g., squat 225 / bench 185 / deadlift 275 / press 115) appear as your starting estimated maxes on the Track tab, not zeros.
- [ ] **[NEW]** Pick a start date a few days out — the calendar shows nothing scheduled before it, and you get no "missed sessions" nag for days before it.
- [ ] **[NEW]** On web: the "Program Rebuilt" confirmation and other alerts actually appear in the browser.
- [ ] **[NEW]** The body-map (anatomy) images are clearly visible, and nothing overlaps the Done button on that step.
- [ ] "Use previous answers" works when rebuilding.

## 3. Onboarding — "Just track"

- [ ] Pick the tracking path — you land in tracker mode with no program.
- [ ] **[NEW]** A tracking-only account never grows a surprise auto-generated program: Home, Schedule, and Track show tracker content only (no block progress, no program recap, no completion %).
- [ ] **[NEW]** A tracking-only account gets no weekly review, and no review is generated for a week with zero training.

## 4. Today tab (program mode)

- [ ] Today shows the right session for your schedule, with the correct block name.
- [ ] **[NEW]** The block name here matches the Track tab and the Current Block screen exactly.
- [ ] **[NEW]** Speed/dynamic-effort days: the header text percentages match the prescribed loads (squats ~55%, pulls ~65%).
- [ ] Logging sets: weight, reps, RPE save and survive leaving/reopening the app.
- [ ] Last-used weights appear pre-filled from your previous session of the same lift.
- [ ] Finish Session produces the recap; the day shows as finished; it rolls over correctly at midnight.
- [ ] Rest-day and pre-start days render sensibly.

## 5. Tracker sessions (tracker mode)

- [ ] Start a session, add exercises, log sets of each type (weight×reps, timed, distance).
- [ ] **[NEW]** The add button says "Add set"/"Add trip" (no stray plus signs).
- [ ] **[NEW]** Back out with unsaved sets — you get a warning instead of silent data loss. Works on web too.
- [ ] **[NEW]** Timed sets (e.g., a 60-second plank) show their time again when you reopen the session.
- [ ] **[NEW]** Finishing a tracker session does NOT mark a program day finished, and tracker sets never appear in program week stats, schedule dots, or completion rates.

## 6. Timer & tools

- [ ] Stopwatch and countdown both run, in foreground and after backgrounding the app.
- [ ] **[NEW]** When a countdown finishes, the button offers RESTART and restarts cleanly.
- [ ] **[NEW]** The workout timer doesn't leak between tracker and program sessions (start one in each mode; they don't share elapsed time).
- [ ] Plate Loader: enter a target weight and bar — plate math is right for both lb and kg, including odd targets.

## 7. Pocket Coach

- [ ] Ask it about today's session — it answers with your actual program context.
- [ ] **[NEW]** Log a few sets, then ask about your session — it references the sets you actually logged, with your real RPEs. It should never invent an RPE of 7 for sets you didn't rate (note: sets logged before Dec 18 may still carry stored 7s).
- [ ] Ask it before logging anything — it should say nothing is logged yet, not fabricate work.
- [ ] Coach can add an exercise to your day when asked.
- [ ] Voice playback of responses respects the auto-play setting.

## 8. Track tab & progress

- [ ] Estimated maxes chart and history update after logging heavy sets.
- [ ] **[NEW]** AVG EFFORT shows "—" rather than 0 when there's no data.
- [ ] **[NEW]** Block progress ("Week X of Y", "Block N of M") matches your real plan structure, with the real block name.
- [ ] **[NEW]** In tracker mode: header reads "Tracker mode · your own programming," no Block Progress section, no Program tab.
- [ ] PRs are detected and badges awarded.

## 9. Current Block screen

- [ ] **[NEW]** Opens with your real block: name, phase, week range, goal, progression logic, risk areas, key exercises, and the week-by-week session pills (deload weeks marked). No placeholder text, no fake trends, no "+ chains" copy.
- [ ] Today's position in the block is highlighted correctly.

## 10. Schedule / calendar

- [ ] Month view marks logged days, finished days, and planned sessions correctly.
- [ ] **[NEW]** No events before your program start date.
- [ ] **[NEW]** Tracker-mode accounts see their logged tracker days — not program placeholders — and the screen never flashes program content while loading.
- [ ] Day detail shows the right session types for that date.

## 11. Form videos & uploads

- [ ] Upload a form-check video — it's recognized as a form example and prompts for/keeps a name.
- [ ] Photos upload likewise; files are viewable after upload.
- [ ] Camera permission denial is handled with a clear message (not a crash).

## 12. Weekly review & recap

- [ ] After a real training week, the weekly review generates with correct session counts, RPE, and PRs.
- [ ] **[NEW]** A week with no training produces no review, and tracking-only accounts never get one.
- [ ] Home recap link appears only in program mode.

## 13. Groups / leaderboard

- [ ] Create/join a group with a code; leaderboard populates.
- [ ] **[NEW]** The share message says "Download: theprogramapp.com."
- [ ] **[NEW]** Share-card footers read "theprogramapp.com."

## 14. Settings

- [ ] **[NEW]** Version shows 1.0.3.
- [ ] Marketing email toggle reflects your sign-up choice and saves changes.
- [ ] Units (lb/kg) switch applies everywhere (Today, Track, Plate Loader).
- [ ] Switch to a program / switch to tracking flows work and don't orphan data.
- [ ] Sign out clears the session; deleted local state doesn't resurrect stale "finished today" flags.

## 15. Cross-cutting

- [ ] Kill and relaunch mid-session — logged sets, timer state, and finished flags all survive.
- [ ] Airplane mode: logging queues gracefully and syncs when back online.
- [ ] Day rollover at midnight resets Today without mixing days.
- [ ] Web preview matches phone behavior for the flows above (alerts, confirm dialogs, version footer).

---

### Known / expected

- Sets logged **before Dec 18** may show RPE 7 even if you never rated them — old stored data, not a bug.
- The welcome-email **sender** address may still read @theprogram.app — separate from the link fix, governed by email configuration.
