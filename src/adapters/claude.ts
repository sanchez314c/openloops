/**
 * Claude Code session adapter.
 *
 * Full JSONL streaming parser. Files can exceed 100MB — never whole-file reads.
 * Extracts goal seed (first substantive non-sidechain user message),
 * latest TodoWrite snapshot (last call wins), timestamps, message counts.
 *
 * Session store layout:
 *   ~/.claude/projects/<project-slug>/<session-uuid>.jsonl
 *   ~/.claude/projects/<project-slug>/<session-uuid>/subagents/<agent-id>.jsonl
 *
 * Subagent files are discovered but their content does NOT pollute the
 * main-thread goal seed — isSidechain entries are filtered.
 */

import { createInterface } from 'node:readline';
import { basename, dirname } from 'node:path';
import type { LoopsConfig } from '../types.js';
import type {
  SessionAdapter,
  DiscoveredSession,
  ParsedSession,
  IncrementalContext,
} from './types.js';
import {
  findFiles,
  statFileSync,
  createFileReadStream,
  pathExists,
  listDir,
  joinPath,
} from '../fs/readonly.js';
import { getStorePaths } from '../config.js';

/** Shape of a Claude Code JSONL line (partial — only fields we use). */
interface ClaudeLine {
  type?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: {
    role?: string;
    content?: string | Array<{ type: string; text?: string; name?: string; input?: unknown }>;
  };
  uuid?: string;
  timestamp?: string;
  sessionId?: string;
  cwd?: string;
}

/** Shape of a TodoWrite input block. */
interface TodoWriteInput {
  todos: Array<{
    content: string;
    status: string;
    activeForm?: string;
  }>;
}

/**
 * Decode project slug back to a path.
 * Claude encodes project paths by replacing / with - and prepending -.
 * e.g., "-home-user" -> "/home/user"
 *       "-media-user-RAID-..." -> "/home/user/RAID/..."
 */
function slugToPath(slug: string): string {
  // The slug starts with - and replaces each / with -
  // We can't perfectly reverse this since directory names could contain hyphens,
  // but we reconstruct by trying known patterns.
  if (!slug.startsWith('-')) return slug;
  return '/' + slug.slice(1).replace(/-/g, '/');
}

/**
 * Extract session UUID from a JSONL filename.
 * Format: <uuid>.jsonl  or  agent-<id>.jsonl (subagent)
 */
function extractSessionId(filename: string): string {
  return basename(filename, '.jsonl');
}

/** Check if a file is a subagent file (lives in a subagents/ directory). */
function isSubagentFile(filePath: string): boolean {
  return filePath.includes('/subagents/');
}

/** Normalize a timestamp to canonical ISO 8601 UTC format.
 *  Guards against Invalid Date; falls back to the provided fallback or null. */
function normalizeTimestamp(ts: string | undefined, fallback?: string): string | null {
  if (!ts) return fallback ?? null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return fallback ?? null;
  return d.toISOString();
}

export class ClaudeAdapter implements SessionAdapter {
  readonly tool = 'claude' as const;

  async discover(config: LoopsConfig): Promise<DiscoveredSession[]> {
    const storePath = getStorePaths(config).claude;
    if (!pathExists(storePath)) return [];

    const sessions: DiscoveredSession[] = [];
    const projectDirs = listDir(storePath);

    for (const slug of projectDirs) {
      const projectDir = joinPath(storePath, slug);
      const st = statFileSync(projectDir);
      if (!st?.isDirectory) continue;

      const projectPath = slugToPath(slug);

      // Find all .jsonl files (including in subagent dirs)
      const jsonlFiles = findFiles(projectDir, name => name.endsWith('.jsonl'));

      for (const filePath of jsonlFiles) {
        // Skip subagent files — they'll be associated via parent session
        if (isSubagentFile(filePath)) continue;

        const sessionId = extractSessionId(basename(filePath));
        const fileStat = statFileSync(filePath);
        if (!fileStat || fileStat.size === 0) continue;

        sessions.push({
          sessionId,
          tool: 'claude',
          filePath,
          projectPath,
          projectSlug: slug,
          lastModified: fileStat.mtime.toISOString(),
          fileSize: fileStat.size,
        });
      }
    }

    return sessions;
  }

  async parse(
    session: DiscoveredSession,
    config: LoopsConfig,
    incremental?: IncrementalContext,
  ): Promise<ParsedSession | null> {
    const fileStat = statFileSync(session.filePath);
    if (!fileStat || fileStat.size === 0) return null;

    // Determine start position
    const startByte = incremental?.byteOffset ?? 0;

    // Accumulator object to avoid TypeScript closure-mutation narrowing issues
    const acc = {
      goalSeed: null as string | null,
      latestTodos: null as {
        todos: Array<{ content: string; status: string; activeForm?: string }>;
        timestamp: string;
      } | null,
      messageCount: 0,
      firstTimestamp: null as string | null,
      lastTimestamp: null as string | null,
      parseWarnings: 0,
      /** Real project path captured from cwd field (L1 fix for lossy slugToPath). */
      projectCwd: null as string | null,
    };

    const isIncremental = startByte > 0;

    await new Promise<void>((resolve, reject) => {
      const stream = createFileReadStream(session.filePath, startByte);
      const rl = createInterface({
        input: stream,
        crlfDelay: Infinity,
      });

      rl.on('line', (line: string) => {
        if (!line.trim()) return;

        let obj: ClaudeLine;
        try {
          obj = JSON.parse(line) as ClaudeLine;
        } catch {
          acc.parseWarnings++;
          return; // Malformed/truncated line — skip, don't crash
        }

        // GPT#4: Valid JSON but wrong shape (null, number, array, string)
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          acc.parseWarnings++;
          return;
        }

        const rawTs = obj.timestamp;
        const ts = normalizeTimestamp(rawTs);
        if (ts) {
          if (!acc.firstTimestamp || ts < acc.firstTimestamp) acc.firstTimestamp = ts;
          if (!acc.lastTimestamp || ts > acc.lastTimestamp) acc.lastTimestamp = ts;
        }

        // Capture cwd from the first line that has it (L1: avoids lossy slugToPath)
        if (!acc.projectCwd && !isIncremental && obj.cwd) {
          acc.projectCwd = obj.cwd;
        }

        // Count user and assistant messages
        if (obj.type === 'user' || obj.type === 'assistant') {
          acc.messageCount++;
        }

        // Goal seed: first substantive, non-sidechain, non-meta user message
        if (
          !acc.goalSeed &&
          !isIncremental &&
          obj.type === 'user' &&
          !obj.isSidechain &&
          !obj.isMeta &&
          obj.message
        ) {
          const content = obj.message.content;
          let text = '';

          if (typeof content === 'string') {
            text = content;
          } else if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === 'text' && block.text) {
                text = block.text;
                break;
              }
            }
          }

          // Skip command/system messages
          if (
            text.length > 20 &&
            !text.startsWith('<command-') &&
            !text.startsWith('<local-command') &&
            !text.includes('<system-reminder')
          ) {
            acc.goalSeed = text.slice(0, config.goalSeedMaxLength);
          }
        }

        // TodoWrite: extract from assistant message content blocks
        if (obj.type === 'assistant' && obj.message?.content && Array.isArray(obj.message.content)) {
          for (const block of obj.message.content) {
            if (
              typeof block === 'object' &&
              block.type === 'tool_use' &&
              (block.name === 'TodoWrite' || block.name === 'TodoRead')
            ) {
              // Only TodoWrite updates state; TodoRead just reads
              if (block.name === 'TodoWrite' && block.input) {
                const input = block.input as TodoWriteInput;
                if (input.todos && Array.isArray(input.todos)) {
                  acc.latestTodos = {
                    todos: input.todos,
                    timestamp: ts || new Date().toISOString(),
                  };
                }
              }
            }
          }
        }
      });

      rl.on('close', () => resolve());
      rl.on('error', (err: Error) => reject(err));
      stream.on('error', (err: Error) => {
        // Handle truncated files gracefully
        if ((err as NodeJS.ErrnoException).code === 'ERR_OUT_OF_RANGE') {
          resolve();
        } else {
          reject(err);
        }
      });
    });

    // Build the result
    const now = new Date().toISOString();
    return {
      discovery: session,
      goalSeed: acc.goalSeed,
      latestTodos: acc.latestTodos
        ? {
            todos: acc.latestTodos.todos.map(t => ({
              content: t.content,
              status: t.status,
              activeForm: t.activeForm,
            })),
            timestamp: acc.latestTodos.timestamp,
          }
        : null,
      messageCount: acc.messageCount,
      firstActivity: acc.firstTimestamp || now,
      lastActivity: acc.lastTimestamp || session.lastModified,
      parseWarnings: acc.parseWarnings,
      projectPathOverride: acc.projectCwd || undefined,
      isIncremental,
    };
  }

  isLive(session: DiscoveredSession, config: LoopsConfig): boolean {
    const st = statFileSync(session.filePath);
    if (!st) return false;
    const ageMinutes = (Date.now() - st.mtimeMs) / 60_000;
    return ageMinutes <= config.livenessThresholdMinutes;
  }

  getWatchPaths(config: LoopsConfig): string[] {
    const storePath = getStorePaths(config).claude;
    return pathExists(storePath) ? [storePath] : [];
  }

  resolveActivityPath(filePath: string): { tool: 'claude'; sessionId: string } | null {
    const match = /\.claude\/projects\/[^/]+\/([0-9a-f-]{36})\.jsonl$/.exec(filePath);
    if (match?.[1]) return { tool: 'claude', sessionId: match[1] };
    return null;
  }
}
