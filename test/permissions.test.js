import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgent } from '../src/agent.js';
import { parsePermissionMode, autoApproves } from '../src/permissions.js';
import { createWorkspace, parseToolArguments } from '../src/workspace.js';

test('seul le mode actif et un booléen explicite permettent une approbation automatique', () => {
  const command = { name: 'run_command', command: 'echo test' };
  for (const dangerous of [undefined, null, true, 'false', 0, false]) {
    const details = { ...command, dangerous };
    assert.equal(autoApproves('ask', details), false);
    assert.equal(autoApproves('auto', details), dangerous === false);
    assert.equal(autoApproves('full', details), true);
    assert.equal(autoApproves('invalid', details), false);
  }
  assert.equal(parsePermissionMode('Full Access'), 'full');
  assert.throws(() => parsePermissionMode('invalid'), /Mode attendu/);
  assert.throws(() => parseToolArguments(command.name, '{"command":"pwd","dangerous":"false"}'), /invalide/);
  assert.throws(() => parseToolArguments(command.name, '{"command":"pwd","permissionMode":"full"}'), /inconnu/);
});

test('les permissions sont appliquées aux outils du projet et le prompt reflète le mode actif', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mica-permissions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const asked = [], automatic = [];
  const execute = await createWorkspace(root, details => { asked.push(details); return false; });
  const write = { path: 'test.txt', content: 'ok' };
  assert.ok((await execute('write_file', write)).error);
  assert.equal((await execute('write_file', write, { permissionMode: 'auto' })).written, true);
  await assert.rejects(execute('write_file', { ...write, path: '../test.txt' }, { permissionMode: 'full' }));
  for (const [mode, dangerous, allowed] of [
    ['ask', false, false], ['auto', false, true], ['auto', true, false], ['auto', undefined, false], ['full', true, true],
  ]) {
    const args = { command: 'echo exemple', dangerous, ...(dangerous && { risk_reason: 'Impact possible' }) };
    await runAgent({ prompt: 'Test', execute, permissionMode: mode, onAutoApprove: details => automatic.push(details),
      complete: async messages => {
        assert.ok(messages[0].content.includes(`(${mode})`));
        assert.match(messages[0].content, /dangerous/);
        if (messages.length === 2) return { role: 'assistant', tool_calls: [
          { type: 'function', id: 'tool', function: { name: 'run_command', arguments: JSON.stringify(args) } },
        ] };
        const result = JSON.parse(messages.at(-1).content);
        if (allowed) assert.equal(result.stdout.trim(), 'exemple');
        else assert.match(result.error, /refusée/);
        return { role: 'assistant', content: 'Terminé' };
      },
    });
  }
  assert.deepEqual(asked.map(action => action.name), ['write_file', 'run_command', 'run_command', 'run_command']);
  assert.equal(asked[2].riskReason, 'Impact possible');
  assert.deepEqual(automatic.map(action => action.dangerous), [false, true]);
});
