/**
 * SQLite schema tests -- database creation, upsert, replace, progress tracking.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Database from 'better-sqlite3';
import {
  openDatabase,
  upsertSession,
  replaceTodos,
  updateIndexerProgress,
  getIndexerProgress,
} from '../../src/engine/schema.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';

let tmpDir: string;
let db: Database.Database;
let config: LoopsConfig;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-schema-'));
  config = { ...DEFAULT_CONFIG, dbPath: join(tmpDir, 'test.db') };
  db = openDatabase(config);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Database creation
// ---------------------------------------------------------------------------
describe('openDatabase', () => {
  it('creates all required tables', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;

    const names = tables.map(t => t.name);
    expect(names).toContain('sessions');
    expect(names).toContain('todos');
    expect(names).toContain('indexer_progress');
    expect(names).toContain('schema_meta');
  });

  it('stores schema version in schema_meta', () => {
    const row = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;

    expect(row).toBeDefined();
    expect(row!.value).toBe('4');
  });

  it('is idempotent (calling twice does not error)', () => {
    // Open a second connection to the same file -- schema init should be a no-op
    const db2 = openDatabase(config);
    const count = (db2.prepare('SELECT COUNT(*) as cnt FROM sessions').get() as { cnt: number }).cnt;
    expect(count).toBe(0);
    db2.close();
  });
});

// ---------------------------------------------------------------------------
// upsertSession
// ---------------------------------------------------------------------------
describe('upsertSession', () => {
  const base = {
    sessionId: 's1',
    tool: 'claude',
    projectPath: '/home/test',
    projectSlug: '-home-test',
    filePath: '/home/.claude/projects/-home-test/s1.jsonl',
    firstActivity: '2026-07-17T08:00:00.000Z',
    lastActivity: '2026-07-17T09:00:00.000Z',
    goalSeed: 'Build the application',
    messageCount: 42,
    parseWarnings: 0,
  };

  it('inserts a new session', () => {
    upsertSession(db, base);

    const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('s1') as Record<string, unknown>;
    expect(row['session_id']).toBe('s1');
    expect(row['tool']).toBe('claude');
    expect(row['goal_seed']).toBe('Build the application');
    expect(row['message_count']).toBe(42);
  });

  it('updates an existing session on conflict', () => {
    upsertSession(db, base);
    upsertSession(db, { ...base, lastActivity: '2026-07-17T12:00:00.000Z', messageCount: 100 });

    const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('s1') as Record<string, unknown>;
    expect(row['last_activity']).toBe('2026-07-17T12:00:00.000Z');
    expect(row['message_count']).toBe(100);
  });

  it('preserves existing goal_seed when update provides null', () => {
    upsertSession(db, base);
    upsertSession(db, { ...base, goalSeed: null, messageCount: 50 });

    const row = db.prepare('SELECT goal_seed FROM sessions WHERE session_id = ?').get('s1') as Record<string, unknown>;
    expect(row['goal_seed']).toBe('Build the application');
  });
});

// ---------------------------------------------------------------------------
// replaceTodos
// ---------------------------------------------------------------------------
describe('replaceTodos', () => {
  beforeEach(() => {
    upsertSession(db, {
      sessionId: 'todo-s1',
      tool: 'claude',
      projectPath: '/home/test',
      projectSlug: '-home-test',
      filePath: '/test/todo-s1.jsonl',
      firstActivity: '2026-07-17T08:00:00.000Z',
      lastActivity: '2026-07-17T09:00:00.000Z',
      goalSeed: 'Task management session',
      messageCount: 10,
      parseWarnings: 0,
    });
  });

  it('inserts todos for a session', () => {
    replaceTodos(db, 'todo-s1', 'claude', [
      { content: 'Task A', status: 'pending', position: 0 },
      { content: 'Task B', status: 'completed', position: 1 },
    ], '2026-07-17T09:00:00.000Z');

    const rows = db.prepare('SELECT * FROM todos WHERE session_id = ? ORDER BY position').all('todo-s1') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]!['content']).toBe('Task A');
    expect(rows[0]!['status']).toBe('pending');
    expect(rows[1]!['content']).toBe('Task B');
    expect(rows[1]!['status']).toBe('completed');
  });

  it('replaces all existing todos (delete + re-insert)', () => {
    replaceTodos(db, 'todo-s1', 'claude', [
      { content: 'Old task 1', status: 'pending', position: 0 },
      { content: 'Old task 2', status: 'pending', position: 1 },
    ], '2026-07-17T09:00:00.000Z');

    replaceTodos(db, 'todo-s1', 'claude', [
      { content: 'New task only', status: 'in_progress', position: 0 },
    ], '2026-07-17T10:00:00.000Z');

    const rows = db.prepare('SELECT * FROM todos WHERE session_id = ?').all('todo-s1') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!['content']).toBe('New task only');
    expect(rows[0]!['status']).toBe('in_progress');
  });

  it('stores optional activeForm and priority fields', () => {
    replaceTodos(db, 'todo-s1', 'claude', [
      { content: 'T1', status: 'in_progress', activeForm: 'coding main.ts', position: 0 },
      { content: 'T2', status: 'pending', priority: 'high', position: 1 },
    ], '2026-07-17T09:00:00.000Z');

    const rows = db.prepare('SELECT * FROM todos WHERE session_id = ? ORDER BY position').all('todo-s1') as Array<Record<string, unknown>>;
    expect(rows[0]!['active_form']).toBe('coding main.ts');
    expect(rows[1]!['priority']).toBe('high');
  });
});

// ---------------------------------------------------------------------------
// Indexer progress
// ---------------------------------------------------------------------------
describe('updateIndexerProgress / getIndexerProgress', () => {
  it('round-trips progress data', () => {
    updateIndexerProgress(db, {
      filePath: '/test/session.jsonl',
      tool: 'claude',
      fileSize: 2048,
      byteOffset: 1024,
      lastMtime: '2026-07-17T10:00:00.000Z',
      sessionId: 'prog-1',
    });

    const p = getIndexerProgress(db, '/test/session.jsonl');
    expect(p).not.toBeNull();
    expect(p!.fileSize).toBe(2048);
    expect(p!.byteOffset).toBe(1024);
    expect(p!.lastMtime).toBe('2026-07-17T10:00:00.000Z');
  });

  it('updates existing progress on conflict', () => {
    updateIndexerProgress(db, {
      filePath: '/test/session.jsonl',
      tool: 'claude',
      fileSize: 1024,
      byteOffset: 1024,
      lastMtime: '2026-07-17T10:00:00.000Z',
    });

    updateIndexerProgress(db, {
      filePath: '/test/session.jsonl',
      tool: 'claude',
      fileSize: 4096,
      byteOffset: 4096,
      lastMtime: '2026-07-17T12:00:00.000Z',
    });

    const p = getIndexerProgress(db, '/test/session.jsonl');
    expect(p!.fileSize).toBe(4096);
    expect(p!.byteOffset).toBe(4096);
    expect(p!.lastMtime).toBe('2026-07-17T12:00:00.000Z');
  });

  it('returns null for unknown file paths', () => {
    expect(getIndexerProgress(db, '/no/such/file.jsonl')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Finding #10: Cross-tool session-ID collision — composite PK (tool, session_id)
// ---------------------------------------------------------------------------
describe('composite PK (tool, session_id) — Finding #10', () => {
  const baseSession = {
    projectPath: '/home/test',
    projectSlug: '-home-test',
    filePath: '/test/shared-id.jsonl',
    firstActivity: '2026-07-17T08:00:00.000Z',
    lastActivity: '2026-07-17T09:00:00.000Z',
    goalSeed: null,
    parseWarnings: 0,
  };

  it('two tools with the same sessionId coexist as separate rows', () => {
    upsertSession(db, {
      ...baseSession,
      sessionId: 'same-uuid',
      tool: 'claude',
      goalSeed: 'Claude goal',
      messageCount: 10,
    });

    upsertSession(db, {
      ...baseSession,
      sessionId: 'same-uuid',
      tool: 'codex',
      goalSeed: 'Codex goal',
      messageCount: 77,
    });

    // Both must exist
    const rows = db.prepare(
      'SELECT tool, goal_seed, message_count FROM sessions WHERE session_id = ?'
    ).all('same-uuid') as Array<{ tool: string; goal_seed: string | null; message_count: number }>;

    expect(rows).toHaveLength(2);

    const claude = rows.find(r => r.tool === 'claude');
    const codex = rows.find(r => r.tool === 'codex');
    expect(claude).toBeDefined();
    expect(codex).toBeDefined();
    expect(claude!.message_count).toBe(10);
    expect(codex!.message_count).toBe(77);
    expect(claude!.goal_seed).toBe('Claude goal');
    expect(codex!.goal_seed).toBe('Codex goal');
  });

  it('upsert updates only the matching (tool, session_id) row', () => {
    upsertSession(db, {
      ...baseSession,
      sessionId: 'shared-id',
      tool: 'claude',
      messageCount: 5,
    });

    upsertSession(db, {
      ...baseSession,
      sessionId: 'shared-id',
      tool: 'codex',
      messageCount: 3,
    });

    // Update claude's row only
    upsertSession(db, {
      ...baseSession,
      sessionId: 'shared-id',
      tool: 'claude',
      messageCount: 50,
      lastActivity: '2026-07-17T12:00:00.000Z',
    });

    const rows = db.prepare(
      'SELECT tool, message_count FROM sessions WHERE session_id = ?'
    ).all('shared-id') as Array<{ tool: string; message_count: number }>;

    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.tool === 'claude')!.message_count).toBe(50);
    expect(rows.find(r => r.tool === 'codex')!.message_count).toBe(3);
  });

  it('todos are scoped per (tool, session_id) — each tool has independent todos', () => {
    upsertSession(db, {
      ...baseSession,
      sessionId: 'todo-collision',
      tool: 'claude',
      messageCount: 1,
    });

    upsertSession(db, {
      ...baseSession,
      sessionId: 'todo-collision',
      tool: 'codex',
      messageCount: 1,
    });

    replaceTodos(db, 'todo-collision', 'claude', [
      { content: 'Claude task A', status: 'pending', position: 0 },
    ], '2026-07-17T10:00:00.000Z');

    replaceTodos(db, 'todo-collision', 'codex', [
      { content: 'Codex task X', status: 'completed', position: 0 },
      { content: 'Codex task Y', status: 'pending', position: 1 },
    ], '2026-07-17T10:00:00.000Z');

    // Claude should have 1 todo, Codex should have 2
    const claudeTodos = db.prepare(
      'SELECT content FROM todos WHERE session_id = ? AND tool = ? ORDER BY position'
    ).all('todo-collision', 'claude') as Array<{ content: string }>;
    const codexTodos = db.prepare(
      'SELECT content FROM todos WHERE session_id = ? AND tool = ? ORDER BY position'
    ).all('todo-collision', 'codex') as Array<{ content: string }>;

    expect(claudeTodos).toHaveLength(1);
    expect(claudeTodos[0]!.content).toBe('Claude task A');
    expect(codexTodos).toHaveLength(2);
    expect(codexTodos[0]!.content).toBe('Codex task X');

    // Replacing Claude's todos should not affect Codex's
    replaceTodos(db, 'todo-collision', 'claude', [
      { content: 'Claude task B', status: 'in_progress', position: 0 },
      { content: 'Claude task C', status: 'pending', position: 1 },
    ], '2026-07-17T11:00:00.000Z');

    const codexTodosAfter = db.prepare(
      'SELECT content FROM todos WHERE session_id = ? AND tool = ? ORDER BY position'
    ).all('todo-collision', 'codex') as Array<{ content: string }>;
    expect(codexTodosAfter).toHaveLength(2);
  });

  it('schema version is 3 after migration', () => {
    const row = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    expect(row).toBeDefined();
    expect(row!.value).toBe('4');
  });
});
