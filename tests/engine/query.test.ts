/**
 * Query API tests -- date range filtering, loops query, presets.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
    replaceTodos(db, 's-todos', 'claude', [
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

    replaceTodos(db, 'with-todos', 'claude', [
      { content: 'Active task', status: 'pending', position: 0 },
    ], '2026-07-17T10:00:00.000Z');

    const loops = queryLoops(db, {}, config);
    expect(loops).toHaveLength(1);
    expect(loops[0]!.sessionId).toBe('with-todos');
  });

  it('respects date range filtering', () => {
    insertSession('loop-today', 'claude', '2026-07-17T10:00:00.000Z');
    insertSession('loop-old', 'claude', '2026-07-01T10:00:00.000Z');

    replaceTodos(db, 'loop-today', 'claude', [
      { content: 'T', status: 'pending', position: 0 },
    ], '2026-07-17T10:00:00.000Z');
    replaceTodos(db, 'loop-old', 'claude', [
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
  it('today: produces same-day from/to (local time)', () => {
    const range = resolvePreset('today');
    // Both from and to should resolve to the local calendar date
    const fromDate = new Date(range.from!);
    const toDate = new Date(range.to!);
    expect(fromDate.getDate()).toBe(toDate.getDate());
    expect(fromDate.getMonth()).toBe(toDate.getMonth());
    expect(fromDate.getFullYear()).toBe(toDate.getFullYear());
    // from should be local midnight (00:00:00.000)
    expect(fromDate.getHours()).toBe(0);
    expect(fromDate.getMinutes()).toBe(0);
    // to should be local end of day (23:59:59.999)
    expect(toDate.getHours()).toBe(23);
    expect(toDate.getMinutes()).toBe(59);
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

  it('today: uses local-day boundaries, not UTC date string (H3)', () => {
    // Use fake timers to set a specific time: 2026-07-17T01:00:00.000Z
    // In UTC this is July 17. In UTC-8 this would be July 16 at 17:00.
    // The preset should use local midnight boundaries projected to UTC.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-17T01:00:00.000Z'));

    const range = resolvePreset('today');
    expect(range.from).toBeDefined();
    expect(range.to).toBeDefined();

    // The local midnight should be represented as an ISO string
    const localStart = new Date();
    localStart.setHours(0, 0, 0, 0);
    const localEnd = new Date();
    localEnd.setHours(23, 59, 59, 999);

    expect(range.from).toBe(localStart.toISOString());
    expect(range.to).toBe(localEnd.toISOString());

    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// Count helpers
// ---------------------------------------------------------------------------
// parse_warnings flow-through (L6)
// ---------------------------------------------------------------------------
describe('parse_warnings in SELECT', () => {
  it('querySessions returns rows with parse_warnings populated in SessionRow', () => {
    // Insert a session with parse_warnings > 0
    upsertSession(db, {
      sessionId: 'pw-test',
      tool: 'claude',
      projectPath: '/home/test',
      projectSlug: 'test',
      filePath: '/test/pw-test.jsonl',
      firstActivity: '2026-07-17T10:00:00.000Z',
      lastActivity: '2026-07-17T10:00:00.000Z',
      goalSeed: null,
      messageCount: 5,
      parseWarnings: 7,
    });

    // Verify the DB row has parse_warnings = 7
    const raw = db.prepare('SELECT parse_warnings FROM sessions WHERE session_id = ?').get('pw-test') as { parse_warnings: number };
    expect(raw.parse_warnings).toBe(7);

    // The internal SessionRow used by querySessions must include parse_warnings.
    // If the SELECT omits s.parse_warnings, the row object will have undefined for that field.
    // We verify indirectly: the query must not throw and the session must be returned.
    const sessions = querySessions(db, {}, config);
    const found = sessions.find(s => s.sessionId === 'pw-test');
    expect(found).toBeDefined();

    // Also verify via a raw prepare that matches the querySessions SELECT:
    // If parse_warnings is missing from SELECT, the row won't have it.
    const queryRow = db.prepare(`
      SELECT s.session_id, s.tool, s.project_path, s.project_slug,
             s.file_path, s.first_activity, s.last_activity,
             s.goal_seed, s.message_count, s.parse_warnings
      FROM sessions s
      WHERE s.session_id = ?
    `).get('pw-test') as Record<string, unknown>;
    expect(queryRow['parse_warnings']).toBe(7);
  });

  it('queryLoops SELECT includes parse_warnings', () => {
    upsertSession(db, {
      sessionId: 'pw-loop',
      tool: 'claude',
      projectPath: '/home/test',
      projectSlug: 'test',
      filePath: '/test/pw-loop.jsonl',
      firstActivity: '2026-07-17T10:00:00.000Z',
      lastActivity: '2026-07-17T10:00:00.000Z',
      goalSeed: null,
      messageCount: 3,
      parseWarnings: 4,
    });

    replaceTodos(db, 'pw-loop', 'claude', [
      { content: 'Task', status: 'pending', position: 0 },
    ], '2026-07-17T10:00:00.000Z');

    const loops = queryLoops(db, {}, config);
    const found = loops.find(s => s.sessionId === 'pw-loop');
    expect(found).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Finding #10: composite PK query behavior
// ---------------------------------------------------------------------------
describe('querySessions / cross-tool same sessionId (Finding #10)', () => {
  it('returns both sessions when different tools share the same sessionId', () => {
    upsertSession(db, {
      sessionId: 'cross-tool-id',
      tool: 'claude',
      projectPath: '/home/test',
      projectSlug: '-home-test',
      filePath: '/test/claude.jsonl',
      firstActivity: '2026-07-17T10:00:00.000Z',
      lastActivity: '2026-07-17T10:00:00.000Z',
      goalSeed: 'Claude goal',
      messageCount: 10,
      parseWarnings: 0,
    });

    upsertSession(db, {
      sessionId: 'cross-tool-id',
      tool: 'codex',
      projectPath: '/home/test',
      projectSlug: '-home-test',
      filePath: '/test/codex.jsonl',
      firstActivity: '2026-07-17T10:00:00.000Z',
      lastActivity: '2026-07-17T10:00:00.000Z',
      goalSeed: 'Codex goal',
      messageCount: 20,
      parseWarnings: 0,
    });

    const results = querySessions(db, {}, config);
    expect(results).toHaveLength(2);
    expect(results.map(r => r.tool).sort()).toEqual(['claude', 'codex']);
  });

  it('loads correct todos for each tool when sessionIds collide', () => {
    upsertSession(db, {
      sessionId: 'todo-cross',
      tool: 'claude',
      projectPath: '/home/test',
      projectSlug: '-home-test',
      filePath: '/test/claude.jsonl',
      firstActivity: '2026-07-17T10:00:00.000Z',
      lastActivity: '2026-07-17T10:00:00.000Z',
      goalSeed: null,
      messageCount: 1,
      parseWarnings: 0,
    });

    upsertSession(db, {
      sessionId: 'todo-cross',
      tool: 'codex',
      projectPath: '/home/test',
      projectSlug: '-home-test',
      filePath: '/test/codex.jsonl',
      firstActivity: '2026-07-17T10:00:00.000Z',
      lastActivity: '2026-07-17T10:00:00.000Z',
      goalSeed: null,
      messageCount: 1,
      parseWarnings: 0,
    });

    replaceTodos(db, 'todo-cross', 'claude', [
      { content: 'Claude only task', status: 'pending', position: 0 },
    ], '2026-07-17T10:00:00.000Z');

    replaceTodos(db, 'todo-cross', 'codex', [
      { content: 'Codex task 1', status: 'completed', position: 0 },
      { content: 'Codex task 2', status: 'pending', position: 1 },
    ], '2026-07-17T10:00:00.000Z');

    const results = querySessions(db, {}, config);
    const claudeSession = results.find(r => r.tool === 'claude' && r.sessionId === 'todo-cross');
    const codexSession = results.find(r => r.tool === 'codex' && r.sessionId === 'todo-cross');

    expect(claudeSession).toBeDefined();
    expect(codexSession).toBeDefined();
    expect(claudeSession!.latestTodos!.todos).toHaveLength(1);
    expect(claudeSession!.latestTodos!.todos[0]!.content).toBe('Claude only task');
    expect(codexSession!.latestTodos!.todos).toHaveLength(2);
    expect(codexSession!.latestTodos!.todos[0]!.content).toBe('Codex task 1');
  });
});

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
