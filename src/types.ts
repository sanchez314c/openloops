/**
 * OpenLoops core types — shared across all modules.
 */

/** Supported CLI agent tools. */
export type AgentTool = 'claude' | 'codex' | 'opencode';

/** A single todo item extracted from a session. */
export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  /** Claude-specific: what the agent is actively doing for this todo. */
  activeForm?: string;
  /** opencode-specific: priority level. */
  priority?: string;
}

/** A snapshot of all todos at a point in time. */
export interface TodoSnapshot {
  todos: TodoItem[];
  /** ISO timestamp of when this snapshot was captured. */
  timestamp: string;
}

/** A discovered session across any tool. */
export interface Session {
  /** Unique session identifier (UUID for Claude/Codex, prefixed ID for opencode). */
  sessionId: string;
  /** Which tool owns this session. */
  tool: AgentTool;
  /** Absolute path to the project directory this session operates on. */
  projectPath: string;
  /** Slug or short name for the project. */
  projectSlug: string;
  /** Absolute path to the session transcript file (JSONL or DB path). */
  filePath: string;
  /** ISO timestamp of last activity in this session. */
  lastActivity: string;
  /** Whether the session is currently live (recent activity within threshold). */
  live: boolean;
  /** The first substantive user message, truncated. Goal seed for Tier-0. */
  goalSeed: string | null;
  /** Latest todo snapshot (last TodoWrite call wins). Null if no todos. */
  latestTodos: TodoSnapshot | null;
  /** Total message count in the session. */
  messageCount: number;
  /** First message timestamp. */
  firstActivity: string;
}

/** Orphan classification for Tier-0 detection. */
export type OrphanReason =
  | 'dead_with_pending_todos'
  | 'idle_with_incomplete_todos'
  | 'no_todo_data';

/** An orphaned loop detected by Tier-0 analysis. */
export interface OrphanedLoop {
  session: Session;
  reason: OrphanReason;
  /** Human-readable description of why this is orphaned. */
  description: string;
  /** How long since last activity, in minutes. */
  idleMinutes: number;
  /** Summary of incomplete todos, if any. */
  incompleteTodoSummary: string | null;
}

/** Query parameters for date-range filtering. */
export interface DateRangeQuery {
  /** Start of range (inclusive), ISO date string. */
  from?: string;
  /** End of range (inclusive), ISO date string. */
  to?: string;
}

/** Preset date ranges. */
export type DatePreset = 'today' | 'week' | 'month' | 'all';

/** Indexer progress information. */
export interface IndexerProgress {
  /** Total session files discovered. */
  totalFiles: number;
  /** Files indexed so far. */
  indexedFiles: number;
  /** Oldest date indexed back to (ISO date). */
  indexedBackTo: string | null;
  /** Whether indexing is currently running. */
  isRunning: boolean;
  /** ISO timestamp of last index update. */
  lastUpdated: string | null;
}

/** Configuration for OpenLoops. */
export interface LoopsConfig {
  /** Minutes of inactivity before a session is considered dead. Default 15. */
  livenessThresholdMinutes: number;
  /** Minutes of inactivity before a live session is considered idle. Default 5.
   * Must be less than livenessThresholdMinutes to make the idle-orphan bucket
   * reachable: a session can be live (age < liveness) yet idle (age >= idle). */
  idleThresholdMinutes: number;
  /** Maximum length for goal seed text. */
  goalSeedMaxLength: number;
  /** Paths to session stores (overrides for testing). */
  storePaths?: {
    claude?: string;
    codex?: string;
    opencode?: string;
  };
  /** Path to the index database (overrides XDG default). */
  dbPath?: string;
}

/** Default configuration values. */
export const DEFAULT_CONFIG: LoopsConfig = {
  livenessThresholdMinutes: 15,
  idleThresholdMinutes: 5,
  goalSeedMaxLength: 500,
};

/** Valid loop state values for triage. */
export type LoopStateValue = 'open' | 'urgent' | 'parked' | 'snoozed' | 'resolved' | 'dismissed';

/** Triage state for a session loop. */
export interface LoopState {
  tool: AgentTool;
  sessionId: string;
  state: LoopStateValue;
  updatedAt: string;
  snoozeUntil: string | null;
  notes: string | null;
}
