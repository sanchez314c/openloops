/**
 * Tier-0 orphan detection — mechanical, no LLM.
 *
 * Computed at query time over indexed data:
 * (a) Dead sessions with pending/in_progress todos in latest snapshot.
 * (b) Live-but-idle sessions (configurable idle threshold) with incomplete todos.
 * (c) Sessions without todo data → goal-seed-only entries marked analysis: "none".
 *
 * "Dead" = not live (last activity beyond liveness threshold).
 * "Idle" = live but beyond idle threshold.
 */

import type Database from 'better-sqlite3';
import type {
  Session,
  OrphanedLoop,
  OrphanReason,
  DateRangeQuery,
  LoopsConfig,
} from '../types.js';
import { querySessions } from './query.js';

/** Check if a session has incomplete (pending or in_progress) todos. */
function hasIncompleteTodos(session: Session): boolean {
  if (!session.latestTodos) return false;
  return session.latestTodos.todos.some(
    t => t.status === 'pending' || t.status === 'in_progress'
  );
}

/** Summarize incomplete todos for display. */
function summarizeIncompleteTodos(session: Session): string | null {
  if (!session.latestTodos) return null;

  const incomplete = session.latestTodos.todos.filter(
    t => t.status === 'pending' || t.status === 'in_progress'
  );

  if (incomplete.length === 0) return null;

  const items = incomplete.slice(0, 5).map(t => {
    const prefix = t.status === 'in_progress' ? '[WIP]' : '[TODO]';
    return `${prefix} ${t.content}`;
  });

  if (incomplete.length > 5) {
    items.push(`... and ${incomplete.length - 5} more`);
  }

  return items.join('\n');
}

/** Calculate idle minutes from last activity. */
function idleMinutes(session: Session): number {
  const lastMs = new Date(session.lastActivity).getTime();
  return (Date.now() - lastMs) / 60_000;
}

/**
 * Detect orphaned loops within a date range.
 *
 * Returns all sessions that match orphan criteria, sorted by
 * urgency: dead+pending first, then idle+pending, then no-todo.
 */
export function detectOrphans(
  db: Database.Database,
  range: DateRangeQuery,
  config: LoopsConfig,
): OrphanedLoop[] {
  const sessions = querySessions(db, range, config);
  const orphans: OrphanedLoop[] = [];

  for (const session of sessions) {
    const idle = idleMinutes(session);

    // (a) Dead sessions with pending/in_progress todos
    if (!session.live && hasIncompleteTodos(session)) {
      orphans.push({
        session,
        reason: 'dead_with_pending_todos',
        description: `Dead session (${formatAge(idle)}) with incomplete todos`,
        idleMinutes: Math.round(idle),
        incompleteTodoSummary: summarizeIncompleteTodos(session),
      });
      continue;
    }

    // (b) Sessions idle past threshold with incomplete todos.
    // The continue in (a) prevents dead+pending sessions from reaching here.
    // This catches live sessions that have gone idle with unfinished work —
    // reachable when idleThresholdMinutes < livenessThresholdMinutes.
    if (idle >= config.idleThresholdMinutes && hasIncompleteTodos(session)) {
      orphans.push({
        session,
        reason: 'idle_with_incomplete_todos',
        description: `Idle session (${formatAge(idle)}) with incomplete todos`,
        idleMinutes: Math.round(idle),
        incompleteTodoSummary: summarizeIncompleteTodos(session),
      });
      continue;
    }

    // (c) Dead sessions without todo data (goal-seed-only)
    if (!session.live && !session.latestTodos) {
      orphans.push({
        session,
        reason: 'no_todo_data',
        description: `Dead session (${formatAge(idle)}) with no todo data`,
        idleMinutes: Math.round(idle),
        incompleteTodoSummary: null,
      });
    }
  }

  // Sort: dead_with_pending_todos first, then idle_with_incomplete_todos, then no_todo_data
  const priorityOrder: Record<OrphanReason, number> = {
    dead_with_pending_todos: 0,
    idle_with_incomplete_todos: 1,
    no_todo_data: 2,
  };

  orphans.sort((a, b) => {
    const pa = priorityOrder[a.reason];
    const pb = priorityOrder[b.reason];
    if (pa !== pb) return pa - pb;
    // Within same priority, sort by idle time descending (oldest first)
    return b.idleMinutes - a.idleMinutes;
  });

  return orphans;
}

/** Format age in human-readable form. */
function formatAge(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}
