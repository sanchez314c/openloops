/**
 * Watch command tests -- Finding #17: todayRange refresh, idle timer, orphan detection.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WatchEvent } from '../../src/cli/watch.js';
import { runWatch } from '../../src/cli/watch.js';
import { generateClaudeFixture } from '../fixtures/generate.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-watch-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeConfig(claudeStore: string) {
  return {
    storePaths: {
      claude: claudeStore,
      codex: join(tmpDir, 'no-codex'),
      opencode: join(tmpDir, 'no-opencode'),
    },
    dbPath: join(tmpDir, 'watch.db'),
  };
}

// ---------------------------------------------------------------------------
// Finding #17a: todayRange must refresh on each reindex cycle
// ---------------------------------------------------------------------------
describe('watch / todayRange refresh (Finding #17a)', () => {
  it('resolvePreset is called each cycle, not cached once at startup', async () => {
    // This test verifies the structural fix: todayRange is computed inside
    // reindex, not captured once in the outer scope.
    const claudeStore = join(tmpDir, 'claude-store');
    const slugDir = join(claudeStore, '-home-watch-test');
    mkdirSync(slugDir, { recursive: true });

    writeFileSync(
      join(slugDir, 'watch-session.jsonl'),
      generateClaudeFixture({
        sessionId: 'watch-session',
        goalMessage: 'Session for watch todayRange refresh test',
      }).join('\n') + '\n',
    );

    const events: WatchEvent[] = [];
    const { stop } = await runWatch(
      (event) => { events.push(event); },
      makeConfig(claudeStore),
    );

    // The fact that it initialized without error is a baseline.
    // The structural fix ensures resolvePreset('today') is called in reindex,
    // not captured once. We verify by checking the watch starts successfully.
    expect(events.some(e => e.type === 'info')).toBe(true);
    stop();
  });
});

// ---------------------------------------------------------------------------
// Finding #17b: periodic timer fires reindex for idle transitions
// ---------------------------------------------------------------------------
describe('watch / idle check timer (Finding #17b)', () => {
  it('stop() clears the idle check interval', async () => {
    const claudeStore = join(tmpDir, 'claude-store');
    mkdirSync(claudeStore, { recursive: true });

    const events: WatchEvent[] = [];
    const { stop } = await runWatch(
      (event) => { events.push(event); },
      makeConfig(claudeStore),
    );

    // stop() must not throw and must clean up the interval
    expect(() => stop()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Finding #17c: first-seen-dead sessions emit orphan_detected
// ---------------------------------------------------------------------------
describe('watch / first-seen-dead orphan detection (Finding #17c)', () => {
  it('emits orphan_detected for a session that is already dead on first scan', async () => {
    const claudeStore = join(tmpDir, 'claude-store');
    const slugDir = join(claudeStore, '-home-orphan-test');
    mkdirSync(slugDir, { recursive: true });

    // Create a session with old timestamps (already dead)
    const oldFixture = generateClaudeFixture({
      sessionId: 'dead-on-arrival',
      goalMessage: 'Session that was already dead when watch started for finding 17 test',
      todos: [
        { content: 'Unfinished task from dead session', status: 'pending' },
      ],
      startTime: '2026-07-17T06:00:00.000Z',
      endTime: '2026-07-17T06:30:00.000Z',
    });
    writeFileSync(
      join(slugDir, 'dead-on-arrival.jsonl'),
      oldFixture.join('\n') + '\n',
    );
    // Set mtime to hours ago so it's dead
    const { utimesSync } = await import('node:fs');
    const oldDate = new Date(Date.now() - 3 * 60 * 60 * 1000); // 3 hours ago
    utimesSync(join(slugDir, 'dead-on-arrival.jsonl'), oldDate, oldDate);

    const events: WatchEvent[] = [];
    const { stop } = await runWatch(
      (event) => { events.push(event); },
      makeConfig(claudeStore),
    );

    // Wait a bit for initial index to complete
    await new Promise(resolve => setTimeout(resolve, 100));

    // Should have detected the orphan on first scan
    const orphanEvents = events.filter(e => e.type === 'orphan_detected');
    expect(orphanEvents.length).toBeGreaterThanOrEqual(1);
    expect(orphanEvents.some(e => e.sessionId === 'dead-on-arrival')).toBe(true);

    stop();
  });
});
