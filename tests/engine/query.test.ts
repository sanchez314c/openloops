/**
 * Query API tests -- date range filtering, loops query, presets.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Database from 'better-sqlite3';
import {
  querySessions,
  queryLoops,
  resolvePreset,
  getSessionCount,
  getSessionCountByTool,
} from '../../src/engine/query.js';
import {
  openDatabase,
  upsertSession,
  replaceTodos,
} from '../../src/engine/schema.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';

let tmpDir: string;
let db: Database.Database;
let config: LoopsConfig;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-query-'));
  config = { ...DEFAULT_CONFIG, dbPath: join(tmpDir, 'test.db') };
  db = openDatabase(config);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

/** Shorthand session insert. */
function insertSession(id: string, tool: string, lastActivity: string, goalSeed: string | null = null) {
  upsertSession(db, {
    sessionId: id,
    tool,
    projectPath: '/home/test',
    projectSlug: '-home-test',
    filePath: `/test/${id}.jsonl`,
    firstActivity: lastActivity,
    lastActivity,
    goalSeed,
    messageCount: 10,
    parseWarnings: 0,
  });
}

// ---------------------------------------------------------------------------
// querySessions
// ---------------------------------------------------------------------------
describe('querySessions', () => {
  it('returns sessions within a date range', () => {
    insertSession('s-today', 'claude', '2026-07-17T10:00:00.000Z');
    insertSession('s-yesterday', 'claude', '2026-07-16T10:00:00.000Z');
    insertSession('s-old', 'claude', '2026-07-10T10:00:00.000Z');

    const results = querySessions(db, {
      from: '2026-07-15T00:00:00.000Z',
      to: '2026-07-17T23:59:59.999Z',
    }, config);

    expect(results).toHaveLength(2);
    expect(results.map(r => r.sessionId)).toContain('s-today');
    expect(results.map(r => r.sessionId)).toContain('s-yesterday');
    expect(results.map(r => r.sessionId)).not.toContain('s-old');
  });

  it('returns results ordered by last_activity descending', () => {
    insertSession('s-early', 'claude', '2026-07-17T08:00:00.000Z');
    insertSession('s-late', 'claude', '2026-07-17T18:00:00.000Z');
    insertSession('s-mid', 'claude', '2026-07-17T12:00:00.000Z');

    const results = querySessions(db, {
      from: '2026-07-17T00:00:00.000Z',
      to: '2026-07-17T23:59:59.999Z',
    }, config);

    expect(results.map(r => r.sessionId)).toEqual(['s-late', 's-mid', 's-early']);
  });

  it('returns all sessions when range is empty (no from/to)', () => {
    insertSession('s1', 'claude', '2026-07-17T10:00:00.000Z');
    insertSession('s2', 'codex', '2026-06-01T10:00:00.000Z');
    insertSession('s3', 'claude', '2025-01-01T10:00:00.000Z');

    const results = querySessions(db, {}, config);
    expect(results).toHaveLength(3);
  });

  it('populates live field based on lastActivity vs livenessThresholdMinutes', () => {
    const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString(); // 5 min ago
    const old = new Date(Date.now() - 120 * 60 * 1000).toISOString(); // 2h ago

    insertSession('s-live', 'claude', recent);
    insertSession('s-dead', 'claude', old);

    const results = querySessions(db, {}, config);
    const live = results.find(r => r.sessionId === 's-live');
    const dead = results.find(r => r.sessionId === 's-dead');

    expect(live!.live).toBe(true);
    expect(dead!.live).toBe(false);
  });

  it('includes todo snapshots in results', () => {
    insertSession('s-todos', 'claude', '2026-07-17T10:00:00.000Z');
    replaceTodos(db, 's-todos', [
      { content: 'Task A', status: 'pending', position: 0 },
      { content: 'Task B', status: 'completed', position: 1 },
    ], '2026-07-17T10:00:00.000Z');

    const results = querySessions(db, {}, config);
    const session = results.find(r => r.sessionId === 's-todos');

    expect(session!.latestTodos).not.toBeNull();
    expect(session!.latestTodos!.todos).toHaveLength(2);
    expect(session!.latestTodos!.todos[0]!.content).toBe('Task A');
  });
});

// ---------------------------------------------------------------------------
// queryLoops
// ---------------------------------------------------------------------------
describe('queryLoops', () => {
  it('returns only sessions that have todos', () => {
    insertSession('with-todos', 'claude', '2026-07-17T10:00:00.000Z');
    insertSession('without-todos', 'claude', '2026-07-17T10:00:00.000Z');

    replaceTodos(db, 'with-todos', [
      { content: 'Active task', status: 'pending', position: 0 },
    ], '2026-07-17T10:00:00.000Z');

    const loops = queryLoops(db, {}, config);
    expect(loops).toHaveLength(1);
    expect(loops[0]!.sessionId).toBe('with-todos');
  });

  it('respects date range filtering', () => {
    insertSession('loop-today', 'claude', '2026-07-17T10:00:00.000Z');
    insertSession('loop-old', 'claude', '2026-07-01T10:00:00.000Z');

    replaceTodos(db, 'loop-today', [
      { content: 'T', status: 'pending', position: 0 },
    ], '2026-07-17T10:00:00.000Z');
    replaceTodos(db, 'loop-old', [
      { content: 'T', status: 'pending', position: 0 },
    ], '2026-07-01T10:00:00.000Z');

    const loops = queryLoops(db, {
      from: '2026-07-15T00:00:00.000Z',
      to: '2026-07-17T23:59:59.999Z',
    }, config);

    expect(loops).toHaveLength(1);
    expect(loops[0]!.sessionId).toBe('loop-today');
  });
});

// ---------------------------------------------------------------------------
// resolvePreset
// ---------------------------------------------------------------------------
describe('resolvePreset', () => {
  it('today: produces same-day from/to', () => {
    const range = resolvePreset('today');
    const today = new Date().toISOString().slice(0, 10);
    expect(range.from).toContain(today);
    expect(range.to).toContain(today);
  });

  it('week: produces ~7-day range', () => {
    const range = resolvePreset('week');
    expect(range.from).toBeDefined();
    expect(range.to).toBeDefined();
    const diffMs = new Date(range.to!).getTime() - new Date(range.from!).getTime();
    const diffDays = diffMs / (1000 * 60 * 60 * 24);
    expect(diffDays).toBeCloseTo(7, 0);
  });

  it('month: produces ~30-day range', () => {
    const range = resolvePreset('month');
    expect(range.from).toBeDefined();
    expect(range.to).toBeDefined();
    const diffMs = new Date(range.to!).getTime() - new Date(range.from!).getTime();
    const diffDays = diffMs / (1000 * 60 * 60 * 24);
    expect(diffDays).toBeCloseTo(30, 0);
  });

  it('all: returns empty range (no from/to)', () => {
    const range = resolvePreset('all');
    expect(range.from).toBeUndefined();
    expect(range.to).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Count helpers
// ---------------------------------------------------------------------------
describe('getSessionCount / getSessionCountByTool', () => {
  it('returns total session count', () => {
    insertSession('c1', 'claude', '2026-07-17T10:00:00.000Z');
    insertSession('c2', 'codex', '2026-07-17T10:00:00.000Z');
    expect(getSessionCount(db)).toBe(2);
  });

  it('returns count grouped by tool', () => {
    insertSession('c1', 'claude', '2026-07-17T10:00:00.000Z');
    insertSession('c2', 'claude', '2026-07-17T10:00:00.000Z');
    insertSession('x1', 'codex', '2026-07-17T10:00:00.000Z');

    const byTool = getSessionCountByTool(db);
    expect(byTool['claude']).toBe(2);
    expect(byTool['codex']).toBe(1);
  });
});
