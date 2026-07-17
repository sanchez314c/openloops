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
import { querySessions, getSessionCount, getSessionCountByTool } from '../engine/query.js';
import { detectOrphans } from '../engine/orphan.js';
import { getAllAdapters } from '../adapters/index.js';
import { getLoopState, setLoopState, getLoopStatesBulk } from '../engine/loop-state.js';
import { generateBrief } from '../engine/brief.js';
import { classifySessions } from '../engine/classifier.js';
import { IPC_CHANNELS } from './ipc-channels.js';

// ESM __dirname equivalent
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
      sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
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

  // Update orphan count for tray tooltip
  if (db) {
    try {
      const orphans = detectOrphans(db, {}, config);
      openLoopCount = orphans.length;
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

  // Open external — protocol-validated
  ipcMain.handle(IPC_CHANNELS.OPEN_EXTERNAL, async (_event, url: string) => {
    try {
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
  ipcMain.handle(IPC_CHANNELS.QUERY_SESSIONS, async (_event, range: DateRangeQuery) => {
    if (!db) throw new Error('Database not initialized');
    try {
      return querySessions(db, range ?? {}, config);
    } catch (err) {
      console.error('[OpenLoops] querySessions failed:', err);
      throw err;
    }
  });

  // Query orphans
  ipcMain.handle(IPC_CHANNELS.QUERY_ORPHANS, async (_event, range: DateRangeQuery) => {
    if (!db) throw new Error('Database not initialized');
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
  ipcMain.handle(IPC_CHANNELS.LOOP_STATE_GET, async (_event, tool: string, sessionId: string) => {
    if (!db) throw new Error('Database not initialized');
    try {
      return getLoopState(db, tool as AgentTool, sessionId);
    } catch (err) {
      console.error('[OpenLoops] getLoopState failed:', err);
      throw err;
    }
  });

  // Loop state: set
  ipcMain.handle(IPC_CHANNELS.LOOP_STATE_SET, async (_event, tool: string, sessionId: string, state: string, snoozeUntil?: string) => {
    if (!db) throw new Error('Database not initialized');
    try {
      setLoopState(db, tool as AgentTool, sessionId, state as LoopStateValue, snoozeUntil);
    } catch (err) {
      console.error('[OpenLoops] setLoopState failed:', err);
      throw err;
    }
  });

  // Loop state: bulk get
  ipcMain.handle(IPC_CHANNELS.LOOP_STATES_BULK, async (_event, keys: Array<{ tool: string; sessionId: string }>) => {
    if (!db) throw new Error('Database not initialized');
    try {
      const stateMap = getLoopStatesBulk(db, keys as Array<{ tool: AgentTool; sessionId: string }>);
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

  // Brief: generate
  ipcMain.handle(IPC_CHANNELS.BRIEF_GENERATE, async (_event, tool: string, sessionId: string) => {
    if (!db) throw new Error('Database not initialized');
    try {
      // Find the full session object first
      const sessions = querySessions(db, {}, config);
      const session = sessions.find(s => s.tool === tool && s.sessionId === sessionId);
      if (!session) {
        throw new Error(`Session not found: ${tool}:${sessionId}`);
      }
      return generateBrief(session);
    } catch (err) {
      console.error('[OpenLoops] generateBrief failed:', err);
      throw err;
    }
  });

  // Classifier: split sessions
  ipcMain.handle(IPC_CHANNELS.CLASSIFIER_SPLIT, async (_event, range: DateRangeQuery) => {
    if (!db) throw new Error('Database not initialized');
    try {
      const sessions = querySessions(db, range ?? {}, config);
      return classifySessions(sessions);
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
  if (indexer) {
    indexer.stop();
    indexer.close();
    indexer = null;
    db = null;
  }
});
