import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConversations } from '../src/conversations.js';
import { createWorkspace } from '../src/workspace.js';
import { createUndo } from '../src/undo.js';
import { runAgent } from '../src/agent.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mica-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, prefs: path.join(dir, 'prefs.json') };
}

test('usage cumulé entre projets et résumé restauré après redémarrage', async t => {
  const { dir, prefs } = await fixture(t);
  const first = createConversations(dir, prefs);
  first.recordUsage({ input_tokens: 10, output_tokens: 5 });
  first.recordUsage(undefined);
  first.append('question', 'réponse', 'test');
  first.compact('résumé');
  await mkdir(path.join(dir, 'autre'));
  const second = createConversations(path.join(dir, 'autre'), prefs);
  second.recordUsage({ prompt_tokens: 20, completion_tokens: 3 });
  second.append('x', 'y', 'test');
  const restored = createConversations(dir, prefs);
  restored.resume(restored.list()[0].file);
  assert.match(restored.usageReport(), /Cette conversation · 15 tokens/);
  assert.match(restored.usageReport(), /tous projets · 38 tokens/);
  assert.match(restored.usageReport(), /1 appels/);
  assert.equal(restored.history.length, 1);
  assert.match(restored.history[0].content, /résumé/);
  assert.equal(restored.turns.length, 1);
});

test('undo vérifie tous les fichiers puis restaure le dernier échange enregistré', async t => {
  const { dir, prefs } = await fixture(t);
  const execute = await createWorkspace(dir, () => true);
  const options = { onChange: createUndo(dir, prefs).begin() };
  await writeFile(path.join(dir, 'a'), 'avant');
  await execute('write_file', { path: 'a', content: 'après' }, options);
  await execute('write_file', { path: 'b', content: 'nouveau' }, options);
  await writeFile(path.join(dir, 'b'), 'manuel');
  const undo = createUndo(dir, prefs);
  await assert.rejects(undo.restore(execute), /Conflit/);
  assert.equal(await readFile(path.join(dir, 'a'), 'utf8'), 'après');
  await writeFile(path.join(dir, 'b'), 'nouveau');
  await undo.restore(execute);
  assert.equal(await readFile(path.join(dir, 'a'), 'utf8'), 'avant');
  await assert.rejects(readFile(path.join(dir, 'b')), { code: 'ENOENT' });
});

test('plan bloque un outil interdit même en full access et mesure chaque appel', async () => {
  let count = 0;
  const usage = [];
  await runAgent({ prompt: 'plan', plan: true, permissionMode: 'full', onUsage: u => usage.push(u),
    execute() { assert.fail('Exécution inattendue'); },
    complete(messages, { availableTools, reportUsage }) {
      assert.ok(!availableTools.some(tool => tool.function.name === 'run_command'));
      reportUsage({ input_tokens: 3, output_tokens: 2 });
      if (++count === 1) return { role: 'assistant', tool_calls: [{ type: 'function', id: 'tool', function: {
        name: 'write_file', arguments: '{"path":"test","content":"non"}',
      } }] };
      assert.match(messages.at(-1).content, /indisponible/);
      return { role: 'assistant', content: 'Plan proposé' };
    },
  });
  assert.equal(usage.length, 2);
});
