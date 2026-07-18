/**
 * Digest generator for the analyzer pipeline.
 *
 * Produces a structured JSON digest from a session's indexed data
 * and (for Claude sessions) a targeted transcript re-read.
 * The digest is the LLM-ready input for analysis.
 */

import { createInterface } from 'node:readline';
import type { Session, SessionDigest, AnalyzerConfig } from '../types.js';
import { createFileReadStream } from '../fs/readonly.js';

/** Shape of a Claude JSONL line (partial -- only fields the digest cares about). */
interface DigestLine {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  timestamp?: string;
  message?: {
    role?: string;
    content?: string | Array<{ type: string; text?: string; name?: string; input?: Record<string, unknown> }>;
  };
}

/** Max user messages to capture. */
const MAX_USER_MESSAGES = 20;
/** Max chars per user message. */
const MAX_MSG_LENGTH = 200;

/**
 * Generate a compact structured digest for a session.
 * Claude sessions get full-depth parsing (user messages, tool calls, file paths).
 * Codex/opencode get metadata-level digests from indexed data only.
 */
export async function generateDigest(
  session: Session,
  analyzerConfig: AnalyzerConfig,
): Promise<SessionDigest> {
  if (session.tool === 'claude') {
    return generateClaudeDigest(session, analyzerConfig);
  }
  return generateMetadataDigest(session);
}

/**
 * Full-depth digest for Claude sessions.
 * Re-reads the JSONL file to extract user messages, tool calls, and file paths.
 */
async function generateClaudeDigest(
  session: Session,
  analyzerConfig: AnalyzerConfig,
): Promise<SessionDigest> {
  const userMessages: string[] = [];
  const toolCallSet = new Set<string>();
  const filePathSet = new Set<string>();
  let firstTimestamp: string | null = null;
  let lastTimestamp: string | null = null;
  let totalChars = 0;
  const maxChars = analyzerConfig.maxDigestChars;

  await new Promise<void>((resolve, reject) => {
    const stream = createFileReadStream(session.filePath);
    const rl = createInterface({
      input: stream,
      crlfDelay: Infinity,
    });

    rl.on('line', (line: string) => {
      // Budget check: stop collecting user messages once we hit the char cap
      if (totalChars >= maxChars && userMessages.length >= MAX_USER_MESSAGES) return;

      if (!line.trim()) return;

      let obj: DigestLine;
      try {
        obj = JSON.parse(line) as DigestLine;
      } catch {
        return; // Malformed line -- skip
      }

      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;

      // Track timestamps
      if (obj.timestamp) {
        const ts = obj.timestamp;
        if (!firstTimestamp || ts < firstTimestamp) firstTimestamp = ts;
        if (!lastTimestamp || ts > lastTimestamp) lastTimestamp = ts;
      }

      // User messages: non-sidechain, non-meta
      if (
        obj.type === 'user' &&
        !obj.isSidechain &&
        !obj.isMeta &&
        obj.message &&
        userMessages.length < MAX_USER_MESSAGES &&
        totalChars < maxChars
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

        // Skip system/command messages
        if (
          text.length > 10 &&
          !text.startsWith('<command-') &&
          !text.startsWith('<local-command') &&
          !text.includes('<system-reminder')
        ) {
          const truncated = text.length > MAX_MSG_LENGTH
            ? text.slice(0, MAX_MSG_LENGTH) + '...'
            : text;
          userMessages.push(truncated);
          totalChars += truncated.length;
        }
      }

      // Tool calls from assistant messages
      if (
        obj.type === 'assistant' &&
        obj.message?.content &&
        Array.isArray(obj.message.content)
      ) {
        for (const block of obj.message.content) {
          if (
            typeof block === 'object' &&
            block.type === 'tool_use' &&
            block.name
          ) {
            toolCallSet.add(block.name);

            // Extract file_path from Read, Write, Edit tool inputs
            if (
              (block.name === 'Read' || block.name === 'Write' || block.name === 'Edit') &&
              block.input &&
              typeof block.input === 'object'
            ) {
              const filePath = (block.input as Record<string, unknown>)['file_path'];
              if (typeof filePath === 'string' && filePath.length > 0) {
                filePathSet.add(filePath);
              }
            }
          }
        }
      }
    });

    rl.on('close', () => resolve());
    rl.on('error', (err: NodeJS.ErrnoException) => {
      // File missing or truncated -- degrade gracefully to metadata-only
      if (err.code === 'ENOENT' || err.code === 'ERR_OUT_OF_RANGE') {
        resolve();
      } else {
        reject(err);
      }
    });
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ERR_OUT_OF_RANGE' || err.code === 'ENOENT') {
        resolve();
      } else {
        reject(err);
      }
    });
  });

  return {
    tool: session.tool,
    sessionId: session.sessionId,
    projectSlug: session.projectSlug,
    goalSeed: session.goalSeed,
    userMessages,
    toolCalls: Array.from(toolCallSet).sort(),
    filesTouched: Array.from(filePathSet).sort(),
    timeRange: {
      first: firstTimestamp || session.firstActivity,
      last: lastTimestamp || session.lastActivity,
    },
    messageCount: session.messageCount,
    depth: 'full',
  };
}

/** Metadata-only digest for Codex/opencode sessions. */
function generateMetadataDigest(session: Session): SessionDigest {
  return {
    tool: session.tool,
    sessionId: session.sessionId,
    projectSlug: session.projectSlug,
    goalSeed: session.goalSeed,
    userMessages: session.goalSeed ? [session.goalSeed] : [],
    toolCalls: [],
    filesTouched: [],
    timeRange: {
      first: session.firstActivity,
      last: session.lastActivity,
    },
    messageCount: session.messageCount,
    depth: 'metadata',
  };
}

/**
 * Format a SessionDigest into the text that gets sent to the LLM as input.
 * Deterministic string builder -- same input always produces same output.
 */
export function digestToPromptText(digest: SessionDigest): string {
  const lines: string[] = [];

  lines.push(`## Session Digest`);
  lines.push(`- Tool: ${digest.tool}`);
  lines.push(`- Project: ${digest.projectSlug}`);
  lines.push(`- Session ID: ${digest.sessionId}`);
  lines.push(`- Messages: ${String(digest.messageCount)}`);
  lines.push(`- Time range: ${digest.timeRange.first} to ${digest.timeRange.last}`);
  lines.push(`- Depth: ${digest.depth}`);

  if (digest.goalSeed) {
    lines.push('');
    lines.push(`### Goal Seed`);
    lines.push(digest.goalSeed);
  }

  if (digest.userMessages.length > 0) {
    lines.push('');
    lines.push(`### User Messages (${String(digest.userMessages.length)})`);
    for (let i = 0; i < digest.userMessages.length; i++) {
      lines.push(`${String(i + 1)}. ${digest.userMessages[i]!}`);
    }
  }

  if (digest.toolCalls.length > 0) {
    lines.push('');
    lines.push(`### Tools Used (${String(digest.toolCalls.length)})`);
    lines.push(digest.toolCalls.join(', '));
  }

  if (digest.filesTouched.length > 0) {
    lines.push('');
    lines.push(`### Files Touched (${String(digest.filesTouched.length)})`);
    for (const fp of digest.filesTouched) {
      lines.push(`- ${fp}`);
    }
  }

  return lines.join('\n');
}
