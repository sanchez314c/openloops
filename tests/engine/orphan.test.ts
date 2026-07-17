/**
 * Orphan detection tests -- dead/idle/no-todo classification and sort order.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Database from 'better-sqlite3';
import { detectOrphans } from '../../src/engine/orphan.js';
import { openDatabase, upsertSession, replaceTodos } from '../../src/engine/schema.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';

let tmpDir: string;

/** Config with relaxed liveness so we can test the idle window. */
const idleConfig: LoopsConfig = {
  ...DEFAULT_CONFIG,
  livenessThresholdMinutes: 120,  // 2h -- gives room for idle window
  idleThresholdMinutes: 10,       // 10 min idle threshold
};

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-orphan-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/** Open a fresh DB with the given config. */
function freshDb(cfg: LoopsConfig): Database.Database {
  const dbPath = join(tmpDir, `test-${crypto.randomUUID().slice(0, 8)}.db`);
  return openDatabase({ ...cfg, dbPath });
}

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
// Classification
// ---------------------------------------------------------------------------
describe('detectOrphans / classification', () => {
  it('dead session with pending todos = dead_with_pending_todos', () => {
    const database = freshDb(DEFAULT_CONFIG);
    insertSession(database, 'dead-pending', minutesAgo(120)); // 2h ago = dead
    replaceTodos(database, 'dead-pending', 'claude', [
      { content: 'Unfinished work', status: 'pending', position: 0 },
    ], minutesAgo(120));

    const orphans = detectOrphans(database, {}, DEFAULT_CONFIG);
    const found = orphans.find(o => o.session.sessionId === 'dead-pending');

    expect(found).toBeDefined();
    expect(found!.reason).toBe('dead_with_pending_todos');
    expect(found!.incompleteTodoSummary).toContain('Unfinished work');
    database.close();
  });

  it('dead session with in_progress todos = dead_with_pending_todos', () => {
    const database = freshDb(DEFAULT_CONFIG);
    insertSession(database, 'dead-wip', minutesAgo(60));
    replaceTodos(database, 'dead-wip', 'claude', [
      { content: 'In progress task', status: 'in_progress', position: 0 },
    ], minutesAgo(60));

    const orphans = detectOrphans(database, {}, DEFAULT_CONFIG);
    expect(orphans.find(o => o.session.sessionId === 'dead-wip')!.reason).toBe('dead_with_pending_todos');
    database.close();
  });

  it('live-but-idle session with incomplete todos = idle_with_incomplete_todos', () => {
    const database = freshDb(idleConfig);
    // 45 min ago: live (45 < 120) but idle (45 >= 10)
    insertSession(database, 'idle-incomplete', minutesAgo(45));
    replaceTodos(database, 'idle-incomplete', 'claude', [
      { content: 'Stalled task', status: 'pending', position: 0 },
    ], minutesAgo(45));

    const orphans = detectOrphans(database, {}, idleConfig);
    const found = orphans.find(o => o.session.sessionId === 'idle-incomplete');

    expect(found).toBeDefined();
    expect(found!.reason).toBe('idle_with_incomplete_todos');
    database.close();
  });

  it('dead session with no todos = no_todo_data', () => {
    const database = freshDb(DEFAULT_CONFIG);
    insertSession(database, 'dead-notodo', minutesAgo(120));
    // No replaceTodos call -- no todo data

    const orphans = detectOrphans(database, {}, DEFAULT_CONFIG);
    const found = orphans.find(o => o.session.sessionId === 'dead-notodo');

    expect(found).toBeDefined();
    expect(found!.reason).toBe('no_todo_data');
    expect(found!.incompleteTodoSummary).toBeNull();
    database.close();
  });
});

// ---------------------------------------------------------------------------
// NOT orphaned cases
// ---------------------------------------------------------------------------
describe('detectOrphans / non-orphan cases', () => {
  it('dead session with only completed todos is NOT orphaned', () => {
    const database = freshDb(DEFAULT_CONFIG);
    insertSession(database, 'dead-completed', minutesAgo(120));
    replaceTodos(database, 'dead-completed', 'claude', [
      { content: 'Done task A', status: 'completed', position: 0 },
      { content: 'Done task B', status: 'completed', position: 1 },
    ], minutesAgo(120));

    const orphans = detectOrphans(database, {}, DEFAULT_CONFIG);
    const found = orphans.find(o => o.session.sessionId === 'dead-completed');
    expect(found).toBeUndefined();
    database.close();
  });

  it('live active session with pending todos is NOT orphaned', () => {
    const database = freshDb(idleConfig);
    // 5 min ago: live (5 < 120) and active (5 < 10)
    insertSession(database, 'live-active', minutesAgo(5));
    replaceTodos(database, 'live-active', 'claude', [
      { content: 'Active task', status: 'pending', position: 0 },
    ], minutesAgo(5));

    const orphans = detectOrphans(database, {}, idleConfig);
    const found = orphans.find(o => o.session.sessionId === 'live-active');
    expect(found).toBeUndefined();
    database.close();
  });

  it('live active session with no todos is NOT orphaned', () => {
    const database = freshDb(idleConfig);
    insertSession(database, 'live-notodo', minutesAgo(3));

    const orphans = detectOrphans(database, {}, idleConfig);
    const found = orphans.find(o => o.session.sessionId === 'live-notodo');
    expect(found).toBeUndefined();
    database.close();
  });
});

// ---------------------------------------------------------------------------
// Sort order
// ---------------------------------------------------------------------------
describe('detectOrphans / sort order', () => {
  it('sorts: dead_with_pending > idle_with_incomplete > no_todo', () => {
    const database = freshDb(idleConfig);

    // no_todo_data (dead, no todos)
    insertSession(database, 'no-todo', minutesAgo(180));

    // dead_with_pending_todos (dead, pending todos)
    insertSession(database, 'dead-pending', minutesAgo(180));
    replaceTodos(database, 'dead-pending', 'claude', [
      { content: 'Task', status: 'pending', position: 0 },
    ], minutesAgo(180));

    // idle_with_incomplete_todos (live but idle, pending todos)
    insertSession(database, 'idle-inc', minutesAgo(45));
    replaceTodos(database, 'idle-inc', 'claude', [
      { content: 'Task', status: 'in_progress', position: 0 },
    ], minutesAgo(45));

    const orphans = detectOrphans(database, {}, idleConfig);
    expect(orphans.length).toBeGreaterThanOrEqual(3);

    const reasons = orphans.map(o => o.reason);
    const deadIdx = reasons.indexOf('dead_with_pending_todos');
    const idleIdx = reasons.indexOf('idle_with_incomplete_todos');
    const noTodoIdx = reasons.indexOf('no_todo_data');

    expect(deadIdx).toBeLessThan(idleIdx);
    expect(idleIdx).toBeLessThan(noTodoIdx);
    database.close();
  });

  it('within same priority, sorts by idle time descending (oldest first)', () => {
    const database = freshDb(DEFAULT_CONFIG);

    // Two dead sessions with pending todos, different ages
    insertSession(database, 'dead-older', minutesAgo(300));
    replaceTodos(database, 'dead-older', 'claude', [
      { content: 'Task', status: 'pending', position: 0 },
    ], minutesAgo(300));

    insertSession(database, 'dead-newer', minutesAgo(60));
    replaceTodos(database, 'dead-newer', 'claude', [
      { content: 'Task', status: 'pending', position: 0 },
    ], minutesAgo(60));

    const orphans = detectOrphans(database, {}, DEFAULT_CONFIG);
    const deadOrphans = orphans.filter(o => o.reason === 'dead_with_pending_todos');

    expect(deadOrphans).toHaveLength(2);
    expect(deadOrphans[0]!.session.sessionId).toBe('dead-older');
    expect(deadOrphans[1]!.session.sessionId).toBe('dead-newer');
    database.close();
  });
});

// ---------------------------------------------------------------------------
// Date range filtering
// ---------------------------------------------------------------------------
describe('detectOrphans / date range', () => {
  it('only checks sessions within the provided date range', () => {
    const database = freshDb(DEFAULT_CONFIG);

    insertSession(database, 'in-range', minutesAgo(60), 'In range');
    replaceTodos(database, 'in-range', 'claude', [
      { content: 'Task', status: 'pending', position: 0 },
    ], minutesAgo(60));

    insertSession(database, 'out-range', '2026-06-01T10:00:00.000Z', 'Out of range');
    replaceTodos(database, 'out-range', 'claude', [
      { content: 'Task', status: 'pending', position: 0 },
    ], '2026-06-01T10:00:00.000Z');

    const orphans = detectOrphans(database, {
      from: '2026-07-17T00:00:00.000Z',
      to: '2026-07-17T23:59:59.999Z',
    }, DEFAULT_CONFIG);

    const ids = orphans.map(o => o.session.sessionId);
    expect(ids).toContain('in-range');
    expect(ids).not.toContain('out-range');
    database.close();
  });
});
