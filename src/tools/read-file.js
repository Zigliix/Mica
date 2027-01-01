import fs from 'node:fs/promises';

const MAX_SCAN = 8 * 1024 * 1024;
const DEFAULT_LINES = 200;

export async function readFile({ path, start_line, end_line }, { resolve, checkFile, maxBytes, signal, preserveBom = false }) {
  signal?.throwIfAborted();
  const ranged = start_line !== undefined || end_line !== undefined;
  const first = start_line === undefined ? 1 : start_line;
  const last = end_line === undefined ? first + DEFAULT_LINES - 1 : end_line;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
    throw new Error('Plage invalide. Indique des numéros de ligne entiers, à partir de 1 et dans l’ordre.');
  }
  const target = await resolve(path);
  const expected = await checkFile(target);
  const handle = await fs.open(target, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || expected.dev !== info.dev || expected.ino !== info.ino) {
      throw new Error('Le fichier a changé pendant l’ouverture.');
    }
    const limit = ranged ? MAX_SCAN : maxBytes;
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBom });
    const buffer = Buffer.alloc(maxBytes + 1);
    let scanned = 0, line = 1, content = '';
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit + 1 - scanned), null);
      signal?.throwIfAborted();
      scanned += bytesRead;
      if (scanned > limit) throw new Error(ranged
        ? 'Plage au-delà de la limite de lecture (8 Mio).'
        : 'Fichier trop volumineux (64 Kio max). Indique start_line et end_line.');
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) throw new Error('Fichier binaire non pris en charge.');
      // Streaming keeps a multibyte character intact across buffer boundaries.
      const text = decoder.decode(bytes, { stream: bytesRead > 0 });
      if (!ranged) content += text;
      else {
        let offset = 0;
        while (offset < text.length) {
          const newline = text.indexOf('\n', offset);
          const end = newline === -1 ? text.length : newline + 1;
          if (line >= first) content += text.slice(offset, end);
          offset = end;
          if (newline !== -1 && ++line > last) break;
        }
        if (Buffer.byteLength(content) > maxBytes) throw new Error('Plage trop volumineuse (64 Kio max).');
        if (line > last) {
          return { content, start_line: first, end_line: last, has_more: offset < text.length || scanned < info.size };
        }
      }
      if (!bytesRead) break;
    }
    if (!ranged) return { content };
    if (!content) throw new Error('La ligne de départ dépasse la fin du fichier.');
    return { content, start_line: first, end_line: line - Number(content.endsWith('\n')), has_more: false };
  } finally {
    await handle.close();
  }
}
