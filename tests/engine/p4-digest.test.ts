/**
 * Phase 4 digest tests — generateDigest and digestToPromptText.
 *
 * Tests full-depth Claude digests from fixture JSONL, metadata-only
 * digests for Codex/opencode, deterministic prompt text, and edge cases.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateDigest, digestToPromptText } from '../../src/engine/digest.js';
import type { Session, SessionDigest, AnalyzerConfig } from '../../src/types.js';
import { DEFAULT_ANALYZER_CONFIG } from '../../src/types.js';

let tmpDir: string;
let analyzerConfig: AnalyzerConfig;

function makeSession(overrides?: Partial<Session>): Session {
  return {
    sessionId: 'test-session-1',
    tool: 'claude',
    projectPath: '/home/test/project',
    projectSlug: '-home-test-project',
    filePath: join(tmpDir, 'session.jsonl'),
    lastActivity: '2026-07-17T12:00:00.000Z',
    live: false,
    goalSeed: 'Build the authentication module',
    latestTodos: null,
    messageCount: 25,
    firstActivity: '2026-07-17T08:00:00.000Z',
    ...overrides,
  };
}

/** Build a JSONL line for a Claude user message. */
function userLine(text: string, ts?: string): string {
  return JSON.stringify({
    type: 'user',
    timestamp: ts ?? '2026-07-17T09:00:00.000Z',
    message: { role: 'user', content: text },
  });
}

/** Build a JSONL line for an assistant message with tool_use blocks. */
function assistantToolLine(tools: Array<{ name: string; input?: Record<string, unknown> }>, ts?: string): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: ts ?? '2026-07-17T09:01:00.000Z',
    message: {
      role: 'assistant',
      content: tools.map(t => ({
        type: 'tool_use',
        name: t.name,
        input: t.input ?? {},
      })),
    },
  });
}

/** Build a sidechain line (should be excluded). */
function sidechainLine(text: string): string {
  return JSON.stringify({
    type: 'user',
    isSidechain: true,
    timestamp: '2026-07-17T09:00:00.000Z',
    message: { role: 'user', content: text },
  });
}

/** Build a meta line (should be excluded). */
function metaLine(): string {
  return JSON.stringify({
    type: 'user',
    isMeta: true,
    timestamp: '2026-07-17T09:00:00.000Z',
    message: { role: 'user', content: '<system-reminder>context</system-reminder>' },
  });
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-p4-digest-'));
  analyzerConfig = {
    ...DEFAULT_ANALYZER_CONFIG,
    local: { ...DEFAULT_ANALYZER_CONFIG.local },
    cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud },
  };
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Claude session — full-depth digest
// ---------------------------------------------------------------------------
describe('generateDigest — Claude sessions', () => {
  it('extracts user messages from JSONL', async () => {
    const lines = [
      userLine('Implement the login endpoint'),
      userLine('Now add password hashing'),
    ];
    const fp = join(tmpDir, 'claude-session.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.depth).toBe('full');
    expect(digest.userMessages).toHaveLength(2);
    expect(digest.userMessages[0]).toBe('Implement the login endpoint');
    expect(digest.userMessages[1]).toBe('Now add password hashing');
  });

  it('extracts tool call names', async () => {
    const lines = [
      userLine('Read the config file'),
      assistantToolLine([
        { name: 'Read', input: { file_path: '/src/config.ts' } },
      ]),
      assistantToolLine([
        { name: 'Edit', input: { file_path: '/src/main.ts' } },
        { name: 'Write', input: { file_path: '/src/new-file.ts' } },
      ]),
    ];
    const fp = join(tmpDir, 'tool-calls.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    // Sorted alphabetically
    expect(digest.toolCalls).toEqual(['Edit', 'Read', 'Write']);
  });

  it('extracts file paths from Read/Write/Edit tool inputs', async () => {
    const lines = [
      userLine('Fix the bug'),
      assistantToolLine([
        { name: 'Read', input: { file_path: '/src/engine/schema.ts' } },
        { name: 'Edit', input: { file_path: '/src/types.ts' } },
        { name: 'Write', input: { file_path: '/src/new.ts' } },
        { name: 'Bash', input: { command: 'npm test' } }, // No file_path
      ]),
    ];
    const fp = join(tmpDir, 'file-paths.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.filesTouched).toEqual([
      '/src/engine/schema.ts',
      '/src/new.ts',
      '/src/types.ts',
    ]);
  });

  it('tracks time range from timestamps', async () => {
    const lines = [
      userLine('First message', '2026-07-17T08:00:00.000Z'),
      userLine('Second message', '2026-07-17T10:00:00.000Z'),
      userLine('Third message', '2026-07-17T12:00:00.000Z'),
    ];
    const fp = join(tmpDir, 'time-range.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.timeRange.first).toBe('2026-07-17T08:00:00.000Z');
    expect(digest.timeRange.last).toBe('2026-07-17T12:00:00.000Z');
  });

  it('excludes sidechain messages', async () => {
    const lines = [
      userLine('Real user message'),
      sidechainLine('Sidechain message should be excluded'),
      userLine('Another real message'),
    ];
    const fp = join(tmpDir, 'sidechain.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages).toHaveLength(2);
    expect(digest.userMessages).not.toContain('Sidechain message should be excluded');
  });

  it('excludes meta messages', async () => {
    const lines = [
      userLine('Real user message'),
      metaLine(),
    ];
    const fp = join(tmpDir, 'meta.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages).toHaveLength(1);
  });

  it('excludes system/command messages', async () => {
    const lines = [
      userLine('<command-name>test</command-name>'),
      userLine('<local-command-stuff>x</local-command-stuff>'),
      userLine('This has <system-reminder>data</system-reminder> in it'),
      userLine('Real message here'),
    ];
    const fp = join(tmpDir, 'commands.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages).toHaveLength(1);
    expect(digest.userMessages[0]).toBe('Real message here');
  });

  it('truncates long user messages to 200 chars', async () => {
    const longMsg = 'A'.repeat(300);
    const fp = join(tmpDir, 'long-msg.jsonl');
    writeFileSync(fp, userLine(longMsg) + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages[0]!.length).toBe(203); // 200 + '...'
    expect(digest.userMessages[0]!.endsWith('...')).toBe(true);
  });

  it('skips short messages (<=10 chars)', async () => {
    const lines = [
      userLine('ok'),
      userLine('yes'),
      userLine('This is a real substantive message'),
    ];
    const fp = join(tmpDir, 'short-msgs.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages).toHaveLength(1);
    expect(digest.userMessages[0]).toBe('This is a real substantive message');
  });

  it('respects maxDigestChars limit', async () => {
    // Create many messages that exceed a very small char budget
    const lines: string[] = [];
    for (let i = 0; i < 50; i++) {
      lines.push(userLine(`Message number ${i}: This is a longer message with some real content in it.`));
    }
    const fp = join(tmpDir, 'char-limit.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const smallConfig = { ...analyzerConfig, maxDigestChars: 200 };
    const digest = await generateDigest(session, smallConfig);

    // Should have collected far fewer than 50 messages due to char budget
    expect(digest.userMessages.length).toBeLessThan(50);
    expect(digest.userMessages.length).toBeGreaterThan(0);
  });

  it('caps at 20 user messages max', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 30; i++) {
      lines.push(userLine(`User message number ${i} with enough text to pass the filter`));
    }
    const fp = join(tmpDir, 'max-msgs.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp, messageCount: 60 });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages.length).toBeLessThanOrEqual(20);
  });

  it('handles malformed JSONL lines gracefully', async () => {
    const lines = [
      'not json at all',
      '{"broken": json}',
      userLine('Valid message after garbage'),
    ];
    const fp = join(tmpDir, 'malformed.jsonl');
    writeFileSync(fp, lines.join('\n') + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages).toHaveLength(1);
    expect(digest.userMessages[0]).toBe('Valid message after garbage');
  });

  it('handles content as array of blocks', async () => {
    const line = JSON.stringify({
      type: 'user',
      timestamp: '2026-07-17T09:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'This is the user text from an array block' },
        ],
      },
    });
    const fp = join(tmpDir, 'array-content.jsonl');
    writeFileSync(fp, line + '\n');

    const session = makeSession({ filePath: fp });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages).toHaveLength(1);
    expect(digest.userMessages[0]).toBe('This is the user text from an array block');
  });
});

// ---------------------------------------------------------------------------
// Empty session
// ---------------------------------------------------------------------------
describe('generateDigest — empty session', () => {
  it('returns empty arrays for empty JSONL file', async () => {
    const fp = join(tmpDir, 'empty.jsonl');
    writeFileSync(fp, '');

    const session = makeSession({ filePath: fp, goalSeed: null, messageCount: 0 });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages).toEqual([]);
    expect(digest.toolCalls).toEqual([]);
    expect(digest.filesTouched).toEqual([]);
    expect(digest.depth).toBe('full');
  });

  it('returns session fallback timestamps when no timestamps in JSONL', async () => {
    const fp = join(tmpDir, 'no-ts.jsonl');
    writeFileSync(fp, '');

    const session = makeSession({
      filePath: fp,
      firstActivity: '2026-07-17T01:00:00.000Z',
      lastActivity: '2026-07-17T02:00:00.000Z',
    });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.timeRange.first).toBe('2026-07-17T01:00:00.000Z');
    expect(digest.timeRange.last).toBe('2026-07-17T02:00:00.000Z');
  });

  it('handles nonexistent file gracefully', async () => {
    const session = makeSession({
      filePath: join(tmpDir, 'does-not-exist.jsonl'),
      goalSeed: 'Test',
    });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.userMessages).toEqual([]);
    expect(digest.depth).toBe('full');
  });
});

// ---------------------------------------------------------------------------
// Codex/opencode — metadata-only digest
// ---------------------------------------------------------------------------
describe('generateDigest — Codex/opencode sessions', () => {
  it('produces metadata-only depth for codex', async () => {
    const session = makeSession({
      tool: 'codex',
      goalSeed: 'Fix the CI pipeline',
      messageCount: 15,
    });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.depth).toBe('metadata');
    expect(digest.tool).toBe('codex');
    expect(digest.userMessages).toEqual(['Fix the CI pipeline']);
    expect(digest.toolCalls).toEqual([]);
    expect(digest.filesTouched).toEqual([]);
  });

  it('produces metadata-only depth for opencode', async () => {
    const session = makeSession({
      tool: 'opencode',
      goalSeed: null,
      messageCount: 5,
    });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.depth).toBe('metadata');
    expect(digest.userMessages).toEqual([]);
  });

  it('uses session timestamps for time range', async () => {
    const session = makeSession({
      tool: 'codex',
      firstActivity: '2026-07-17T06:00:00.000Z',
      lastActivity: '2026-07-17T07:30:00.000Z',
    });
    const digest = await generateDigest(session, analyzerConfig);

    expect(digest.timeRange.first).toBe('2026-07-17T06:00:00.000Z');
    expect(digest.timeRange.last).toBe('2026-07-17T07:30:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// digestToPromptText — deterministic output
// ---------------------------------------------------------------------------
describe('digestToPromptText', () => {
  const baseDigest: SessionDigest = {
    tool: 'claude',
    sessionId: 'abc-123',
    projectSlug: 'my-project',
    goalSeed: 'Build auth module',
    userMessages: ['Implement login', 'Add password hashing'],
    toolCalls: ['Edit', 'Read', 'Write'],
    filesTouched: ['/src/auth.ts', '/src/config.ts'],
    timeRange: { first: '2026-07-17T08:00:00.000Z', last: '2026-07-17T12:00:00.000Z' },
    messageCount: 25,
    depth: 'full',
  };

  it('produces deterministic output (same input -> same output)', () => {
    const text1 = digestToPromptText(baseDigest);
    const text2 = digestToPromptText(baseDigest);
    expect(text1).toBe(text2);
  });

  it('includes all metadata fields', () => {
    const text = digestToPromptText(baseDigest);
    expect(text).toContain('Tool: claude');
    expect(text).toContain('Project: my-project');
    expect(text).toContain('Session ID: abc-123');
    expect(text).toContain('Messages: 25');
    expect(text).toContain('Depth: full');
  });

  it('includes goal seed section', () => {
    const text = digestToPromptText(baseDigest);
    expect(text).toContain('### Goal Seed');
    expect(text).toContain('Build auth module');
  });

  it('includes numbered user messages', () => {
    const text = digestToPromptText(baseDigest);
    expect(text).toContain('1. Implement login');
    expect(text).toContain('2. Add password hashing');
  });

  it('includes tools used section', () => {
    const text = digestToPromptText(baseDigest);
    expect(text).toContain('### Tools Used (3)');
    expect(text).toContain('Edit, Read, Write');
  });

  it('includes files touched section', () => {
    const text = digestToPromptText(baseDigest);
    expect(text).toContain('### Files Touched (2)');
    expect(text).toContain('- /src/auth.ts');
    expect(text).toContain('- /src/config.ts');
  });

  it('omits goal seed section when null', () => {
    const digest = { ...baseDigest, goalSeed: null };
    const text = digestToPromptText(digest);
    expect(text).not.toContain('### Goal Seed');
  });

  it('omits user messages section when empty', () => {
    const digest = { ...baseDigest, userMessages: [] };
    const text = digestToPromptText(digest);
    expect(text).not.toContain('### User Messages');
  });

  it('omits tools section when empty', () => {
    const digest = { ...baseDigest, toolCalls: [] };
    const text = digestToPromptText(digest);
    expect(text).not.toContain('### Tools Used');
  });

  it('omits files section when empty', () => {
    const digest = { ...baseDigest, filesTouched: [] };
    const text = digestToPromptText(digest);
    expect(text).not.toContain('### Files Touched');
  });
});
