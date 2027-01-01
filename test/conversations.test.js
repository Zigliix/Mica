import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConversations } from '../src/conversations.js';
import { workspaceId } from '../src/preferences.js';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-conversations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'preferences.json');
  return { dir, file, store: createConversations(dir, file) };
}

test('les conversations sont séparées par projet et seuls les 20 derniers échanges alimentent le modèle', t => {
  const { dir, file, store } = fixture(t);
  assert.deepEqual(store.list(), []);
  for (let i = 0; i < 24; i++) store.append('Question ' + i, 'Réponse ' + i, 'test');
  const other = path.join(dir, 'other');
  mkdirSync(other);
  assert.deepEqual(createConversations(other, file).list(), []);
  const reopened = createConversations(dir, file);
  assert.deepEqual(reopened.history, []);
  const [item] = reopened.list();
  assert.match(item.label, /Question 0/);
  assert.equal(reopened.resume(item.file).length, 24);
  assert.equal(reopened.history.length, 40);
  assert.deepEqual(reopened.history[0], { role: 'user', content: 'Question 4' });
  assert.deepEqual(reopened.history.at(-1), { role: 'assistant', content: 'Réponse 23' });
  reopened.reset();
  assert.deepEqual(reopened.history, []);
  reopened.append('Autre fil', 'OK', 'test');
  assert.equal(reopened.list().length, 2);
});

test('les sauvegardes invalides sont ignorées et une reprise invalide préserve le contexte', t => {
  const { dir, store } = fixture(t);
  store.append('Question', 'Réponse', 'test');
  const folder = path.join(dir, 'conversations', workspaceId(dir));
  const invalid = '0'.repeat(36) + '.json';
  writeFileSync(path.join(folder, invalid), '{');
  assert.equal(store.list().length, 1);
  assert.throws(() => store.resume(invalid), /indisponible/);
  assert.throws(() => store.resume('../preferences.json'), /indisponible/);
  assert.equal(store.history[0].content, 'Question');
});
