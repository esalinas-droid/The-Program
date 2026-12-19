# The Program — project notes for Claude

Fitness app: FastAPI backend (`backend/`) + Expo SDK 54 / React Native frontend
(`frontend/`). Hosted on Emergent at https://the-program-app.emergent.host.
Launch target: Jan 6, 2027. Next phase: trainer-facing features (trainers
upload/build programs for their clients).

## AI unit costs — feed these into pricing

Measured Dec 19, 2026 on `claude-sonnet-5-5` ($3/M input, $15/M output tokens;
estimator in `backend/services/plan_extractor.py:_approx_cost`). Costs scale
with document size and will change if the model or prices change — re-measure
before finalizing prices.

| Operation | Approx cost per use | Notes |
|---|---|---|
| Document import — simple (no per-week tabs) | ~$0.12 | One whole-document pass |
| Document import — week-by-week (xlsx with 3+ week tabs) | ~$0.44 for a 10-week file | ≈ base $0.12 + ~$0.03/week; per-week calls capped at 16, so worst case ≈ $0.60 |

**Real numbers beat these estimates:** every import's actual cost is logged in
Mongo collection `llm_extractions` (field `approx_cost_usd`, plus input/output
chars, latency, success). Query it for true averages across real user files
before setting prices.

Other AI features also spend per call but do NOT log cost yet: coach chat,
insights, weekly summaries, AI plan generation (`rag_plan_generator.py`), and
vision parsing of image uploads (`vision_parser.py`). If pricing needs their
unit costs, add cost logging there first.

Pricing context: users (and later, trainers' clients) may import several
documents, and re-running "Build Plan" on the same document costs the same
again — there is no extraction cache.

## Working rules for this repo

- Develop on branch `claude/gallant-hamilton-yqzepc`; merge to `main` only on
  Eric's explicit go-ahead (merge via a throwaway `deploy-main-N` branch).
- Be frugal with Emergent republishes: batch changes, test fully, one combined
  deploy per batch. Always write out the full verbatim message for Eric to
  send Emergent, and tell Emergent not to patch code in its workspace.
- Phone updates ship by EAS OTA (channel `production`) with temporary runtime
  pins in `frontend/app.json` that must NEVER be committed — restore with
  `git checkout -- frontend/app.json` after every `eas update`.
- Frontend `tsc --noEmit` baseline: 44 pre-existing errors — don't add new ones.
