/**
 * SQLite schema definitions and database initialization.
 *
 * Tables:
 * - sessions: indexed session metadata
 * - todos: per-session todo items (latest snapshot)
 * - indexer_progress: per-file tracking for incremental indexing
 */

import Database from 'better-sqlite3';
import { getDbPath } from '../config.js';
import type { LoopsConfig } from '../types.js';

const SCHEMA_VERSION = 1;

const CREATE_TABLES = `
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    tool TEXT NOT NULL,
    project_path TEXT NOT NULL,
    project_slug TEXT NOT NULL,
    file_path TEXT NOT NULL,
    first_activity TEXT NOT NULL,
    last_activity TEXT NOT NULL,
    goal_seed TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    parse_warnings INTEGER NOT NULL DEFAULT 0,
    indexed_at TEXT NOT NULL,
    CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions(last_activity);
  CREATE INDEX IF NOT EXISTS idx_sessions_tool ON sessions(tool);
  CREATE INDEX IF NOT EXISTS idx_sessions_project_slug ON sessions(project_slug);

  CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL,
    active_form TEXT,
    priority TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    snapshot_timestamp TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_todos_session_id ON todos(session_id);
  CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status);

  CREATE TABLE IF NOT EXISTS indexer_progress (
    file_path TEXT PRIMARY KEY,
    tool TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    byte_offset INTEGER NOT NULL,
    last_mtime TEXT NOT NULL,
    last_indexed TEXT NOT NULL,
    session_id TEXT,
    CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
  );

  CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

/** Open or create the database, applying schema if needed. */
export function openDatabase(config?: LoopsConfig): Database.Database {
  const dbPath = getDbPath(config);
  const db = new Database(dbPath);

  // Performance pragmas
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('cache_size = -64000'); // 64MB cache

  // Check if schema needs initialization
  const hasSchema = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_meta'"
  ).get();

  if (!hasSchema) {
    db.exec(CREATE_TABLES);
    db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)').run(
      'schema_version',
      String(SCHEMA_VERSION),
    );
  }

  return db;
}

/** Upsert a session record. */
export function upsertSession(
  db: Database.Database,
  session: {
    sessionId: string;
    tool: string;
    projectPath: string;
    projectSlug: string;
    filePath: string;
    firstActivity: string;
    lastActivity: string;
    goalSeed: string | null;
    messageCount: number;
    parseWarnings: number;
  },
): void {
  const stmt = db.prepare(`
    INSERT INTO sessions (session_id, tool, project_path, project_slug, file_path,
                          first_activity, last_activity, goal_seed, message_count,
                          parse_warnings, indexed_at)
    VALUES (@sessionId, @tool, @projectPath, @projectSlug, @filePath,
            @firstActivity, @lastActivity, @goalSeed, @messageCount,
            @parseWarnings, @indexedAt)
    ON CONFLICT(session_id) DO UPDATE SET
      last_activity = @lastActivity,
      goal_seed = COALESCE(@goalSeed, sessions.goal_seed),
      message_count = @messageCount,
      parse_warnings = @parseWarnings,
      indexed_at = @indexedAt
  `);

  stmt.run({
    ...session,
    indexedAt: new Date().toISOString(),
  });
}

/** Replace all todos for a session (latest snapshot wins). */
export function replaceTodos(
  db: Database.Database,
  sessionId: string,
  todos: Array<{
    content: string;
    status: string;
    activeForm?: string;
    priority?: string;
    position: number;
  }>,
  snapshotTimestamp: string,
): void {
  const del = db.prepare('DELETE FROM todos WHERE session_id = ?');
  const ins = db.prepare(`
    INSERT INTO todos (session_id, content, status, active_form, priority, position, snapshot_timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const run = db.transaction(() => {
    del.run(sessionId);
    for (const todo of todos) {
      ins.run(
        sessionId,
        todo.content,
        todo.status,
        todo.activeForm ?? null,
        todo.priority ?? null,
        todo.position,
        snapshotTimestamp,
      );
    }
  });

  run();
}

/** Update indexer progress for a file. */
export function updateIndexerProgress(
  db: Database.Database,
  progress: {
    filePath: string;
    tool: string;
    fileSize: number;
    byteOffset: number;
    lastMtime: string;
    sessionId?: string;
  },
): void {
  db.prepare(`
    INSERT INTO indexer_progress (file_path, tool, file_size, byte_offset, last_mtime, last_indexed, session_id)
    VALUES (@filePath, @tool, @fileSize, @byteOffset, @lastMtime, @lastIndexed, @sessionId)
    ON CONFLICT(file_path) DO UPDATE SET
      file_size = @fileSize,
      byte_offset = @byteOffset,
      last_mtime = @lastMtime,
      last_indexed = @lastIndexed
  `).run({
    ...progress,
    sessionId: progress.sessionId ?? null,
    lastIndexed: new Date().toISOString(),
  });
}

/** Get indexer progress for a file. */
export function getIndexerProgress(
  db: Database.Database,
  filePath: string,
): { fileSize: number; byteOffset: number; lastMtime: string } | null {
  const row = db.prepare(
    'SELECT file_size, byte_offset, last_mtime FROM indexer_progress WHERE file_path = ?'
  ).get(filePath) as { file_size: number; byte_offset: number; last_mtime: string } | undefined;

  if (!row) return null;
  return {
    fileSize: row.file_size,
    byteOffset: row.byte_offset,
    lastMtime: row.last_mtime,
  };
}
