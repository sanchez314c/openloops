/**
 * Audit findings tests -- GPT#4, GPT#6, GPT#8, M3, M6, L1.
 *
 * Each finding: RED test first, then code fix makes it GREEN.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync, writeFileSync, mkdirSync, rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Database from 'better-sqlite3';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { DEFAULT_CONFIG } from '../src/types.js';
import type { LoopsConfig } from '../src/types.js';
import type { DiscoveredSession } from '../src/adapters/types.js';
import { detectOrphans } from '../src/engine/orphan.js';
import { openDatabase, upsertSession, replaceTodos } from '../src/engine/schema.js';
import { Indexer } from '../src/engine/indexer.js';
import {
  claudeUserMessage,
  claudeAssistantMessage,
  claudeTodoWrite,
  codexSessionMeta,
  codexUserMessage,
  codexEventMsg,
} from './fixtures/generate.js';

/** Insert a session with the given lastActivity. */
function insertSession(
  database: Database.Database,
  id: string,
  lastActivity: string,
  goalSeed: string | null = 'Test goal',
) {
  upsertSession(database, {
    sessionId: id,
    tool: 'claude',
    projectPath: '/home/test',
    projectSlug: '-home-test',
    filePath: `/test/${id}.jsonl`,
    firstActivity: lastActivity,
    lastActivity,
    goalSeed,
    messageCount: 5,
    parseWarnings: 0,
  });
}

/** Relative ISO timestamp: now minus N minutes. */
function minutesAgo(n: number): string {
  return new Date(Date.now() - n * 60 * 1000).toISOString();
}

// ---------------------------------------------------------------------------
// GPT#4 -- Valid-JSON-wrong-shape crashes parsers
// ---------------------------------------------------------------------------
describe('GPT#4: Valid JSON wrong shape does not crash parsers', () => {
  let tmpDir: string;
  let claudeAdapter: ClaudeAdapter;
  let codexAdapter: CodexAdapter;
  let config: LoopsConfig;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-gpt4-'));
    claudeAdapter = new ClaudeAdapter();
    codexAdapter = new CodexAdapter();
    config = {
      ...DEFAULT_CONFIG,
      storePaths: { claude: tmpDir, codex: tmpDir },
    };
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeDiscovered(
    sessionId: string,
    filePath: string,
    tool: 'claude' | 'codex' = 'claude',
  ): DiscoveredSession {
    const st = statSync(filePath);
    return {
      sessionId, tool, filePath,
      projectPath: '/home/test',
      projectSlug: '-home-test',
      lastModified: st.mtime.toISOString(),
      fileSize: st.size,
    };
  }

  it('Claude adapter: wrong-shape JSON lines counted as parseWarnings, no crash', async () => {
    const dir = join(tmpDir, '-home-test');
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, 'shape.jsonl');

    const lines = [
      'null',
      '42',
      '[1,2,3]',
      '"just a string"',
      '{"type":"user","message":null}',
      claudeUserMessage({
        content: 'This valid line should still be processed correctly by parser',
        timestamp: '2026-07-17T10:00:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await claudeAdapter.parse(makeDiscovered('shape', fp), config);

    expect(parsed).not.toBeNull();
    expect(parsed!.parseWarnings).toBeGreaterThanOrEqual(4);
    expect(parsed!.goalSeed).toBe('This valid line should still be processed correctly by parser');
    expect(parsed!.messageCount).toBeGreaterThanOrEqual(1);
  });

  it('Codex adapter: wrong-shape JSON lines counted as parseWarnings, no crash', async () => {
    const dir = join(tmpDir, '2026', '07', '17');
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, 'rollout-2026-07-17T10-00-00-a1b2c3d4-e5f6-7890-abcd-ef1234567890.jsonl');

    const lines = [
      codexSessionMeta({
        sessionId: 'shape-codex',
        id: 'thread-shape',
        cwd: '/home/test',
        timestamp: '2026-07-17T10:00:00.000Z',
      }),
      'null',
      '42',
      '[1,2,3]',
      '"just a string"',
      codexUserMessage({
        text: 'Valid user message after wrong-shape lines in Codex session',
        timestamp: '2026-07-17T10:01:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const parsed = await codexAdapter.parse(
      makeDiscovered('shape-codex', fp, 'codex'),
      config,
    );

    expect(parsed).not.toBeNull();
    expect(parsed!.parseWarnings).toBeGreaterThanOrEqual(4);
    expect(parsed!.goalSeed).toBe('Valid user message after wrong-shape lines in Codex session');
    expect(parsed!.messageCount).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// GPT#6 -- Contradictory liveness/idle thresholds
// ---------------------------------------------------------------------------
describe('GPT#6: idle_with_incomplete_todos bucket is reachable with default config', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-gpt6-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function freshDb(cfg: LoopsConfig): Database.Database {
    const dbPath = join(tmpDir, `test-${crypto.randomUUID().slice(0, 8)}.db`);
    return openDatabase({ ...cfg, dbPath });
  }

  it('idle_with_incomplete_todos fires with DEFAULT config', () => {
    const database = freshDb(DEFAULT_CONFIG);

    // Session 10 minutes old: live (10 < 15 liveness) and idle (10 >= 5 idle threshold)
    insertSession(database, 'idle-default', minutesAgo(10));
    replaceTodos(database, 'idle-default', 'claude', [
      { content: 'Stalled work item', status: 'pending', position: 0 },
    ], minutesAgo(10));

    const orphans = detectOrphans(database, {}, DEFAULT_CONFIG);
    const found = orphans.find(o => o.session.sessionId === 'idle-default');

    expect(found).toBeDefined();
    expect(found!.reason).toBe('idle_with_incomplete_todos');
    database.close();
  });

  it('session between idle and liveness thresholds classified as idle_with_incomplete_todos', () => {
    const cfg: LoopsConfig = {
      ...DEFAULT_CONFIG,
      livenessThresholdMinutes: 60,
      idleThresholdMinutes: 10,
    };
    const database = freshDb(cfg);

    // 20 min old: live (20 < 60) but idle (20 >= 10), with pending todos
    insertSession(database, 'in-window', minutesAgo(20));
    replaceTodos(database, 'in-window', 'claude', [
      { content: 'Stuck task', status: 'in_progress', position: 0 },
    ], minutesAgo(20));

    const orphans = detectOrphans(database, {}, cfg);
    const found = orphans.find(o => o.session.sessionId === 'in-window');

    expect(found).toBeDefined();
    expect(found!.reason).toBe('idle_with_incomplete_todos');
    database.close();
  });
});

// ---------------------------------------------------------------------------
// GPT#8 -- Empty todo snapshot misclassified; stale todos survive
// ---------------------------------------------------------------------------
describe('GPT#8: Empty todo snapshot vs no-todo-data distinction', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-gpt8-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function freshDb(cfg: LoopsConfig): Database.Database {
    const dbPath = join(tmpDir, `test-${crypto.randomUUID().slice(0, 8)}.db`);
    return openDatabase({ ...cfg, dbPath });
  }

  it('replaceTodos with empty array is NOT classified as no_todo_data', () => {
    const database = freshDb(DEFAULT_CONFIG);

    insertSession(database, 'cleared-todos', minutesAgo(120));
    // First: had todos
    replaceTodos(database, 'cleared-todos', 'claude', [
      { content: 'Some work', status: 'pending', position: 0 },
    ], minutesAgo(130));
    // Then: cleared all todos (empty array)
    replaceTodos(database, 'cleared-todos', 'claude', [], minutesAgo(120));

    const orphans = detectOrphans(database, {}, DEFAULT_CONFIG);
    const found = orphans.find(o => o.session.sessionId === 'cleared-todos');

    // Should NOT be classified as no_todo_data
    if (found) {
      expect(found.reason).not.toBe('no_todo_data');
    }
    // Should not be orphaned at all -- all todos are done (cleared)
    expect(found).toBeUndefined();
    database.close();
  });

  it('session that never had replaceTodos called IS no_todo_data', () => {
    const database = freshDb(DEFAULT_CONFIG);

    insertSession(database, 'never-todos', minutesAgo(120));
    // Never call replaceTodos

    const orphans = detectOrphans(database, {}, DEFAULT_CONFIG);
    const found = orphans.find(o => o.session.sessionId === 'never-todos');

    expect(found).toBeDefined();
    expect(found!.reason).toBe('no_todo_data');
    database.close();
  });

  it('full reparse clears stale todos when TodoWrite removed from JSONL', async () => {
    const claudeStore = join(tmpDir, 'claude-store');
    mkdirSync(claudeStore);
    const cfg: LoopsConfig = {
      ...DEFAULT_CONFIG,
      storePaths: { claude: claudeStore },
      dbPath: join(tmpDir, 'stale.db'),
    };

    const slugDir = join(claudeStore, '-home-project');
    mkdirSync(slugDir);
    const fp = join(slugDir, 'stale-session.jsonl');

    // Phase 1: JSONL with a TodoWrite
    const linesWithTodos = [
      claudeUserMessage({
        content: 'Session that initially has todos for stale-clearing test',
        timestamp: '2026-07-17T10:00:00.000Z',
        sessionId: 'stale-session',
      }),
      claudeTodoWrite({
        todos: [{ content: 'Stale task', status: 'pending' }],
        timestamp: '2026-07-17T10:05:00.000Z',
        sessionId: 'stale-session',
      }),
    ];
    writeFileSync(fp, linesWithTodos.join('\n') + '\n');

    const indexer = new Indexer([new ClaudeAdapter()], cfg);
    await indexer.index();

    // Verify todos are stored
    const row1 = indexer.getDb().prepare(
      'SELECT COUNT(*) as cnt FROM todos WHERE session_id = ?'
    ).get('stale-session') as { cnt: number };
    expect(row1.cnt).toBe(1);

    // Phase 2: Rewrite JSONL WITHOUT TodoWrite
    const linesWithoutTodos = [
      claudeUserMessage({
        content: 'Session that initially has todos for stale-clearing test',
        timestamp: '2026-07-17T10:00:00.000Z',
        sessionId: 'stale-session',
      }),
      claudeAssistantMessage({
        text: 'Working without todos now.',
        timestamp: '2026-07-17T10:05:00.000Z',
        sessionId: 'stale-session',
      }),
    ];
    writeFileSync(fp, linesWithoutTodos.join('\n') + '\n');

    // Force re-index by clearing progress
    indexer.getDb().prepare('DELETE FROM indexer_progress').run();

    await indexer.index();

    // Stale todos should be cleared
    const row2 = indexer.getDb().prepare(
      'SELECT COUNT(*) as cnt FROM todos WHERE session_id = ?'
    ).get('stale-session') as { cnt: number };
    expect(row2.cnt).toBe(0);

    indexer.close();
  });
});

// ---------------------------------------------------------------------------
// M3 -- Codex stream errors swallowed as success
// ---------------------------------------------------------------------------
describe('M3: Codex stream errors not silently swallowed', () => {
  let tmpDir: string;
  let adapter: CodexAdapter;
  let config: LoopsConfig;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-m3-'));
    adapter = new CodexAdapter();
    config = { ...DEFAULT_CONFIG, storePaths: { codex: tmpDir } };
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('valid Codex file parses with zero parseWarnings', async () => {
    const dir = join(tmpDir, '2026', '07', '17');
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, 'rollout-2026-07-17T10-00-00-a1b2c3d4-0000-0000-0000-000000000001.jsonl');

    const lines = [
      codexSessionMeta({
        sessionId: 'm3-ok',
        id: 'thread-m3-ok',
        cwd: '/home/test',
        timestamp: '2026-07-17T10:00:00.000Z',
      }),
      codexUserMessage({
        text: 'Valid message for M3 baseline parse warning check',
        timestamp: '2026-07-17T10:01:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const st = statSync(fp);
    const parsed = await adapter.parse({
      sessionId: 'm3-ok',
      tool: 'codex',
      filePath: fp,
      projectPath: '/home/test',
      projectSlug: 'home-test',
      lastModified: st.mtime.toISOString(),
      fileSize: st.size,
    }, config);

    expect(parsed).not.toBeNull();
    expect(parsed!.parseWarnings).toBe(0);
    expect(parsed!.messageCount).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// M6 -- Codex identity: session_id vs id
// ---------------------------------------------------------------------------
describe('M6: Codex adapter uses session_id as canonical key', () => {
  let tmpDir: string;
  let adapter: CodexAdapter;
  let config: LoopsConfig;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-m6-'));
    adapter = new CodexAdapter();
    config = { ...DEFAULT_CONFIG, storePaths: { codex: tmpDir } };
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses session_id (not id) as the session identifier', async () => {
    const dir = join(tmpDir, '2026', '07', '17');
    mkdirSync(dir, { recursive: true });

    const sessionIdValue = 'a1a1a1a1-b2b2-c3c3-d4d4-e5e5e5e5e5e5';
    const threadIdValue = 'f1f1f1f1-a2a2-b3b3-c4c4-d5d5d5d5d5d5';

    const fname = 'rollout-2026-07-17T10-00-00-' + threadIdValue + '.jsonl';
    const fp = join(dir, fname);

    const lines = [
      JSON.stringify({
        timestamp: '2026-07-17T10:00:00.000Z',
        type: 'session_meta',
        payload: {
          session_id: sessionIdValue,
          id: threadIdValue,
          cwd: '/home/test/project',
          timestamp: '2026-07-17T10:00:00.000Z',
          cli_version: '0.144.4',
          originator: 'codex-tui',
          thread_source: 'main',
        },
      }),
      codexUserMessage({
        text: 'Test message for M6 session identity verification check',
        timestamp: '2026-07-17T10:01:00.000Z',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const sessions = await adapter.discover(config);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionId).toBe(sessionIdValue);
  });
});

// ---------------------------------------------------------------------------
// L1 -- slugToPath lossy: hyphens in path components
// ---------------------------------------------------------------------------
describe('L1: slugToPath lossy fix via cwd from JSONL', () => {
  let tmpDir: string;
  let config: LoopsConfig;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-l1-'));
    config = {
      ...DEFAULT_CONFIG,
      storePaths: { claude: tmpDir },
      dbPath: join(tmpDir, 'l1.db'),
    };
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('recovers hyphenated project path from cwd in JSONL, not lossy slug', async () => {
    const slug = '-home-my-user-project';
    const realPath = '/home/my-user/project';

    const slugDir = join(tmpDir, slug);
    mkdirSync(slugDir, { recursive: true });
    const fp = join(slugDir, 'l1-session.jsonl');

    const lines = [
      claudeUserMessage({
        content: 'Session testing lossy slug path resolution with cwd field',
        timestamp: '2026-07-17T10:00:00.000Z',
        sessionId: 'l1-session',
        cwd: realPath,
      }),
      claudeAssistantMessage({
        text: 'Working on it.',
        timestamp: '2026-07-17T10:01:00.000Z',
        sessionId: 'l1-session',
      }),
    ];
    writeFileSync(fp, lines.join('\n') + '\n');

    const indexer = new Indexer([new ClaudeAdapter()], config);
    await indexer.index();

    const row = indexer.getDb().prepare(
      'SELECT project_path FROM sessions WHERE session_id = ?'
    ).get('l1-session') as { project_path: string } | undefined;

    expect(row).toBeDefined();
    expect(row!.project_path).toBe(realPath);
    expect(row!.project_path).not.toBe('/home/my/user/project');

    indexer.close();
  });

  it('falls back to slugToPath when JSONL has no cwd', async () => {
    const slug = '-home-test';
    const slugDir = join(tmpDir, slug);
    mkdirSync(slugDir, { recursive: true });
    const fp = join(slugDir, 'nocwd.jsonl');

    const line = JSON.stringify({
      type: 'user',
      isSidechain: false,
      message: { role: 'user', content: 'No cwd field in this JSONL line for fallback test' },
      uuid: 'uuid-nocwd-1',
      timestamp: '2026-07-17T10:00:00.000Z',
      sessionId: 'nocwd',
    });
    writeFileSync(fp, line + '\n');

    const indexer = new Indexer([new ClaudeAdapter()], config);
    await indexer.index();

    const row = indexer.getDb().prepare(
      'SELECT project_path FROM sessions WHERE session_id = ?'
    ).get('nocwd') as { project_path: string } | undefined;

    expect(row).toBeDefined();
    expect(row!.project_path).toBe('/home/test');

    indexer.close();
  });
});
