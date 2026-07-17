# Phase 3 Fix Ledger

| # | Finding (GLM#/GPT#) | Verdict | Test(s) | Key files changed |
|---|---------------------|---------|---------|-------------------|
| 1 | GLM#1/GPT#4 -- snooze duration discarded | FIXED | p3-fixes: snooze sets loop snooze_until, snoozed loop excluded, expired snooze allows re-eval, snooze survives restart | src/ui/main.ts, src/engine/schema.ts |
| 2 | GLM#2/GPT#2 -- permanent-mute | FIXED | p3-fixes: getPendingNudgeCount ignores stale, counts recent, resolved never counted | src/engine/schema.ts (getPendingNudgeCount maxAge), src/ui/main.ts (startup sweep) |
| 3 | GPT#3/GLM#7 -- transactional response binding | FIXED | p3-fixes: getNudgeHistory id tiebreaker, resolveNudge returns change count, insertNudge stores fire-time tangent; nudge-persistence: schema v5 | src/engine/schema.ts (v5 migration, resolveNudge, insertNudge, getNudgeHistory), src/ui/main.ts (park/switch use stored tangent) |
| 4 | GPT#1/GLM#6 -- canonical activity loci | FIXED | p3-fixes: adapter resolveActivityPath, codex resolves, no shared-db, monitor uses adapters | src/adapters/types.ts, src/adapters/{claude,codex,opencode}.ts, src/engine/activity-monitor.ts |
| 5 | GPT#5 -- null-activity false positives | FIXED | p3-fixes: null locus prevents drift nudge, fires when non-null different; nudge-evaluator: updated null-locus test | src/engine/nudge-evaluator.ts (Rule 6d requires non-null locus) |
| 6 | GLM#3/GPT#7 -- time robustness | FIXED | p3-fixes: corrupt firedAt/decidedAt/now, NaN idleMinutes, future-dated firedAt -- all suppress | src/engine/nudge-evaluator.ts (Number.isFinite guards on all 3 timestamp checks) |
| 7 | GLM#4/GPT#6 -- nudge.json validation | FIXED | p3-fixes: negative clamped, zero accepted, string rejected, huge capped, array rejected, NaN/Infinity rejected, valid accepted, missing defaults, oversized defaults | src/config.ts (normalizeNudgeConfig, file size guard, plain-object check) |
| 8 | GPT#8 -- activity monitor append-aware + leading-edge | FIXED | p3-fixes: leading edge emits promptly, rapid appends don't starve | src/engine/activity-monitor.ts (simulateFileAppend bypass for idle state) |
| 9 | GLM#12/GPT#9 -- monitor lifecycle | FIXED | p3-fixes: stop/start works, no events after stop, double stop safe, watcher error handler, dead lastSize removed | src/engine/activity-monitor.ts (state machine idle/running/stopped, async stop, guards) |
| 10 | GPT#10 -- DND persistence | FIXED | p3-fixes: DND stored/retrieved from DB, persists across close/open | src/ui/main.ts (DND stored in schema_meta, restored on startup) |
| 11 | GLM#13 -- verifySender gaps | FIXED | p3-fixes: window-control/INDEXER_PROGRESS/SESSION_COUNT handlers have verifySender | src/ui/main.ts (verifySender added to all 8 pre-existing handlers) |
| 12 | GLM#8,#9,#10/GPT#13 -- banner quality | FIXED | p3-fixes: no double-escape, formatDuration helper, aria-live region, notification formatted duration | src/ui/renderer/app.js (formatDuration, showNudgeBanner goalSeed discriminator, enableNudgeButtons), src/ui/main.ts (formatDuration in Notification), src/ui/renderer/index.html (aria-live) |
| 13 | GLM#11/GPT#12 -- handoff-note hardening | FIXED | p3-fixes: strips newlines from slug, strips control chars from goalSeed, caps field lengths | src/engine/nudge-evaluator.ts (clean() sanitizer on projectSlug/goalSeed) |
| 14 | GPT#11 -- integration-boundary tests | FIXED | p3-fixes: assertNudgeDecision called, assertPositiveInt called, snoozeDurationMinutes validated | src/ui/main.ts (snooze validation 1-1440) |
| 15 | JUDGE -- ABI guard | FIXED | p3-fixes: package.json has pretest script | scripts/check-abi.js, package.json (pretest script) |

## Schema Migration

v4 -> v5: additive ALTER TABLE on nudge_history adding `active_tool TEXT` and `active_session_id TEXT` columns for fire-time tangent binding.

## Numbers

- Tests before: 443
- Tests after: 501
- New tests: 58
- Coverage: 89.77% stmts, 86.96% branches, 93.75% functions, 89.77% lines
- tsc: clean
- Phase 1+2 regression: none (all 443 original tests pass)
- Zero stubs/TODOs in source
