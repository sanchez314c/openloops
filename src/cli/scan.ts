/**
 * `loops scan` command.
 *
 * Human-readable report: indexer progress line, live sessions with goal seeds,
 * orphan list (age, project, goal seed, incomplete-todo summary).
 * Defaults to --today. --json for machine output.
 */

import type { DateRangeQuery, LoopsConfig, OrphanedLoop, Session } from '../types.js';
import { getAllAdapters } from '../adapters/index.js';
import { Indexer, querySessions, queryLoops, resolvePreset, detectOrphans, getSessionCount, getSessionCountByTool } from '../engine/index.js';
import { resolveConfig } from '../config.js';

export interface ScanOptions {
  today?: boolean;
  full?: boolean;
  since?: string;
  from?: string;
  to?: string;
  json?: boolean;
  config?: Partial<LoopsConfig>;
}

/** Resolve CLI flags to a DateRangeQuery. */
export function resolveRange(opts: ScanOptions): DateRangeQuery {
  if (opts.from || opts.to) {
    let toIso: string | undefined;
    if (opts.to) {
      if (!opts.to.includes('T')) {
        const [year, month, day] = opts.to.split('-').map(Number);
        const toDate = new Date(year!, month! - 1, day!, 23, 59, 59, 999);
        toIso = toDate.toISOString();
      } else {
        toIso = new Date(opts.to).toISOString();
      }
    }
    return {
      from: opts.from ? new Date(opts.from).toISOString() : undefined,
      to: toIso,
    };
  }
  if (opts.since) {
    return {
      from: new Date(opts.since).toISOString(),
      to: new Date().toISOString(),
    };
  }
  // Default: today
  return resolvePreset('today');
}

/** Run the scan command. Returns the output string. */
export async function runScan(opts: ScanOptions): Promise<string> {
  const config = resolveConfig(opts.config);
  const adapters = getAllAdapters();
  const indexer = new Indexer(adapters, config);

  try {
    // When --full, --since, or --from are specified, do a full index pass.
    // Default (today): indexToday() for fast response on large session stores.
    const needsFullIndex = opts.full || opts.since || opts.from;
    const progress = needsFullIndex ? await indexer.index() : await indexer.indexToday();
    const range = resolveRange(opts);

    // Query data
    const sessions = querySessions(indexer.getDb(), range, config);
    const orphans = detectOrphans(indexer.getDb(), range, config);
    const totalCount = getSessionCount(indexer.getDb());
    const countByTool = getSessionCountByTool(indexer.getDb());

    if (opts.json) {
      return JSON.stringify({
        indexer: progress,
        range,
        sessions: sessions.map(sessionToJson),
        orphans: orphans.map(orphanToJson),
        totals: { total: totalCount, byTool: countByTool },
      }, null, 2);
    }

    return formatHumanReport(progress, range, sessions, orphans, totalCount, countByTool);
  } finally {
    indexer.close();
  }
}

function sessionToJson(s: Session) {
  return {
    sessionId: s.sessionId,
    tool: s.tool,
    project: s.projectSlug,
    projectPath: s.projectPath,
    live: s.live,
    goalSeed: s.goalSeed,
    lastActivity: s.lastActivity,
    messageCount: s.messageCount,
    todos: s.latestTodos,
  };
}

function orphanToJson(o: OrphanedLoop) {
  return {
    ...sessionToJson(o.session),
    orphanReason: o.reason,
    idleMinutes: o.idleMinutes,
    incompleteTodos: o.incompleteTodoSummary,
  };
}

function formatHumanReport(
  progress: { totalFiles: number; indexedFiles: number; indexedBackTo: string | null; isRunning: boolean },
  range: DateRangeQuery,
  sessions: Session[],
  orphans: OrphanedLoop[],
  totalCount: number,
  countByTool: Record<string, number>,
): string {
  const lines: string[] = [];

  // Header
  lines.push('OpenLoops - Mission Control for Agentic Coding');
  lines.push('='.repeat(48));
  lines.push('');

  // Indexer progress
  const toolCounts = Object.entries(countByTool).map(([t, c]) => `${t}:${c}`).join(', ');
  lines.push(`Index: ${progress.indexedFiles}/${progress.totalFiles} files | ${totalCount} sessions (${toolCounts})`);
  if (progress.indexedBackTo) {
    lines.push(`Indexed back to: ${progress.indexedBackTo}`);
  }
  lines.push('');

  // Date range
  const rangeLabel = range.from && range.to
    ? `${range.from.slice(0, 10)} to ${range.to.slice(0, 10)}`
    : range.from ? `since ${range.from.slice(0, 10)}` : 'all time';
  lines.push(`Range: ${rangeLabel}`);
  lines.push(`Sessions in range: ${sessions.length}`);
  lines.push('');

  // Live sessions
  const liveSessions = sessions.filter(s => s.live);
  if (liveSessions.length > 0) {
    lines.push(`LIVE SESSIONS (${liveSessions.length})`);
    lines.push('-'.repeat(40));
    for (const s of liveSessions) {
      lines.push(`  [${s.tool}] ${s.projectSlug}`);
      if (s.goalSeed) {
        lines.push(`    Goal: ${s.goalSeed.slice(0, 120)}${s.goalSeed.length > 120 ? '...' : ''}`);
      }
      if (s.latestTodos) {
        const pending = s.latestTodos.todos.filter(t => t.status !== 'completed').length;
        const total = s.latestTodos.todos.length;
        lines.push(`    Todos: ${total - pending}/${total} done`);
      }
    }
    lines.push('');
  }

  // Orphans
  if (orphans.length > 0) {
    const deadWithTodos = orphans.filter(o => o.reason === 'dead_with_pending_todos');
    const idleWithTodos = orphans.filter(o => o.reason === 'idle_with_incomplete_todos');
    const noTodos = orphans.filter(o => o.reason === 'no_todo_data');

    lines.push(`ORPHANED LOOPS (${orphans.length})`);
    lines.push('-'.repeat(40));

    if (deadWithTodos.length > 0) {
      lines.push(`  Dead with pending todos (${deadWithTodos.length}):`);
      for (const o of deadWithTodos.slice(0, 20)) {
        lines.push(`    [${o.session.tool}] ${o.session.projectSlug} (${formatAge(o.idleMinutes)} ago)`);
        if (o.session.goalSeed) {
          lines.push(`      Goal: ${o.session.goalSeed.slice(0, 100)}${o.session.goalSeed.length > 100 ? '...' : ''}`);
        }
        if (o.incompleteTodoSummary) {
          for (const line of o.incompleteTodoSummary.split('\n').slice(0, 3)) {
            lines.push(`      ${line}`);
          }
        }
      }
      if (deadWithTodos.length > 20) {
        lines.push(`    ... and ${deadWithTodos.length - 20} more`);
      }
    }

    if (idleWithTodos.length > 0) {
      lines.push(`  Idle with incomplete todos (${idleWithTodos.length}):`);
      for (const o of idleWithTodos.slice(0, 10)) {
        lines.push(`    [${o.session.tool}] ${o.session.projectSlug} (idle ${formatAge(o.idleMinutes)})`);
        if (o.session.goalSeed) {
          lines.push(`      Goal: ${o.session.goalSeed.slice(0, 100)}${o.session.goalSeed.length > 100 ? '...' : ''}`);
        }
      }
    }

    if (noTodos.length > 0) {
      lines.push(`  No todo data (${noTodos.length}):`);
      for (const o of noTodos.slice(0, 10)) {
        lines.push(`    [${o.session.tool}] ${o.session.projectSlug} (${formatAge(o.idleMinutes)} ago)`);
        if (o.session.goalSeed) {
          lines.push(`      Goal: ${o.session.goalSeed.slice(0, 80)}${o.session.goalSeed.length > 80 ? '...' : ''}`);
        }
      }
      if (noTodos.length > 10) {
        lines.push(`    ... and ${noTodos.length - 10} more`);
      }
    }
    lines.push('');
  } else {
    lines.push('No orphaned loops detected in range.');
    lines.push('');
  }

  return lines.join('\n');
}

function formatAge(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 1440) return `${(minutes / 60).toFixed(1)}h`;
  return `${(minutes / 1440).toFixed(1)}d`;
}
