/**
 * Read-only filesystem wrapper.
 *
 * ALL session store access MUST go through this module.
 * Structurally enforced: a test asserts no other fs import exists
 * in adapter or engine code. This module exposes ONLY read operations.
 */

import {
  createReadStream,
  statSync,
  readdirSync,
  existsSync,
  type ReadStream,
} from 'node:fs';
import { stat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface FileStat {
  size: number;
  mtimeMs: number;
  mtime: Date;
  isFile: boolean;
  isDirectory: boolean;
}

/** Check if a path exists. */
export function pathExists(p: string): boolean {
  return existsSync(p);
}

/** Synchronous stat. Returns null if path doesn't exist. */
export function statFileSync(p: string): FileStat | null {
  try {
    const s = statSync(p);
    return {
      size: s.size,
      mtimeMs: s.mtimeMs,
      mtime: s.mtime,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
    };
  } catch {
    return null;
  }
}

/** Async stat. Returns null if path doesn't exist. */
export async function statFile(p: string): Promise<FileStat | null> {
  try {
    const s = await stat(p);
    return {
      size: s.size,
      mtimeMs: s.mtimeMs,
      mtime: s.mtime,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
    };
  } catch {
    return null;
  }
}

/** List directory entries. Returns empty array if dir doesn't exist. */
export function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Async list directory entries with file type info. */
export async function listDirAsync(dir: string): Promise<Array<{ name: string; isDirectory: boolean; isFile: boolean }>> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.map(e => ({
      name: e.name,
      isDirectory: e.isDirectory(),
      isFile: e.isFile(),
    }));
  } catch {
    return [];
  }
}

/**
 * Create a read stream starting from a byte offset.
 * Used for incremental JSONL parsing — resume from where we left off.
 */
export function createFileReadStream(filePath: string, startByte?: number): ReadStream {
  return createReadStream(filePath, {
    start: startByte ?? 0,
    encoding: 'utf-8',
  });
}

/** Resolve and normalize a path. */
export function resolvePath(...segments: string[]): string {
  return resolve(...segments);
}

/** Join path segments. */
export function joinPath(...segments: string[]): string {
  return join(...segments);
}

/**
 * Recursively find files matching a pattern in a directory.
 * Returns absolute paths. Skips symlinks.
 */
export function findFiles(dir: string, predicate: (name: string) => boolean): string[] {
  const results: string[] = [];
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && predicate(entry.name)) {
        results.push(full);
      }
    }
  };
  if (pathExists(dir)) walk(dir);
  return results;
}
