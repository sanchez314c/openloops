/**
 * Scan command tests -- resolveRange, runScan integration.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveRange, runScan } from '../../src/cli/scan.js';
import { generateClaudeFixture } from '../fixtures/generate.js';

// ---------------------------------------------------------------------------
// resolveRange
// ---------------------------------------------------------------------------
describe('resolveRange', () => {
  it('defaults to today preset when no options given', () => {
    const range = resolveRange({});
    expect(range.from).toBeDefined();
    expect(range.to).toBeDefined();
    // Verify from/to span the local calendar date (same day)
    const fromDate = new Date(range.from!);
    const toDate = new Date(range.to!);
    expect(fromDate.getDate()).toBe(toDate.getDate());
    expect(fromDate.getHours()).toBe(0);
    expect(toDate.getHours()).toBe(23);
  });

  it('--since sets from to the given date and to to now', () => {
    const range = resolveRange({ since: '2026-07-01' });
    expect(range.from).toBeDefined();
    expect(range.to).toBeDefined();
    expect(new Date(range.from!).toISOString().slice(0, 10)).toBe('2026-07-01');
    // `to` should be close to now
    const toMs = new Date(range.to!).getTime();
    expect(Math.abs(toMs - Date.now())).toBeLessThan(5000);
  });

  it('--from and --to set explicit range', () => {
    const range = resolveRange({ from: '2026-07-01', to: '2026-07-15' });
    // from is date-only: parsed as UTC midnight by Date constructor
    expect(new Date(range.from!).toISOString().slice(0, 10)).toBe('2026-07-01');
    // to is date-only: adjusted to local end-of-day for that date
    const toDate = new Date(range.to!);
    expect(toDate.getFullYear()).toBe(2026);
    expect(toDate.getMonth()).toBe(6); // July = 6 (0-indexed)
    expect(toDate.getDate()).toBe(15);
    expect(toDate.getHours()).toBe(23);
    expect(toDate.getMinutes()).toBe(59);
  });

  it('--from without --to leaves to undefined', () => {
    const range = resolveRange({ from: '2026-07-01' });
    expect(range.from).toBeDefined();
    expect(range.to).toBeUndefined();
  });

  it('--to without --from leaves from undefined', () => {
    const range = resolveRange({ to: '2026-07-31' });
    expect(range.from).toBeUndefined();
    expect(range.to).toBeDefined();
  });

  it('--today flag falls through to default (today preset)', () => {
    const range = resolveRange({ today: true });
    const fromDate = new Date(range.from!);
    const toDate = new Date(range.to!);
    expect(fromDate.getDate()).toBe(toDate.getDate());
    expect(fromDate.getHours()).toBe(0);
    expect(toDate.getHours()).toBe(23);
  });

  it('--to with date-only string includes end-of-day (H3)', () => {
    const range = resolveRange({ to: '2026-07-15' });
    expect(range.to).toBeDefined();
    // The resulting date should represent end-of-day (local 23:59:59.999) for July 15
    const toDate = new Date(range.to!);
    expect(toDate.getFullYear()).toBe(2026);
    expect(toDate.getMonth()).toBe(6); // July = 6 (0-indexed)
    expect(toDate.getDate()).toBe(15);
    expect(toDate.getHours()).toBe(23);
    expect(toDate.getMinutes()).toBe(59);
    expect(toDate.getSeconds()).toBe(59);
    expect(toDate.getMilliseconds()).toBe(999);
  });

  it('--to with explicit time preserves the time (H3)', () => {
    const range = resolveRange({ to: '2026-07-15T12:00:00Z' });
    expect(range.to).toBeDefined();
    // Should NOT adjust to end-of-day when time is explicit
    expect(range.to).toContain('T12:00:00');
  });
});

// ---------------------------------------------------------------------------
// Finding #11: runScan defaults to indexToday(), not full index()
// ---------------------------------------------------------------------------
describe('runScan / today-first indexing (Finding #11)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-f11-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('default scan indexes today sessions and returns them before backlog completes', async () => {
    const claudeStore = join(tmpDir, 'claude-store');

    // Create a "today" session
    const todaySlug = join(claudeStore, '-home-today');
    mkdirSync(todaySlug, { recursive: true });
    writeFileSync(
      join(todaySlug, 'today-session.jsonl'),
      generateClaudeFixture({
        sessionId: 'today-session',
        goalMessage: 'Working on today tasks for finding 11 validation test',
      }).join('\n') + '\n',
    );

    // Create an old session (7 days ago) -- should NOT appear in default scan
    const oldSlug = join(claudeStore, '-home-old');
    mkdirSync(oldSlug, { recursive: true });
    const oldFixture = generateClaudeFixture({
      sessionId: 'old-session',
      goalMessage: 'Old work from last week for finding 11 test',
      startTime: '2026-07-10T10:00:00.000Z',
      endTime: '2026-07-10T11:00:00.000Z',
    });
    writeFileSync(join(oldSlug, 'old-session.jsonl'), oldFixture.join('\n') + '\n');
    // Set old mtime
    const oldDate = new Date('2026-07-10T10:00:00.000Z');
    const { utimesSync } = await import('node:fs');
    utimesSync(join(oldSlug, 'old-session.jsonl'), oldDate, oldDate);

    const output = await runScan({
      json: true,
      config: {
        storePaths: {
          claude: claudeStore,
          codex: join(tmpDir, 'no-codex'),
          opencode: join(tmpDir, 'no-opencode'),
        },
        dbPath: join(tmpDir, 'f11.db'),
      },
    });

    const data = JSON.parse(output);
    // Default scan queries today's range, so only today-session should appear
    const sessionIds = data.sessions.map((s: { sessionId: string }) => s.sessionId);
    expect(sessionIds).toContain('today-session');
    // Old session should NOT appear in the today-scoped result
    expect(sessionIds).not.toContain('old-session');
  });

  it('--full flag indexes all sessions including backlog', async () => {
    const claudeStore = join(tmpDir, 'claude-store');

    // Create an old session
    const oldSlug = join(claudeStore, '-home-backlog');
    mkdirSync(oldSlug, { recursive: true });
    const oldFixture = generateClaudeFixture({
      sessionId: 'backlog-session',
      goalMessage: 'Old backlog session for finding 11 full scan test',
      startTime: '2026-07-10T10:00:00.000Z',
      endTime: '2026-07-10T11:00:00.000Z',
    });
    writeFileSync(join(oldSlug, 'backlog-session.jsonl'), oldFixture.join('\n') + '\n');
    const oldDate = new Date('2026-07-10T10:00:00.000Z');
    const { utimesSync } = await import('node:fs');
    utimesSync(join(oldSlug, 'backlog-session.jsonl'), oldDate, oldDate);

    const output = await runScan({
      full: true,
      from: '2026-07-01',
      json: true,
      config: {
        storePaths: {
          claude: claudeStore,
          codex: join(tmpDir, 'no-codex'),
          opencode: join(tmpDir, 'no-opencode'),
        },
        dbPath: join(tmpDir, 'f11-full.db'),
      },
    });

    const data = JSON.parse(output);
    const sessionIds = data.sessions.map((s: { sessionId: string }) => s.sessionId);
    expect(sessionIds).toContain('backlog-session');
  });
});

// ---------------------------------------------------------------------------
// runScan integration
// ---------------------------------------------------------------------------
describe('runScan', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-scan-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('produces human-readable output with synthetic Claude data', async () => {
    const claudeStore = join(tmpDir, 'claude-store');
    const slugDir = join(claudeStore, '-home-test-project');
    mkdirSync(slugDir, { recursive: true });

    writeFileSync(
      join(slugDir, 'scan-session.jsonl'),
      generateClaudeFixture({
        sessionId: 'scan-session',
        goalMessage: 'Test scan command integration with synthetic data',
      }).join('\n') + '\n',
    );

    const output = await runScan({
      config: {
        storePaths: {
          claude: claudeStore,
          codex: join(tmpDir, 'no-codex'),
          opencode: join(tmpDir, 'no-opencode'),
        },
        dbPath: join(tmpDir, 'scan.db'),
      },
    });

    expect(output).toContain('OpenLoops');
    expect(output).toContain('sessions');
    expect(output).toMatch(/\d+ sessions/i);
  });

  it('produces valid JSON output with --json flag', async () => {
    const claudeStore = join(tmpDir, 'claude-store');
    const slugDir = join(claudeStore, '-home-project-json');
    mkdirSync(slugDir, { recursive: true });

    writeFileSync(
      join(slugDir, 'json-session.jsonl'),
      generateClaudeFixture({
        sessionId: 'json-session',
        goalMessage: 'Test JSON output format from scan command integration',
        todos: [{ content: 'Test task', status: 'pending' }],
      }).join('\n') + '\n',
    );

    const output = await runScan({
      json: true,
      config: {
        storePaths: {
          claude: claudeStore,
          codex: join(tmpDir, 'no-codex'),
          opencode: join(tmpDir, 'no-opencode'),
        },
        dbPath: join(tmpDir, 'scan-json.db'),
      },
    });

    const data = JSON.parse(output);
    expect(data).toHaveProperty('indexer');
    expect(data).toHaveProperty('sessions');
    expect(data).toHaveProperty('orphans');
    expect(data).toHaveProperty('totals');
    expect(Array.isArray(data.sessions)).toBe(true);
    expect(data.sessions.length).toBeGreaterThanOrEqual(1);
    expect(data.sessions[0]).toHaveProperty('tool', 'claude');
  });
});
