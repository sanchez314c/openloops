/**
 * Typed IPC channel definitions for OpenLoops Electron UI.
 *
 * Single source of truth for channel names — both main process
 * and preload import from here to prevent string drift.
 */

export const IPC_CHANNELS = {
  // Window management
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_CLOSE: 'window:close',
  OPEN_EXTERNAL: 'open-external',

  // Engine queries
  QUERY_SESSIONS: 'query:sessions',
  QUERY_ORPHANS: 'query:orphans',
  INDEXER_PROGRESS: 'indexer:progress',
  INDEXER_START: 'indexer:start',
  INDEXER_START_FULL: 'indexer:start-full',
  SESSION_COUNT: 'session:count',
  SESSION_COUNT_BY_TOOL: 'session:count-by-tool',

  // Loop state
  LOOP_STATE_GET: 'loop-state:get',
  LOOP_STATE_SET: 'loop-state:set',
  LOOP_STATES_BULK: 'loop-state:bulk',

  // Brief
  BRIEF_GENERATE: 'brief:generate',

  // Classifier
  CLASSIFIER_SPLIT: 'classifier:split',

  // Nudge daemon
  NUDGE_RESPOND: 'nudge:respond',
  NUDGE_DND_TOGGLE: 'nudge:dnd-toggle',
  NUDGE_DND_GET: 'nudge:dnd-get',
  NUDGE_CONFIG_GET: 'nudge:config-get',
  NUDGE_HISTORY: 'nudge:history',

  // Analyzer
  ANALYZER_STATUS: 'analyzer:status',
  ANALYZER_RUN: 'analyzer:run',
  ANALYZER_CONFIG_GET: 'analyzer:config-get',
  ANALYZER_CONFIG_SET: 'analyzer:config-set',
  ANALYZER_DETECT_LOCAL: 'analyzer:detect-local',

  // Events (main -> renderer)
  INDEXER_EVENT: 'indexer:event',
  NUDGE_FIRE: 'nudge:fire',
} as const;

/** Union of all channel name values. */
export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];
