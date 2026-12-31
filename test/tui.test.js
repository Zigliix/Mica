import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { layout } from '../src/tui-layout.js';
import { createClient, runAgent } from '../src/agent.js';

const view = { entries: [], input: '', caret: 0, scroll: 0, menu: [], hint: 'Prompt' };

test('accueil sans fausse configuration et barre de saisie ancrée', () => {
  const frame = layout(100, 30, view);
  assert.ok(frame.rows.some(row => row.trim() === 'Mica'));
  assert.match(frame.rows.join('\n'), /Modèle non configuré/);
  assert.ok(frame.rows.every(row => row.length === 100));
  const next = layout(100, 30, { ...view, model: 'test-model', effort: 'high', input: 'abc\ndef', caret: 7 });
  assert.match(next.rows.join('\n'), /test-model/);
  assert.match(next.rows.join('\n'), /high/);
  assert.equal(next.cursor.y, frame.cursor.y);
  assert.match(next.rows[next.cursor.y - 1], /abc/);
  assert.doesNotMatch(next.rows.join('\n'), /Prompt/);
});

test('la conversation défile et les petits terminaux restent utilisables', () => {
  const state = { ...view, entries: Array.from({ length: 60 }, (_, i) => ({ label: 'Mica', text: `ligne ${i}` })) };
  const end = layout(40, 14, state);
  const start = layout(40, 14, { ...state, scroll: end.maxScroll });
  assert.match(end.rows.join('\n'), /ligne 59/);
  assert.match(start.rows.join('\n'), /ligne 0\b/);
  assert.doesNotMatch(end.rows.join('\n'), /Modèle non configuré/);
  for (const [w, h] of [[5, 3], [10, 6], [20, 10]]) {
    const frame = layout(w, h, { ...state, input: 'texte\nmultiligne', caret: 16 });
    assert.equal(frame.rows.length, h);
    assert.ok(frame.rows.every(row => row.length === w));
  }
});

test('le client assemble un flux fragmenté, texte et arguments d’outil', async () => {
  const tools = parts => ({ choices: [{ delta: { tool_calls: parts } }] });
  const event = data => `data: ${JSON.stringify(data)}\r\n\r\n`;
  const wire = event({ choices: [{ delta: { content: 'Déjà' } }] }) +
    event(tools([{ index: 0, id: 'tool_1', function: { name: 'read_', arguments: '{"path":' } }])) +
    event(tools([{ index: 0, function: { name: 'file', arguments: '"test.txt"}' } }])) + 'data: [DONE]\r\n\r\n';
  const complete = createClient({ baseUrl: 'https://test.invalid/v1', model: 'test', reasoningEffort: 'high',
    request: async (_, { body }) => {
      assert.equal(JSON.parse(body).reasoning_effort, 'high');
      assert.equal(JSON.parse(body).stream, true);
      const bytes = new TextEncoder().encode(wire);
      return new Response(new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5));
        controller.close();
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const chunks = [];
  const result = await complete([], { onText: text => chunks.push(text) });
  assert.deepEqual(chunks, ['Déjà']);
  assert.equal(result.tool_calls[0].function.name, 'read_file');
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { path: 'test.txt' });
});

test('une annulation empêche les appels d’outils suivants', async () => {
  const controller = new AbortController();
  await assert.rejects(runAgent({ prompt: 'test', signal: controller.signal,
    complete: async () => {
      controller.abort();
      return { role: 'assistant', tool_calls: [{ type: 'function', id: 'x', function: { name: 'read_file', arguments: '{"path":"test"}' } }] };
    }, execute: async () => assert.fail('L’outil ne doit pas être exécuté.'),
  }), { name: 'AbortError' });
});

test('la TUI ouvre son écran alternatif et restaure le terminal à la sortie', () => {
  const source = `
    import { startTui } from './src/tui.js';
    process.stdin.setRawMode = mode => { process.stdin.isRaw = mode; };
    process.stdin.resume = () => process.stdin;
    process.stdout.columns = 80;
    process.stdout.rows = 24;
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (text, ...args) => {
      if (text.includes('Modèle non configuré')) setImmediate(() => {
        process.stdin.emit('keypress', '/help', {});
        process.stdin.emit('keypress', '\\r', { name: 'return' });
      });
      if (text.includes('Afficher les raccourcis')) setImmediate(() => {
        process.stdin.emit('keypress', '/exit', {});
        process.stdin.emit('keypress', '\\r', { name: 'return' });
      });
      return write(text, ...args);
    };
    const watchdog = setTimeout(() => { throw new Error('Délai TUI'); }, 3000);
    await startTui({ directory: '.', maxSteps: 8 });
    clearTimeout(watchdog);
    if (process.stdin.isRaw) throw new Error('Mode brut non restauré');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    input: '', encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\x1b\[\?1049h/);
  assert.match(result.stdout, /Modèle non configuré/);
  assert.match(result.stdout, /\x1b\[\?1049l/);
});
