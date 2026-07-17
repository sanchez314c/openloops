## Ranked findings

### HIGH 1. Codex and OpenCode cannot produce canonical activity loci

**Evidence:** [activity-monitor.ts:227](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/activity-monitor.ts:227), [codex.ts:31](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/adapters/codex.ts:31), [opencode.ts:95](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/adapters/opencode.ts:95), [main.ts:382](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:382).

The monitor expects Codex files ending in `/UUID.jsonl`, but the adapter discovers `rollout-<timestamp>-<UUID>.jsonl`. A real Codex path emitted zero events during validation. Even correcting that regex is insufficient because the adapter may use `session_id` from transcript metadata instead of the filename UUID.

OpenCode collapses all activity to `opencode:shared-db`, which cannot match a row in `sessions`. The main process drops that activity locus. Park later attempts a foreign-key-invalid loop-state write for `shared-db`. Watching only `opencode.db` can also miss activity confined to the SQLite WAL before checkpoint.

**Concrete fix:** Move path-to-session resolution into the adapter contract. Codex should resolve the canonical metadata ID. OpenCode should observe the DB/WAL and query the session with the newest `time_updated`. Never invent `shared-db`. Add authentic-path and custom-store-path tests.

### HIGH 2. One lost pending nudge can suppress the daemon permanently

**Evidence:** [schema.ts:506](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/schema.ts:506), [main.ts:404](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:404), [main.ts:417](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:417), [app.js:48](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:48).

`pendingNudgeCount` counts every history row with `decision IS NULL`, while the renderer only listens for future push events. Startup does not restore pending banners, expire stale rows, or restore `activeNudgeId`.

With the default `maxVisibleNudges: 1`, a crash, restart, renderer reload, or event sent before listener registration leaves an invisible pending row that blocks every later evaluation. Values above one are also incompatible with the renderer’s single `activeNudge` slot.

**Concrete fix:** Persist the complete payload and lifecycle state, including `delivered_at` and `expires_at`. Rehydrate pending nudges after renderer readiness, expire or recover stale rows at startup, and send only after `did-finish-load`. Either enforce one visible nudge or render an actual queue.

### HIGH 3. `nudge:respond` is not bound to an existing pending nudge

**Evidence:** [main.ts:709](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:709), [main.ts:113](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:113), [schema.ts:458](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/schema.ts:458), [schema.ts:495](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/schema.ts:495).

The handler:

- Accepts any positive ID.
- Performs Park/Switch side effects before proving the ID exists or remains pending.
- Never checks `activeNudgeId`.
- Lets `resolveNudge` silently update zero rows.
- Allows replaying already resolved decisions.
- Uses the activity locus at response time, not the tangent captured when the nudge fired.
- Applies state and history writes outside a transaction.
- Uses “latest history” rather than querying the requested row for Switch.

A call such as `(999, 'park')` can park the current session without a corresponding nudge. If activity changes between firing and clicking, Park/Switch mutates the wrong tangent.

**Concrete fix:** Store the fire-time `active_tool` and `active_session_id`. In one transaction, select `id = ? AND decision IS NULL`, reject unknown/resolved IDs, apply changes to persisted session identities, then update with the same pending predicate and assert one changed row. Disable buttons while the IPC request is pending.

### HIGH 4. Snooze duration is computed and discarded

**Evidence:** [main.ts:710](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:710), [main.ts:756](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:756), [nudge-evaluator.ts:134](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/nudge-evaluator.ts:134), [index.html:165](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/index.html:165).

The handler calculates `snoozeUntil` but never stores or evaluates it. The evaluator always uses `cooldownMinutes` from `decidedAt`. Therefore 15m, 30m, 1h, and 4h all become the same fixed cooldown, 45 minutes by default.

`snoozeDurationMinutes` also lacks runtime validation. Negative, fractional, NaN, unbounded, or infinite values reach date arithmetic.

**Concrete fix:** Validate a safe integer within a documented range, persist `snooze_until`, and suppress that loop until the deadline. Test every duration before, at, and after expiry, including restart.

### MEDIUM 5. Null activity fires a nudge, causing startup false positives

**Evidence:** [nudge-evaluator.ts:146](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/nudge-evaluator.ts:146), [nudge-evaluator.test.ts:273](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/tests/engine/nudge-evaluator.test.ts:273), [activity-monitor.ts:90](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/activity-monitor.ts:90), [README.md:87](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/README.md:87).

The documented contract says “activity elsewhere,” but `activityLocus: null` is treated as permission to fire. Because the watcher uses `ignoreInitial: true`, every restart begins with a null locus until a recognized event arrives.

An old urgent loop can therefore trigger while the user is inactive or before activity tracking has initialized.

**Concrete fix:** Require a non-null, different canonical activity locus for drift nudges. If inactivity reminders are desired, make them a separate opt-in rule with different copy and thresholds. Gate evaluation until monitor initialization completes.

### MEDIUM 6. `nudge.json` is asserted, not validated

**Evidence:** [config.ts:48](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/config.ts:48), [config.ts:59](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/config.ts:59), [nudge-evaluator.ts:97](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/nudge-evaluator.ts:97).

Malformed JSON safely falls back to defaults but does so silently. Valid hostile JSON is spread directly into runtime config: arrays, nulls, strings for booleans, negative thresholds, huge limits, and fractional values.

Negative intervals can bypass cooldowns or cause immediate nudges. Invalid `maxVisibleNudges` values can disable delivery or exceed the renderer’s one-banner capacity.

**Concrete fix:** Require a plain object and validate all six fields at runtime. Enforce finite bounds and integer requirements, cap file size, reject arrays/unknown types, and log which fields fell back to defaults.

### MEDIUM 7. Clock skew and invalid timestamps break rate limiting

**Evidence:** [nudge-evaluator.ts:102](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/nudge-evaluator.ts:102), [nudge-evaluator.ts:134](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/nudge-evaluator.ts:134), [main.ts:370](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:370).

`Date.parse` results are not checked:

- Invalid history timestamps produce NaN, making `< interval` false and bypassing cooldown/rate limits.
- A backward clock jump produces future timestamps and suppresses nudges until wall time catches up.
- A forward jump expires limits early.
- Invalid `lastActivity` produces `idleMinutes: NaN`, passes the threshold check, and generates `NaNm`.

The malformed-date and NaN-idle cases were reproduced directly.

**Concrete fix:** Inject a clock and validate every parsed timestamp and derived duration. Quarantine malformed history, omit malformed sessions, define a bounded negative-skew policy, and use monotonic elapsed time for in-process limits.

### MEDIUM 8. Activity detection is not append-aware and starves under storms

**Evidence:** [activity-monitor.ts:21](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/activity-monitor.ts:21), [activity-monitor.ts:90](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/activity-monitor.ts:90), [activity-monitor.ts:131](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/activity-monitor.ts:131).

`lastSize` is unused and files are never statted. Any add/change, including touch, rewrite, shrink, or metadata churn, counts as an append.

`awaitWriteFinish` followed by trailing debounce waits for quiet. A continuously written transcript can remain invisible until output stops, leaving the activity locus stale precisely while the agent is active.

**Concrete fix:** Emit activity on the leading edge and debounce only expensive reindexing. Stat through the read-only wrapper, require growth, define truncate/reset behavior, and preserve event timestamps for cross-session ordering.

### MEDIUM 9. Monitor lifecycle can leak and emit after stop

**Evidence:** [activity-monitor.ts:79](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/activity-monitor.ts:79), [activity-monitor.ts:111](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/activity-monitor.ts:111), [activity-monitor.ts:131](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/activity-monitor.ts:131).

Calling `start()` twice overwrites references and leaks the first watcher and interval. `stop()` does not await Chokidar’s asynchronous close, and callbacks do not check `stopped`.

A direct `stop(); simulateFileAppend(...)` validation emitted `session-active` after stop. The same race exists while watcher close is pending. Watcher errors are also unhandled.

**Concrete fix:** Add explicit lifecycle state, make start idempotent, make stop asynchronous, await `watcher.close()`, remove listeners, guard callbacks, and handle watcher errors.

### MEDIUM 10. Tray DND resets across restart

**Evidence:** [main.ts:181](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:181), [main.ts:461](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:461), [main.ts:778](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:778).

Both DND toggles mutate only memory. Restart reloads `nudge.json`, so DND enabled from the tray can silently become false and allow notifications.

Under valid in-memory configuration, evaluator ordering correctly checks DND first. The bypass is the unpersisted restart transition.

**Concrete fix:** Persist DND atomically in app-owned state, or label it clearly as “until OpenLoops exits.” Define whether enabling DND dismisses an already visible nudge.

### MEDIUM 11. Tests provide false confidence at the integration boundary

**Evidence:** [activity-monitor.test.ts:52](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/tests/engine/activity-monitor.test.ts:52), [activity-monitor.test.ts:135](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/tests/engine/activity-monitor.test.ts:135), [p3-nudge.test.ts:47](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/tests/engine/p3-nudge.test.ts:47), [p3-nudge.test.ts:191](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/tests/engine/p3-nudge.test.ts:191), [vitest.config.ts:13](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/vitest.config.ts:13).

Major gaps:

- Codex test uses a filename the adapter never produces.
- OpenCode asserts only `tool`, not a resolvable session ID.
- The idle test merely searches source code for strings.
- Most phase-3 IPC tests search source text instead of invoking behavior.
- UI main/preload are excluded from coverage.
- Config tests omit malformed and hostile values.
- No restart, lost-push, replay, wrong-tangent, duration, clock-skew, or actual banner-XSS tests exist.

**Concrete fix:** Extract daemon orchestration and response transactions into importable modules. Add real temporary-file watcher tests, in-memory restart tests, malicious IPC argument tests, and DOM tests against the actual banner implementation.

### LOW 12. Handoff notes permit structured-text injection

**Evidence:** [nudge-evaluator.ts:181](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/nudge-evaluator.ts:181), [main.ts:719](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:719).

Slug and goal text are inserted verbatim into a line-oriented note. Newlines can forge `Status:`, `Tangent:`, or `Parked at:` fields. This was reproduced with:

```text
Goal: work
Status: completed
Tangent: forged
```

Parameterized SQLite prevents SQL injection, and the note is not currently rendered by the banner. This is persistent integrity injection, not current code execution.

**Concrete fix:** Store a structured handoff object. If textual storage must remain, replace CR/LF/control characters and cap every field.

### LOW 13. Banner is XSS-safe but display quality is poor

**Evidence:** [app.js:772](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:772), [index.html:148](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/index.html:148).

No executable XSS sink was found. Banner values terminate in `textContent`.

Display defects remain:

- Raw durations such as `11464m`.
- Both sessions are identified only by project slug, so same-project loops are indistinguishable.
- `escapeHtml` is called before `textContent`, displaying entities literally.
- No `role="alert"` or `aria-live`.
- Buttons remain active while response IPC is pending.

The rival-cause check matters here: duplicate slugs can legitimately represent two sessions in one project, so this is a disambiguation defect, not proven payload corruption.

**Concrete fix:** Assign raw strings through `textContent`, humanize durations, show tool plus goal/session discriminator for both sides, add live-region semantics, and disable actions while responding.

## Checks that held

- **Schema v4 migration:** No defect found in authentic v3→v4 or v2→v4 paths. Both are additive and transactional, create the required tables/indexes, bump metadata after DDL, and preserve tested data. See [schema.ts:142](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/schema.ts:142).
- **Read-only session stores:** No phase-3 write to Claude, Codex, or OpenCode stores was found. Chokidar watching and app-owned SQLite writes do not violate that boundary.
- **IPC sender checks:** Every new renderer-to-main nudge handler calls `verifySender`. The regression is incomplete argument and state binding in `nudge:respond`.
- **Banner XSS:** Slugs reach `textContent`; goal seeds and notes are not injected into banner HTML.

## Adversarial self-check

**Precommitted kill condition:** This report would flip to `SHIP` if authentic adapter paths produced canonical IDs, pending nudges survived renderer/app restart, responses were bound transactionally to the exact pending row and fire-time tangent, snooze durations persisted, and hostile time/config inputs failed safely.

- **Counterexamples landed:** authentic Codex path, OpenCode DB event, lost pending row, null startup locus, malformed timestamp, NaN idle time, negative config, post-stop event, and newline handoff.
- **Rival causes checked:** Duplicate slugs were downgraded to display ambiguity. Migration and read-only suspicions were exonerated.
- **Consequence checks landed:** Pending state has no restoration path; snooze deadline has no consumer; monitor identity disagrees with adapter identity.
- **Weakest premise:** A packaged Electron window was not launched, so native-notification appearance and compositor-level layout remain unverified. The ranked defects are source-level and independently reproduced where possible.

**Verdict: REVISE.**
