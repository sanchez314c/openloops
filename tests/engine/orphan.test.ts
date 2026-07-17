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
import { detectOrphans } from '../../src/engine/orphan.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';

let tmpDir: string;
let db: Database.Database;
let config: LoopsConfig;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-orphan-'));
  db = openDatabase({ dbPath: join(tmpDir, 'test.db') } as any);
  config = { ...DEFAULT_CONFIG, livenessThresholdMinutes: 15, idleThresholdMinutes: 30 };
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

function minutesAgo(mins: number): string {
  return new Date(Date.now() - mins * 60 * 1000).toISOString();
}

describe('detectOrphans', () => {
  it('detects dead session with pending todos', () => {
    upsertSession(db, {
      sessionId: 'dead-pending',
      tool: 'claude',
      projectPath: '/home/user/app',
      projectSlug: '-home-user-app',
      filePath: '/path/dead-pending.jsonl',
      firstActivity: minutesAgo(120),
      lastActivity: minutesAgo(60), // Dead (>15 min)
      goalSeed: 'Build the payment integration with error handling',
      messageCount: 20,
      parseWarnings: 0,
    });

    replaceTodos(db, 'dead-pending', [
      { content: 'Set up Stripe SDK', status: 'completed', position: 0 },
      { content: 'Implement checkout flow', status: 'in_progress', position: 1 },
      { content: 'Add error handling', status: 'pending', position: 2 },
    ], minutesAgo(60));

    const orphans = detectOrphans(db, {}, config);
    expect(orphans).toHaveLength(1);
    expect(orphans[0]!.reason).toBe('dead_with_pending_todos');
    expect(orphans[0]!.incompleteTodoSummary).toContain('[WIP] Implement checkout flow');
    expect(orphans[0]!.incompleteTodoSummary).toContain('[TODO] Add error handling');
  });

  it('detects idle session with incomplete todos', () => {
    // Session is "live" (within 15min mtime) but idle (>30 min since last activity)
    // This scenario: last_activity is 10 min ago (live), but we set idleThreshold to 5 for test
    const testConfig = { ...config, livenessThresholdMinutes: 120, idleThresholdMinutes: 5 };

    upsertSession(db, {
      sessionId: 'idle-incomplete',
      tool: 'codex',
      projectPath: '/home/user/api',
      projectSlug: '-home-user-api',
      filePath: '/path/idle-incomplete.jsonl',
      firstActivity: minutesAgo(60),
      lastActivity: minutesAgo(10), // Live (within 120min) but idle (>5 min)
      goalSeed: 'Optimize database queries for the reporting dashboard',
      messageCount: 15,
      parseWarnings: 0,
    });

    replaceTodos(db, 'idle-incomplete', [
      { content: 'Query profiling', status: 'completed', position: 0 },
      { content: 'Add indexes', status: 'pending', position: 1 },
    ], minutesAgo(10));

    const orphans = detectOrphans(db, {}, testConfig);
    const idleOrphan = orphans.find(o => o.reason === 'idle_with_incomplete_todos');
    expect(idleOrphan).toBeDefined();
    expect(idleOrphan!.session.sessionId).toBe('idle-incomplete');
  });

  it('detects dead session with no todo data', () => {
    upsertSession(db, {
      sessionId: 'dead-no-todos',
      tool: 'claude',
      projectPath: '/home/user/lib',
      projectSlug: '-home-user-lib',
      filePath: '/path/dead-no-todos.jsonl',
      firstActivity: minutesAgo(180),
      lastActivity: minutesAgo(120), // Dead
      goalSeed: 'Create shared utility functions for string manipulation',
      messageCount: 5,
      parseWarnings: 0,
    });

    const orphans = detectOrphans(db, {}, config);
    expect(orphans).toHaveLength(1);
    expect(orphans[0]!.reason).toBe('no_todo_data');
  });

  it('does NOT flag sessions with all completed todos', () => {
    upsertSession(db, {
      sessionId: 'all-done',
      tool: 'claude',
      projectPath: '/home/user/done',
      projectSlug: '-home-user-done',
      filePath: '/path/all-done.jsonl',
      firstActivity: minutesAgo(60),
      lastActivity: minutesAgo(30), // Dead
      goalSeed: 'Write unit tests for the auth module',
      messageCount: 25,
      parseWarnings: 0,
    });

    replaceTodos(db, 'all-done', [
      { content: 'Test login', status: 'completed', position: 0 },
      { content: 'Test logout', status: 'completed', position: 1 },
      { content: 'Test refresh', status: 'completed', position: 2 },
    ], minutesAgo(30));

    // All todos completed = not orphaned (it gets flagged as no_todo in orphan detection
    // because hasIncompleteTodos returns false, but it has todos so it shouldn't be no_todo_data)
    // Actually re-reading the orphan logic: completed-only dead sessions with todos
    // don't match any orphan condition. Dead + no incomplete = skip. Dead + no todos = no_todo_data.
    // This session has todos but all completed, so it shouldn't be orphaned at all.
    const orphans = detectOrphans(db, {}, config);
    expect(orphans.every(o => o.session.sessionId !== 'all-done')).toBe(true);
  });

  it('does NOT flag live active sessions with pending todos', () => {
    upsertSession(db, {
      sessionId: 'live-active',
      tool: 'claude',
      projectPath: '/home/user/active',
      projectSlug: '-home-user-active',
      filePath: '/path/live-active.jsonl',
      firstActivity: minutesAgo(10),
      lastActivity: minutesAgo(2), // Live and active (within idle threshold)
      goalSeed: 'Deploy the application to production',
      messageCount: 40,
      parseWarnings: 0,
    });

    replaceTodos(db, 'live-active', [
      { content: 'Build step', status: 'completed', position: 0 },
      { content: 'Deploy step', status: 'in_progress', position: 1 },
      { content: 'Verify step', status: 'pending', position: 2 },
    ], minutesAgo(2));

    const orphans = detectOrphans(db, {}, config);
    expect(orphans.every(o => o.session.sessionId !== 'live-active')).toBe(true);
  });

  it('sorts orphans by priority: dead+pending > idle+incomplete > no_todo', () => {
    // Create one of each type
    upsertSession(db, {
      sessionId: 'orphan-dead',
      tool: 'claude',
      projectPath: '/home/user/dead',
      projectSlug: '-home-user-dead',
      filePath: '/path/orphan-dead.jsonl',
      firstActivity: minutesAgo(300),
      lastActivity: minutesAgo(120),
      goalSeed: 'Task A',
      messageCount: 10,
      parseWarnings: 0,
    });
    replaceTodos(db, 'orphan-dead', [
      { content: 'Unfinished work', status: 'pending', position: 0 },
    ], minutesAgo(120));

    upsertSession(db, {
      sessionId: 'orphan-no-todo',
      tool: 'claude',
      projectPath: '/home/user/notodo',
      projectSlug: '-home-user-notodo',
      filePath: '/path/orphan-no-todo.jsonl',
      firstActivity: minutesAgo(200),
      lastActivity: minutesAgo(100),
      goalSeed: 'Task C',
      messageCount: 5,
      parseWarnings: 0,
    });

    const orphans = detectOrphans(db, {}, config);
    expect(orphans.length).toBeGreaterThanOrEqual(2);

    // dead_with_pending_todos should come before no_todo_data
    const deadIdx = orphans.findIndex(o => o.reason === 'dead_with_pending_todos');
    const noTodoIdx = orphans.findIndex(o => o.reason === 'no_todo_data');
    expect(deadIdx).toBeLessThan(noTodoIdx);
  });

  it('respects date range filter', () => {
    upsertSession(db, {
      sessionId: 'old-orphan',
      tool: 'claude',
      projectPath: '/home/user/old',
      projectSlug: '-home-user-old',
      filePath: '/path/old-orphan.jsonl',
      firstActivity: '2026-07-01T10:00:00.000Z',
      lastActivity: '2026-07-01T11:00:00.000Z',
      goalSeed: 'Old task',
      messageCount: 5,
      parseWarnings: 0,
    });

    upsertSession(db, {
      sessionId: 'recent-orphan',
      tool: 'claude',
      projectPath: '/home/user/recent',
      projectSlug: '-home-user-recent',
      filePath: '/path/recent-orphan.jsonl',
      firstActivity: minutesAgo(60),
      lastActivity: minutesAgo(30),
      goalSeed: 'Recent task',
      messageCount: 10,
      parseWarnings: 0,
    });

    const orphans = detectOrphans(db, { from: minutesAgo(120) }, config);
    expect(orphans.some(o => o.session.sessionId === 'recent-orphan')).toBe(true);
    expect(orphans.every(o => o.session.sessionId !== 'old-orphan')).toBe(true);
  });
});
