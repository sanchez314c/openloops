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
    expect(row!.value).toBe('1');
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
    replaceTodos(db, 'todo-s1', [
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
    replaceTodos(db, 'todo-s1', [
      { content: 'Old task 1', status: 'pending', position: 0 },
      { content: 'Old task 2', status: 'pending', position: 1 },
    ], '2026-07-17T09:00:00.000Z');

    replaceTodos(db, 'todo-s1', [
      { content: 'New task only', status: 'in_progress', position: 0 },
    ], '2026-07-17T10:00:00.000Z');

    const rows = db.prepare('SELECT * FROM todos WHERE session_id = ?').all('todo-s1') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!['content']).toBe('New task only');
    expect(rows[0]!['status']).toBe('in_progress');
  });

  it('stores optional activeForm and priority fields', () => {
    replaceTodos(db, 'todo-s1', [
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
