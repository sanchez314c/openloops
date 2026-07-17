/**
 * Resumption brief tests -- generation, resume commands, formatting, edge cases.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Session, TodoItem } from '../../src/types.js';
import {
  generateBrief,
  getResumeCommands,
  formatBriefText,
} from '../../src/engine/brief.js';
import type { ResumptionBrief } from '../../src/engine/brief.js';

/** Build a Session for testing. */
function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'abc-123',
    tool: 'claude',
    projectPath: '/home/user/project',
    projectSlug: 'my-project',
    filePath: '/home/user/.claude/projects/my-project/abc-123.jsonl',
    lastActivity: '2026-07-17T10:00:00.000Z',
    firstActivity: '2026-07-17T08:00:00.000Z',
    live: false,
    goalSeed: 'Build the user dashboard',
    latestTodos: null,
    messageCount: 42,
    ...overrides,
  };
}

function makeTodos(items: Array<{ content: string; status: TodoItem['status'] }>): Session['latestTodos'] {
  return {
    todos: items.map(i => ({ content: i.content, status: i.status })),
    timestamp: '2026-07-17T10:00:00.000Z',
  };
}

// ---------------------------------------------------------------------------
// generateBrief structure
// ---------------------------------------------------------------------------
describe('generateBrief', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-17T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('produces correct basic structure', () => {
    const session = makeSession({
      latestTodos: makeTodos([
        { content: 'Task A', status: 'pending' },
        { content: 'Task B', status: 'completed' },
        { content: 'Task C', status: 'in_progress' },
      ]),
    });

    const brief = generateBrief(session);

    expect(brief.sessionId).toBe('abc-123');
    expect(brief.tool).toBe('claude');
    expect(brief.goalSeed).toBe('Build the user dashboard');
    expect(brief.projectPath).toBe('/home/user/project');
    expect(brief.projectSlug).toBe('my-project');
    expect(brief.messageCount).toBe(42);
    expect(brief.lastActivity).toBe('2026-07-17T10:00:00.000Z');
    expect(brief.firstActivity).toBe('2026-07-17T08:00:00.000Z');
  });

  it('separates incomplete and completed todos', () => {
    const session = makeSession({
      latestTodos: makeTodos([
        { content: 'Pending', status: 'pending' },
        { content: 'WIP', status: 'in_progress' },
        { content: 'Done', status: 'completed' },
      ]),
    });

    const brief = generateBrief(session);
    expect(brief.incompleteTodos).toHaveLength(2);
    expect(brief.completedTodos).toHaveLength(1);
    expect(brief.incompleteTodos.map(t => t.content)).toEqual(['Pending', 'WIP']);
    expect(brief.completedTodos[0]!.content).toBe('Done');
  });

  it('includes resume commands', () => {
    const brief = generateBrief(makeSession());
    expect(brief.resumeCommands.length).toBeGreaterThan(0);
    expect(brief.resumeCommands[0]!.tool).toBe('claude');
  });

  it('generates briefText', () => {
    const brief = generateBrief(makeSession());
    expect(brief.briefText).toBeTruthy();
    expect(brief.briefText).toContain('Resumption Brief');
    expect(brief.briefText).toContain('my-project');
  });
});

// ---------------------------------------------------------------------------
// getResumeCommands per tool
// ---------------------------------------------------------------------------
describe('getResumeCommands', () => {
  it('generates claude resume command (shell-quoted)', () => {
    const session = makeSession({ tool: 'claude', sessionId: 'sess-001' });
    const cmds = getResumeCommands(session);

    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.tool).toBe('claude');
    expect(cmds[0]!.command).toBe("claude --resume 'sess-001'");
    expect(cmds[0]!.workingDir).toBe('/home/user/project');
    expect(cmds[0]!.note).toBeUndefined();
  });

  it('generates codex resume command (shell-quoted)', () => {
    const session = makeSession({ tool: 'codex', sessionId: 'sess-002' });
    const cmds = getResumeCommands(session);

    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.tool).toBe('codex');
    expect(cmds[0]!.command).toBe("codex resume 'sess-002'");
    expect(cmds[0]!.workingDir).toBe('/home/user/project');
    expect(cmds[0]!.note).toBeUndefined();
  });

  it('generates opencode resume command with note (shell-quoted)', () => {
    const session = makeSession({ tool: 'opencode', sessionId: 'sess-003' });
    const cmds = getResumeCommands(session);

    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.tool).toBe('opencode');
    expect(cmds[0]!.command).toBe("opencode '/home/user/project'");
    expect(cmds[0]!.note).toBeTruthy();
    expect(cmds[0]!.note).toContain('no CLI resume command');
  });
});

// ---------------------------------------------------------------------------
// formatBriefText
// ---------------------------------------------------------------------------
describe('formatBriefText', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-17T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('produces valid markdown', () => {
    const session = makeSession({
      latestTodos: makeTodos([
        { content: 'Setup database', status: 'completed' },
        { content: 'Build API', status: 'in_progress' },
        { content: 'Write tests', status: 'pending' },
      ]),
    });

    const brief = generateBrief(session);
    const text = brief.briefText;

    // Markdown heading
    expect(text).toContain('# Resumption Brief -- my-project');
    // Goal line
    expect(text).toContain('Goal: Build the user dashboard');
    // Incomplete section with correct prefixes
    expect(text).toContain('## Incomplete Work');
    expect(text).toContain('- [WIP] Build API');
    expect(text).toContain('- [TODO] Write tests');
    // Completed section
    expect(text).toContain('## Completed');
    expect(text).toContain('- [DONE] Setup database');
    // Metadata
    expect(text).toContain('Messages: 42');
    expect(text).toContain('Project: /home/user/project');
    // Resume commands
    expect(text).toContain('## Resume Commands');
    expect(text).toContain("claude --resume 'abc-123'");
  });

  it('shows "No goal seed captured" when goalSeed is null', () => {
    const brief = generateBrief(makeSession({ goalSeed: null }));
    expect(brief.briefText).toContain('No goal seed captured');
  });

  it('includes opencode note in formatted text (shell-quoted)', () => {
    const brief = generateBrief(makeSession({ tool: 'opencode', sessionId: 'oc-1' }));
    expect(brief.briefText).toContain('# Resume from session list');
  });
});

// ---------------------------------------------------------------------------
// Edge cases: empty todos
// ---------------------------------------------------------------------------
describe('generateBrief / no todos', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-17T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('handles session with no todo data', () => {
    const brief = generateBrief(makeSession({ latestTodos: null }));

    expect(brief.incompleteTodos).toHaveLength(0);
    expect(brief.completedTodos).toHaveLength(0);
    expect(brief.briefText).not.toContain('## Incomplete Work');
    expect(brief.briefText).not.toContain('## Completed');
  });

  it('handles session with empty todo array', () => {
    const brief = generateBrief(makeSession({
      latestTodos: { todos: [], timestamp: '2026-07-17T10:00:00.000Z' },
    }));

    expect(brief.incompleteTodos).toHaveLength(0);
    expect(brief.completedTodos).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Edge cases: all todos completed
// ---------------------------------------------------------------------------
describe('generateBrief / all completed', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-17T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('handles session with all completed todos', () => {
    const session = makeSession({
      latestTodos: makeTodos([
        { content: 'Done A', status: 'completed' },
        { content: 'Done B', status: 'completed' },
      ]),
    });

    const brief = generateBrief(session);
    expect(brief.incompleteTodos).toHaveLength(0);
    expect(brief.completedTodos).toHaveLength(2);
    expect(brief.briefText).not.toContain('## Incomplete Work');
    expect(brief.briefText).toContain('## Completed');
  });
});

// ---------------------------------------------------------------------------
// Idle time formatting
// ---------------------------------------------------------------------------
describe('generateBrief / idle time formatting', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats minutes idle time', () => {
    vi.useFakeTimers();
    // 30 minutes after lastActivity
    vi.setSystemTime(new Date('2026-07-17T10:30:00.000Z'));

    const brief = generateBrief(makeSession({
      lastActivity: '2026-07-17T10:00:00.000Z',
    }));
    expect(brief.idleTime).toBe('30m');
  });

  it('formats hours idle time', () => {
    vi.useFakeTimers();
    // 3 hours after lastActivity
    vi.setSystemTime(new Date('2026-07-17T13:00:00.000Z'));

    const brief = generateBrief(makeSession({
      lastActivity: '2026-07-17T10:00:00.000Z',
    }));
    expect(brief.idleTime).toBe('3h');
  });

  it('formats hours and minutes idle time', () => {
    vi.useFakeTimers();
    // 2 hours 30 minutes after lastActivity
    vi.setSystemTime(new Date('2026-07-17T12:30:00.000Z'));

    const brief = generateBrief(makeSession({
      lastActivity: '2026-07-17T10:00:00.000Z',
    }));
    expect(brief.idleTime).toBe('2h 30m');
  });

  it('formats days idle time', () => {
    vi.useFakeTimers();
    // 3 days after lastActivity
    vi.setSystemTime(new Date('2026-07-20T10:00:00.000Z'));

    const brief = generateBrief(makeSession({
      lastActivity: '2026-07-17T10:00:00.000Z',
    }));
    expect(brief.idleTime).toBe('3d');
  });

  it('formats days and hours idle time', () => {
    vi.useFakeTimers();
    // 2 days 5 hours after lastActivity
    vi.setSystemTime(new Date('2026-07-19T15:00:00.000Z'));

    const brief = generateBrief(makeSession({
      lastActivity: '2026-07-17T10:00:00.000Z',
    }));
    expect(brief.idleTime).toBe('2d 5h');
  });

  it('formats "just now" for very recent', () => {
    vi.useFakeTimers();
    // 30 seconds after lastActivity
    vi.setSystemTime(new Date('2026-07-17T10:00:30.000Z'));

    const brief = generateBrief(makeSession({
      lastActivity: '2026-07-17T10:00:00.000Z',
    }));
    expect(brief.idleTime).toBe('just now');
  });
});
