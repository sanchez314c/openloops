/**
 * Loop state CRUD tests -- set/get, all 6 state values, bulk ops, FK constraints, v2→v3 migration.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { LoopsConfig, LoopStateValue } from '../../src/types.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import {
  openDatabase,
  upsertSession,
  getLoopState,
  setLoopState,
  getLoopStates,
  getLoopStatesBulk,
} from '../../src/engine/schema.js';

let tmpDir: string;
let db: Database.Database;
let config: LoopsConfig;

const baseSession = {
  projectPath: '/home/test',
  projectSlug: '-home-test',
  filePath: '/test/session.jsonl',
  firstActivity: '2026-07-17T08:00:00.000Z',
  lastActivity: '2026-07-17T09:00:00.000Z',
  goalSeed: 'Test goal',
  messageCount: 10,
  parseWarnings: 0,
};

function insertSession(database: Database.Database, id: string, tool: string = 'claude') {
  upsertSession(database, { ...baseSession, sessionId: id, tool });
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-loopstate-'));
  config = { ...DEFAULT_CONFIG, dbPath: join(tmpDir, 'test.db') };
  db = openDatabase(config);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Round-trip: set + get
// ---------------------------------------------------------------------------
describe('setLoopState / getLoopState', () => {
  it('round-trips a basic state', () => {
    insertSession(db, 's1');
    setLoopState(db, 'claude', 's1', 'open');

    const state = getLoopState(db, 'claude', 's1');
    expect(state).not.toBeNull();
    expect(state!.tool).toBe('claude');
    expect(state!.sessionId).toBe('s1');
    expect(state!.state).toBe('open');
    expect(state!.snoozeUntil).toBeNull();
    expect(state!.notes).toBeNull();
    expect(state!.updatedAt).toBeTruthy();
  });

  it('returns null for non-existent state', () => {
    insertSession(db, 's-none');
    expect(getLoopState(db, 'claude', 's-none')).toBeNull();
  });

  it('upserts: second set overwrites the first', () => {
    insertSession(db, 's-update');
    setLoopState(db, 'claude', 's-update', 'open', undefined, 'First note');
    setLoopState(db, 'claude', 's-update', 'urgent', undefined, 'Second note');

    const state = getLoopState(db, 'claude', 's-update');
    expect(state!.state).toBe('urgent');
    expect(state!.notes).toBe('Second note');
  });
});

// ---------------------------------------------------------------------------
// All 6 state values
// ---------------------------------------------------------------------------
describe('all valid state values', () => {
  const allStates: LoopStateValue[] = ['open', 'urgent', 'parked', 'snoozed', 'resolved', 'dismissed'];

  for (const stateValue of allStates) {
    it(`accepts state "${stateValue}"`, () => {
      const id = `s-${stateValue}`;
      insertSession(db, id);
      setLoopState(db, 'claude', id, stateValue);

      const result = getLoopState(db, 'claude', id);
      expect(result).not.toBeNull();
      expect(result!.state).toBe(stateValue);
    });
  }

  it('rejects an invalid state value via CHECK constraint', () => {
    insertSession(db, 's-invalid');
    expect(() => setLoopState(db, 'claude', 's-invalid', 'invalid_state'))
      .toThrow();
  });
});

// ---------------------------------------------------------------------------
// Snooze
// ---------------------------------------------------------------------------
describe('snooze_until storage', () => {
  it('stores and retrieves snooze_until', () => {
    insertSession(db, 's-snooze');
    const snoozeDate = '2026-07-18T10:00:00.000Z';
    setLoopState(db, 'claude', 's-snooze', 'snoozed', snoozeDate, 'Come back tomorrow');

    const state = getLoopState(db, 'claude', 's-snooze');
    expect(state!.state).toBe('snoozed');
    expect(state!.snoozeUntil).toBe(snoozeDate);
    expect(state!.notes).toBe('Come back tomorrow');
  });

  it('clears snooze_until when not provided on update', () => {
    insertSession(db, 's-clear-snooze');
    setLoopState(db, 'claude', 's-clear-snooze', 'snoozed', '2026-07-18T10:00:00.000Z');
    setLoopState(db, 'claude', 's-clear-snooze', 'open');

    const state = getLoopState(db, 'claude', 's-clear-snooze');
    expect(state!.state).toBe('open');
    expect(state!.snoozeUntil).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// getLoopStates with filters
// ---------------------------------------------------------------------------
describe('getLoopStates', () => {
  beforeEach(() => {
    insertSession(db, 'f1');
    insertSession(db, 'f2');
    insertSession(db, 'f3');
    insertSession(db, 'f4');
    setLoopState(db, 'claude', 'f1', 'open');
    setLoopState(db, 'claude', 'f2', 'urgent');
    setLoopState(db, 'claude', 'f3', 'resolved');
    setLoopState(db, 'claude', 'f4', 'parked');
  });

  it('returns all states when no filter', () => {
    const all = getLoopStates(db);
    expect(all).toHaveLength(4);
  });

  it('filters by single state', () => {
    const urgent = getLoopStates(db, ['urgent']);
    expect(urgent).toHaveLength(1);
    expect(urgent[0]!.sessionId).toBe('f2');
  });

  it('filters by multiple states', () => {
    const active = getLoopStates(db, ['open', 'urgent']);
    expect(active).toHaveLength(2);
    const ids = active.map(s => s.sessionId);
    expect(ids).toContain('f1');
    expect(ids).toContain('f2');
  });

  it('returns empty array when filter matches nothing', () => {
    const dismissed = getLoopStates(db, ['dismissed']);
    expect(dismissed).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// getLoopStatesBulk
// ---------------------------------------------------------------------------
describe('getLoopStatesBulk', () => {
  it('returns states for requested keys', () => {
    insertSession(db, 'b1');
    insertSession(db, 'b2');
    insertSession(db, 'b3');
    setLoopState(db, 'claude', 'b1', 'open');
    setLoopState(db, 'claude', 'b2', 'urgent');
    // b3 has no state

    const result = getLoopStatesBulk(db, [
      { tool: 'claude', sessionId: 'b1' },
      { tool: 'claude', sessionId: 'b2' },
      { tool: 'claude', sessionId: 'b3' },
    ]);

    expect(result.size).toBe(2);
    expect(result.get('claude:b1')!.state).toBe('open');
    expect(result.get('claude:b2')!.state).toBe('urgent');
    expect(result.has('claude:b3')).toBe(false);
  });

  it('returns empty map for empty keys', () => {
    expect(getLoopStatesBulk(db, []).size).toBe(0);
  });

  it('handles cross-tool keys correctly', () => {
    insertSession(db, 'cross1', 'claude');
    insertSession(db, 'cross1', 'codex');
    setLoopState(db, 'claude', 'cross1', 'open');
    setLoopState(db, 'codex', 'cross1', 'resolved');

    const result = getLoopStatesBulk(db, [
      { tool: 'claude', sessionId: 'cross1' },
      { tool: 'codex', sessionId: 'cross1' },
    ]);

    expect(result.size).toBe(2);
    expect(result.get('claude:cross1')!.state).toBe('open');
    expect(result.get('codex:cross1')!.state).toBe('resolved');
  });
});

// ---------------------------------------------------------------------------
// FK constraint: state for non-existent session
// ---------------------------------------------------------------------------
describe('FK constraint', () => {
  it('rejects setLoopState for a session that does not exist', () => {
    // foreign_keys is ON, so inserting a loop_state with no matching session should fail
    expect(() => setLoopState(db, 'claude', 'nonexistent-session', 'open'))
      .toThrow();
  });
});

// ---------------------------------------------------------------------------
// v2 → v3 migration preserves data
// ---------------------------------------------------------------------------
describe('v2 to v3 migration', () => {
  it('preserves existing session data when migrating from v2', () => {
    // Create a v2 database manually
    const v2DbPath = join(tmpDir, 'v2-migration.db');
    const v2Db = new Database(v2DbPath);
    v2Db.pragma('journal_mode = WAL');
    v2Db.pragma('foreign_keys = ON');

    // Create v2 schema (no loop_states)
    v2Db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        project_path TEXT NOT NULL,
        project_slug TEXT NOT NULL,
        file_path TEXT NOT NULL,
        first_activity TEXT NOT NULL,
        last_activity TEXT NOT NULL,
        goal_seed TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        parse_warnings INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL,
        todo_snapshot_ts TEXT,
        PRIMARY KEY (tool, session_id),
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE IF NOT EXISTS todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL,
        active_form TEXT,
        priority TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        snapshot_timestamp TEXT NOT NULL,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE IF NOT EXISTS indexer_progress (
        file_path TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL,
        last_mtime TEXT NOT NULL,
        last_indexed TEXT NOT NULL,
        session_id TEXT,
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    v2Db.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '2')").run();

    // Insert data that should survive migration
    v2Db.prepare(`
      INSERT INTO sessions (session_id, tool, project_path, project_slug, file_path,
        first_activity, last_activity, goal_seed, message_count, parse_warnings, indexed_at)
      VALUES ('preserved-session', 'claude', '/home/test', 'test', '/test/preserved.jsonl',
        '2026-07-17T08:00:00.000Z', '2026-07-17T09:00:00.000Z', 'Important work',
        42, 0, '2026-07-17T09:00:00.000Z')
    `).run();

    v2Db.prepare(`
      INSERT INTO todos (session_id, tool, content, status, position, snapshot_timestamp)
      VALUES ('preserved-session', 'claude', 'Critical task', 'pending', 0, '2026-07-17T09:00:00.000Z')
    `).run();

    v2Db.close();

    // Open with openDatabase which should run v2→v3 migration
    const migratedDb = openDatabase({ ...DEFAULT_CONFIG, dbPath: v2DbPath });

    // Verify schema version bumped to 3
    const versionRow = migratedDb.prepare(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'"
    ).get() as { value: string };
    expect(versionRow.value).toBe('6');

    // Verify session data preserved
    const sessionRow = migratedDb.prepare(
      'SELECT goal_seed, message_count FROM sessions WHERE session_id = ?'
    ).get('preserved-session') as { goal_seed: string; message_count: number };
    expect(sessionRow.goal_seed).toBe('Important work');
    expect(sessionRow.message_count).toBe(42);

    // Verify todo data preserved
    const todoRow = migratedDb.prepare(
      'SELECT content, status FROM todos WHERE session_id = ?'
    ).get('preserved-session') as { content: string; status: string };
    expect(todoRow.content).toBe('Critical task');
    expect(todoRow.status).toBe('pending');

    // Verify loop_states table exists and works
    const tables = migratedDb.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='loop_states'"
    ).get() as { name: string } | undefined;
    expect(tables).toBeDefined();

    // Verify we can use loop_states with the preserved session
    setLoopState(migratedDb, 'claude', 'preserved-session', 'urgent');
    const state = getLoopState(migratedDb, 'claude', 'preserved-session');
    expect(state!.state).toBe('urgent');

    migratedDb.close();
  });

  it('loop_states table exists in fresh v3 database', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='loop_states'")
      .get() as { name: string } | undefined;
    expect(tables).toBeDefined();
  });

  it('schema version is 3', () => {
    const row = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(row.value).toBe('6');
  });
});
