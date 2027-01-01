import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { effortLevels } from './model-catalog.js';
import { permissionModes } from './permissions.js';

export const defaultPreferencesFile = path.join(process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Mica')
  : path.join(homedir(), '.mica'), 'preferences.json');

// Keep project paths and API URLs out of the preferences file.
const id = value => createHash('sha256').update(value).digest('hex');
export const workspaceId = directory => id(realpathSync(directory));
function profileKey({ mode, provider, baseUrl }) {
  if (mode === 'account') return 'chatgpt';
  return id(`${provider}:${new URL(baseUrl).href.replace(/\/+$/, '')}`);
}

export function writeLocalJson(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

export function createPreferences(directory, file = defaultPreferencesFile) {
  const workspace = workspaceId(directory);
  function read() {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data?.version !== 1 || ![data.profiles, data.permissions].every(value =>
        value && typeof value === 'object' && !Array.isArray(value))) throw new Error('Format inconnu.');
      return data;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Préférences Mica illisibles.');
      return { version: 1, profiles: {}, permissions: {} };
    }
  }
  function save(section, key, value) {
    const data = read();
    data[section][key] = value;
    writeLocalJson(file, data);
  }
  return {
    permissions() {
      const mode = read().permissions[workspace];
      return typeof mode === 'string' && Object.hasOwn(permissionModes, mode) ? mode : 'ask';
    },
    setPermissions(mode) { save('permissions', workspace, mode); },
    profile(connection) {
      const profile = read().profiles[profileKey(connection)];
      const model = profile?.model;
      return {
        model: typeof model === 'string' && !/[\s\p{Cc}\p{Cf}]/u.test(model) ? model : '',
        effort: effortLevels.includes(profile?.effort) ? profile.effort : '',
      };
    },
    setProfile(connection) {
      const { model, effort } = connection;
      save('profiles', profileKey(connection), { model, effort });
    },
  };
}
