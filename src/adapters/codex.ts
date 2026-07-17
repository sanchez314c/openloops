/**
 * Codex (OpenAI) session adapter.
 *
 * Discovery + liveness depth. Session store layout:
 *   ~/.codex/sessions/YYYY/MM/DD/rollout-<date>-<uuid>.jsonl
 *
 * Year-sharded by date. Each file starts with a session_meta line
 * containing session_id, cwd, cli_version, and thread_source.
 * Subagent threads have thread_source: "subagent".
 */

import { basename } from 'node:path';
import { createInterface } from 'node:readline';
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
  pathExists,
  createFileReadStream,
  joinPath,
  listDir,
} from '../fs/readonly.js';
import { getStorePaths } from '../config.js';

/** Extract metadata from the Codex JSONL filename. */
function parseFilename(filename: string): { date: string; uuid: string } | null {
  // Format: rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl
  const match = filename.match(/^rollout-(\d{4}-\d{2}-\d{2})T(\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/);
  if (!match?.[1] || !match?.[3]) return null;
  return { date: match[1], uuid: match[3] };
}

/** Derive project path from cwd in session_meta. */
function deriveProjectSlug(cwd: string): string {
  return cwd.replace(/\//g, '-').replace(/^-/, '');
}

/** Normalize a timestamp to canonical ISO 8601 UTC format. */
function normalizeTimestamp(ts: string | undefined): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return d.toISOString();
}

export class CodexAdapter implements SessionAdapter {
  readonly tool = 'codex' as const;

  async discover(config: LoopsConfig): Promise<DiscoveredSession[]> {
    const storePath = getStorePaths(config).codex;
    if (!pathExists(storePath)) return [];

    const sessions: DiscoveredSession[] = [];
    const jsonlFiles = findFiles(storePath, name => name.endsWith('.jsonl'));

    for (const filePath of jsonlFiles) {
      const filename = basename(filePath);
      const parsed = parseFilename(filename);
      if (!parsed) continue;

      const fileStat = statFileSync(filePath);
      if (!fileStat || fileStat.size === 0) continue;

      // Read just the first line to get session_meta
      let sessionId = parsed.uuid;
      let projectPath = '';
      let isSubagent = false;

      try {
        const meta = await this.readSessionMeta(filePath);
        if (meta) {
          // session_id is the canonical session identifier; id is the per-thread
          // unique ID (they differ for forked/subagent threads). Prefer session_id.
          sessionId = meta.sessionId || meta.id || parsed.uuid;
          projectPath = meta.cwd || '';
          isSubagent = meta.threadSource === 'subagent';
        }
      } catch {
        // Fall back to filename-based ID
      }

      // Skip subagent threads — they belong to a parent session
      if (isSubagent) continue;

      sessions.push({
        sessionId,
        tool: 'codex',
        filePath,
        projectPath,
        projectSlug: projectPath ? deriveProjectSlug(projectPath) : parsed.date,
        lastModified: fileStat.mtime.toISOString(),
        fileSize: fileStat.size,
      });
    }

    return sessions;
  }

  async parse(
    session: DiscoveredSession,
    config: LoopsConfig,
    _incremental?: IncrementalContext,
  ): Promise<ParsedSession | null> {
    const fileStat = statFileSync(session.filePath);
    if (!fileStat || fileStat.size === 0) return null;

    // Discovery-level parse: extract first user message as goal seed,
    // count messages, get timestamps
    let goalSeed: string | null = null;
    let messageCount = 0;
    let firstTimestamp: string | null = null;
    let lastTimestamp: string | null = null;
    let parseWarnings = 0;

    await new Promise<void>((resolve, reject) => {
      const stream = createFileReadStream(session.filePath);
      const rl = createInterface({ input: stream, crlfDelay: Infinity });

      rl.on('line', (line: string) => {
        if (!line.trim()) return;

        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          parseWarnings++;
          return;
        }

        // GPT#4: Valid JSON but wrong shape (null, number, array, string)
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          parseWarnings++;
          return;
        }

        const rawTs = obj['timestamp'] as string | undefined;
        const ts = normalizeTimestamp(rawTs);
        if (ts) {
          if (!firstTimestamp || ts < firstTimestamp) firstTimestamp = ts;
          if (!lastTimestamp || ts > lastTimestamp) lastTimestamp = ts;
        }

        // Count response_item messages
        if (obj['type'] === 'response_item') {
          const payload = obj['payload'] as Record<string, unknown> | undefined;
          if (payload?.['role'] === 'user' || payload?.['role'] === 'assistant') {
            messageCount++;
          }

          // Goal seed from first user message
          if (!goalSeed && payload?.['role'] === 'user') {
            const content = payload['content'] as Array<Record<string, string>> | undefined;
            if (Array.isArray(content)) {
              for (const block of content) {
                if (
                  block['type'] === 'input_text' &&
                  block['text'] &&
                  block['text'].length > 20 &&
                  !block['text'].startsWith('<') &&
                  !block['text'].startsWith('#')
                ) {
                  goalSeed = block['text'].slice(0, config.goalSeedMaxLength);
                  break;
                }
              }
            }
          }
        }

        // Count event messages
        if (obj['type'] === 'event_msg') {
          messageCount++;
        }
      });

      rl.on('close', () => resolve());
      rl.on('error', (err: Error) => reject(err));
      stream.on('error', (err: Error) => {
        // ERR_OUT_OF_RANGE: truncated file (e.g., incremental offset beyond new size).
        // Resolve cleanly, matching Claude adapter behavior.
        if ((err as NodeJS.ErrnoException).code === 'ERR_OUT_OF_RANGE') {
          resolve();
        } else {
          // Real stream errors: record as parse warning, still resolve so the
          // session is persisted (with warning count), rather than silently
          // swallowing the error as if nothing happened.
          parseWarnings++;
          resolve();
        }
      });
    });

    return {
      discovery: session,
      goalSeed,
      latestTodos: null, // Codex doesn't have TodoWrite
      messageCount,
      firstActivity: firstTimestamp || session.lastModified,
      lastActivity: lastTimestamp || session.lastModified,
      parseWarnings,
    };
  }

  isLive(session: DiscoveredSession, config: LoopsConfig): boolean {
    const st = statFileSync(session.filePath);
    if (!st) return false;
    const ageMinutes = (Date.now() - st.mtimeMs) / 60_000;
    return ageMinutes <= config.livenessThresholdMinutes;
  }

  getWatchPaths(config: LoopsConfig): string[] {
    const storePath = getStorePaths(config).codex;
    return pathExists(storePath) ? [storePath] : [];
  }

  resolveActivityPath(filePath: string): { tool: 'codex'; sessionId: string } | null {
    const filename = basename(filePath);
    const parsed = parseFilename(filename);
    if (!parsed) return null;
    return { tool: 'codex', sessionId: parsed.uuid };
  }

  /** Read just the session_meta from the first line. */
  private async readSessionMeta(
    filePath: string,
  ): Promise<{ sessionId: string; id: string; cwd: string; threadSource: string } | null> {
    return new Promise((resolve, reject) => {
      const stream = createFileReadStream(filePath);
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      let resolved = false;

      rl.on('line', (line: string) => {
        if (resolved) return;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj['type'] === 'session_meta') {
            const payload = obj['payload'] as Record<string, unknown>;
            resolved = true;
            rl.close();
            stream.destroy();
            resolve({
              sessionId: (payload['session_id'] as string) || '',
              id: (payload['id'] as string) || '',
              cwd: (payload['cwd'] as string) || '',
              threadSource: (payload['thread_source'] as string) || 'main',
            });
          }
        } catch {
          // Skip malformed first line
        }
      });

      rl.on('close', () => {
        if (!resolved) resolve(null);
      });
      rl.on('error', () => {
        if (!resolved) resolve(null);
      });
      stream.on('error', () => {
        if (!resolved) resolve(null);
      });
    });
  }
}
