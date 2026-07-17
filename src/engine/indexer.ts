/**
 * Background indexer — newest-first session indexing into SQLite.
 *
 * Design goals:
 * 1. Index today's sessions first, then walk backward through history.
 *    A `loops scan` for today is complete within seconds even while
 *    months of backlog are still indexing.
 * 2. Incremental: re-index only changed/appended files (track file
 *    size/mtime offsets; JSONL files append — resume parsing from
 *    the last byte offset).
 * 3. Progress is queryable: "indexed back to <date>", counts.
 */

import type Database from 'better-sqlite3';
import type { LoopsConfig } from '../types.js';
import type { IndexerProgress } from '../types.js';
import type { SessionAdapter, DiscoveredSession, ParsedSession } from '../adapters/types.js';
import {
  openDatabase,
  upsertSession,
  replaceTodos,
  updateIndexerProgress,
  getIndexerProgress,
} from './schema.js';
import { statFileSync } from '../fs/readonly.js';

/** Sort sessions newest-first by lastModified. */
function sortNewestFirst(sessions: DiscoveredSession[]): DiscoveredSession[] {
  return [...sessions].sort((a, b) => {
    const ta = new Date(a.lastModified).getTime();
    const tb = new Date(b.lastModified).getTime();
    return tb - ta; // Descending — newest first
  });
}

/**
 * Check if a session needs re-indexing based on stored progress.
 *
 * For file-per-session tools (Claude, Codex): checks file size/mtime
 * against stored progress. Supports incremental parsing from byte offset.
 *
 * For single-DB tools (opencode): multiple sessions share one file path.
 * We track progress per-session (using session-specific key) and check
 * whether the DB's mtime has changed since the session was last indexed.
 */
function needsReindex(
  db: Database.Database,
  session: DiscoveredSession,
): { needed: boolean; incremental: { lastSize: number; byteOffset: number; lastMtime: string } | undefined } {
  // For DB-backed tools (opencode), use a session-specific progress key
  // since many sessions share one file path.
  const progressKey = session.tool === 'opencode'
    ? `opencode:${session.sessionId}`
    : session.filePath;

  const progress = getIndexerProgress(db, progressKey);

  if (!progress) {
    return { needed: true, incremental: undefined };
  }

  const currentStat = statFileSync(session.filePath);
  if (!currentStat) {
    return { needed: false, incremental: undefined };
  }

  // For DB-backed tools: re-index if the DB file mtime changed
  if (session.tool === 'opencode') {
    if (currentStat.mtime.toISOString() !== progress.lastMtime) {
      return { needed: true, incremental: undefined };
    }
    return { needed: false, incremental: undefined };
  }

  // File unchanged — skip
  if (
    currentStat.size === progress.fileSize &&
    currentStat.mtime.toISOString() === progress.lastMtime
  ) {
    return { needed: false, incremental: undefined };
  }

  // File grew (append) — incremental parse from byte offset
  if (currentStat.size > progress.fileSize) {
    return {
      needed: true,
      incremental: {
        lastSize: progress.fileSize,
        byteOffset: progress.byteOffset,
        lastMtime: progress.lastMtime,
      },
    };
  }

  // File shrunk or mtime changed — full re-parse
  return { needed: true, incremental: undefined };
}

/** Callback for indexer progress updates. */
export type IndexerCallback = (event: {
  type: 'progress' | 'session_indexed' | 'complete' | 'error';
  message: string;
  progress?: IndexerProgress;
  session?: ParsedSession;
}) => void;

export class Indexer {
  private db: Database.Database;
  private adapters: SessionAdapter[];
  private config: LoopsConfig;
  private running = false;
  private abortController: AbortController | null = null;

  constructor(adapters: SessionAdapter[], config: LoopsConfig, db?: Database.Database) {
    this.adapters = adapters;
    this.config = config;
    this.db = db || openDatabase(config);
  }

  getDb(): Database.Database {
    return this.db;
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Run a full index pass — newest-first across all adapters.
   * Yields progress events via callback.
   */
  async index(callback?: IndexerCallback): Promise<IndexerProgress> {
    if (this.running) {
      return this.getProgress();
    }

    this.running = true;
    this.abortController = new AbortController();

    let totalFiles = 0;
    let indexedFiles = 0;
    let oldestDate: string | null = null;

    try {
      // Discover all sessions across all adapters
      const allSessions: DiscoveredSession[] = [];

      for (const adapter of this.adapters) {
        try {
          const discovered = await adapter.discover(this.config);
          allSessions.push(...discovered);
        } catch (err) {
          callback?.({
            type: 'error',
            message: `Discovery failed for ${adapter.tool}: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      totalFiles = allSessions.length;

      // Sort newest-first
      const sorted = sortNewestFirst(allSessions);

      // Index each session
      for (const session of sorted) {
        if (this.abortController.signal.aborted) break;

        const { needed, incremental } = needsReindex(this.db, session);

        if (!needed) {
          indexedFiles++;
          continue;
        }

        // Find the right adapter for this session
        const adapter = this.adapters.find(a => a.tool === session.tool);
        if (!adapter) continue;

        try {
          const parsed = await adapter.parse(session, this.config, incremental);

          if (parsed) {
            this.persistParsedSession(parsed, session, !incremental);

            callback?.({
              type: 'session_indexed',
              message: `Indexed ${session.tool}:${session.sessionId.slice(0, 8)}`,
              session: parsed,
            });
          }

          // Track the oldest date indexed
          const sessionDate = session.lastModified.slice(0, 10);
          if (!oldestDate || sessionDate < oldestDate) {
            oldestDate = sessionDate;
          }

          indexedFiles++;

          // Emit progress periodically
          if (indexedFiles % 50 === 0 || indexedFiles === totalFiles) {
            callback?.({
              type: 'progress',
              message: `Indexed ${indexedFiles}/${totalFiles} (back to ${oldestDate})`,
              progress: {
                totalFiles,
                indexedFiles,
                indexedBackTo: oldestDate,
                isRunning: true,
                lastUpdated: new Date().toISOString(),
              },
            });
          }
        } catch (err) {
          callback?.({
            type: 'error',
            message: `Parse failed for ${session.filePath}: ${err instanceof Error ? err.message : String(err)}`,
          });
          indexedFiles++;
        }
      }

      const progress: IndexerProgress = {
        totalFiles,
        indexedFiles,
        indexedBackTo: oldestDate,
        isRunning: false,
        lastUpdated: new Date().toISOString(),
      };

      callback?.({
        type: 'complete',
        message: `Indexing complete: ${indexedFiles}/${totalFiles} files`,
        progress,
      });

      return progress;
    } finally {
      this.running = false;
      this.abortController = null;
    }
  }

  /** Index only sessions from today (for fast first-run). */
  async indexToday(callback?: IndexerCallback): Promise<IndexerProgress> {
    if (this.running) return this.getProgress();

    this.running = true;
    const today = new Date().toISOString().slice(0, 10);
    let totalFiles = 0;
    let indexedFiles = 0;

    try {
      for (const adapter of this.adapters) {
        try {
          const discovered = await adapter.discover(this.config);
          const todaySessions = discovered.filter(s =>
            s.lastModified.startsWith(today)
          );

          totalFiles += todaySessions.length;
          const sorted = sortNewestFirst(todaySessions);

          for (const session of sorted) {
            const { needed, incremental } = needsReindex(this.db, session);

            if (!needed) {
              indexedFiles++;
              continue;
            }

            try {
              const parsed = await adapter.parse(session, this.config, incremental);
              if (parsed) {
                this.persistParsedSession(parsed, session, !incremental);
              }
              indexedFiles++;
            } catch {
              indexedFiles++;
            }
          }
        } catch {
          // Skip failed adapter
        }
      }

      return {
        totalFiles,
        indexedFiles,
        indexedBackTo: today,
        isRunning: false,
        lastUpdated: new Date().toISOString(),
      };
    } finally {
      this.running = false;
    }
  }

  /** Stop an in-progress indexing run. */
  stop(): void {
    this.abortController?.abort();
  }

  /** Get current indexer progress from the database. */
  getProgress(): IndexerProgress {
    const totalRow = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM indexer_progress'
    ).get() as { cnt: number };

    const sessionRow = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM sessions'
    ).get() as { cnt: number };

    const oldestRow = this.db.prepare(
      'SELECT MIN(last_activity) as oldest FROM sessions'
    ).get() as { oldest: string | null };

    const latestRow = this.db.prepare(
      'SELECT MAX(last_indexed) as latest FROM indexer_progress'
    ).get() as { latest: string | null };

    return {
      totalFiles: totalRow.cnt,
      indexedFiles: sessionRow.cnt,
      indexedBackTo: oldestRow.oldest?.slice(0, 10) ?? null,
      isRunning: this.running,
      lastUpdated: latestRow.latest,
    };
  }

  /** Close the database. */
  close(): void {
    this.db.close();
  }

  /** Persist a parsed session and its todos into the database.
   *  @param isFullReparse - true when the entire file was re-parsed (not incremental).
   *    On full reparse, if no todos were found, existing todo rows are cleared so
   *    stale data from a previous parse does not survive. */
  private persistParsedSession(parsed: ParsedSession, session: DiscoveredSession, isFullReparse = false): void {
    upsertSession(this.db, {
      sessionId: session.sessionId,
      tool: session.tool,
      projectPath: parsed.projectPathOverride || session.projectPath,
      projectSlug: session.projectSlug,
      filePath: session.filePath,
      firstActivity: parsed.firstActivity,
      lastActivity: parsed.lastActivity,
      goalSeed: parsed.goalSeed,
      messageCount: parsed.messageCount,
      parseWarnings: parsed.parseWarnings,
      isIncremental: !isFullReparse,
    });

    if (parsed.latestTodos) {
      replaceTodos(
        this.db,
        session.sessionId,
        session.tool,
        parsed.latestTodos.todos.map((t, i) => ({
          content: t.content,
          status: t.status,
          activeForm: t.activeForm,
          priority: t.priority,
          position: i,
        })),
        parsed.latestTodos.timestamp,
      );
    } else if (isFullReparse) {
      // Full reparse found no TodoWrite — clear any stale todos from a
      // previous index run. Uses current time as the "empty" snapshot timestamp.
      replaceTodos(this.db, session.sessionId, session.tool, [], new Date().toISOString());
    }

    // Update indexer progress — use session-specific key for DB-backed tools
    const currentStat = statFileSync(session.filePath);
    const progressKey = session.tool === 'opencode'
      ? `opencode:${session.sessionId}`
      : session.filePath;
    updateIndexerProgress(this.db, {
      filePath: progressKey,
      tool: session.tool,
      fileSize: currentStat?.size ?? session.fileSize,
      byteOffset: currentStat?.size ?? session.fileSize,
      lastMtime: currentStat?.mtime.toISOString() ?? session.lastModified,
      sessionId: session.sessionId,
    });
  }
}
