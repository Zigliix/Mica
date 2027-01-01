import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readFile } from './read-file.js';

export function writeFile({ path, content }, options) {
  return changeFile('write_file', path, () => ({ content }), options);
}

export function editFile({ path, old_string, new_string, replace_all = false }, options) {
  if (typeof old_string !== 'string' || !old_string || typeof new_string !== 'string' ||
      typeof replace_all !== 'boolean') throw new Error('Remplacement invalide.');
  return changeFile('edit_file', path, previous => {
    const crlf = previous.includes('\r\n') && !/(?<!\r)\n/.test(previous);
    const normalize = value => crlf ? value.replace(/\r?\n/g, '\r\n') : value;
    const from = normalize(old_string);
    const to = normalize(new_string);
    const first = previous.indexOf(from);
    if (first < 0) throw new Error('Texte introuvable. Relis le fichier.');
    if (from === to) throw new Error('Le remplacement ne change rien.');
    if (!replace_all && previous.indexOf(from, first + 1) !== -1) {
      throw new Error('Plusieurs occurrences. Ajoute du contexte ou utilise replace_all.');
    }
    const parts = previous.split(from);
    const replacements = parts.length - 1;
    if (previous.length + replacements * (to.length - from.length) > options.maxBytes) {
      throw new Error('Résultat trop volumineux.');
    }
    return { content: parts.join(to), replacements };
  }, options);
}

async function changeFile(name, input, transform, options) {
  const { resolve, checkFile, maxBytes, approve, signal } = options;
  const allowMissing = name === 'write_file';
  const target = await resolve(input, { allowMissing });
  const before = await checkFile(target, allowMissing);
  const previous = before ? (await readFile({ path: input }, { ...options, preserveBom: true })).content : '';
  const { content, replacements } = transform(previous);
  if (typeof content !== 'string' || Buffer.byteLength(content) > maxBytes || content.includes('\0') || !content.isWellFormed()) {
    throw new Error('Texte UTF-8 de 64 Kio maximum requis.');
  }
  signal?.throwIfAborted();
  const accepted = await approve?.({ name, path: input, content, previous, exists: Boolean(before) });
  signal?.throwIfAborted();
  if (accepted !== true) return { error: 'Écriture refusée par l’utilisateur.' };

  async function checkUnchanged() {
    await resolve(input, { allowMissing: !before });
    const now = await checkFile(target, true);
    if (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => before?.[key] !== now?.[key])) {
      throw new Error('Fichier modifié pendant la confirmation. Relis-le avant de réessayer.');
    }
    signal?.throwIfAborted();
  }

  await checkUnchanged();
  if (!before) {
    await fs.writeFile(target, content, { flag: 'wx', mode: 0o600, signal });
    return { written: true };
  }
  await fs.access(target, fs.constants.W_OK);
  // Stage in the same directory so a failed write cannot truncate the destination.
  const temp = path.join(path.dirname(target), `.mica-${randomUUID()}.tmp`);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, { encoding: 'utf8', signal });
      if (process.platform !== 'win32') await handle.chmod(before.mode & 0o777);
    } finally {
      await handle.close();
    }
    await checkUnchanged();
    await fs.rename(temp, target);
    return { written: true, ...(replacements && { replacements }) };
  } finally {
    await fs.rm(temp, { force: true });
  }
}
