# Fix Ledger -- Phase 1 Audit Round

## Findings

| ID | Finding | Verdict | Test(s) | Source Files |
|----|---------|---------|---------|--------------|
| C1 | opencode WAL pragma on readonly connection | FIXED | opencode.test.ts: DELETE-mode DB discover + parse | src/adapters/opencode.ts |
| C2 | Incremental reindex overwrites cumulative message_count | FIXED | indexer.test.ts: cumulates message_count, cumulates parse_warnings | src/engine/schema.ts, src/engine/indexer.ts, src/adapters/claude.ts, src/adapters/types.ts |
| H1+M4 | Byte-offset resume: size-equality short-circuit wrong | FIXED | indexer.test.ts: no-trailing-newline, same-size-different-content; claude.test.ts: mtime-based reparse | src/adapters/claude.ts, src/engine/indexer.ts |
| H2 | Timestamp normalization: raw offset/mixed-precision | FIXED | claude.test.ts: offset-format, mixed-precision, invalid, TodoWrite; codex.test.ts: offset, mixed, invalid | src/adapters/claude.ts, src/adapters/codex.ts |
| H3+GPT#5 | Date semantics: 'today' = UTC not local; date-only --to | FIXED | query.test.ts: local-day boundary; scan.test.ts: date-only --to end-of-day, explicit-time preservation | src/engine/query.ts, src/cli/scan.ts, src/engine/indexer.ts |
| H4 | findFiles follows symlinks | FIXED | readonly.test.ts: symlinked dir not followed, symlinked file skipped | src/fs/readonly.ts |
| GPT#4 | Valid-JSON-wrong-shape crashes parsers | FIXED | claude.test.ts: null/number/array lines; audit-findings.test.ts: codex shape guards | src/adapters/claude.ts, src/adapters/codex.ts |
| GPT#6 | Contradictory liveness/idle thresholds | FIXED | audit-findings.test.ts: idle-orphan bucket fires | src/types.ts, src/engine/orphan.ts |
| GPT#8 | Empty todo snapshot misclassified; stale todos survive | FIXED | audit-findings.test.ts: empty-vs-absent distinction, stale todo clearing | src/engine/schema.ts, src/engine/query.ts, src/engine/indexer.ts |
| #10 | Cross-tool session-ID collisions | FIXED | schema.test.ts: composite PK tests; query.test.ts: cross-tool same ID | src/engine/schema.ts, src/engine/query.ts, src/engine/indexer.ts |
| #11 L3+GPT#10 | Today-first indexing is dead code | FIXED | scan.test.ts: default today-only, --full flag indexes all | src/cli/scan.ts, src/cli/main.ts |
| M2 | opencode optional tables crash | FIXED | opencode.test.ts: parse with missing session_message/session_input | src/adapters/opencode.ts |
| M3 | Codex stream errors swallowed as success | FIXED | audit-findings.test.ts: codex stream error handler | src/adapters/codex.ts |
| M5 | Codex filename regex over-match all-digit UUID | FIXED | codex.test.ts: all-digit UUID prefix discovery | src/adapters/codex.ts |
| M6 | Codex identity id vs session_id | FIXED | audit-findings.test.ts: session_id preferred over id | src/adapters/codex.ts |
| L1 | slugToPath lossy | FIXED | audit-findings.test.ts: cwd override from JSONL | src/adapters/claude.ts, src/adapters/types.ts, src/engine/indexer.ts |
| L4+GPT#7 | Watch: stale todayRange, no timer, first-seen-dead | FIXED | watch.test.ts: todayRange refresh, idle timer, first-seen-dead event | src/cli/watch.ts |
| L5 | Duplicate test file | FIXED | (removed tests/fs/read-only.test.ts) | tests/ |
| L6 | parse_warnings not selected | FIXED | query.test.ts: parse_warnings in SELECT | src/engine/query.ts |
| L7 | opencode fileSize 0 on stat race | FIXED | opencode.test.ts: fileSize matches real stat | src/adapters/opencode.ts |
| M1/#21 | Widen read-only structural guarantee test | FIXED | readonly.test.ts: widened node:fs scan, mutating pragma check | tests/fs/readonly.test.ts |

## Deferred

| ID | Finding | Reason |
|----|---------|--------|
| L2 | no-todo flood (phase-2 automated classifier) | Deferred per concept doc; no code change needed in phase 1 |
| GPT "misleading progress counts" | Progress UI polish | Deferred -- not a correctness bug in scan output; `indexedFiles` counts skipped + indexed which is semantically "processed" |
