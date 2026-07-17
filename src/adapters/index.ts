/**
 * Adapter registry — one import to get all adapters.
 */

export { ClaudeAdapter } from './claude.js';
export { CodexAdapter } from './codex.js';
export { OpencodeAdapter } from './opencode.js';
export type {
  SessionAdapter,
  DiscoveredSession,
  ParsedSession,
  IncrementalContext,
} from './types.js';

import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { OpencodeAdapter } from './opencode.js';
import type { SessionAdapter } from './types.js';

/** Get all registered adapters. */
export function getAllAdapters(): SessionAdapter[] {
  return [new ClaudeAdapter(), new CodexAdapter(), new OpencodeAdapter()];
}
