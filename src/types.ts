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
  /** Analysis result from Tier 1/2 LLM analyzer. Present only when analyzed. */
  analysis?: AnalysisRecord;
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

/** Nudge daemon configuration. */
export interface NudgeConfig {
  /** Whether nudge daemon is enabled. Default true. */
  enabled: boolean;
  /** Minutes an urgent loop must be idle before a nudge fires. Default 20. */
  urgentIdleThresholdMinutes: number;
  /** Minutes after any nudge interaction before the same loop can nudge again. Default 45. */
  cooldownMinutes: number;
  /** Minimum minutes between any two nudge fires globally. Default 10. */
  globalMinIntervalMinutes: number;
  /** Maximum nudges visible at once. Default 1. */
  maxVisibleNudges: number;
  /** Do-not-disturb mode — suppresses all nudges. Default false. */
  doNotDisturb: boolean;
}

/** Default nudge configuration. */
export const DEFAULT_NUDGE_CONFIG: NudgeConfig = {
  enabled: true,
  urgentIdleThresholdMinutes: 20,
  cooldownMinutes: 45,
  globalMinIntervalMinutes: 10,
  maxVisibleNudges: 1,
  doNotDisturb: false,
};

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
  /** Nudge daemon configuration. */
  nudge: NudgeConfig;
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
  nudge: { ...DEFAULT_NUDGE_CONFIG },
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

/** User's response to a nudge. */
export type NudgeDecision = 'park' | 'switch' | 'snooze' | 'dismissed';

/** A fired nudge record. */
export interface NudgeRecord {
  id: number;
  tool: AgentTool;
  sessionId: string;
  firedAt: string;
  decision: NudgeDecision | null;
  decidedAt: string | null;
  handoffNote: string | null;
}

/** A nudge request from the evaluator. */
export interface NudgeRequest {
  /** The urgent loop that has been idle. */
  urgentLoop: {
    tool: AgentTool;
    sessionId: string;
    projectSlug: string;
    goalSeed: string | null;
    idleMinutes: number;
  };
  /** Where the user is currently active (if detectable). */
  activeSession: {
    tool: AgentTool;
    sessionId: string;
    projectSlug: string;
    goalSeed: string | null;
  } | null;
  /** Reason for firing. */
  reason: string;
}

/** Result of nudge evaluation. */
export interface NudgeEvalResult {
  /** Whether to fire a nudge. */
  shouldFire: boolean;
  /** If shouldFire, the nudge request. */
  nudge: NudgeRequest | null;
  /** Reason for decision. */
  reason: string;
}

/** Activity event from the SessionActivityMonitor. */
export interface ActivityEvent {
  type: 'session-active' | 'session-idle' | 'activity-shifted';
  tool: AgentTool;
  sessionId: string;
  /** For activity-shifted: the previously active session. */
  previousSession?: { tool: AgentTool; sessionId: string };
  timestamp: string;
}

// ---------------------------------------------------------------------------
// Phase 4 — Analyzer types
// ---------------------------------------------------------------------------

/** Provider routing policy for the analyzer. */
export type AnalyzerRoutingPolicy = 'none' | 'local' | 'cloud' | 'local-first';

/** Valid analysis status verdicts. */
export type StatusVerdict = 'open' | 'resolved' | 'abandoned' | 'forked_into';

/** Analyzer provider configuration. */
export interface AnalyzerConfig {
  /** Provider routing policy. Default 'none'. */
  routingPolicy: AnalyzerRoutingPolicy;
  /** Ollama / local LLM settings. */
  local: {
    /** Base URL for Ollama API. Default 'http://127.0.0.1:11434'. */
    baseUrl: string;
    /** Model name. Auto-picked from installed if not set. */
    model: string | null;
    /** Request timeout in ms. Default 120000. */
    timeoutMs: number;
  };
  /** Cloud BYOK provider settings. OFF by default -- privacy is the product stance. */
  cloud: {
    /** Whether cloud is enabled. Default false. */
    enabled: boolean;
    /** Provider type. */
    provider: 'anthropic' | 'openai-compatible';
    /** Model name. */
    model: string | null;
    /** API base URL (for openai-compatible). */
    baseUrl: string | null;
    /** Request timeout in ms. Default 60000. */
    timeoutMs: number;
    /** API key. Read from 0600 config file, NEVER logged. */
    apiKey: string | null;
  };
  /** Maximum digest size in characters (~tokens). Default 4000. */
  maxDigestChars: number;
  /** Max concurrent analyzer requests. Default 1. */
  concurrency: number;
  /** Rate limit: max requests per minute. Default 10. */
  maxRequestsPerMinute: number;
}

/** Default analyzer configuration. Cloud OFF by default. */
export const DEFAULT_ANALYZER_CONFIG: AnalyzerConfig = {
  routingPolicy: 'none',
  local: {
    baseUrl: 'http://127.0.0.1:11434',
    model: null,
    timeoutMs: 120_000,
  },
  cloud: {
    enabled: false,
    provider: 'anthropic',
    model: null,
    baseUrl: null,
    timeoutMs: 60_000,
    apiKey: null,
  },
  maxDigestChars: 4000,
  concurrency: 1,
  maxRequestsPerMinute: 10,
};

/** Structured digest for a session -- LLM-ready input. */
export interface SessionDigest {
  tool: AgentTool;
  sessionId: string;
  projectSlug: string;
  goalSeed: string | null;
  /** Ordered user messages (truncated). */
  userMessages: string[];
  /** Tool call names used in the session. */
  toolCalls: string[];
  /** File paths touched in the session. */
  filesTouched: string[];
  /** Time range of session activity. */
  timeRange: { first: string; last: string };
  /** Total message count. */
  messageCount: number;
  /** Whether this is a full-depth digest or metadata-only. */
  depth: 'full' | 'metadata';
}

/** Strict analysis result from LLM -- the output contract. */
export interface AnalysisResult {
  refined_goal: string;
  loop_title: string;
  status_verdict: StatusVerdict;
  confidence: number;
  next_steps: string[];
  tangent_summary: string;
}

/** Persisted analysis record from the database. */
export interface AnalysisRecord {
  tool: AgentTool;
  sessionId: string;
  refinedGoal: string;
  loopTitle: string;
  statusVerdict: StatusVerdict;
  confidence: number;
  nextSteps: string[];
  tangentSummary: string;
  analyzedAt: string;
  analysisFailed: boolean;
  failureReason: string | null;
}

/** Analyzer queue status for UI display. */
export interface AnalyzerStatus {
  analyzed: number;
  pending: number;
  failed: number;
  isRunning: boolean;
  lastAnalyzedAt: string | null;
  provider: string | null;
  model: string | null;
}
