/**
 * Phase 4 schema migration tests — v6 tables (session_digests, analysis_results),
 * migration paths from all prior versions, and analyzer CRUD operations.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type DatabaseType from 'better-sqlite3';
import {
  openDatabase,
  upsertSession,
  upsertDigest,
  getDigest,
  upsertAnalysis,
  getAnalysis,
  getAnalysesBulk,
  markAnalysisFailed,
  getUnanalyzedSessions,
  getStaleAnalyses,
  getAnalyzerCounts,
  updateIndexerProgress,
} from '../../src/engine/schema.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig, AnalysisResult } from '../../src/types.js';

let tmpDir: string;
let db: DatabaseType.Database;
let config: LoopsConfig;

function insertTestSession(tool: string, sessionId: string, filePath?: string): void {
  upsertSession(db, {
    sessionId,
    tool,
    projectPath: '/test',
    projectSlug: 'test',
    filePath: filePath ?? `/test/${sessionId}.jsonl`,
    firstActivity: '2026-07-17T08:00:00.000Z',
    lastActivity: '2026-07-17T09:00:00.000Z',
    goalSeed: 'Test goal',
    messageCount: 10,
    parseWarnings: 0,
  });
}

function makeValidResult(overrides?: Partial<AnalysisResult>): AnalysisResult {
  return {
    refined_goal: 'Build the authentication module',
    loop_title: 'Auth Module Build',
    status_verdict: 'open',
    confidence: 0.85,
    next_steps: ['Implement login endpoint', 'Add JWT validation'],
    tangent_summary: '',
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-p4-schema-'));
  config = { ...DEFAULT_CONFIG, dbPath: join(tmpDir, 'test.db') };
  db = openDatabase(config);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fresh install -- v6 tables exist
// ---------------------------------------------------------------------------
describe('fresh install gets v6', () => {
  it('creates session_digests table', () => {
    const table = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='session_digests'"
    ).get() as { name: string } | undefined;
    expect(table).toBeDefined();
    expect(table!.name).toBe('session_digests');
  });

  it('creates analysis_results table', () => {
    const table = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='analysis_results'"
    ).get() as { name: string } | undefined;
    expect(table).toBeDefined();
    expect(table!.name).toBe('analysis_results');
  });

  it('stores schema version 6', () => {
    const row = db.prepare(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'"
    ).get() as { value: string };
    expect(row.value).toBe('6');
  });
});

// ---------------------------------------------------------------------------
// Migration paths
// ---------------------------------------------------------------------------
describe('schema migration paths', () => {
  /** Helper: create a pre-v6 database with specific version and tables. */
  function createV5Db(path: string): void {
    const d = new Database(path);
    d.pragma('journal_mode = WAL');
    d.pragma('foreign_keys = ON');
    d.exec(`
      CREATE TABLE sessions (
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        project_path TEXT NOT NULL, project_slug TEXT NOT NULL,
        file_path TEXT NOT NULL, first_activity TEXT NOT NULL,
        last_activity TEXT NOT NULL, goal_seed TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        parse_warnings INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL, todo_snapshot_ts TEXT,
        PRIMARY KEY (tool, session_id),
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        content TEXT NOT NULL, status TEXT NOT NULL,
        active_form TEXT, priority TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        snapshot_timestamp TEXT NOT NULL,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE indexer_progress (
        file_path TEXT PRIMARY KEY, tool TEXT NOT NULL,
        file_size INTEGER NOT NULL, byte_offset INTEGER NOT NULL,
        last_mtime TEXT NOT NULL, last_indexed TEXT NOT NULL,
        session_id TEXT
      );
      CREATE TABLE loop_states (
        tool TEXT NOT NULL, session_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', updated_at TEXT NOT NULL,
        snooze_until TEXT, notes TEXT,
        PRIMARY KEY (tool, session_id),
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE nudge_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tool TEXT NOT NULL, session_id TEXT NOT NULL,
        fired_at TEXT NOT NULL, decision TEXT,
        decided_at TEXT, handoff_note TEXT,
        active_tool TEXT, active_session_id TEXT,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    d.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '5')").run();
    d.prepare(`
      INSERT INTO sessions VALUES ('s1', 'claude', '/test', 'test', '/test/s1.jsonl',
        '2026-07-17T08:00:00.000Z', '2026-07-17T09:00:00.000Z', 'Preserved goal', 42, 0,
        '2026-07-17T09:00:00.000Z', NULL)
    `).run();
    d.close();
  }

  it('v5 -> v6 migration adds digest and analysis tables', () => {
    const dbPath = join(tmpDir, 'v5.db');
    createV5Db(dbPath);

    const migrated = openDatabase({ ...DEFAULT_CONFIG, dbPath });
    const ver = migrated.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(ver.value).toBe('6');

    const tables = migrated.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_digests', 'analysis_results') ORDER BY name"
    ).all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual(['analysis_results', 'session_digests']);

    // Existing data preserved
    const session = migrated.prepare('SELECT goal_seed FROM sessions WHERE session_id = ?').get('s1') as { goal_seed: string };
    expect(session.goal_seed).toBe('Preserved goal');

    migrated.close();
  });

  it('v4 -> v6 migration adds nudge columns and v6 tables', () => {
    const dbPath = join(tmpDir, 'v4.db');
    const d = new Database(dbPath);
    d.pragma('journal_mode = WAL');
    d.pragma('foreign_keys = ON');
    d.exec(`
      CREATE TABLE sessions (
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        project_path TEXT NOT NULL, project_slug TEXT NOT NULL,
        file_path TEXT NOT NULL, first_activity TEXT NOT NULL,
        last_activity TEXT NOT NULL, goal_seed TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        parse_warnings INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL, todo_snapshot_ts TEXT,
        PRIMARY KEY (tool, session_id),
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        content TEXT NOT NULL, status TEXT NOT NULL,
        active_form TEXT, priority TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        snapshot_timestamp TEXT NOT NULL,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE indexer_progress (
        file_path TEXT PRIMARY KEY, tool TEXT NOT NULL,
        file_size INTEGER NOT NULL, byte_offset INTEGER NOT NULL,
        last_mtime TEXT NOT NULL, last_indexed TEXT NOT NULL,
        session_id TEXT
      );
      CREATE TABLE loop_states (
        tool TEXT NOT NULL, session_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', updated_at TEXT NOT NULL,
        snooze_until TEXT, notes TEXT,
        PRIMARY KEY (tool, session_id),
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE nudge_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tool TEXT NOT NULL, session_id TEXT NOT NULL,
        fired_at TEXT NOT NULL, decision TEXT,
        decided_at TEXT, handoff_note TEXT,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    d.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '4')").run();
    d.prepare(`
      INSERT INTO sessions VALUES ('s1', 'claude', '/test', 'test', '/test/s1.jsonl',
        '2026-07-17T08:00:00.000Z', '2026-07-17T09:00:00.000Z', 'v4 goal', 10, 0,
        '2026-07-17T09:00:00.000Z', NULL)
    `).run();
    d.close();

    const migrated = openDatabase({ ...DEFAULT_CONFIG, dbPath });
    const ver = migrated.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(ver.value).toBe('6');

    // v6 tables exist
    const tables = migrated.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_digests', 'analysis_results') ORDER BY name"
    ).all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual(['analysis_results', 'session_digests']);

    // nudge_history now has active_tool and active_session_id columns
    const cols = migrated.prepare("PRAGMA table_info(nudge_history)").all() as Array<{ name: string }>;
    const colNames = cols.map(c => c.name);
    expect(colNames).toContain('active_tool');
    expect(colNames).toContain('active_session_id');

    migrated.close();
  });

  it('v3 -> v6 migration adds nudge_history with v5 columns and v6 tables', () => {
    const dbPath = join(tmpDir, 'v3.db');
    const d = new Database(dbPath);
    d.pragma('journal_mode = WAL');
    d.pragma('foreign_keys = ON');
    d.exec(`
      CREATE TABLE sessions (
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        project_path TEXT NOT NULL, project_slug TEXT NOT NULL,
        file_path TEXT NOT NULL, first_activity TEXT NOT NULL,
        last_activity TEXT NOT NULL, goal_seed TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        parse_warnings INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL, todo_snapshot_ts TEXT,
        PRIMARY KEY (tool, session_id),
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        content TEXT NOT NULL, status TEXT NOT NULL,
        active_form TEXT, priority TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        snapshot_timestamp TEXT NOT NULL,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE indexer_progress (
        file_path TEXT PRIMARY KEY, tool TEXT NOT NULL,
        file_size INTEGER NOT NULL, byte_offset INTEGER NOT NULL,
        last_mtime TEXT NOT NULL, last_indexed TEXT NOT NULL,
        session_id TEXT
      );
      CREATE TABLE loop_states (
        tool TEXT NOT NULL, session_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', updated_at TEXT NOT NULL,
        snooze_until TEXT, notes TEXT,
        PRIMARY KEY (tool, session_id),
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    d.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3')").run();
    d.close();

    const migrated = openDatabase({ ...DEFAULT_CONFIG, dbPath });
    const ver = migrated.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(ver.value).toBe('6');

    // nudge_history exists with active_tool columns
    const cols = migrated.prepare("PRAGMA table_info(nudge_history)").all() as Array<{ name: string }>;
    expect(cols.map(c => c.name)).toContain('active_tool');

    // v6 tables exist
    const tables = migrated.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_digests', 'analysis_results') ORDER BY name"
    ).all() as Array<{ name: string }>;
    expect(tables.map(t => t.name)).toEqual(['analysis_results', 'session_digests']);

    migrated.close();
  });

  it('v2 -> v6 migration adds loop_states, nudge_history, and v6 tables', () => {
    const dbPath = join(tmpDir, 'v2.db');
    const d = new Database(dbPath);
    d.pragma('journal_mode = WAL');
    d.pragma('foreign_keys = ON');
    d.exec(`
      CREATE TABLE sessions (
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        project_path TEXT NOT NULL, project_slug TEXT NOT NULL,
        file_path TEXT NOT NULL, first_activity TEXT NOT NULL,
        last_activity TEXT NOT NULL, goal_seed TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        parse_warnings INTEGER NOT NULL DEFAULT 0,
        indexed_at TEXT NOT NULL, todo_snapshot_ts TEXT,
        PRIMARY KEY (tool, session_id),
        CONSTRAINT valid_tool CHECK (tool IN ('claude', 'codex', 'opencode'))
      );
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL, tool TEXT NOT NULL,
        content TEXT NOT NULL, status TEXT NOT NULL,
        active_form TEXT, priority TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        snapshot_timestamp TEXT NOT NULL,
        FOREIGN KEY (tool, session_id) REFERENCES sessions(tool, session_id) ON DELETE CASCADE
      );
      CREATE TABLE indexer_progress (
        file_path TEXT PRIMARY KEY, tool TEXT NOT NULL,
        file_size INTEGER NOT NULL, byte_offset INTEGER NOT NULL,
        last_mtime TEXT NOT NULL, last_indexed TEXT NOT NULL,
        session_id TEXT
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    d.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', '2')").run();
    d.close();

    const migrated = openDatabase({ ...DEFAULT_CONFIG, dbPath });
    const ver = migrated.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(ver.value).toBe('6');

    const allTables = migrated.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('loop_states', 'nudge_history', 'session_digests', 'analysis_results') ORDER BY name"
    ).all() as Array<{ name: string }>;
    expect(allTables.map(t => t.name)).toEqual([
      'analysis_results', 'loop_states', 'nudge_history', 'session_digests',
    ]);

    migrated.close();
  });
});

// ---------------------------------------------------------------------------
// Digest CRUD
// ---------------------------------------------------------------------------
describe('digest CRUD', () => {
  it('upsertDigest inserts new digest', () => {
    insertTestSession('claude', 's1');
    upsertDigest(db, 'claude', 's1', 1024, '{"test":"digest"}');

    const d = getDigest(db, 'claude', 's1');
    expect(d).not.toBeNull();
    expect(d!.contentOffset).toBe(1024);
    expect(d!.digest).toBe('{"test":"digest"}');
    expect(d!.generatedAt).toBeTruthy();
  });

  it('getDigest returns null for nonexistent session', () => {
    expect(getDigest(db, 'claude', 'nonexistent')).toBeNull();
  });

  it('upsertDigest updates on conflict', () => {
    insertTestSession('claude', 's1');
    upsertDigest(db, 'claude', 's1', 500, '{"v":1}');
    upsertDigest(db, 'claude', 's1', 2000, '{"v":2}');

    const d = getDigest(db, 'claude', 's1');
    expect(d!.contentOffset).toBe(2000);
    expect(d!.digest).toBe('{"v":2}');
  });

  it('digests are scoped by (tool, session_id)', () => {
    insertTestSession('claude', 's1');
    insertTestSession('codex', 's1');
    upsertDigest(db, 'claude', 's1', 100, 'claude-digest');
    upsertDigest(db, 'codex', 's1', 200, 'codex-digest');

    expect(getDigest(db, 'claude', 's1')!.digest).toBe('claude-digest');
    expect(getDigest(db, 'codex', 's1')!.digest).toBe('codex-digest');
  });
});

// ---------------------------------------------------------------------------
// Analysis CRUD
// ---------------------------------------------------------------------------
describe('analysis CRUD', () => {
  it('upsertAnalysis stores and retrieves a valid result', () => {
    insertTestSession('claude', 's1');
    const result = makeValidResult();
    upsertAnalysis(db, 'claude', 's1', result);

    const record = getAnalysis(db, 'claude', 's1');
    expect(record).not.toBeNull();
    expect(record!.refinedGoal).toBe('Build the authentication module');
    expect(record!.loopTitle).toBe('Auth Module Build');
    expect(record!.statusVerdict).toBe('open');
    expect(record!.confidence).toBe(0.85);
    expect(record!.nextSteps).toEqual(['Implement login endpoint', 'Add JWT validation']);
    expect(record!.tangentSummary).toBe('');
    expect(record!.analysisFailed).toBe(false);
    expect(record!.failureReason).toBeNull();
  });

  it('getAnalysis returns null for nonexistent', () => {
    expect(getAnalysis(db, 'claude', 'nope')).toBeNull();
  });

  it('upsertAnalysis updates on conflict', () => {
    insertTestSession('claude', 's1');
    upsertAnalysis(db, 'claude', 's1', makeValidResult());
    upsertAnalysis(db, 'claude', 's1', makeValidResult({ status_verdict: 'resolved', confidence: 0.95 }));

    const record = getAnalysis(db, 'claude', 's1');
    expect(record!.statusVerdict).toBe('resolved');
    expect(record!.confidence).toBe(0.95);
  });

  it('upsertAnalysis rejects invalid verdict', () => {
    insertTestSession('claude', 's1');
    expect(() => {
      upsertAnalysis(db, 'claude', 's1', makeValidResult({ status_verdict: 'bogus' as any }));
    }).toThrow('invalid status_verdict');
  });

  it('upsertAnalysis rejects confidence > 1', () => {
    insertTestSession('claude', 's1');
    expect(() => {
      upsertAnalysis(db, 'claude', 's1', makeValidResult({ confidence: 1.5 }));
    }).toThrow('confidence must be 0.0-1.0');
  });

  it('upsertAnalysis rejects confidence < 0', () => {
    insertTestSession('claude', 's1');
    expect(() => {
      upsertAnalysis(db, 'claude', 's1', makeValidResult({ confidence: -0.1 }));
    }).toThrow('confidence must be 0.0-1.0');
  });

  it('upsertAnalysis rejects empty refined_goal', () => {
    insertTestSession('claude', 's1');
    expect(() => {
      upsertAnalysis(db, 'claude', 's1', makeValidResult({ refined_goal: '' }));
    }).toThrow('refined_goal must be a non-empty string');
  });

  it('upsertAnalysis rejects non-array next_steps', () => {
    insertTestSession('claude', 's1');
    expect(() => {
      upsertAnalysis(db, 'claude', 's1', makeValidResult({ next_steps: 'not-array' as any }));
    }).toThrow('next_steps must be an array');
  });

  it('markAnalysisFailed records failure', () => {
    insertTestSession('claude', 's1');
    markAnalysisFailed(db, 'claude', 's1', 'LLM returned garbage');

    const record = getAnalysis(db, 'claude', 's1');
    expect(record).not.toBeNull();
    expect(record!.analysisFailed).toBe(true);
    expect(record!.failureReason).toBe('LLM returned garbage');
  });

  it('markAnalysisFailed overwrites previous success', () => {
    insertTestSession('claude', 's1');
    upsertAnalysis(db, 'claude', 's1', makeValidResult());
    markAnalysisFailed(db, 'claude', 's1', 'Retry failed');

    const record = getAnalysis(db, 'claude', 's1');
    expect(record!.analysisFailed).toBe(true);
    expect(record!.failureReason).toBe('Retry failed');
  });
});

// ---------------------------------------------------------------------------
// Bulk analysis lookup
// ---------------------------------------------------------------------------
describe('getAnalysesBulk', () => {
  it('returns empty map for empty keys', () => {
    const map = getAnalysesBulk(db, []);
    expect(map.size).toBe(0);
  });

  it('returns map keyed by tool:sessionId', () => {
    insertTestSession('claude', 's1');
    insertTestSession('codex', 's2');
    upsertAnalysis(db, 'claude', 's1', makeValidResult({ loop_title: 'First' }));
    upsertAnalysis(db, 'codex', 's2', makeValidResult({ loop_title: 'Second' }));

    const map = getAnalysesBulk(db, [
      { tool: 'claude', sessionId: 's1' },
      { tool: 'codex', sessionId: 's2' },
      { tool: 'claude', sessionId: 'missing' },
    ]);
    expect(map.size).toBe(2);
    expect(map.get('claude:s1')!.loopTitle).toBe('First');
    expect(map.get('codex:s2')!.loopTitle).toBe('Second');
    expect(map.has('claude:missing')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getUnanalyzedSessions
// ---------------------------------------------------------------------------
describe('getUnanalyzedSessions', () => {
  it('returns sessions without analysis rows', () => {
    insertTestSession('claude', 's1');
    insertTestSession('claude', 's2');
    upsertAnalysis(db, 'claude', 's1', makeValidResult());

    const unanalyzed = getUnanalyzedSessions(db);
    expect(unanalyzed).toHaveLength(1);
    expect(unanalyzed[0]!.sessionId).toBe('s2');
  });

  it('returns empty when all analyzed', () => {
    insertTestSession('claude', 's1');
    upsertAnalysis(db, 'claude', 's1', makeValidResult());

    expect(getUnanalyzedSessions(db)).toHaveLength(0);
  });

  it('does not return failed analyses as unanalyzed', () => {
    insertTestSession('claude', 's1');
    markAnalysisFailed(db, 'claude', 's1', 'boom');

    // s1 has an analysis_results row (even though failed), so not in unanalyzed
    expect(getUnanalyzedSessions(db)).toHaveLength(0);
  });

  it('respects limit', () => {
    for (let i = 0; i < 10; i++) {
      insertTestSession('claude', `s${i}`);
    }
    const unanalyzed = getUnanalyzedSessions(db, 3);
    expect(unanalyzed).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// getStaleAnalyses
// ---------------------------------------------------------------------------
describe('getStaleAnalyses', () => {
  it('returns sessions where digest offset != indexer offset', () => {
    const fp = '/test/stale.jsonl';
    insertTestSession('claude', 's1', fp);
    upsertDigest(db, 'claude', 's1', 500, '{}');
    upsertAnalysis(db, 'claude', 's1', makeValidResult());
    updateIndexerProgress(db, {
      filePath: fp,
      tool: 'claude',
      fileSize: 2000,
      byteOffset: 2000,
      lastMtime: '2026-07-17T12:00:00.000Z',
    });

    const stale = getStaleAnalyses(db);
    expect(stale).toHaveLength(1);
    expect(stale[0]!.sessionId).toBe('s1');
    expect(stale[0]!.digestOffset).toBe(500);
    expect(stale[0]!.indexerOffset).toBe(2000);
  });

  it('returns empty when offsets match', () => {
    const fp = '/test/fresh.jsonl';
    insertTestSession('claude', 's1', fp);
    upsertDigest(db, 'claude', 's1', 1000, '{}');
    upsertAnalysis(db, 'claude', 's1', makeValidResult());
    updateIndexerProgress(db, {
      filePath: fp,
      tool: 'claude',
      fileSize: 1000,
      byteOffset: 1000,
      lastMtime: '2026-07-17T12:00:00.000Z',
    });

    expect(getStaleAnalyses(db)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// getAnalyzerCounts
// ---------------------------------------------------------------------------
describe('getAnalyzerCounts', () => {
  it('returns correct counts with mixed states', () => {
    insertTestSession('claude', 's1');
    insertTestSession('claude', 's2');
    insertTestSession('claude', 's3');
    insertTestSession('claude', 's4');

    upsertAnalysis(db, 'claude', 's1', makeValidResult());
    upsertAnalysis(db, 'claude', 's2', makeValidResult());
    markAnalysisFailed(db, 'claude', 's3', 'error');
    // s4 is pending (no analysis row)

    const counts = getAnalyzerCounts(db);
    expect(counts.analyzed).toBe(2);
    expect(counts.failed).toBe(1);
    expect(counts.pending).toBe(1);
  });

  it('returns all zeros for empty database', () => {
    const counts = getAnalyzerCounts(db);
    expect(counts.analyzed).toBe(0);
    expect(counts.failed).toBe(0);
    expect(counts.pending).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// CHECK constraints on analysis_results
// ---------------------------------------------------------------------------
describe('analysis_results CHECK constraints', () => {
  it('rejects invalid verdict at DB level', () => {
    insertTestSession('claude', 's1');
    expect(() => {
      db.prepare(`
        INSERT INTO analysis_results (tool, session_id, refined_goal, loop_title, status_verdict,
          confidence, next_steps, tangent_summary, analyzed_at, analysis_failed)
        VALUES ('claude', 's1', 'goal', 'title', 'invalid_verdict', 0.5, '[]', '', '2026-07-17T10:00:00.000Z', 0)
      `).run();
    }).toThrow();
  });

  it('rejects confidence > 1.0 at DB level', () => {
    insertTestSession('claude', 's1');
    expect(() => {
      db.prepare(`
        INSERT INTO analysis_results (tool, session_id, refined_goal, loop_title, status_verdict,
          confidence, next_steps, tangent_summary, analyzed_at, analysis_failed)
        VALUES ('claude', 's1', 'goal', 'title', 'open', 1.5, '[]', '', '2026-07-17T10:00:00.000Z', 0)
      `).run();
    }).toThrow();
  });

  it('rejects confidence < 0 at DB level', () => {
    insertTestSession('claude', 's1');
    expect(() => {
      db.prepare(`
        INSERT INTO analysis_results (tool, session_id, refined_goal, loop_title, status_verdict,
          confidence, next_steps, tangent_summary, analyzed_at, analysis_failed)
        VALUES ('claude', 's1', 'goal', 'title', 'open', -0.1, '[]', '', '2026-07-17T10:00:00.000Z', 0)
      `).run();
    }).toThrow();
  });
});
