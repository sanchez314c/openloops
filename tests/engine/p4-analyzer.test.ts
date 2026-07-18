/**
 * Phase 4 AnalyzerService tests — processQueue, analyzeSession, getStatus, stop.
 *
 * Uses a mock LLMProvider (no network). DB is real better-sqlite3 in-memory via tmpdir.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type DatabaseType from 'better-sqlite3';
import {
  openDatabase,
  upsertSession,
  getAnalysis,
  getAnalyzerCounts,
  markAnalysisFailed,
} from '../../src/engine/schema.js';
import { AnalyzerService } from '../../src/engine/analyzer.js';
import type { LLMProvider } from '../../src/engine/llm/provider.js';
import type { AnalysisResult, LoopsConfig, AnalyzerConfig } from '../../src/types.js';
import { DEFAULT_CONFIG, DEFAULT_ANALYZER_CONFIG } from '../../src/types.js';

let tmpDir: string;
let db: DatabaseType.Database;
let config: LoopsConfig;
let analyzerConfig: AnalyzerConfig;

// ---------------------------------------------------------------------------
// Mock LLM provider
// ---------------------------------------------------------------------------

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

/** Small delay to ensure Date.now() ticks between analyze calls (rate limiter uses ms granularity). */
const tick = () => new Promise<void>(r => setTimeout(r, 2));

function createMockProvider(options?: {
  result?: AnalysisResult;
  shouldThrow?: boolean;
  throwMessage?: string;
  available?: boolean;
  analyzeCalls?: number[];
}): LLMProvider & { analyzeCalls: number } {
  const provider = {
    name: 'mock:test-model',
    analyzeCalls: 0,

    async isAvailable(): Promise<boolean> {
      return options?.available ?? true;
    },

    async analyze(_digestText: string): Promise<AnalysisResult> {
      await tick(); // Ensure rate limiter sees elapsed >= 1ms between calls
      provider.analyzeCalls++;
      if (options?.analyzeCalls) {
        options.analyzeCalls.push(provider.analyzeCalls);
      }
      if (options?.shouldThrow) {
        throw new Error(options?.throwMessage ?? 'Mock provider error');
      }
      return options?.result ?? makeValidResult();
    },
  };
  return provider;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function insertTestSession(tool: string, sessionId: string): void {
  // Create a minimal JSONL file so generateDigest can read it
  const sessionDir = join(tmpDir, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const fp = join(sessionDir, `${sessionId}.jsonl`);
  const content = JSON.stringify({
    type: 'user',
    timestamp: '2026-07-17T09:00:00.000Z',
    message: { role: 'user', content: 'Build the authentication module for the project' },
  }) + '\n';
  writeFileSync(fp, content);

  upsertSession(db, {
    sessionId,
    tool,
    projectPath: '/test',
    projectSlug: 'test',
    filePath: fp,
    firstActivity: '2026-07-17T08:00:00.000Z',
    lastActivity: '2026-07-17T09:00:00.000Z',
    goalSeed: 'Build the auth module',
    messageCount: 10,
    parseWarnings: 0,
  });
}

function createService(providerOverride?: LLMProvider): { service: AnalyzerService; provider: LLMProvider & { analyzeCalls: number } } {
  const provider = (providerOverride ?? createMockProvider()) as LLMProvider & { analyzeCalls: number };
  // Monkey-patch resolveProvider by creating the service with the provider directly
  const service = new AnalyzerService(db, config, analyzerConfig);
  // Force-set the provider via initialize + override
  // Since AnalyzerService.initialize() calls resolveProvider which needs network,
  // we directly set the private field
  (service as any).provider = provider;
  return { service, provider };
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-p4-analyzer-'));
  config = { ...DEFAULT_CONFIG, dbPath: join(tmpDir, 'test.db') };
  analyzerConfig = {
    ...DEFAULT_ANALYZER_CONFIG,
    local: { ...DEFAULT_ANALYZER_CONFIG.local },
    cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud },
    maxRequestsPerMinute: 600_000_000, // sub-microsecond interval -- effectively no rate limit for tests
  };
  db = openDatabase(config);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// analyzeSession
// ---------------------------------------------------------------------------
describe('AnalyzerService.analyzeSession', () => {
  it('stores digest and analysis in DB on success', async () => {
    insertTestSession('claude', 's1');
    const { service } = createService();

    const record = await service.analyzeSession('claude', 's1');

    expect(record).not.toBeNull();
    expect(record!.refinedGoal).toBe('Build the authentication module');
    expect(record!.loopTitle).toBe('Auth Module Build');
    expect(record!.statusVerdict).toBe('open');
    expect(record!.confidence).toBe(0.85);
    expect(record!.analysisFailed).toBe(false);

    // Verify persisted in DB
    const dbRecord = getAnalysis(db, 'claude', 's1');
    expect(dbRecord).not.toBeNull();
    expect(dbRecord!.refinedGoal).toBe('Build the authentication module');
  });

  it('marks failure on provider error', async () => {
    insertTestSession('claude', 's1');
    const provider = createMockProvider({ shouldThrow: true, throwMessage: 'LLM went sideways' });
    const { service } = createService(provider);

    const record = await service.analyzeSession('claude', 's1');

    expect(record).toBeNull();

    // Check failure recorded in DB
    const dbRecord = getAnalysis(db, 'claude', 's1');
    expect(dbRecord).not.toBeNull();
    expect(dbRecord!.analysisFailed).toBe(true);
    expect(dbRecord!.failureReason).toContain('LLM went sideways');
  });

  it('returns null for nonexistent session', async () => {
    const { service } = createService();
    const record = await service.analyzeSession('claude', 'nonexistent');
    expect(record).toBeNull();
  });

  it('returns null when no provider is set', async () => {
    insertTestSession('claude', 's1');
    const service = new AnalyzerService(db, config, analyzerConfig);
    // provider is null by default (no initialize called)
    const record = await service.analyzeSession('claude', 's1');
    expect(record).toBeNull();
  });

  it('stores digest with content offset', async () => {
    insertTestSession('claude', 's1');
    const { service } = createService();

    await service.analyzeSession('claude', 's1');

    // Verify digest was stored
    const digestRow = db.prepare(
      'SELECT content_offset, digest FROM session_digests WHERE tool = ? AND session_id = ?'
    ).get('claude', 's1') as { content_offset: number; digest: string } | undefined;
    expect(digestRow).toBeDefined();
    expect(digestRow!.content_offset).toBe(10); // messageCount used as offset proxy
    expect(digestRow!.digest).toBeTruthy();
  });

  it('stores analysis with correct next_steps as JSON', async () => {
    const customResult = makeValidResult({
      next_steps: ['Step A', 'Step B', 'Step C'],
    });
    insertTestSession('claude', 's1');
    const provider = createMockProvider({ result: customResult });
    const { service } = createService(provider);

    await service.analyzeSession('claude', 's1');

    const record = getAnalysis(db, 'claude', 's1');
    expect(record!.nextSteps).toEqual(['Step A', 'Step B', 'Step C']);
  });
});

// ---------------------------------------------------------------------------
// processQueue
// ---------------------------------------------------------------------------
describe('AnalyzerService.processQueue', () => {
  it('processes un-analyzed sessions', async () => {
    insertTestSession('claude', 's1');
    insertTestSession('claude', 's2');
    insertTestSession('claude', 's3');
    const { service, provider } = createService();

    const count = await service.processQueue();

    expect(count).toBe(3);
    expect(provider.analyzeCalls).toBe(3);

    // All should have analysis records
    expect(getAnalysis(db, 'claude', 's1')).not.toBeNull();
    expect(getAnalysis(db, 'claude', 's2')).not.toBeNull();
    expect(getAnalysis(db, 'claude', 's3')).not.toBeNull();
  });

  it('skips already-analyzed sessions', async () => {
    insertTestSession('claude', 's1');
    insertTestSession('claude', 's2');

    // Pre-analyze s1
    const result = makeValidResult();
    const { upsertAnalysis } = await import('../../src/engine/schema.js');
    upsertAnalysis(db, 'claude', 's1', result);

    const { service, provider } = createService();
    const count = await service.processQueue();

    // Only s2 should be processed
    expect(count).toBe(1);
    expect(provider.analyzeCalls).toBe(1);
  });

  it('returns 0 when no provider', async () => {
    insertTestSession('claude', 's1');
    const service = new AnalyzerService(db, config, analyzerConfig);
    const count = await service.processQueue();
    expect(count).toBe(0);
  });

  it('returns 0 when queue is empty', async () => {
    const { service } = createService();
    const count = await service.processQueue();
    expect(count).toBe(0);
  });

  it('respects limit parameter', async () => {
    for (let i = 0; i < 10; i++) {
      insertTestSession('claude', `s${i}`);
    }
    const { service, provider } = createService();

    const count = await service.processQueue(3);
    expect(count).toBe(3);
    expect(provider.analyzeCalls).toBe(3);
  });

  it('counts failures as non-success in processQueue', async () => {
    // s1 has later timestamp so it comes first in DESC order
    insertTestSession('claude', 's1');
    // Make s2 have earlier timestamp so it comes second
    const sessionDir = join(tmpDir, 'sessions');
    const fp2 = join(sessionDir, 's2.jsonl');
    writeFileSync(fp2, JSON.stringify({
      type: 'user',
      timestamp: '2026-07-17T07:00:00.000Z',
      message: { role: 'user', content: 'Second session' },
    }) + '\n');
    upsertSession(db, {
      sessionId: 's2', tool: 'claude', projectPath: '/test', projectSlug: 'test',
      filePath: fp2, firstActivity: '2026-07-17T06:00:00.000Z',
      lastActivity: '2026-07-17T07:00:00.000Z', goalSeed: 'Second', messageCount: 5, parseWarnings: 0,
    });

    // Provider fails on first call, succeeds on second
    let callCount = 0;
    const provider: LLMProvider & { analyzeCalls: number } = {
      name: 'mock:flaky',
      analyzeCalls: 0,
      async isAvailable() { return true; },
      async analyze(_digestText: string) {
        await tick();
        callCount++;
        provider.analyzeCalls++;
        if (callCount === 1) {
          throw new Error('First call fails');
        }
        return makeValidResult();
      },
    };

    const { service } = createService(provider);
    const count = await service.processQueue();

    // One fails, one succeeds -- successCount is 1
    expect(count).toBe(1);
    expect(provider.analyzeCalls).toBe(2);

    // Verify the aggregate: 1 failed + 1 successful
    const counts = getAnalyzerCounts(db);
    expect(counts.analyzed).toBe(1);
    expect(counts.failed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// stop
// ---------------------------------------------------------------------------
describe('AnalyzerService.stop', () => {
  it('prevents further processing after stop()', async () => {
    for (let i = 0; i < 5; i++) {
      insertTestSession('claude', `s${i}`);
    }

    const calls: number[] = [];
    const provider: LLMProvider & { analyzeCalls: number } = {
      name: 'mock:stoppable',
      analyzeCalls: 0,
      async isAvailable() { return true; },
      async analyze(_digestText: string) {
        provider.analyzeCalls++;
        calls.push(provider.analyzeCalls);
        return makeValidResult();
      },
    };

    const service = new AnalyzerService(db, config, analyzerConfig);
    (service as any).provider = provider;

    // Stop immediately
    service.stop();
    const count = await service.processQueue();

    expect(count).toBe(0);
    expect(provider.analyzeCalls).toBe(0);
  });

  it('processQueue returns 0 when aborted', async () => {
    insertTestSession('claude', 's1');
    const { service } = createService();
    service.stop();
    expect(await service.processQueue()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// getStatus
// ---------------------------------------------------------------------------
describe('AnalyzerService.getStatus', () => {
  it('returns correct counts with mixed states', async () => {
    insertTestSession('claude', 's1');
    insertTestSession('claude', 's2');
    insertTestSession('claude', 's3');
    insertTestSession('claude', 's4');

    // Manually set up analysis states
    const { upsertAnalysis: upsert } = await import('../../src/engine/schema.js');
    upsert(db, 'claude', 's1', makeValidResult());
    upsert(db, 'claude', 's2', makeValidResult());
    markAnalysisFailed(db, 'claude', 's3', 'error');
    // s4 is pending

    const { service } = createService();
    const status = service.getStatus();

    expect(status.analyzed).toBe(2);
    expect(status.failed).toBe(1);
    expect(status.pending).toBe(1);
    expect(status.isRunning).toBe(false);
    expect(status.provider).toBe('mock:test-model');
    expect(status.lastAnalyzedAt).toBeTruthy();
  });

  it('returns all zeros for empty database', () => {
    const { service } = createService();
    const status = service.getStatus();

    expect(status.analyzed).toBe(0);
    expect(status.failed).toBe(0);
    expect(status.pending).toBe(0);
    expect(status.lastAnalyzedAt).toBeNull();
  });

  it('returns null provider/model when no provider set', () => {
    const service = new AnalyzerService(db, config, analyzerConfig);
    const status = service.getStatus();

    expect(status.provider).toBeNull();
    expect(status.model).toBeNull();
  });

  it('reports isRunning correctly', async () => {
    const { service } = createService();

    // Not running before processQueue
    expect(service.getStatus().isRunning).toBe(false);

    // isRunning() method matches
    expect(service.isRunning()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------
describe('AnalyzerService rate limiting', () => {
  it('breaks out of queue when rate limit not met', async () => {
    // Set rate limit to 1 request per minute (60s interval)
    const slowConfig = {
      ...analyzerConfig,
      maxRequestsPerMinute: 1,
    };

    for (let i = 0; i < 3; i++) {
      insertTestSession('claude', `rate-s${i}`);
    }

    const provider = createMockProvider();
    const service = new AnalyzerService(db, config, slowConfig);
    (service as any).provider = provider;

    // First call should process 1 session (first one gets through since
    // lastRequestTime starts at 0, meaning elapsed is always >= minInterval).
    // The second session will hit the rate limit since only ~0ms elapsed.
    const count = await service.processQueue();

    // Should process only 1 before rate limit kicks in
    expect(count).toBe(1);
    expect(provider.analyzeCalls).toBe(1);
  });

  it('fast rate limit allows all sessions through', async () => {
    // 60000 RPM = 1ms interval -- effectively unlimited for mock tests
    const fastConfig = {
      ...analyzerConfig,
      maxRequestsPerMinute: 60_000,
    };

    insertTestSession('claude', 'fast-s1');
    insertTestSession('claude', 'fast-s2');

    const provider = createMockProvider();
    const service = new AnalyzerService(db, config, fastConfig);
    (service as any).provider = provider;

    const count = await service.processQueue();

    // Both should be processed with near-zero interval
    expect(count).toBe(2);
    expect(provider.analyzeCalls).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// initialize
// ---------------------------------------------------------------------------
describe('AnalyzerService.initialize', () => {
  it('returns false when routing policy is none', async () => {
    const noneConfig = { ...analyzerConfig, routingPolicy: 'none' as const };
    const service = new AnalyzerService(db, config, noneConfig);
    const available = await service.initialize();
    expect(available).toBe(false);
  });

  it('returns false when local Ollama is not running', async () => {
    const localConfig = {
      ...analyzerConfig,
      routingPolicy: 'local' as const,
      local: { baseUrl: 'http://127.0.0.1:1', model: 'test', timeoutMs: 500 },
    };
    const service = new AnalyzerService(db, config, localConfig);
    const available = await service.initialize();
    expect(available).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------
describe('AnalyzerService edge cases', () => {
  it('handles codex session (metadata-only digest)', async () => {
    // Codex session file is not read (metadata-only digest), but file must exist for session
    const fp = join(tmpDir, 'sessions', 'codex-s1.jsonl');
    mkdirSync(join(tmpDir, 'sessions'), { recursive: true });
    writeFileSync(fp, '');

    upsertSession(db, {
      sessionId: 'codex-s1',
      tool: 'codex',
      projectPath: '/test',
      projectSlug: 'test',
      filePath: fp,
      firstActivity: '2026-07-17T08:00:00.000Z',
      lastActivity: '2026-07-17T09:00:00.000Z',
      goalSeed: 'Fix CI',
      messageCount: 5,
      parseWarnings: 0,
    });

    const { service } = createService();
    const record = await service.analyzeSession('codex', 'codex-s1');

    expect(record).not.toBeNull();
    expect(record!.refinedGoal).toBe('Build the authentication module');
  });

  it('multiple analyzeSession calls update the same record', async () => {
    insertTestSession('claude', 's1');

    const provider1 = createMockProvider({ result: makeValidResult({ loop_title: 'First Pass' }) });
    const service1 = new AnalyzerService(db, config, analyzerConfig);
    (service1 as any).provider = provider1;
    await service1.analyzeSession('claude', 's1');

    const provider2 = createMockProvider({ result: makeValidResult({ loop_title: 'Second Pass' }) });
    const service2 = new AnalyzerService(db, config, analyzerConfig);
    (service2 as any).provider = provider2;
    await service2.analyzeSession('claude', 's1');

    const record = getAnalysis(db, 'claude', 's1');
    expect(record!.loopTitle).toBe('Second Pass');

    // Should still be just 1 row
    const count = (db.prepare('SELECT COUNT(*) as cnt FROM analysis_results WHERE session_id = ?').get('s1') as { cnt: number }).cnt;
    expect(count).toBe(1);
  });

  it('analyzer counts reflect successful re-analysis after failure', async () => {
    insertTestSession('claude', 's1');

    // First: fail
    markAnalysisFailed(db, 'claude', 's1', 'first attempt failed');
    let counts = getAnalyzerCounts(db);
    expect(counts.failed).toBe(1);
    expect(counts.analyzed).toBe(0);

    // Second: succeed (upsert overwrites the failure)
    const { upsertAnalysis: upsert } = await import('../../src/engine/schema.js');
    upsert(db, 'claude', 's1', makeValidResult());
    counts = getAnalyzerCounts(db);
    expect(counts.failed).toBe(0);
    expect(counts.analyzed).toBe(1);
  });
});
