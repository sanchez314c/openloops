/**
 * Nudge persistence tests — nudge_history CRUD and schema v4 migration.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import {
  openDatabase,
  upsertSession,
  insertNudge,
  resolveNudge,
  getLastNudgeForSession,
  getLastNudgeGlobal,
  getNudgeHistory,
  getPendingNudgeCount,
} from '../../src/engine/schema.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';

let tmpDir: string;
let db: Database.Database;
let config: LoopsConfig;

// Helper: insert a session so FK constraints are satisfied
function insertTestSession(tool: string, sessionId: string): void {
  upsertSession(db, {
    sessionId,
    tool,
    projectPath: '/test',
    projectSlug: 'test',
    filePath: '/test/session.jsonl',
    firstActivity: '2026-07-17T08:00:00.000Z',
    lastActivity: '2026-07-17T09:00:00.000Z',
    goalSeed: 'Test goal',
    messageCount: 10,
    parseWarnings: 0,
  });
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-nudge-'));
  config = { ...DEFAULT_CONFIG, dbPath: join(tmpDir, 'test.db') };
  db = openDatabase(config);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('nudge_history table', () => {
  it('exists in fresh v4 database', () => {
    const table = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='nudge_history'"
    ).get() as { name: string } | undefined;
    expect(table).toBeDefined();
    expect(table!.name).toBe('nudge_history');
  });

  it('has correct schema version 4', () => {
    const row = db.prepare(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'"
    ).get() as { value: string };
    expect(row.value).toBe('4');
  });

  it('has indexes on fired_at and (tool, session_id)', () => {
    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='nudge_history'"
    ).all() as Array<{ name: string }>;
    const indexNames = indexes.map(i => i.name);
    expect(indexNames).toContain('idx_nudge_history_fired_at');
    expect(indexNames).toContain('idx_nudge_history_session');
  });
});

describe('insertNudge', () => {
  it('inserts a nudge record and returns the ID', () => {
    insertTestSession('claude', 'session-1');
    const id = insertNudge(db, 'claude', 'session-1');
    expect(id).toBeGreaterThan(0);
  });

  it('auto-sets fired_at to current time', () => {
    insertTestSession('claude', 'session-1');
    const before = new Date().toISOString();
    const id = insertNudge(db, 'claude', 'session-1');
    const after = new Date().toISOString();

    const row = db.prepare('SELECT fired_at FROM nudge_history WHERE id = ?').get(id) as { fired_at: string };
    expect(row.fired_at >= before).toBe(true);
    expect(row.fired_at <= after).toBe(true);
  });

  it('inserts with null decision', () => {
    insertTestSession('claude', 'session-1');
    const id = insertNudge(db, 'claude', 'session-1');
    const row = db.prepare('SELECT decision FROM nudge_history WHERE id = ?').get(id) as { decision: string | null };
    expect(row.decision).toBeNull();
  });

  it('increments IDs', () => {
    insertTestSession('claude', 'session-1');
    const id1 = insertNudge(db, 'claude', 'session-1');
    const id2 = insertNudge(db, 'claude', 'session-1');
    expect(id2).toBe(id1 + 1);
  });

  it('rejects invalid tool via CHECK constraint', () => {
    insertTestSession('claude', 'session-1');
    expect(() => {
      db.prepare('INSERT INTO nudge_history (tool, session_id, fired_at) VALUES (?, ?, ?)').run(
        'invalid-tool', 'session-1', new Date().toISOString()
      );
    }).toThrow();
  });

  it('rejects invalid decision via CHECK constraint', () => {
    insertTestSession('claude', 'session-1');
    expect(() => {
      db.prepare('INSERT INTO nudge_history (tool, session_id, fired_at, decision) VALUES (?, ?, ?, ?)').run(
        'claude', 'session-1', new Date().toISOString(), 'invalid-decision'
      );
    }).toThrow();
  });
});

describe('resolveNudge', () => {
  it('records decision and decided_at', () => {
    insertTestSession('claude', 'session-1');
    const id = insertNudge(db, 'claude', 'session-1');

    resolveNudge(db, id, 'park', 'Handoff note content');

    const record = getLastNudgeForSession(db, 'claude', 'session-1');
    expect(record).not.toBeNull();
    expect(record!.decision).toBe('park');
    expect(record!.decidedAt).not.toBeNull();
    expect(record!.handoffNote).toBe('Handoff note content');
  });

  it('records switch decision without handoff', () => {
    insertTestSession('claude', 'session-1');
    const id = insertNudge(db, 'claude', 'session-1');
    resolveNudge(db, id, 'switch');

    const record = getLastNudgeForSession(db, 'claude', 'session-1');
    expect(record!.decision).toBe('switch');
    expect(record!.handoffNote).toBeNull();
  });

  it('records snooze decision', () => {
    insertTestSession('claude', 'session-1');
    const id = insertNudge(db, 'claude', 'session-1');
    resolveNudge(db, id, 'snooze');

    const record = getLastNudgeForSession(db, 'claude', 'session-1');
    expect(record!.decision).toBe('snooze');
  });

  it('records dismissed decision', () => {
    insertTestSession('claude', 'session-1');
    const id = insertNudge(db, 'claude', 'session-1');
    resolveNudge(db, id, 'dismissed');

    const record = getLastNudgeForSession(db, 'claude', 'session-1');
    expect(record!.decision).toBe('dismissed');
  });
});

describe('getLastNudgeForSession', () => {
  it('returns null when no nudges exist', () => {
    insertTestSession('claude', 'session-1');
    const record = getLastNudgeForSession(db, 'claude', 'session-1');
    expect(record).toBeNull();
  });

  it('returns the most recent nudge', () => {
    insertTestSession('claude', 'session-1');
    insertNudge(db, 'claude', 'session-1');
    const id2 = insertNudge(db, 'claude', 'session-1');

    const record = getLastNudgeForSession(db, 'claude', 'session-1');
    expect(record).not.toBeNull();
    expect(record!.id).toBe(id2);
  });

  it('scopes to the correct session', () => {
    insertTestSession('claude', 'session-1');
    insertTestSession('codex', 'session-2');
    insertNudge(db, 'claude', 'session-1');

    const record = getLastNudgeForSession(db, 'codex', 'session-2');
    expect(record).toBeNull();
  });
});

describe('getLastNudgeGlobal', () => {
  it('returns null when no nudges exist', () => {
    const record = getLastNudgeGlobal(db);
    expect(record).toBeNull();
  });

  it('returns the most recent nudge across all sessions', () => {
    insertTestSession('claude', 'session-1');
    insertTestSession('codex', 'session-2');
    insertNudge(db, 'claude', 'session-1');
    const id2 = insertNudge(db, 'codex', 'session-2');

    const record = getLastNudgeGlobal(db);
    expect(record).not.toBeNull();
    expect(record!.id).toBe(id2);
  });
});

describe('getNudgeHistory', () => {
  it('returns empty array when no nudges', () => {
    const history = getNudgeHistory(db);
    expect(history).toEqual([]);
  });

  it('returns nudges newest-first', () => {
    insertTestSession('claude', 'session-1');
    const id1 = insertNudge(db, 'claude', 'session-1');
    const id2 = insertNudge(db, 'claude', 'session-1');
    const id3 = insertNudge(db, 'claude', 'session-1');

    const history = getNudgeHistory(db);
    expect(history.length).toBe(3);
    expect(history[0]!.id).toBe(id3);
    expect(history[1]!.id).toBe(id2);
    expect(history[2]!.id).toBe(id1);
  });

  it('respects limit parameter', () => {
    insertTestSession('claude', 'session-1');
    insertNudge(db, 'claude', 'session-1');
    insertNudge(db, 'claude', 'session-1');
    insertNudge(db, 'claude', 'session-1');

    const history = getNudgeHistory(db, 2);
    expect(history.length).toBe(2);
  });
});

describe('getPendingNudgeCount', () => {
  it('returns 0 when no nudges', () => {
    expect(getPendingNudgeCount(db)).toBe(0);
  });

  it('counts only unresolved nudges', () => {
    insertTestSession('claude', 'session-1');
    const id1 = insertNudge(db, 'claude', 'session-1');
    insertNudge(db, 'claude', 'session-1'); // pending

    resolveNudge(db, id1, 'park');

    expect(getPendingNudgeCount(db)).toBe(1);
  });

  it('returns 0 when all resolved', () => {
    insertTestSession('claude', 'session-1');
    const id1 = insertNudge(db, 'claude', 'session-1');
    const id2 = insertNudge(db, 'claude', 'session-1');

    resolveNudge(db, id1, 'park');
    resolveNudge(db, id2, 'dismissed');

    expect(getPendingNudgeCount(db)).toBe(0);
  });
});

describe('schema v3 to v4 migration', () => {
  it('adds nudge_history table when migrating from v3', () => {
    // Create a v3 database manually
    const v3Path = join(tmpDir, 'v3.db');
    const v3Db = new Database(v3Path);
    v3Db.pragma('journal_mode = WAL');
    v3Db.pragma('foreign_keys = ON');
    v3Db.exec(`
      CREATE TABLE sessions (
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        project_path TEXT NOT NULL, project_slug TEXT NOT NULL,
        file_path TEXT NOT NULL, first_activity TEXT NOT NULL,
        last_activity TEXT NOT NULL, goal_seed TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        parse_warnings INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL, todo_snapshot_ts TEXT,
        PRIMARY KEY (tool, session_id),
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        content TEXT NOT NULL, status TEXT NOT NULL,
        active_form TEXT, priority TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        snapshot_timestamp TEXT NOT NULL,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE indexer_progress (
        file_path TEXT PRIMARY KEY, tool TEXT NOT NULL,
        file_size INTEGER NOT NULL, byte_offset INTEGER NOT NULL,
        last_mtime TEXT NOT NULL, last_indexed TEXT NOT NULL,
        session_id TEXT,
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE loop_states (
        tool TEXT NOT NULL, session_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', updated_at TEXT NOT NULL,
        snooze_until TEXT, notes TEXT,
        PRIMARY KEY (tool, session_id),
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
        CONSTRAINT valid_state CHECK (state IN ('open', 'urgent', 'parked', 'snoozed', 'resolved', 'dismissed'))
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    v3Db.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3')").run();
    // Insert test data
    v3Db.prepare(`
      INSERT INTO sessions VALUES ('s1', 'claude', '/test', 'test', '/test/s1.jsonl',
        '2026-07-17T08:00:00.000Z', '2026-07-17T09:00:00.000Z', 'Preserved goal', 42, 0,
        '2026-07-17T09:00:00.000Z', NULL)
    `).run();
    v3Db.prepare(`
      INSERT INTO loop_states VALUES ('claude', 's1', 'urgent', '2026-07-17T09:00:00.000Z', NULL, 'Important')
    `).run();
    v3Db.close();

    // Open with openDatabase -- should migrate v3 -> v4
    const migrated = openDatabase({ ...DEFAULT_CONFIG, dbPath: v3Path });

    // Verify schema version is 4
    const ver = migrated.prepare(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'"
    ).get() as { value: string };
    expect(ver.value).toBe('4');

    // Verify nudge_history table exists
    const table = migrated.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='nudge_history'"
    ).get() as { name: string } | undefined;
    expect(table).toBeDefined();

    // Verify existing data preserved
    const session = migrated.prepare(
      'SELECT goal_seed FROM sessions WHERE session_id = ?'
    ).get('s1') as { goal_seed: string };
    expect(session.goal_seed).toBe('Preserved goal');

    const loopState = migrated.prepare(
      'SELECT state, notes FROM loop_states WHERE session_id = ?'
    ).get('s1') as { state: string; notes: string };
    expect(loopState.state).toBe('urgent');
    expect(loopState.notes).toBe('Important');

    // Verify nudge_history is functional
    migrated.prepare(
      'INSERT INTO nudge_history (tool, session_id, fired_at) VALUES (?, ?, ?)'
    ).run('claude', 's1', new Date().toISOString());

    const count = migrated.prepare('SELECT COUNT(*) as cnt FROM nudge_history').get() as { cnt: number };
    expect(count.cnt).toBe(1);

    migrated.close();
  });

  it('v2 to v4 adds both loop_states and nudge_history', () => {
    const v2Path = join(tmpDir, 'v2.db');
    const v2Db = new Database(v2Path);
    v2Db.pragma('journal_mode = WAL');
    v2Db.pragma('foreign_keys = ON');
    v2Db.exec(`
      CREATE TABLE sessions (
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        project_path TEXT NOT NULL, project_slug TEXT NOT NULL,
        file_path TEXT NOT NULL, first_activity TEXT NOT NULL,
        last_activity TEXT NOT NULL, goal_seed TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        parse_warnings INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL, todo_snapshot_ts TEXT,
        PRIMARY KEY (tool, session_id),
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        content TEXT NOT NULL, status TEXT NOT NULL,
        active_form TEXT, priority TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        snapshot_timestamp TEXT NOT NULL,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE indexer_progress (
        file_path TEXT PRIMARY KEY, tool TEXT NOT NULL,
        file_size INTEGER NOT NULL, byte_offset INTEGER NOT NULL,
        last_mtime TEXT NOT NULL, last_indexed TEXT NOT NULL,
        session_id TEXT,
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    v2Db.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '2')").run();
    v2Db.close();

    const migrated = openDatabase({ ...DEFAULT_CONFIG, dbPath: v2Path });

    const ver = migrated.prepare(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'"
    ).get() as { value: string };
    expect(ver.value).toBe('4');

    // Both tables should exist
    const tables = migrated.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('loop_states', 'nudge_history') ORDER BY name"
    ).all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual(['loop_states', 'nudge_history']);

    migrated.close();
  });
});

describe('NudgeRecord shape', () => {
  it('returns correctly shaped NudgeRecord', () => {
    insertTestSession('claude', 'session-1');
    const id = insertNudge(db, 'claude', 'session-1');
    resolveNudge(db, id, 'park', 'Test handoff');

    const record = getLastNudgeForSession(db, 'claude', 'session-1');
    expect(record).toMatchObject({
      id: expect.any(Number),
      tool: 'claude',
      sessionId: 'session-1',
      firedAt: expect.any(String),
      decision: 'park',
      decidedAt: expect.any(String),
      handoffNote: 'Test handoff',
    });
  });
});
