/**
 * Resumption brief generator v1 — mechanical, no LLM.
 *
 * Produces structured briefs from session data with resume commands
 * per tool and formatted text ready for clipboard.
 */

import type { Session, TodoItem, AgentTool } from '../types.js';

/**
 * POSIX single-quote shell escaping: wrap in '...' and escape embedded
 * single quotes as '\'' (end quote, literal backslash-quote, reopen).
 * Also rejects control characters and newlines which have no safe shell representation.
 */
export function shSingle(s: string): string {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\n\r]/.test(s)) {
    throw new Error('Shell argument contains control characters');
  }
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * Validate session ID format. Claude/Codex use UUIDs, opencode uses integer IDs.
 * Defense-in-depth: rejects anything outside [A-Za-z0-9_-] at index time.
 */
export function isValidSessionId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(id) && id.length > 0 && id.length <= 256;
}

export interface ResumeCommand {
  tool: string;
  command: string;
  workingDir: string;
  note?: string;
}

export interface ResumptionBrief {
  sessionId: string;
  tool: AgentTool;
  goalSeed: string | null;
  incompleteTodos: TodoItem[];
  completedTodos: TodoItem[];
  lastActivity: string;
  firstActivity: string;
  idleTime: string;
  projectPath: string;
  projectSlug: string;
  messageCount: number;
  resumeCommands: ResumeCommand[];
  briefText: string;
  /** Analysis-derived fields (present only when session has been analyzed). */
  refinedGoal?: string;
  nextSteps?: string[];
  tangentSummary?: string;
}

/** Format a duration in milliseconds to human-readable idle time. */
function formatIdleTime(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const remainMin = minutes % 60;
    return remainMin > 0 ? `${hours}h ${remainMin}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remainHours = hours % 24;
  return remainHours > 0 ? `${days}d ${remainHours}h` : `${days}d`;
}

/** Build resume commands for a given session. */
export function getResumeCommands(session: Session): ResumeCommand[] {
  const commands: ResumeCommand[] = [];

  switch (session.tool) {
    case 'claude':
      commands.push({
        tool: 'claude',
        command: `claude --resume ${shSingle(session.sessionId)}`,
        workingDir: session.projectPath,
      });
      break;
    case 'codex':
      commands.push({
        tool: 'codex',
        command: `codex resume ${shSingle(session.sessionId)}`,
        workingDir: session.projectPath,
      });
      break;
    case 'opencode':
      commands.push({
        tool: 'opencode',
        command: `opencode ${shSingle(session.projectPath)}`,
        workingDir: session.projectPath,
        note: 'Resume from session list in TUI (no CLI resume command available)',
      });
      break;
  }

  return commands;
}

/** Generate a structured resumption brief from a session. */
export function generateBrief(session: Session): ResumptionBrief {
  const todos = session.latestTodos?.todos ?? [];
  const incompleteTodos = todos.filter(
    t => t.status === 'pending' || t.status === 'in_progress',
  );
  const completedTodos = todos.filter(t => t.status === 'completed');

  const idleMs = Date.now() - new Date(session.lastActivity).getTime();
  const idleTime = formatIdleTime(idleMs);

  const resumeCommands = getResumeCommands(session);

  const brief: ResumptionBrief = {
    sessionId: session.sessionId,
    tool: session.tool,
    goalSeed: session.goalSeed,
    incompleteTodos,
    completedTodos,
    lastActivity: session.lastActivity,
    firstActivity: session.firstActivity,
    idleTime,
    projectPath: session.projectPath,
    projectSlug: session.projectSlug,
    messageCount: session.messageCount,
    resumeCommands,
    briefText: '', // filled below
  };

  // Attach analysis-derived fields if available
  if (session.analysis && !session.analysis.analysisFailed) {
    brief.refinedGoal = session.analysis.refinedGoal;
    if (session.analysis.nextSteps.length > 0) {
      brief.nextSteps = session.analysis.nextSteps;
    }
    if (session.analysis.tangentSummary) {
      brief.tangentSummary = session.analysis.tangentSummary;
    }
  }

  brief.briefText = formatBriefText(brief);
  return brief;
}

/** Format a brief into clean, copyable markdown text. */
export function formatBriefText(brief: ResumptionBrief): string {
  const lines: string[] = [];

  lines.push(`# Resumption Brief -- ${brief.projectSlug}`);
  lines.push('');
  if (brief.refinedGoal) {
    lines.push(`Goal: ${brief.refinedGoal}`);
    if (brief.goalSeed) {
      lines.push(`Original goal seed: ${brief.goalSeed}`);
    }
  } else {
    lines.push(`Goal: ${brief.goalSeed ?? 'No goal seed captured'}`);
  }

  if (brief.incompleteTodos.length > 0) {
    lines.push('');
    lines.push('## Incomplete Work');
    for (const todo of brief.incompleteTodos) {
      const prefix = todo.status === 'in_progress' ? '[WIP]' : '[TODO]';
      lines.push(`- ${prefix} ${todo.content}`);
    }
  }

  if (brief.completedTodos.length > 0) {
    lines.push('');
    lines.push('## Completed');
    for (const todo of brief.completedTodos) {
      lines.push(`- [DONE] ${todo.content}`);
    }
  }

  if (brief.nextSteps && brief.nextSteps.length > 0) {
    lines.push('');
    lines.push('## Next Steps');
    for (const step of brief.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  if (brief.tangentSummary) {
    lines.push('');
    lines.push('## Tangent/Drift');
    lines.push(brief.tangentSummary);
  }

  lines.push('');
  lines.push(`Last Active: ${brief.lastActivity} (${brief.idleTime} ago)`);
  lines.push(`Messages: ${brief.messageCount}`);
  lines.push(`Project: ${brief.projectPath}`);

  if (brief.resumeCommands.length > 0) {
    lines.push('');
    lines.push('## Resume Commands');
    for (const cmd of brief.resumeCommands) {
      lines.push(`cd ${shSingle(cmd.workingDir)} && ${cmd.command}`);
      if (cmd.note) {
        lines.push(`# ${cmd.note}`);
      }
    }
  }

  return lines.join('\n');
}
