import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import { resolveRange, runScan } from '../../src/cli/scan.js';
import { DEFAULT_CONFIG } from '../../src/types.js';
import { generateClaudeFixture } from '../fixtures/generate.js';

describe('resolveRange', () => {
  it('defaults to today', () => {
    const range = resolveRange({});
    const today = new Date().toISOString().slice(0, 10);
    expect(range.from).toContain(today);
    expect(range.to).toContain(today);
  });

  it('handles --since', () => {
    const range = resolveRange({ since: '2026-07-01' });
    expect(range.from).toContain('2026-07-01');
    expect(range.to).toBeDefined();
  });

  it('handles --from and --to', () => {
    const range = resolveRange({ from: '2026-07-01', to: '2026-07-15' });
    expect(range.from).toContain('2026-07-01');
    expect(range.to).toContain('2026-07-15');
  });

  it('--from/--to takes precedence over --since', () => {
    const range = resolveRange({ since: '2026-06-01', from: '2026-07-01', to: '2026-07-15' });
    expect(range.from).toContain('2026-07-01');
  });
});

describe('runScan', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-scan-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('produces human-readable output', async () => {
    const storeDir = join(tmpDir, 'store');
    const projectDir = join(storeDir, '-test-project');
    mkdirSync(projectDir, { recursive: true });

    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(
      join(projectDir, 'session-scan-1.jsonl'),
      generateClaudeFixture({
        sessionId: 'session-scan-1',
        goalMessage: 'Build the search feature with full text indexing and ranking',
        startTime: `${today}T09:00:00.000Z`,
      }).join('\n') + '\n',
    );

    const output = await runScan({
      config: {
        ...DEFAULT_CONFIG,
        storePaths: { claude: storeDir, codex: '/nonexistent', opencode: '/nonexistent' },
        dbPath: join(tmpDir, 'scan.db'),
      },
    });

    expect(output).toContain('OpenLoops');
    expect(output).toContain('Index:');
    expect(output).toContain('Sessions in range:');
  });

  it('produces JSON output with --json', async () => {
    const storeDir = join(tmpDir, 'store-json');
    const projectDir = join(storeDir, '-test-project');
    mkdirSync(projectDir, { recursive: true });

    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(
      join(projectDir, 'session-json-1.jsonl'),
      generateClaudeFixture({
        sessionId: 'session-json-1',
        goalMessage: 'Create the reporting dashboard with chart visualizations',
        startTime: `${today}T10:00:00.000Z`,
      }).join('\n') + '\n',
    );

    const output = await runScan({
      json: true,
      config: {
        ...DEFAULT_CONFIG,
        storePaths: { claude: storeDir, codex: '/nonexistent', opencode: '/nonexistent' },
        dbPath: join(tmpDir, 'json.db'),
      },
    });

    const data = JSON.parse(output);
    expect(data).toHaveProperty('indexer');
    expect(data).toHaveProperty('sessions');
    expect(data).toHaveProperty('orphans');
    expect(data).toHaveProperty('totals');
    expect(data.sessions).toBeInstanceOf(Array);
  });

  it('returns empty report for non-existent stores', async () => {
    const output = await runScan({
      config: {
        ...DEFAULT_CONFIG,
        storePaths: {
          claude: '/nonexistent/claude',
          codex: '/nonexistent/codex',
          opencode: '/nonexistent/opencode',
        },
        dbPath: join(tmpDir, 'empty.db'),
      },
    });

    expect(output).toContain('Sessions in range: 0');
  });
});
