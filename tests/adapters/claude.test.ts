/**
 * Claude adapter tests -- discovery, parse, liveness, streaming, incremental.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync, writeFileSync, mkdirSync, rmSync,
  appendFileSync, statSync, utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ClaudeAdapter } from '../../src/adapters/claude.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';
import type { DiscoveredSession } from '../../src/adapters/types.js';
import {
  generateClaudeFixture,
  claudeUserMessage,
  claudeAssistantMessage,
  claudeTodoWrite,
} from '../fixtures/generate.js';

let tmpDir: string;
let adapter: ClaudeAdapter;
let config: LoopsConfig;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-claude-'));
  adapter = new ClaudeAdapter();
  config = { ...DEFAULT_CONFIG, storePaths: { claude: tmpDir } };
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/** Helper: create a DiscoveredSession from a file already on disk. */
function makeDiscovered(sessionId: string, filePath: string, slug = '-home-test'): DiscoveredSession {
  const st = statSync(filePath);
  return {
    sessionId,
    tool: 'claude',
    filePath,
    projectPath: '/home/test',
    projectSlug: slug,
    lastModified: st.mtime.toISOString(),
    fileSize: st.size,
  };
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------
describe('ClaudeAdapter / discover', () => {
  it('discovers JSONL files under project slug directories', async () => {
    const slugDir = join(tmpDir, '-home-test-project');
    mkdirSync(slugDir, { recursive: true });

    const sid = 'aaaa1111-bbbb-cccc-dddd-eeeeffffffff';
    const fp = join(slugDir, `${sid}.jsonl`);
    writeFileSync(fp, generateClaudeFixture({
      sessionId: sid,
      goalMessage: 'Build a test application with full coverage',
    }).join('\n') + '\n');

    const sessions = await adapter.discover(config);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionId).toBe(sid);
    expect(sessions[0]!.tool).toBe('claude');
    expect(sessions[0]!.projectSlug).toBe('-home-test-project');
    expect(sessions[0]!.filePath).toBe(fp);
    expect(sessions[0]!.fileSize).toBeGreaterThan(0);
  });

  it('discovers sessions across multiple projects', async () => {
    for (const slug of ['-home-alpha', '-home-beta']) {
      const dir = join(tmpDir, slug);
      mkdirSync(dir);
      writeFileSync(
        join(dir, `session-${slug}.jsonl`),
        claudeUserMessage({ content: 'Test message for multi-project discovery' }) + '\n',
      );
    }

    const sessions = await adapter.discover(config);
    expect(sessions).toHaveLength(2);
    expect(sessions.map(s => s.projectSlug).sort()).toEqual(['-home-alpha', '-home-beta']);
  });

  it('skips subagent files inside subagents/ directories', async () => {
    const slugDir = join(tmpDir, '-home-project');
    mkdirSync(join(slugDir, 'main-session', 'subagents'), { recursive: true });

    writeFileSync(
      join(slugDir, 'main-session.jsonl'),
      claudeUserMessage({ content: 'Main session user message for discovery' }) + '\n',
    );
    writeFileSync(
      join(slugDir, 'main-session', 'subagents', 'agent-1.jsonl'),
      claudeUserMessage({ content: 'Subagent message should be filtered' }) + '\n',
    );

    const sessions = await adapter.discover(config);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionId).toBe('main-session');
  });

  it('skips empty files', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    writeFileSync(join(dir, 'empty.jsonl'), '');

    const sessions = await adapter.discover(config);
    expect(sessions).toHaveLength(0);
  });

  it('returns empty array when store path does not exist', async () => {
    const cfg: LoopsConfig = {
      ...DEFAULT_CONFIG,
      storePaths: { claude: join(tmpDir, 'nonexistent') },
    };
    expect(await adapter.discover(cfg)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Parse -- goal seed extraction
// ---------------------------------------------------------------------------
describe('ClaudeAdapter / parse / goal seed', () => {
  it('extracts goal seed from first substantive user message', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 's1.jsonl');

    const goal = 'Build a comprehensive testing framework for the project';
    writeFileSync(fp, generateClaudeFixture({
      sessionId: 's1',
      goalMessage: goal,
    }).join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('s1', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.goalSeed).toBe(goal);
  });

  it('does not use sidechain messages as goal seed', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 's2.jsonl');

    // Sidechain first, then real message
    const lines = [
      claudeUserMessage({
        content: 'This sidechain message should be skipped for goal seed extraction',
        isSidechain: true,
        timestamp: '2026-07-17T10:00:00.000Z',
      }),
      claudeUserMessage({
        content: 'This is the actual goal seed from the user',
        timestamp: '2026-07-17T10:01:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('s2', fp), config);
    expect(parsed!.goalSeed).toBe('This is the actual goal seed from the user');
  });

  it('does not use meta messages as goal seed', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 's3.jsonl');

    const lines = [
      claudeUserMessage({
        content: 'This meta message has normal content but isMeta flag is set to true',
        isMeta: true,
        timestamp: '2026-07-17T10:00:00.000Z',
      }),
      claudeUserMessage({
        content: 'This is the real goal after the meta message',
        timestamp: '2026-07-17T10:01:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('s3', fp), config);
    expect(parsed!.goalSeed).toBe('This is the real goal after the meta message');
  });

  it('skips short messages (<= 20 chars) for goal seed', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 's4.jsonl');

    const lines = [
      claudeUserMessage({ content: 'Short msg', timestamp: '2026-07-17T10:00:00.000Z' }),
      claudeUserMessage({
        content: 'This longer message qualifies as a goal seed',
        timestamp: '2026-07-17T10:01:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('s4', fp), config);
    expect(parsed!.goalSeed).toBe('This longer message qualifies as a goal seed');
  });

  it('skips command-prefix messages for goal seed', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 's5.jsonl');

    const lines = [
      claudeUserMessage({
        content: '<command-name>some command input data here that is long enough</command-name>',
        timestamp: '2026-07-17T10:00:00.000Z',
      }),
      claudeUserMessage({
        content: 'Real user message after the command prefix line',
        timestamp: '2026-07-17T10:01:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('s5', fp), config);
    expect(parsed!.goalSeed).toBe('Real user message after the command prefix line');
  });

  it('extracts goal seed from array content blocks', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 's6.jsonl');

    const line = JSON.stringify({
      type: 'user',
      isSidechain: false,
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Goal seed from array content block format in JSONL' }],
      },
      uuid: 'uuid-array-1',
      timestamp: '2026-07-17T10:00:00.000Z',
      sessionId: 's6',
    });
    writeFileSync(fp, line + '\n');

    const parsed = await adapter.parse(makeDiscovered('s6', fp), config);
    expect(parsed!.goalSeed).toBe('Goal seed from array content block format in JSONL');
  });

  it('truncates goal seed to goalSeedMaxLength', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 's7.jsonl');

    const longText = 'A'.repeat(600);
    writeFileSync(fp, claudeUserMessage({ content: longText }) + '\n');

    const shortConfig: LoopsConfig = { ...config, goalSeedMaxLength: 100 };
    const parsed = await adapter.parse(makeDiscovered('s7', fp), shortConfig);
    expect(parsed!.goalSeed).toHaveLength(100);
    expect(parsed!.goalSeed).toBe('A'.repeat(100));
  });
});

// ---------------------------------------------------------------------------
// Parse -- TodoWrite
// ---------------------------------------------------------------------------
describe('ClaudeAdapter / parse / TodoWrite', () => {
  it('captures latest TodoWrite snapshot (last write wins)', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'todo.jsonl');

    const initial = [
      { content: 'Setup project', status: 'pending' },
      { content: 'Write tests', status: 'pending' },
    ];
    const updated = [
      { content: 'Setup project', status: 'completed' },
      { content: 'Write tests', status: 'in_progress' },
      { content: 'Deploy app', status: 'pending' },
    ];

    writeFileSync(fp, generateClaudeFixture({
      sessionId: 'todo',
      goalMessage: 'Implement feature with task tracking system in place',
      todos: initial,
      todosUpdated: updated,
    }).join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('todo', fp), config);
    expect(parsed!.latestTodos).not.toBeNull();
    expect(parsed!.latestTodos!.todos).toHaveLength(3);
    expect(parsed!.latestTodos!.todos[0]!.status).toBe('completed');
    expect(parsed!.latestTodos!.todos[1]!.status).toBe('in_progress');
    expect(parsed!.latestTodos!.todos[2]!.content).toBe('Deploy app');
  });

  it('returns null latestTodos when no TodoWrite present', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'notodo.jsonl');

    writeFileSync(fp, generateClaudeFixture({
      sessionId: 'notodo',
      goalMessage: 'Session without any todo writes in the transcript',
    }).join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('notodo', fp), config);
    expect(parsed!.latestTodos).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Parse -- counts & timestamps
// ---------------------------------------------------------------------------
describe('ClaudeAdapter / parse / message counts & timestamps', () => {
  it('counts user and assistant messages correctly', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'count.jsonl');

    // messageCount param: base = 1 user + 1 assistant = 2; extra = (8-4) = 4 assistant
    // Total countable: 6
    writeFileSync(fp, generateClaudeFixture({
      sessionId: 'count',
      goalMessage: 'Test message counting across session transcript lines',
      messageCount: 8,
    }).join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('count', fp), config);
    expect(parsed!.messageCount).toBe(6);
  });

  it('extracts first and last timestamps', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'ts.jsonl');

    const start = '2026-07-17T08:00:00.000Z';
    const end = '2026-07-17T12:00:00.000Z';

    writeFileSync(fp, generateClaudeFixture({
      sessionId: 'ts',
      goalMessage: 'Verify timestamp extraction from session JSONL',
      startTime: start,
      endTime: end,
      todos: [{ content: 'Task', status: 'pending' }],
      todosUpdated: [{ content: 'Task', status: 'completed' }],
    }).join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('ts', fp), config);
    expect(parsed!.firstActivity).toBe(start);
    expect(parsed!.lastActivity).toBe(end);
  });

  it('handles malformed/truncated lines (counted as warnings, no crash)', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'bad.jsonl');

    writeFileSync(fp, generateClaudeFixture({
      sessionId: 'bad',
      goalMessage: 'Test malformed line handling and parse resilience',
      includeTruncated: true,
    }).join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('bad', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.parseWarnings).toBeGreaterThan(0);
    expect(parsed!.goalSeed).toBe('Test malformed line handling and parse resilience');
  });

  it('returns null for empty files', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'empty.jsonl');
    writeFileSync(fp, '');

    const parsed = await adapter.parse(makeDiscovered('empty', fp), config);
    expect(parsed).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------
describe('ClaudeAdapter / streaming', () => {
  it('parses files larger than 1KB via streaming', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'large.jsonl');

    writeFileSync(fp, generateClaudeFixture({
      sessionId: 'large',
      goalMessage: 'Large session with many messages to verify streaming parse works correctly',
      messageCount: 50,
    }).join('\n') + '\n');

    const st = statSync(fp);
    expect(st.size).toBeGreaterThan(1024);

    const parsed = await adapter.parse(makeDiscovered('large', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.messageCount).toBeGreaterThan(10);
    expect(parsed!.goalSeed).toBe(
      'Large session with many messages to verify streaming parse works correctly',
    );
  });
});

// ---------------------------------------------------------------------------
// Incremental parsing
// ---------------------------------------------------------------------------
describe('ClaudeAdapter / incremental', () => {
  it('parses only the delta when given a byte offset', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'inc.jsonl');

    // Phase 1: initial content
    const initial = [
      claudeUserMessage({ content: 'Initial goal for incremental parse testing', timestamp: '2026-07-17T10:00:00.000Z' }),
      claudeAssistantMessage({ text: 'Working on it now.', timestamp: '2026-07-17T10:01:00.000Z' }),
    ];
    writeFileSync(fp, initial.join('\n') + '\n');

    const initialStat = statSync(fp);
    const session = makeDiscovered('inc', fp);

    // Full parse
    const full = await adapter.parse(session, config);
    expect(full!.goalSeed).toBe('Initial goal for incremental parse testing');
    expect(full!.messageCount).toBe(2);

    const oldSize = initialStat.size;

    // Phase 2: append more lines
    const delta = [
      claudeUserMessage({ content: 'Follow up question from the user', timestamp: '2026-07-17T10:05:00.000Z' }),
      claudeAssistantMessage({ text: 'Answer to the follow up question.', timestamp: '2026-07-17T10:06:00.000Z' }),
      claudeAssistantMessage({ text: 'Additional context for the user.', timestamp: '2026-07-17T10:07:00.000Z' }),
    ];
    appendFileSync(fp, delta.join('\n') + '\n');

    // Update session with new stat
    const newStat = statSync(fp);
    session.fileSize = newStat.size;
    session.lastModified = newStat.mtime.toISOString();

    // Incremental parse
    const inc = await adapter.parse(session, config, {
      lastSize: oldSize,
      byteOffset: oldSize,
      lastMtime: initialStat.mtime.toISOString(),
    });

    expect(inc).not.toBeNull();
    expect(inc!.goalSeed).toBeNull(); // skipped in incremental mode
    expect(inc!.messageCount).toBe(3); // only the 3 delta messages
  });

  it('does not skip re-parse when size is same but mtime differs (M4 regression)', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'same-size.jsonl');

    writeFileSync(fp, claudeUserMessage({ content: 'Original content in the test file AA' }) + '\n');
    const st = statSync(fp);

    const result = await adapter.parse(makeDiscovered('same-size', fp), config, {
      lastSize: st.size,
      byteOffset: 0,
      lastMtime: new Date(st.mtimeMs - 5000).toISOString(),
    });

    expect(result).not.toBeNull();
    expect(result!.messageCount).toBe(1);
  });

  it('returns empty result when incremental byteOffset is at end of file', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'unchanged.jsonl');

    writeFileSync(fp, claudeUserMessage({ content: 'Unchanged session content for test' }) + '\n');
    const st = statSync(fp);

    const result = await adapter.parse(makeDiscovered('unchanged', fp), config, {
      lastSize: st.size,
      byteOffset: st.size,
      lastMtime: st.mtime.toISOString(),
    });

    expect(result).not.toBeNull();
    expect(result!.messageCount).toBe(0);
    expect(result!.isIncremental).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Parse -- timestamp normalization (H2)
// ---------------------------------------------------------------------------
describe('ClaudeAdapter / parse / timestamp normalization', () => {
  it('normalizes offset-format timestamps to canonical ISO UTC', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'offset-ts.jsonl');

    const lines = [
      claudeUserMessage({
        content: 'Test timestamp normalization with offset format timezone values',
        timestamp: '2026-07-17T14:00:00+02:00',
      }),
      claudeAssistantMessage({
        text: 'Response message.',
        timestamp: '2026-07-17T16:00:00+02:00',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('offset-ts', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.firstActivity).toBe('2026-07-17T12:00:00.000Z');
    expect(parsed!.lastActivity).toBe('2026-07-17T14:00:00.000Z');
    expect(parsed!.firstActivity).toMatch(/Z$/);
    expect(parsed!.lastActivity).toMatch(/Z$/);
  });

  it('normalizes mixed-precision timestamps for consistent comparison', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'mixed-ts.jsonl');

    const lines = [
      claudeUserMessage({
        content: 'Test mixed precision timestamp normalization across lines',
        timestamp: '2026-07-17T08:00:00Z',
      }),
      claudeAssistantMessage({
        text: 'Response message.',
        timestamp: '2026-07-17T12:00:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('mixed-ts', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.firstActivity).toBe('2026-07-17T08:00:00.000Z');
    expect(parsed!.lastActivity).toBe('2026-07-17T12:00:00.000Z');
  });

  it('handles invalid timestamp strings gracefully (falls back)', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'bad-ts.jsonl');

    const invalidLine = JSON.stringify({
      type: 'user',
      isSidechain: false,
      message: { role: 'user', content: 'Message with invalid timestamp value in the JSONL' },
      uuid: 'uuid-bad-ts',
      timestamp: 'not-a-date',
      sessionId: 'bad-ts',
    });
    const validLine = claudeUserMessage({
      content: 'Message with valid timestamp for fallback test case',
      timestamp: '2026-07-17T10:00:00.000Z',
    });
    writeFileSync(fp, [invalidLine, validLine].join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('bad-ts', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.firstActivity).toBe('2026-07-17T10:00:00.000Z');
    expect(parsed!.lastActivity).toBe('2026-07-17T10:00:00.000Z');
  });

  it('normalizes TodoWrite snapshot timestamp', async () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'todo-ts.jsonl');

    const lines = [
      claudeUserMessage({
        content: 'Session with TodoWrite that has offset timestamp format',
        timestamp: '2026-07-17T10:00:00+02:00',
      }),
      claudeTodoWrite({
        todos: [{ content: 'Task one', status: 'pending' }],
        timestamp: '2026-07-17T12:00:00+02:00',
        sessionId: 'todo-ts',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await adapter.parse(makeDiscovered('todo-ts', fp), config);
    expect(parsed).not.toBeNull();
    expect(parsed!.latestTodos).not.toBeNull();
    expect(parsed!.latestTodos!.timestamp).toBe('2026-07-17T10:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// Liveness
// ---------------------------------------------------------------------------
describe('ClaudeAdapter / liveness', () => {
  it('returns true for recently modified files', () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'live.jsonl');
    writeFileSync(fp, claudeUserMessage({ content: 'Live session content for liveness test' }) + '\n');

    expect(adapter.isLive(makeDiscovered('live', fp), config)).toBe(true);
  });

  it('returns false for files beyond liveness threshold', () => {
    const dir = join(tmpDir, '-home-project');
    mkdirSync(dir);
    const fp = join(dir, 'dead.jsonl');
    writeFileSync(fp, claudeUserMessage({ content: 'Dead session content for liveness test' }) + '\n');

    // Set mtime to 2 hours ago
    const old = new Date(Date.now() - 120 * 60 * 1000);
    utimesSync(fp, old, old);

    expect(adapter.isLive(makeDiscovered('dead', fp), config)).toBe(false);
  });
});
