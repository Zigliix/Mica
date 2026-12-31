import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES = 64 * 1024;
const MAX_ENTRIES = 100;
export const tools = [
  ['list_files', 'List a directory. Use . for the workspace root.', { path: { type: 'string' } }],
  ['read_file', 'Read a UTF-8 text file (up to 64 KiB).', { path: { type: 'string' } }],
  ['write_file', 'Replace or create a UTF-8 text file after user approval. Parent must exist.', {
    path: { type: 'string' }, content: { type: 'string' },
  }],
].map(([name, description, properties]) => ({
  type: 'function', function: { name, description, parameters: {
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
  } },
}));

function allowedPart(value) {
  return value && !value.startsWith('.') && !/[. ]$/.test(value) &&
    !/[<>:"|?*\p{Cc}]/u.test(value) &&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(value) &&
    !/^(?:node_modules|.*\.(?:pem|pfx|p12|key))$/i.test(value);
}

export async function createWorkspace(directory, approve) {
  const root = await fs.realpath(directory);
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Dossier de travail invalide.');

  async function resolve(input, { allowRoot = false, allowMissing = false } = {}) {
    if (allowRoot && input === '.') return root;
    if (typeof input !== 'string') throw new Error('Le chemin doit être une chaîne.');
    const parts = input.split(/[/\\]/);
    if (!parts.every(allowedPart)) throw new Error('Chemin interdit ou non relatif.');
    let target = root;
    for (const [index, part] of parts.entries()) {
      target = path.join(target, part);
      try {
        const info = await fs.lstat(target);
        if (info.isSymbolicLink()) throw new Error('Liens symboliques et jonctions interdits.');
        const actual = await fs.realpath(target);
        const relative = path.relative(root, actual);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
            !relative.split(path.sep).every(allowedPart)) throw new Error('Chemin interdit.');
        if (index < parts.length - 1 && !info.isDirectory()) throw new Error('Parent invalide.');
      } catch (error) {
        if (!(allowMissing && index === parts.length - 1 && error.code === 'ENOENT')) throw error;
      }
    }
    return target;
  }

  async function checkFile(target, allowMissing = false) {
    const info = await fs.lstat(target).catch(error => {
      if (allowMissing && error.code === 'ENOENT') return null;
      throw error;
    });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Fichier ordinaire sans lien requis.');
    return info;
  }

  return async (name, args) => {
    const input = args?.path;
    if (name === 'list_files') {
      const target = await resolve(input, { allowRoot: true });
      const entries = [];
      for await (const entry of await fs.opendir(target)) {
        if (!allowedPart(entry.name) || !(entry.isDirectory() || entry.isFile())) continue;
        if (entries.length === MAX_ENTRIES) return { entries, truncated: true };
        entries.push({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' });
      }
      return { entries, truncated: false };
    }
    if (name === 'read_file') {
      const target = await resolve(input);
      await checkFile(target);
      const handle = await fs.open(target, 'r');
      try {
        const buffer = Buffer.alloc(MAX_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > MAX_BYTES) throw new Error('Fichier trop volumineux (64 Kio max).');
        const bytes = buffer.subarray(0, length);
        if (bytes.includes(0)) throw new Error('Fichier binaire non pris en charge.');
        return { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
      } finally {
        await handle.close();
      }
    }
    if (name === 'write_file') {
      const { content } = args;
      if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_BYTES || content.includes('\0')) {
        throw new Error('Texte UTF-8 de 64 Kio maximum requis.');
      }
      const target = await resolve(input, { allowMissing: true });
      const exists = Boolean(await checkFile(target, true));
      if (!(await approve({ path: input, content, exists }))) return { error: 'Écriture refusée par l’utilisateur.' };
      await resolve(input, { allowMissing: !exists });
      if (exists) await checkFile(target);
      const handle = await fs.open(target, exists ? 'r+' : 'wx');
      try {
        await handle.writeFile(content, 'utf8');
        if (exists) await handle.truncate(Buffer.byteLength(content));
      } finally {
        await handle.close();
      }
      return { written: true };
    }
    throw new Error('Outil inconnu.');
  };
}
