/**
 * SQLite schema definitions and database initialization.
 *
 * Tables:
 * - sessions: indexed session metadata (composite PK: tool + session_id)
 * - todos: per-session todo items (latest snapshot, scoped by tool)
 * - indexer_progress: per-file tracking for incremental indexing
 * - session_digests: cached LLM-ready digests for the analyzer
 * - analysis_results: persisted LLM analysis output
 */

import Database from 'better-sqlite3';
import { getDbPath } from '../config.js';
import type { LoopsConfig, LoopState, AgentTool, NudgeDecision, NudgeRecord, AnalysisResult, AnalysisRecord, StatusVerdict } from '../types.js';

const SCHEMA_VERSION = 6;

const CREATE_TABLES = `
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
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
    todo_snapshot_ts TEXT,
    PRIMARY KEY (tool, session_id),
    CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions(last_activity);
  CREATE INDEX IF NOT EXISTS idx_sessions_tool ON sessions(tool);
  CREATE INDEX IF NOT EXISTS idx_sessions_project_slug ON sessions(project_slug);

  CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL,
    active_form TEXT,
    priority TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    snapshot_timestamp TEXT NOT NULL,
    FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
    CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
  );

  CREATE INDEX IF NOT EXISTS idx_todos_session_tool ON todos(tool, session_id);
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

  CREATE TABLE IF NOT EXISTS loop_states (
    tool TEXT NOT NULL,
    session_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    updated_at TEXT NOT NULL,
    snooze_until TEXT,
    notes TEXT,
    PRIMARY KEY (tool, session_id),
    FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
    CONSTRAINT valid_state CHECK (state IN ('open', 'urgent', 'parked', 'snoozed', 'resolved', 'dismissed'))
  );

  CREATE TABLE IF NOT EXISTS nudge_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tool TEXT NOT NULL,
    session_id TEXT NOT NULL,
    fired_at TEXT NOT NULL,
    decision TEXT,
    decided_at TEXT,
    handoff_note TEXT,
    active_tool TEXT,
    active_session_id TEXT,
    FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
    CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode')),
    CONSTRAINT valid_decision CHECK (decision IS NULL OR decision IN ('park', 'switch', 'snooze', 'dismissed'))
  );

  CREATE INDEX IF NOT EXISTS idx_nudge_history_fired_at ON nudge_history(fired_at);
  CREATE INDEX IF NOT EXISTS idx_nudge_history_session ON nudge_history(tool, session_id);

  CREATE TABLE IF NOT EXISTS session_digests (
    tool TEXT NOT NULL,
    session_id TEXT NOT NULL,
    content_offset INTEGER NOT NULL DEFAULT 0,
    digest TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    PRIMARY KEY (tool, session_id),
    FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
    CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
  );

  CREATE TABLE IF NOT EXISTS analysis_results (
    tool TEXT NOT NULL,
    session_id TEXT NOT NULL,
    refined_goal TEXT NOT NULL,
    loop_title TEXT NOT NULL,
    status_verdict TEXT NOT NULL,
    confidence REAL NOT NULL,
    next_steps TEXT NOT NULL,
    tangent_summary TEXT NOT NULL,
    analyzed_at TEXT NOT NULL,
    analysis_failed INTEGER NOT NULL DEFAULT 0,
    failure_reason TEXT,
    PRIMARY KEY (tool, session_id),
    FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
    CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode')),
    CONSTRAINT valid_verdict CHECK (status_verdict IN ('open', 'resolved', 'abandoned', 'forked_into')),
    CONSTRAINT valid_confidence CHECK (confidence >= 0.0 AND confidence <= 1.0)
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

  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('cache_size = -64000');

  const hasSchema = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_meta'"
  ).get();

  if (!hasSchema) {
    db.exec(CREATE_TABLES);
    db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)').run(
      'schema_version',
      String(SCHEMA_VERSION),
    );
  } else {
    const versionRow = db.prepare(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'"
    ).get() as { value: string } | undefined;
    const rawVersion = versionRow?.value;
    const currentVersion = rawVersion != null ? Number(rawVersion) : 0;

    // Schema version guard: require positive safe integer
    if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) {
      db.close();
      throw new Error(`Invalid schema version: ${String(rawVersion)}`);
    }

    // Refuse to open databases from a future version this code does not understand
    if (currentVersion > SCHEMA_VERSION) {
      db.close();
      throw new Error(
        `Database schema version ${currentVersion} is newer than supported version ${SCHEMA_VERSION}. ` +
        'Upgrade OpenLoops to open this database.'
      );
    }

    if (currentVersion < SCHEMA_VERSION) {
      // Wrap migration DDL + meta bump in one transaction
      const migrate = db.transaction(() => {
        // v6 additive DDL — always needed when upgrading to v6
        const V6_TABLES = `
          CREATE TABLE IF NOT EXISTS session_digests (
            tool TEXT NOT NULL,
            session_id TEXT NOT NULL,
            content_offset INTEGER NOT NULL DEFAULT 0,
            digest TEXT NOT NULL,
            generated_at TEXT NOT NULL,
            PRIMARY KEY (tool, session_id),
            FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
            CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
          );
          CREATE TABLE IF NOT EXISTS analysis_results (
            tool TEXT NOT NULL,
            session_id TEXT NOT NULL,
            refined_goal TEXT NOT NULL,
            loop_title TEXT NOT NULL,
            status_verdict TEXT NOT NULL,
            confidence REAL NOT NULL,
            next_steps TEXT NOT NULL,
            tangent_summary TEXT NOT NULL,
            analyzed_at TEXT NOT NULL,
            analysis_failed INTEGER NOT NULL DEFAULT 0,
            failure_reason TEXT,
            PRIMARY KEY (tool, session_id),
            FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
            CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode')),
            CONSTRAINT valid_verdict CHECK (status_verdict IN ('open', 'resolved', 'abandoned', 'forked_into')),
            CONSTRAINT valid_confidence CHECK (confidence >= 0.0 AND confidence <= 1.0)
          );
        `;

        if (currentVersion >= 5) {
          // Additive migration from v5 to v6: add digest + analysis tables
          db.exec(V6_TABLES);
        } else if (currentVersion >= 4) {
          // Additive migration from v4 to v5+v6: add nudge columns + v6 tables
          db.exec(`
            ALTER TABLE nudge_history ADD COLUMN active_tool TEXT;
            ALTER TABLE nudge_history ADD COLUMN active_session_id TEXT;
          `);
          db.exec(V6_TABLES);
        } else if (currentVersion >= 3) {
          // Additive migration from v3 to v4+v5+v6: add nudge_history table with v5 columns + v6 tables
          db.exec(`
            CREATE TABLE IF NOT EXISTS nudge_history (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              tool TEXT NOT NULL,
              session_id TEXT NOT NULL,
              fired_at TEXT NOT NULL,
              decision TEXT,
              decided_at TEXT,
              handoff_note TEXT,
              active_tool TEXT,
              active_session_id TEXT,
              FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
              CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode')),
              CONSTRAINT valid_decision CHECK (decision IS NULL OR decision IN ('park', 'switch', 'snooze', 'dismissed'))
            );
            CREATE INDEX IF NOT EXISTS idx_nudge_history_fired_at ON nudge_history(fired_at);
            CREATE INDEX IF NOT EXISTS idx_nudge_history_session ON nudge_history(tool, session_id);
          `);
          db.exec(V6_TABLES);
        } else if (currentVersion >= 2) {
          // Additive migration from v2 to v3+v4+v5+v6: add loop_states, nudge_history (with v5 columns), + v6 tables
          db.exec(`
            CREATE TABLE IF NOT EXISTS loop_states (
              tool TEXT NOT NULL,
              session_id TEXT NOT NULL,
              state TEXT NOT NULL DEFAULT 'open',
              updated_at TEXT NOT NULL,
              snooze_until TEXT,
              notes TEXT,
              PRIMARY KEY (tool, session_id),
              FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
              CONSTRAINT valid_state CHECK (state IN ('open', 'urgent', 'parked', 'snoozed', 'resolved', 'dismissed'))
            );
            CREATE TABLE IF NOT EXISTS nudge_history (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              tool TEXT NOT NULL,
              session_id TEXT NOT NULL,
              fired_at TEXT NOT NULL,
              decision TEXT,
              decided_at TEXT,
              handoff_note TEXT,
              active_tool TEXT,
              active_session_id TEXT,
              FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE,
              CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode')),
              CONSTRAINT valid_decision CHECK (decision IS NULL OR decision IN ('park', 'switch', 'snooze', 'dismissed'))
            );
            CREATE INDEX IF NOT EXISTS idx_nudge_history_fired_at ON nudge_history(fired_at);
            CREATE INDEX IF NOT EXISTS idx_nudge_history_session ON nudge_history(tool, session_id);
          `);
          db.exec(V6_TABLES);
        } else {
          // Destructive migration from v0/v1: drop and recreate everything
          db.exec('DROP TABLE IF EXISTS analysis_results; DROP TABLE IF EXISTS session_digests; DROP TABLE IF EXISTS nudge_history; DROP TABLE IF EXISTS loop_states; DROP TABLE IF EXISTS todos; DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS indexer_progress;');
          db.exec(CREATE_TABLES);
        }
        db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
      });
      migrate();
    }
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
    isIncremental?: boolean;
  },
): void {
  const stmt = session.isIncremental
    ? db.prepare(`
        INSERT INTO sessions (session_id, tool, project_path, project_slug, file_path,
                              first_activity, last_activity, goal_seed, message_count,
                              parse_warnings, indexed_at)
        VALUES (@sessionId, @tool, @projectPath, @projectSlug, @filePath,
                @firstActivity, @lastActivity, @goalSeed, @messageCount,
                @parseWarnings, @indexedAt)
        ON CONFLICT(tool, session_id) DO UPDATE SET
          last_activity = @lastActivity,
          goal_seed = COALESCE(@goalSeed, sessions.goal_seed),
          message_count = sessions.message_count + @messageCount,
          parse_warnings = sessions.parse_warnings + @parseWarnings,
          indexed_at = @indexedAt
      `)
    : db.prepare(`
        INSERT INTO sessions (session_id, tool, project_path, project_slug, file_path,
                              first_activity, last_activity, goal_seed, message_count,
                              parse_warnings, indexed_at)
        VALUES (@sessionId, @tool, @projectPath, @projectSlug, @filePath,
                @firstActivity, @lastActivity, @goalSeed, @messageCount,
                @parseWarnings, @indexedAt)
        ON CONFLICT(tool, session_id) DO UPDATE SET
          last_activity = @lastActivity,
          goal_seed = COALESCE(@goalSeed, sessions.goal_seed),
          message_count = @messageCount,
          parse_warnings = @parseWarnings,
          indexed_at = @indexedAt
      `);
  stmt.run({ ...session, indexedAt: new Date().toISOString() });
}

/** Replace all todos for a session. Scoped by (tool, session_id).
 *  Also stamps todo_snapshot_ts on the sessions row to distinguish
 *  "explicitly empty snapshot" from "never had todo data". */
export function replaceTodos(
  db: Database.Database,
  sessionId: string,
  tool: string,
  todos: Array<{ content: string; status: string; activeForm?: string; priority?: string; position: number }>,
  snapshotTimestamp: string,
): void {
  const del = db.prepare('DELETE FROM todos WHERE session_id = ? AND tool = ?');
  const ins = db.prepare('INSERT INTO todos (session_id, tool, content, status, active_form, priority, position, snapshot_timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const stampTs = db.prepare('UPDATE sessions SET todo_snapshot_ts = ? WHERE session_id = ? AND tool = ?');
  const run = db.transaction(() => {
    del.run(sessionId, tool);
    for (const todo of todos) {
      ins.run(sessionId, tool, todo.content, todo.status, todo.activeForm ?? null, todo.priority ?? null, todo.position, snapshotTimestamp);
    }
    // Mark that this session has had todo data written (even if empty array).
    stampTs.run(snapshotTimestamp, sessionId, tool);
  });
  run();
}

/** Update indexer progress for a file. */
export function updateIndexerProgress(
  db: Database.Database,
  progress: { filePath: string; tool: string; fileSize: number; byteOffset: number; lastMtime: string; sessionId?: string },
): void {
  db.prepare(`
    INSERT INTO indexer_progress (file_path, tool, file_size, byte_offset, last_mtime, last_indexed, session_id)
    VALUES (@filePath, @tool, @fileSize, @byteOffset, @lastMtime, @lastIndexed, @sessionId)
    ON CONFLICT(file_path) DO UPDATE SET
      file_size = @fileSize, byte_offset = @byteOffset, last_mtime = @lastMtime, last_indexed = @lastIndexed
  `).run({ ...progress, sessionId: progress.sessionId ?? null, lastIndexed: new Date().toISOString() });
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
  return { fileSize: row.file_size, byteOffset: row.byte_offset, lastMtime: row.last_mtime };
}

// ---------------------------------------------------------------------------
// Loop state CRUD
// ---------------------------------------------------------------------------

interface LoopStateRow {
  tool: string;
  session_id: string;
  state: string;
  updated_at: string;
  snooze_until: string | null;
  notes: string | null;
}

/** Normalize snooze expiry: if snoozed with a past deadline, treat as open. */
function rowToLoopState(row: LoopStateRow): LoopState {
  let state = row.state as LoopState['state'];
  let snoozeUntil = row.snooze_until;

  // Expired snooze normalization: if snoozed with a past snooze_until, flip to open
  if (state === 'snoozed' && snoozeUntil != null) {
    const expiryMs = Date.parse(snoozeUntil);
    if (!isNaN(expiryMs) && expiryMs <= Date.now()) {
      state = 'open';
      snoozeUntil = null;
    }
  }

  return {
    tool: row.tool as AgentTool,
    sessionId: row.session_id,
    state,
    updatedAt: row.updated_at,
    snoozeUntil,
    notes: row.notes,
  };
}

/** Get the triage state for a single session. Returns null if no state set. */
export function getLoopState(
  db: Database.Database,
  tool: string,
  sessionId: string,
): LoopState | null {
  const row = db.prepare(
    'SELECT tool, session_id, state, updated_at, snooze_until, notes FROM loop_states WHERE tool = ? AND session_id = ?'
  ).get(tool, sessionId) as LoopStateRow | undefined;
  if (!row) return null;
  return rowToLoopState(row);
}

/** Set (upsert) the triage state for a session. */
export function setLoopState(
  db: Database.Database,
  tool: string,
  sessionId: string,
  state: string,
  snoozeUntil?: string,
  notes?: string,
): void {
  db.prepare(`
    INSERT INTO loop_states (tool, session_id, state, updated_at, snooze_until, notes)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(tool, session_id) DO UPDATE SET
      state = excluded.state,
      updated_at = excluded.updated_at,
      snooze_until = excluded.snooze_until,
      notes = excluded.notes
  `).run(tool, sessionId, state, new Date().toISOString(), snoozeUntil ?? null, notes ?? null);
}

/** Get all loop states, optionally filtered by state values. */
export function getLoopStates(
  db: Database.Database,
  states?: string[],
): LoopState[] {
  if (states && states.length > 0) {
    const placeholders = states.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT tool, session_id, state, updated_at, snooze_until, notes FROM loop_states WHERE state IN (${placeholders}) ORDER BY updated_at DESC`
    ).all(...states) as LoopStateRow[];
    return rows.map(rowToLoopState);
  }
  const rows = db.prepare(
    'SELECT tool, session_id, state, updated_at, snooze_until, notes FROM loop_states ORDER BY updated_at DESC'
  ).all() as LoopStateRow[];
  return rows.map(rowToLoopState);
}

/** Get loop states for multiple sessions in bulk. Returns Map keyed by "tool:sessionId". */
export function getLoopStatesBulk(
  db: Database.Database,
  keys: Array<{ tool: string; sessionId: string }>,
): Map<string, LoopState> {
  const result = new Map<string, LoopState>();
  if (keys.length === 0) return result;

  // Batch by 500 to avoid SQLite variable limits
  const batchSize = 500;
  for (let i = 0; i < keys.length; i += batchSize) {
    const batch = keys.slice(i, i + batchSize);
    // Build OR-pairs for composite key lookup
    const conditions = batch.map(() => '(tool = ? AND session_id = ?)').join(' OR ');
    const params: string[] = [];
    for (const key of batch) {
      params.push(key.tool, key.sessionId);
    }
    const rows = db.prepare(
      `SELECT tool, session_id, state, updated_at, snooze_until, notes FROM loop_states WHERE ${conditions}`
    ).all(...params) as LoopStateRow[];
    for (const row of rows) {
      result.set(`${row.tool}:${row.session_id}`, rowToLoopState(row));
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Nudge history CRUD
// ---------------------------------------------------------------------------

interface NudgeHistoryRow {
  id: number;
  tool: string;
  session_id: string;
  fired_at: string;
  decision: string | null;
  decided_at: string | null;
  handoff_note: string | null;
}

function rowToNudgeRecord(row: NudgeHistoryRow): NudgeRecord {
  return {
    id: row.id,
    tool: row.tool as AgentTool,
    sessionId: row.session_id,
    firedAt: row.fired_at,
    decision: row.decision as NudgeDecision | null,
    decidedAt: row.decided_at,
    handoffNote: row.handoff_note,
  };
}

/** Record a fired nudge. Returns the row ID. */
export function insertNudge(
  db: Database.Database,
  tool: string,
  sessionId: string,
  activeTool?: string,
  activeSessionId?: string,
): number {
  const result = db.prepare(
    'INSERT INTO nudge_history (tool, session_id, fired_at, active_tool, active_session_id) VALUES (?, ?, ?, ?, ?)'
  ).run(tool, sessionId, new Date().toISOString(), activeTool ?? null, activeSessionId ?? null);
  return Number(result.lastInsertRowid);
}

/** Record the user's decision on a nudge. Only resolves if not already decided (prevents double-resolve).
 *  Returns the number of rows changed (0 if already resolved, 1 if newly resolved). */
export function resolveNudge(
  db: Database.Database,
  nudgeId: number,
  decision: NudgeDecision,
  handoffNote?: string,
): number {
  const result = db.prepare(
    'UPDATE nudge_history SET decision = ?, decided_at = ?, handoff_note = ? WHERE id = ? AND decision IS NULL'
  ).run(decision, new Date().toISOString(), handoffNote ?? null, nudgeId);
  return result.changes;
}

/** Get the most recent nudge for a session. Uses id DESC for deterministic ordering
 *  when multiple nudges share the same fired_at timestamp. */
export function getLastNudgeForSession(
  db: Database.Database,
  tool: string,
  sessionId: string,
): NudgeRecord | null {
  const row = db.prepare(
    'SELECT id, tool, session_id, fired_at, decision, decided_at, handoff_note FROM nudge_history WHERE tool = ? AND session_id = ? ORDER BY id DESC LIMIT 1'
  ).get(tool, sessionId) as NudgeHistoryRow | undefined;
  if (!row) return null;
  return rowToNudgeRecord(row);
}

/** Get the most recent nudge globally (any session). Uses id DESC for deterministic ordering. */
export function getLastNudgeGlobal(
  db: Database.Database,
): NudgeRecord | null {
  const row = db.prepare(
    'SELECT id, tool, session_id, fired_at, decision, decided_at, handoff_note FROM nudge_history ORDER BY id DESC LIMIT 1'
  ).get() as NudgeHistoryRow | undefined;
  if (!row) return null;
  return rowToNudgeRecord(row);
}

/** Get all nudge history, newest first. Optional limit. */
export function getNudgeHistory(
  db: Database.Database,
  limit = 100,
): NudgeRecord[] {
  const rows = db.prepare(
    'SELECT id, tool, session_id, fired_at, decision, decided_at, handoff_note FROM nudge_history ORDER BY fired_at DESC, id DESC LIMIT ?'
  ).all(limit) as NudgeHistoryRow[];
  return rows.map(rowToNudgeRecord);
}

/** Get count of unresolved (pending) nudges fired within the last maxAgeMinutes. */
export function getPendingNudgeCount(db: Database.Database, maxAgeMinutes = 60): number {
  const cutoff = new Date(Date.now() - maxAgeMinutes * 60_000).toISOString();
  const row = db.prepare(
    'SELECT COUNT(*) as cnt FROM nudge_history WHERE decision IS NULL AND fired_at > ?'
  ).get(cutoff) as { cnt: number };
  return row.cnt;
}

// ---------------------------------------------------------------------------
// Session digest CRUD
// ---------------------------------------------------------------------------

/** Upsert a session digest. */
export function upsertDigest(
  db: Database.Database,
  tool: string,
  sessionId: string,
  contentOffset: number,
  digest: string,
): void {
  db.prepare(`
    INSERT INTO session_digests (tool, session_id, content_offset, digest, generated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(tool, session_id) DO UPDATE SET
      content_offset = excluded.content_offset,
      digest = excluded.digest,
      generated_at = excluded.generated_at
  `).run(tool, sessionId, contentOffset, digest, new Date().toISOString());
}

/** Get the cached digest for a session. Returns null if none exists. */
export function getDigest(
  db: Database.Database,
  tool: string,
  sessionId: string,
): { contentOffset: number; digest: string; generatedAt: string } | null {
  const row = db.prepare(
    'SELECT content_offset, digest, generated_at FROM session_digests WHERE tool = ? AND session_id = ?'
  ).get(tool, sessionId) as { content_offset: number; digest: string; generated_at: string } | undefined;
  if (!row) return null;
  return { contentOffset: row.content_offset, digest: row.digest, generatedAt: row.generated_at };
}

// ---------------------------------------------------------------------------
// Analysis result CRUD
// ---------------------------------------------------------------------------

const VALID_VERDICTS: ReadonlySet<string> = new Set(['open', 'resolved', 'abandoned', 'forked_into']);

/** Upsert a successful analysis result. Validates shape before persisting. */
export function upsertAnalysis(
  db: Database.Database,
  tool: string,
  sessionId: string,
  result: AnalysisResult,
): void {
  // Shape validation
  if (!result.refined_goal || typeof result.refined_goal !== 'string') {
    throw new Error('AnalysisResult: refined_goal must be a non-empty string');
  }
  if (!result.loop_title || typeof result.loop_title !== 'string') {
    throw new Error('AnalysisResult: loop_title must be a non-empty string');
  }
  if (!VALID_VERDICTS.has(result.status_verdict)) {
    throw new Error(`AnalysisResult: invalid status_verdict "${result.status_verdict}"`);
  }
  if (typeof result.confidence !== 'number' || result.confidence < 0 || result.confidence > 1) {
    throw new Error(`AnalysisResult: confidence must be 0.0-1.0, got ${String(result.confidence)}`);
  }
  if (!Array.isArray(result.next_steps)) {
    throw new Error('AnalysisResult: next_steps must be an array');
  }
  if (typeof result.tangent_summary !== 'string') {
    throw new Error('AnalysisResult: tangent_summary must be a string');
  }

  db.prepare(`
    INSERT INTO analysis_results (tool, session_id, refined_goal, loop_title, status_verdict,
                                  confidence, next_steps, tangent_summary, analyzed_at,
                                  analysis_failed, failure_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
    ON CONFLICT(tool, session_id) DO UPDATE SET
      refined_goal = excluded.refined_goal,
      loop_title = excluded.loop_title,
      status_verdict = excluded.status_verdict,
      confidence = excluded.confidence,
      next_steps = excluded.next_steps,
      tangent_summary = excluded.tangent_summary,
      analyzed_at = excluded.analyzed_at,
      analysis_failed = 0,
      failure_reason = NULL
  `).run(
    tool,
    sessionId,
    result.refined_goal,
    result.loop_title,
    result.status_verdict,
    result.confidence,
    JSON.stringify(result.next_steps),
    result.tangent_summary,
    new Date().toISOString(),
  );
}

/** Mark a session analysis as failed. */
export function markAnalysisFailed(
  db: Database.Database,
  tool: string,
  sessionId: string,
  reason: string,
): void {
  db.prepare(`
    INSERT INTO analysis_results (tool, session_id, refined_goal, loop_title, status_verdict,
                                  confidence, next_steps, tangent_summary, analyzed_at,
                                  analysis_failed, failure_reason)
    VALUES (?, ?, '', '', 'open', 0.0, '[]', '', ?, 1, ?)
    ON CONFLICT(tool, session_id) DO UPDATE SET
      analysis_failed = 1,
      failure_reason = excluded.failure_reason,
      analyzed_at = excluded.analyzed_at
  `).run(tool, sessionId, new Date().toISOString(), reason);
}

interface AnalysisResultRow {
  tool: string;
  session_id: string;
  refined_goal: string;
  loop_title: string;
  status_verdict: string;
  confidence: number;
  next_steps: string;
  tangent_summary: string;
  analyzed_at: string;
  analysis_failed: number;
  failure_reason: string | null;
}

function rowToAnalysisRecord(row: AnalysisResultRow): AnalysisRecord {
  let nextSteps: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.next_steps);
    if (Array.isArray(parsed)) {
      nextSteps = parsed.filter((s): s is string => typeof s === 'string');
    }
  } catch {
    // Corrupted JSON — treat as empty
  }

  return {
    tool: row.tool as AgentTool,
    sessionId: row.session_id,
    refinedGoal: row.refined_goal,
    loopTitle: row.loop_title,
    statusVerdict: row.status_verdict as StatusVerdict,
    confidence: row.confidence,
    nextSteps: nextSteps,
    tangentSummary: row.tangent_summary,
    analyzedAt: row.analyzed_at,
    analysisFailed: row.analysis_failed === 1,
    failureReason: row.failure_reason,
  };
}

/** Get a single analysis result. Returns null if none exists. */
export function getAnalysis(
  db: Database.Database,
  tool: string,
  sessionId: string,
): AnalysisRecord | null {
  const row = db.prepare(
    'SELECT tool, session_id, refined_goal, loop_title, status_verdict, confidence, next_steps, tangent_summary, analyzed_at, analysis_failed, failure_reason FROM analysis_results WHERE tool = ? AND session_id = ?'
  ).get(tool, sessionId) as AnalysisResultRow | undefined;
  if (!row) return null;
  return rowToAnalysisRecord(row);
}

/** Get analysis results in bulk. Returns Map keyed by "tool:sessionId". */
export function getAnalysesBulk(
  db: Database.Database,
  keys: Array<{ tool: string; sessionId: string }>,
): Map<string, AnalysisRecord> {
  const result = new Map<string, AnalysisRecord>();
  if (keys.length === 0) return result;

  const batchSize = 500;
  for (let i = 0; i < keys.length; i += batchSize) {
    const batch = keys.slice(i, i + batchSize);
    const conditions = batch.map(() => '(tool = ? AND session_id = ?)').join(' OR ');
    const params: string[] = [];
    for (const key of batch) {
      params.push(key.tool, key.sessionId);
    }
    const rows = db.prepare(
      `SELECT tool, session_id, refined_goal, loop_title, status_verdict, confidence, next_steps, tangent_summary, analyzed_at, analysis_failed, failure_reason FROM analysis_results WHERE ${conditions}`
    ).all(...params) as AnalysisResultRow[];
    for (const row of rows) {
      result.set(`${row.tool}:${row.session_id}`, rowToAnalysisRecord(row));
    }
  }
  return result;
}

/** Get sessions that have no analysis_results row yet. */
export function getUnanalyzedSessions(
  db: Database.Database,
  limit = 50,
): Array<{ tool: AgentTool; sessionId: string; filePath: string; projectSlug: string; goalSeed: string | null }> {
  const rows = db.prepare(`
    SELECT s.tool, s.session_id, s.file_path, s.project_slug, s.goal_seed
    FROM sessions s
    LEFT JOIN analysis_results ar ON s.tool = ar.tool AND s.session_id = ar.session_id
    WHERE ar.tool IS NULL
    ORDER BY s.last_activity DESC
    LIMIT ?
  `).all(limit) as Array<{ tool: string; session_id: string; file_path: string; project_slug: string; goal_seed: string | null }>;
  return rows.map(r => ({
    tool: r.tool as AgentTool,
    sessionId: r.session_id,
    filePath: r.file_path,
    projectSlug: r.project_slug,
    goalSeed: r.goal_seed,
  }));
}

/** Get sessions where the digest is stale (content_offset != indexer_progress byte_offset). */
export function getStaleAnalyses(
  db: Database.Database,
  limit = 50,
): Array<{ tool: AgentTool; sessionId: string; filePath: string; projectSlug: string; goalSeed: string | null; digestOffset: number; indexerOffset: number }> {
  const rows = db.prepare(`
    SELECT s.tool, s.session_id, s.file_path, s.project_slug, s.goal_seed,
           sd.content_offset AS digest_offset, ip.byte_offset AS indexer_offset
    FROM sessions s
    INNER JOIN session_digests sd ON s.tool = sd.tool AND s.session_id = sd.session_id
    INNER JOIN indexer_progress ip ON s.file_path = ip.file_path
    INNER JOIN analysis_results ar ON s.tool = ar.tool AND s.session_id = ar.session_id
    WHERE sd.content_offset != ip.byte_offset
    ORDER BY s.last_activity DESC
    LIMIT ?
  `).all(limit) as Array<{ tool: string; session_id: string; file_path: string; project_slug: string; goal_seed: string | null; digest_offset: number; indexer_offset: number }>;
  return rows.map(r => ({
    tool: r.tool as AgentTool,
    sessionId: r.session_id,
    filePath: r.file_path,
    projectSlug: r.project_slug,
    goalSeed: r.goal_seed,
    digestOffset: r.digest_offset,
    indexerOffset: r.indexer_offset,
  }));
}

/** Get aggregate analysis counts. */
export function getAnalyzerCounts(
  db: Database.Database,
): { analyzed: number; pending: number; failed: number } {
  const totalRow = db.prepare('SELECT COUNT(*) as cnt FROM sessions').get() as { cnt: number };
  const analyzedRow = db.prepare('SELECT COUNT(*) as cnt FROM analysis_results WHERE analysis_failed = 0').get() as { cnt: number };
  const failedRow = db.prepare('SELECT COUNT(*) as cnt FROM analysis_results WHERE analysis_failed = 1').get() as { cnt: number };
  return {
    analyzed: analyzedRow.cnt,
    pending: totalRow.cnt - analyzedRow.cnt - failedRow.cnt,
    failed: failedRow.cnt,
  };
}
