## Ranked findings

### 1. HIGH: Shell command injection in copied resume commands

**Files:** [src/engine/brief.ts:56](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/brief.ts:56), [src/engine/brief.ts:63](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/brief.ts:63), [src/engine/brief.ts:70](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/brief.ts:70), [src/engine/brief.ts:147](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/brief.ts:147), [src/ui/renderer/app.js:616](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:616)

`sessionId` and `projectPath` are inserted into shell-ready strings without quoting or validation. A transcript-derived path such as `/tmp/project; printf PWNED #` produces:

```text
cd /tmp/project; printf PWNED # && claude --resume abc; printf PWNED
```

Pasting the advertised resume command executes attacker-controlled shell syntax. Benign paths containing spaces already break.

**Concrete fix:**

- Represent commands internally as `{ cwd, executable, args[] }`.
- At the copy boundary, POSIX-quote every argument and directory, including embedded single quotes.
- Emit `cd -- '<quoted path>'`.
- Reject control characters and newlines.
- Validate Claude/Codex session IDs against their documented formats, but do not treat validation as a replacement for quoting.
- Add malicious path, whitespace, quote, newline, leading-dash, and metacharacter tests.

### 2. HIGH: Privileged preload API is reachable after unblocked navigation, with no IPC sender verification

**Files:** [src/ui/main.ts:149](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:149), [src/ui/main.ts:162](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:162), [src/ui/main.ts:241](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:241), [src/ui/preload.ts:54](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/preload.ts:54)

The window has:

- No `will-navigate` rejection.
- No `setWindowOpenHandler`.
- `sandbox: false`.
- No sender or frame validation on any IPC handler.
- A preload that exposes session queries, indexing, brief generation, and state mutations.

If the main `webContents` navigates to attacker content, the configured preload still exposes `window.openloops` there. That page can read transcript-derived session data, trigger indexing, and modify loop states. All handlers discard the event object or ignore its origin.

This violates Electron’s documented requirements to restrict navigation, enable renderer sandboxing, and validate every IPC sender. [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security).

**Concrete fix:**

- Reject every navigation except the exact packaged renderer URL.
- Install `setWindowOpenHandler(() => ({ action: 'deny' }))`.
- For every `ipcMain.on/handle`, require the expected top-level `senderFrame`, exact renderer URL, and expected `webContents`.
- Remove `sandbox: false`; bundle the preload if its relative import is incompatible with sandboxed preload execution.
- Replace renderer-supplied `openExternal(url)` with a fixed allowlisted HTTPS target.

### 3. MEDIUM: Stored HTML injection from unescaped session fields

**Files:** [src/ui/renderer/app.js:381](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:381), [src/ui/renderer/app.js:395](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:395), [src/ui/renderer/app.js:398](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:398), [src/ui/renderer/app.js:590](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:590), [src/ui/renderer/app.js:658](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:658)

`projectPath` is inserted directly into an `innerHTML` template. Session IDs are inserted into attributes and element IDs without attribute-context escaping. Brief timestamps and indexer fields also reach HTML templates raw.

The CSP blocks the simplest inline-script payloads, so unconditional JavaScript execution was not established. It does not prevent markup injection, UI spoofing, malicious links, or the navigation chain in finding 2.

Goal seeds and todo content are correctly passed through `escapeHtml`; those specific sinks held.

**Concrete fix:**

- Build session cards with `createElement`, `textContent`, `classList`, and `dataset`.
- Do not concatenate transcript-derived values into HTML.
- Allowlist values used as CSS classes.
- If templates remain, use distinct text and attribute encoders.
- Add renderer tests using hostile paths, IDs, timestamps, todos, and goal seeds.

### 4. MEDIUM: IPC arguments have no runtime schema or size validation

**Files:** [src/ui/main.ts:261](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:261), [src/ui/main.ts:274](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:274), [src/ui/main.ts:361](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:361), [src/ui/main.ts:372](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:372)

TypeScript annotations and `as AgentTool` casts disappear at runtime. The handlers accept:

- Arbitrary date-range shapes and strings.
- Unbounded bulk-key arrays.
- Arbitrary session identifier lengths.
- Invalid or contradictory snooze timestamps.
- Any HTTP/HTTPS URL for `openExternal`.

A hostile renderer can force large synchronous SQLite workloads in the main process or persist malformed state.

SQL values are parameter-bound; no SQL injection was found.

**Concrete fix:**

- Add dependency-free runtime guards for every channel.
- Enforce tool/state enums, string-length limits, valid ISO timestamps, and plain-object shapes.
- Cap and deduplicate bulk keys.
- Require `snoozeUntil` only for `snoozed`.
- Make `openExternal` accept a fixed link identifier rather than an arbitrary URL.

### 5. MEDIUM: Snooze never expires and contradictory states are accepted

**Files:** [src/engine/schema.ts:66](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/schema.ts:66), [src/engine/schema.ts:274](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/schema.ts:274), [src/ui/renderer/app.js:336](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:336), [src/ui/renderer/app.js:503](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:503)

There is no expiry processing. A session snoozed until 2000 remains `snoozed` in every getter. The renderer also continues displaying future snoozes because it filters only `resolved` and `dismissed`.

The database accepts both:

- `state='snoozed', snooze_until=NULL`
- `state='urgent', snooze_until='2999-...'`

Both were reproduced against an in-memory database.

**Concrete fix:**

- Define one invariant: only `snoozed` may have a deadline, and it must be valid.
- Normalize expired snoozes to `open` and clear the deadline in a transaction.
- Hide or explicitly deprioritize active snoozes.
- Add a new migration with a coupling `CHECK` constraint after cleaning existing invalid rows.
- Test future, exact-boundary, expired, invalid, and null deadlines with a fake clock.

### 6. MEDIUM: User classifier configuration is never used by the Electron UI

**Files:** [src/engine/classifier.ts:66](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/classifier.ts:66), [src/ui/main.ts:405](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:405)

`loadClassifierConfig()` exists and is tested, but `main.ts` always calls:

```ts
classifySessions(sessions)
```

Custom patterns therefore produce false negatives in the actual application.

**Concrete fix:**

- Validate and load classifier configuration during engine initialization.
- Compile it once.
- Pass the resulting configuration to every classification call.
- Add an integration test proving that a configured pattern changes the `CLASSIFIER_SPLIT` result.

### 7. MEDIUM: User regexes can crash or freeze classification

**Files:** [src/engine/classifier.ts:38](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/classifier.ts:38), [src/engine/classifier.ts:40](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/classifier.ts:40), [src/engine/classifier.ts:67](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/classifier.ts:67)

Every pattern is compiled synchronously for every goal. There is no configuration-shape validation, pattern limit, error handling, or ReDoS protection.

Observed behavior:

- Pattern `[` throws `SyntaxError`.
- Pattern `(a+)+$` against 30 `a` characters plus `!` failed to complete within 500 ms in a worker.
- A malformed non-object entry can compile as an empty regex and classify everything as automated.

Current Electron code ignores user configuration, so user-pattern ReDoS is latent in that path. It remains a defect in the exported classifier contract and becomes immediately reachable when finding 6 is corrected.

**Concrete fix:**

- Prefer literal or glob patterns with escaped compilation.
- If arbitrary regex is required, use an RE2-compatible engine.
- Validate JSON shape, pattern count, and pattern length.
- Compile once and reject invalid patterns with a diagnostic.
- Bound goal length before matching.

### 8. MEDIUM: Older binaries silently open future or corrupt schema versions

**File:** [src/engine/schema.ts:105](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/schema.ts:105)

Migration runs only when `currentVersion < 3`. Version `4` is silently accepted, as is a nonnumeric value because `Number(...)` becomes `NaN` and the comparison is false.

An older binary can therefore operate on a future schema it does not understand, risking incorrect writes or opaque runtime failures.

The normal populated v2-to-v3 path is additive and preserves sessions/todos. No defect was found in that exact happy path.

**Concrete fix:**

- Require a positive safe integer schema version.
- Refuse to open versions greater than `SCHEMA_VERSION`; close the handle before throwing.
- Run migration DDL and metadata update in one transaction.
- Add tests for v4, nonnumeric metadata, missing metadata, and interrupted migration recovery.

### 9. LOW: Default classifier patterns hide ordinary manual work

**Files:** [src/engine/classifier.ts:20](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/engine/classifier.ts:20), [src/ui/renderer/app.js:311](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:311)

Patterns are unanchored and broad. These manual-looking goals all classify as automated:

```text
Implement the automated run button
Document nightly build failures
Fix babysit-prs parsing
```

The renderer hides automated sessions by default, making false positives operationally significant.

**Concrete fix:**

- Anchor known automation markers near the beginning of the goal.
- Require explicit command/control syntax and word boundaries.
- Add negative near-match tests before changing defaults.

### 10. LOW: Board and tray counts include loops hidden as resolved or dismissed

**Files:** [src/ui/renderer/app.js:285](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:285), [src/ui/renderer/app.js:334](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:334), [src/ui/renderer/app.js:336](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/renderer/app.js:336), [src/ui/main.ts:211](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:211)

Cards filter resolved/dismissed loops, but the stats, section badge, and tray tooltip use the unfiltered orphan count. The UI can display “3 Open Loops” beside an empty list.

**Concrete fix:**

- Centralize an `isActionableOrphan` predicate.
- Apply it to rendering, statistics, status text, and tray count.
- Include active/expired snooze semantics in the same predicate.

### 11. LOW: Tray Show/Hide label becomes stale

**File:** [src/ui/main.ts:121](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:121), [src/ui/main.ts:169](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:169), [src/ui/main.ts:177](/home/user/RAID/Development/Projects/portfolio/00-ACTIVE/openloops/src/ui/main.ts:177)

The tray menu is built while the initially hidden window is still waiting for `ready-to-show`, so its first label is “Show” even after the window appears. Hiding via window close does not rebuild the menu either.

**Concrete fix:**

Refresh the tray menu from window `show` and `hide` events, not only tray clicks and index passes.

No accumulating IPC handler, tray listener, renderer interval, or preload-listener leak was found in the reviewed lifecycle.

## Required regression coverage

All **121 in-scope tests pass**, but they miss the critical boundaries above:

- No main/preload/renderer security tests exist.
- Brief tests assert only safe IDs and paths.
- Classifier tests omit malformed patterns, timeout behavior, and UI config integration.
- Loop-state tests verify storage but not expiry or state/deadline coupling.
- Migration tests cover v2 success only, not downgrade/future versions.
- No tests exercise hostile transcript strings through actual renderer sinks.
- No tray visibility/count integration tests exist.

`npx tsc --noEmit` also passes.

## Adversarial verification
