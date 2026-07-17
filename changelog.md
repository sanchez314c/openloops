# Changelog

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
