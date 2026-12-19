> **IN PROGRESS. USE AT YOUR OWN RISK.**
> This project is unfinished and changes without notice.

# OpenLoops

Mission control for agentic coding. Local, read-only observer for CLI-agent sessions.

## Status

Phase 4: Tier-1/2 LLM analyzer -- sessions get structured digests that local (Ollama) or cloud (BYOK) LLMs analyze for refined goals, status verdicts, next steps, and tangent detection. Privacy-first: cloud OFF by default, transcripts never leave the machine unless you enable BYOK. Analyzed loops sharpen in place on the board.

Phase 3 drift-nudge daemon, Phase 2 board UI, and Phase 1 CLI (`loops scan`, `loops watch`) work unchanged.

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
- **Drift-nudge daemon**: marks loops urgent, watches where activity is, fires a gentle interrupt when an urgent loop sits idle. Three-way fork: Park (auto-handoff note on tangent), Switch (re-stack priorities), Snooze (configurable duration)
- Native OS notification on nudge (click focuses board)
- Do-not-disturb toggle in system tray
- System tray icon with open-loop badge count
- **LLM analyzer**: Tier-1 (local Ollama) / Tier-2 (BYOK cloud) analysis sharpens loop goals, detects status (open/resolved/abandoned/forked), suggests next steps. Settings panel (gear icon) for provider config and queue monitoring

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
- **Activity monitor** -- event-emitting watcher service tracking which session is active
- **Nudge evaluator** -- pure-function decision engine (urgent+idle+activity-elsewhere, cooldowns, rate limits, DND)
- **Nudge persistence** -- nudge history table for cooldown survival across restarts and future analytics
- **Digest generator** -- compact structured session digests (full-depth for Claude, metadata for Codex/opencode)
- **LLM providers** -- Ollama (local, auto-model-pick), BYOK cloud (Anthropic + OpenAI-compatible), routing policy
- **Analyzer service** -- background queue, rate-limited, strict output contract validation with retry
- **Electron UI** -- frameless transparent board, typed IPC, contextIsolation, nudge banner, analyzer settings panel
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

Nudge thresholds can be customized at `~/.config/openloops/nudge.json`:

```json
{
  "urgentIdleThresholdMinutes": 20,
  "cooldownMinutes": 45,
  "globalMinIntervalMinutes": 10,
  "maxVisibleNudges": 1,
  "enabled": true,
  "doNotDisturb": false
}
```

All fields optional -- missing fields use the defaults shown above. DND can also be toggled from the system tray.

Analyzer settings at `~/.config/openloops/analyzer.json`:

```json
{
  "routingPolicy": "local",
  "local": {
    "baseUrl": "http://127.0.0.1:11434",
    "model": null,
    "timeoutMs": 120000
  },
  "cloud": {
    "enabled": false,
    "provider": "anthropic",
    "model": null,
    "baseUrl": null,
    "timeoutMs": 60000
  },
  "maxDigestChars": 4000,
  "concurrency": 1,
  "maxRequestsPerMinute": 10
}
```

Routing policies: `none` (default, Tier-0 only), `local` (Ollama), `cloud` (BYOK), `local-first` (Ollama with cloud fallback). Cloud API keys stored separately in `~/.config/openloops/analyzer-key.json` with 0600 permissions. Settings also configurable via the gear icon in the title bar.

## Dependencies

- `better-sqlite3` -- local SQLite for the index database and loop state
- `chokidar` -- reliable cross-platform file watching
- `electron` -- desktop UI (devDependency)

## License

MIT
