# OpenLoops — Phase 3 Blind Audit (GLM-5.2)

**Scope:** commit `d5a37b8` ("feat: phase 3 drift-nudge daemon") delta only.
**Files audited:** `src/engine/{nudge-evaluator,activity-monitor,schema}.ts`, `src/ui/{main,preload,ipc-channels}.ts`, `src/ui/renderer/{app.js,index.html,styles.css}`, `src/cli/watch.ts`, `src/config.ts`, `src/types.ts`, and tests under `tests/engine/{nudge-evaluator,activity-monitor,nudge-persistence,p3-nudge}.test.ts`.
**Auditor:** independent, source-only (no P3 logs or prior P3 audit read).
**Method:** every line of the delta read; data traced from untrusted source (transcript paths → activity monitor → evaluator → DB → IPC → renderer banner / native Notification / handoff note) and from semi-trusted source (`~/.config/openloops/nudge.json` → evaluator thresholds).

---

## Threat model summary (why these matter)

Two untrusted input streams feed the nudge subsystem:

1. **Session-derived data** — `projectSlug`, `goalSeed`, `sessionId`, `lastActivity` all originate from parsed transcript files on disk (`~/.claude/projects`, `~/.codex/sessions`, opencode SQLite). A shared/synced/compromised transcript is a realistic attacker-controlled input. These flow into: the evaluator reason string, the native Notification body, the renderer banner, and the generated handoff note (which is persisted to `loop_states.notes` and `nudge_history.handoff_note`).
2. **User config** — `~/.config/openloops/nudge.json` is read at startup and spread unvalidated into `NudgeConfig`. A malformed or hostile file (typo, wrong type, negative number) directly controls every threshold in the evaluator.

The banner renders into a CSP-protected page (`default-src 'self'; script-src 'self'`), and the Notification API does not parse HTML, so the *immediate* XSS surface is narrow. The real risks in this delta are **correctness** (the snooze and pending-count paths are broken), **availability** (the daemon can be permanently muted by a single ignored nudge), and **robustness** (NaN/negative config values silently defeat every guard).

---

## Severity ranking

| # | Sev | Area | File:line | One-line |
|---|-----|------|-----------|----------|
| 1 | HIGH | Correctness | `src/ui/main.ts:757-759` | Snooze duration is computed then discarded — user's 15m/30m/1h/4h choice has zero effect; suppression is always the fixed 45min cooldown. |
| 2 | HIGH | Availability | `src/engine/nudge-evaluator.ts:98`; `src/ui/main.ts:421,424,771` | One unresolved nudge permanently mutes the daemon (Rule 4 + maxVisibleNudges=1); `activeNudgeId` overwrite orphans older pending rows forever; survives restart. |
| 3 | MED | Logic | `src/engine/nudge-evaluator.ts:104-112,137-141` | `Date.parse` NaN (corrupt/clock-skewed timestamp) makes every `<` guard false → rate-limit and cooldown bypassed → over-fire. |
| 4 | MED | Config robustness | `src/config.ts:60-63`; `src/types.ts:95-108` | `nudge.json` numeric fields are spread unvalidated: `cooldownMinutes:-1`, `globalMinIntervalMinutes:0`, `"20"` (string) silently break or invert every rule. |
| 5 | MED | IPC hardening | `src/ui/main.ts:710,757` | `snoozeDurationMinutes` IPC arg has no `assertPositiveInt`; a hostile renderer can pass negative/huge/NaN (feeds #1's dead variable and #4). |
| 6 | MED | Functional gap | `src/engine/activity-monitor.ts:243-245`; `src/ui/main.ts:382-393` | opencode activity maps to pseudo-session `shared-db` → `getSession` returns null → activityLocus is always null for opencode; "while you work on X" never shows, tangent detection blind for opencode users. |
| 7 | MED | Correctness | `src/engine/schema.ts:501`; `src/ui/main.ts:745-753` | `getNudgeHistory` orders by `fired_at DESC` with no `id` tiebreaker; the Switch handler's `getNudgeHistory(db,1)` can return the wrong row on timestamp ties → `id===nudgeId` guard no-ops → Switch silently fails to park the loop. |
| 8 | MED | UX/display | `src/ui/renderer/app.js:781-782`; `src/ui/main.ts:435` | Idle time rendered as raw minutes ("11464m") in banner and Notification; the existing `formatAge` helper (app.js:703) is ignored. |
| 9 | LOW | Display | `src/ui/renderer/app.js:780-785` | Banner calls `escapeHtml()` *then* assigns to `textContent` → double-escaping; `&` `<` `>` display as `&amp;` etc. (Not XSS — textContent is a safe sink; this is purely cosmetic.) |
| 10 | LOW | UX/copy | `src/ui/renderer/app.js:780-785` | When urgent loop and active tangent share a `projectSlug`, banner reads "X idle while you work on X"; no goalSeed/sessionId disambiguation. |
| 11 | LOW | Latent injection | `src/engine/nudge-evaluator.ts:189-192` | Handoff note interpolates untrusted `projectSlug`/`goalSeed` raw; persisted to `loop_states.notes`. Currently unrendered, but any future innerHTML render of notes is XSS; newlines also break the note format. |
| 12 | LOW | Lifecycle | `src/engine/activity-monitor.ts:81,113,166` | `stopped` flag is never reset (stop→start silently no-ops); `lastSize` field is written but never read (dead). |
| 13 | LOW | IPC hygiene | `src/ui/main.ts:502-517,561-604` | Window-control `ipcMain.on` handlers and INDEXER_*/SESSION_COUNT `handle` handlers skip `verifySender` — inconsistent with the nudge handlers (pre-existing P2, but the P3 delta did not close it). |
| — | INFO | Positives | — | All 5 nudge `handle` handlers verify sender; migration v2→v4 and v3→v4 are correct, transactional, idempotent; activity monitor read-only guarantee holds; CHECK constraints defend nudge_history integrity. |

---

## Detailed findings

### 1. HIGH — Snooze duration is computed then thrown away
**File:** `src/ui/main.ts:756-766`
```ts
} else if (decision === 'snooze') {
  const minutes = snoozeDurationMinutes ?? nudgeConfig.cooldownMinutes;
  const snoozeUntil = new Date(Date.now() + minutes * 60_000).toISOString();
  resolveNudge(db, nudgeId, 'snooze');        // <-- snoozeUntil NOT passed

  const history = getNudgeHistory(db, 1);
  if (history.length > 0 && history[0]?.id === nudgeId) {
    // Don't change loop state -- it stays urgent, nudges just pause via cooldown
  }
}
```
`snoozeUntil` and `minutes` are computed and then **never used**. `resolveNudge` is called with only the decision; the loop is intentionally left `urgent`; the comment explicitly says suppression is delegated to cooldown. But cooldown is the fixed `nudgeConfig.cooldownMinutes` (45min default), measured from `decidedAt` (which `resolveNudge` stamps to now). So picking 15m, 30m, 1h, or 4h in the snooze picker (`index.html:166-169`) produces **identical** 45min suppression. The entire snooze-duration UI is a no-op.

This is compounded by the evaluator having no concept of a snooze deadline: `EvalState` carries no `snoozeUntil`, so even if the value were stored it would not be consulted. The feature is unimplemented end-to-end.

**Fix (minimal, correct):** snooze the *loop* (not just the nudge) and have the evaluator honor it.
```ts
} else if (decision === 'snooze') {
  const minutes = snoozeDurationMinutes ?? nudgeConfig.cooldownMinutes;
  assertPositiveInt(minutes, 'snoozeDurationMinutes');   // also fixes #5
  const snoozeUntil = new Date(Date.now() + minutes * 60_000).toISOString();
  resolveNudge(db, nudgeId, 'snooze');
  // Snooze the urgent loop itself so the evaluator suppresses until the deadline.
  const history = getNudgeHistory(db, 1);
  if (history.length > 0 && history[0]?.id === nudgeId) {
    setLoopState(db, history[0].tool, history[0].sessionId, 'snoozed', snoozeUntil);
  }
}
```
Then in `buildNudgeEvalState` (`main.ts:363`), filter out actively-snoozed loops when reading urgent loops (the existing `rowToLoopState` already normalizes expired snoozes to `open`, so read `['urgent']` and rely on a snooze check, or stop marking snoozed loops as urgent). The evaluator already skips loops whose state is not in the urgent set, so snoozing the loop is the cleanest plumbing.

---

### 2. HIGH — One unresolved nudge permanently mutes the daemon
**Files:** `src/engine/nudge-evaluator.ts:97-100`; `src/ui/main.ts:421-424,771`

Rule 4 blocks firing when `pendingNudgeCount >= maxVisibleNudges` (default 1). A nudge is "pending" until `resolveNudge` writes a decision. Two failure modes make pending count grow without bound and never clear:

- **Ignored banner:** if the user never clicks Park/Switch/Snooze/Dismiss, the nudge row stays `decision IS NULL` forever. `pendingNudgeCount` stays ≥1, so Rule 4 blocks every subsequent evaluation. The daemon is silently muted by a single ignored toast.
- **Overwritten active id:** `fireNudge` always sets `activeNudgeId = nudgeId` and the renderer replaces the banner (`showNudgeBanner`). But Rule 4 prevents a second fire while one is pending, so the overwrite only happens if Rule 4 is bypassed (e.g. by the rate-limit/cooldown NaN bug #3). When it does, the older pending row can no longer be resolved through the UI (the renderer only tracks `activeNudge` = latest), so it is orphaned as pending permanently.
- **Restart:** `pendingNudgeCount` is read fresh from the DB on every eval, so the mute survives process restart. A crash after firing, before the user responds, leaves a poison pill.

**Fix:**
1. Add a TTL/auto-resolve. Either expire pending nudges after N minutes (treat as `dismissed`), or exclude nudges older than `cooldownMinutes` from the pending count:
```ts
// schema.ts — count only recently-fired pending nudges
export function getPendingNudgeCount(db: Database.Database, maxAgeMinutes = 60): number {
  const cutoff = new Date(Date.now() - maxAgeMinutes * 60_000).toISOString();
  const row = db.prepare(
    'SELECT COUNT(*) as cnt FROM nudge_history WHERE decision IS NULL AND fired_at > ?'
  ).get(cutoff) as { cnt: number };
  return row.cnt;
}
```
2. When `fireNudge` is about to fire while `activeNudgeId` is still set, auto-dismiss the previous pending nudge first (or refuse to fire — current Rule 4 behavior — but then make the banner dismissible on outside-click / timeout).
3. On startup (`startNudgeDaemon`), sweep stale pending nudges: `UPDATE nudge_history SET decision='dismissed', decided_at=? WHERE decision IS NULL AND fired_at < ?`.

---

### 3. MED — NaN timestamp defeats rate-limit and cooldown guards
**File:** `src/engine/nudge-evaluator.ts:104-112,137-141`
```ts
const lastFiredMs = Date.parse(state.lastNudgeGlobal.firedAt);
const nowMs = Date.parse(state.now);
const elapsedMinutes = (nowMs - lastFiredMs) / 60_000;
if (elapsedMinutes < config.globalMinIntervalMinutes) { return noFire(...); }
```
If either timestamp is unparseable, `Date.parse` returns `NaN`, so `elapsedMinutes` is `NaN`. `NaN < positiveNumber` evaluates to **`false`**, so the guard does *not* suppress → the nudge proceeds. The identical pattern at lines 137-141 defeats per-session cooldown the same way. A single corrupt `fired_at`/`decided_at` row (or a malformed `state.now`) disables both safety limits at once.

The timestamps are written by this codebase (`new Date().toISOString()`), so corruption is unlikely in the happy path, but: (a) the DB is an external file subject to manual edits/crashes/partial writes; (b) `decidedAt ?? firedAt` means a null/blank `decided_at` with a bad `fired_at` flows straight in; (c) `state.now` is `new Date().toISOString()` in main.ts but the evaluator is advertised as pure and reusable with arbitrary input.

**Fix:** treat NaN as "unknown → suppress" (fail-safe), not "unknown → fire":
```ts
const elapsedMinutes = (nowMs - lastFiredMs) / 60_000;
if (!Number.isFinite(elapsedMinutes) || elapsedMinutes < config.globalMinIntervalMinutes) {
  return noFire('Global rate limit: timestamp unreadable or not enough time elapsed');
}
```
Apply the same `Number.isFinite` guard to `cooldownElapsed`.

---

### 4. MED — Nudge config values are never validated
**Files:** `src/config.ts:60-63`; `src/types.ts:95-108`
```ts
export function loadNudgeConfig(): NudgeConfig {
  const userConfig = readConfigFile<Partial<NudgeConfig>>('nudge.json');
  if (!userConfig) return { ...DEFAULT_NUDGE_CONFIG };
  return { ...DEFAULT_NUDGE_CONFIG, ...userConfig };   // shallow, untyped spread
}
```
Nothing validates type, sign, or finiteness. Concrete breakage from a typo'd `nudge.json`:
- `"cooldownMinutes": -1` → `cooldownElapsed < -1` always false → **cooldown never applies** → same loop re-nudges every eval tick.
- `"globalMinIntervalMinutes": 0` → rate limit always satisfied → **no global throttle**.
- `"urgentIdleThresholdMinutes": -1` → every urgent loop is "idle enough" immediately.
- `"maxVisibleNudges": 0` → daemon never fires (silent disable); `999999` → effectively unbounded.
- `"urgentIdleThresholdMinutes": "20"` (string) → `number < string` coerces and mostly works, but `"abc"` → NaN → threshold check `idleMinutes < NaN` is false → always fires (stacks with #3).
- `readConfigFile` silently returns `null` on any JSON error (good for resilience, bad for diagnosability — the user gets no signal their config is ignored).

**Fix:** add a normalizer that coerces, clamps, and drops bad keys:
```ts
function normalizeNudgeConfig(raw: Partial<NudgeConfig> | null): NudgeConfig {
  const c = { ...DEFAULT_NUDGE_CONFIG };
  if (!raw) return c;
  const pick = (k: keyof NudgeConfig, min: number, max: number) => {
    const v = (raw as any)[k];
    if (typeof v === 'number' && Number.isFinite(v)) c[k] = Math.min(max, Math.max(min, v));
  };
  pick('urgentIdleThresholdMinutes', 1, 10_000);
  pick('cooldownMinutes', 0, 10_000);
  pick('globalMinIntervalMinutes', 0, 10_000);
  pick('maxVisibleNudges', 0, 10);
  if (typeof raw.enabled === 'boolean') c.enabled = raw.enabled;
  if (typeof raw.doNotDisturb === 'boolean') c.doNotDisturb = raw.doNotDisturb;
  return c;
}
```
Log a warning when a field is present but rejected, so misconfigured users aren't left guessing.

---

### 5. MED — `snoozeDurationMinutes` IPC arg unvalidated
**File:** `src/ui/main.ts:710,757`
```ts
ipcMain.handle(IPC_CHANNELS.NUDGE_RESPOND, async (event, nudgeId: number, decision: string, snoozeDurationMinutes?: number) => {
  verifySender(event);
  ...
  assertPositiveInt(nudgeId, 'nudgeId');
  assertNudgeDecision(decision);
  // snoozeDurationMinutes: no assertPositiveInt, no type check
  const minutes = snoozeDurationMinutes ?? nudgeConfig.cooldownMinutes;
```
Every other untrusted scalar in this handler is asserted, but `snoozeDurationMinutes` is consumed raw. A compromised renderer (or a preload bug) can pass `-5`, `1e15`, `NaN`, or a string. Today this only feeds the dead variable in #1, but the moment #1 is fixed the value reaches `new Date(Date.now() + minutes * 60_000)` and a negative value produces a past `snoozeUntil` (immediately-expired snooze = no suppression), while a huge value parks the loop for geological ages.

This is a regression vs the established hardening pattern (`assertPositiveInt` exists and is used on `nudgeId` one line above).

**Fix:**
```ts
if (decision === 'snooze') {
  assertPositiveInt(snoozeDurationMinutes ?? nudgeConfig.cooldownMinutes, 'snoozeDurationMinutes');
  ...
}
```
Or validate once at the top of the snooze branch before use.

---

### 6. MED — opencode activity can never become the activity locus
**Files:** `src/engine/activity-monitor.ts:243-245`; `src/ui/main.ts:382-393`
```ts
// activity-monitor.ts
if (filePath.includes('opencode') && filePath.endsWith('.db')) {
  return { tool: 'opencode', sessionId: 'shared-db' };
}
```
```ts
// main.ts buildNudgeEvalState
const activeInfo = activityMonitor?.getCurrentActive();   // { tool:'opencode', sessionId:'shared-db' }
if (activeInfo) {
  const activeSession = getSession(db, activeInfo.tool, activeInfo.sessionId, config);  // null — no row keyed 'shared-db'
  if (activeSession) { activityLocus = {...} }   // skipped
}
```
All opencode DB writes collapse to the synthetic session id `shared-db`, which has no `sessions` row, so `getSession` returns null and `activityLocus` stays null. Consequences for an opencode-only user:
- The evaluator treats activity as "elsewhere/none" (`activityLocus === null`), so Rule 6a ("user is in the urgent session → skip") never protects an opencode urgent loop — it can nudge even while the user is actively working in it.
- The banner never renders "while you work on X" for opencode tangents.
- The Park/Switch handlers' `activityMonitor?.getCurrentActive()` returns the unresolvable `shared-db`, so handoff notes and switch re-prioritization silently no-op for opencode.

**Fix:** opencode's per-session identity lives inside its SQLite DB, not the file path. Either (a) have the opencode adapter expose a way to resolve the currently-active session id from the DB at event time, or (b) at minimum, in `buildNudgeEvalState`, when `activeInfo.tool === 'opencode'`, look up the most recently-active opencode session from the `sessions` table (`ORDER BY last_activity DESC LIMIT 1`) as a fallback before declaring `activityLocus = null`. Document the limitation until true per-session opencode activity is wired.

---

### 7. MED — `getNudgeHistory` has no deterministic tiebreaker; Switch can park the wrong loop
**Files:** `src/engine/schema.ts:496-504`; `src/ui/main.ts:745-753`
```ts
// schema.ts
'SELECT ... FROM nudge_history ORDER BY fired_at DESC LIMIT ?'   // no id tiebreaker
```
```ts
// main.ts Switch branch
const history = getNudgeHistory(db, 1);
if (history.length > 0) {
  const nudgeRecord = history[0];
  if (nudgeRecord && nudgeRecord.id === nudgeId) {   // guard
    setLoopState(db, nudgeRecord.tool, nudgeRecord.sessionId, 'parked');
  }
}
```
`getLastNudgeForSession` and `getLastNudgeGlobal` both correctly use `ORDER BY id DESC` (schema.ts:478,489) with a comment noting id is the deterministic tiebreaker. `getNudgeHistory` was missed. If two nudges share a `fired_at` (same millisecond, or a backdated insert), `LIMIT 1` may return the wrong row. The `id === nudgeId` guard then fails and Switch silently does nothing — the user clicks "Switch" and the old urgent loop is neither parked nor re-stacked, with no error surfaced.

**Fix:** add the id tiebreaker everywhere history is ordered:
```ts
'... ORDER BY fired_at DESC, id DESC LIMIT ?'
```
And prefer `getLastNudgeGlobal` (already correct) over `getNudgeHistory(db,1)` in the Switch handler when you need "the nudge being responded to" — better still, look it up directly by id:
```ts
const nudgeRecord = db.prepare('SELECT tool, session_id FROM nudge_history WHERE id = ?').get(nudgeId);
```

---

### 8. MED — Idle time shown as raw minutes ("11464m")
**Files:** `src/ui/renderer/app.js:781-782`; `src/ui/main.ts:435`
```js
// app.js — banner
desc.textContent = escapeHtml(loop.projectSlug) + ' has been idle for ' + Math.round(loop.idleMinutes) + 'm' + ...;
```
```ts
// main.ts — native Notification body
body: `"${nudgeRequest.urgentLoop.projectSlug}" has been idle for ${Math.round(nudgeRequest.urgentLoop.idleMinutes)}m`,
```
`idleMinutes` is `Date.now() - lastActivity` / 60000 with no upper bound. A loop left urgent over a weekend renders "idle for 5760m" (or "11464m" for ~8 days). The renderer already has a proper `formatAge(isoDate)` helper (app.js:703-712) that returns "just now" / "Xm" / "X.Yh" / "X.Yd" — it is used for session cards (app.js:380) but not for the nudge surfaces.

**Fix (renderer):** the banner receives `idleMinutes`, not an ISO date. Either pass `lastActivity` ISO through the nudge payload and reuse `formatAge`, or add a `formatDuration(minutes)` helper:
```js
function formatDuration(totalMin) {
  const m = Math.max(0, Math.round(totalMin));
  if (m < 60) return m + 'm';
  const h = m / 60;
  if (h < 24) return h.toFixed(1) + 'h';
  return (h / 24).toFixed(1) + 'd';
}
```
Use it in both the banner and the Notification body. (Native Notification can't call into the renderer helper, so duplicate the small function in main.ts or compute the formatted string in the payload.)

---

### 9. LOW — Double-escaping in the nudge banner (cosmetic, not XSS)
**File:** `src/ui/renderer/app.js:780-785`
```js
title.textContent = 'Drift Nudge: ' + escapeHtml(loop.projectSlug);
desc.textContent = escapeHtml(loop.projectSlug) + ' has been idle for ' + ...
```
`textContent` is an XSS-safe sink (the browser treats the string literally and never parses it as HTML), so calling `escapeHtml` first is both unnecessary and harmful: `escapeHtml('A & B')` returns `'A &amp; B'`, and assigning that to `textContent` displays the literal text `A &amp; B`. Any `projectSlug` containing `&`, `<`, or `>` renders its entity form.

**Important clarification for the ledger:** this is **not** an XSS finding. The banner is safe. The defect is purely that ampersands/brackets in project slugs display escaped. (The prior P2 audit established that `escapeHtml` is unsafe for *attribute* contexts; here the sink is text, so the redundancy just corrupts display.)

**Fix:** drop the `escapeHtml` calls at lines 780-785 and rely on `textContent`:
```js
title.textContent = 'Drift Nudge: ' + loop.projectSlug;
desc.textContent = loop.projectSlug + ' has been idle for ' + formatDuration(loop.idleMinutes) +
  (nudge.request.activeSession ? ' while you work on ' + nudge.request.activeSession.projectSlug : '');
```

---

### 10. LOW — Ambiguous copy when urgent and tangent share a slug
**File:** `src/ui/renderer/app.js:780-785`; `src/engine/nudge-evaluator.ts:165-167`
`projectSlug` is derived from the project directory and is shared by every session in that project. When the urgent loop and the active tangent are different sessions in the *same* project, the banner reads e.g. "openloops has been idle for 30m while you work on openloops" — which tells the user nothing useful and looks like a bug. The evaluator's `reason` string has the same ambiguity.

**Fix:** when `urgentLoop.projectSlug === activeSession.projectSlug`, disambiguate with the `goalSeed` (already in the payload) or a short sessionId suffix:
```js
const urgentLabel = loop.goalSeed ? `${loop.projectSlug} (${truncate(loop.goalSeed, 40)})` : loop.projectSlug;
const activeLabel = nudge.request.activeSession
  ? (nudge.request.activeSession.goalSeed
      ? `${nudge.request.activeSession.projectSlug} (${truncate(nudge.request.activeSession.goalSeed, 40)})`
      : nudge.request.activeSession.projectSlug)
  : null;
```

---

### 11. LOW — Handoff note stores untrusted data unsanitized (latent XSS)
**File:** `src/engine/nudge-evaluator.ts:181-196`
```ts
lines.push(`Tangent: ${activeSession.projectSlug}`);
if (activeSession.goalSeed) lines.push(`Goal: ${activeSession.goalSeed}`);
```
The note is interpolated raw from untrusted transcript fields and persisted to `loop_states.notes` (main.ts:732) and `nudge_history.handoff_note`. It is not rendered anywhere in the renderer today (the `notes` field is read into `LoopState` but never inserted into the DOM in app.js), so there is no live XSS. But:
- The note format is line-delimited; a `projectSlug` or `goalSeed` containing newlines injects fake `Parked at:` / `Status:` lines (log-forging / format confusion).
- The moment `notes` is rendered via `innerHTML` (a likely follow-up, since the UI shows every other loop field), this becomes stored XSS.

**Fix:** sanitize at generation time — strip/replace control characters and cap length:
```ts
const clean = (s: string) => s.replace(/[\r\n\t]+/g, ' ').slice(0, 200);
lines.push(`Tangent: ${clean(activeSession.projectSlug)}`);
if (activeSession.goalSeed) lines.push(`Goal: ${clean(activeSession.goalSeed)}`);
```
And when notes are eventually rendered, use `textContent` or `escapeHtml` per the sink (do not rely on this sanitization alone for XSS safety).

---

### 12. LOW — `stopped` never reset; `lastSize` is dead
**File:** `src/engine/activity-monitor.ts:81,113,159-168,26`
- `start()` begins with `if (this.stopped) return;` and `stop()` sets `this.stopped = true` with no path back to false. A monitor that has been stopped can never be restarted — `start()` silently does nothing. Not hit by current callers (main.ts nulls and recreates), but it is a latent footgun for tests or a re-init path, and the asymmetry is non-obvious.
- `SessionTrack.lastSize` is initialized to 0 (line 163) but the field is never read — `processActivity` treats *any* change event as activity regardless of whether bytes were appended. The class doc says it "detects which session is active based on transcript file appends," but it does not actually distinguish appends from truncations/rewrites.

**Fix:** either reset `stopped = false` at the top of `start()` (and tolerate re-start), or make `stop()` final and document it. Remove `lastSize` or actually use it (stat the file, compare size, ignore non-growing events) to honor the append-detection contract.

---

### 13. LOW — Window-control and several query handlers skip `verifySender`
**File:** `src/ui/main.ts:502-517` (WINDOW_MINIMIZE/MAXIMIZE/CLOSE via `ipcMain.on`); `561-604` (INDEXER_PROGRESS, INDEXER_START, INDEXER_START_FULL, SESSION_COUNT, SESSION_COUNT_BY_TOOL)
These handlers do not call `verifySender`. The P2 audit already flagged missing frame verification; the P3 delta added `verifySender` to every *nudge* handler (good, consistent within the delta) but did not extend it to the pre-existing handlers. A compromised renderer could invoke minimize/maximize/close or trigger indexing without origin checks. Low impact (these are low-privilege operations and the renderer is semi-trusted), but the inconsistency is a hardening gap.

**Fix:** the `ipcMain.on` handlers don't currently take an `event` arg; capture it and verify, or migrate them to `ipcMain.handle` for uniformity:
```ts
ipcMain.on(IPC_CHANNELS.WINDOW_MINIMIZE, (event) => {
  verifySender(event);
  mainWindow?.minimize();
});
```

---

## Test gaps

The delta ships 101 new tests and the evaluator is genuinely well-covered (every rule, boundary, and multi-loop priority is table-tested). The gaps are in the areas the unit tests structurally cannot reach:

1. **Snooze-duration effect (would catch #1).** No test asserts that snoozing for 4h suppresses longer than snoozing for 15m. There is no test of the `snooze` IPC branch at all — its dead variable is invisible to the suite. Add an integration test: fire nudge → respond('snooze', 240) → assert the loop is snoozed with a `snoozeUntil` ~4h out, and that the evaluator suppresses until that deadline.

2. **`checkIdleSessions` has no behavioral test.** `tests/engine/activity-monitor.test.ts:136-148` explicitly gives up on testing idle emission ("Since we can't start() without real FS") and falls back to **grepping the source string** for `checkIdleSessions` and `this.emit('session-idle'`. This tests that the code was written, not that it works. The core idle-detection feature — the whole reason `start()` exists — has zero behavioral coverage. Refactor `checkIdleSessions` to be callable directly (or inject a clock) and assert that a session whose `lastActiveAt` is past the threshold emits `session-idle` and is cleared from `currentActiveKey`.

3. **Renderer (`app.js`) has no behavioral tests.** Every assertion in `tests/engine/p3-nudge.test.ts` is a `readSource(...).toContain(...)` text grep. There is no DOM-level test that the banner escapes correctly, that Snooze/Dismiss call the right IPC, that `formatAge`/duration renders, or that a nudge payload produces the expected DOM. All XSS/UX findings in app.js are uncovered by behavior. Add a jsdom/happy-dom suite that mounts the banner and feeds it a nudge payload with hostile slugs/goalSeeds.

4. **No config-validation tests (would catch #4).** No test feeds `loadNudgeConfig` a malformed `nudge.json` (negative numbers, wrong types, stringified ints, extra keys). The shallow-spread bugs are invisible. Add tests: missing file → defaults; `cooldownMinutes: -1` → clamped/rejected; `"20"` string → coerced or rejected.

5. **No clock-skew / NaN-timestamp evaluator tests (would catch #3).** No test passes an unparseable `now` or `firedAt`. Add cases: `now: 'not-a-date'`, `lastNudgeGlobal.firedAt: ''`, future-dated `firedAt` → assert fail-safe suppression, not over-fire.

6. **No pending-count mute / restart-persistence test (would catch #2).** No test verifies the daemon recovers from an unresolved nudge left over from a prior run, or that an ignored banner doesn't permanently block firing.

7. **No opencode activity-locus test (would catch #6).** No test asserts what `activityLocus` becomes when the active tool is opencode. Add a test in `buildNudgeEvalState` (or an evaluator-level test with an opencode `activityLocus` keyed to a non-existent session) showing the null-fallback.

8. **No Switch/Park state-transition integration test (would catch #7).** The Switch handler's `getNudgeHistory(db,1)` lookup and `id===nudgeId` guard are untested; a tiebreaker regression would not fail any test.

9. **`getNudgeHistory` ordering is not tested for ties.** The persistence suite tests newest-first ordering but inserts with monotonically increasing `fired_at`; the missing `id DESC` tiebreaker only manifests under equal timestamps, which no test constructs.

---

## What is correct (noting for the record)

- **Sender verification** is present on all five nudge `ipcMain.handle` handlers (`NUDGE_RESPOND`, `NUDGE_DND_TOGGLE`, `NUDGE_DND_GET`, `NUDGE_CONFIG_GET`, `NUDGE_HISTORY`) — fully consistent with the P2-established `verifySender` + `file://` origin pattern.
- **`assertNudgeDecision` / `assertPositiveInt`** correctly constrain `decision` and `nudgeId` (only `snoozeDurationMinutes` is missed — #5).
- **Banner XSS surface is actually closed**: the banner uses `textContent` (safe sink). The redundant `escapeHtml` is a cosmetic bug (#9), not a security hole. The Notification body is plain text and cannot execute markup.
- **Schema v4 migration** is correct and safe: v3→v4 adds `nudge_history` additively; v2→v4 adds both `loop_states` and `nudge_history`; v0/v1 is a documented destructive rebuild. Migration DDL + version bump are wrapped in a single transaction; future-version databases are refused; CHECK constraints on `tool` and `decision` defend integrity; indexes on `fired_at` and `(tool, session_id)` are present.
- **Read-only guarantee** of `SessionActivityMonitor` holds — only `watch`/`stat`-class operations, no write/append/unlink APIs (verified in source and by the dedicated test).
- **Evaluator purity** is real — `evaluateNudge` has no side effects, takes a fully-injected `EvalState` with a `now` timestamp, and the 7-rule priority order is correctly table-tested including the most-idle-first selection and cooldown-skip-fallback.
- **Native Notification** correctly avoids interpolating `.goalSeed`/`.notes` into its body (asserted by `p3-nudge.test.ts:219-229`).
