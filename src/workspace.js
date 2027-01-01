import fs from 'node:fs/promises';
import path from 'node:path';
import { autoApproves } from './permissions.js';
import { fileDiff } from './diff.js';
import { readDirectory } from './tools/read-directory.js';
import { readFile } from './tools/read-file.js';
import { commandShell, runCommand } from './tools/run-command.js';
import { editFile, writeFile } from './tools/write-file.js';
import { glob, searchFiles } from './tools/search.js';

const MAX_BYTES = 64 * 1024;
const filePath = { type: 'string', description: 'Path relative to the workspace root.' };
const line = { type: 'integer', minimum: 1 };
const offset = { type: 'integer', minimum: 0 };
const pattern = { type: 'string', description: 'Relative glob, e.g. **/*.js or src/**/*.{js,ts}.' };
export const tools = [
  ['glob', 'Find files under path (default .). Returns up to 100 workspace-relative paths. Continue with nextOffset.', {
    pattern, path: filePath, offset,
  }, ['pattern']],
  ['search_files', 'Find literal text in UTF-8 files under path (default .). Case sensitive by default. Returns up to 50 matching lines with paths and line numbers. Continue with nextOffset.', {
    query: { type: 'string' }, path: filePath, glob: pattern, case_sensitive: { type: 'boolean' }, offset,
  }, ['query']],
  ['edit_file', 'Replace a unique exact text fragment in an existing UTF-8 file. Include context to disambiguate. Use an empty new_string for deletion. Set replace_all only to change every match.', {
    path: filePath, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' },
  }, ['path', 'old_string', 'new_string']],
  ['read_directory', 'Get the absolute directory path and list up to 100 entries. Defaults to the workspace root. Use nextOffset to continue.', {
    path: filePath, offset,
  }, []],
  ['read_file', 'Read UTF-8 text (up to 64 KiB per result). Optional line numbers start at 1 and include both endpoints.', {
    path: filePath, start_line: line, end_line: line,
  }, ['path']],
  ['write_file', 'Replace or create a UTF-8 text file under the active permission policy. Parent must exist.', {
    path: filePath, content: { type: 'string' },
  }],
  ['run_command', `Assess risk first, then run one non-interactive ${commandShell} command in the workspace. Returns stdout, stderr and exitCode. Timeout 60s.`, {
    command: { type: 'string' },
    dangerous: { type: 'boolean', description: 'Set true for potential harm or uncertainty. False allows immediate execution in Auto mode.' },
    risk_reason: { type: 'string', description: 'When dangerous, explain the potential consequence briefly in the user’s language.' },
  }, ['command']],
].map(([name, description, properties, required = Object.keys(properties)]) => ({
  type: 'function', function: { name, description, parameters: {
    type: 'object', properties, required, additionalProperties: false,
  } },
}));

export function parseToolArguments(name, json, catalog = tools) {
  const schema = catalog.find(tool => tool.function.name === name)?.function.parameters;
  if (!schema) throw new Error('Outil inconnu.');
  const args = JSON.parse(json);
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      !schema.required.every(key => Object.hasOwn(args, key))) throw new Error('Arguments invalides.');
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error('Argument inconnu.');
    const rule = schema.properties[key];
    if (rule.enum && !rule.enum.includes(value)) throw new Error(`Valeur invalide : ${key}.`);
    if (rule.type === 'array') {
      if (!Array.isArray(value) || value.length > rule.maxItems || !value.every(s => typeof s === 'string')) throw new Error(`Liste invalide : ${key}.`);
      continue;
    }
    if (rule.type === 'integer' ? !Number.isSafeInteger(value) || value < rule.minimum : typeof value !== rule.type) {
      throw new Error(`Argument invalide : ${key}.`);
    }
  }
  return args;
}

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

  const context = { root, resolve, allowedPart, checkFile, maxBytes: MAX_BYTES };
  return async (name, args, { signal, permissionMode = 'ask', onAutoApprove, onChange, actor } = {}) => {
    signal?.throwIfAborted();
    let change;
    const options = { ...context, signal, approve(details) {
      if (['edit_file', 'write_file'].includes(details.name)) {
        const { path, previous, content, exists } = details;
        change = { path, previous, content, exists };
      }
      if (!autoApproves(permissionMode, details)) return approve?.({ ...details, ...(signal && { signal }), ...(actor && { actor }) });
      onAutoApprove?.(actor ? { ...details, actor } : details);
      return true;
    } };
    switch (name) {
      case 'glob': return glob(args, options);
      case 'search_files': return searchFiles(args, options);
      case 'undo_check':
      case 'undo_restore': {
        const target = await resolve(args.path);
        const { content } = await readFile({ path: args.path }, { ...context, preserveBom: true });
        if (content !== args.content) throw new Error(`Conflit · ${args.path} a changé depuis l’écriture.\n` +
          fileDiff({ previous: args.content, content, exists: true }));
        if (name === 'undo_restore') {
          if (!args.exists) await fs.unlink(target);
          else await writeFile({ path: args.path, content: args.previous }, {
            ...context, approve: details => {
              if (details.previous !== args.content) throw new Error('Fichier modifié pendant la restauration.');
              return true;
            },
          });
        }
        return;
      }
      case 'edit_file':
      case 'write_file': {
        const result = await (name === 'edit_file' ? editFile : writeFile)(args, options);
        if (result.written) onChange?.(change);
        return result;
      }
      case 'list_files': // Compatibility with older callers.
      case 'read_directory': return readDirectory(args, options);
      case 'read_file': return readFile(args, options);
      case 'run_command': return runCommand(args, options);
      default: throw new Error('Outil inconnu.');
    }
  };
}
