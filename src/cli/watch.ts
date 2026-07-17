/**
 * `loops watch` command.
 *
 * File-watcher emitting session-appeared / went-idle / orphan-status-changed
 * events to stdout. Clean SIGINT shutdown.
 *
 * Refactored in Phase 3 to consume SessionActivityMonitor —
 * same watcher service used by the Electron main process.
 */

import type { LoopsConfig } from '../types.js';
import { getAllAdapters } from '../adapters/index.js';
import { Indexer, querySessions, detectOrphans, resolvePreset } from '../engine/index.js';
import { SessionActivityMonitor } from '../engine/activity-monitor.js';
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

export async function runWatch(
  callback: WatchCallback,
  configOverride?: Partial<LoopsConfig>,
): Promise<{ stop: () => void }> {
  const config = resolveConfig(configOverride);
  const adapters = getAllAdapters();
  const indexer = new Indexer(adapters, config);

  await indexer.index((evt) => {
    if (evt.type === 'complete') {
      callback({ type: 'info', message: evt.message, timestamp: new Date().toISOString() });
    }
  });

  const knownSessions = new Map<string, { live: boolean; lastActivity: string }>();
  const knownOrphans = new Set<string>();

  // Initial scan
  const initialRange = resolvePreset('today');
  const sessions = querySessions(indexer.getDb(), initialRange, config);
  for (const s of sessions) {
    knownSessions.set(s.sessionId, { live: s.live, lastActivity: s.lastActivity });
  }

  // Detect orphans on first scan
  const initialOrphans = detectOrphans(indexer.getDb(), initialRange, config);
  for (const o of initialOrphans) {
    if (o.reason === 'dead_with_pending_todos') {
      knownOrphans.add(o.session.sessionId);
      callback({
        type: 'orphan_detected', tool: o.session.tool, sessionId: o.session.sessionId,
        project: o.session.projectSlug,
        message: `Orphan detected: [${o.session.tool}] ${o.session.projectSlug} - ${o.description}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  callback({ type: 'info', message: `Watching ${sessions.length} sessions. Monitoring for changes...`, timestamp: new Date().toISOString() });

  // Use SessionActivityMonitor for file watching
  const monitor = new SessionActivityMonitor({
    adapters,
    config,
    debounceMs: 1000,
    idleThresholdMs: config.livenessThresholdMinutes * 60_000,
    idleCheckIntervalMs: 60_000,
  });

  // On any activity event, re-index and diff sessions
  const reindex = async () => {
    try {
      await indexer.index();
      // Refresh todayRange each cycle
      const currentRange = resolvePreset('today');
      const currentSessions = querySessions(indexer.getDb(), currentRange, config);

      for (const s of currentSessions) {
        const prev = knownSessions.get(s.sessionId);
        if (!prev) {
          callback({ type: 'session_appeared', tool: s.tool, sessionId: s.sessionId, project: s.projectSlug, message: `New session: [${s.tool}] ${s.projectSlug}${s.goalSeed ? ` - ${s.goalSeed.slice(0, 80)}` : ''}`, timestamp: new Date().toISOString() });
        } else if (prev.live && !s.live) {
          callback({ type: 'session_went_idle', tool: s.tool, sessionId: s.sessionId, project: s.projectSlug, message: `Session went idle: [${s.tool}] ${s.projectSlug}`, timestamp: new Date().toISOString() });
        } else if (s.lastActivity !== prev.lastActivity) {
          callback({ type: 'session_updated', tool: s.tool, sessionId: s.sessionId, project: s.projectSlug, message: `Session updated: [${s.tool}] ${s.projectSlug}`, timestamp: new Date().toISOString() });
        }
        knownSessions.set(s.sessionId, { live: s.live, lastActivity: s.lastActivity });
      }

      // Orphan detection
      const orphans = detectOrphans(indexer.getDb(), currentRange, config);
      for (const o of orphans) {
        if (o.reason === 'dead_with_pending_todos' && !knownOrphans.has(o.session.sessionId)) {
          knownOrphans.add(o.session.sessionId);
          callback({ type: 'orphan_detected', tool: o.session.tool, sessionId: o.session.sessionId, project: o.session.projectSlug, message: `Orphan detected: [${o.session.tool}] ${o.session.projectSlug} - ${o.description}`, timestamp: new Date().toISOString() });
        }
      }
    } catch { /* swallow during watch */ }
  };

  // Wire monitor events to re-index
  monitor.on('session-active', () => { reindex(); });
  monitor.on('session-idle', () => { reindex(); });

  // Start the monitor
  await monitor.start();

  // Periodic idle check timer for transitions without fs events
  const idleCheckInterval = setInterval(reindex, 60_000);

  const stop = () => {
    clearInterval(idleCheckInterval);
    monitor.stop();
    indexer.close();
  };

  return { stop };
}
