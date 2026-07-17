# Phase 2 Fix Ledger

| # | Finding | Verdict | Test file | Key test(s) |
|---|---------|---------|-----------|-------------|
| 1 | GLM#3/GPT#1 — Shell injection in brief.ts | FIXED | p2-security.test.ts | shSingle escaping, hostile sessionId/projectPath payloads (`;`, `\|\|`, backticks, quotes, spaces), working command for paths with spaces |
| 2 | GLM#1,#2/GPT#3 — HTML/attribute injection | FIXED | p2-renderer.test.ts | escapeAttr prevents attribute breakout (`"`, `'`, `<`, `>`, backtick), source verification of escapeAttr on all data-* attrs, escapeHtml on projectPath |
| 3 | GLM#7,#8/GPT#2,#4 — IPC hardening | FIXED | p2-security.test.ts, p2-renderer.test.ts | assertTool/assertState reject invalid values, sender verification on all handlers, contradictory snoozed-without-snoozeUntil rejected, navigation controls verified in source |
| 4 | GLM#5/GPT#7 — Classifier regex safety | FIXED | p2-security.test.ts | Malformed pattern skipped not fatal, compilePatterns rejects invalid regex, nested quantifiers rejected, goalSeed length capped |
| 5 | GLM#4/GPT#6 — Wire loadClassifierConfig | FIXED | p2-security.test.ts, p2-renderer.test.ts | User patterns affect split result (integration test), source verification of classifierConfig wiring |
| 6 | GLM#6/GPT#5 — Snooze expiry + state semantics | FIXED | p2-security.test.ts | Expired snooze reads as open, active snooze remains snoozed, bulk expired snooze normalized, exact-boundary test |
| 7 | GPT#10 — isActionableOrphan predicate | FIXED | p2-renderer.test.ts | resolved/dismissed/parked/active-snoozed excluded, expired-snoozed/open/urgent included, consistent count across all surfaces |
| 8 | GPT#8 — Schema version guard | FIXED | p2-security.test.ts | v4 refused, nonnumeric refused, negative refused, v2->v3 preserves data in transaction |
| 9 | GPT#9 — Anchor default classifier patterns | FIXED | p2-security.test.ts | "Implement the automated run button" -> MANUAL, "Document nightly build failures" -> MANUAL, legitimate patterns still match at start |
| 10 | GLM#9 — Stop re-parsing composite keys | FIXED | p2-renderer.test.ts | Source verification: cardEl.dataset.tool/sessionId used instead of split(':'), setLoopAction accepts tool/sessionId params |
| 11 | GLM#10 — Perf/lifecycle | FIXED | p2-security.test.ts, p2-renderer.test.ts | getSession single-row API returns correct session and null for missing, tray.destroy in source, tray show/hide refresh in source |
| 12 | GPT#11 — Tray Show/Hide label | FIXED | p2-renderer.test.ts | Source verification: mainWindow.on('show') and mainWindow.on('hide') wire tray menu rebuild |

## Sandbox Note

GLM#8 recommended `sandbox: true`. Implemented and verified: the preload API surface IS sandbox-safe (only contextBridge/ipcRenderer). However, Electron's sandboxed preloads cannot resolve user ESM imports (`./ipc-channels.js`), so `sandbox: false` was retained with documentation. Defense-in-depth compensates: will-navigate blocks non-file:// navigation, setWindowOpenHandler denies all popups, event.senderFrame origin verification on all IPC handlers.

## Test-Gap Backfill

| Area | Test file | Coverage |
|------|-----------|----------|
| getLoopStatesBulk 500-key boundary | p2-security.test.ts | 500 exact, 501 cross-boundary, duplicate keys |
| Hostile strings through render sinks | p2-renderer.test.ts | XSS in projectPath, attribute breakout in sessionId, HTML in goalSeed, CSS injection |
| Source verification (navigation, sandbox, tray) | p2-renderer.test.ts | 12 source-level assertions on main.ts/app.js |

## Numbers

- Tests before: 237
- Tests after: 342
- New tests: 105
- Coverage: 91.84% stmts, 85.85% branches, 96.93% functions
- tsc: clean
- Phase 1 regression: none (all 237 original tests pass)
