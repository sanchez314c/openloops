/**
 * Indexer tests -- newest-first ordering, incremental re-index, progress tracking.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync, writeFileSync, mkdirSync, rmSync,
  appendFileSync, statSync, utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Indexer } from '../../src/engine/indexer.js';
import { ClaudeAdapter } from '../../src/adapters/claude.js';
import { getIndexerProgress } from '../../src/engine/schema.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';
import type { ParsedSession } from '../../src/adapters/types.js';
import {
  generateClaudeFixture,
  claudeUserMessage,
  claudeAssistantMessage,
} from '../fixtures/generate.js';

let tmpDir: string;
let claudeStore: string;
let config: LoopsConfig;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-indexer-'));
  claudeStore = join(tmpDir, 'claude-store');
  mkdirSync(claudeStore);
  config = {
    ...DEFAULT_CONFIG,
    storePaths: { claude: claudeStore },
    dbPath: join(tmpDir, 'index.db'),
  };
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

/** Create a Claude session file at the given slug, returning its path. */
function createSessionFile(
  slug: string,
  sessionId: string,
  goalMessage: string,
): string {
  const dir = join(claudeStore, slug);
  mkdirSync(dir, { recursive: true });
  const fp = join(dir, `${sessionId}.jsonl`);
  writeFileSync(fp, generateClaudeFixture({
    sessionId,
    goalMessage,
  }).join('\n') + '\n');
  return fp;
}

// ---------------------------------------------------------------------------
// Newest-first ordering
// ---------------------------------------------------------------------------
describe('Indexer / newest-first ordering', () => {
  it('indexes sessions in newest-first order', async () => {
    const now = Date.now();

    // Create 3 sessions with decreasing mtime
    const fpToday = createSessionFile('-home-proj', 'today-session', 'Work from today on the project build');
    const fp2d = createSessionFile('-home-proj', 'twoday-session', 'Work from two days ago on the fix');
    const fp7d = createSessionFile('-home-proj', 'week-session', 'Work from a week ago on the feature');

    // Set mtimes: today, 2 days ago, 7 days ago
    utimesSync(fpToday, new Date(now), new Date(now));
    utimesSync(fp2d, new Date(now - 2 * 86_400_000), new Date(now - 2 * 86_400_000));
    utimesSync(fp7d, new Date(now - 7 * 86_400_000), new Date(now - 7 * 86_400_000));

    const indexer = new Indexer([new ClaudeAdapter()], config);
    const order: string[] = [];

    await indexer.index((evt) => {
      if (evt.type === 'session_indexed' && evt.session) {
        order.push(evt.session.discovery.sessionId);
      }
    });

    expect(order).toEqual(['today-session', 'twoday-session', 'week-session']);
    indexer.close();
  });
});

// ---------------------------------------------------------------------------
// Incremental re-index
// ---------------------------------------------------------------------------
describe('Indexer / incremental re-index', () => {
  it('tracks byte offsets and only parses delta on re-index', async () => {
    const slug = '-home-inc';
    const sid = 'inc-session';
    const dir = join(claudeStore, slug);
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, `${sid}.jsonl`);

    // Phase 1: initial content
    const initialLines = [
      claudeUserMessage({ content: 'Initial goal message for indexer incremental test', timestamp: '2026-07-17T10:00:00.000Z' }),
      claudeAssistantMessage({ text: 'Working on it.', timestamp: '2026-07-17T10:01:00.000Z' }),
    ];
    writeFileSync(fp, initialLines.join('\n') + '\n');

    const initialSize = statSync(fp).size;

    const indexer = new Indexer([new ClaudeAdapter()], config);

    // First index
    await indexer.index();

    // Verify progress
    const prog1 = getIndexerProgress(indexer.getDb(), fp);
    expect(prog1).not.toBeNull();
    expect(prog1!.fileSize).toBe(initialSize);
    expect(prog1!.byteOffset).toBe(initialSize);

    // Phase 2: append more lines
    const deltaLines = [
      claudeUserMessage({ content: 'Follow up after initial index run', timestamp: '2026-07-17T11:00:00.000Z' }),
      claudeAssistantMessage({ text: 'Continuing work now.', timestamp: '2026-07-17T11:01:00.000Z' }),
    ];
    appendFileSync(fp, deltaLines.join('\n') + '\n');

    const grownSize = statSync(fp).size;
    expect(grownSize).toBeGreaterThan(initialSize);

    // Re-index (should be incremental)
    const indexed: ParsedSession[] = [];
    await indexer.index((evt) => {
      if (evt.type === 'session_indexed' && evt.session) {
        indexed.push(evt.session);
      }
    });

    // Should have re-indexed the session
    expect(indexed).toHaveLength(1);
    // Incremental parse: goalSeed = null, messageCount = delta only (2)
    expect(indexed[0]!.goalSeed).toBeNull();
    expect(indexed[0]!.messageCount).toBe(2);

    // Progress should now reflect the grown file
    const prog2 = getIndexerProgress(indexer.getDb(), fp);
    expect(prog2!.fileSize).toBe(grownSize);
    expect(prog2!.byteOffset).toBe(grownSize);

    indexer.close();
  });

  it('cumulates message_count across incremental re-indexes (not just delta)', async () => {
    const slug = '-home-c2';
    const sid = 'c2-session';
    const dir = join(claudeStore, slug);
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, `${sid}.jsonl`);

    const initialLines = [
      claudeUserMessage({ content: 'Initial goal for cumulative count test', timestamp: '2026-07-17T10:00:00.000Z' }),
      claudeAssistantMessage({ text: 'Working on it.', timestamp: '2026-07-17T10:01:00.000Z' }),
    ];
    writeFileSync(fp, initialLines.join('\n') + '\n');

    const indexer = new Indexer([new ClaudeAdapter()], config);
    await indexer.index();

    const row1 = indexer.getDb().prepare(
      'SELECT message_count FROM sessions WHERE session_id = ?'
    ).get(sid) as { message_count: number } | undefined;
    expect(row1!.message_count).toBe(2);

    const deltaLines = [
      claudeUserMessage({ content: 'Follow up message after initial index', timestamp: '2026-07-17T11:00:00.000Z' }),
      claudeAssistantMessage({ text: 'More work.', timestamp: '2026-07-17T11:01:00.000Z' }),
      claudeAssistantMessage({ text: 'Even more work.', timestamp: '2026-07-17T11:02:00.000Z' }),
    ];
    appendFileSync(fp, deltaLines.join('\n') + '\n');

    await indexer.index();

    const row2 = indexer.getDb().prepare(
      'SELECT message_count FROM sessions WHERE session_id = ?'
    ).get(sid) as { message_count: number } | undefined;
    expect(row2!.message_count).toBe(5);

    indexer.close();
  });

  it('cumulates parse_warnings across incremental re-indexes', async () => {
    const slug = '-home-c2w';
    const sid = 'c2-warn-session';
    const dir = join(claudeStore, slug);
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, `${sid}.jsonl`);

    writeFileSync(fp, [
      claudeUserMessage({ content: 'Goal message with a bad line following', timestamp: '2026-07-17T10:00:00.000Z' }),
      '{"broken json',
    ].join('\n') + '\n');

    const indexer = new Indexer([new ClaudeAdapter()], config);
    await indexer.index();

    const row1 = indexer.getDb().prepare(
      'SELECT parse_warnings FROM sessions WHERE session_id = ?'
    ).get(sid) as { parse_warnings: number } | undefined;
    expect(row1!.parse_warnings).toBe(1);

    appendFileSync(fp, [
      claudeAssistantMessage({ text: 'Good line.', timestamp: '2026-07-17T11:00:00.000Z' }),
      '{"also broken',
      '{totally invalid json',
    ].join('\n') + '\n');

    await indexer.index();

    const row2 = indexer.getDb().prepare(
      'SELECT parse_warnings FROM sessions WHERE session_id = ?'
    ).get(sid) as { parse_warnings: number } | undefined;
    expect(row2!.parse_warnings).toBe(3);

    indexer.close();
  });

  it('skips files that have not changed since last index', async () => {
    createSessionFile('-home-skip', 'skip-session', 'Session that should not be re-indexed when unchanged');

    const indexer = new Indexer([new ClaudeAdapter()], config);

    // First index
    await indexer.index();

    // Second index -- no changes
    const indexed: ParsedSession[] = [];
    await indexer.index((evt) => {
      if (evt.type === 'session_indexed' && evt.session) {
        indexed.push(evt.session);
      }
    });

    expect(indexed).toHaveLength(0);
    indexer.close();
  });
});

// ---------------------------------------------------------------------------
// Progress tracking
// ---------------------------------------------------------------------------
describe('Indexer / progress tracking', () => {
  it('returns accurate progress counts', async () => {
    createSessionFile('-home-p1', 'prog-s1', 'First session for progress count verification');
    createSessionFile('-home-p2', 'prog-s2', 'Second session for progress count verification');
    createSessionFile('-home-p3', 'prog-s3', 'Third session for progress count verification');

    const indexer = new Indexer([new ClaudeAdapter()], config);
    const result = await indexer.index();

    expect(result.totalFiles).toBe(3);
    expect(result.indexedFiles).toBe(3);
    expect(result.isRunning).toBe(false);
    expect(result.lastUpdated).not.toBeNull();

    // getProgress() queries the DB
    const progress = indexer.getProgress();
    expect(progress.indexedFiles).toBe(3); // 3 sessions in the sessions table
    expect(progress.totalFiles).toBe(3); // 3 records in indexer_progress
    expect(progress.isRunning).toBe(false);

    indexer.close();
  });

  it('reports non-running when not indexing', () => {
    const indexer = new Indexer([new ClaudeAdapter()], config);
    expect(indexer.isRunning()).toBe(false);
    expect(indexer.getProgress().isRunning).toBe(false);
    indexer.close();
  });
});

// ---------------------------------------------------------------------------
// H1+M4: Byte-offset resume and same-size rewrite detection
// ---------------------------------------------------------------------------
describe('Indexer / byte-offset resume edge cases', () => {
  it('does not drop lines when file lacks trailing newline', async () => {
    const slug = '-home-h1';
    const sid = 'h1-session';
    const dir = join(claudeStore, slug);
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, `${sid}.jsonl`);

    const initialLines = [
      claudeUserMessage({ content: 'First line for no-trailing-newline test', timestamp: '2026-07-17T10:00:00.000Z' }),
      claudeAssistantMessage({ text: 'Second line.', timestamp: '2026-07-17T10:01:00.000Z' }),
    ];
    writeFileSync(fp, initialLines.join('\n')); // No trailing \n

    const indexer = new Indexer([new ClaudeAdapter()], config);
    await indexer.index();

    const row1 = indexer.getDb().prepare(
      'SELECT message_count FROM sessions WHERE session_id = ?'
    ).get(sid) as { message_count: number } | undefined;
    expect(row1!.message_count).toBe(2);

    appendFileSync(fp, '\n' + [
      claudeUserMessage({ content: 'Third line after no-trailing-newline', timestamp: '2026-07-17T11:00:00.000Z' }),
      claudeAssistantMessage({ text: 'Fourth line.', timestamp: '2026-07-17T11:01:00.000Z' }),
    ].join('\n') + '\n');

    await indexer.index();

    const row2 = indexer.getDb().prepare(
      'SELECT message_count FROM sessions WHERE session_id = ?'
    ).get(sid) as { message_count: number } | undefined;
    expect(row2!.message_count).toBe(4);

    indexer.close();
  });

  it('re-indexes when file content changes but size stays the same', async () => {
    const slug = '-home-m4';
    const sid = 'm4-session';
    const dir = join(claudeStore, slug);
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, `${sid}.jsonl`);

    const original = claudeUserMessage({
      content: 'AAAA original content for same-size rewrite test',
      timestamp: '2026-07-17T10:00:00.000Z',
    });
    writeFileSync(fp, original + '\n');

    const indexer = new Indexer([new ClaudeAdapter()], config);
    await indexer.index();

    const row1 = indexer.getDb().prepare(
      'SELECT goal_seed FROM sessions WHERE session_id = ?'
    ).get(sid) as { goal_seed: string } | undefined;
    expect(row1!.goal_seed).toContain('AAAA original');

    const replacement = claudeUserMessage({
      content: 'BBBB replaced content for same-size rewrite test',
      timestamp: '2026-07-17T10:00:00.000Z',
    });
    writeFileSync(fp, replacement + '\n');

    const now = new Date();
    utimesSync(fp, new Date(now.getTime() + 2000), new Date(now.getTime() + 2000));

    await indexer.index();

    const row2 = indexer.getDb().prepare(
      'SELECT goal_seed FROM sessions WHERE session_id = ?'
    ).get(sid) as { goal_seed: string } | undefined;
    expect(row2!.goal_seed).toContain('BBBB replaced');

    indexer.close();
  });
});
