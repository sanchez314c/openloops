# OpenLoops

Mission control for agentic coding. Local, read-only observer for CLI-agent sessions.

## Status

Phase 1: core engine + CLI. No UI, no LLM analysis. Tier-0 mechanical analysis only.

## What it does

Watches local session transcripts from multiple CLI coding agents and reconstructs every open loop -- tasks that were started but never finished, sessions that went idle with pending work, goals that got diverted.

Supported tools:
- **Claude Code** -- full JSONL streaming parser (goal seed, TodoWrite snapshots, message counts)
- **Codex** -- discovery + liveness
- **opencode** -- discovery + liveness

Adapter interface is extensible for future tools (Gemini CLI, Aider, Cursor).

## Install

```bash
npm install
npm run build
```

## Usage

```bash
# Today's sessions and orphaned loops
npx loops scan

# Sessions since a date
npx loops scan --since 2026-07-01

# Date range
npx loops scan --from 2026-07-01 --to 2026-07-15

# Machine-readable output
npx loops scan --json

# Real-time monitoring
npx loops watch
```

## Architecture

- **Adapters** -- per-tool session discovery, parsing, and liveness detection
- **Indexer** -- newest-first background indexing into local SQLite (XDG data dir)
- **Query API** -- date-range filtered queries over indexed data
- **Orphan detection** -- Tier-0 mechanical analysis (todo state, liveness, idle thresholds)
- **Read-only guarantee** -- structurally enforced; session stores are never written to

## Dependencies

- `better-sqlite3` -- local SQLite for the index database
- `chokidar` -- reliable cross-platform file watching

## License

MIT
