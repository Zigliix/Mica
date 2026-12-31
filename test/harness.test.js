import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWorkspace } from '../src/workspace.js';
import { createClient, runAgent } from '../src/agent.js';

async function makeWorkspace(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const workspace = path.join(temp, 'workspace');
  await fs.mkdir(workspace);
  return { temp, workspace };
}

test('le CLI démarre sans demande, modèle ni clé', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli], { env: {}, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Mica/);
  assert.match(result.stdout, /\/ls/);
});

const answer = content => ({ role: 'assistant', content });
const call = (name, args) => ({
  role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

test('la boucle transmet au modèle le résultat de la lecture', async t => {
  const { workspace } = await makeWorkspace(t);
  await fs.writeFile(path.join(workspace, 'note.txt'), 'Bonjour');
  const execute = await createWorkspace(workspace, () => false);
  const result = await runAgent({ prompt: 'Lis note.txt', execute, complete: async messages => {
    if (messages.length === 2) return call('read_file', { path: 'note.txt' });
    assert.deepEqual(messages.at(-1), { role: 'tool', tool_call_id: 'call_1', content: '{"content":"Bonjour"}' });
    return answer('Le fichier contient « Bonjour ».');
  } });
  assert.match(result, /Bonjour/);
});

test('aucune écriture sans validation, création et remplacement après validation', async t => {
  const { workspace } = await makeWorkspace(t);
  let approved = false;
  const execute = await createWorkspace(workspace, () => approved);
  const file = path.join(workspace, 'note.txt');
  assert.ok((await execute('write_file', { path: 'note.txt', content: 'refus' })).error);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  approved = true;
  await execute('write_file', { path: 'note.txt', content: 'création' });
  assert.equal(await fs.readFile(file, 'utf8'), 'création');
  await execute('write_file', { path: 'note.txt', content: 'é' });
  assert.equal(await fs.readFile(file, 'utf8'), 'é');
});

test('refuse la traversée, les chemins spéciaux et masqués, les jonctions et fichiers volumineux', async t => {
  const { temp, workspace } = await makeWorkspace(t);
  await fs.writeFile(path.join(temp, 'secret.txt'), 'secret');
  await fs.writeFile(path.join(workspace, '.env'), 'secret');
  await fs.writeFile(path.join(workspace, 'big.txt'), Buffer.alloc(65537));
  await fs.symlink(temp, path.join(workspace, 'outside'), 'junction');
  await fs.link(path.join(temp, 'secret.txt'), path.join(workspace, 'hard.txt'));
  const execute = await createWorkspace(workspace, () => true);
  for (const input of ['../secret.txt', '..\\secret.txt', '.env', 'C:\\secret.txt', 'outside/secret.txt', 'big.txt', 'hard.txt', 'file:stream', 'NUL.txt']) {
    await assert.rejects(execute('read_file', { path: input }), undefined, input);
  }
  await assert.rejects(execute('write_file', { path: 'outside/secret.txt', content: 'modifié' }));
  const { entries } = await execute('list_files', { path: '.' });
  assert.ok(!entries.some(entry => ['.env', 'outside'].includes(entry.name)));
});

test('le dernier tour n’exécute pas de nouveaux outils', async () => {
  await assert.rejects(runAgent({ prompt: 'test', maxSteps: 1,
    complete: async () => call('write_file', { path: 'note.txt', content: 'non' }),
    execute: async () => assert.fail('L’outil ne doit pas être exécuté.'),
  }), /Limite/);
});

test('le client prépare une requête compatible sans connexion réelle', async () => {
  const complete = createClient({ baseUrl: 'https://example.test/v1/', apiKey: 'test', model: 'test-model',
    request: async (url, options) => {
      assert.equal(url.href, 'https://example.test/v1/chat/completions');
      assert.equal(options.headers.Authorization, 'Bearer test');
      assert.equal(JSON.parse(options.body).tools.length, 3);
      return Response.json({ choices: [{ message: answer('OK') }] });
    },
  });
  assert.deepEqual(await complete([]), answer('OK'));
});
