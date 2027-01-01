import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWorkspace } from '../src/workspace.js';
import { runCommand, commandShell } from '../src/tools/run-command.js';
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
  assert.match(result.stdout, /Mica Code/);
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

test('write_file protège les modifications concurrentes et vérifie l’accord explicite', async t => {
  const { workspace } = await makeWorkspace(t);
  const file = path.join(workspace, 'note.txt');
  const args = { path: 'note.txt', content: 'proposition' };
  await fs.writeFile(file, 'original');
  const execute = await createWorkspace(workspace, async details => {
    assert.deepEqual(details, { ...args, name: 'write_file', previous: 'original', exists: true });
    await fs.writeFile(file, 'nouvelle version');
    return true;
  });
  await assert.rejects(execute('write_file', args), /modifié/);
  const denied = await createWorkspace(workspace, () => 'oui');
  assert.match((await denied('write_file', args)).error, /refusée/);
  assert.equal(await fs.readFile(file, 'utf8'), 'nouvelle version');
  assert.deepEqual(await fs.readdir(workspace), ['note.txt']);
});

test('les arguments optionnels et les types sont vérifiés avant de lancer un outil', async t => {
  const { workspace } = await makeWorkspace(t);
  await fs.writeFile(path.join(workspace, 'test.txt'), 'un\ndeux\ntrois');
  const execute = await createWorkspace(workspace);
  const requests = [call('read_directory', {}), call('read_file', { path: 'test.txt', start_line: 2, end_line: 2 }),
    call('read_file', { path: 'test.txt', start_line: '2' }), call('run_command', { command: 'echo test', approve: true })];
  await runAgent({ prompt: 'Test', execute, complete: async messages => {
    if (requests.length) return requests.shift();
    const results = messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
    assert.equal(results[0].cwd, await fs.realpath(workspace));
    assert.equal(results[1].content, 'deux\n');
    assert.match(results[2].error, /Argument invalide/);
    assert.match(results[3].error, /Argument inconnu/);
    return answer('OK');
  } });
});

test('run_command exige une décision pour chaque commande et rapporte le code de sortie', async t => {
  const { workspace } = await makeWorkspace(t);
  let allowed = false;
  const seen = [];
  const execute = await createWorkspace(workspace, details => { seen.push(details); return allowed; });
  const command = 'echo Mica > test.txt';
  assert.match((await execute('run_command', { command })).error, /refusée/);
  assert.deepEqual(await fs.readdir(workspace), []);
  await assert.rejects(execute('run_command', { command: 'echo test\necho suite' }), /seule ligne/);
  allowed = true;
  const result = await execute('run_command', { command: 'echo Mica; exit 7' });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], { name: 'run_command', command, cwd: await fs.realpath(workspace), shell: commandShell });
  assert.equal(result.exitCode, 7, result.stderr);
  assert.equal(result.stdout.trim(), 'Mica');
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
});

test('run_command limite la sortie, le temps et respecte une interruption', async t => {
  const { workspace: root } = await makeWorkspace(t);
  const options = { root, approve: () => true };
  const result = await runCommand({ command: 'node -e "console.log(123);console.error(String(0).repeat(40000))"' }, options);
  assert.equal(result.stdout.trim(), '123', result.stderr.slice(0, 100));
  assert.equal(result.stderr.length, 32768);
  assert.equal(result.truncated, true);
  const wait = { command: 'node -e "setTimeout(()=>{},10000)"' };
  assert.equal((await runCommand(wait, { ...options, timeoutMs: 200 })).timedOut, true);
  await assert.rejects(runCommand(wait, { ...options, signal: AbortSignal.timeout(200) }), { name: 'TimeoutError' });
});

test('le client prépare une requête compatible sans connexion réelle', async () => {
  const complete = createClient({ baseUrl: 'https://example.test/v1/', apiKey: 'test', model: 'test-model',
    request: async (url, options) => {
      assert.equal(url.href, 'https://example.test/v1/chat/completions');
      assert.equal(options.headers.Authorization, 'Bearer test');
      assert.deepEqual(JSON.parse(options.body).tools.map(tool => tool.function.name).sort(),
        ['edit_file', 'glob', 'read_directory', 'read_file', 'run_command', 'search_files', 'write_file']);
      return Response.json({ choices: [{ message: answer('OK') }] });
    },
  });
  assert.deepEqual(await complete([]), answer('OK'));
});
