/**
 * Codex adapter tests -- discovery, parse, subagent filtering, liveness.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync, writeFileSync, mkdirSync, rmSync,
  statSync, utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CodexAdapter } from '../../src/adapters/codex.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';
import type { DiscoveredSession } from '../../src/adapters/types.js';
import {
  generateCodexFixture,
  codexSessionMeta,
  codexUserMessage,
  codexEventMsg,
} from '../fixtures/generate.js';

let tmpDir: string;
let adapter: CodexAdapter;
let config: LoopsConfig;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-codex-'));
  adapter = new CodexAdapter();
  config = { ...DEFAULT_CONFIG, storePaths: { codex: tmpDir } };
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/** Build a year/month/day sharded directory and return the full file path. */
function createShardedFile(
  filename: string,
  content: string,
  date = '2026-07-17',
): string {
  const [year, month, day] = date.split('-');
  const dir = join(tmpDir, year!, month!, day!);
  mkdirSync(dir, { recursive: true });
  const fp = join(dir, filename);
  writeFileSync(fp, content);
  return fp;
}

function makeDiscovered(sessionId: string, filePath: string): DiscoveredSession {
  const st = statSync(filePath);
  return {
    sessionId,
    tool: 'codex',
    filePath,
    projectPath: '/home/test',
    projectSlug: 'home-test',
    lastModified: st.mtime.toISOString(),
    fileSize: st.size,
  };
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------
describe('CodexAdapter / discover', () => {
  it('discovers rollout-*.jsonl files in year/month/day sharded dirs', async () => {
    const lines = generateCodexFixture({
      sessionId: 'sess-1',
      threadId: 'thread-a1b2c3',
      cwd: '/home/test/project',
      goalMessage: 'Implement feature for Codex discovery test fixture',
      timestamp: '2026-07-17T10:00:00.000Z',
    });

    const fname = 'rollout-2026-07-17T10-00-00-a1b2c3d4-e5f6-7890-abcd-ef1234567890.jsonl';
    createShardedFile(fname, lines.join('\n') + '\n', '2026-07-17');

    const sessions = await adapter.discover(config);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.tool).toBe('codex');
    expect(sessions[0]!.projectPath).toBe('/home/test/project');
    expect(sessions[0]!.fileSize).toBeGreaterThan(0);
  });

  it('skips sessions with thread_source: "subagent"', async () => {
    // Main session
    const mainLines = generateCodexFixture({
      sessionId: 'main-sess',
      threadId: 'thread-main',
      cwd: '/home/test',
      goalMessage: 'Main session goal message for subagent filter test',
    });
    createShardedFile(
      'rollout-2026-07-17T10-00-00-a1000000-0000-0000-0000-000000000001.jsonl',
      mainLines.join('\n') + '\n',
    );

    // Subagent session (should be filtered out)
    const subLines = generateCodexFixture({
      sessionId: 'sub-sess',
      threadId: 'thread-sub',
      cwd: '/home/test',
      isSubagent: true,
    });
    createShardedFile(
      'rollout-2026-07-17T10-05-00-b2000000-0000-0000-0000-000000000002.jsonl',
      subLines.join('\n') + '\n',
    );

    const sessions = await adapter.discover(config);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionId).not.toBe('sub-sess');
  });

  it('returns empty array when store path does not exist', async () => {
    const cfg: LoopsConfig = {
      ...DEFAULT_CONFIG,
      storePaths: { codex: join(tmpDir, 'nonexistent') },
    };
    expect(await adapter.discover(cfg)).toEqual([]);
  });

  it('skips files that do not match rollout filename pattern', async () => {
    const dir = join(tmpDir, '2026', '07', '17');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'random-file.jsonl'), '{"type":"something"}\n');

    const sessions = await adapter.discover(config);
    expect(sessions).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------
describe('CodexAdapter / parse', () => {
  it('extracts goal seed from first user response_item', async () => {
    const lines = generateCodexFixture({
      sessionId: 'parse-1',
      threadId: 'thread-parse',
      cwd: '/home/test/project',
      goalMessage: 'Build the authentication layer for the project API',
      timestamp: '2026-07-17T10:00:00.000Z',
    });

    const fname = 'rollout-2026-07-17T10-00-00-c1d2e3f4-a5b6-7890-cdef-123456789abc.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('parse-1', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.goalSeed).toBe('Build the authentication layer for the project API');
  });

  it('counts response_item and event_msg as messages', async () => {
    const lines = [
      codexSessionMeta({
        sessionId: 'count-1',
        id: 'thread-count',
        cwd: '/home/test',
        timestamp: '2026-07-17T10:00:00.000Z',
      }),
      codexEventMsg({ eventType: 'task_started', timestamp: '2026-07-17T10:00:01.000Z' }),
      codexUserMessage({
        text: 'Build a comprehensive test suite for the project',
        timestamp: '2026-07-17T10:00:02.000Z',
      }),
      codexEventMsg({ eventType: 'task_completed', timestamp: '2026-07-17T10:05:00.000Z' }),
    ];

    const fname = 'rollout-2026-07-17T10-00-00-d1e2f3a4-b5c6-7890-defa-bcdef1234567.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('count-1', fp), config);
    expect(parsed).not.toBeNull();
    // 1 user response_item + 2 event_msg = 3
    expect(parsed!.messageCount).toBe(3);
  });

  it('returns null latestTodos (Codex has no TodoWrite)', async () => {
    const lines = generateCodexFixture({
      sessionId: 'notodo',
      threadId: 'thread-notodo',
      goalMessage: 'Session without any todo data since Codex lacks it',
    });

    const fname = 'rollout-2026-07-17T10-00-00-e1f2a3b4-c5d6-7890-efab-cdef12345678.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('notodo', fp), config);
    expect(parsed!.latestTodos).toBeNull();
  });

  it('extracts timestamps from JSONL lines', async () => {
    const lines = [
      codexSessionMeta({
        sessionId: 'ts-1',
        id: 'thread-ts',
        timestamp: '2026-07-17T08:00:00.000Z',
      }),
      codexUserMessage({
        text: 'First user message for timestamp extraction test',
        timestamp: '2026-07-17T08:01:00.000Z',
      }),
      codexEventMsg({ eventType: 'done', timestamp: '2026-07-17T12:00:00.000Z' }),
    ];

    const fname = 'rollout-2026-07-17T08-00-00-f1a2b3c4-d5e6-7890-fabc-def123456789.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('ts-1', fp), config);
    expect(parsed!.firstActivity).toBe('2026-07-17T08:00:00.000Z');
    expect(parsed!.lastActivity).toBe('2026-07-17T12:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// Parse -- timestamp normalization (H2)
// ---------------------------------------------------------------------------
describe('CodexAdapter / parse / timestamp normalization', () => {
  it('normalizes offset-format timestamps to canonical ISO UTC', async () => {
    const lines = [
      codexSessionMeta({
        sessionId: 'offset-ts',
        id: 'thread-offset',
        cwd: '/home/test',
        timestamp: '2026-07-17T14:00:00+02:00',
      }),
      codexUserMessage({
        text: 'Test timestamp normalization with offset format in Codex',
        timestamp: '2026-07-17T16:00:00+02:00',
      }),
      codexEventMsg({ eventType: 'done', timestamp: '2026-07-17T18:00:00+02:00' }),
    ];

    const fname = 'rollout-2026-07-17T14-00-00-a1a1a1a1-b2b2-c3c3-d4d4-e5e5e5e5e5e5.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('offset-ts', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.firstActivity).toBe('2026-07-17T12:00:00.000Z');
    expect(parsed!.lastActivity).toBe('2026-07-17T16:00:00.000Z');
    expect(parsed!.firstActivity).toMatch(/Z$/);
    expect(parsed!.lastActivity).toMatch(/Z$/);
  });

  it('normalizes mixed-precision timestamps for consistent comparison', async () => {
    const lines = [
      codexSessionMeta({
        sessionId: 'mixed-ts',
        id: 'thread-mixed',
        timestamp: '2026-07-17T08:00:00Z',
      }),
      codexUserMessage({
        text: 'Test mixed precision timestamp normalization in Codex',
        timestamp: '2026-07-17T12:00:00.000Z',
      }),
    ];

    const fname = 'rollout-2026-07-17T08-00-00-c1c1c1c1-d2d2-e3e3-f4f4-a5a5a5a5a5a5.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('mixed-ts', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.firstActivity).toBe('2026-07-17T08:00:00.000Z');
    expect(parsed!.lastActivity).toBe('2026-07-17T12:00:00.000Z');
  });

  it('handles invalid timestamp strings gracefully', async () => {
    const lines = [
      codexSessionMeta({
        sessionId: 'bad-ts',
        id: 'thread-bad',
        timestamp: 'garbage-timestamp',
      }),
      codexUserMessage({
        text: 'Message with valid timestamp after invalid one in Codex',
        timestamp: '2026-07-17T10:00:00.000Z',
      }),
    ];

    const fname = 'rollout-2026-07-17T10-00-00-d1d1d1d1-e2e2-f3f3-a4a4-b5b5b5b5b5b5.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('bad-ts', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.firstActivity).toBe('2026-07-17T10:00:00.000Z');
    expect(parsed!.lastActivity).toBe('2026-07-17T10:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// Liveness
// ---------------------------------------------------------------------------
describe('CodexAdapter / liveness', () => {
  it('returns true for recently modified files', () => {
    const lines = generateCodexFixture({
      sessionId: 'live',
      threadId: 'thread-live',
    });
    const fname = 'rollout-2026-07-17T10-00-00-a0a0a0a0-b1b1-c2c2-d3d3-e4e4e4e4e4e4.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    expect(adapter.isLive(makeDiscovered('live', fp), config)).toBe(true);
  });

  it('returns false for files beyond liveness threshold', () => {
    const lines = generateCodexFixture({
      sessionId: 'dead',
      threadId: 'thread-dead',
    });
    const fname = 'rollout-2026-07-17T10-00-00-b0b0b0b0-c1c1-d2d2-e3e3-f4f4f4f4f4f4.jsonl';
    const fp = createShardedFile(fname, lines.join('\n') + '\n');

    const old = new Date(Date.now() - 120 * 60 * 1000);
    utimesSync(fp, old, old);

    expect(adapter.isLive(makeDiscovered('dead', fp), config)).toBe(false);
  });
});
