import fs from 'node:fs/promises';
import path from 'node:path';

const pageSize = 100;

export async function* directoryEntries(cwd, { allowedPart, signal }) {
  // Sort before paging and count only entries the workspace can expose.
  const names = await fs.readdir(cwd);
  signal?.throwIfAborted();
  for (const name of names.sort()) {
    signal?.throwIfAborted();
    if (!allowedPart(name) || name.includes('\\')) continue;
    let info;
    try { info = await fs.lstat(path.join(cwd, name)); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!info.isDirectory() && !(info.isFile() && info.nlink === 1)) continue;
    yield { name, type: info.isDirectory() ? 'directory' : 'file', size: info.size };
  }
}

export async function readDirectory({ path: input = '.', offset = 0 } = {}, options) {
  const { root, resolve, signal } = options;
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset doit être un entier positif ou nul.');
  const cwd = await resolve(input, { allowRoot: true });
  const relative = path.relative(root, cwd).split(path.sep).join('/') || '.';
  const entries = [];
  let skipped = 0;
  for await (const { name, type } of directoryEntries(cwd, options)) {
    if (skipped < offset) { skipped++; continue; }
    if (entries.length === pageSize) {
      return { cwd, path: relative, entries, truncated: true, nextOffset: offset + pageSize };
    }
    entries.push({ name, type });
  }
  return { cwd, path: relative, entries, truncated: false, nextOffset: null };
}
