# Changelog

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
