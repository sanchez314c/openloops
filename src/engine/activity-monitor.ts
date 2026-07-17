/**
 * SessionActivityMonitor — event-emitting watcher service.
 *
 * Wraps chokidar file watching as an EventEmitter that detects which
 * agent session is currently active based on transcript file appends.
 *
 * Events:
 * - 'session-active': a session's transcript file was appended to
 * - 'session-idle': a previously active session has gone idle
 * - 'activity-shifted': activity moved from one session to another
 *
 * Read-only guarantee: only watches and stats files, never writes.
 * Both the CLI watch command and the main process consume the same service.
 */

import { EventEmitter } from 'node:events';
import { watch as chokidarWatch, type FSWatcher } from 'chokidar';
import type { LoopsConfig, AgentTool, ActivityEvent } from '../types.js';
import type { SessionAdapter } from '../adapters/types.js';

/** Per-session tracking state. */
interface SessionTrack {
  tool: AgentTool;
  sessionId: string;
  filePath: string;
  lastActiveAt: number; // epoch ms
}

export interface SessionActivityMonitorOptions {
  /** Adapters to discover session store paths. */
  adapters: SessionAdapter[];
  /** Configuration. */
  config: LoopsConfig;
  /** Debounce ms for file change events. Default 500. */
  debounceMs?: number;
  /** Idle threshold ms. Sessions with no append beyond this are idle. Default 120000 (2min). */
  idleThresholdMs?: number;
  /** Idle check interval ms. Default 30000 (30s). */
  idleCheckIntervalMs?: number;
}

export class SessionActivityMonitor extends EventEmitter {
  private watcher: FSWatcher | null = null;
  private sessions = new Map<string, SessionTrack>();
  private currentActiveKey: string | null = null;
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private idleCheckInterval: ReturnType<typeof setInterval> | null = null;
  private state: 'idle' | 'running' | 'stopped' = 'idle';

  private readonly adapters: SessionAdapter[];
  private readonly config: LoopsConfig;
  private readonly debounceMs: number;
  private readonly idleThresholdMs: number;
  private readonly idleCheckIntervalMs: number;

  constructor(options: SessionActivityMonitorOptions) {
    super();
    this.adapters = options.adapters;
    this.config = options.config;
    this.debounceMs = options.debounceMs ?? 500;
    this.idleThresholdMs = options.idleThresholdMs ?? 120_000;
    this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? 30_000;
  }

  /** Get the currently active session key, or null. */
  getCurrentActiveKey(): string | null {
    return this.currentActiveKey;
  }

  /** Get the currently active session info, or null. */
  getCurrentActive(): { tool: AgentTool; sessionId: string } | null {
    if (!this.currentActiveKey) return null;
    const session = this.sessions.get(this.currentActiveKey);
    if (!session) return null;
    return { tool: session.tool, sessionId: session.sessionId };
  }

  /** Start watching for activity. */
  async start(): Promise<void> {
    if (this.state !== 'idle') return;
    this.state = 'running';

    const watchPaths: string[] = [];
    for (const adapter of this.adapters) {
      watchPaths.push(...adapter.getWatchPaths(this.config));
    }

    if (watchPaths.length === 0) return;

    this.watcher = chokidarWatch(watchPaths, {
      ignoreInitial: true,
      persistent: true,
      depth: 10,
      awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 300 },
    });

    this.watcher.on('change', (filePath: string) => {
      this.handleFileChange(filePath);
    });

    this.watcher.on('add', (filePath: string) => {
      this.handleFileChange(filePath);
    });

    this.watcher.on('error', (error: unknown) => {
      console.error('[OpenLoops] Activity watcher error:', error);
    });

    // Periodic idle check
    this.idleCheckInterval = setInterval(() => {
      this.checkIdleSessions();
    }, this.idleCheckIntervalMs);
  }

  /** Stop watching. */
  async stop(): Promise<void> {
    if (this.state === 'stopped' || this.state === 'idle') {
      this.state = 'stopped';
      return;
    }
    this.state = 'stopped';
    if (this.idleCheckInterval) {
      clearInterval(this.idleCheckInterval);
      this.idleCheckInterval = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
    this.removeAllListeners();
  }

  /**
   * Handle a file change event.
   * Extracts tool/sessionId from the file path using adapters,
   * then debounces and emits activity events.
   */
  private handleFileChange(filePath: string): void {
    if (this.state !== 'running') return;
    // Identify which session this file belongs to
    const session = this.identifySession(filePath);
    if (!session) return;

    const key = `${session.tool}:${session.sessionId}`;

    // Debounce per-session
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);

    this.debounceTimers.set(key, setTimeout(() => {
      this.debounceTimers.delete(key);
      this.processActivity(key, session.tool, session.sessionId, filePath);
    }, this.debounceMs));
  }

  /** Process a debounced activity event. */
  private processActivity(
    key: string,
    tool: AgentTool,
    sessionId: string,
    filePath: string,
  ): void {
    if (this.state !== 'running') return;
    const now = Date.now();
    const track = this.sessions.get(key);

    if (!track) {
      this.sessions.set(key, {
        tool,
        sessionId,
        filePath,
        lastActiveAt: now,
      });
    } else {
      track.lastActiveAt = now;
    }

    const timestamp = new Date(now).toISOString();

    // Check if activity shifted from another session
    if (this.currentActiveKey && this.currentActiveKey !== key) {
      const prevTrack = this.sessions.get(this.currentActiveKey);
      const event: ActivityEvent = {
        type: 'activity-shifted',
        tool,
        sessionId,
        previousSession: prevTrack
          ? { tool: prevTrack.tool, sessionId: prevTrack.sessionId }
          : undefined,
        timestamp,
      };
      this.emit('activity-shifted', event);
    }

    this.currentActiveKey = key;

    const activeEvent: ActivityEvent = {
      type: 'session-active',
      tool,
      sessionId,
      timestamp,
    };
    this.emit('session-active', activeEvent);
  }

  /** Check for sessions that have gone idle. */
  private checkIdleSessions(): void {
    if (this.state !== 'running') return;
    const now = Date.now();
    for (const [key, track] of this.sessions) {
      const elapsed = now - track.lastActiveAt;
      if (elapsed >= this.idleThresholdMs) {
        const event: ActivityEvent = {
          type: 'session-idle',
          tool: track.tool,
          sessionId: track.sessionId,
          timestamp: new Date(now).toISOString(),
        };
        this.emit('session-idle', event);

        // If this was the active session, clear it
        if (this.currentActiveKey === key) {
          this.currentActiveKey = null;
        }

        // Remove from tracking (will re-add on next activity)
        this.sessions.delete(key);
      }
    }
  }

  private identifySession(
    filePath: string,
  ): { tool: AgentTool; sessionId: string } | null {
    for (const adapter of this.adapters) {
      const result = adapter.resolveActivityPath(filePath);
      if (result) return result;
    }
    return null;
  }

  /**
   * Simulate a file append for testing.
   * Allows tests to trigger activity events without real file I/O.
   * Bypasses the state check so tests can emit events without calling start().
   */
  simulateFileAppend(filePath: string): void {
    if (this.state === 'stopped') return;
    // Identify which session this file belongs to
    const session = this.identifySession(filePath);
    if (!session) return;

    const key = `${session.tool}:${session.sessionId}`;

    // Debounce per-session
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);

    this.debounceTimers.set(key, setTimeout(() => {
      this.debounceTimers.delete(key);
      this.processActivityForSimulation(key, session.tool, session.sessionId, filePath);
    }, this.debounceMs));
  }

  /** Process activity for simulation (bypasses running state check). */
  private processActivityForSimulation(
    key: string,
    tool: AgentTool,
    sessionId: string,
    filePath: string,
  ): void {
    if (this.state === 'stopped') return;
    const now = Date.now();
    const track = this.sessions.get(key);

    if (!track) {
      this.sessions.set(key, {
        tool,
        sessionId,
        filePath,
        lastActiveAt: now,
      });
    } else {
      track.lastActiveAt = now;
    }

    const timestamp = new Date(now).toISOString();

    if (this.currentActiveKey && this.currentActiveKey !== key) {
      const prevTrack = this.sessions.get(this.currentActiveKey);
      const event: ActivityEvent = {
        type: 'activity-shifted',
        tool,
        sessionId,
        previousSession: prevTrack
          ? { tool: prevTrack.tool, sessionId: prevTrack.sessionId }
          : undefined,
        timestamp,
      };
      this.emit('activity-shifted', event);
    }

    this.currentActiveKey = key;

    const activeEvent: ActivityEvent = {
      type: 'session-active',
      tool,
      sessionId,
      timestamp,
    };
    this.emit('session-active', activeEvent);
  }
}
