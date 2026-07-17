/**
 * OpenLoops preload script — context bridge between main and renderer.
 *
 * Exposes a typed `window.openloops` API via contextBridge.
 * All engine access is mediated through ipcRenderer.invoke (request/response)
 * and ipcRenderer.on (main-to-renderer push events).
 */

import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from './ipc-channels.js';
import type {
  DateRangeQuery,
  Session,
  OrphanedLoop,
  IndexerProgress,
  LoopState,
  AgentTool,
} from '../types.js';
import type { ResumptionBrief } from '../engine/brief.js';
import type { IndexerCallback } from '../engine/indexer.js';

/** Shape of the API exposed to the renderer via window.openloops. */
export interface OpenLoopsApi {
  // Window management
  minimize: () => void;
  maximize: () => void;
  close: () => void;
  openExternal: (url: string) => void;

  // Engine queries
  querySessions: (range: DateRangeQuery) => Promise<Session[]>;
  queryOrphans: (range: DateRangeQuery) => Promise<OrphanedLoop[]>;
  getIndexerProgress: () => Promise<IndexerProgress>;
  startIndexing: () => Promise<void>;
  startFullIndexing: () => Promise<void>;
  getSessionCount: () => Promise<number>;
  getSessionCountByTool: () => Promise<Record<string, number>>;

  // Loop state
  getLoopState: (tool: string, sessionId: string) => Promise<LoopState | null>;
  setLoopState: (tool: string, sessionId: string, state: string, snoozeUntil?: string) => Promise<void>;
  getLoopStatesBulk: (keys: Array<{ tool: string; sessionId: string }>) => Promise<Record<string, LoopState>>;

  // Brief
  generateBrief: (tool: string, sessionId: string) => Promise<ResumptionBrief>;

  // Classifier
  classifySessions: (range: DateRangeQuery) => Promise<{ manual: Session[]; automated: Session[] }>;

  // Events (main -> renderer)
  onIndexerEvent: (callback: (event: Parameters<IndexerCallback>[0]) => void) => () => void;
}

const api: OpenLoopsApi = {
  // Window management — fire-and-forget, no return value needed
  minimize: () => { ipcRenderer.send(IPC_CHANNELS.WINDOW_MINIMIZE); },
  maximize: () => { ipcRenderer.send(IPC_CHANNELS.WINDOW_MAXIMIZE); },
  close: () => { ipcRenderer.send(IPC_CHANNELS.WINDOW_CLOSE); },
  openExternal: (url: string) => { ipcRenderer.invoke(IPC_CHANNELS.OPEN_EXTERNAL, url); },

  // Engine queries
  querySessions: (range: DateRangeQuery) =>
    ipcRenderer.invoke(IPC_CHANNELS.QUERY_SESSIONS, range),

  queryOrphans: (range: DateRangeQuery) =>
    ipcRenderer.invoke(IPC_CHANNELS.QUERY_ORPHANS, range),

  getIndexerProgress: () =>
    ipcRenderer.invoke(IPC_CHANNELS.INDEXER_PROGRESS),

  startIndexing: () =>
    ipcRenderer.invoke(IPC_CHANNELS.INDEXER_START),

  startFullIndexing: () =>
    ipcRenderer.invoke(IPC_CHANNELS.INDEXER_START_FULL),

  getSessionCount: () =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_COUNT),

  getSessionCountByTool: () =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_COUNT_BY_TOOL),

  // Loop state
  getLoopState: (tool: string, sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.LOOP_STATE_GET, tool, sessionId),

  setLoopState: (tool: string, sessionId: string, state: string, snoozeUntil?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.LOOP_STATE_SET, tool, sessionId, state, snoozeUntil),

  getLoopStatesBulk: (keys: Array<{ tool: string; sessionId: string }>) =>
    ipcRenderer.invoke(IPC_CHANNELS.LOOP_STATES_BULK, keys),

  // Brief
  generateBrief: (tool: string, sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BRIEF_GENERATE, tool, sessionId),

  // Classifier
  classifySessions: (range: DateRangeQuery) =>
    ipcRenderer.invoke(IPC_CHANNELS.CLASSIFIER_SPLIT, range),

  // Events — returns an unsubscribe function
  onIndexerEvent: (callback: (event: Parameters<IndexerCallback>[0]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: Parameters<IndexerCallback>[0]) => {
      callback(data);
    };
    ipcRenderer.on(IPC_CHANNELS.INDEXER_EVENT, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.INDEXER_EVENT, handler);
    };
  },
};

contextBridge.exposeInMainWorld('openloops', api);
