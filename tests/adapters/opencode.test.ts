import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { OpencodeAdapter } from '../../src/adapters/opencode.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';

let tmpDir: string;
let adapter: OpencodeAdapter;
let config: LoopsConfig;

function createTestDb(dir: string): string {
  const dbPath = join(dir, 'opencode.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE project (
      id TEXT PRIMARY KEY,
      worktree TEXT NOT NULL,
      vcs TEXT,
      name TEXT,
      icon_url TEXT,
      icon_url_override TEXT,
      icon_color TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_initialized INTEGER,
      sandboxes TEXT NOT NULL DEFAULT '[]',
      commands TEXT
    );

    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      workspace_id TEXT,
      parent_id TEXT,
      slug TEXT NOT NULL DEFAULT '',
      directory TEXT NOT NULL DEFAULT '',
      path TEXT,
      title TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '1.0.0',
      share_url TEXT,
      summary_additions INTEGER,
      summary_deletions INTEGER,
      summary_files INTEGER,
      summary_diffs TEXT,
      metadata TEXT,
      cost REAL DEFAULT 0 NOT NULL,
      tokens_input INTEGER DEFAULT 0 NOT NULL,
      tokens_output INTEGER DEFAULT 0 NOT NULL,
      tokens_reasoning INTEGER DEFAULT 0 NOT NULL,
      tokens_cache_read INTEGER DEFAULT 0 NOT NULL,
      tokens_cache_write INTEGER DEFAULT 0 NOT NULL,
      revert TEXT,
      permission TEXT,
      agent TEXT,
      model TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_compacting INTEGER,
      time_archived INTEGER,
      FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
    );

    CREATE TABLE todo (
      session_id TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'medium',
      position INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      PRIMARY KEY (session_id, position),
      FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
    );

    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
    );

    CREATE TABLE session_input (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      prompt TEXT NOT NULL DEFAULT '',
      delivery TEXT NOT NULL DEFAULT 'direct',
      admitted_seq INTEGER NOT NULL DEFAULT 0,
      promoted_seq INTEGER,
      time_created INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
    );
  `);

  // Insert test data
  db.prepare(`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
    VALUES (?, ?, ?, ?, ?)`).run('proj-1', '/home/test/myapp', Date.now(), Date.now(), '[]');

  db.prepare(`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'ses-oc-001', 'proj-1', 'cool-fox', '/home/test/myapp', 'Build auth module', '1.0.0',
    Date.now() - 120 * 60 * 1000, Date.now() - 60 * 60 * 1000,
  );

  db.prepare(`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'ses-oc-002', 'proj-1', 'happy-dog', '/home/test/myapp', 'Fix database queries', '1.0.0',
    Date.now() - 30 * 60 * 1000, Date.now() - 5 * 60 * 1000,
  );

  // Todos for session 1
  db.prepare(`INSERT INTO todo (session_id, content, status, priority, position, time_created, time_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'ses-oc-001', 'Set up OAuth provider', 'completed', 'high', 0, Date.now(), Date.now(),
  );
  db.prepare(`INSERT INTO todo (session_id, content, status, priority, position, time_created, time_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'ses-oc-001', 'Implement login flow', 'in_progress', 'high', 1, Date.now(), Date.now(),
  );

  // Session messages
  db.prepare(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('msg-1', 'ses-oc-001', 'user', 1, Date.now(), Date.now(), '{}');
  db.prepare(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('msg-2', 'ses-oc-001', 'assistant', 2, Date.now(), Date.now(), '{}');
  db.prepare(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('msg-3', 'ses-oc-001', 'user', 3, Date.now(), Date.now(), '{}');

  // Session input (for goal seed)
  db.prepare(`INSERT INTO session_input (id, session_id, prompt, delivery, admitted_seq, time_created)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    'inp-1', 'ses-oc-001', 'Build the authentication module with JWT tokens and refresh flow', 'direct', 1, Date.now(),
  );

  db.close();
  return dbPath;
}

/**
 * Create a test DB in DELETE journal mode (no WAL).
 * This is the default for SQLite — many opencode installs will have this.
 * The adapter must NOT attempt to set WAL on a readonly connection.
 */
function createDeleteModeDb(dir: string): string {
  const dbPath = join(dir, 'opencode.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE');

  db.exec(`
    CREATE TABLE project (
      id TEXT PRIMARY KEY, worktree TEXT NOT NULL, vcs TEXT, name TEXT,
      icon_url TEXT, icon_url_override TEXT, icon_color TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      time_initialized INTEGER, sandboxes TEXT NOT NULL DEFAULT '[]', commands TEXT
    );
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT,
      slug TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', path TEXT,
      title TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '1.0.0',
      share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER,
      summary_files INTEGER, summary_diffs TEXT, metadata TEXT,
      cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL,
      tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL,
      tokens_cache_read INTEGER DEFAULT 0 NOT NULL, tokens_cache_write INTEGER DEFAULT 0 NOT NULL,
      revert TEXT, permission TEXT, agent TEXT, model TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      time_compacting INTEGER, time_archived INTEGER,
      FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
    );
    CREATE TABLE todo (
      session_id TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'medium', position INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      PRIMARY KEY (session_id, position),
      FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
      seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      data TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
    );
    CREATE TABLE session_input (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '',
      delivery TEXT NOT NULL DEFAULT 'direct', admitted_seq INTEGER NOT NULL DEFAULT 0,
      promoted_seq INTEGER, time_created INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
    );
  `);

  db.prepare(`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
    VALUES (?, ?, ?, ?, ?)`).run('proj-del', '/home/test/delete-mode-app', Date.now(), Date.now(), '[]');
  db.prepare(`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'ses-del-001', 'proj-del', 'delete-mode', '/home/test/delete-mode-app',
    'Session in delete journal mode', '1.0.0',
    Date.now() - 30 * 60 * 1000, Date.now() - 5 * 60 * 1000,
  );
  db.prepare(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('msg-del-1', 'ses-del-001', 'user', 1, Date.now(), Date.now(), '{}');
  db.prepare(`INSERT INTO session_input (id, session_id, prompt, delivery, admitted_seq, time_created)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    'inp-del-1', 'ses-del-001', 'Goal seed from a DELETE mode database', 'direct', 1, Date.now(),
  );

  db.close();
  return dbPath;
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-opencode-'));
  adapter = new OpencodeAdapter();
  createTestDb(tmpDir);
  config = {
    ...DEFAULT_CONFIG,
    storePaths: { opencode: tmpDir },
  };
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('OpencodeAdapter', () => {
  describe('discover', () => {
    it('discovers sessions from SQLite database', async () => {
      const sessions = await adapter.discover(config);
      expect(sessions).toHaveLength(2);
      expect(sessions.every(s => s.tool === 'opencode')).toBe(true);
    });

    it('returns empty when DB does not exist', async () => {
      const noExistConfig = { ...config, storePaths: { opencode: '/nonexistent' } };
      const sessions = await adapter.discover(noExistConfig);
      expect(sessions).toEqual([]);
    });

    it('discovers sessions from a DELETE-mode DB (no WAL)', async () => {
      const delTmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-oc-delete-'));
      createDeleteModeDb(delTmpDir);
      const delConfig: LoopsConfig = {
        ...DEFAULT_CONFIG,
        storePaths: { opencode: delTmpDir },
      };
      const sessions = await adapter.discover(delConfig);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.sessionId).toBe('ses-del-001');
      expect(sessions[0]!.tool).toBe('opencode');
      rmSync(delTmpDir, { recursive: true, force: true });
    });

    it('includes project path from session directory', async () => {
      const sessions = await adapter.discover(config);
      expect(sessions[0]!.projectPath).toBe('/home/test/myapp');
    });
  });

  describe('parse', () => {
    it('extracts goal seed from session_input', async () => {
      const sessions = await adapter.discover(config);
      const session = sessions.find(s => s.sessionId === 'ses-oc-001');
      const parsed = await adapter.parse(session!, config);

      expect(parsed).not.toBeNull();
      expect(parsed!.goalSeed).toContain('authentication module');
    });

    it('extracts todos from the todo table', async () => {
      const sessions = await adapter.discover(config);
      const session = sessions.find(s => s.sessionId === 'ses-oc-001');
      const parsed = await adapter.parse(session!, config);

      expect(parsed!.latestTodos).not.toBeNull();
      expect(parsed!.latestTodos!.todos).toHaveLength(2);
      expect(parsed!.latestTodos!.todos[0]!.status).toBe('completed');
      expect(parsed!.latestTodos!.todos[1]!.status).toBe('in_progress');
    });

    it('counts messages correctly', async () => {
      const sessions = await adapter.discover(config);
      const session = sessions.find(s => s.sessionId === 'ses-oc-001');
      const parsed = await adapter.parse(session!, config);

      expect(parsed!.messageCount).toBe(3);
    });

    it('returns null for unknown session', async () => {
      const fakeSession = {
        sessionId: 'nonexistent',
        tool: 'opencode' as const,
        filePath: join(tmpDir, 'opencode.db'),
        projectPath: '/home/test',
        projectSlug: 'test',
        lastModified: new Date().toISOString(),
        fileSize: 1000,
      };
      const parsed = await adapter.parse(fakeSession, config);
      expect(parsed).toBeNull();
    });

    it('parses sessions from a DELETE-mode DB', async () => {
      const delTmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-oc-del-parse-'));
      createDeleteModeDb(delTmpDir);
      const delConfig: LoopsConfig = {
        ...DEFAULT_CONFIG,
        storePaths: { opencode: delTmpDir },
      };
      const sessions = await adapter.discover(delConfig);
      expect(sessions).toHaveLength(1);
      const parsed = await adapter.parse(sessions[0]!, delConfig);
      expect(parsed).not.toBeNull();
      expect(parsed!.goalSeed).toBe('Goal seed from a DELETE mode database');
      expect(parsed!.messageCount).toBe(1);
      rmSync(delTmpDir, { recursive: true, force: true });
    });

    it('falls back to title when no session_input', async () => {
      const sessions = await adapter.discover(config);
      const session = sessions.find(s => s.sessionId === 'ses-oc-002');
      const parsed = await adapter.parse(session!, config);

      expect(parsed!.goalSeed).toBe('Fix database queries');
    });
  });

  describe('liveness', () => {
    it('detects live sessions based on lastModified', () => {
      const liveSession = {
        sessionId: 'ses-live',
        tool: 'opencode' as const,
        filePath: join(tmpDir, 'opencode.db'),
        projectPath: '/home/test',
        projectSlug: 'test',
        lastModified: new Date().toISOString(), // Just now
        fileSize: 1000,
      };
      expect(adapter.isLive(liveSession, config)).toBe(true);
    });

    it('detects dead sessions', () => {
      const deadSession = {
        sessionId: 'ses-dead',
        tool: 'opencode' as const,
        filePath: join(tmpDir, 'opencode.db'),
        projectPath: '/home/test',
        projectSlug: 'test',
        lastModified: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1hr ago
        fileSize: 1000,
      };
      expect(adapter.isLive(deadSession, config)).toBe(false);
    });
  });
});
