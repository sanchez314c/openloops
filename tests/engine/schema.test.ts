import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import {
  openDatabase,
  upsertSession,
  replaceTodos,
  updateIndexerProgress,
  getIndexerProgress,
} from '../../src/engine/schema.js';

let tmpDir: string;
let db: Database.Database;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-schema-'));
  db = openDatabase({ dbPath: join(tmpDir, 'test.db') } as any);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('schema', () => {
  describe('openDatabase', () => {
    it('creates all required tables', () => {
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
      ).all() as Array<{ name: string }>;

      const tableNames = tables.map(t => t.name);
      expect(tableNames).toContain('sessions');
      expect(tableNames).toContain('todos');
      expect(tableNames).toContain('indexer_progress');
      expect(tableNames).toContain('schema_meta');
    });

    it('sets WAL journal mode', () => {
      const mode = db.pragma('journal_mode') as Array<{ journal_mode: string }>;
      expect(mode[0]!.journal_mode).toBe('wal');
    });

    it('stores schema version', () => {
      const row = db.prepare(
        "SELECT value FROM schema_meta WHERE key = 'schema_version'"
      ).get() as { value: string };
      expect(row.value).toBe('1');
    });
  });

  describe('upsertSession', () => {
    it('inserts a new session', () => {
      upsertSession(db, {
        sessionId: 'test-session-1',
        tool: 'claude',
        projectPath: '/home/user/project',
        projectSlug: '-home-user-project',
        filePath: '/path/to/session.jsonl',
        firstActivity: '2026-07-17T10:00:00.000Z',
        lastActivity: '2026-07-17T11:00:00.000Z',
        goalSeed: 'Build the API',
        messageCount: 42,
        parseWarnings: 0,
      });

      const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('test-session-1') as any;
      expect(row).toBeTruthy();
      expect(row.tool).toBe('claude');
      expect(row.goal_seed).toBe('Build the API');
      expect(row.message_count).toBe(42);
    });

    it('updates existing session on conflict', () => {
      upsertSession(db, {
        sessionId: 'test-session-2',
        tool: 'claude',
        projectPath: '/home/user',
        projectSlug: '-home-user',
        filePath: '/path/to/session.jsonl',
        firstActivity: '2026-07-17T10:00:00.000Z',
        lastActivity: '2026-07-17T11:00:00.000Z',
        goalSeed: 'Original goal',
        messageCount: 10,
        parseWarnings: 0,
      });

      // Update with new data
      upsertSession(db, {
        sessionId: 'test-session-2',
        tool: 'claude',
        projectPath: '/home/user',
        projectSlug: '-home-user',
        filePath: '/path/to/session.jsonl',
        firstActivity: '2026-07-17T10:00:00.000Z',
        lastActivity: '2026-07-17T12:00:00.000Z',
        goalSeed: null, // null goal seed should keep original
        messageCount: 25,
        parseWarnings: 1,
      });

      const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('test-session-2') as any;
      expect(row.last_activity).toBe('2026-07-17T12:00:00.000Z');
      expect(row.message_count).toBe(25);
      expect(row.goal_seed).toBe('Original goal'); // COALESCE keeps original
    });
  });

  describe('replaceTodos', () => {
    it('replaces all todos for a session', () => {
      upsertSession(db, {
        sessionId: 'todo-session',
        tool: 'claude',
        projectPath: '/home/user',
        projectSlug: '-home-user',
        filePath: '/path/to/session.jsonl',
        firstActivity: '2026-07-17T10:00:00.000Z',
        lastActivity: '2026-07-17T11:00:00.000Z',
        goalSeed: 'Task with todos',
        messageCount: 5,
        parseWarnings: 0,
      });

      // First set
      replaceTodos(db, 'todo-session', [
        { content: 'Step 1', status: 'completed', position: 0 },
        { content: 'Step 2', status: 'pending', position: 1 },
      ], '2026-07-17T10:30:00.000Z');

      let todos = db.prepare('SELECT * FROM todos WHERE session_id = ? ORDER BY position')
        .all('todo-session') as any[];
      expect(todos).toHaveLength(2);

      // Replace with new set
      replaceTodos(db, 'todo-session', [
        { content: 'Step 1', status: 'completed', position: 0 },
        { content: 'Step 2', status: 'completed', position: 1 },
        { content: 'Step 3', status: 'in_progress', activeForm: 'Working on it', position: 2 },
      ], '2026-07-17T11:00:00.000Z');

      todos = db.prepare('SELECT * FROM todos WHERE session_id = ? ORDER BY position')
        .all('todo-session') as any[];
      expect(todos).toHaveLength(3);
      expect(todos[2].status).toBe('in_progress');
      expect(todos[2].active_form).toBe('Working on it');
    });
  });

  describe('indexer progress', () => {
    it('round-trips progress data', () => {
      updateIndexerProgress(db, {
        filePath: '/path/to/file.jsonl',
        tool: 'claude',
        fileSize: 1024,
        byteOffset: 1024,
        lastMtime: '2026-07-17T10:00:00.000Z',
        sessionId: 'progress-session',
      });

      const progress = getIndexerProgress(db, '/path/to/file.jsonl');
      expect(progress).not.toBeNull();
      expect(progress!.fileSize).toBe(1024);
      expect(progress!.byteOffset).toBe(1024);
      expect(progress!.lastMtime).toBe('2026-07-17T10:00:00.000Z');
    });

    it('returns null for unknown paths', () => {
      const progress = getIndexerProgress(db, '/nonexistent/path');
      expect(progress).toBeNull();
    });

    it('updates existing progress', () => {
      updateIndexerProgress(db, {
        filePath: '/path/to/file.jsonl',
        tool: 'claude',
        fileSize: 1024,
        byteOffset: 1024,
        lastMtime: '2026-07-17T10:00:00.000Z',
      });

      updateIndexerProgress(db, {
        filePath: '/path/to/file.jsonl',
        tool: 'claude',
        fileSize: 2048,
        byteOffset: 2048,
        lastMtime: '2026-07-17T11:00:00.000Z',
      });

      const progress = getIndexerProgress(db, '/path/to/file.jsonl');
      expect(progress!.fileSize).toBe(2048);
      expect(progress!.byteOffset).toBe(2048);
    });
  });
});
