/**
 * `loops watch` command.
 *
 * File-watcher emitting session-appeared / went-idle / orphan-status-changed
 * events to stdout. Clean SIGINT shutdown.
 *
 * Uses chokidar for reliable recursive file watching on Linux.
 * chokidar chosen over Node's fs.watch because:
 * - fs.watch on Linux uses inotify per-directory, which is unreliable for
 *   deeply nested dirs and has system-wide watch limits (fs.inotify.max_user_watches).
 * - chokidar batches events, handles rename/unlink race conditions, and is
 *   battle-tested in production (used by webpack, vite, etc.).
 */

import { watch as chokidarWatch, type FSWatcher } from 'chokidar';
import type { LoopsConfig } from '../types.js';
import { getAllAdapters } from '../adapters/index.js';
import { Indexer, querySessions, detectOrphans, resolvePreset } from '../engine/index.js';
import { resolveConfig } from '../config.js';

export interface WatchEvent {
  type: 'session_appeared' | 'session_updated' | 'session_went_idle' | 'orphan_detected' | 'info';
  tool?: string;
  sessionId?: string;
  project?: string;
  message: string;
  timestamp: string;
}

export type WatchCallback = (event: WatchEvent) => void;

/** Run the watch command. Returns a cleanup function. */
export async function runWatch(
  callback: WatchCallback,
  configOverride?: Partial<LoopsConfig>,
): Promise<{ stop: () => void }> {
  const config = resolveConfig(configOverride);
  const adapters = getAllAdapters();
  const indexer = new Indexer(adapters, config);

  // Initial index
  await indexer.index((evt) => {
    if (evt.type === 'complete') {
      callback({
        type: 'info',
        message: evt.message,
        timestamp: new Date().toISOString(),
      });
    }
  });

  // Track known sessions for change detection
  const knownSessions = new Map<string, { live: boolean; lastActivity: string }>();
  const todayRange = resolvePreset('today');
  const sessions = querySessions(indexer.getDb(), todayRange, config);
  for (const s of sessions) {
    knownSessions.set(s.sessionId, { live: s.live, lastActivity: s.lastActivity });
  }

  callback({
    type: 'info',
    message: `Watching ${sessions.length} sessions. Monitoring for changes...`,
    timestamp: new Date().toISOString(),
  });

  // Collect watch paths from all adapters
  const watchPaths: string[] = [];
  for (const adapter of adapters) {
    watchPaths.push(...adapter.getWatchPaths(config));
  }

  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const reindex = async () => {
    try {
      await indexer.index();
      const currentSessions = querySessions(indexer.getDb(), todayRange, config);

      for (const s of currentSessions) {
        const prev = knownSessions.get(s.sessionId);

        if (!prev) {
          // New session appeared
          callback({
            type: 'session_appeared',
            tool: s.tool,
            sessionId: s.sessionId,
            project: s.projectSlug,
            message: `New session: [${s.tool}] ${s.projectSlug}${s.goalSeed ? ` - ${s.goalSeed.slice(0, 80)}` : ''}`,
            timestamp: new Date().toISOString(),
          });
        } else if (prev.live && !s.live) {
          // Session went idle/dead
          callback({
            type: 'session_went_idle',
            tool: s.tool,
            sessionId: s.sessionId,
            project: s.projectSlug,
            message: `Session went idle: [${s.tool}] ${s.projectSlug}`,
            timestamp: new Date().toISOString(),
          });
        } else if (s.lastActivity !== prev.lastActivity) {
          // Session updated
          callback({
            type: 'session_updated',
            tool: s.tool,
            sessionId: s.sessionId,
            project: s.projectSlug,
            message: `Session updated: [${s.tool}] ${s.projectSlug}`,
            timestamp: new Date().toISOString(),
          });
        }

        knownSessions.set(s.sessionId, { live: s.live, lastActivity: s.lastActivity });
      }

      // Check for new orphans
      const orphans = detectOrphans(indexer.getDb(), todayRange, config);
      for (const o of orphans) {
        if (o.reason === 'dead_with_pending_todos') {
          const prev = knownSessions.get(o.session.sessionId);
          if (prev?.live) {
            callback({
              type: 'orphan_detected',
              tool: o.session.tool,
              sessionId: o.session.sessionId,
              project: o.session.projectSlug,
              message: `Orphan detected: [${o.session.tool}] ${o.session.projectSlug} - ${o.description}`,
              timestamp: new Date().toISOString(),
            });
          }
        }
      }
    } catch {
      // Swallow errors during watch — don't crash
    }
  };

  if (watchPaths.length > 0) {
    watcher = chokidarWatch(watchPaths, {
      ignoreInitial: true,
      persistent: true,
      depth: 10,
      // Debounce via awaitWriteFinish to avoid re-indexing on every JSONL line
      awaitWriteFinish: {
        stabilityThreshold: 2000,
        pollInterval: 500,
      },
    });

    watcher.on('change', () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(reindex, 3000);
    });

    watcher.on('add', () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(reindex, 1000);
    });
  }

  const stop = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    watcher?.close();
    indexer.close();
  };

  return { stop };
}
