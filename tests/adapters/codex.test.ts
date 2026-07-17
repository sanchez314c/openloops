import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import { CodexAdapter } from '../../src/adapters/codex.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import type { LoopsConfig } from '../../src/types.js';
import { generateCodexFixture } from '../fixtures/generate.js';

let tmpDir: string;
let adapter: CodexAdapter;
let config: LoopsConfig;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-codex-'));
  adapter = new CodexAdapter();
  config = {
    ...DEFAULT_CONFIG,
    storePaths: { codex: tmpDir },
  };
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function createCodexSession(
  year: string, month: string, day: string,
  threadId: string,
  lines: string[],
  timestamp?: string,
): string {
  const dateDir = join(tmpDir, year, month, day);
  mkdirSync(dateDir, { recursive: true });
  const ts = timestamp ?? `${year}-${month}-${day}T10-00-00`;
  const filename = `rollout-${ts}-${threadId}.jsonl`;
  const filePath = join(dateDir, filename);
  writeFileSync(filePath, lines.join('\n') + '\n');
  return filePath;
}

describe('CodexAdapter', () => {
  describe('discover', () => {
    it('finds sessions in year/month/day sharded directories', async () => {
      createCodexSession('2026', '07', '17', '019faaaa-bbbb-7ccc-dddd-eeee11111111',
        generateCodexFixture({
          sessionId: 'parent-1',
          threadId: '019faaaa-bbbb-7ccc-dddd-eeee11111111',
          goalMessage: 'Implement the search feature with full-text indexing',
        }),
        '2026-07-17T10-00-00',
      );

      createCodexSession('2026', '07', '16', '019faaaa-bbbb-7ccc-dddd-eeee22222222',
        generateCodexFixture({
          sessionId: 'parent-2',
          threadId: '019faaaa-bbbb-7ccc-dddd-eeee22222222',
          goalMessage: 'Set up the test infrastructure with fixtures and mocks',
        }),
        '2026-07-16T14-30-00',
      );

      const sessions = await adapter.discover(config);
      expect(sessions).toHaveLength(2);
      expect(sessions.every(s => s.tool === 'codex')).toBe(true);
    });

    it('skips subagent threads', async () => {
      // Main thread
      createCodexSession('2026', '07', '17', '019faaa0-1111-7aaa-bbbb-cccc11111111',
        generateCodexFixture({
          sessionId: 'parent-main-0001',
          threadId: '019faaa0-1111-7aaa-bbbb-cccc11111111',
          cwd: '/home/test',
          goalMessage: 'Build the dashboard with real-time data updates',
        }),
        '2026-07-17T10-00-00',
      );

      // Subagent thread
      createCodexSession('2026', '07', '17', '019fbbb0-2222-7bbb-aaaa-dddd22222222',
        generateCodexFixture({
          sessionId: 'parent-main-0001',
          threadId: '019fbbb0-2222-7bbb-aaaa-dddd22222222',
          isSubagent: true,
          goalMessage: 'Subtask: create chart component',
        }),
        '2026-07-17T10-05-00',
      );

      const sessions = await adapter.discover(config);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.sessionId).toBe('019faaa0-1111-7aaa-bbbb-cccc11111111');
    });

    it('returns empty when store does not exist', async () => {
      const noExistConfig = { ...config, storePaths: { codex: '/nonexistent/path' } };
      const sessions = await adapter.discover(noExistConfig);
      expect(sessions).toEqual([]);
    });
  });

  describe('parse', () => {
    it('extracts goal seed from user messages', async () => {
      createCodexSession('2026', '07', '17', '019f00a1-aaaa-7bbb-cccc-333333333333',
        generateCodexFixture({
          sessionId: 'parent-goal',
          threadId: '019f00a1-aaaa-7bbb-cccc-333333333333',
          goalMessage: 'Refactor the middleware stack to support async error handling',
        }),
        '2026-07-17T09-00-00',
      );

      const discovered = await adapter.discover(config);
      const parsed = await adapter.parse(discovered[0]!, config);

      expect(parsed).not.toBeNull();
      expect(parsed!.goalSeed).toContain('Refactor the middleware stack');
    });

    it('counts messages from response_items and events', async () => {
      createCodexSession('2026', '07', '17', '019fc000-aaaa-7bbb-cccc-444444444444',
        generateCodexFixture({
          sessionId: 'parent-count',
          threadId: '019fc000-aaaa-7bbb-cccc-444444444444',
          goalMessage: 'Implement the caching strategy for the API gateway',
        }),
        '2026-07-17T08-00-00',
      );

      const discovered = await adapter.discover(config);
      const parsed = await adapter.parse(discovered[0]!, config);

      expect(parsed!.messageCount).toBeGreaterThanOrEqual(2); // event + user msg
    });

    it('returns null todos (Codex does not have TodoWrite)', async () => {
      createCodexSession('2026', '07', '17', '019f00d0-aaaa-7bbb-cccc-555555555555',
        generateCodexFixture({
          sessionId: 'parent-notodo',
          threadId: '019f00d0-aaaa-7bbb-cccc-555555555555',
          goalMessage: 'Create the deployment automation scripts',
        }),
        '2026-07-17T07-00-00',
      );

      const discovered = await adapter.discover(config);
      const parsed = await adapter.parse(discovered[0]!, config);

      expect(parsed!.latestTodos).toBeNull();
    });
  });

  describe('liveness', () => {
    it('detects live sessions', async () => {
      createCodexSession('2026', '07', '17', '019f11e0-aaaa-7bbb-cccc-666666666666',
        generateCodexFixture({
          sessionId: 'parent-live',
          threadId: '019f11e0-aaaa-7bbb-cccc-666666666666',
          goalMessage: 'Debug the authentication token refresh flow',
        }),
        '2026-07-17T06-00-00',
      );

      const discovered = await adapter.discover(config);
      expect(adapter.isLive(discovered[0]!, config)).toBe(true);
    });

    it('detects dead sessions', async () => {
      const filePath = createCodexSession('2026', '07', '15', '019fdead-aaaa-7bbb-cccc-777777777777',
        generateCodexFixture({
          sessionId: 'parent-dead',
          threadId: '019fdead-aaaa-7bbb-cccc-777777777777',
          goalMessage: 'Set up monitoring and alerting for the production system',
        }),
        '2026-07-15T14-00-00',
      );

      const oldTime = new Date(Date.now() - 60 * 60 * 1000);
      utimesSync(filePath, oldTime, oldTime);

      const discovered = await adapter.discover(config);
      expect(adapter.isLive(discovered[0]!, config)).toBe(false);
    });
  });
});
