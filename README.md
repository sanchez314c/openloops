# OpenLoops

Mission control for agentic coding. Local, read-only observer for CLI-agent sessions.

## Status

Phase 2: Electron board UI on top of the phase-1 engine. Scans local transcripts, shows live sessions and orphaned loops in a Neo-Noir Glass Monitor dashboard with date-range filtering, loop lifecycle actions, and resumption briefs.

Phase 1 CLI (`loops scan`, `loops watch`) still works unchanged.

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

For the Electron UI (requires native module rebuild for Electron):
```bash
npm run build:ui
npx electron-rebuild   # rebuild better-sqlite3 for Electron's Node ABI
npm run start          # or: npx electron dist/ui/main.js
```

## Usage

### Desktop Board

```bash
npm run start
```

Opens the Electron board with:
- Live session cards with goal seeds and todo progress
- Orphaned loop detection grouped by reason (dead+pending, idle+incomplete, no-todo-data)
- Date slider (today/week/month/all + custom range) wired to the SQLite query API
- Loop lifecycle actions (mark urgent, park, snooze, dismiss, resolve)
- Resumption briefs with copy-to-clipboard resume commands per tool
- Automated session classifier (heartbeat/cron/forge patterns hidden behind toggle)
- System tray icon with open-loop badge count

### CLI

```bash
# Today's sessions and orphaned loops
npx loops scan

# Sessions since a date
npx loops scan --since 2026-07-01

# Date range
npx loops scan --from 2026-07-01 --to 2026-07-15

# Machine-readable output
npx loops scan --json

# Full history index
npx loops scan --full

# Real-time monitoring
npx loops watch
```

## Architecture

- **Adapters** -- per-tool session discovery, parsing, and liveness detection
- **Indexer** -- newest-first background indexing into local SQLite (XDG data dir)
- **Query API** -- date-range filtered queries over indexed data
- **Orphan detection** -- Tier-0 mechanical analysis (todo state, liveness, idle thresholds)
- **Loop state** -- persistent triage lifecycle (urgent/parked/snoozed/resolved/dismissed)
- **Classifier** -- heuristic automated-session detection (configurable patterns)
- **Brief generator** -- mechanical resumption briefs with per-tool resume commands
- **Electron UI** -- frameless transparent board, typed IPC, contextIsolation
- **Read-only guarantee** -- structurally enforced; session stores are never written to

## Configuration

Automated classifier patterns can be customized at `~/.config/openloops/classifier.json`:

```json
{
  "automatedPatterns": [
    { "pattern": "my-custom-pattern", "label": "Custom automation" }
  ]
}
```

User patterns are appended to the 8 built-in defaults.

## Dependencies

- `better-sqlite3` -- local SQLite for the index database and loop state
- `chokidar` -- reliable cross-platform file watching
- `electron` -- desktop UI (devDependency)

## License

MIT
