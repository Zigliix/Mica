import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConversations } from '../src/conversations.js';
import { workspaceId } from '../src/preferences.js';
import { collectUsage, localDay, meter, sessionStats, shiftDay, total } from '../src/usage-data.js';
import { openUsage, usageKey } from '../src/usage-page.js';
import { layout } from '../src/tui-layout.js';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const file = '11111111-1111-4111-8111-111111111111.json';
test('compteurs cache des trois protocoles, absence explicite et aucune double addition', () => {
  const chat = meter({ prompt_tokens: 100, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 30 } });
  const responses = meter({ input_tokens: 100, output_tokens: 8, input_tokens_details: { cached_tokens: 0 } });
  const claude = meter({ input_tokens: 60, output_tokens: 8, cache_creation_input_tokens: 10, cache_read_input_tokens: 30 });
  assert.equal(total(chat), 108);
  assert.deepEqual([chat.read, chat.readReports, chat.writeReports], [30, 1, 0]);
  assert.deepEqual([responses.read, responses.readReports], [0, 1]);
  assert.deepEqual([total(claude), claude.written, claude.read], [108, 10, 30]);
  assert.equal(meter({ input_tokens: 20 }).missing, 1);
  assert.equal(meter({ input_tokens: 0, output_tokens: 0 }).missing, 0);
});

test('migration à la reprise : ni date ni modèle inventés, données inter-projets et fichier abîmé', t => {
  const dir = fixture(t), pref = path.join(dir, 'prefs.json');
  const folder = path.join(dir, 'conversations', workspaceId(dir));
  mkdirSync(folder, { recursive: true });
  const legacy = { version: 1, updatedAt: new Date(2023, 5, 1).getTime(), turns: [{ prompt: 'fixture', answer: 'ok' }],
    usage: { input: 100, output: 20, missing: 2, legacy: 1 }, model: 'ancien-modèle' };
  const entry = path.join(folder, file);
  writeFileSync(entry, JSON.stringify(legacy));
  writeFileSync(path.join(folder, '0'.repeat(36) + '.json'), '{');
  const store = createConversations(dir, pref);
  assert.deepEqual(store.usageSnapshot().bins, []);
  store.resume(file);
  const a = { model: 'petit', provider: 'Test A', key: 'secret-fixture', baseUrl: 'sensible' };
  store.recordUsage({ input_tokens: 40, output_tokens: 10 }, a);
  store.recordUsage(undefined, a);
  store.recordUsage({ input_tokens: 200, output_tokens: 20 }, { model: 'grand', provider: 'Test B' });
  assert.doesNotMatch(readFileSync(entry, 'utf8'), /secret-fixture|sensible/);
  const sub = path.join(dir, 'autre'); mkdirSync(sub);
  createConversations(sub, pref).recordUsage({ input_tokens: 1, output_tokens: 3 }, a);
  const s = store.usageSnapshot();
  assert.equal(s.bins.length, 3);
  assert.equal(s.unreadable, 1);
  assert.equal(total(s.active), 390);
  assert.deepEqual(s.undated, legacy.usage);
  assert.equal(total(s.dated), 274);
  assert.equal(s.dated.calls, 4);
  assert.equal(s.dated.missing, 1);
  assert.equal(s.earliest, localDay());
  assert.equal(createConversations(dir, pref).usageSnapshot().dated.calls, 4);
});

test('fenêtres calendaires exactes, navigation et rendu OLED à différentes tailles', () => {
  const today = '2027-01-03';
  const bins = [0, -6, -7, -29, -30].map((n, i) => meter({ input_tokens: i + 1, output_tokens: 0 },
    { model: 'prototype-界', provider: 'Test' }, new Date(shiftDay(today, n) + 'T09:00:00')));
  const s = collectUsage([sessionStats({ version: 1, turns: [], usage: { input: 15 }, usageDays: bins }, 'p/session')], undefined, 0);
  const page = openUsage(s, today);
  const key = (name, value = '') => usageKey(page, value, { name });
  const draw = (w, h) => layout(w, h, { usagePage: page });
  assert.equal(page.period.input, 3);
  assert.match(draw(80, 24).rows.join('\n'), /2026-12-28 → 2027-01-03/);
  key('[', '['); assert.equal(page.period.input, 3); key(']', ']');
  key('3', '3'); assert.equal(page.period.input, 10);
  key('[', '['); assert.equal(page.period.input, 5); key(']', ']');
  key('tab'); key('return');
  assert.match(draw(80, 24).rows.join('\n'), /prototype-界/);
  assert.match(draw(80, 24).rows.join('\n'), /Cache lu : non communiqué/);
  for (const [w, h] of [[37,12], [20,8], [8,4], [100,32]]) {
    const frame = draw(w,h); assert.equal(frame.rows.length,h);
    assert.ok(frame.rows.every(row => [...row].reduce((n,c) => n + (c === '界' ? 2 : 1), 0) === w));
    assert.equal(frame.cursor, null);
  }
  assert.notEqual(key('escape'), 'close');
  key('right'); key('right'); assert.match(draw(65, 24).rows.join('\n'), /Test · 15 tokens/);
  key('end'); assert.match(draw(65, 24).rows.join('\n'), /non disponibles/);
  assert.equal(key('q'), 'close');
});
test('commande CLI /usage redirigée : rapport sans ANSI, sans authentification ni lecture des données réelles', t => {
  const dir = fixture(t), app = process.platform === 'win32' ? 'Mica' : '.mica';
  const store = createConversations(dir, path.join(dir, app, 'preferences.json'));
  store.recordUsage({ input_tokens: 123, output_tokens: 1 });
  const res = spawnSync(process.execPath, ['src/cli.js', '--workspace', dir, '/usage'], {
    env: { ...process.env, LOCALAPPDATA: dir, HOME: dir }, encoding: 'utf8', timeout: 3500,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /tous projets · 124 tokens/);
  assert.match(res.stdout, /7 derniers jours/);
  assert.doesNotMatch(res.stdout, /\x1b|Clé API/);
});
