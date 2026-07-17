# OpenLoops Phase-1 Audit (GLM)

Blind independent audit of the phase-1 read-only session-transcript indexer.
Scope: `src/`, `tests/`, `package.json`. Method: full read of every source and
test file, plus a full `npm test` run (114/114 passing) and a coverage run
(88.5% statements, 80.2% branches). No probes were permitted to complete, so
one finding (the opencode WAL issue) is flagged unverified-by-probe below.

Findings are ranked by impact x likelihood. Every item lists severity,
`file:line`, root cause, and a concrete fix.

---

## CRITICAL

### C1. opencode adapter sets `journal_mode = WAL` on a readonly connection (read-only violation + likely silent total failure)
`src/adapters/opencode.ts:64-66`

```ts
const db = new Database(dbPath, { readonly: true });
db.pragma('journal_mode = WAL');
return db;
```

Two distinct problems.

(a) **Read-only guarantee violation.** `PRAGMA journal_mode = WAL` is a
write-class operation. It attempts to create or modify the `-wal`/`-shm`
sidecar files beside the user's `opencode.db`. The structural guarantee test
(`tests/fs/readonly.test.ts:45`) only greps for `import ... from 'node:fs'`,
so write attempts issued through `better-sqlite3` bypass the guarantee
entirely. The read-only claim in `README.md:52` ("session stores are never
written to") is not enforced for this path.

(b) **Functional failure.** Setting `journal_mode` on a readonly connection
is rejected by SQLite when the database is not already in WAL mode
("attempt to write a readonly database"). That throw is swallowed by the
empty `catch {}` at `opencode.ts:67-69`, so `openDb` returns `null`,
`discover()` returns `[]` (`opencode.ts:74`), and `parse()` returns `null`
(`opencode.ts:120`). Result: every opencode session silently disappears
with zero error surfaced.

The test masks this. `tests/adapters/opencode.test.ts:18` pre-runs
`db.pragma('journal_mode = WAL')` on a writable handle when building the
fixture, so the test DB is already in WAL mode and the adapter's second SET
is a near-no-op that succeeds. A real `opencode.db` in rollback (DELETE)
journal mode would break the adapter completely.

**Status: UNVERIFIED-BY-PROBE.** I attempted an empirical probe against
better-sqlite3 to confirm the throw on a non-WAL readonly DB; the probe was
not allowed to run. The conclusion rests on SQLite/better-sqlite3 documented
semantics plus the fact that the test fixture pre-seeds WAL, which is itself
evidence that the author hit (or feared) the non-WAL case. Confidence: high.
Re-run: open a non-WAL `opencode.db` readonly and call `discover()`.

**Fix.** Remove the WAL pragma from the readonly open. WAL is a writer-side
concern; a readonly reader inherits whatever journal mode the source DB
already has and must not try to change it. Add defense-in-depth:

```ts
const db = new Database(dbPath, { readonly: true });
db.pragma('query_only = ON'); // C-level rejection of any write
return db;
```

Add a regression test that builds an opencode fixture in DELETE journal mode
and asserts `discover()` returns sessions rather than `[]`. Also widen the
guarantee test (see M1).

---

### C2. Incremental re-index corrupts the stored `message_count`
`src/adapters/claude.ts:147-157,274` (delta-only accumulator) +
`src/engine/indexer.ts:338-350` (unconditional write)

On an incremental parse (`byteOffset > 0`) the Claude adapter's accumulators
only see the appended tail. `acc.messageCount` (`claude.ts:153`) counts delta
lines only, and the returned `ParsedSession.messageCount` is that delta
(`claude.ts:274`). `persistParsedSession` then writes that value straight
into the row:

```ts
// indexer.ts:349
messageCount: parsed.messageCount,
```

`upsertSession` updates `message_count` unconditionally on conflict
(`schema.ts:121`). So after every append-and-reindex, the stored count
collapses to the delta. A 4-message file that grows by 2 ends up with
`message_count = 2`, not 6. Same defect corrupts `parse_warnings`
(overwritten with delta warnings). `goal_seed` survives via `COALESCE`
(`schema.ts:120`) and `latestTodos` survives because `replaceTodos` is
conditional (`indexer.ts:352`), so those two are fine.

The test codifies the bug instead of catching it. `tests/engine/indexer.test.ts:141-143`
asserts `messageCount === 2` for the delta and never reads the DB value back.
`tests/adapters/claude.test.ts:461-462` only checks the returned `ParsedSession`.

Any downstream metric that trusts `message_count` (orphan priority, CLI
output `messageCount` at `scan.ts:83`, activity heuristics) is wrong after
the first incremental pass.

**Fix (pick one).**

1. Treat incremental results as deltas at persist time:
   `message_count = sessions.message_count + @deltaCount`, same for
   `parse_warnings`. Requires the adapter to flag "delta vs absolute".
2. Drop byte-offset incremental for Claude and always full-parse. The
   streaming parser (`createInterface` over a `createReadStream`) never
   whole-file loads, so the ">100MB" guarantee in the header
   (`claude.ts:4`) is preserved. You lose only the "skip already-parsed
   bytes" optimization. Codex and opencode already do this.
3. Minimum viable: in `persistParsedSession`, when `parsed` came from an
   incremental call, add to the existing row instead of overwriting.

Add a test that re-indexes a grown file and asserts the DB `message_count`
equals the true total, not the delta.

---

## HIGH

### H1. Byte-offset resume splits lines when the file lacks a trailing newline (off-by-one)
`src/fs/readonly.ts:91-96` + `src/adapters/claude.ts:139,162` +
`src/engine/indexer.ts:84-92,376`

The stored `byteOffset` is always the full file size:

```ts
// indexer.ts:376
byteOffset: currentStat?.size ?? session.fileSize,
```

On resume, `createFileReadStream(filePath, startByte)` starts at exactly the
prior size. If the prior content did not end with `\n`, readline had emitted
the final unterminated line on `close` in pass N (it was already counted),
and pass N+1 starts mid-line. readline emits the trailing fragment as a new
"line", `JSON.parse` fails, `parseWarnings++`, and the real concatenated
logical line is never reconstructed. The message or todo at the append
boundary is silently dropped.

There is also a size-equality short-circuit at `claude.ts:142`:
`if (incremental && fileStat.size === incremental.lastSize) return null`.
A file truncated and regrown to the same size with different content (log
rotation, crash recovery) returns `null`, leaving the index stale.

**Fix.** Track `byteOffset` as the position of the last consumed `\n`, not
the file size. On resume, seek to that offset so readline re-reads the
previously-partial line as a complete one. Cheaper equivalent: store the
offset of the last newline seen during parse and persist that. Add a test
that appends to a file written without a trailing newline and asserts no
line is dropped or double-counted.

Related: the `byte_offset` column in `indexer_progress` (`schema.ts:55`) is
effectively dead, since it always equals `file_size`. See M4.

---

### H2. Date-range filter uses lexicographic TEXT comparison on mixed timestamp formats
`src/engine/query.ts:70-77` (filter) + `src/adapters/claude.ts:179-183` and
`src/adapters/codex.ts:126-130` (raw pass-through)

`querySessions`/`queryLoops` filter with `s.last_activity >= @from` on a
TEXT column. This is only correct if every stored value is canonical UTC ISO
with identical precision. opencode normalizes via `new Date(...).toISOString()`
(`opencode.ts:149-150`). Claude and Codex store `ts` raw from the JSONL. If a
transcript carries a numeric offset (`2026-07-17T12:00:00+00:00`) or different
precision (`12:00:00Z` vs `12:00:00.000Z`), ordering breaks: `+` (0x2B) sorts
before `.` (0x2E) which sorts before `Z` (0x5A). Range edges silently
mis-filter.

**Fix.** Normalize every timestamp at adapter parse time:
`new Date(ts).toISOString()`, guarding `Invalid Date` (fall back to file
mtime or skip the line with a warning). Store the canonical form. Then TEXT
comparison is sound.

**Test gap.** Every `query.test.ts` fixture uses canonical `...000Z` strings.
No test exercises an offset timezone or mixed precision.

---

### H3. "today" preset and `indexToday` use UTC midnight, not local midnight
`src/engine/query.ts:45-51`, `src/engine/indexer.ts:250,258-260`,
`src/cli/scan.ts:38`

```ts
const today = now.toISOString().slice(0, 10); // UTC date
return { from: today + 'T00:00:00.000Z', to: today + 'T23:59:59.999Z' };
```

A user in UTC-8 running `loops scan` at 16:00 local sees the UTC date roll to
"tomorrow", and the today window is the wrong 24 hours. Sessions the user
considers "today" in local time that fall outside the UTC midnight window are
dropped from the default command. `indexToday` repeats the same skew against
`s.lastModified.startsWith(today)` where `lastModified` is mtime-as-UTC.

**Fix.** Compute the local-day boundary and project to UTC:
`const localMidnight = new Date(); localMidnight.setHours(0,0,0,0);`
`from = new Date(localMidnight.getTime() - localMidnight.getTimezoneOffset()*60000).toISOString()`
(do the same for end-of-day). Or switch the filter to epoch-ms storage.

**Test gap.** `resolvePreset('today')` tests (`query.test.ts:171-176`)
assert "from contains today's UTC date", baking in the wrong interpretation.

---

### H4. `findFiles` follows symlinks despite the doc claim (bounded read traversal, DoS, info disclosure)
`src/fs/readonly.ts:108-128` (comment line 111: "Does NOT follow symlinks")

`findFiles` stats each entry via `statFileSync`, which calls `statSync`.
`statSync` follows symlinks, so `s.isDirectory` is true for a symlink that
points at a directory, and `walk(full)` recurses through it. A symlink inside
`~/.claude/projects/<slug>/` or `~/.codex/sessions/...` pointing at `/` or
`/etc` causes a full read-walk of the target tree. Absolute paths from
outside the session store are written into the `sessions.file_path` and
`project_path` columns, and index time balloons (DoS).

The doc comment is false. Both the Claude adapter (`claude.ts:105`) and the
Codex adapter (`codex.ts:52`) depend on `findFiles`.

On the explicit "path traversal via crafted session filenames" question:
the filename itself is constrained by the store layout and never used to
build a writable path, so direct filename traversal is low risk. The real
traversal vector is a crafted symlink entry discovered by `findFiles`.

**Fix.** Switch to `lstatSync` to detect symlinks and skip them, or use
`readdir(dir, { withFileTypes: true })` and check `dirent.isSymbolicLink()`.
Update the comment to match the implementation. Add a test that creates a
symlink to a sibling directory inside the fixture tree and asserts it is not
walked.

---

## MEDIUM

### M1. The read-only guarantee test has a hole: better-sqlite3 writes and `config.ts` mkdirSync are unmonitored
`tests/fs/readonly.test.ts:45` and `tests/fs/read-only.test.ts:30`

The guarantee test greps only for `import ... from 'node:fs'` in
`src/adapters` and `src/engine`. It does not cover:

- `src/config.ts:8` imports `mkdirSync` from `node:fs` directly and calls it
  in `getDataDir` (`config.ts:16`). That writes to the XDG data dir (the
  app's own index location, arguably acceptable), but it violates the
  module header claim that all fs access goes through `readonly.ts`.
- Write-class operations issued through `better-sqlite3` against a
  session-store DB. This is exactly the hole that lets C1 ship. The
  "readonly.ts does not export write operations" assertion
  (`readonly.test.ts:76-83`) only proves the wrapper is clean, not that
  nothing bypasses it.
- The grep never scans `src/cli/` either.

**Fix.** Widen the grep to all of `src/` except `src/fs/` and `src/config.ts`
(for the app DB), and add an assertion that no adapter/engine module issues a
mutating SQLite pragma (`journal_mode =`, `synchronous =`) or DML against a
path under a session store. At minimum, document that the structural
guarantee covers `node:fs` only.

---

### M2. opencode `parse()` queries undocumented tables; a missing table throws uncaught and drops all opencode sessions
`src/adapters/opencode.ts:136-143`

The header comment (`opencode.ts:4-9`) lists `session`, `todo`, `project`.
`parse()` also queries `session_message` and `session_input`, which are not
documented and may not exist in older or variant opencode schemas. The query
block has `try/finally` but no `catch`. A `no such table: session_message`
throw propagates through `finally` (db closes fine), up to the indexer where
it is caught at `indexer.ts:215-221` and counted as a per-session parse
failure. But because every opencode session hits the same query, one missing
table drops all opencode sessions on the parse path while `discover()` still
advertises them.

**Fix.** Introspect `sqlite_master` before querying optional tables, or wrap
each optional query and degrade gracefully (messageCount from `session` row
only, goalSeed from `title`). Update the header doc to list all tables
touched.

---

### M3. Codex adapter swallows all stream errors as success
`src/adapters/codex.ts:167`

```ts
stream.on('error', () => resolve());
```

Unlike Claude (`claude.ts:249-256`), which special-cases `ERR_OUT_OF_RANGE`
for a truncated start offset, Codex resolves the promise on any stream
error. A genuinely unreadable file (permissions, I/O error) yields
`messageCount = 0`, `goalSeed = null`, and is persisted as a real session as
if fully parsed. `readSessionMeta` has the same pattern at `codex.ts:226-231`,
though there it returns `null` which is at least visible.

**Fix.** Reject on non-`ENOENT`/non-truncation errors, or capture the error
into `parseWarnings` so the indexer can log and skip. At minimum mirror
Claude's `ERR_OUT_OF_RANGE` handling.

---

### M4. The `byte_offset` column is dead (always equals `file_size`)
`src/engine/indexer.ts:84-92,376`, `src/engine/schema.ts:55`

`persistParsedSession` stores `byteOffset: currentStat?.size ?? session.fileSize`
(identical to `fileSize`). So the "resume from byte offset" contract in
`IncrementalContext` (`adapters/types.ts:50-58`) and the dedicated column are
misleading. Combined with H1, the incremental machinery gives no actual
line-boundary safety.

**Fix.** Store the offset of the last consumed newline (see H1). Until then,
either drop the column or document that incremental resume is size-based and
unsafe for non-newline-terminated tails.

---

### M5. Codex filename regex over-matches on all-digit UUID prefixes
`src/adapters/codex.ts:34`

`/^rollout-(\d{4}-\d{2}-\d{2})T[\d-]+-([a-f0-9-]+)\.jsonl$/`. The `T[\d-]+`
group is greedy on digits and hyphens. If the UUID's first group is all
digits (valid for a v4 UUID and trivially craftable), `[\d-]+` swallows into
the UUID and the two capture groups mis-split, producing a wrong `date` or
wrong `uuid`. Real v4 UUIDs usually have an `a-f` nibble early so it tends to
work, but the spec calls out malformed/crafted names.

**Fix.** Anchor the time portion and the UUID explicitly:
`/^rollout-(\d{4}-\d{2}-\d{2})T(\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/`.
Malformed names then fail cleanly. Add a fixture with an all-digit UUID
prefix.

---

### M6. Codex session identity may use the wrong field (`id` vs `session_id`)
`src/adapters/codex.ts:63-72,211-216`

`readSessionMeta` returns both `sessionId` (from `payload.session_id`) and
`id` (from `payload.id`). `discover()` prefers `meta.id` over the filename
UUID (`codex.ts:70`). The header comment says the session_meta line contains
`session_id`. If the canonical identity in real Codex is `session_id`, then
every Codex session is keyed by the thread id, and `indexer_progress` keys
(`indexer.ts:52-54`, file-per-session path) collide or mismatch across
rollouts of the same thread.

**Status: unverifiable without a real Codex transcript sample.** Fixtures are
synthetic (`tests/fixtures/generate.ts:109-131`) and bake in both fields, so
the test cannot disambiguate. Confirm against a real rollout file and key on
the correct field. Add a fixture variant where `session_id != id` to lock the
choice.

---

## LOW

### L1. `slugToPath` is lossy and produces misleading `projectPath`
`src/adapters/claude.ts:60-72`

Every `-` becomes `/`. Any real path component containing a hyphen
(`/home/<user>`) is mis-reconstructed (`/home/<user>`). The
code comment admits it. `projectPath` is stored and displayed, and any
"same project?" grouping keyed on it will mis-merge. Not a security issue
(read-only, display only) but a data-quality issue.

**Fix.** Claude Code stores the real `cwd` in the first JSONL line (the
`ClaudeLine.cwd` field exists at `claude.ts:48`). Read `cwd` from the first
parsed line on full parse and prefer it over `slugToPath`. Fall back to the
slug only when `cwd` is absent.

---

### L2. Orphan detection flags every dead no-todo session, and the 15-minute liveness default is aggressive
`src/engine/orphan.ts:100-109`, `src/types.ts:114`

Case (c) is per-spec, but with `livenessThresholdMinutes = 15` and Codex
sessions never carrying todos, `loops scan --all` floods with `no_todo_data`
entries for virtually every historical Codex session. Not a bug; a behavior
and signal-to-noise risk. No test bounds the list or asserts relevance.

**Fix.** Product call. Consider limiting `no_todo_data` to sessions that also
have a non-trivial `goalSeed` and `messageCount`, or surface a count rather
than the full list. The CLI already slices to 10 (`scan.ts:184-194`).

---

### L3. `runScan` does a full index, not "today first"; `indexToday` is dead code; README overclaims
`src/cli/scan.ts:49`, `src/engine/indexer.ts:246-298`, `README.md:30,49`

`runScan` calls `indexer.index()` (full pass) synchronously on every
invocation. `indexToday` is implemented but never called. There is no
background indexer. The README promise of "newest-first background indexing"
and "complete within seconds while months of backlog still index" is not
delivered. Not a correctness bug; an expectation gap.

**Fix.** Either wire `indexToday` as a pre-pass in `runScan` before the full
index, or correct the README and the changelog entry.

---

### L4. `watch` captures `todayRange` once and gates orphan events on `prev.live`
`src/cli/watch.ts:54,119-134`

`todayRange` is computed at start and never refreshed. After midnight the
watcher stops seeing new-day sessions. The `orphan_detected` callback only
fires `if (prev?.live)` (`watch.ts:123`), so a session that first appears
already-dead (created in a prior run but unseen until now) has no `prev` and
never emits.

**Fix.** Recompute the range on each reindex cycle. Reconsider the `prev.live`
gate for first-seen-dead sessions.

---

### L5. Duplicate test files for the read-only guarantee
`tests/fs/read-only.test.ts` and `tests/fs/readonly.test.ts`

Two files cover the same structural guarantee with overlapping but not
identical assertions. `read-only.test.ts` has only the 3 grep tests;
`readonly.test.ts` has those plus the function-level tests. A future edit to
one will not update the other.

**Fix.** Delete `tests/fs/read-only.test.ts`. Keep `readonly.test.ts`.

---

### L6. `SessionRow.parse_warnings` is declared but never selected
`src/engine/query.ts:20-31,96-99`

`SessionRow` declares `parse_warnings: number`, but the SELECT list omits it.
Nothing on the `Session` shape reads it today, so the field is dead, but the
interface lies and any future consumer gets `undefined`.

**Fix.** Either add `s.parse_warnings` to the SELECT or drop the field from
`SessionRow`.

---

### L7. opencode `discover` records `fileSize: 0` when stat fails
`src/adapters/opencode.ts:106`

`fileSize: dbStat?.size ?? 0`. If `statFileSync` returns null (race: db
deleted between open and stat), `fileSize = 0` is recorded. Low impact
because opencode reindex keys on mtime not size (`indexer.ts:68-73`), but it
contradicts the contract that `fileSize` is "used for incremental indexing"
(`adapters/types.ts:26`).

**Fix.** Stat before opening, or skip the session when stat fails.

---

## Cross-cutting test gaps

Collected from the items above. None of these behaviors are covered today:

- Append to a file written without a trailing newline (H1).
- DB `message_count` value after incremental reindex, not just the returned
  `ParsedSession` (C2). The existing test blesses the delta value.
- Non-WAL `opencode.db` discovery and parse (C1).
- Mixed-format or offset-timezone timestamps in date filtering (H2).
- Local-time `today` preset outside UTC (H3).
- `findFiles` skipping symlinks (H4). Current tests only assert it recurses
  real directories.
- Codex filename with an all-digit UUID prefix (M5).
- opencode DB missing `session_message` / `session_input` tables (M2).
- Zero-session and single-session boundary cases. `querySessions` never
  asserts an empty filter result against a 0-row or 1-row table;
  `detectOrphans` never asserts `[]` input returns `[]`.
- Empty-session / zero-message parse path. Claude `parse` falls back to
  `now` / `session.lastModified` (`claude.ts:275-276`) but no test asserts
  the shape of a parsed-but-empty session.

---

## Summary

The codebase is clean, well-structured, and the streaming + read-only-wrapper
design is sound in principle. Two issues warrant fixing before any phase-2
work lands:

1. **C1** (opencode WAL-on-readonly) is either a read-only violation or a
   silent total loss of opencode support, and the test fixture hides it.
2. **C2** (incremental message_count corruption) silently breaks a stored
   metric on every reindex, and the test codifies the wrong value.

The HIGH group (H1 to H4) are real correctness and guarantee bugs that the
current test suite does not catch because the fixtures are too tidy: all
timestamps canonical UTC, all files newline-terminated, all UUIDs
hex-prefixed, the opencode fixture pre-seeded to WAL, no symlinks. Tightening
the fixtures along the axes listed in the test-gaps section would surface
most of these automatically.

END OF LINE.
