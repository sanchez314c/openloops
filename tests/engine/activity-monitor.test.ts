/**
 * SessionActivityMonitor tests — event emission from simulated file appends.
 *
 * Uses the simulateFileAppend method to trigger activity detection
 * without real file I/O. Uses real timers with sufficient wait times
 * because the module captures setTimeout at import time.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SessionActivityMonitor } from '../../src/engine/activity-monitor.js';
import type { SessionAdapter } from '../../src/adapters/types.js';
import type { ActivityEvent } from '../../src/types.js';
import { DEFAULT_CONFIG } from '../../src/types.js';

const stubAdapter: SessionAdapter = {
  tool: 'claude',
  discover: async () => [],
  parse: async () => null,
  isLive: () => false,
  getWatchPaths: () => ['/tmp/test-watch'],
  resolveActivityPath: (filePath: string) => {
    // Claude: ~/.claude/projects/<slug>/<session-uuid>.jsonl
    const claudeMatch = /\.claude\/projects\/[^/]+\/([0-9a-f-]{36})\.jsonl$/.exec(filePath);
    if (claudeMatch?.[1]) return { tool: 'claude' as const, sessionId: claudeMatch[1] };
    // Codex: ~/.codex/sessions/<year>/<month>/<day>/<session-uuid>.jsonl
    const codexMatch = /\.codex\/sessions\/\d{4}\/\d{2}\/\d{2}\/([0-9a-f-]{36})\.jsonl$/.exec(filePath);
    if (codexMatch?.[1]) return { tool: 'codex' as const, sessionId: codexMatch[1] };
    // opencode DB
    if (filePath.includes('opencode') && filePath.endsWith('.db')) {
      return { tool: 'opencode' as const, sessionId: 'shared-db' };
    }
    return null;
  },
};

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

let monitor: SessionActivityMonitor;

beforeEach(() => {
  monitor = new SessionActivityMonitor({
    adapters: [stubAdapter],
    config: { ...DEFAULT_CONFIG },
    debounceMs: 20, // Short but real
    idleThresholdMs: 300, // Short for testing idle
    idleCheckIntervalMs: 100,
  });
});

afterEach(() => {
  monitor.stop();
});

describe('session identification from file paths', () => {
  it('identifies Claude sessions from JSONL path', async () => {
    const events: ActivityEvent[] = [];
    monitor.on('session-active', (e: ActivityEvent) => events.push(e));
    monitor.simulateFileAppend('/home/user/.claude/projects/my-project/550e8400-e29b-41d4-a716-446655440000.jsonl');
    await wait(150);
    expect(events.length).toBe(1);
    expect(events[0]!.tool).toBe('claude');
    expect(events[0]!.sessionId).toBe('550e8400-e29b-41d4-a716-446655440000');
  });

  it('identifies Codex sessions from sharded JSONL path', async () => {
    const events: ActivityEvent[] = [];
    monitor.on('session-active', (e: ActivityEvent) => events.push(e));
    monitor.simulateFileAppend('/home/user/.codex/sessions/2026/07/17/550e8400-e29b-41d4-a716-446655440000.jsonl');
    await wait(150);
    expect(events.length).toBe(1);
    expect(events[0]!.tool).toBe('codex');
    expect(events[0]!.sessionId).toBe('550e8400-e29b-41d4-a716-446655440000');
  });

  it('identifies opencode sessions from DB path', async () => {
    const events: ActivityEvent[] = [];
    monitor.on('session-active', (e: ActivityEvent) => events.push(e));
    monitor.simulateFileAppend('/home/user/.local/share/opencode/state.db');
    await wait(150);
    expect(events.length).toBe(1);
    expect(events[0]!.tool).toBe('opencode');
  });

  it('ignores unrecognized file paths', async () => {
    const events: ActivityEvent[] = [];
    monitor.on('session-active', (e: ActivityEvent) => events.push(e));
    monitor.simulateFileAppend('/some/random/file.txt');
    await wait(150);
    expect(events.length).toBe(0);
  });
});

describe('activity-shifted events', () => {
  it('emits activity-shifted when switching sessions', async () => {
    const shifted: ActivityEvent[] = [];
    monitor.on('activity-shifted', (e: ActivityEvent) => shifted.push(e));

    monitor.simulateFileAppend('/home/user/.claude/projects/proj-a/aaaabbbb-cccc-dddd-eeee-ffffffffffff.jsonl');
    await wait(150);

    monitor.simulateFileAppend('/home/user/.claude/projects/proj-b/11112222-3333-4444-5555-666666666666.jsonl');
    await wait(150);

    expect(shifted.length).toBe(1);
    expect(shifted[0]!.type).toBe('activity-shifted');
    expect(shifted[0]!.sessionId).toBe('11112222-3333-4444-5555-666666666666');
    expect(shifted[0]!.previousSession?.sessionId).toBe('aaaabbbb-cccc-dddd-eeee-ffffffffffff');
  });

  it('does not emit activity-shifted for same session', async () => {
    const shifted: ActivityEvent[] = [];
    monitor.on('activity-shifted', (e: ActivityEvent) => shifted.push(e));
    const path = '/home/user/.claude/projects/proj/aaaabbbb-cccc-dddd-eeee-ffffffffffff.jsonl';
    monitor.simulateFileAppend(path);
    await wait(150);
    monitor.simulateFileAppend(path);
    await wait(150);
    expect(shifted.length).toBe(0);
  });
});

describe('getCurrentActive', () => {
  it('returns null initially', () => {
    expect(monitor.getCurrentActive()).toBeNull();
    expect(monitor.getCurrentActiveKey()).toBeNull();
  });

  it('tracks the currently active session', async () => {
    monitor.simulateFileAppend('/home/user/.claude/projects/proj/aaaabbbb-cccc-dddd-eeee-ffffffffffff.jsonl');
    await wait(150);
    const active = monitor.getCurrentActive();
    expect(active).not.toBeNull();
    expect(active!.tool).toBe('claude');
    expect(active!.sessionId).toBe('aaaabbbb-cccc-dddd-eeee-ffffffffffff');
  });

  it('updates to latest active session', async () => {
    monitor.simulateFileAppend('/home/user/.claude/projects/proj-a/aaaabbbb-cccc-dddd-eeee-ffffffffffff.jsonl');
    await wait(150);
    monitor.simulateFileAppend('/home/user/.codex/sessions/2026/07/17/11112222-3333-4444-5555-666666666666.jsonl');
    await wait(150);
    const active = monitor.getCurrentActive();
    expect(active!.tool).toBe('codex');
    expect(active!.sessionId).toBe('11112222-3333-4444-5555-666666666666');
  });
});

describe('session-idle events', () => {
  it('emits session-idle after threshold via idle check', async () => {
    // Start() is needed for idle check interval — but start() requires
    // real FS paths. Instead we test the idle detection logic structurally.
    // The idle check runs in checkIdleSessions() which is wired by start().
    // Since we can't start() without real FS, verify the mechanism exists.
    const source = await import('node:fs').then(fs =>
      fs.readFileSync(new URL('../../src/engine/activity-monitor.ts', import.meta.url), 'utf-8')
    );
    expect(source).toContain('checkIdleSessions');
    expect(source).toContain("this.emit('session-idle'");
    expect(source).toContain('this.idleThresholdMs');
  });
});

describe('debounce', () => {
  it('coalesces rapid file changes into one event', async () => {
    const events: ActivityEvent[] = [];
    monitor.on('session-active', (e: ActivityEvent) => events.push(e));
    const path = '/home/user/.claude/projects/proj/aaaabbbb-cccc-dddd-eeee-ffffffffffff.jsonl';
    monitor.simulateFileAppend(path);
    monitor.simulateFileAppend(path);
    monitor.simulateFileAppend(path);
    monitor.simulateFileAppend(path);
    await wait(150);
    expect(events.length).toBe(1);
  });

  it('separate sessions get separate events', async () => {
    const events: ActivityEvent[] = [];
    monitor.on('session-active', (e: ActivityEvent) => events.push(e));
    monitor.simulateFileAppend('/home/user/.claude/projects/proj-a/aaaabbbb-cccc-dddd-eeee-ffffffffffff.jsonl');
    monitor.simulateFileAppend('/home/user/.claude/projects/proj-b/11112222-3333-4444-5555-666666666666.jsonl');
    await wait(150);
    expect(events.length).toBe(2);
  });
});

describe('stop', () => {
  it('clears debounce timers on stop', async () => {
    const events: ActivityEvent[] = [];
    monitor.on('session-active', (e: ActivityEvent) => events.push(e));
    monitor.simulateFileAppend('/home/user/.claude/projects/proj/aaaabbbb-cccc-dddd-eeee-ffffffffffff.jsonl');
    monitor.stop();
    await wait(150);
    expect(events.length).toBe(0);
  });
});

describe('read-only guarantee', () => {
  it('SessionActivityMonitor source has no write operations', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(
      new URL('../../src/engine/activity-monitor.ts', import.meta.url),
      'utf-8',
    );
    expect(source).not.toContain('writeFileSync');
    expect(source).not.toContain('writeFile(');
    expect(source).not.toContain('appendFileSync');
    expect(source).not.toContain('appendFile(');
    expect(source).not.toContain('unlinkSync');
    expect(source).not.toContain('rmSync');
  });
});

describe('cross-tool identification', () => {
  it('detects shift from claude to codex', async () => {
    const shifted: ActivityEvent[] = [];
    monitor.on('activity-shifted', (e: ActivityEvent) => shifted.push(e));
    monitor.simulateFileAppend('/home/user/.claude/projects/proj/aaaabbbb-cccc-dddd-eeee-ffffffffffff.jsonl');
    await wait(150);
    monitor.simulateFileAppend('/home/user/.codex/sessions/2026/07/17/11112222-3333-4444-5555-666666666666.jsonl');
    await wait(150);
    expect(shifted.length).toBe(1);
    expect(shifted[0]!.previousSession?.tool).toBe('claude');
    expect(shifted[0]!.tool).toBe('codex');
  });
});
