import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync, readdirSync, readFileSync } from 'node:fs';
import {
  pathExists,
  statFileSync,
  statFile,
  listDir,
  listDirAsync,
  createFileReadStream,
  resolvePath,
  joinPath,
  findFiles,
} from '../../src/fs/readonly.js';

const SRC = join(import.meta.dirname, '..', '..', 'src');

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'openloops-test-fs-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('read-only filesystem guarantee (structural)', () => {
  /** Recursively collect .ts files. */
  function collectTsFiles(dir: string): string[] {
    const results: string[] = [];
    const walk = (d: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) results.push(full);
      }
    };
    walk(dir);
    return results;
  }

  const NODE_FS_IMPORT = /import\s+[^;]+\s+from\s+['"]node:fs(?:\/promises)?['"]/;

  it('no file in src/adapters/ directly imports node:fs', () => {
    const files = collectTsFiles(join(SRC, 'adapters'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(file, 'utf-8');
      expect(
        NODE_FS_IMPORT.test(content),
        `${file} must not import node:fs directly`,
      ).toBe(false);
    }
  });

  it('no file in src/engine/ directly imports node:fs', () => {
    const files = collectTsFiles(join(SRC, 'engine'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(file, 'utf-8');
      expect(
        NODE_FS_IMPORT.test(content),
        `${file} must not import node:fs directly`,
      ).toBe(false);
    }
  });

  it('src/fs/readonly.ts does import from node:fs (positive control)', () => {
    const content = readFileSync(join(SRC, 'fs', 'readonly.ts'), 'utf-8');
    expect(NODE_FS_IMPORT.test(content)).toBe(true);
  });

  it('readonly.ts does not export write operations', () => {
    const content = readFileSync(join(SRC, 'fs', 'readonly.ts'), 'utf-8');
    expect(content).not.toContain('writeFile');
    expect(content).not.toContain('appendFile');
    expect(content).not.toContain('unlink');
    expect(content).not.toContain('rmdir');
    expect(content).not.toContain('rename');
  });

  // Finding #21: Widen structural guarantee to ALL src/ except src/fs/ and src/config.ts
  it('no file in src/ except src/fs/ and src/config.ts directly imports node:fs (Finding #21)', () => {
    const allFiles = collectTsFiles(SRC);
    const filtered = allFiles.filter(f =>
      !f.includes('/fs/') && !f.endsWith('/config.ts') &&
      !f.endsWith('/classifier.ts') && // reads user config, not session stores
      !f.includes('/ui/') // Electron UI modules are not session-store code
    );
    expect(filtered.length).toBeGreaterThan(0);
    for (const file of filtered) {
      const content = readFileSync(file, 'utf-8');
      expect(
        NODE_FS_IMPORT.test(content),
        `${file} must not import node:fs directly`,
      ).toBe(false);
    }
  });

  it('no adapter issues mutating SQLite pragmas against session stores (Finding #21)', () => {
    const adapterFiles = collectTsFiles(join(SRC, 'adapters'));
    const MUTATING_PRAGMA = /pragma\s*\(\s*['"](?:journal_mode|synchronous)\s*=/i;
    for (const file of adapterFiles) {
      const content = readFileSync(file, 'utf-8');
      expect(
        MUTATING_PRAGMA.test(content),
        `${file} must not issue mutating SQLite pragmas`,
      ).toBe(false);
    }
  });
});

describe('readonly module functions', () => {
  it('pathExists returns true for existing paths', () => {
    expect(pathExists(tmpDir)).toBe(true);
  });

  it('pathExists returns false for non-existent paths', () => {
    expect(pathExists(join(tmpDir, 'nope'))).toBe(false);
  });

  it('statFileSync returns stats for existing file', () => {
    const filePath = join(tmpDir, 'test.txt');
    writeFileSync(filePath, 'hello world');
    const stat = statFileSync(filePath);
    expect(stat).not.toBeNull();
    expect(stat!.isFile).toBe(true);
    expect(stat!.size).toBe(11);
    expect(stat!.mtimeMs).toBeGreaterThan(0);
  });

  it('statFileSync returns null for non-existent file', () => {
    expect(statFileSync(join(tmpDir, 'nope.txt'))).toBeNull();
  });

  it('statFile (async) returns stats', async () => {
    const filePath = join(tmpDir, 'async.txt');
    writeFileSync(filePath, 'async test');
    const stat = await statFile(filePath);
    expect(stat).not.toBeNull();
    expect(stat!.isFile).toBe(true);
    expect(stat!.size).toBe(10);
  });

  it('statFile (async) returns null for missing', async () => {
    expect(await statFile(join(tmpDir, 'nope'))).toBeNull();
  });

  it('listDir returns entries', () => {
    writeFileSync(join(tmpDir, 'a.txt'), '');
    writeFileSync(join(tmpDir, 'b.txt'), '');
    const entries = listDir(tmpDir);
    expect(entries).toContain('a.txt');
    expect(entries).toContain('b.txt');
  });

  it('listDir returns empty for missing dir', () => {
    expect(listDir(join(tmpDir, 'nope'))).toEqual([]);
  });

  it('listDirAsync returns entries with types', async () => {
    writeFileSync(join(tmpDir, 'file.txt'), '');
    mkdirSync(join(tmpDir, 'subdir'));
    const entries = await listDirAsync(tmpDir);
    const file = entries.find(e => e.name === 'file.txt');
    const dir = entries.find(e => e.name === 'subdir');
    expect(file?.isFile).toBe(true);
    expect(dir?.isDirectory).toBe(true);
  });

  it('listDirAsync returns empty for missing dir', async () => {
    expect(await listDirAsync(join(tmpDir, 'nope'))).toEqual([]);
  });

  it('createFileReadStream reads from offset', async () => {
    const filePath = join(tmpDir, 'stream.txt');
    writeFileSync(filePath, 'abcdefghij');
    const stream = createFileReadStream(filePath, 5);
    const chunks: string[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as string);
    }
    expect(chunks.join('')).toBe('fghij');
  });

  it('createFileReadStream reads from beginning', async () => {
    const filePath = join(tmpDir, 'full.txt');
    writeFileSync(filePath, 'full content');
    const stream = createFileReadStream(filePath);
    const chunks: string[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as string);
    }
    expect(chunks.join('')).toBe('full content');
  });

  it('resolvePath resolves relative paths', () => {
    const resolved = resolvePath('/home', 'user', 'file.txt');
    expect(resolved).toBe('/home/user/file.txt');
  });

  it('joinPath joins segments', () => {
    expect(joinPath('/home', 'user', 'file.txt')).toBe('/home/user/file.txt');
  });

  it('findFiles recursively finds matching files', () => {
    mkdirSync(join(tmpDir, 'sub', 'deep'), { recursive: true });
    writeFileSync(join(tmpDir, 'a.jsonl'), '');
    writeFileSync(join(tmpDir, 'b.txt'), '');
    writeFileSync(join(tmpDir, 'sub', 'c.jsonl'), '');
    writeFileSync(join(tmpDir, 'sub', 'deep', 'd.jsonl'), '');

    const results = findFiles(tmpDir, name => name.endsWith('.jsonl'));
    expect(results).toHaveLength(3);
    expect(results.every(r => r.endsWith('.jsonl'))).toBe(true);
  });

  it('findFiles returns empty for non-existent dir', () => {
    expect(findFiles(join(tmpDir, 'nope'), () => true)).toEqual([]);
  });

  it('findFiles does NOT follow symlinks (H4)', () => {
    const realDir = join(tmpDir, 'real');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'session.jsonl'), '{}');

    const linkDir = join(tmpDir, 'link-to-real');
    symlinkSync(realDir, linkDir);

    const results = findFiles(tmpDir, name => name.endsWith('.jsonl'));
    expect(results).toHaveLength(1);
    expect(results[0]).toBe(join(realDir, 'session.jsonl'));
  });

  it('findFiles skips symlinked files (H4)', () => {
    const realDir = join(tmpDir, 'source');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'real.jsonl'), '{}');

    const otherDir = join(tmpDir, 'other');
    mkdirSync(otherDir);
    symlinkSync(join(realDir, 'real.jsonl'), join(otherDir, 'linked.jsonl'));

    const results = findFiles(tmpDir, name => name.endsWith('.jsonl'));
    expect(results).toHaveLength(1);
    expect(results[0]).toBe(join(realDir, 'real.jsonl'));
  });
});
