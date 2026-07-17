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
} from '../../src/engine/schema.js';
import {
  querySessions,
  queryLoops,
  resolvePreset,
  getSessionCount,
  getSessionCountByTool,
} from '../../src/engine/query.js';
import { DEFAULT_CONFIG } from '../../src/types.js';

let tmpDir: string;
let db: Database.Database;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-query-'));
  db = openDatabase({ dbPath: join(tmpDir, 'test.db') } as any);

  // Seed with test sessions
  upsertSession(db, {
    sessionId: 'today-1',
    tool: 'claude',
    projectPath: '/home/user/app',
    projectSlug: '-home-user-app',
    filePath: '/path/today-1.jsonl',
    firstActivity: '2026-07-17T09:00:00.000Z',
    lastActivity: '2026-07-17T11:00:00.000Z',
    goalSeed: 'Build the login page with form validation',
    messageCount: 20,
    parseWarnings: 0,
  });

  upsertSession(db, {
    sessionId: 'today-2',
    tool: 'codex',
    projectPath: '/home/user/api',
    projectSlug: '-home-user-api',
    filePath: '/path/today-2.jsonl',
    firstActivity: '2026-07-17T10:00:00.000Z',
    lastActivity: '2026-07-17T12:00:00.000Z',
    goalSeed: 'Implement REST API endpoints for user management',
    messageCount: 30,
    parseWarnings: 0,
  });

  upsertSession(db, {
    sessionId: 'yesterday',
    tool: 'claude',
    projectPath: '/home/user/lib',
    projectSlug: '-home-user-lib',
    filePath: '/path/yesterday.jsonl',
    firstActivity: '2026-07-16T08:00:00.000Z',
    lastActivity: '2026-07-16T09:00:00.000Z',
    goalSeed: 'Refactor the utility functions into a shared library',
    messageCount: 15,
    parseWarnings: 0,
  });

  upsertSession(db, {
    sessionId: 'last-week',
    tool: 'opencode',
    projectPath: '/home/user/old',
    projectSlug: '-home-user-old',
    filePath: '/path/last-week.jsonl',
    firstActivity: '2026-07-10T14:00:00.000Z',
    lastActivity: '2026-07-10T16:00:00.000Z',
    goalSeed: 'Set up the CI pipeline with automated testing',
    messageCount: 10,
    parseWarnings: 0,
  });

  // Add todos to some sessions
  replaceTodos(db, 'today-1', [
    { content: 'Form layout', status: 'completed', position: 0 },
    { content: 'Validation logic', status: 'in_progress', position: 1 },
    { content: 'Error messages', status: 'pending', position: 2 },
  ], '2026-07-17T11:00:00.000Z');

  replaceTodos(db, 'last-week', [
    { content: 'Pipeline config', status: 'completed', position: 0 },
    { content: 'Test runner setup', status: 'completed', position: 1 },
  ], '2026-07-10T16:00:00.000Z');
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('querySessions', () => {
  it('returns all sessions when no range specified', () => {
    const sessions = querySessions(db, {}, DEFAULT_CONFIG);
    expect(sessions).toHaveLength(4);
  });

  it('filters by from date', () => {
    const sessions = querySessions(db, { from: '2026-07-17T00:00:00.000Z' }, DEFAULT_CONFIG);
    expect(sessions).toHaveLength(2);
    expect(sessions.every(s => s.lastActivity >= '2026-07-17')).toBe(true);
  });

  it('filters by to date', () => {
    const sessions = querySessions(db, { to: '2026-07-16T23:59:59.999Z' }, DEFAULT_CONFIG);
    expect(sessions).toHaveLength(2);
  });

  it('filters by from and to range', () => {
    const sessions = querySessions(db, {
      from: '2026-07-16T00:00:00.000Z',
      to: '2026-07-16T23:59:59.999Z',
    }, DEFAULT_CONFIG);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionId).toBe('yesterday');
  });

  it('returns sessions sorted by last activity descending', () => {
    const sessions = querySessions(db, {}, DEFAULT_CONFIG);
    for (let i = 1; i < sessions.length; i++) {
      expect(sessions[i]!.lastActivity <= sessions[i - 1]!.lastActivity).toBe(true);
    }
  });

  it('includes todo data for sessions that have it', () => {
    const sessions = querySessions(db, {}, DEFAULT_CONFIG);
    const withTodos = sessions.find(s => s.sessionId === 'today-1');
    expect(withTodos?.latestTodos).not.toBeNull();
    expect(withTodos?.latestTodos?.todos).toHaveLength(3);

    const withoutTodos = sessions.find(s => s.sessionId === 'today-2');
    expect(withoutTodos?.latestTodos).toBeNull();
  });
});

describe('queryLoops', () => {
  it('returns only sessions with todos', () => {
    const loops = queryLoops(db, {}, DEFAULT_CONFIG);
    expect(loops).toHaveLength(2); // today-1 and last-week
    expect(loops.every(s => s.latestTodos !== null)).toBe(true);
  });

  it('respects date range filter', () => {
    const loops = queryLoops(db, { from: '2026-07-17T00:00:00.000Z' }, DEFAULT_CONFIG);
    expect(loops).toHaveLength(1);
    expect(loops[0]!.sessionId).toBe('today-1');
  });
});

describe('resolvePreset', () => {
  it('today returns today date range', () => {
    const range = resolvePreset('today');
    const today = new Date().toISOString().slice(0, 10);
    expect(range.from).toContain(today);
    expect(range.to).toContain(today);
  });

  it('week returns 7-day range', () => {
    const range = resolvePreset('week');
    expect(range.from).toBeDefined();
    expect(range.to).toBeDefined();
    const fromDate = new Date(range.from!);
    const toDate = new Date(range.to!);
    const diffDays = (toDate.getTime() - fromDate.getTime()) / (86400 * 1000);
    expect(diffDays).toBeCloseTo(7, 0);
  });

  it('month returns 30-day range', () => {
    const range = resolvePreset('month');
    expect(range.from).toBeDefined();
    const fromDate = new Date(range.from!);
    const toDate = new Date(range.to!);
    const diffDays = (toDate.getTime() - fromDate.getTime()) / (86400 * 1000);
    expect(diffDays).toBeCloseTo(30, 0);
  });

  it('all returns empty range', () => {
    const range = resolvePreset('all');
    expect(range.from).toBeUndefined();
    expect(range.to).toBeUndefined();
  });
});

describe('getSessionCount', () => {
  it('returns total count', () => {
    expect(getSessionCount(db)).toBe(4);
  });
});

describe('getSessionCountByTool', () => {
  it('returns counts per tool', () => {
    const counts = getSessionCountByTool(db);
    expect(counts['claude']).toBe(2);
    expect(counts['codex']).toBe(1);
    expect(counts['opencode']).toBe(1);
  });
});
