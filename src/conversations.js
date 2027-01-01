import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { defaultPreferencesFile, workspaceId, writeLocalJson } from './preferences.js';

import { collectUsage, dailyReport, recordMeter, sessionStats } from './usage-data.js';

const filePattern = /^[a-f0-9-]{36}\.json$/;
const dateFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
export const compactPrompt = 'Résume brièvement le contexte utile pour continuer : objectif, décisions, fichiers et tâches restantes. Utilise uniquement les échanges fournis.';

export function createConversations(directory, preferencesFile = defaultPreferencesFile) {
  const folder = path.join(path.dirname(preferencesFile), 'conversations', workspaceId(directory));
  let current;
  const empty = () => ({ input: 0, output: 0, missing: 0, legacy: 0 });
  function ensure() { current ??= { file: randomUUID() + '.json', turns: [], usage: empty() }; }
  function save() {
    const { file, ...data } = current;
    writeLocalJson(path.join(folder, file), { ...data, version: 1, updatedAt: Date.now() });
  }

  function read(file) {
    if (!filePattern.test(file)) throw new Error('Identifiant de conversation invalide.');
    const data = JSON.parse(readFileSync(path.join(folder, file), 'utf8'));
    if (data?.version !== 1 || !Number.isSafeInteger(data.updatedAt) ||
        !Array.isArray(data.turns) ||
        !data.turns.every(turn => typeof turn?.prompt === 'string' && typeof turn.answer === 'string')) {
      throw new Error('Conversation invalide.');
    }
    return data;
  }

  function usageSnapshot() {
    const sessions = [];
    let unreadable = 0;
    const root = path.dirname(folder);
    const sessionId = (project, file) => project + '/' + file.slice(0, -5);
    function directories(dir) {
      try { return readdirSync(dir, { withFileTypes: true }); }
      catch (error) { if (error.code !== 'ENOENT') unreadable++; return []; }
    }
    for (const project of directories(root).filter(e => e.isDirectory())) {
      const dir = path.join(root, project.name);
      for (const file of directories(dir).filter(e => e.isFile() && filePattern.test(e.name))) {
        try {
          const data = JSON.parse(readFileSync(path.join(dir, file.name), 'utf8'));
          sessions.push(sessionStats(data, sessionId(project.name, file.name)));
        } catch { unreadable++; }
      }
    }
    return collectUsage(sessions, current && sessionId(path.basename(folder), current.file), unreadable);
  }
  return {
    recordUsage(raw, meta) {
      ensure();
      recordMeter(current, raw, meta);
      save();
    },
    usageSnapshot,
    usageReport() { return dailyReport(usageSnapshot()); },
    compact(summary) {
      if (!current?.turns.length) throw new Error('Aucun échange à résumer.');
      current.summary = { text: summary, through: current.turns.length };
      save();
    },
    reset() { current = undefined; },
    get turns() { return current?.turns ?? []; },
    get history() {
      // Rebuild roles locally. Stored text must never supply system or tool messages.
      const summary = current?.summary;
      return [...(summary ? [{ role: 'user', content: 'Résumé des échanges précédents :\n' + summary.text }] : []),
        ...(current?.turns.slice(summary?.through ?? 0).slice(-20).flatMap(({ prompt, answer }) => [
        { role: 'user', content: prompt }, { role: 'assistant', content: answer },
      ]) ?? [])];
    },
    append(prompt, answer, model) {
      ensure();
      current.turns.push({ prompt, answer });
      current.model = model;
      save();
    },
    list() {
      let files;
      try { files = readdirSync(folder, { withFileTypes: true }); }
      catch (error) {
        if (error.code === 'ENOENT') return [];
        throw new Error('Impossible de lire les conversations du projet.');
      }
      const items = [];
      for (const file of files) {
        if (!file.isFile() || !filePattern.test(file.name)) continue;
        try {
          const { updatedAt, model, turns } = read(file.name);
          if (!turns.length) continue;
          const title = turns[0].prompt.replace(/\s+/gu, ' ').trim();
          const preview = title.length > 84 ? title.slice(0, 83) + '…' : title;
          const label = `${dateFormat.format(updatedAt)} · ${turns.length} éch. · ${preview} · ${model}`;
          items.push({ file: file.name, updatedAt, label });
        } catch { /* One damaged or missing file should not hide the rest. */ }
      }
      return items.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    resume(file) {
      let data;
      try { data = read(file); }
      catch { throw new Error('Cette conversation est indisponible. Relance /resume.'); }
      current = { ...data, file, usage: data.usage ?? { ...empty(), legacy: data.turns.length } };
      return current.turns;
    },
  };
}
