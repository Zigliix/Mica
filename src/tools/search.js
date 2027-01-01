import { posix } from 'node:path';
import { directoryEntries } from './read-directory.js';
import { readFile } from './read-file.js';

// Only match names discovered through the workspace's checked directory iterator.
async function* walk(directory, pattern, options, stats, prefix = '') {
  const cwd = await options.resolve(directory, { allowRoot: true });
  for await (const entry of directoryEntries(cwd, options)) {
    if (++stats.visited > 10000) { stats.limit = true; return; }
    const relative = prefix + entry.name;
    const path = directory === '.' ? entry.name : directory.replaceAll('\\', '/') + '/' + entry.name;
    if (entry.type === 'directory') {
      yield* walk(path, pattern, options, stats, relative + '/');
      if (stats.limit) return;
    } else if (posix.matchesGlob(relative, pattern)) yield { path, size: entry.size };
  }
}

function files({ path = '.', offset = 0 }, pattern, options, stats) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Offset invalide.');
  if (typeof pattern !== 'string' || !pattern || pattern.length > 256 || /[\\:\p{Cc}()!]/u.test(pattern) ||
      pattern.startsWith('/') || pattern.includes('..') || pattern.split('{').length > 2 ||
      pattern.split('*').length > 17) throw new Error('Motif glob invalide. Utilise un chemin relatif avec /.');
  return walk(path, pattern, options, stats);
}

export async function glob(args, options) {
  const stats = { visited: 0 };
  const paths = [];
  const offset = args.offset ?? 0;
  let index = 0;
  for await (const file of files(args, args.pattern, options, stats)) {
    if (index++ < offset) continue;
    if (paths.length === 100) return { paths, truncated: true, nextOffset: offset + paths.length };
    paths.push(file.path);
  }
  return { paths, truncated: Boolean(stats.limit), nextOffset: null };
}

export async function searchFiles(args, options) {
  const { query, glob: pattern = '**/*', case_sensitive = true, offset = 0 } = args;
  if (typeof query !== 'string' || !query || query.length > 256 || /[\r\n\0]/.test(query)) {
    throw new Error('Recherche attendue sur une ligne (256 caractères max).');
  }
  const stats = { visited: 0 };
  const matches = [];
  const needle = case_sensitive ? query : query.toLowerCase();
  let bytes = 0, skipped = 0, index = 0;
  for await (const file of files(args, pattern, options, stats)) {
    if (file.size > 1024 * 1024) { skipped++; continue; }
    if ((bytes += file.size) > 32 * 1024 * 1024) { stats.limit = true; break; }
    let content;
    try {
      ({ content } = await readFile({ path: file.path }, { ...options, maxBytes: file.size }));
    } catch {
      options.signal?.throwIfAborted();
      skipped++;
      continue;
    }
    let line = 0;
    for (const text of content.split(/\r?\n/)) {
      line++;
      const position = (case_sensitive ? text : text.toLowerCase()).indexOf(needle);
      if (position === -1 || index++ < offset) continue;
      if (matches.length === 50) return { matches, skipped, truncated: true, nextOffset: offset + matches.length };
      const start = Math.max(0, position - 80);
      const end = start + 400;
      matches.push({ path: file.path, line, text: (start ? '…' : '') + text.slice(start, end) + (text.length > end ? '…' : '') });
    }
  }
  return { matches, skipped, truncated: Boolean(stats.limit), nextOffset: null };
}
