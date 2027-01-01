import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defaultPreferencesFile, workspaceId, writeLocalJson } from './preferences.js';

export function createUndo(directory, prefs = defaultPreferencesFile) {
  const file = path.join(path.dirname(prefs), 'undo', workspaceId(directory) + '.json');
  function load() {
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  return {
    begin() {
      const id = randomUUID();
      return change => {
        const groups = load();
        let group = groups.find(item => item.id === id);
        if (!group) { group = { id, files: [] }; groups.push(group); }
        const previous = group.files.find(item => item.path === change.path);
        if (previous && previous.content === change.previous) previous.content = change.content;
        else group.files.push(change);
        writeLocalJson(file, groups.slice(-20));
      };
    },
    async restore(execute, signal) {
      const groups = load();
      const group = groups.at(-1);
      if (!group) return 'Aucune modification à annuler.';
      // Check every file before changing the first one.
      for (const change of group.files) await execute('undo_check', change, { signal });
      const count = group.files.length;
      while (group.files.length) {
        await execute('undo_restore', group.files.at(-1), { signal });
        group.files.pop();
        if (!group.files.length) groups.pop();
        writeLocalJson(file, groups);
      }
      return `Modifications annulées · ${count} fichier(s)`;
    },
  };
}
