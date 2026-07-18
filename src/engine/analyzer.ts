/**
 * Analyzer service -- processes un-analyzed sessions through the LLM pipeline.
 *
 * Orchestrates: digest generation -> LLM analysis -> DB persistence.
 * Rate-limited, stoppable, and backward-compatible with Tier-0.
 */

import type Database from 'better-sqlite3';
import type { AnalyzerConfig, LoopsConfig, AnalysisRecord, AnalyzerStatus, Session } from '../types.js';
import type { LLMProvider } from './llm/provider.js';
import { validateAnalysisResult } from './llm/provider.js';
import { resolveProvider } from './llm/routing.js';
import { generateDigest, digestToPromptText } from './digest.js';
import { getDigest, upsertDigest, getAnalysis, upsertAnalysis, markAnalysisFailed, getUnanalyzedSessions, getAnalyzerCounts } from './schema.js';
import { getSession } from './query.js';

export class AnalyzerService {
  private db: Database.Database;
  private config: LoopsConfig;
  private analyzerConfig: AnalyzerConfig;
  private provider: LLMProvider | null = null;
  private running = false;
  private aborted = false;
  private lastRequestTime = 0;

  constructor(db: Database.Database, config: LoopsConfig, analyzerConfig: AnalyzerConfig) {
    this.db = db;
    this.config = config;
    this.analyzerConfig = analyzerConfig;
  }

  /** Initialize provider based on routing policy. Returns true if a provider is available. */
  async initialize(): Promise<boolean> {
    this.provider = await resolveProvider(this.analyzerConfig);
    return this.provider !== null;
  }

  /** Process queue of un-analyzed sessions. Returns number successfully analyzed. */
  async processQueue(limit = 20): Promise<number> {
    if (!this.provider || this.aborted) return 0;

    this.running = true;
    let successCount = 0;

    try {
      const queue = getUnanalyzedSessions(this.db, limit);

      for (const entry of queue) {
        if (this.aborted) break;

        // Rate limiting: skip if too soon, let the next cycle handle it
        if (this.lastRequestTime > 0) {
          const minIntervalMs = 60_000 / this.analyzerConfig.maxRequestsPerMinute;
          const elapsed = Date.now() - this.lastRequestTime;
          if (minIntervalMs >= 1 && elapsed < minIntervalMs) {
            // Not enough time has passed -- break out and let next cycle pick up
            break;
          }
        }

        const result = await this.analyzeSession(entry.tool, entry.sessionId);
        if (result) {
          successCount++;
        }
      }
    } finally {
      this.running = false;
    }

    return successCount;
  }

  /** Analyze a single session. Returns the analysis record or null on failure. */
  async analyzeSession(tool: string, sessionId: string): Promise<AnalysisRecord | null> {
    if (!this.provider) return null;

    try {
      // Fetch session from DB
      const session = getSession(this.db, tool, sessionId, this.config);
      if (!session) return null;

      // Generate digest
      const digest = await generateDigest(session, this.analyzerConfig);

      // Convert to prompt text
      const promptText = digestToPromptText(digest);

      // Store digest in DB (messageCount as content offset proxy)
      upsertDigest(this.db, tool, sessionId, session.messageCount, JSON.stringify(digest));

      // Call LLM provider
      this.lastRequestTime = Date.now();
      const rawResult = await this.provider.analyze(promptText);

      // Double-check validation (provider should already validate, but defense-in-depth)
      const validated = validateAnalysisResult(rawResult);
      if (!validated) {
        markAnalysisFailed(this.db, tool, sessionId, 'Post-provider validation failed: result did not match expected shape');
        return null;
      }

      // Persist result
      upsertAnalysis(this.db, tool, sessionId, validated);

      // Read back as AnalysisRecord
      const record = getAnalysis(this.db, tool, sessionId);
      return record;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      markAnalysisFailed(this.db, tool, sessionId, message);
      return null;
    }
  }

  /** Get current analyzer status for UI display. */
  getStatus(): AnalyzerStatus {
    const counts = getAnalyzerCounts(this.db);

    // Find the most recent successful analysis timestamp
    let lastAnalyzedAt: string | null = null;
    if (counts.analyzed > 0) {
      const row = this.db.prepare(
        'SELECT analyzed_at FROM analysis_results WHERE analysis_failed = 0 ORDER BY analyzed_at DESC LIMIT 1'
      ).get() as { analyzed_at: string } | undefined;
      lastAnalyzedAt = row?.analyzed_at ?? null;
    }

    return {
      analyzed: counts.analyzed,
      pending: counts.pending,
      failed: counts.failed,
      isRunning: this.running,
      lastAnalyzedAt,
      provider: this.provider?.name ?? null,
      model: this.provider?.name ?? null,
    };
  }

  /** Stop processing. */
  stop(): void {
    this.aborted = true;
  }

  /** Check if running. */
  isRunning(): boolean {
    return this.running;
  }
}
