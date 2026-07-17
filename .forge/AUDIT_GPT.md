# OpenLoops Phase-1 Audit (GPT 5.5)

Blind independent audit of the phase-1 read-only session-transcript indexer.
Scope: `src/`, `tests/`, `package.json`. Method: full read of every source and
test file, baseline suite run (114/114 passing), TypeScript compilation check,
then focused in-memory counterexamples against the index contract. Adversarial
`attack` pass applied to all draft findings before ranking.

Audit ran in a read-only sandbox; this report was reconstructed from the
session transcript (`audit_gpt_stdout.log`) because the sandbox rejected file
writes. All counterexample outputs below are verbatim from the log.

Verdict: **REVISE, do not ship.**

---

## CRITICAL

### GPT #1. Incremental Claude indexing replaces cumulative message/warning counts with delta counts
`claude.ts:146-159`, `schema.ts:118-123`

On incremental parse (`startByte > 0`), `acc.messageCount` counts only the
appended tail. `persistParsedSession` writes that delta straight into
`message_count` via `upsertSession`, which uses unconditional `SET` on
conflict. After every append-and-reindex, the stored count collapses to the
delta. Same defect corrupts `parse_warnings`.

Counterexample confirmed: in-memory upsert of `messageCount: 2` then
`messageCount: 3` yields `{"message_count":3}` -- the second write
unconditionally overwrites, so an incremental delta of 3 replaces a
cumulative count of (2 + 3 = 5).

The existing test (`indexer.test.ts:141-143`) asserts `messageCount === 2`
for the delta and never reads the DB value back, codifying the bug.

**Fix.** Either: (a) treat incremental results as deltas at persist time
(`message_count = sessions.message_count + @delta`); or (b) always full-parse
Claude (the streaming parser never whole-file loads). Add a test that asserts
the DB value after append+reindex equals the true total.

---

### GPT #2. Checkpoints advance past incomplete JSONL fragments and bytes appended during the EOF/stat race
`claude.ts:161-177`, `indexer.ts:367-377`

`byteOffset` is always set to `currentStat?.size ?? session.fileSize` -- the
full file size at persist time. If the file lacks a trailing newline, readline
emits the unterminated line in pass N, and pass N+1 starts mid-line,
producing a JSON parse failure and a silently dropped message.

Additionally, `currentStat` is taken at persist time, which may be after new
bytes were appended during parsing. The checkpoint then points past data that
was never parsed, permanently skipping those bytes on the next incremental
run.

**Fix.** Track `byteOffset` as the position of the last consumed newline,
not the file size. Stat before parse, not after.

---

## HIGH

### GPT #3. opencode WAL updates can remain invisible
Reindexing and watch inspect only the main DB file mtime/path. WAL-mode
changes may not update the main DB file mtime until a WAL checkpoint occurs.
Combined with the `journal_mode = WAL` pragma on a readonly connection
(see GLM C1), opencode sessions can silently disappear or show stale data.

---

### GPT #4. Valid JSON with malformed shapes crashes Claude/Codex parsers
A JSONL line containing valid JSON but a wrong shape (`null`, a number,
an array, `{"type": "user", "message": null}`) passes `JSON.parse` but
causes property access on `undefined` to throw. The Claude adapter accesses
`obj.type`, `obj.timestamp`, `obj.message.content` without shape guards.
Codex accesses `obj['payload']` properties similarly.

**Fix.** Add shape guards after `JSON.parse`: verify `obj` is a non-null
object before accessing properties. Count shape failures as `parseWarnings`.

---

### GPT #5. Date-only `--to` excludes most of that day; "today" is silently UTC
`scan.ts:26-30`, `query.ts:45-51`

`resolveRange({to: '2026-07-15'})` produces `to: '2026-07-15T00:00:00.000Z'`
-- midnight at the *start* of that day, excluding all sessions from that day.

Counterexample confirmed:
`resolveRange({from:"2026-07-01",to:"2026-07-15"})` =>
`{"from":"2026-07-01T00:00:00.000Z","to":"2026-07-15T00:00:00.000Z"}`

`resolvePreset('today')` uses UTC midnight, not local midnight. A user in
UTC-8 at 16:00 local sees the wrong day.

**Fix.** Date-only `--to` must mean end-of-day (`T23:59:59.999Z`).
`resolvePreset('today')` must compute local midnight bounds projected to UTC.

---

### GPT #6. Default idle-orphan detection is impossible (contradictory thresholds)
`types.ts:97-99`, `orphan.ts:89`

`livenessThresholdMinutes = 15`: session is live if age <= 15 minutes.
`idleThresholdMinutes = 30`: session is idle if age >= 30 minutes.

For `idle_with_incomplete_todos` to fire, a session must be live AND idle:
`session.live && idle >= 30`. But `session.live` requires age <= 15. No
session can be both <= 15 min old AND >= 30 min idle. The bucket is
unreachable with default config.

**Fix.** Rethink the predicate. idle-orphan should fire when a session is
recent enough to matter (within a broader window) but has been idle beyond
the idle threshold. Document the intended semantics.

---

### GPT #7. Watch has no timer-based transitions; suppresses first-seen-dead orphan events
`watch.ts:54,119-134`

`todayRange` is computed once at startup and never refreshed (crosses midnight
silently). Session transitions to idle/dead are only detected when a file-
system event triggers reindex. A session can go idle without any fs event --
the watch never fires those transitions.

`orphan_detected` only fires `if (prev?.live)` -- a session first discovered
as dead (created in a prior run but unseen until now) has no `prev` and
never emits.

**Fix.** Add a periodic timer to recheck session states. Refresh
`todayRange` per cycle. Emit orphan events for first-seen-dead sessions.

---

### GPT #8. Empty todo snapshots collapse into "no todo data"; stale todos survive full reparse
`orphan.ts:100-109`, `indexer.ts:352`

If an agent writes `replaceTodos(session, [], ts)` -- an explicit empty
snapshot -- the todos table has zero rows for that session. `querySessions`
returns `latestTodos: null`, and orphan detection classifies it as
`no_todo_data`. The distinction between "agent explicitly cleared all todos"
(work is done) vs "agent never used TodoWrite" (unknown state) is lost.

Counterexample confirmed: after `replaceTodos(s, [{...}], t1)` followed by
`replaceTodos(s, [], t2)`, the session has `latestTodos: null` and
is classified as `no_todo_data`.

Additionally, `persistParsedSession` only calls `replaceTodos` when
`parsed.latestTodos` is non-null (`indexer.ts:352`). On a full reparse of
a file where TodoWrite was removed (edited JSONL, log rotation), stale
todos from a previous parse survive in the DB.

**Fix.** Distinguish empty-vs-absent. Store a marker or always call
`replaceTodos` on full reparse (even with an empty array). For orphan
detection, treat explicit empty as "work done" not "no data".

---

### GPT #9. Filesystem walker follows symlinks outside the configured store
`readonly.ts:112-128`

`findFiles` uses `statFileSync` which calls `statSync`, which follows
symlinks. A symlink inside a session store pointing at `/` causes unbounded
traversal. The doc comment says "Does NOT follow symlinks" -- false.

**Fix.** Use `lstatSync` or `readdir({ withFileTypes: true })` and check
`isSymbolicLink()`. Skip symlinks.

---

### GPT #10. `scan` awaits full-history indexing; today-first response is dead code
`scan.ts:49`, `indexer.ts:246-298`

`runScan` calls `indexer.index()` (full pass) synchronously. `indexToday`
exists but is never called. The README promise of "today-first background
indexing" is not implemented. On a machine with 100k sessions, `loops scan`
blocks until every file is indexed.

**Fix.** Wire `indexToday` as a pre-pass in `runScan`, render results, then
optionally continue with the full backlog.

---

## ADDITIONAL

**Cross-tool session-ID collisions.** `sessions.session_id` is `TEXT
PRIMARY KEY` without a tool qualifier. If Claude and Codex produce the same
UUID (possible with synthetic/test data), the second upsert overwrites the
first, producing a hybrid row. Counterexample confirmed: upserting
`sessionId:"same"` with tool `claude` then `codex` yields one row with
tool `claude` but `message_count` from the codex upsert.

**Codex stream errors swallowed as success.** `codex.ts:167`:
`stream.on('error', () => resolve())`. A genuinely unreadable file yields
messageCount=0, goalSeed=null, persisted as a real session. Claude's adapter
handles `ERR_OUT_OF_RANGE` specifically; Codex resolves on any error.

**Lossy Claude project-path decoding.** `slugToPath` replaces every `-` with
`/`. Any real path component containing a hyphen is mis-reconstructed.

**Codex filename regex over-match.** `codex.ts:34` regex `T[\d-]+` is
greedy on digits and hyphens. An all-digit UUID prefix causes mis-split.

**Misleading progress counts.** When `needsReindex` returns `false`,
`indexedFiles++` is incremented but no `session_indexed` event fires. The
progress message `Indexed N/M` counts skipped files as indexed, inflating
the apparent work done.

---

## Validation

- 114/114 tests passed.
- TypeScript compilation passed.
- Focused counterexamples confirmed: aggregate overwrite, hybrid rows from
  ID collisions, empty-snapshot misclassification, offset-time misfiltering,
  and the date-only upper-bound bug.
- Adversarial pass exposed gaps hidden by tests that assert intermediate
  delta objects rather than persisted outcomes.

END OF LINE.
