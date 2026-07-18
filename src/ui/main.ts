/**
 * OpenLoops Electron main process.
 *
 * Owns: BrowserWindow lifecycle, system tray, IPC handler wiring,
 * background indexer loop. All engine access is mediated here.
 */

import { app, BrowserWindow, ipcMain, Tray, Menu, shell, nativeImage, Notification } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { LoopsConfig, DateRangeQuery, AgentTool, LoopStateValue, NudgeDecision, NudgeConfig, NudgeRequest, AnalyzerConfig } from '../types.js';
import { resolveConfig } from '../config.js';
import { loadNudgeConfig, loadAnalyzerConfig, saveAnalyzerConfig, loadAnalyzerApiKey, saveAnalyzerApiKey } from '../config.js';
import { Indexer, type IndexerCallback } from '../engine/indexer.js';
import { querySessions, getSession, getSessionCount, getSessionCountByTool } from '../engine/query.js';
import { detectOrphans } from '../engine/orphan.js';
import { getAllAdapters } from '../adapters/index.js';
import { getLoopState, setLoopState, getLoopStates, getLoopStatesBulk } from '../engine/loop-state.js';
import { insertNudge, resolveNudge, getLastNudgeForSession, getLastNudgeGlobal, getNudgeHistory, getPendingNudgeCount } from '../engine/schema.js';
import { generateBrief } from '../engine/brief.js';
import { classifySessions, loadClassifierConfig } from '../engine/classifier.js';
import type { ClassifierConfig } from '../engine/classifier.js';
import { evaluateNudge, generateHandoffNote } from '../engine/nudge-evaluator.js';
import type { EvalLoop, ActivityLocus, EvalState } from '../engine/nudge-evaluator.js';
import { SessionActivityMonitor } from '../engine/activity-monitor.js';
import { AnalyzerService } from '../engine/analyzer.js';
import { detectOllamaRuntime } from '../engine/llm/routing.js';
import { IPC_CHANNELS } from './ipc-channels.js';

// ESM __dirname equivalent
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// IPC input validation helpers
// ---------------------------------------------------------------------------
const VALID_TOOLS = new Set<string>(['claude', 'codex', 'opencode']);
const VALID_STATES = new Set<string>(['open', 'urgent', 'parked', 'snoozed', 'resolved', 'dismissed']);

function assertTool(v: unknown): asserts v is AgentTool {
  if (typeof v !== 'string' || !VALID_TOOLS.has(v)) {
    throw new Error(`Invalid tool: ${String(v).slice(0, 50)}`);
  }
}

function assertState(v: unknown): asserts v is LoopStateValue {
  if (typeof v !== 'string' || !VALID_STATES.has(v)) {
    throw new Error(`Invalid state: ${String(v).slice(0, 50)}`);
  }
}

function assertSessionId(v: unknown): asserts v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 256) {
    throw new Error('Invalid session ID');
  }
}

function assertDateRange(v: unknown): asserts v is DateRangeQuery {
  if (v != null && typeof v !== 'object') {
    throw new Error('Invalid date range');
  }
}

const VALID_NUDGE_DECISIONS = new Set<string>(['park', 'switch', 'snooze', 'dismissed']);

function assertNudgeDecision(v: unknown): asserts v is NudgeDecision {
  if (typeof v !== 'string' || !VALID_NUDGE_DECISIONS.has(v)) {
    throw new Error(`Invalid nudge decision: ${String(v).slice(0, 50)}`);
  }
}

function assertPositiveInt(v: unknown, name: string): asserts v is number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
    throw new Error(`Invalid ${name}: must be a positive integer`);
  }
}

/** Allowed app origin for sender verification. */
function getAppOrigin(): string {
  return 'file://';
}

/** Verify IPC sender is the app's own renderer. */
function verifySender(event: Electron.IpcMainInvokeEvent): void {
  const senderUrl = event.senderFrame?.url ?? '';
  if (!senderUrl.startsWith(getAppOrigin())) {
    throw new Error('IPC request from unauthorized origin');
  }
}

/** Format minutes into human-readable duration. */
function formatDuration(totalMin: number): string {
  const m = Math.max(0, Math.round(totalMin));
  if (m < 60) return m + 'm';
  const h = m / 60;
  if (h < 24) return h.toFixed(1) + 'h';
  return (h / 24).toFixed(1) + 'd';
}

// Must be called before any getPath call
app.setName('OpenLoops');

// Linux-only transparent visuals flag
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-transparent-visuals');
}

// ------------------------------------------------------------------
// Globals
// ------------------------------------------------------------------
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let indexer: Indexer | null = null;
let db: Database.Database | null = null;
let config: LoopsConfig;
let reindexInterval: ReturnType<typeof setInterval> | null = null;
let nudgeInterval: ReturnType<typeof setInterval> | null = null;
let openLoopCount = 0;
let isQuitting = false;
let classifierConfig: ClassifierConfig;
let activityMonitor: SessionActivityMonitor | null = null;
let nudgeConfig: NudgeConfig;
let activeNudgeId: number | null = null;
let analyzerConfig: AnalyzerConfig;
let analyzerService: AnalyzerService | null = null;
let analyzerInterval: ReturnType<typeof setInterval> | null = null;

// ------------------------------------------------------------------
// Single instance lock
// ------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// ------------------------------------------------------------------
// Tray icon — 22x22 programmatic dot
// ------------------------------------------------------------------
function createTrayIcon(): Electron.NativeImage {
  const size = 22;
  const canvas = Buffer.alloc(size * size * 4, 0);

  // Draw a filled circle (teal-ish: R=0, G=200, B=180, A=255)
  const cx = size / 2;
  const cy = size / 2;
  const radius = size / 2 - 2;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= radius * radius) {
        const offset = (y * size + x) * 4;
        canvas[offset] = 0;       // R
        canvas[offset + 1] = 200; // G
        canvas[offset + 2] = 180; // B
        canvas[offset + 3] = 255; // A
      }
    }
  }

  return nativeImage.createFromBuffer(canvas, { width: size, height: size });
}

function updateTrayTooltip(): void {
  if (!tray) return;
  tray.setToolTip(`OpenLoops - ${openLoopCount} open loop${openLoopCount === 1 ? '' : 's'}`);
}

function buildTrayContextMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: mainWindow?.isVisible() ? 'Hide' : 'Show',
      click: () => {
        if (!mainWindow) return;
        if (mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    { type: 'separator' },
    {
      label: nudgeConfig?.doNotDisturb ? 'Disable Do Not Disturb' : 'Do Not Disturb',
      type: 'checkbox',
      checked: nudgeConfig?.doNotDisturb ?? false,
      click: () => {
        if (nudgeConfig) {
          nudgeConfig.doNotDisturb = !nudgeConfig.doNotDisturb;
          config.nudge = nudgeConfig;
          // Persist DND state
          if (db) {
            db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('dnd_enabled', ?)").run(
              nudgeConfig.doNotDisturb ? 'true' : 'false'
            );
          }
        }
        tray?.setContextMenu(buildTrayContextMenu());
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        app.quit();
      },
    },
  ]);
}

function setupTray(): void {
  try {
    const icon = createTrayIcon();
    tray = new Tray(icon);
    tray.setContextMenu(buildTrayContextMenu());
    updateTrayTooltip();

    tray.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible()) {
        mainWindow.hide();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
      // Rebuild context menu so Show/Hide label updates
      tray?.setContextMenu(buildTrayContextMenu());
    });
  } catch (err) {
    console.error('[OpenLoops] Tray creation failed, continuing without tray:', err);
    tray = null;
  }
}

// ------------------------------------------------------------------
// Window creation
// ------------------------------------------------------------------
function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // sandbox: false required — preload imports user ESM module (./ipc-channels.js)
      // which needs Node module resolution unavailable in sandboxed preloads.
      // The preload API surface is sandbox-safe (only contextBridge/ipcRenderer);
      // the limitation is Electron's ESM-in-sandbox support.
      // Defense-in-depth: will-navigate + setWindowOpenHandler + sender verification compensate.
      sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Navigation controls: deny-all beyond the packaged renderer
  mainWindow.webContents.on('will-navigate', (event, url) => {
    // Allow only the packaged file:// renderer origin
    if (!url.startsWith('file://')) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' as const };
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Refresh tray menu label on show/hide so Show/Hide stays accurate
  mainWindow.on('show', () => {
    tray?.setContextMenu(buildTrayContextMenu());
  });

  mainWindow.on('hide', () => {
    tray?.setContextMenu(buildTrayContextMenu());
  });

  // Hide instead of close when tray is active
  mainWindow.on('close', (event) => {
    if (tray && !isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
}

// ------------------------------------------------------------------
// Engine initialization
// ------------------------------------------------------------------
function initEngine(): void {
  config = resolveConfig();
  classifierConfig = loadClassifierConfig();
  const adapters = getAllAdapters();
  indexer = new Indexer(adapters, config);
  db = indexer.getDb();
}

// ------------------------------------------------------------------
// Background indexer with event forwarding
// ------------------------------------------------------------------
function sendIndexerEvent(event: Parameters<IndexerCallback>[0]): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(IPC_CHANNELS.INDEXER_EVENT, event);
}

async function runIndexToday(): Promise<void> {
  if (!indexer) return;

  await indexer.indexToday((event) => {
    sendIndexerEvent(event);
  });

  // Update orphan count for tray tooltip -- only count actionable orphans
  if (db) {
    try {
      const orphans = detectOrphans(db, {}, config);
      const allStates = getLoopStatesBulk(db, orphans.map(o => ({ tool: o.session.tool, sessionId: o.session.sessionId })));
      let actionable = 0;
      for (const o of orphans) {
        const key = `${o.session.tool}:${o.session.sessionId}`;
        const state = allStates.get(key);
        if (!state) { actionable++; continue; }
        if (state.state === 'resolved' || state.state === 'dismissed' || state.state === 'parked') continue;
        if (state.state === 'snoozed' && state.snoozeUntil && Date.parse(state.snoozeUntil) > Date.now()) continue;
        actionable++;
      }
      openLoopCount = actionable;
      updateTrayTooltip();
      tray?.setContextMenu(buildTrayContextMenu());
    } catch {
      // Non-critical — tooltip stays stale
    }
  }
}

function startBackgroundIndexer(): void {
  // Initial index on startup
  runIndexToday().catch((err) => {
    console.error('[OpenLoops] Initial indexing failed:', err);
  });

  // Re-index every 60 seconds
  reindexInterval = setInterval(() => {
    runIndexToday().catch((err) => {
      console.error('[OpenLoops] Periodic indexing failed:', err);
    });
  }, 60_000);
}

// ------------------------------------------------------------------
// Nudge daemon
// ------------------------------------------------------------------
function buildNudgeEvalState(): EvalState | null {
  if (!db) return null;

  // Get all urgent loops
  const urgentStates = getLoopStates(db, ['urgent']);
  const urgentLoops: EvalLoop[] = [];

  for (const state of urgentStates) {
    // Skip loops with active snooze_until (Finding #1)
    if (state.snoozeUntil) {
      const snoozeExpiry = Date.parse(state.snoozeUntil);
      if (Number.isFinite(snoozeExpiry) && snoozeExpiry > Date.now()) continue;
    }

    const session = getSession(db, state.tool, state.sessionId, config);
    if (!session) continue;

    const idleMs = Date.now() - new Date(session.lastActivity).getTime();
    urgentLoops.push({
      tool: state.tool,
      sessionId: state.sessionId,
      projectSlug: session.projectSlug,
      goalSeed: session.goalSeed,
      idleMinutes: idleMs / 60_000,
    });
  }

  // Get activity locus from monitor
  let activityLocus: ActivityLocus | null = null;
  const activeInfo = activityMonitor?.getCurrentActive();
  if (activeInfo) {
    const activeSession = getSession(db, activeInfo.tool, activeInfo.sessionId, config);
    if (activeSession) {
      activityLocus = {
        tool: activeSession.tool,
        sessionId: activeSession.sessionId,
        projectSlug: activeSession.projectSlug,
        goalSeed: activeSession.goalSeed,
      };
    }
  }

  // Get nudge history for cooldown checks
  const lastNudgePerSession = new Map<string, import('../types.js').NudgeRecord>();
  for (const loop of urgentLoops) {
    const last = getLastNudgeForSession(db, loop.tool, loop.sessionId);
    if (last) {
      lastNudgePerSession.set(`${loop.tool}:${loop.sessionId}`, last);
    }
  }

  const lastNudgeGlobal = getLastNudgeGlobal(db);
  const pendingNudgeCount = getPendingNudgeCount(db);

  return {
    urgentLoops,
    activityLocus,
    lastNudgePerSession,
    lastNudgeGlobal,
    pendingNudgeCount,
    now: new Date().toISOString(),
  };
}

function fireNudge(nudgeRequest: NudgeRequest): void {
  if (!db || !mainWindow) return;

  // Record in DB
  const activeInfo = activityMonitor?.getCurrentActive();
  const nudgeId = insertNudge(db, nudgeRequest.urgentLoop.tool, nudgeRequest.urgentLoop.sessionId,
    activeInfo?.tool, activeInfo?.sessionId);
  activeNudgeId = nudgeId;

  const payload = { id: nudgeId, request: nudgeRequest };

  // Send to renderer
  if (!mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC_CHANNELS.NUDGE_FIRE, payload);
  }

  // Native notification (click focuses board)
  if (Notification.isSupported()) {
    const notif = new Notification({
      title: 'OpenLoops Drift Nudge',
      body: `"${nudgeRequest.urgentLoop.projectSlug}" has been idle for ${formatDuration(nudgeRequest.urgentLoop.idleMinutes)}`,
      silent: false,
    });
    notif.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    notif.show();
  }
}

function runNudgeEvaluation(): void {
  if (!nudgeConfig || !db) return;

  const state = buildNudgeEvalState();
  if (!state) return;

  const result = evaluateNudge(nudgeConfig, state);

  if (result.shouldFire && result.nudge) {
    fireNudge(result.nudge);
  }
}

function startNudgeDaemon(): void {
  const adapters = getAllAdapters();
  nudgeConfig = loadNudgeConfig();
  config.nudge = nudgeConfig;

  // Restore persisted DND state (Finding #10)
  if (db) {
    const dndRow = db.prepare("SELECT value FROM schema_meta WHERE key = 'dnd_enabled'").get() as { value: string } | undefined;
    if (dndRow?.value === 'true') {
      nudgeConfig.doNotDisturb = true;
      config.nudge = nudgeConfig;
    }
  }

  // Sweep stale pending nudges (Finding #2)
  if (db) {
    const cutoff = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare(
      "UPDATE nudge_history SET decision = 'dismissed', decided_at = ? WHERE decision IS NULL AND fired_at < ?"
    ).run(new Date().toISOString(), cutoff);
  }

  // Start activity monitor
  activityMonitor = new SessionActivityMonitor({
    adapters,
    config,
    debounceMs: 500,
    idleThresholdMs: 120_000,
    idleCheckIntervalMs: 30_000,
  });
  activityMonitor.start().catch((err) => {
    console.error('[OpenLoops] Activity monitor start failed:', err);
  });

  // Evaluate nudges every 60 seconds
  nudgeInterval = setInterval(() => {
    try {
      runNudgeEvaluation();
    } catch (err) {
      console.error('[OpenLoops] Nudge evaluation failed:', err);
    }
  }, 60_000);

  // Also evaluate on activity-shifted events
  activityMonitor.on('activity-shifted', () => {
    try {
      runNudgeEvaluation();
    } catch (err) {
      console.error('[OpenLoops] Nudge evaluation on activity shift failed:', err);
    }
  });
}

// ------------------------------------------------------------------
// Analyzer daemon
// ------------------------------------------------------------------
async function startAnalyzerDaemon(): Promise<void> {
  analyzerConfig = loadAnalyzerConfig();
  // Merge API key from separate key file
  const apiKey = loadAnalyzerApiKey();
  if (apiKey) {
    analyzerConfig.cloud.apiKey = apiKey;
  }

  if (!db) return;

  analyzerService = new AnalyzerService(db, config, analyzerConfig);

  // Initialize provider (non-blocking -- if no provider, analyzer just won't run)
  const hasProvider = await analyzerService.initialize();
  if (hasProvider) {
    console.log('[OpenLoops] Analyzer initialized with provider');
  }

  // Background analysis every 5 minutes (if provider available)
  analyzerInterval = setInterval(() => {
    if (analyzerService && !analyzerService.isRunning()) {
      analyzerService.processQueue(5).catch((err) => {
        console.error('[OpenLoops] Background analysis failed:', err);
      });
    }
  }, 300_000);
}

// ------------------------------------------------------------------
// IPC handlers
// ------------------------------------------------------------------
function wireIpcHandlers(): void {
  // Window management — use ipcMain.on for fire-and-forget from renderer
  ipcMain.on(IPC_CHANNELS.WINDOW_MINIMIZE, (event) => {
    verifySender(event);
    mainWindow?.minimize();
  });

  ipcMain.on(IPC_CHANNELS.WINDOW_MAXIMIZE, (event) => {
    verifySender(event);
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.on(IPC_CHANNELS.WINDOW_CLOSE, (event) => {
    verifySender(event);
    mainWindow?.close();
  });

  // Open external — protocol-validated, sender-verified
  ipcMain.handle(IPC_CHANNELS.OPEN_EXTERNAL, async (event, url: string) => {
    verifySender(event);
    try {
      if (typeof url !== 'string') throw new Error('URL must be a string');
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Blocked protocol: ${parsed.protocol}`);
      }
      await shell.openExternal(url);
    } catch (err) {
      console.error('[OpenLoops] openExternal blocked:', err);
    }
  });

  // Query sessions
  ipcMain.handle(IPC_CHANNELS.QUERY_SESSIONS, async (event, range: DateRangeQuery) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    assertDateRange(range);
    try {
      return querySessions(db, range ?? {}, config);
    } catch (err) {
      console.error('[OpenLoops] querySessions failed:', err);
      throw err;
    }
  });

  // Query orphans
  ipcMain.handle(IPC_CHANNELS.QUERY_ORPHANS, async (event, range: DateRangeQuery) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    assertDateRange(range);
    try {
      return detectOrphans(db, range ?? {}, config);
    } catch (err) {
      console.error('[OpenLoops] detectOrphans failed:', err);
      throw err;
    }
  });

  // Indexer progress
  ipcMain.handle(IPC_CHANNELS.INDEXER_PROGRESS, async (event) => {
    verifySender(event);
    if (!indexer) throw new Error('Indexer not initialized');
    try {
      return indexer.getProgress();
    } catch (err) {
      console.error('[OpenLoops] getProgress failed:', err);
      throw err;
    }
  });

  // Start today-only indexing
  ipcMain.handle(IPC_CHANNELS.INDEXER_START, async (event) => {
    verifySender(event);
    if (!indexer) throw new Error('Indexer not initialized');
    // Run in background, events pushed via INDEXER_EVENT
    indexer.indexToday((ev) => {
      sendIndexerEvent(ev);
    }).catch((err) => {
      console.error('[OpenLoops] indexToday failed:', err);
    });
  });

  // Start full indexing
  ipcMain.handle(IPC_CHANNELS.INDEXER_START_FULL, async (event) => {
    verifySender(event);
    if (!indexer) throw new Error('Indexer not initialized');
    indexer.index((ev) => {
      sendIndexerEvent(ev);
    }).catch((err) => {
      console.error('[OpenLoops] full index failed:', err);
    });
  });

  // Session count
  ipcMain.handle(IPC_CHANNELS.SESSION_COUNT, async (event) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    try {
      return getSessionCount(db);
    } catch (err) {
      console.error('[OpenLoops] getSessionCount failed:', err);
      throw err;
    }
  });

  // Session count by tool
  ipcMain.handle(IPC_CHANNELS.SESSION_COUNT_BY_TOOL, async (event) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    try {
      return getSessionCountByTool(db);
    } catch (err) {
      console.error('[OpenLoops] getSessionCountByTool failed:', err);
      throw err;
    }
  });

  // Loop state: get
  ipcMain.handle(IPC_CHANNELS.LOOP_STATE_GET, async (event, tool: string, sessionId: string) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    assertTool(tool);
    assertSessionId(sessionId);
    try {
      return getLoopState(db, tool, sessionId);
    } catch (err) {
      console.error('[OpenLoops] getLoopState failed:', err);
      throw err;
    }
  });

  // Loop state: set -- with contradictory-write rejection
  ipcMain.handle(IPC_CHANNELS.LOOP_STATE_SET, async (event, tool: string, sessionId: string, state: string, snoozeUntil?: string) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    assertTool(tool);
    assertSessionId(sessionId);
    assertState(state);

    // Reject contradictory writes: snoozed requires snoozeUntil, non-snoozed must not have it
    if (state === 'snoozed' && !snoozeUntil) {
      throw new Error('State "snoozed" requires a snoozeUntil timestamp');
    }
    if (state !== 'snoozed' && snoozeUntil) {
      throw new Error(`State "${state}" must not have a snoozeUntil timestamp`);
    }
    // Validate snoozeUntil is a valid ISO date if provided
    if (snoozeUntil) {
      const ts = Date.parse(snoozeUntil);
      if (isNaN(ts)) {
        throw new Error('Invalid snoozeUntil timestamp');
      }
    }

    try {
      setLoopState(db, tool, sessionId, state, snoozeUntil);
    } catch (err) {
      console.error('[OpenLoops] setLoopState failed:', err);
      throw err;
    }
  });

  // Loop state: bulk get
  ipcMain.handle(IPC_CHANNELS.LOOP_STATES_BULK, async (event, keys: Array<{ tool: string; sessionId: string }>) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    // Validate, cap, and deduplicate
    if (!Array.isArray(keys)) throw new Error('Keys must be an array');
    if (keys.length > 5000) throw new Error('Too many keys (max 5000)');
    const seen = new Set<string>();
    const deduped: Array<{ tool: string; sessionId: string }> = [];
    for (const k of keys) {
      assertTool(k.tool);
      assertSessionId(k.sessionId);
      const composite = `${k.tool}:${k.sessionId}`;
      if (!seen.has(composite)) {
        seen.add(composite);
        deduped.push(k);
      }
    }
    try {
      const stateMap = getLoopStatesBulk(db, deduped as Array<{ tool: AgentTool; sessionId: string }>);
      // Convert Map to plain object for IPC serialization
      const result: Record<string, import('../types.js').LoopState> = {};
      for (const [key, value] of stateMap) {
        result[key] = value;
      }
      return result;
    } catch (err) {
      console.error('[OpenLoops] getLoopStatesBulk failed:', err);
      throw err;
    }
  });

  // Brief: generate -- uses single-row getSession to avoid O(DB) scan
  ipcMain.handle(IPC_CHANNELS.BRIEF_GENERATE, async (event, tool: string, sessionId: string) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    assertTool(tool);
    assertSessionId(sessionId);
    try {
      const session = getSession(db, tool as AgentTool, sessionId, config);
      if (!session) {
        throw new Error(`Session not found: ${tool}:${sessionId}`);
      }
      return generateBrief(session);
    } catch (err) {
      console.error('[OpenLoops] generateBrief failed:', err);
      throw err;
    }
  });

  // Nudge: respond to a nudge
  ipcMain.handle(IPC_CHANNELS.NUDGE_RESPOND, async (event, nudgeId: number, decision: string, snoozeDurationMinutes?: number) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    assertPositiveInt(nudgeId, 'nudgeId');
    assertNudgeDecision(decision);

    try {
      // Handle the different decisions
      if (decision === 'park') {
        // Look up the nudge record for fire-time tangent identity
        const nudgeRecord = db.prepare(
          'SELECT active_tool, active_session_id FROM nudge_history WHERE id = ? AND decision IS NULL'
        ).get(nudgeId) as { active_tool: string | null; active_session_id: string | null } | undefined;

        if (!nudgeRecord) {
          throw new Error(`Nudge ${nudgeId} not found or already resolved`);
        }

        // Use fire-time tangent identity (not current activity)
        let activeSession: { projectSlug: string; goalSeed: string | null } | null = null;
        if (nudgeRecord.active_tool && nudgeRecord.active_session_id) {
          const sess = getSession(db, nudgeRecord.active_tool as import('../types.js').AgentTool, nudgeRecord.active_session_id, config);
          if (sess) {
            activeSession = { projectSlug: sess.projectSlug, goalSeed: sess.goalSeed };
          }
        }
        const handoffNote = generateHandoffNote(activeSession);

        // Park the fire-time tangent
        if (nudgeRecord.active_tool && nudgeRecord.active_session_id) {
          setLoopState(db, nudgeRecord.active_tool, nudgeRecord.active_session_id, 'parked', undefined, handoffNote);
        }

        resolveNudge(db, nudgeId, 'park', handoffNote);
      } else if (decision === 'switch') {
        // Look up the nudge record directly by ID for the fire-time tangent
        const nudgeRecord = db.prepare(
          'SELECT tool, session_id, active_tool, active_session_id FROM nudge_history WHERE id = ? AND decision IS NULL'
        ).get(nudgeId) as { tool: string; session_id: string; active_tool: string | null; active_session_id: string | null } | undefined;

        if (!nudgeRecord) {
          throw new Error(`Nudge ${nudgeId} not found or already resolved`);
        }

        // Switch uses the fire-time tangent (not current activity)
        if (nudgeRecord.active_tool && nudgeRecord.active_session_id) {
          setLoopState(db, nudgeRecord.active_tool, nudgeRecord.active_session_id, 'urgent');
        }

        // Park the originally urgent loop
        setLoopState(db, nudgeRecord.tool, nudgeRecord.session_id, 'parked');

        resolveNudge(db, nudgeId, 'switch');
      } else if (decision === 'snooze') {
        const SNOOZE_MAX_MINUTES = 1440; // 24h
        const minutes = snoozeDurationMinutes ?? nudgeConfig.cooldownMinutes;
        if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 1 || minutes > SNOOZE_MAX_MINUTES) {
          throw new Error(`Invalid snoozeDurationMinutes: must be 1-${SNOOZE_MAX_MINUTES}`);
        }
        const snoozeUntil = new Date(Date.now() + minutes * 60_000).toISOString();
        resolveNudge(db, nudgeId, 'snooze');

        // Snooze the loop: keep it urgent but set snooze_until so evaluator skips it
        const nudgeRecord = db.prepare('SELECT tool, session_id FROM nudge_history WHERE id = ?').get(nudgeId) as { tool: string; session_id: string } | undefined;
        if (nudgeRecord) {
          setLoopState(db, nudgeRecord.tool, nudgeRecord.session_id, 'urgent', snoozeUntil);
        }
      } else if (decision === 'dismissed') {
        resolveNudge(db, nudgeId, 'dismissed');
      }

      activeNudgeId = null;
    } catch (err) {
      console.error('[OpenLoops] nudge respond failed:', err);
      throw err;
    }
  });

  // Nudge: DND toggle
  ipcMain.handle(IPC_CHANNELS.NUDGE_DND_TOGGLE, async (event) => {
    verifySender(event);
    nudgeConfig.doNotDisturb = !nudgeConfig.doNotDisturb;
    config.nudge = nudgeConfig;
    // Persist DND state (Finding #10)
    if (db) {
      db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('dnd_enabled', ?)").run(
        nudgeConfig.doNotDisturb ? 'true' : 'false'
      );
    }
    tray?.setContextMenu(buildTrayContextMenu());
    return nudgeConfig.doNotDisturb;
  });

  // Nudge: DND get
  ipcMain.handle(IPC_CHANNELS.NUDGE_DND_GET, async (event) => {
    verifySender(event);
    return nudgeConfig?.doNotDisturb ?? false;
  });

  // Nudge: config get
  ipcMain.handle(IPC_CHANNELS.NUDGE_CONFIG_GET, async (event) => {
    verifySender(event);
    return nudgeConfig ?? config.nudge;
  });

  // Nudge: history
  ipcMain.handle(IPC_CHANNELS.NUDGE_HISTORY, async (event, limit?: number) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    const maxEntries = (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) ? Math.min(limit, 500) : 100;
    return getNudgeHistory(db, maxEntries);
  });

  // Analyzer: status
  ipcMain.handle(IPC_CHANNELS.ANALYZER_STATUS, async (event) => {
    verifySender(event);
    if (!analyzerService) {
      return { analyzed: 0, pending: 0, failed: 0, isRunning: false, lastAnalyzedAt: null, provider: null, model: null };
    }
    return analyzerService.getStatus();
  });

  // Analyzer: run
  ipcMain.handle(IPC_CHANNELS.ANALYZER_RUN, async (event, limit?: number) => {
    verifySender(event);
    if (!analyzerService) throw new Error('Analyzer not initialized');
    const maxLimit = (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) ? Math.min(limit, 50) : 10;
    return analyzerService.processQueue(maxLimit);
  });

  // Analyzer: config get
  ipcMain.handle(IPC_CHANNELS.ANALYZER_CONFIG_GET, async (event) => {
    verifySender(event);
    // Return config but strip API key for security
    const safeConfig = { ...analyzerConfig, cloud: { ...analyzerConfig.cloud, apiKey: analyzerConfig.cloud.apiKey ? '***' : null } };
    return safeConfig;
  });

  // Analyzer: config set
  ipcMain.handle(IPC_CHANNELS.ANALYZER_CONFIG_SET, async (event, partial: Record<string, unknown>) => {
    verifySender(event);
    if (!partial || typeof partial !== 'object') throw new Error('Invalid config');

    // Merge updates
    if (typeof partial['routingPolicy'] === 'string') {
      const valid = new Set(['none', 'local', 'cloud', 'local-first']);
      if (valid.has(partial['routingPolicy'])) {
        analyzerConfig.routingPolicy = partial['routingPolicy'] as AnalyzerConfig['routingPolicy'];
      }
    }
    if (partial['cloud'] && typeof partial['cloud'] === 'object') {
      const cloud = partial['cloud'] as Record<string, unknown>;
      if (typeof cloud['enabled'] === 'boolean') {
        analyzerConfig.cloud.enabled = cloud['enabled'];
      }
      if (typeof cloud['provider'] === 'string') {
        analyzerConfig.cloud.provider = cloud['provider'] as 'anthropic' | 'openai-compatible';
      }
      if (typeof cloud['model'] === 'string') {
        analyzerConfig.cloud.model = cloud['model'];
      }
    }
    if (partial['local'] && typeof partial['local'] === 'object') {
      const local = partial['local'] as Record<string, unknown>;
      if (typeof local['model'] === 'string') {
        analyzerConfig.local.model = local['model'];
      }
    }

    // Handle API key separately (stored in separate 0600 file)
    if (partial['cloud'] && typeof partial['cloud'] === 'object') {
      const cloud = partial['cloud'] as Record<string, unknown>;
      if (typeof cloud['apiKey'] === 'string' && cloud['apiKey'].length > 0) {
        saveAnalyzerApiKey(cloud['apiKey']);
        analyzerConfig.cloud.apiKey = cloud['apiKey'];
      }
    }

    // Save config (without API key)
    saveAnalyzerConfig(analyzerConfig);

    // Re-initialize analyzer with new config
    if (db && analyzerService) {
      analyzerService = new AnalyzerService(db, config, analyzerConfig);
      await analyzerService.initialize();
    }
  });

  // Analyzer: detect local runtime
  ipcMain.handle(IPC_CHANNELS.ANALYZER_DETECT_LOCAL, async (event) => {
    verifySender(event);
    return detectOllamaRuntime(analyzerConfig.local.baseUrl);
  });

  // Classifier: split sessions -- wired to user config (Finding 5)
  ipcMain.handle(IPC_CHANNELS.CLASSIFIER_SPLIT, async (event, range: DateRangeQuery) => {
    verifySender(event);
    if (!db) throw new Error('Database not initialized');
    assertDateRange(range);
    try {
      const sessions = querySessions(db, range ?? {}, config);
      return classifySessions(sessions, classifierConfig);
    } catch (err) {
      console.error('[OpenLoops] classifySessions failed:', err);
      throw err;
    }
  });
}

// ------------------------------------------------------------------
// App lifecycle
// ------------------------------------------------------------------

app.on('before-quit', () => {
  isQuitting = true;
});

// On Linux with enable-transparent-visuals, the compositor needs time
// to prepare before creating transparent windows.
const LINUX_COMPOSITOR_DELAY = process.platform === 'linux' ? 300 : 0;

app.whenReady().then(() => {
  setTimeout(() => {
    try {
      initEngine();
      wireIpcHandlers();
      createWindow();
      setupTray();
      startBackgroundIndexer();
      startNudgeDaemon();
      startAnalyzerDaemon().catch((err) => {
        console.error('[OpenLoops] Analyzer daemon start failed:', err);
      });
    } catch (err) {
      console.error('[OpenLoops] Initialization failed:', err);
    }
  }, LINUX_COMPOSITOR_DELAY);

  app.on('activate', () => {
    // macOS dock click behavior
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else {
      mainWindow?.show();
      mainWindow?.focus();
    }
  });
});

app.on('window-all-closed', () => {
  // On macOS, apps stay active until Cmd+Q; on Linux/Windows, quit.
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  if (analyzerInterval) {
    clearInterval(analyzerInterval);
    analyzerInterval = null;
  }
  if (analyzerService) {
    analyzerService.stop();
    analyzerService = null;
  }
  if (nudgeInterval) {
    clearInterval(nudgeInterval);
    nudgeInterval = null;
  }
  if (activityMonitor) {
    activityMonitor.stop();
    activityMonitor = null;
  }
  if (reindexInterval) {
    clearInterval(reindexInterval);
    reindexInterval = null;
  }
  if (tray) {
    tray.destroy();
    tray = null;
  }
  if (indexer) {
    indexer.stop();
    indexer.close();
    indexer = null;
    db = null;
  }
});
