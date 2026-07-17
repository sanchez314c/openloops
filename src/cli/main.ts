#!/usr/bin/env node

/**
 * OpenLoops CLI entry point.
 *
 * Usage:
 *   loops scan [--today|--since <date>|--from <date> --to <date>] [--json]
 *   loops watch
 */

import { parseArgs } from 'node:util';
import { runScan } from './scan.js';
import { runWatch } from './watch.js';

const USAGE = `
OpenLoops - Mission Control for Agentic Coding

Usage:
  loops scan [options]    Scan and report on sessions and orphaned loops
  loops watch             Watch for session changes in real time

Scan Options:
  --today                 Show today's sessions (default)
  --since <date>          Show sessions since a date (e.g., 2026-07-01)
  --from <date>           Start of date range
  --to <date>             End of date range
  --json                  Output as JSON

Examples:
  loops scan              Today's sessions and orphans
  loops scan --since 2026-07-01   Sessions since July 1st
  loops scan --json       Machine-readable output
  loops watch             Real-time session monitoring
`.trim();

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    process.exit(0);
  }

  if (command === 'scan') {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        today: { type: 'boolean', default: false },
        full: { type: 'boolean', default: false },
        since: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      strict: true,
    });

    const output = await runScan({
      today: values.today,
      full: values.full,
      since: values.since,
      from: values.from,
      to: values.to,
      json: values.json,
    });

    console.log(output);
  } else if (command === 'watch') {
    const { stop } = await runWatch((event) => {
      const prefix = `[${event.timestamp.slice(11, 19)}]`;
      console.log(`${prefix} ${event.message}`);
    });

    // Clean SIGINT shutdown
    const shutdown = () => {
      console.log('\nShutting down...');
      stop();
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    // Keep alive
    await new Promise(() => {}); // Runs until signal
  } else {
    console.error(`Unknown command: ${command}`);
    console.log(USAGE);
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
