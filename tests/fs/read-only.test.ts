/**
 * Structural test: enforce the read-only filesystem guarantee.
 *
 * Only src/fs/readonly.ts may import from node:fs.
 * All adapter and engine code must go through the readonly wrapper.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

/** Recursively collect all .ts files under a directory. */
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

/** Regex matching `import ... from 'node:fs'` or `import ... from 'node:fs/promises'`. */
const NODE_FS_IMPORT = /import\s+[^;]+\s+from\s+['"]node:fs(?:\/promises)?['"]/;

describe('read-only filesystem guarantee', () => {
  it('no file in src/adapters/ directly imports node:fs', () => {
    const files = collectTsFiles(join(SRC, 'adapters'));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = readFileSync(file, 'utf-8');
      expect(
        NODE_FS_IMPORT.test(content),
        `${file} must not import node:fs directly -- use src/fs/readonly.ts`,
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
        `${file} must not import node:fs directly -- use src/fs/readonly.ts`,
      ).toBe(false);
    }
  });

  it('src/fs/readonly.ts does import from node:fs (positive control)', () => {
    const content = readFileSync(join(SRC, 'fs', 'readonly.ts'), 'utf-8');
    expect(NODE_FS_IMPORT.test(content)).toBe(true);
  });
});
