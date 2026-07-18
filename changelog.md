# Changelog

## 0.4.0 (2026-07-17)

### Added (Phase 4 -- Tier-1/2 LLM Analyzer Layer)

**Digest Generator (engine, no LLM):**
- `generateDigest`: per-session structured digest from index + targeted transcript re-read
- Claude sessions: full-depth JSONL re-read extracting user messages (up to 20, truncated), tool-call names, file paths from Read/Write/Edit inputs, timestamps
- Codex/opencode: metadata-only digests from indexed data (no fake depth)
- `digestToPromptText`: deterministic string builder for LLM input
- Configurable maxDigestChars budget (default 4000)

**LLM Provider Abstraction (engine/llm):**
- `LLMProvider` interface: `isAvailable()`, `analyze(digestText)`
- `OllamaProvider`: local Ollama at configurable URL, `/api/generate` with JSON format, `autoPickModel` tiered scoring (instruct/nothink preferred, 4-14B sweet spot, qwen3/gemma3/llama3 families)
- `CloudProvider`: Anthropic Messages API + OpenAI-compatible chat completions, API key masking in all error paths
- `resolveProvider`: routing policy (none/local/cloud/local-first), `detectOllamaRuntime` for UI
- Strict output contract: `{refined_goal, loop_title, status_verdict, confidence, next_steps, tangent_summary}` with hard shape/enum/bounds validation
- One retry with repair prompt on invalid JSON; invalid twice marks analysis_failed

**Analyzer Service (engine):**
- `AnalyzerService`: background queue processing un-analyzed sessions
- Rate limiting (configurable maxRequestsPerMinute), stoppable, provider initialization
- Digest + analysis persisted in SQLite; double-validates LLM output
- 5-minute background cycle in Electron main process

**Schema v6 (additive from v5):**
- `session_digests` table: tool, session_id, content_offset, digest JSON, generated_at
- `analysis_results` table: refined_goal, loop_title, status_verdict, confidence, next_steps JSON, tangent_summary, analysis_failed, failure_reason
- CHECK constraints on verdict enum and confidence range
- All migration paths: v5->v6, v4->v6, v3->v6, v2->v6

**Configuration:**
- `~/.config/openloops/analyzer.json`: routing policy, local/cloud provider settings, rate limits
- `~/.config/openloops/analyzer-key.json`: API keys stored separately with 0600 permissions
- Field-level validation matching existing nudge config pattern
- Cloud OFF by default -- privacy is the product stance

**Progressive UI:**
- Analysis data joined in querySessions/queryLoops/getSession (backward compatible)
- Board: analyzed loops show refined goal with "analyzed" badge + tooltip of original seed
- Verdict badges (open/resolved/abandoned/forked_into) on session cards
- Suggest-resolve affordance for LLM-resolved loops (manual confirmation, no auto-resolve)
- Brief panel: next-steps section (numbered), tangent/drift summary, refined goal with original seed
- Settings panel (gear icon in title bar): local runtime detection, model picker, routing policy selector, cloud enable toggle + masked key entry, queue status (analyzed/pending/failed), "Run Analyzer Now" button
- 5 new IPC channels (analyzer:status/run/config-get/config-set/detect-local), all sender-verified

**Tier-0 backward compatibility:**
- All existing functionality unchanged with provider=none (default)
- Analysis fields are optional on Session type; undefined when not analyzed

### Changed
- Schema version 5 -> 6 (additive, non-breaking)
- Version bumped to 0.4.0
- ResumptionBrief extended with refinedGoal, nextSteps, tangentSummary fields
- formatBriefText includes Next Steps and Tangent/Drift sections when available

### Tests
- 137 new tests (638 total, all passing)
- p4-schema-migration.test.ts: 34 tests (v6 migration paths, digest/analysis CRUD, validation, counts)
- p4-digest.test.ts: 29 tests (Claude full-depth, Codex/opencode metadata, digestToPromptText, edge cases)
- p4-llm-providers.test.ts: 49 tests (validateAnalysisResult, OllamaProvider/CloudProvider against HTTP stubs, routing policy table, zero real network)
- p4-analyzer.test.ts: 25 tests (processQueue, analyzeSession, rate limiting, stop, getStatus, edge cases)
- Coverage: 85.09% stmts, 85.99% branches, 91.30% functions

## 0.3.1 (2026-07-17)

### Fixed (Phase 3 Audit Round -- 15 findings from GLM+GPT blind reviews)

**Schema v5 migration:**
- Added active_tool and active_session_id columns to nudge_history for fire-time tangent binding
- Additive migration from v4, v3, v2 paths all tested

**Correctness fixes:**
- Snooze duration now persists snooze_until on the loop and suppresses until deadline (previously all snooze durations were equivalent to the fixed cooldown)
- Permanent-mute bug fixed: stale pending nudges expire after 60min and are swept on startup
- Response handler is transactional: checks decision IS NULL, uses stored fire-time tangent identity for Park/Switch (prevents double-resolve and wrong-tangent mutation)
- Null activity locus no longer triggers false drift nudges (requires confirmed activity elsewhere)
- NaN/corrupt/future timestamps fail-safe suppress instead of bypassing rate limits

**Robustness:**
- nudge.json validated per-field with type checks, bounds clamping, file size cap, array/null rejection
- Monitor lifecycle is a proper state machine (idle/running/stopped) with async stop, no emit-after-stop, watcher error handler
- DND state persists across restart via schema_meta storage
- verifySender added to all 8 pre-existing IPC handlers (window controls, indexer, session count)
- Handoff notes sanitize CR/LF/control characters from untrusted fields

**Display:**
- Banner uses formatDuration helper instead of raw minutes (11464m -> 7.9d)
- goalSeed discriminator shows in banner when urgent and tangent share a project slug
- aria-live region on nudge banner for accessibility
- Buttons disabled while IPC response pending
- Removed double-escaping (escapeHtml before textContent)

**Adapter contract:**
- Added resolveActivityPath to SessionAdapter interface
- Deleted shared-db pseudo-session hack for opencode
- Activity monitor delegates session identification to adapters

**Tooling:**
- ABI guard pretest script prevents Electron/Node better-sqlite3 mismatch

**Tests:** 58 new (501 total), 89.77% stmt coverage

## 0.3.0 (2026-07-17)

### Added (Phase 3 -- Drift-Nudge Daemon)

**Nudge Engine (pure logic, 100% coverage):**
- `NudgeEvaluator`: pure-function decision engine with 7 priority rules (DND, disabled, no-urgent, max-visible, global rate limit, per-session cooldown, activity-elsewhere). Table-testable, zero side effects.
- `generateHandoffNote`: mechanical tangent summary for Park action

**SessionActivityMonitor (engine service):**
- EventEmitter wrapping chokidar file watching: `session-active`, `session-idle`, `activity-shifted` events
- File-append driven, debounced per-session, read-only guarantee (structurally tested)
- Used by both CLI watch and Electron main process (one implementation, two consumers)
- Identifies Claude (UUID JSONL), Codex (sharded JSONL), opencode (DB) sessions from file paths

**Nudge Persistence (schema v4):**
- `nudge_history` table: id, tool, session_id, fired_at, decision, decided_at, handoff_note
- Additive migration from v3 to v4 (preserves loop_states and all existing data)
- v2-to-v4 path tested (both loop_states and nudge_history created)
- Full CRUD: insertNudge, resolveNudge, getLastNudgeForSession, getLastNudgeGlobal, getNudgeHistory, getPendingNudgeCount
- Indexed on fired_at and (tool, session_id) for cooldown queries

**Delivery (UI):**
- In-app nudge banner with three fork buttons: Park, Switch, Snooze (duration picker: 15m/30m/1h/4h)
- Native Electron Notification (click focuses board window)
- Park action: generates handoff note, stores on tangent's loop_states.notes, resolves nudge
- Switch action: tangent becomes urgent, old urgent gets parked
- Snooze action: resolves nudge, cooldown handles suppression
- Dismiss button closes nudge without state change
- Neo-Noir Glass Monitor styled banner with slide-in animation

**Configuration:**
- `NudgeConfig` type: enabled, urgentIdleThresholdMinutes (20), cooldownMinutes (45), globalMinIntervalMinutes (10), maxVisibleNudges (1), doNotDisturb (false)
- User config at `~/.config/openloops/nudge.json`, merged with defaults
- DND toggle in system tray context menu
- Hot-readable via IPC (nudge:config-get, nudge:dnd-toggle, nudge:dnd-get)

**IPC (6 new channels, all hardened):**
- `nudge:fire` (main->renderer push), `nudge:respond` (renderer->main), `nudge:dnd-toggle`, `nudge:dnd-get`, `nudge:config-get`, `nudge:history`
- Sender verification, typed assertion helpers (assertNudgeDecision, assertPositiveInt), history limit cap

### Changed
- Schema version 3 -> 4 (additive, non-breaking)
- `watch.ts` refactored to consume SessionActivityMonitor (shared service)
- Config `LoopsConfig` extended with `nudge: NudgeConfig` sub-object (deep merge in resolveConfig)
- Version bumped to 0.3.0

### Tests
- 101 new tests (443 total, all passing)
- nudge-evaluator.test.ts: 25 tests (all 7 rules + multi-loop priority + config boundaries + handoff note)
- nudge-persistence.test.ts: 27 tests (CRUD, migration v3->v4, v2->v4, CHECK constraints, NudgeRecord shape)
- activity-monitor.test.ts: 15 tests (identification, activity-shifted, debounce, idle, stop, read-only, cross-tool)
- p3-nudge.test.ts: 34 tests (IPC channels, source verification, type exports, config loading, escaping discipline)
- Coverage: 92.05% stmts, 86.89% branches, 96.69% functions

## 0.2.1 (2026-07-17)

### Fixed (Phase 2 Fix Round -- 12 merged findings from GLM 5.2 + GPT 5.5 blind audits)

**Security:**
- Shell injection in resumption briefs: all sessionId/projectPath interpolations POSIX single-quoted via shSingle(); paths with spaces now produce working commands (GLM#3/GPT#1)
- HTML/attribute injection: added escapeAttr() for all attribute interpolations of untrusted data; escapeHtml() applied to projectPath in session card (GLM#1,#2/GPT#3)
- IPC hardening: runtime validation (assertTool/assertState/assertSessionId) on all handlers; event.senderFrame origin verification; contradictory write rejection (snoozed without snoozeUntil); key deduplication and cap on bulk ops (GLM#7,#8/GPT#2,#4)
- Navigation controls: will-navigate blocks non-file:// navigation; setWindowOpenHandler denies all popups; sandbox: false retained (preload ESM limitation) with defense-in-depth compensation (GLM#8/GPT#2)
- Classifier regex safety: compile-once pattern compilation; try/catch per pattern (skip invalid with diagnostic); goalSeed length capped at 500 before matching; nested-quantifier patterns rejected (GLM#5/GPT#7)

**Correctness:**
- Classifier config wired into CLASSIFIER_SPLIT IPC path; loadClassifierConfig() cached at startup (GLM#4/GPT#6)
- Snooze expiry: expired snooze_until normalizes to open in getLoopState/getLoopStatesBulk read path; active snooze and parked hidden from actionable orphan list (GLM#6/GPT#5)
- isActionableOrphan predicate shared by card list, stats row, section badge, status bar, and tray count; resolves "3 Open Loops beside an empty list" (GPT#10)
- Schema version guard: refuses version > SCHEMA_VERSION with clear error; requires positive safe integer; migration DDL + meta bump wrapped in transaction (GPT#8)
- Default classifier patterns anchored/tightened: "Implement the automated run button" and "Document nightly build failures" now correctly classify as MANUAL (GPT#9)
- Composite key parsing eliminated: data-tool + data-session-id attributes read back directly instead of split(':') (GLM#9)

**Performance/lifecycle:**
- getSession(db, tool, sessionId) single-row API replaces O(DB) querySessions scan in BRIEF_GENERATE (GLM#10)
- Explicit tray.destroy() on will-quit (GLM#10)
- Tray Show/Hide label refreshed from window show/hide events (GPT#11)

### Tests
- 105 new tests (342 total, all passing)
- p2-security.test.ts: shell injection, regex safety, schema guard, snooze expiry, classifier wiring, bulk edge cases
- p2-renderer.test.ts: escapeAttr, isActionableOrphan predicate, hostile string rendering, source verification (navigation controls, sandbox, tray lifecycle)

## 0.2.0 (2026-07-17)

### Added (Phase 2 -- Electron Board UI)
- Electron desktop app with Neo-Noir Glass Monitor design system
- Board window: live sessions with goal seeds, todo progress, orphan list by reason
- Universal date slider: presets (today/week/month/all) + draggable range, wired to engine query API
- Loop lifecycle actions: mark urgent / park / snooze(duration) / dismiss / resolve
- Loop state table (schema v3 migration, additive from v2) persists triage decisions in app's SQLite
- Resumption brief panel: goal seed, incomplete/completed todos, resume commands, copy-to-clipboard
- Resume commands per tool: `claude --resume`, `codex resume`, opencode TUI guidance
- Automated session classifier v0: 8 heuristic patterns (heartbeat, cron, forge pipeline, etc.)
- Automated sessions hidden by default with "+N automated" toggle
- System tray icon with open-loop count tooltip, click toggles window
- Frameless transparent window with body::before rounded shadow (Linux-correct pattern)
- Title bar: app icon, name (teal), tagline, about modal, window controls (min/max/close via IPC)
- Status bar: indexer status + session count left, version right
- Background indexer with 60s periodic refresh, progress events forwarded to renderer
- Typed IPC channels (16 channels, contextBridge, contextIsolation: true)
- About modal with app info, GitHub link, license
- Stats row: sessions, live, open loops, tools
- Single-instance lock prevents duplicate windows
- User-editable classifier config at ~/.config/openloops/classifier.json

### Changed
- better-sqlite3 upgraded to 12.11.1 (Electron 35 ABI compatibility)
- Schema version bumped from 2 to 3 (additive migration preserves existing data)
- package.json: version 0.2.0, added electron, @electron/rebuild devDependencies
- Build scripts: `build:ui` copies renderer assets, `start` launches Electron

### Tests
- 81 new tests (237 total, all passing)
- loop-state.test.ts: 23 tests (CRUD, all 6 states, snooze, bulk, migration)
- classifier.test.ts: 39 tests (all patterns, splitting, custom config, loading)
- brief.test.ts: 19 tests (structure, per-tool commands, format, edge cases)

## 0.1.1 (2026-07-17)

### Fixed (Audit Round -- 21 findings from GLM 5.2 + GPT 5.5 blind audits)
- **C1**: Remove mutating WAL pragma from opencode readonly connection; add query_only=ON
- **C2**: Incremental reindex now accumulates message_count/parse_warnings instead of overwriting with deltas
- **H1+M4**: Byte-offset resume: removed broken size-equality short-circuit that missed truncate+regrow
- **H2**: All adapter timestamps normalized to canonical ISO UTC via new Date().toISOString(); Invalid Date guarded
- **H3**: 'today' preset now uses local midnight bounds (not UTC); date-only --to includes the whole day
- **H4**: findFiles now skips symlinks (uses readdirSync withFileTypes + isSymbolicLink check)
- **GPT#4**: Shape guards after JSON.parse in Claude/Codex adapters (null, number, array lines counted as warnings)
- **GPT#6**: idle-orphan bucket now reachable (idleThresholdMinutes default 30->5; removed session.live gate)
- **GPT#8**: Empty todo snapshot ([]) distinguished from absent; full reparse clears stale todos
- **#10**: Sessions keyed by composite (tool, session_id) to prevent cross-tool ID collisions
- **M2**: opencode optional tables (session_message, session_input) introspected before query; graceful degradation
- **M3**: Codex stream errors now surface as parse warnings instead of being swallowed
- **M5**: Codex filename regex anchored to prevent all-digit UUID prefix over-match
- **M6**: Codex session identity uses session_id (canonical) over id
- **L1**: Claude adapter captures real cwd from JSONL, overriding lossy slugToPath decode
- **L4**: Watch refreshes todayRange per cycle, adds 60s idle-check timer, emits first-seen-dead orphans
- **L5**: Removed duplicate test file (tests/fs/read-only.test.ts)
- **L6**: parse_warnings now selected in querySessions/queryLoops SQL
- **L7**: opencode discover stats DB before opening; skips if stat fails

### Added
- `loops scan --full` flag for explicit full-history index
- Default `loops scan` now calls indexToday() for fast response, then renders
- Watch test suite (tests/cli/watch.test.ts)
- Audit findings test suite (tests/audit-findings.test.ts)
- Schema migration support (v1->v2 auto-upgrade)

## 0.1.0 (2026-07-17)

### Added
- Phase 1: core engine + CLI
- Claude Code adapter: full streaming JSONL parser (goal seed, TodoWrite snapshots, message counts, sidechain filtering, malformed-line resilience)
- Codex adapter: discovery + liveness (year/month/day sharded JSONL, session_meta parsing, subagent filtering)
- opencode adapter: discovery + liveness (SQLite-backed, session/todo/project tables)
- Newest-first background indexer with incremental re-indexing (byte-offset tracking for appended JSONL)
- SQLite index database (sessions, todos, indexer_progress tables) in XDG data directory
- Date-range query API (querySessions, queryLoops) with indexed column filtering and presets (today/week/month/all)
- Tier-0 orphan detection: dead+pending todos, idle+incomplete todos, no-todo-data sessions
- CLI: `loops scan [--today|--since|--from/--to] [--json]` with human-readable and machine-readable output
- CLI: `loops watch` with chokidar file watching and session lifecycle events
- Read-only filesystem guarantee structurally enforced (dedicated fs wrapper module, grep-based test)
- Synthetic test fixtures (no real transcript content)
