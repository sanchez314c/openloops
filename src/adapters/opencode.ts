/**
 * opencode session adapter.
 *
 * Discovery + liveness depth. opencode stores sessions in a SQLite database
 * at ~/.local/share/opencode/opencode.db with structured tables:
 *   - session: id, project_id, title, directory, time_created, time_updated
 *   - todo: session_id, content, status, priority, position
 *   - project: id, worktree, name
 *
 * Read-only access via better-sqlite3 (WAL mode handles concurrent reads).
 */

import Database from 'better-sqlite3';
import type { LoopsConfig } from '../types.js';
import type {
  SessionAdapter,
  DiscoveredSession,
  ParsedSession,
  IncrementalContext,
} from './types.js';
import { pathExists, statFileSync } from '../fs/readonly.js';
import { getStorePaths } from '../config.js';
import { join } from 'node:path';

interface OcSession {
  id: string;
  project_id: string;
  title: string;
  directory: string;
  model: string | null;
  time_created: number;
  time_updated: number;
}

interface OcTodo {
  session_id: string;
  content: string;
  status: string;
  priority: string;
  position: number;
  time_created: number;
  time_updated: number;
}

interface OcProject {
  id: string;
  worktree: string;
  name: string | null;
}

export class OpencodeAdapter implements SessionAdapter {
  readonly tool = 'opencode' as const;

  private getDbPath(config: LoopsConfig): string {
    const storePath = getStorePaths(config).opencode;
    return join(storePath, 'opencode.db');
  }

  private openDb(config: LoopsConfig): Database.Database | null {
    const dbPath = this.getDbPath(config);
    if (!pathExists(dbPath)) return null;

    try {
      const db = new Database(dbPath, { readonly: true });
      db.pragma('query_only = ON');
      return db;
    } catch {
      return null;
    }
  }

  async discover(config: LoopsConfig): Promise<DiscoveredSession[]> {
    const dbPath = this.getDbPath(config);
    const dbStat = statFileSync(dbPath);
    if (!dbStat) return [];

    const db = this.openDb(config);
    if (!db) return [];

    try {
      const sessions = db.prepare(`
        SELECT s.id, s.project_id, s.title, s.directory, s.model,
               s.time_created, s.time_updated
        FROM session s
        ORDER BY s.time_updated DESC
      `).all() as OcSession[];

      // Get project info for slug derivation
      const projects = new Map<string, OcProject>();
      const projRows = db.prepare('SELECT id, worktree, name FROM project').all() as OcProject[];
      for (const p of projRows) {
        projects.set(p.id, p);
      }

      return sessions.map(s => {
        const project = projects.get(s.project_id);
        const dir = s.directory || project?.worktree || '';
        const slug = project?.name || dir.replace(/\//g, '-').replace(/^-/, '') || s.project_id;

        return {
          sessionId: s.id,
          tool: 'opencode' as const,
          filePath: dbPath, // opencode uses a single DB
          projectPath: dir,
          projectSlug: slug,
          lastModified: new Date(s.time_updated).toISOString(),
          fileSize: dbStat.size,
        };
      });
    } finally {
      db.close();
    }
  }

  async parse(
    session: DiscoveredSession,
    config: LoopsConfig,
    _incremental?: IncrementalContext,
  ): Promise<ParsedSession | null> {
    const db = this.openDb(config);
    if (!db) return null;

    try {
      // Get session record
      const row = db.prepare(
        'SELECT id, title, directory, time_created, time_updated FROM session WHERE id = ?'
      ).get(session.sessionId) as OcSession | undefined;

      if (!row) return null;

      // Get todos for this session
      const todos = db.prepare(
        'SELECT content, status, priority, position, time_created, time_updated FROM todo WHERE session_id = ? ORDER BY position'
      ).all(session.sessionId) as OcTodo[];

      // Get message count (optional table)
      let messageCount = 0;
      if (this.tableExists(db, 'session_message')) {
        const msgCount = db.prepare(
          'SELECT COUNT(*) as cnt FROM session_message WHERE session_id = ?'
        ).get(session.sessionId) as { cnt: number } | undefined;
        messageCount = msgCount?.cnt ?? 0;
      }

      // Get first user input as goal seed (optional table)
      let goalSeed: string | null = null;
      if (this.tableExists(db, 'session_input')) {
        const firstInput = db.prepare(
          'SELECT prompt FROM session_input WHERE session_id = ? ORDER BY time_created ASC LIMIT 1'
        ).get(session.sessionId) as { prompt: string } | undefined;
        goalSeed = firstInput?.prompt
          ? firstInput.prompt.slice(0, config.goalSeedMaxLength)
          : (row.title || null);
      } else {
        goalSeed = row.title || null;
      }

      const firstActivity = new Date(row.time_created).toISOString();
      const lastActivity = new Date(row.time_updated).toISOString();

      return {
        discovery: session,
        goalSeed,
        latestTodos: todos.length > 0
          ? {
              todos: todos.map(t => ({
                content: t.content,
                status: t.status,
                priority: t.priority,
              })),
              timestamp: new Date(Math.max(...todos.map(t => t.time_updated))).toISOString(),
            }
          : null,
        messageCount,
        firstActivity,
        lastActivity,
        parseWarnings: 0,
      };
    } finally {
      db.close();
    }
  }

  private tableExists(db: Database.Database, tableName: string): boolean {
    const row = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
    ).get(tableName);
    return !!row;
  }

  isLive(session: DiscoveredSession, config: LoopsConfig): boolean {
    // For opencode, liveness is based on the session's time_updated from DB
    // rather than file mtime (single DB for all sessions)
    const lastMod = new Date(session.lastModified).getTime();
    const ageMinutes = (Date.now() - lastMod) / 60_000;
    return ageMinutes <= config.livenessThresholdMinutes;
  }

  getWatchPaths(config: LoopsConfig): string[] {
    const dbPath = this.getDbPath(config);
    return pathExists(dbPath) ? [dbPath] : [];
  }

  resolveActivityPath(_filePath: string): { tool: 'opencode'; sessionId: string } | null {
    // OpenCode uses a shared DB; cannot determine active session from file path alone.
    // The activity monitor falls back to querying the most recently active session.
    return null;
  }
}
