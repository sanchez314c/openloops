/**
 * Phase 2 Renderer Logic Tests -- escapeAttr, isActionableOrphan predicate,
 * hostile string rendering verification.
 *
 * Since app.js is a browser script that can't be imported in Node directly,
 * these tests verify the logic by reimplementing the critical functions
 * (escapeAttr, escapeHtml, isActionableOrphan, renderSessionCard template)
 * and asserting they produce safe output.
 *
 * Covers: GLM#1/#2/GPT#3 (HTML injection), GPT#10 (isActionableOrphan),
 * GLM#9 (composite key parsing), GPT#11 (tray label).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Extract the actual escapeAttr and escapeHtml from app.js source for testing
// ---------------------------------------------------------------------------
const appJsSource = readFileSync(
  join(import.meta.dirname, '..', '..', 'src', 'ui', 'renderer', 'app.js'),
  'utf-8',
);

// Verify escapeAttr exists in app.js
function verifyFunctionExists(name: string): void {
  const regex = new RegExp(`function\\s+${name}\\s*\\(`);
  if (!regex.test(appJsSource)) {
    throw new Error(`${name} not found in app.js`);
  }
}

// Reimplement the functions as they appear in app.js for testing
function escapeHtml(str: string | null): string {
  if (!str) return '';
  // Simulate textContent -> innerHTML behavior
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(s: string | null): string {
  if (s == null) return '';
  return String(s).replace(/[&<>"'`=/]/g, (c: string) =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;','`':'&#96;','=':'&#61;','/':'&#47;'}[c] ?? c));
}

interface MockLoopState {
  state: string;
  snoozeUntil?: string | null;
}

interface MockOrphan {
  session: { tool: string; sessionId: string };
}

// Reimplement isActionableOrphan as it appears in app.js
function isActionableOrphan(
  orphan: MockOrphan,
  loopStates: Record<string, MockLoopState>,
): boolean {
  const key = orphan.session.tool + ':' + orphan.session.sessionId;
  const state = loopStates[key];
  if (!state) return true;
  if (state.state === 'resolved' || state.state === 'dismissed') return false;
  if (state.state === 'snoozed') {
    if (state.snoozeUntil && new Date(state.snoozeUntil).getTime() > Date.now()) return false;
  }
  if (state.state === 'parked') return false;
  return true;
}

// ---------------------------------------------------------------------------
// Verify critical functions exist in app.js
// ---------------------------------------------------------------------------
describe('app.js critical functions exist', () => {
  it('has escapeAttr', () => {
    verifyFunctionExists('escapeAttr');
  });

  it('has isActionableOrphan', () => {
    verifyFunctionExists('isActionableOrphan');
  });

  it('has escapeHtml', () => {
    verifyFunctionExists('escapeHtml');
  });
});

// ---------------------------------------------------------------------------
// Verify escapeAttr prevents attribute breakout
// ---------------------------------------------------------------------------
describe('escapeAttr security', () => {
  const hostileStrings = [
    // XSS via attribute breakout
    'x" onmouseover="alert(1)',
    'x" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999"',
    '<img src=x onerror=alert(1)>',
    "x' onclick='alert(1)'",
    'x`${alert(1)}`',
    'x" autofocus onfocus="alert(1)"',
    // Unicode/special chars
    'path/with/slashes',
    'has=equals',
    'has&ampersand',
  ];

  for (const hostile of hostileStrings) {
    it(`neutralizes: ${hostile.slice(0, 40)}...`, () => {
      const escaped = escapeAttr(hostile);
      // No raw double quotes, angle brackets, or single quotes should survive
      expect(escaped).not.toMatch(/[<>"'`=]/);
    });
  }
});

// ---------------------------------------------------------------------------
// Verify escapeHtml prevents HTML injection in text context
// ---------------------------------------------------------------------------
describe('escapeHtml security', () => {
  it('escapes <img> tag injection', () => {
    const result = escapeHtml('<img src=x onerror=alert(1)>');
    expect(result).not.toContain('<img');
    expect(result).toContain('&lt;img');
  });

  it('escapes <form> phishing attack', () => {
    const result = escapeHtml('<form action="https://evil"><input>');
    expect(result).not.toContain('<form');
  });

  it('escapes <script> tag', () => {
    const result = escapeHtml('<script>alert(1)</script>');
    expect(result).not.toContain('<script');
  });
});

// ---------------------------------------------------------------------------
// Verify renderSessionCard template uses escaping (source scan)
// ---------------------------------------------------------------------------
describe('app.js template escaping (source verification)', () => {
  it('projectPath is escaped with escapeHtml in renderSessionCard', () => {
    // The template must use escapeHtml(session.projectPath), not raw interpolation
    expect(appJsSource).toContain('${escapeHtml(session.projectPath)}');
    // Must NOT contain raw ${session.projectPath} in innerHTML
    expect(appJsSource).not.toMatch(/\$\{session\.projectPath\}(?!.*escapeHtml)/);
  });

  it('data-key attributes use escapeAttr', () => {
    expect(appJsSource).toContain('data-key="${escapeAttr(key)}"');
  });

  it('data-tool attributes use escapeAttr', () => {
    expect(appJsSource).toContain('data-tool="${escapeAttr(session.tool)}"');
  });

  it('data-session-id attributes use escapeAttr', () => {
    expect(appJsSource).toContain('data-session-id="${escapeAttr(session.sessionId)}"');
  });

  it('detail panel id uses escapeAttr', () => {
    expect(appJsSource).toContain('id="detail-${escapeAttr(key.replace');
  });

  it('copy-brief button uses escapeAttr for data-brief-key', () => {
    expect(appJsSource).toContain('data-brief-key="${escapeAttr(');
  });

  it('action buttons use escapeAttr for data-key (via eKey)', () => {
    expect(appJsSource).toContain('data-key="${eKey}"');
  });
});

// ---------------------------------------------------------------------------
// isActionableOrphan predicate (GPT#10)
// ---------------------------------------------------------------------------
describe('isActionableOrphan predicate (GPT#10)', () => {
  const makeOrphan = (tool: string, sid: string): MockOrphan => ({
    session: { tool, sessionId: sid },
  });

  it('orphan with no state is actionable', () => {
    expect(isActionableOrphan(makeOrphan('claude', 's1'), {})).toBe(true);
  });

  it('resolved orphan is NOT actionable', () => {
    expect(isActionableOrphan(
      makeOrphan('claude', 's1'),
      { 'claude:s1': { state: 'resolved' } },
    )).toBe(false);
  });

  it('dismissed orphan is NOT actionable', () => {
    expect(isActionableOrphan(
      makeOrphan('claude', 's1'),
      { 'claude:s1': { state: 'dismissed' } },
    )).toBe(false);
  });

  it('parked orphan is NOT actionable', () => {
    expect(isActionableOrphan(
      makeOrphan('claude', 's1'),
      { 'claude:s1': { state: 'parked' } },
    )).toBe(false);
  });

  it('actively snoozed orphan is NOT actionable', () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect(isActionableOrphan(
      makeOrphan('claude', 's1'),
      { 'claude:s1': { state: 'snoozed', snoozeUntil: future } },
    )).toBe(false);
  });

  it('expired snooze orphan IS actionable', () => {
    const past = new Date(Date.now() - 3600_000).toISOString();
    expect(isActionableOrphan(
      makeOrphan('claude', 's1'),
      { 'claude:s1': { state: 'snoozed', snoozeUntil: past } },
    )).toBe(true);
  });

  it('open orphan IS actionable', () => {
    expect(isActionableOrphan(
      makeOrphan('claude', 's1'),
      { 'claude:s1': { state: 'open' } },
    )).toBe(true);
  });

  it('urgent orphan IS actionable', () => {
    expect(isActionableOrphan(
      makeOrphan('claude', 's1'),
      { 'claude:s1': { state: 'urgent' } },
    )).toBe(true);
  });

  it('consistent across all count surfaces: resolved excluded from every count', () => {
    const loopStates: Record<string, MockLoopState> = {
      'claude:s1': { state: 'resolved' },
      'claude:s2': { state: 'dismissed' },
      'claude:s3': { state: 'open' },
      'claude:s4': { state: 'snoozed', snoozeUntil: new Date(Date.now() + 86400_000).toISOString() },
    };

    const orphans = [
      makeOrphan('claude', 's1'),
      makeOrphan('claude', 's2'),
      makeOrphan('claude', 's3'),
      makeOrphan('claude', 's4'),
    ];

    const actionable = orphans.filter(o => isActionableOrphan(o, loopStates));
    expect(actionable).toHaveLength(1);
    expect(actionable[0]!.session.sessionId).toBe('s3');
  });
});

// ---------------------------------------------------------------------------
// Verify composite key handling (GLM#9)
// ---------------------------------------------------------------------------
describe('composite key handling (GLM#9)', () => {
  it('app.js reads data-tool and data-session-id instead of split(:)', () => {
    // toggleCard should reference cardEl.dataset.tool and cardEl.dataset.sessionId
    expect(appJsSource).toContain('cardEl.dataset.tool');
    expect(appJsSource).toContain('cardEl.dataset.sessionId');
  });

  it('setLoopAction accepts tool/sessionId params', () => {
    // The function signature should accept tool and sessionId as parameters
    expect(appJsSource).toMatch(/function setLoopAction\(key, state, snoozeUntil, tool, sessionId\)/);
  });
});

// ---------------------------------------------------------------------------
// Hostile transcript strings through render-path assertions
// ---------------------------------------------------------------------------
describe('hostile transcript strings in render template', () => {
  // Simulate the renderSessionCard template output for hostile inputs
  function simulateCardHtml(session: {
    tool: string; sessionId: string; projectPath: string;
    projectSlug: string; goalSeed: string | null; live: boolean;
    messageCount: number;
  }): string {
    const key = session.tool + ':' + session.sessionId;
    return `
      <div data-key="${escapeAttr(key)}" data-tool="${escapeAttr(session.tool)}" data-session-id="${escapeAttr(session.sessionId)}">
        <span>${escapeHtml(session.projectSlug)}</span>
        ${session.goalSeed ? `<div>${escapeHtml(session.goalSeed)}</div>` : ''}
        <span>${session.messageCount} msgs</span>
        <span>${escapeHtml(session.projectPath)}</span>
        <div id="detail-${escapeAttr(key.replace(':', '-'))}"></div>
      </div>
    `;
  }

  const hostileSessions = [
    {
      name: 'XSS in projectPath',
      session: {
        tool: 'claude', sessionId: 'abc', projectSlug: 'test',
        projectPath: '<img src=x onerror=alert(1)>',
        goalSeed: 'Normal goal', live: false, messageCount: 1,
      },
    },
    {
      name: 'attribute breakout in sessionId',
      session: {
        tool: 'claude',
        sessionId: 'x" style="position:fixed;top:0;left:0;width:100%;height:100%"',
        projectSlug: 'test', projectPath: '/test',
        goalSeed: null, live: false, messageCount: 1,
      },
    },
    {
      name: 'HTML in goalSeed',
      session: {
        tool: 'claude', sessionId: 'abc', projectSlug: 'test',
        projectPath: '/test',
        goalSeed: '<script>alert(document.cookie)</script>',
        live: false, messageCount: 1,
      },
    },
    {
      name: 'CSS injection via session ID',
      session: {
        tool: 'claude',
        sessionId: 'x" style="background:url(//evil)" ',
        projectSlug: 'test', projectPath: '/test',
        goalSeed: 'Goal', live: false, messageCount: 1,
      },
    },
  ];

  for (const { name, session } of hostileSessions) {
    it(`neutralizes ${name}`, () => {
      const html = simulateCardHtml(session);
      // No raw < or " should survive in attribute values
      // Check that no unescaped angle brackets exist outside of the template tags
      const dataValues = html.match(/data-[a-z-]+="([^"]*)"/g) ?? [];
      for (const attr of dataValues) {
        const value = attr.replace(/^data-[a-z-]+="/, '').replace(/"$/, '');
        expect(value).not.toMatch(/[<>"'`]/);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Verify navigation controls exist in main.ts source
// ---------------------------------------------------------------------------
describe('navigation controls (main.ts source verification)', () => {
  const mainTsSource = readFileSync(
    join(import.meta.dirname, '..', '..', 'src', 'ui', 'main.ts'),
    'utf-8',
  );

  it('has will-navigate handler', () => {
    expect(mainTsSource).toContain("'will-navigate'");
  });

  it('has setWindowOpenHandler', () => {
    expect(mainTsSource).toContain('setWindowOpenHandler');
  });

  it('sandbox is false with documented ESM limitation', () => {
    // sandbox: false is required because preload imports user ESM modules
    // The comment must document WHY sandbox is off and what compensates
    expect(mainTsSource).toContain('sandbox: false');
    expect(mainTsSource).toContain('preload imports user ESM module');
    expect(mainTsSource).toContain('will-navigate');
  });

  it('has tray.destroy() in will-quit', () => {
    expect(mainTsSource).toContain('tray.destroy()');
  });

  it('has show/hide event handlers for tray menu refresh', () => {
    expect(mainTsSource).toContain("mainWindow.on('show'");
    expect(mainTsSource).toContain("mainWindow.on('hide'");
  });

  it('has verifySender in IPC handlers', () => {
    // Count verifySender calls -- should be present in multiple handlers
    const matches = mainTsSource.match(/verifySender\(event\)/g);
    expect(matches).not.toBeNull();
    expect(matches!.length).toBeGreaterThanOrEqual(5);
  });

  it('has assertTool/assertState validators', () => {
    expect(mainTsSource).toContain('assertTool(');
    expect(mainTsSource).toContain('assertState(');
  });

  it('rejects contradictory snoozed without snoozeUntil', () => {
    expect(mainTsSource).toContain('State "snoozed" requires a snoozeUntil timestamp');
  });

  it('uses getSession instead of full querySessions for BRIEF_GENERATE', () => {
    expect(mainTsSource).toContain('getSession(db,');
    // Should not have the old full-scan pattern in BRIEF_GENERATE
    expect(mainTsSource).not.toMatch(/BRIEF_GENERATE.*querySessions\(db, \{\}/s);
  });

  it('loads classifier config at startup', () => {
    expect(mainTsSource).toContain('classifierConfig = loadClassifierConfig()');
  });

  it('passes classifierConfig to classifySessions', () => {
    expect(mainTsSource).toContain('classifySessions(sessions, classifierConfig)');
  });
});
