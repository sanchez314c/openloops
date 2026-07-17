/**
 * Date-range query API.
 *
 * queryLoops({from?, to?}) and querySessions({from?, to?})
 * filter by last-activity-in-range at SQLite level (indexed columns,
 * no full scans). Presets: today/week/month/all.
 */

import type Database from 'better-sqlite3';
import type {
  Session,
  TodoItem,
  TodoSnapshot,
  DateRangeQuery,
  DatePreset,
  LoopsConfig,
} from '../types.js';

/** Raw session row from SQLite. */
interface SessionRow {
  session_id: string;
  tool: string;
  project_path: string;
  project_slug: string;
  file_path: string;
  first_activity: string;
  last_activity: string;
  goal_seed: string | null;
  message_count: number;
  parse_warnings: number;
}

/** Raw todo row from SQLite. */
interface TodoRow {
  session_id: string;
  content: string;
  status: string;
  active_form: string | null;
  priority: string | null;
  position: number;
  snapshot_timestamp: string;
}

/** Resolve a date preset to a DateRangeQuery. */
export function resolvePreset(preset: DatePreset): DateRangeQuery {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  switch (preset) {
    case 'today':
      return { from: today + 'T00:00:00.000Z', to: today + 'T23:59:59.999Z' };
    case 'week': {
      const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      return { from: weekAgo.toISOString(), to: now.toISOString() };
    }
    case 'month': {
      const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      return { from: monthAgo.toISOString(), to: now.toISOString() };
    }
    case 'all':
      return {};
  }
}

/** Build WHERE clause for date range filtering. */
function buildDateFilter(range: DateRangeQuery): { clause: string; params: Record<string, string> } {
  const conditions: string[] = [];
  const params: Record<string, string> = {};

  if (range.from) {
    conditions.push('s.last_activity >= @from');
    params['from'] = range.from;
  }
  if (range.to) {
    conditions.push('s.last_activity <= @to');
    params['to'] = range.to;
  }

  return {
    clause: conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '',
    params,
  };
}

/**
 * Query sessions within a date range.
 * Uses indexed last_activity column for efficient filtering.
 */
export function querySessions(
  db: Database.Database,
  range: DateRangeQuery,
  config: LoopsConfig,
): Session[] {
  const { clause, params } = buildDateFilter(range);

  const rows = db.prepare(`
    SELECT s.session_id, s.tool, s.project_path, s.project_slug,
           s.file_path, s.first_activity, s.last_activity,
           s.goal_seed, s.message_count
    FROM sessions s
    ${clause}
    ORDER BY s.last_activity DESC
  `).all(params) as SessionRow[];

  // Batch-load todos for all sessions
  const sessionIds = rows.map(r => r.session_id);
  const todosMap = loadTodosForSessions(db, sessionIds);

  const now = Date.now();

  return rows.map(row => {
    const todos = todosMap.get(row.session_id);
    const lastActivityMs = new Date(row.last_activity).getTime();
    const ageMinutes = (now - lastActivityMs) / 60_000;

    return {
      sessionId: row.session_id,
      tool: row.tool as Session['tool'],
      projectPath: row.project_path,
      projectSlug: row.project_slug,
      filePath: row.file_path,
      lastActivity: row.last_activity,
      live: ageMinutes <= config.livenessThresholdMinutes,
      goalSeed: row.goal_seed,
      latestTodos: todos ?? null,
      messageCount: row.message_count,
      firstActivity: row.first_activity,
    };
  });
}

/**
 * Query loops (sessions with todos) within a date range.
 * Only returns sessions that have todo data.
 */
export function queryLoops(
  db: Database.Database,
  range: DateRangeQuery,
  config: LoopsConfig,
): Session[] {
  const { clause, params } = buildDateFilter(range);

  const rows = db.prepare(`
    SELECT DISTINCT s.session_id, s.tool, s.project_path, s.project_slug,
           s.file_path, s.first_activity, s.last_activity,
           s.goal_seed, s.message_count
    FROM sessions s
    INNER JOIN todos t ON s.session_id = t.session_id
    ${clause}
    ORDER BY s.last_activity DESC
  `).all(params) as SessionRow[];

  const sessionIds = rows.map(r => r.session_id);
  const todosMap = loadTodosForSessions(db, sessionIds);
  const now = Date.now();

  return rows.map(row => {
    const todos = todosMap.get(row.session_id);
    const lastActivityMs = new Date(row.last_activity).getTime();
    const ageMinutes = (now - lastActivityMs) / 60_000;

    return {
      sessionId: row.session_id,
      tool: row.tool as Session['tool'],
      projectPath: row.project_path,
      projectSlug: row.project_slug,
      filePath: row.file_path,
      lastActivity: row.last_activity,
      live: ageMinutes <= config.livenessThresholdMinutes,
      goalSeed: row.goal_seed,
      latestTodos: todos ?? null,
      messageCount: row.message_count,
      firstActivity: row.first_activity,
    };
  });
}

/** Load todos for a batch of session IDs. */
function loadTodosForSessions(
  db: Database.Database,
  sessionIds: string[],
): Map<string, TodoSnapshot> {
  const map = new Map<string, TodoSnapshot>();
  if (sessionIds.length === 0) return map;

  // SQLite has a limit on the number of host parameters; batch if needed
  const batchSize = 500;
  for (let i = 0; i < sessionIds.length; i += batchSize) {
    const batch = sessionIds.slice(i, i + batchSize);
    const placeholders = batch.map(() => '?').join(',');

    const rows = db.prepare(`
      SELECT session_id, content, status, active_form, priority, position, snapshot_timestamp
      FROM todos
      WHERE session_id IN (${placeholders})
      ORDER BY session_id, position
    `).all(...batch) as TodoRow[];

    for (const row of rows) {
      let snapshot = map.get(row.session_id);
      if (!snapshot) {
        snapshot = { todos: [], timestamp: row.snapshot_timestamp };
        map.set(row.session_id, snapshot);
      }

      const todo: TodoItem = {
        content: row.content,
        status: row.status as TodoItem['status'],
      };
      if (row.active_form) todo.activeForm = row.active_form;
      if (row.priority) todo.priority = row.priority;

      snapshot.todos.push(todo);
    }
  }

  return map;
}

/** Get total session count in the index. */
export function getSessionCount(db: Database.Database): number {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM sessions').get() as { cnt: number };
  return row.cnt;
}

/** Get session count by tool. */
export function getSessionCountByTool(db: Database.Database): Record<string, number> {
  const rows = db.prepare(
    'SELECT tool, COUNT(*) as cnt FROM sessions GROUP BY tool'
  ).all() as Array<{ tool: string; cnt: number }>;

  const result: Record<string, number> = {};
  for (const row of rows) {
    result[row.tool] = row.cnt;
  }
  return result;
}
