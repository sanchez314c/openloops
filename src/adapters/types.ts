/**
 * Adapter interface — the extensible seam for tool-specific session parsing.
 *
 * One interface, three implementations (Claude full-parse, Codex discovery+liveness,
 * opencode discovery+liveness). Future adapters (Gemini CLI, Aider, Cursor) slot in
 * by implementing this same interface.
 */

import type { AgentTool, Session, LoopsConfig } from '../types.js';

/** Raw discovered session file before full parsing. */
export interface DiscoveredSession {
  /** Unique session identifier. */
  sessionId: string;
  /** Which tool. */
  tool: AgentTool;
  /** Absolute path to the session file/record. */
  filePath: string;
  /** Project path derived from the session store location. */
  projectPath: string;
  /** Project slug (short identifier). */
  projectSlug: string;
  /** File modification time as ISO string — used for liveness. */
  lastModified: string;
  /** File size in bytes — used for incremental indexing. */
  fileSize: number;
}

/** Result of parsing a session file. */
export interface ParsedSession {
  /** The discovered session info. */
  discovery: DiscoveredSession;
  /** First substantive user message, truncated to goalSeedMaxLength. */
  goalSeed: string | null;
  /** Latest todo snapshot (last write wins). */
  latestTodos: {
    todos: Array<{ content: string; status: string; activeForm?: string; priority?: string }>;
    timestamp: string;
  } | null;
  /** Total message count (user + assistant messages). */
  messageCount: number;
  /** ISO timestamp of first message. */
  firstActivity: string;
  /** ISO timestamp of last message. */
  lastActivity: string;
  /** Number of malformed/skipped lines. */
  parseWarnings: number;
  /** When set, overrides the lossy slug-decoded projectPath with the real
   *  cwd extracted from the JSONL content (L1 fix). */
  projectPathOverride?: string;
  /** True when this result was produced from an incremental (delta-only) parse. */
  isIncremental?: boolean;
}

/** Incremental parse context — resume from byte offset. */
export interface IncrementalContext {
  /** Last known file size in bytes. */
  lastSize: number;
  /** Byte offset to resume parsing from. */
  byteOffset: number;
  /** Last known modification time. */
  lastMtime: string;
}

/**
 * Adapter contract — every tool adapter implements this.
 */
export interface SessionAdapter {
  /** Which tool this adapter handles. */
  readonly tool: AgentTool;

  /**
   * Discover all session files/records for this tool.
   * Returns raw discovery info without full parsing.
   */
  discover(config: LoopsConfig): Promise<DiscoveredSession[]>;

  /**
   * Fully parse a session file. For Claude: streams JSONL, extracts goal seed,
   * todo snapshots, message counts. For Codex/opencode: basic discovery-level parse.
   *
   * @param session - The discovered session to parse.
   * @param config - App configuration.
   * @param incremental - Optional context for resuming from a byte offset.
   * @returns Parsed session data, or null if the file is empty/unreadable.
   */
  parse(
    session: DiscoveredSession,
    config: LoopsConfig,
    incremental?: IncrementalContext,
  ): Promise<ParsedSession | null>;

  /**
   * Check if a session is currently live (has recent activity).
   * Default heuristic: mtime within livenessThresholdMinutes.
   */
  isLive(session: DiscoveredSession, config: LoopsConfig): boolean;

  /**
   * Get directories to watch for new/changed session files.
   */
  getWatchPaths(config: LoopsConfig): string[];

  /**
   * Resolve a file path to a tool/session identity for activity tracking.
   * Called by the activity monitor when a watched file changes.
   * Returns null if the file is not recognized by this adapter.
   */
  resolveActivityPath(filePath: string): { tool: AgentTool; sessionId: string } | null;
}
