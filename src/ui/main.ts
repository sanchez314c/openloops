/**
 * OpenLoops Electron main process.
 *
 * Owns: BrowserWindow lifecycle, system tray, IPC handler wiring,
 * background indexer loop. All engine access is mediated here.
 */

import { app, BrowserWindow, ipcMain, Tray, Menu, shell, nativeImage } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { LoopsConfig, DateRangeQuery, AgentTool, LoopStateValue } from '../types.js';
import { resolveConfig } from '../config.js';
import { Indexer, type IndexerCallback } from '../engine/indexer.js';
import { querySessions, getSession, getSessionCount, getSessionCountByTool } from '../engine/query.js';
import { detectOrphans } from '../engine/orphan.js';
import { getAllAdapters } from '../adapters/index.js';
import { getLoopState, setLoopState, getLoopStatesBulk } from '../engine/loop-state.js';
import { generateBrief } from '../engine/brief.js';
import { classifySessions, loadClassifierConfig } from '../engine/classifier.js';
import type { ClassifierConfig } from '../engine/classifier.js';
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
let openLoopCount = 0;
let isQuitting = false;
let classifierConfig: ClassifierConfig;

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
// IPC handlers
// ------------------------------------------------------------------
function wireIpcHandlers(): void {
  // Window management — use ipcMain.on for fire-and-forget from renderer
  ipcMain.on(IPC_CHANNELS.WINDOW_MINIMIZE, () => {
    mainWindow?.minimize();
  });

  ipcMain.on(IPC_CHANNELS.WINDOW_MAXIMIZE, () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.on(IPC_CHANNELS.WINDOW_CLOSE, () => {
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
  ipcMain.handle(IPC_CHANNELS.INDEXER_PROGRESS, async () => {
    if (!indexer) throw new Error('Indexer not initialized');
    try {
      return indexer.getProgress();
    } catch (err) {
      console.error('[OpenLoops] getProgress failed:', err);
      throw err;
    }
  });

  // Start today-only indexing
  ipcMain.handle(IPC_CHANNELS.INDEXER_START, async () => {
    if (!indexer) throw new Error('Indexer not initialized');
    // Run in background, events pushed via INDEXER_EVENT
    indexer.indexToday((event) => {
      sendIndexerEvent(event);
    }).catch((err) => {
      console.error('[OpenLoops] indexToday failed:', err);
    });
  });

  // Start full indexing
  ipcMain.handle(IPC_CHANNELS.INDEXER_START_FULL, async () => {
    if (!indexer) throw new Error('Indexer not initialized');
    indexer.index((event) => {
      sendIndexerEvent(event);
    }).catch((err) => {
      console.error('[OpenLoops] full index failed:', err);
    });
  });

  // Session count
  ipcMain.handle(IPC_CHANNELS.SESSION_COUNT, async () => {
    if (!db) throw new Error('Database not initialized');
    try {
      return getSessionCount(db);
    } catch (err) {
      console.error('[OpenLoops] getSessionCount failed:', err);
      throw err;
    }
  });

  // Session count by tool
  ipcMain.handle(IPC_CHANNELS.SESSION_COUNT_BY_TOOL, async () => {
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
