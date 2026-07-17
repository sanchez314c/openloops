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
    const today = new Date().toISOString().slice(0, 10);
    expect(range.from).toBeDefined();
    expect(range.to).toBeDefined();
    expect(range.from!.slice(0, 10)).toBe(today);
    expect(range.to!.slice(0, 10)).toBe(today);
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
    expect(new Date(range.from!).toISOString().slice(0, 10)).toBe('2026-07-01');
    expect(new Date(range.to!).toISOString().slice(0, 10)).toBe('2026-07-15');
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
    const today = new Date().toISOString().slice(0, 10);
    expect(range.from!.slice(0, 10)).toBe(today);
    expect(range.to!.slice(0, 10)).toBe(today);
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
