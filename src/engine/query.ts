/**
 * Date-range query API.
 *
 * queryLoops({from?, to?}) and querySessions({from?, to?})
 * filter by last-activity-in-range at SQLite level (indexed columns,
 * no full scans). Presets: today/week/month/all.
 */

import type Database from 'better-sqlite3';
import type { Session, TodoItem, TodoSnapshot, DateRangeQuery, DatePreset, LoopsConfig } from '../types.js';
import { getAnalysesBulk, getAnalysis } from './schema.js';

interface SessionRow {
  session_id: string; tool: string; project_path: string; project_slug: string;
  file_path: string; first_activity: string; last_activity: string;
  goal_seed: string | null; message_count: number; parse_warnings: number;
  todo_snapshot_ts: string | null;
}

interface TodoRow {
  session_id: string; tool: string; content: string; status: string;
  active_form: string | null; priority: string | null; position: number; snapshot_timestamp: string;
}

function todoKey(tool: string, sessionId: string): string { return `${tool}:${sessionId}`; }

export function resolvePreset(preset: DatePreset): DateRangeQuery {
  const now = new Date();
  switch (preset) {
    case 'today': {
      const s = new Date(now); s.setHours(0,0,0,0);
      const e = new Date(now); e.setHours(23,59,59,999);
      return { from: s.toISOString(), to: e.toISOString() };
    }
    case 'week': { const w = new Date(now.getTime() - 7*86400000); return { from: w.toISOString(), to: now.toISOString() }; }
    case 'month': { const m = new Date(now.getTime() - 30*86400000); return { from: m.toISOString(), to: now.toISOString() }; }
    case 'all': return {};
  }
}

function buildDateFilter(range: DateRangeQuery): { clause: string; params: Record<string, string> } {
  const conditions: string[] = []; const params: Record<string, string> = {};
  if (range.from) { conditions.push('s.last_activity >= @from'); params['from'] = range.from; }
  if (range.to) { conditions.push('s.last_activity <= @to'); params['to'] = range.to; }
  return { clause: conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '', params };
}

export function querySessions(db: Database.Database, range: DateRangeQuery, config: LoopsConfig): Session[] {
  const { clause, params } = buildDateFilter(range);
  const rows = db.prepare(`
    SELECT s.session_id, s.tool, s.project_path, s.project_slug, s.file_path,
           s.first_activity, s.last_activity, s.goal_seed, s.message_count,
           s.parse_warnings, s.todo_snapshot_ts
    FROM sessions s ${clause} ORDER BY s.last_activity DESC
  `).all(params) as SessionRow[];

  const keys = rows.map(r => ({ tool: r.tool, sessionId: r.session_id }));
  const todosMap = loadTodosForSessions(db, keys);
  const analysisMap = getAnalysesBulk(db, keys);
  const now = Date.now();

  return rows.map(row => {
    const todos = todosMap.get(todoKey(row.tool, row.session_id));
    const ageMin = (now - new Date(row.last_activity).getTime()) / 60_000;

    // Distinguish empty-vs-absent: todo_snapshot_ts is set when replaceTodos
    // was called (even with an empty array). If it's set but no todo rows
    // exist, the agent explicitly cleared all todos -- return empty snapshot.
    let latestTodos: TodoSnapshot | null;
    if (todos) {
      latestTodos = todos;
    } else if (row.todo_snapshot_ts) {
      // Had todo data at some point, now empty (agent cleared all todos)
      latestTodos = { todos: [], timestamp: row.todo_snapshot_ts };
    } else {
      // Never had todo data at all
      latestTodos = null;
    }

    const session: Session = {
      sessionId: row.session_id, tool: row.tool as Session['tool'],
      projectPath: row.project_path, projectSlug: row.project_slug,
      filePath: row.file_path, lastActivity: row.last_activity,
      live: ageMin <= config.livenessThresholdMinutes, goalSeed: row.goal_seed,
      latestTodos, messageCount: row.message_count, firstActivity: row.first_activity,
    };

    const analysis = analysisMap.get(todoKey(row.tool, row.session_id));
    if (analysis) {
      session.analysis = analysis;
    }

    return session;
  });
}

export function queryLoops(db: Database.Database, range: DateRangeQuery, config: LoopsConfig): Session[] {
  const { clause, params } = buildDateFilter(range);
  const rows = db.prepare(`
    SELECT DISTINCT s.session_id, s.tool, s.project_path, s.project_slug, s.file_path, s.first_activity, s.last_activity, s.goal_seed, s.message_count, s.parse_warnings
    FROM sessions s INNER JOIN todos t ON s.session_id = t.session_id AND s.tool = t.tool
    ${clause} ORDER BY s.last_activity DESC
  `).all(params) as SessionRow[];

  const keys = rows.map(r => ({ tool: r.tool, sessionId: r.session_id }));
  const todosMap = loadTodosForSessions(db, keys);
  const analysisMap = getAnalysesBulk(db, keys);
  const now = Date.now();

  return rows.map(row => {
    const todos = todosMap.get(todoKey(row.tool, row.session_id));
    const ageMin = (now - new Date(row.last_activity).getTime()) / 60_000;

    const session: Session = {
      sessionId: row.session_id, tool: row.tool as Session['tool'],
      projectPath: row.project_path, projectSlug: row.project_slug,
      filePath: row.file_path, lastActivity: row.last_activity,
      live: ageMin <= config.livenessThresholdMinutes, goalSeed: row.goal_seed,
      latestTodos: todos ?? null, messageCount: row.message_count, firstActivity: row.first_activity,
    };

    const analysis = analysisMap.get(todoKey(row.tool, row.session_id));
    if (analysis) {
      session.analysis = analysis;
    }

    return session;
  });
}

function loadTodosForSessions(db: Database.Database, sessionKeys: Array<{ tool: string; sessionId: string }>): Map<string, TodoSnapshot> {
  const map = new Map<string, TodoSnapshot>();
  if (sessionKeys.length === 0) return map;
  const uniqueIds = [...new Set(sessionKeys.map(k => k.sessionId))];
  const batchSize = 500;
  for (let i = 0; i < uniqueIds.length; i += batchSize) {
    const batch = uniqueIds.slice(i, i + batchSize);
    const placeholders = batch.map(() => '?').join(',');
    const rows = db.prepare(`SELECT session_id, tool, content, status, active_form, priority, position, snapshot_timestamp FROM todos WHERE session_id IN (${placeholders}) ORDER BY tool, session_id, position`).all(...batch) as TodoRow[];
    for (const row of rows) {
      const key = todoKey(row.tool, row.session_id);
      let snapshot = map.get(key);
      if (!snapshot) { snapshot = { todos: [], timestamp: row.snapshot_timestamp }; map.set(key, snapshot); }
      const todo: TodoItem = { content: row.content, status: row.status as TodoItem['status'] };
      if (row.active_form) todo.activeForm = row.active_form;
      if (row.priority) todo.priority = row.priority;
      snapshot.todos.push(todo);
    }
  }
  return map;
}

/** Fetch a single session by (tool, sessionId). O(1) instead of O(DB). */
export function getSession(db: Database.Database, tool: string, sessionId: string, config: LoopsConfig): Session | null {
  const row = db.prepare(`
    SELECT s.session_id, s.tool, s.project_path, s.project_slug, s.file_path,
           s.first_activity, s.last_activity, s.goal_seed, s.message_count,
           s.parse_warnings, s.todo_snapshot_ts
    FROM sessions s WHERE s.tool = ? AND s.session_id = ?
  `).get(tool, sessionId) as SessionRow | undefined;

  if (!row) return null;

  const todos = loadTodosForSessions(db, [{ tool: row.tool, sessionId: row.session_id }]);
  const snapshot = todos.get(todoKey(row.tool, row.session_id));
  const now = Date.now();
  const ageMin = (now - new Date(row.last_activity).getTime()) / 60_000;

  let latestTodos: TodoSnapshot | null;
  if (snapshot) {
    latestTodos = snapshot;
  } else if (row.todo_snapshot_ts) {
    latestTodos = { todos: [], timestamp: row.todo_snapshot_ts };
  } else {
    latestTodos = null;
  }

  const session: Session = {
    sessionId: row.session_id, tool: row.tool as Session['tool'],
    projectPath: row.project_path, projectSlug: row.project_slug,
    filePath: row.file_path, lastActivity: row.last_activity,
    live: ageMin <= config.livenessThresholdMinutes, goalSeed: row.goal_seed,
    latestTodos, messageCount: row.message_count, firstActivity: row.first_activity,
  };

  // Attach analysis if present
  const analysis = getAnalysis(db, row.tool, row.session_id);
  if (analysis) {
    session.analysis = analysis;
  }

  return session;
}

export function getSessionCount(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) as cnt FROM sessions').get() as { cnt: number }).cnt;
}

export function getSessionCountByTool(db: Database.Database): Record<string, number> {
  const rows = db.prepare('SELECT tool, COUNT(*) as cnt FROM sessions GROUP BY tool').all() as Array<{ tool: string; cnt: number }>;
  const result: Record<string, number> = {};
  for (const row of rows) result[row.tool] = row.cnt;
  return result;
}
