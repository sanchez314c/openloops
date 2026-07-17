import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import { Indexer } from '../../src/engine/indexer.js';
import { openDatabase } from '../../src/engine/schema.js';
import { ClaudeAdapter } from '../../src/adapters/claude.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';
import { generateClaudeFixture, claudeAssistantMessage, claudeTodoWrite } from '../fixtures/generate.js';

let tmpDir: string;
let storeDir: string;
let config: LoopsConfig;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-indexer-'));
  storeDir = join(tmpDir, 'claude-store');
  mkdirSync(storeDir, { recursive: true });
  config = {
    ...DEFAULT_CONFIG,
    storePaths: { claude: storeDir },
    dbPath: join(tmpDir, 'test.db'),
  };
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function createFixtureSession(slug: string, sessionId: string, opts: {
  goalMessage: string;
  startTime?: string;
  todos?: Array<{ content: string; status: string }>;
}): string {
  const projectDir = join(storeDir, slug);
  mkdirSync(projectDir, { recursive: true });
  const filePath = join(projectDir, `${sessionId}.jsonl`);
  const lines = generateClaudeFixture({
    sessionId,
    goalMessage: opts.goalMessage,
    startTime: opts.startTime,
    todos: opts.todos,
  });
  writeFileSync(filePath, lines.join('\n') + '\n');
  return filePath;
}

describe('Indexer', () => {
  it('indexes sessions and persists to database', async () => {
    createFixtureSession('-project-a', 'session-1', {
      goalMessage: 'Build the user authentication module with OAuth support',
    });
    createFixtureSession('-project-b', 'session-2', {
      goalMessage: 'Implement the payment processing pipeline with Stripe integration',
    });

    const db = openDatabase(config);
    const indexer = new Indexer([new ClaudeAdapter()], config, db);

    const progress = await indexer.index();

    expect(progress.totalFiles).toBe(2);
    expect(progress.indexedFiles).toBe(2);
    expect(progress.isRunning).toBe(false);

    // Check DB
    const sessions = db.prepare('SELECT * FROM sessions').all() as any[];
    expect(sessions).toHaveLength(2);

    indexer.close();
  });

  it('indexes newest-first (today before older)', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    // Old session
    createFixtureSession('-project-old', 'session-old', {
      goalMessage: 'Legacy task from yesterday that needs finishing',
      startTime: `${yesterday}T08:00:00.000Z`,
    });

    // Today's session
    createFixtureSession('-project-new', 'session-new', {
      goalMessage: 'Critical bug fix needed today for production deployment',
      startTime: `${today}T09:00:00.000Z`,
    });

    const db = openDatabase(config);
    const indexer = new Indexer([new ClaudeAdapter()], config, db);

    // Track indexing order
    const indexOrder: string[] = [];
    await indexer.index((event) => {
      if (event.type === 'session_indexed' && event.session) {
        indexOrder.push(event.session.discovery.sessionId);
      }
    });

    // Today's session should be indexed first (newest-first)
    expect(indexOrder[0]).toBe('session-new');
    expect(indexOrder[1]).toBe('session-old');

    indexer.close();
  });

  it('performs incremental re-indexing from byte offset', async () => {
    const filePath = createFixtureSession('-project-inc', 'session-inc', {
      goalMessage: 'Set up the monitoring dashboard for tracking system health metrics',
    });

    const db = openDatabase(config);
    const indexer = new Indexer([new ClaudeAdapter()], config, db);

    // First index
    await indexer.index();

    // Check progress was stored
    const progressRow = db.prepare(
      'SELECT * FROM indexer_progress WHERE file_path = ?'
    ).get(filePath) as any;
    expect(progressRow).toBeTruthy();
    const firstOffset = progressRow.byte_offset;
    expect(firstOffset).toBeGreaterThan(0);

    // Append new content
    const newLines = [
      claudeAssistantMessage({
        text: 'Now implementing the metrics collection module...',
        sessionId: 'session-inc',
        timestamp: '2026-07-17T12:00:00.000Z',
      }),
      claudeTodoWrite({
        todos: [
          { content: 'Metrics collection', status: 'in_progress' },
          { content: 'Alert rules', status: 'pending' },
        ],
        sessionId: 'session-inc',
        timestamp: '2026-07-17T12:01:00.000Z',
      }),
    ];
    appendFileSync(filePath, newLines.join('\n') + '\n');

    // Re-index
    await indexer.index();

    // Check that byte offset was updated
    const updatedProgress = db.prepare(
      'SELECT * FROM indexer_progress WHERE file_path = ?'
    ).get(filePath) as any;
    expect(updatedProgress.byte_offset).toBeGreaterThan(firstOffset);

    // Check that todos were indexed
    const todos = db.prepare(
      'SELECT * FROM todos WHERE session_id = ?'
    ).all('session-inc') as any[];
    expect(todos.length).toBeGreaterThanOrEqual(2);

    indexer.close();
  });

  it('skips unchanged files on re-index', async () => {
    createFixtureSession('-project-skip', 'session-skip', {
      goalMessage: 'Configure the CDN for static asset delivery',
    });

    const db = openDatabase(config);
    const indexer = new Indexer([new ClaudeAdapter()], config, db);

    // First index
    await indexer.index();

    // Second index — should skip
    let indexCount = 0;
    await indexer.index((event) => {
      if (event.type === 'session_indexed') indexCount++;
    });

    expect(indexCount).toBe(0); // Nothing new to index

    indexer.close();
  });

  it('tracks progress correctly', async () => {
    createFixtureSession('-project-prog', 'session-prog', {
      goalMessage: 'Implement the data export feature with CSV and JSON formats',
    });

    const db = openDatabase(config);
    const indexer = new Indexer([new ClaudeAdapter()], config, db);

    await indexer.index();

    const progress = indexer.getProgress();
    expect(progress.indexedFiles).toBe(1);
    expect(progress.isRunning).toBe(false);
    expect(progress.lastUpdated).not.toBeNull();

    indexer.close();
  });

  it('indexes sessions with todos', async () => {
    createFixtureSession('-project-todos', 'session-todos', {
      goalMessage: 'Build the notification system with email and SMS channels',
      todos: [
        { content: 'Email integration', status: 'completed' },
        { content: 'SMS integration', status: 'in_progress' },
        { content: 'Push notifications', status: 'pending' },
      ],
    });

    const db = openDatabase(config);
    const indexer = new Indexer([new ClaudeAdapter()], config, db);

    await indexer.index();

    const todos = db.prepare('SELECT * FROM todos WHERE session_id = ? ORDER BY position')
      .all('session-todos') as any[];
    expect(todos).toHaveLength(3);
    expect(todos[0].content).toBe('Email integration');
    expect(todos[0].status).toBe('completed');
    expect(todos[1].status).toBe('in_progress');
    expect(todos[2].status).toBe('pending');

    indexer.close();
  });
});
