/**
 * Synthetic JSONL fixture generators for testing.
 *
 * Shapes derived from real Claude Code, Codex, and opencode data.
 * No real transcript content — all synthetic for privacy.
 */

/** Generate a Claude Code JSONL line. */
export function claudeLine(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

/** Generate a Claude Code user message line. */
export function claudeUserMessage(opts: {
  content: string;
  sessionId?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  timestamp?: string;
  cwd?: string;
}): string {
  return claudeLine({
    parentUuid: opts.parentUuid ?? null,
    isSidechain: opts.isSidechain ?? false,
    type: 'user',
    message: {
      role: 'user',
      content: opts.content,
    },
    ...(opts.isMeta ? { isMeta: true } : {}),
    uuid: opts.uuid ?? crypto.randomUUID(),
    timestamp: opts.timestamp ?? new Date().toISOString(),
    sessionId: opts.sessionId ?? 'test-session-1',
    cwd: opts.cwd ?? '/home/test',
    version: '2.1.212',
  });
}

/** Generate a Claude Code assistant message with TodoWrite. */
export function claudeTodoWrite(opts: {
  todos: Array<{ content: string; status: string; activeForm?: string }>;
  sessionId?: string;
  parentUuid?: string;
  timestamp?: string;
  isSidechain?: boolean;
}): string {
  return claudeLine({
    parentUuid: opts.parentUuid ?? 'parent-1',
    isSidechain: opts.isSidechain ?? false,
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'tool-' + crypto.randomUUID().slice(0, 8),
          name: 'TodoWrite',
          input: { todos: opts.todos },
        },
      ],
    },
    uuid: crypto.randomUUID(),
    timestamp: opts.timestamp ?? new Date().toISOString(),
    sessionId: opts.sessionId ?? 'test-session-1',
  });
}

/** Generate a Claude Code assistant text message. */
export function claudeAssistantMessage(opts: {
  text: string;
  sessionId?: string;
  parentUuid?: string;
  timestamp?: string;
  isSidechain?: boolean;
}): string {
  return claudeLine({
    parentUuid: opts.parentUuid ?? 'parent-1',
    isSidechain: opts.isSidechain ?? false,
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: opts.text }],
    },
    uuid: crypto.randomUUID(),
    timestamp: opts.timestamp ?? new Date().toISOString(),
    sessionId: opts.sessionId ?? 'test-session-1',
  });
}

/** Generate a Claude Code queue-operation line. */
export function claudeQueueOp(opts: {
  operation: 'enqueue' | 'dequeue';
  sessionId?: string;
  timestamp?: string;
  content?: string;
}): string {
  const base: Record<string, unknown> = {
    type: 'queue-operation',
    operation: opts.operation,
    timestamp: opts.timestamp ?? new Date().toISOString(),
    sessionId: opts.sessionId ?? 'test-session-1',
  };
  if (opts.content) base['content'] = opts.content;
  return claudeLine(base);
}

/** Generate a Codex session_meta line. */
export function codexSessionMeta(opts: {
  sessionId: string;
  id: string;
  cwd?: string;
  timestamp?: string;
  threadSource?: string;
  cliVersion?: string;
}): string {
  return JSON.stringify({
    timestamp: opts.timestamp ?? new Date().toISOString(),
    type: 'session_meta',
    payload: {
      session_id: opts.sessionId,
      id: opts.id,
      cwd: opts.cwd ?? '/home/test',
      timestamp: opts.timestamp ?? new Date().toISOString(),
      cli_version: opts.cliVersion ?? '0.144.4',
      originator: 'codex-tui',
      thread_source: opts.threadSource ?? 'main',
    },
  });
}

/** Generate a Codex event_msg line. */
export function codexEventMsg(opts: {
  eventType: string;
  timestamp?: string;
}): string {
  return JSON.stringify({
    timestamp: opts.timestamp ?? new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: opts.eventType,
    },
  });
}

/** Generate a Codex response_item (user message). */
export function codexUserMessage(opts: {
  text: string;
  timestamp?: string;
}): string {
  return JSON.stringify({
    timestamp: opts.timestamp ?? new Date().toISOString(),
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: opts.text },
      ],
    },
  });
}

/**
 * Generate a complete Claude Code JSONL fixture with realistic structure.
 * Returns array of lines (join with \n to write to file).
 */
export function generateClaudeFixture(opts: {
  sessionId: string;
  goalMessage: string;
  todos?: Array<{ content: string; status: string; activeForm?: string }>;
  todosUpdated?: Array<{ content: string; status: string; activeForm?: string }>;
  messageCount?: number;
  startTime?: string;
  endTime?: string;
  includeSidechain?: boolean;
  includeMeta?: boolean;
  includeTruncated?: boolean;
}): string[] {
  const lines: string[] = [];
  const start = opts.startTime ?? '2026-07-17T10:00:00.000Z';
  const end = opts.endTime ?? '2026-07-17T11:00:00.000Z';

  // Queue operations
  lines.push(claudeQueueOp({ operation: 'enqueue', sessionId: opts.sessionId, timestamp: start, content: opts.goalMessage }));
  lines.push(claudeQueueOp({ operation: 'dequeue', sessionId: opts.sessionId, timestamp: start }));

  // Meta message (should be skipped for goal seed)
  if (opts.includeMeta) {
    lines.push(claudeUserMessage({
      content: '<local-command-caveat>System message</local-command-caveat>',
      sessionId: opts.sessionId,
      isMeta: true,
      timestamp: start,
    }));
  }

  // First real user message (goal seed)
  lines.push(claudeUserMessage({
    content: opts.goalMessage,
    sessionId: opts.sessionId,
    timestamp: start,
  }));

  // Sidechain message (should NOT be used as goal seed)
  if (opts.includeSidechain) {
    lines.push(claudeUserMessage({
      content: 'This is a sidechain/subagent message that should not be the goal seed',
      sessionId: opts.sessionId,
      isSidechain: true,
      timestamp: start,
    }));
  }

  // Assistant response
  lines.push(claudeAssistantMessage({
    text: 'I will work on this task now.',
    sessionId: opts.sessionId,
    timestamp: start,
  }));

  // TodoWrite (initial)
  if (opts.todos) {
    lines.push(claudeTodoWrite({
      todos: opts.todos,
      sessionId: opts.sessionId,
      timestamp: start,
    }));
  }

  // Additional messages
  const extraCount = (opts.messageCount ?? 4) - 4;
  for (let i = 0; i < extraCount; i++) {
    const t = new Date(new Date(start).getTime() + (i + 1) * 60000).toISOString();
    lines.push(claudeAssistantMessage({
      text: `Working on step ${i + 1}...`,
      sessionId: opts.sessionId,
      timestamp: t,
    }));
  }

  // TodoWrite (updated, if provided — last write wins)
  if (opts.todosUpdated) {
    lines.push(claudeTodoWrite({
      todos: opts.todosUpdated,
      sessionId: opts.sessionId,
      timestamp: end,
    }));
  }

  // Truncated line (if requested)
  if (opts.includeTruncated) {
    lines.push('{"type":"assistant","message":{"role":"assistant","content":[{"type":"tex');
  }

  return lines;
}

/**
 * Generate a complete Codex JSONL fixture.
 */
export function generateCodexFixture(opts: {
  sessionId: string;
  threadId: string;
  cwd?: string;
  goalMessage?: string;
  timestamp?: string;
  isSubagent?: boolean;
}): string[] {
  const lines: string[] = [];
  const ts = opts.timestamp ?? '2026-07-17T10:00:00.000Z';

  lines.push(codexSessionMeta({
    sessionId: opts.sessionId,
    id: opts.threadId,
    cwd: opts.cwd,
    timestamp: ts,
    threadSource: opts.isSubagent ? 'subagent' : 'main',
  }));

  lines.push(codexEventMsg({ eventType: 'task_started', timestamp: ts }));

  if (opts.goalMessage) {
    lines.push(codexUserMessage({ text: opts.goalMessage, timestamp: ts }));
  }

  return lines;
}
