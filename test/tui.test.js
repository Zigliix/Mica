import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { layout } from '../src/tui-layout.js';
import { leaderProfile } from '../src/subagents.js';
import { createPreferences } from '../src/preferences.js';
import { createConversations } from '../src/conversations.js';
import { agentContext, createClient, runAgent } from '../src/agent.js';
import { contextBytes, contextFooter, estimateTokens, measuredInput } from '../src/context-meter.js';
import { apiModel, chatGPTModels } from '../src/model-catalog.js';

const view = { entries: [], input: '', caret: 0, scroll: 0, menu: [], hint: 'Prompt' };

test('accueil sans fausse configuration et barre de saisie ancrée', () => {
  const frame = layout(100, 30, view);
  assert.match(frame.rows[1], /^ [ \u2580-\u259f]{8} Mica Code/);
  assert.match(frame.styledRows.slice(0, 4).join(''), /\x1b\[(38|48);2;255;255;255m/);
  assert.match(frame.rows.join('\n'), /Modèle non configuré/);
  assert.ok(frame.rows.every(row => row.length === 100));
  const next = layout(100, 30, { ...view, model: 'test-model', effort: 'high', workspace: 'D:\\Code\\Mica code', input: 'abc\ndef', caret: 7 });
  const brandX = next.rows[1].indexOf('Mica');
  assert.equal(next.rows[2].slice(brandX).trimEnd(), 'Effort : high · test-model');
  assert.equal(next.rows[3].slice(brandX).trimEnd(), 'D:\\Code\\Mica code');
  assert.equal(next.cursor.y, frame.cursor.y);
  assert.match(next.rows[next.cursor.y - 1], /abc/);
  assert.doesNotMatch(next.rows.join('\n'), /Prompt/);
});

test('la mascotte et le nom bleu clair restent en haut à gauche', () => {
  const state = { ...view, entries: [{ label: 'Toi', text: 'Salut' }], model: 'gpt-5.4', effort: 'low',
    workspace: 'D:\\Projects\\long-directory-name\\Mica code' };
  for (const [height, nameRow, width] of [[24, 1, 8], [12, 1, 6], [10, 0, 0]]) {
    const frame = layout(40, height, state);
    assert.equal(frame.rows[nameRow].indexOf('Mica'), width ? width + 2 : 1);
    assert.match(frame.styledRows[nameRow], /\x1b\[38;2;163;216;255mMica Code/);
    const mascotRows = frame.rows.slice(0, width / 2).join('');
    if (width) assert.match(mascotRows, /[▖-▟]/);
    else assert.doesNotMatch(frame.rows.join(''), /[\u2580-\u259f]/);
    assert.match(frame.rows.join('\n'), /Salut/);
    assert.match(frame.rows[nameRow + 1], /low · gpt-5\.4/);
    assert.match(frame.rows[nameRow + 2], /….*Mica code/);
  }
});

test('la conversation défile et les petits terminaux restent utilisables', () => {
  const state = { ...view, entries: Array.from({ length: 60 }, (_, i) => ({ label: 'Mica', text: `ligne ${i}` })) };
  const end = layout(40, 14, state);
  const start = layout(40, 14, { ...state, scroll: end.maxScroll });
  assert.match(end.rows.join('\n'), /ligne 59/);
  assert.match(start.rows.join('\n'), /ligne 0\b/);
  for (const [w, h] of [[5, 3], [10, 6], [20, 10]]) {
    const frame = layout(w, h, { ...state, input: 'texte\nmultiligne', caret: 16 });
    assert.equal(frame.rows.length, h);
    assert.ok(frame.rows.every(row => row.length === w));
  }
});

test('les messages utilisent la largeur du terminal et restent alignés sur la saisie', () => {
  const entry = { label: 'Mica', text: 'a'.repeat(156) + 'suite' };
  const frame = layout(160, 24, { ...view, entries: [entry], input: 'texte', caret: 5 });
  assert.ok(frame.rows.includes('  ' + 'a'.repeat(156) + '  '));
  assert.equal(frame.rows.find(row => row.includes('suite')).indexOf('suite'), 2);
  assert.equal(frame.rows[frame.cursor.y].indexOf('texte'), 2);
  const narrow = layout(80, 24, { ...view, entries: [entry] });
  assert.ok(narrow.rows.includes('  ' + 'a'.repeat(76) + '  '));
});

test('le défilement reste ancré pendant une réponse et reprend le suivi en bas', () => {
  const entry = { label: 'Mica', text: Array.from({ length: 60 }, (_, i) => 'ligne ' + i).join('\n') };
  const state = { ...view, entries: [entry], scrollTop: 4, busy: true };
  const start = layout(80, 24, state);
  entry.text += '\nDernière réponse';
  const next = layout(80, 24, state);
  assert.deepEqual(next.rows.map(row => row.slice(0, -1)), start.rows.map(row => row.slice(0, -1)));
  assert.match(next.rows.join(''), /┃/);
  const bottom = layout(80, 24, { ...state, scrollTop: undefined });
  assert.match(bottom.rows.join(''), /Dernière réponse/);
  assert.equal(bottom.cursor.y, start.cursor.y);
});

test('le menu affiche neuf modèles et leur source sur 24 lignes et défile sur un petit écran', () => {
  const menu = ['Compte ChatGPT connecté', ...Array.from({ length: 9 }, (_, i) => `Modèle ${i + 1}`)];
  const frame = layout(80, 24, { ...view, menu, menuFocus: 1 });
  assert.ok(menu.every(item => frame.rows.some(row => row.includes(item))));
  const compact = layout(40, 12, { ...view, menu, menuFocus: 9 });
  assert.match(compact.rows.join('\n'), /Modèle 9/);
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

function runTui(steps, setup = '', options = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'mica-tui-'));
  options = { preferencesFile: path.join(temp, 'preferences.json'), ...options };
  const source = `
    import { startTui } from './src/tui.js';
    const steps = ${JSON.stringify(steps)};
    ${setup}
    process.stdin.setRawMode = mode => { process.stdin.isRaw = mode; };
    process.stdin.resume = () => process.stdin;
    process.stdout.columns = 80;
    process.stdout.rows = 24;
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (text, ...args) => {
      if (steps.length && text.includes(steps[0][0])) {
        const [, command] = steps.shift();
        setImmediate(() => {
          if (command?.raw) {
            for (const chunk of command.raw) process.stdin.emit('data', Buffer.from(chunk));
            return;
          }
          if (command?.key) return process.stdin.emit('keypress', command.key, { name: command.key, ctrl: command.ctrl });
          if (command) process.stdin.emit('keypress', command, {});
          process.stdin.emit('keypress', '\\r', { name: 'return' });
        });
      }
      return write(text, ...args);
    };
    const watchdog = setTimeout(() => { throw new Error('Délai TUI : ' + steps[0]); }, 3000);
    await startTui({ directory: '.', maxSteps: 8, ...${JSON.stringify(options)} });
    clearTimeout(watchdog);
    if (process.stdin.isRaw) throw new Error('Mode brut non restauré');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    input: '', encoding: 'utf8', timeout: 5000,
  });
  rmSync(temp, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('la TUI ouvre son écran alternatif et restaure le terminal à la sortie', () => {
  const output = runTui([['Modèle non configuré', '/help'], ['Afficher les raccourcis', '/exit']]);
  assert.match(output, /\x1b\[\?1049h/);
  assert.match(output, /Mica Code/);
  assert.doesNotMatch(output, /\x1b\[\?100[0236]h/, 'Le terminal doit pouvoir sélectionner sans Maj par défaut.');
  assert.match(output, /\x1b\[\?1049l/);
});

test('/usage ouvre une page hors du fil, navigue, puis restaure le chat sans connexion', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-page-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { preferencesFile: path.join(dir, 'preferences.json') };
  const store = createConversations('.', options.preferencesFile);
  store.recordUsage({ input_tokens: 37, output_tokens: 5, input_tokens_details: { cached_tokens: 12 } },
    { model: 'fixture-modèle', provider: 'Fixture' });
  const output = runTui([
    ['Modèle non configuré', '/pwd'], ['Dossier de travail', '/usage'],
    ['Mica Code  /  Consommation', { key: 'return' }],
    ['Cache lu : 12 tokens', { key: 'escape' }], ['DATE LOCALE', { key: 'tab' }],
    ['FOURNISSEUR / MODÈLE', { key: 'tab' }], ['CONVERSATION', { key: 'tab' }],
    ['TOUT L’HISTORIQUE LOCAL', { key: 'q' }], ['Dossier de travail', '/usage'],
    ['Mica Code  /  Consommation', { key: 'escape' }], ['Dossier de travail', '/exit'],
  ], "globalThis.fetch = () => { throw Error('Aucun réseau autorisé'); };", options);
  assert.match(output, /42 tokens mesurés/);
  assert.match(output, /Fixture \/ fixture-modèle/);
  assert.doesNotMatch(output, /Aucun réseau autorisé/);
});

test('/usage attribue la génération du vrai chemin TUI au fournisseur et au modèle utilisés', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-page-meter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { baseUrl: 'http://localhost:11434/v1', model: 'offline-démo',
    preferencesFile: path.join(dir, 'preferences.json') };
  runTui([
    ['offline-démo', 'Question synthétique'], ['Réponse synthétique', '/usage'],
    ['33 tokens mesurés', { key: 'tab' }], ['API compatible / offline-démo', { key: 'q' }],
    ['Réponse synthétique', '/exit'],
  ], `globalThis.fetch = async () => Response.json({
    choices: [{ message: { role: 'assistant', content: 'Réponse synthétique' } }],
    usage: { prompt_tokens: 31, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } }
  });`, options);
  const { bins } = createConversations('.', options.preferencesFile).usageSnapshot();
  assert.equal(bins.length, 1);
  assert.deepEqual([bins[0].model, bins[0].provider, bins[0].input, bins[0].output, bins[0].read],
    ['offline-démo', 'API compatible', 31, 2, 4]);
});

test('la molette et les raccourcis parcourent le fil sans injecter de texte dans la saisie', () => {
  const output = runTui([
    ['test-local', {key:'f2'}], ['Molette active', 'Test'], ['ligne-39', { raw: ['\x1b[<64;', '21;9M'] }],
    ['ligne-21', { raw: ['\x1b[<0;21;9M\x1b[<0;21;9m\x1b[<65;21;9M'] }],
    ['ligne-39', { raw: ['\x1b[5~'] }], ['ligne-09', { raw: ['\x1b[6~'] }],
    ['ligne-39', { raw: ['\x1b[1;5H'] }], ['ligne-00', { raw: ['\x1b[1;5F'] }],
    ['ligne-39', {key:'f2'}], ['Sélection native active', '/exit'],
  ], `
    globalThis.fetch = async () => Response.json({ choices: [{ message: {
      role: 'assistant', content: Array.from({ length: 40 }, (_, i) => 'ligne-' + String(i).padStart(2, '0')).join('\\n'),
    } }] });
  `, { baseUrl: 'http://localhost:11434/v1', model: 'test-local' });
  assert.match(output, /\x1b\[\?1006h\x1b\[\?1000h/);
  assert.match(output, /\x1b\[\?1000l\x1b\[\?1006l/);
  assert.doesNotMatch(output, /21;9[Mm]/);
});


test('défilement natif de Windows Terminal (1007) : molette convertie en flèches et historique Ctrl+flèches', () => {
  const output = runTui([
    ['test-local', 'Question-scroll'], ['ligne-39', { raw: ['\x1b[A'] }],
    ['ligne-21', { raw: ['\x1b[B'] }], ['ligne-39', { raw: ['\x1b[1;5A'] }],
    ['Question-scroll', { raw: ['\x1b[1;5B'] }], ['Prompt', '/exit'],
  ], `
    globalThis.fetch = async () => Response.json({ choices: [{ message: {
      role: 'assistant', content: Array.from({ length: 40 }, (_, i) => 'ligne-' + String(i).padStart(2, '0')).join('\\n'),
    } }] });
  `, { baseUrl:'http://localhost:11434/v1', model:'test-local' });
  assert.match(output, /\x1b\[\?1007h/);
  assert.doesNotMatch(output, /\x1b\[\?100[0236]h/);
});

test('la TUI conserve le point d’étape de la limite pour une continuation explicite, sans rejouer les appels', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-limit-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const options = { baseUrl:'http://localhost:11434/v1', model:'test-local', maxSteps:3,
    preferencesFile:path.join(dir,'preferences.json') };
  runTui([
    ['test-local','Audit début'], ['Dernières opérations consignées', '/exit'],
  ], `
    let n=0;
    globalThis.fetch=async(_, opts)=>{
      const b=JSON.parse(opts.body);
      if(++n===3){
        if(b.tools?.length) throw Error('Synthèse avec outils interdite');
        return Response.json({choices:[{message:{role:'assistant',content:'Étape validée, reste B.'}}]});
      }
      return Response.json({choices:[{message:{role:'assistant',tool_calls:[{type:'function',id:'r'+n,function:{
        name:'read_file',arguments:JSON.stringify({path:'README.md',start_line:n,end_line:n})}}]}}]});
    };
  `,options);
  const store=createConversations('.',options.preferencesFile);
  assert.equal(store.list().length,1);const [turn]=store.resume(store.list()[0].file);
  assert.equal(turn.prompt,'Audit début');assert.match(turn.answer,/Étape validée, reste B/);assert.match(turn.answer,/2 appels traités/);
  runTui([
    ['test-local','/resume'], ['Reprendre une conversation',''], ['Conversation reprise','Continue sans répéter'],
    ['Suite B finie','/exit'],
  ], `
    let n=0;
    globalThis.fetch=async(_,opts)=>{
      if(++n!==1)throw Error('Appel répété');
      const b=JSON.parse(opts.body);
      if(!b.messages.some(m=>m.role==='assistant'&&m.content?.includes('Étape validée, reste B')))throw Error('Point perdu');
      return Response.json({choices:[{message:{role:'assistant',content:'Suite B finie'}}]});
    };
  `,options);
  assert.equal(store.resume(store.list()[0].file).length,2);
});

test('/models restaure le compte et /model actualise la liste sans repasser par la connexion', () => {
  const output = runTui([
    ['Modèle non configuré', '/models'], ['gpt-test-1', ''], ['Modèle : gpt-test-1', '/model'],
    ['gpt-test-2', ''], ['Modèle : gpt-test-2', '/exit'],
  ], `
    import { ChatGPTOAuth } from './src/chatgpt-oauth.js';
    const restore = ChatGPTOAuth.prototype.restore;
    ChatGPTOAuth.prototype.restore = function(signal) {
      this.store = { load: async () => ({ access: 'test', refresh: 'test', clientId: 'test', expires: Date.now() + 60000 }) };
      return restore.call(this, signal);
    };
    ChatGPTOAuth.prototype.login = () => { throw new Error('Connexion interactive inattendue'); };
    let calls = 0;
    globalThis.fetch = async () => Response.json({ data: [{ id: 'gpt-test-' + ++calls }] });
  `);
  assert.doesNotMatch(output, /Nouvelle connexion ChatGPT|Clé API/);
});

test('/models filtre par nom avec des espaces et /thinking respecte les efforts du compte', () => {
  const output = runTui([
    ['Modèle non configuré', '/models gpt 6.3 astra'], ['› GPT-6.3-Astra', ''],
    ['Modèle : gpt-6.3-astra', '/thinking max'], ['Effort : max', '/thinking none'],
    ['Ce modèle ne propose pas cet effort.', '/exit'],
  ], `
    import { ChatGPTOAuth } from './src/chatgpt-oauth.js';
    ChatGPTOAuth.prototype.restore = async () => true;
    ChatGPTOAuth.prototype.getAccessToken = async () => 'test';
    globalThis.fetch = async () => Response.json({ models: [
      { slug: 'gpt-6.2-sol', visibility: 'list' },
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list',
        supported_reasoning_levels: [{ effort: 'max' }] },
    ] });
  `);
  assert.match(output, /Filtrer les modèles \(2\)/);
  assert.doesNotMatch(output, /gpt-6\.2-sol|liste locale/);
});

test('la TUI affiche la commande avant validation et renvoie la décision au modèle', () => {
  const output = runTui([
    ['test-local', 'Test'], ['Exécuter la commande', { key: 'n' }],
    ['Refus confirmé', 'Test suivant'], ['Exécuter la commande', { key: 'o' }],
    ['Exécution confirmée', '/exit'],
  ], `
    globalThis.fetch = async (_, { body }) => {
      const last = JSON.parse(body).messages.at(-1);
      let message;
      if (last.role === 'user') {
        message = { role: 'assistant', tool_calls: [{ type: 'function', id: 'tool', function: {
          name: 'run_command', arguments: JSON.stringify({ command: 'echo test-mica' }),
        } }] };
      } else {
        const result = JSON.parse(last.content);
        const content = result.error?.includes('refusée') ? 'Refus confirmé'
          : result.stdout?.trim() === 'test-mica' && result.exitCode === 0 ? 'Exécution confirmée' : 'Erreur';
        message = { role: 'assistant', content };
      }
      return Response.json({ choices: [{ message }] });
    };
  `, { baseUrl: 'http://localhost:11434/v1', model: 'test-local' });
  assert.match(output, /Commande proposée/);
  assert.match(output, /echo test-mica/);
  assert.match(output, /Commande · code 0/);
});

test('/permissions permet de changer de mode et montre la raison d’une alerte en Auto', () => {
  const output = runTui([
    ['test-local', '/permissions'], ['Permissions du projet', 'auto'],
    ['Permissions · Auto', 'Test'], ['Risque signalé par l’IA', { key: 'n' }],
    ['Refus respecté', '/permissions full'], ['Permissions · Full Access', '/permissions ask'],
    ['Permissions · Toujours demander', '/exit'],
  ], `
    globalThis.fetch = async (_, { body }) => {
      const { messages } = JSON.parse(body);
      if (!messages[0].content.includes('Auto (auto)')) throw Error('Mode incorrect');
      const last = messages.at(-1);
      const message = last.role === 'user' ? { role: 'assistant', tool_calls: [{
        type: 'function', id: 'tool', function: { name: 'run_command', arguments: JSON.stringify({
          command: 'echo exemple', dangerous: true, risk_reason: 'Effet incertain',
        }) },
      }] } : { role: 'assistant', content: JSON.parse(last.content).error ? 'Refus respecté' : 'Erreur' };
      return Response.json({ choices: [{ message }] });
    };
  `, { baseUrl: 'http://localhost:11434/v1', model: 'test-local' });
  assert.match(output, /Effet incertain/);
});

test('deux lancements conservent le modèle, l’effort et les permissions sans resélection', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { preferencesFile: path.join(dir, 'preferences.json') };
  const setup = `
    import { ChatGPTOAuth } from './src/chatgpt-oauth.js';
    ChatGPTOAuth.prototype.restore = async () => true;
    ChatGPTOAuth.prototype.getAccessToken = async () => 'secret-test';
    globalThis.fetch = async (_, { method, body }) => {
      if (method === 'GET') return Response.json({ models: [
        {slug: 'gpt-test'}, {slug: 'gpt-6.3-astra', visibility: 'list'},
      ] });
      const request = JSON.parse(body);
      if (request.model !== 'gpt-6.3-astra' || request.reasoning.effort !== 'max' ||
          !request.instructions.includes('Full Access (full)')) throw Error('Préférences incorrectes');
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Bien restauré' }] }] });
    };
  `;
  runTui([
    ['Modèle non configuré', '/models astra'], ['› GPT-6.3 Astra', ''],
    ['Modèle : gpt-6.3-astra', '/thinking max'], ['Effort : max', '/permissions full'],
    ['Permissions · Full Access', '/exit'],
  ], setup, options);
  assert.doesNotMatch(readFileSync(options.preferencesFile, 'utf8'), /secret-test|Bearer|access_token/);
  const output = runTui([
    ['Effort : max · gpt-6.3-astra', 'Bonjour'], ['Bien restauré', '/exit'],
  ], setup, options);
  assert.doesNotMatch(output, /Filtrer les modèles/);
  assert.match(output, /Full Access/);
  const manual = runTui([
    ['Toujours demander', '/models'], ['Filtrer les modèles', ''], ['Modèle : gpt-6.3-astra', '/exit'],
  ], setup, { ...options, permissions: 'ask' });
  assert.match(manual, /› • GPT-6.3 Astra/);
  const missing = runTui([
    ['Full Access', 'Bonjour'], ['Modèle enregistré indisponible', { key: 'escape' }],
    ['Bonjour', { key: 'c', ctrl: true }],
  ], setup.replace('gpt-6.3-astra', 'gpt-autre'), options);
  assert.doesNotMatch(missing, /Bien restauré/);
});

test('les permissions sont locales au projet et les réglages API restent séparés de ChatGPT', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-preferences-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'preferences.json');
  const prefs = createPreferences(dir, file);
  const api = { mode: 'api', provider: 'openai', baseUrl: 'https://test.invalid/api/v1' };
  prefs.setProfile({ ...api, model: 'local', effort: 'low', key: 'secret-key' });
  prefs.setProfile({ mode: 'account', model: 'gpt-test', effort: 'high', client: { token: 'secret-token' } });
  prefs.setPermissions('full');
  const other = createPreferences('.', file);
  assert.equal(other.permissions(), 'ask');
  assert.equal(createPreferences(dir, file).permissions(), 'full');
  assert.deepEqual(other.profile({ ...api, baseUrl: api.baseUrl + '/' }), { model: 'local', effort: 'low' });
  assert.deepEqual(other.profile({ mode: 'account' }), { model: 'gpt-test', effort: 'high' });
  assert.deepEqual(other.profile({ ...api, provider: 'claude' }), { model: '', effort: '' });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /secret|test\.invalid/);
});

test('/resume restaure le contexte avant la connexion ChatGPT et prolonge le bon fil', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { preferencesFile: path.join(dir, 'preferences.json') };
  const setup = `
    import { ChatGPTOAuth } from './src/chatgpt-oauth.js';
    ChatGPTOAuth.prototype.restore = async () => true;
    ChatGPTOAuth.prototype.getAccessToken = async () => 'test';
    globalThis.fetch = async (_, { method, body }) => {
      if (method === 'GET') return Response.json({ models: [{ slug: 'gpt-test', visibility: 'list' }] });
      const { input } = JSON.parse(body);
      const message = input.map(item => item.role + '=' + item.content).join('|');
      const text = {
        'user=Projet Orion': 'Bonjour Orion',
        'user=Autre sujet': 'Autre réponse',
        'user=Projet Orion|assistant=Bonjour Orion|user=Et ensuite ?': 'Suite Orion',
      }[message] || 'Contexte incorrect';
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
    };
  `;
  runTui([
    ['Modèle non configuré', '/resume'], ['Aucune conversation enregistrée', 'Projet Orion'],
    ['› gpt-test', ''], ['Bonjour Orion', '/clear'], ['Nouvelle conversation', 'Autre sujet'],
    ['Autre réponse', '/exit'],
  ], setup, options);
  const output = runTui([
    ['gpt-test', '/resume orion'], ['Reprendre une conversation', ''],
    ['Conversation reprise', 'Et ensuite ?'], ['Suite Orion', '/exit'],
  ], setup, options);
  assert.match(output, /Bonjour Orion/);
  assert.doesNotMatch(output, /Autre sujet|Contexte incorrect/);
  const store = createConversations('.', options.preferencesFile);
  const saved = store.list();
  assert.equal(saved.length, 2);
  assert.match(saved[0].label, /Projet Orion/);
  assert.deepEqual(store.resume(saved[0].file).at(-1), { prompt: 'Et ensuite ?', answer: 'Suite Orion' });
});

test('/models respecte le serveur API configuré et recharge son catalogue', () => {
  runTui([
    ['Modèle non configuré', '/models'], ['local-1', ''], ['Modèle : local-1', '/models'],
    ['local-2', ''], ['Modèle : local-2', '/exit'],
  ], `
    let calls = 0;
    globalThis.fetch = async (url, { headers }) => {
      if (url.href !== 'http://localhost:11434/v1/models' || headers.Authorization) throw new Error('Serveur incorrect');
      return Response.json({ data: [{ id: 'local-' + ++calls }] });
    };
  `, { baseUrl: 'http://localhost:11434/v1' });
});

test('contexte : capacité explicite du modèle, cache sans doublons, aucun cumul', () => {
  assert.equal(apiModel({ id: 'm', context_length: 128000 }, 'openai').contextWindow, 128000);
  assert.equal(chatGPTModels({ models: [{ slug: 'm', context_window: 200000 }] })[0].contextWindow, 200000);
  for (const context_window of [-1, 0, '128000', 1.5, undefined]) {
    assert.equal(apiModel({ id: 'm-128k', context_window, max_output_tokens: 8192 }, 'claude').contextWindow, undefined);
  }
  assert.equal(measuredInput({ input_tokens: 100, input_tokens_details: { cached_tokens: 30 }, output_tokens: 18 }), 100);
  assert.equal(measuredInput({ prompt_tokens: 12, completion_tokens: 4000 }), 12);
  assert.equal(measuredInput({ input_tokens: 12, cache_read_input_tokens: 15, cache_creation_input_tokens: 3 }), 30);
  assert.equal(measuredInput({ input_tokens: 0 }), 0);
  assert.equal(measuredInput({ total_tokens: 9999 }), undefined);
});

test('contexte : brouillon, outils et nouvelle requête inclus, aucun historique de facturation', async () => {
  const b = agentContext([], 'ask', false);
  const bytes = contextBytes(b.messages, b.availableTools);
  const prompt = 'résumé "漢字"\n'.repeat(4);
  const steps = [];
  let i = 0;
  await runAgent({ prompt, execute: async () => ({ text: 'outil'.repeat(1000) }),
    onRequestContext(messages, tools) { steps.push(estimateTokens(contextBytes(messages, tools))); },
    complete: async () => ++i === 1 ? { role: 'assistant', tool_calls: [
      { id: 'tool', type: 'function', function: { name: 'read_file', arguments: '{"path":"fixture"}' } },
    ] } : { role: 'assistant', content: 'ok' } });
  assert.equal(steps[0], estimateTokens(bytes, prompt));
  assert.ok(steps[1] > steps[0] + 900);
  const plan = agentContext([], 'ask', true), compact = agentContext([], 'ask', false, true);
  assert.ok(contextBytes(plan.messages, plan.availableTools) < bytes);
  assert.ok(contextBytes(compact.messages, compact.availableTools) < bytes);
});

test('contexte : dernière ligne alignée à droite en ANSI, même sous la saisie multiligne', () => {
  const context = { tokens: 12400, limit: 128000, last: 10200 };
  for (const width of [80, 31, 20, 10]) {
    const frame = layout(width, 10, { ...view, input: 'a\nb', caret: 3, context });
    const text = contextFooter(context, width - 1);
    assert.ok(text && text.includes('~'));
    assert.equal(frame.rows.at(-1), text.padStart(width - 1) + ' ');
    assert.ok(frame.styledRows.at(-1).includes(text));
    assert.equal(frame.cursor.y, 8);
  }
  assert.equal(contextFooter(context, 79), 'Contexte ~12.4k/128k · 10% · dernier envoi 10.2k');
  assert.equal(contextFooter({ tokens: 200, last: 0 }, 79), 'Contexte ~200/? · dernier envoi 0');
});

test('contexte : vrai pied de page, génération, compactage, reprise, changement de modèle et /usage', () => {
  const question = 'Question synthétique', answer = 'x'.repeat(4000), summary = 'Synthèse';
  function footer(history, limit, last) {
    const { messages, availableTools } = agentContext(history, 'ask', false, false, leaderProfile);
    return contextFooter({ tokens: estimateTokens(contextBytes(messages, availableTools)), limit, last }, 79);
  }
  const empty = footer([], 128000), full = footer([{ role: 'user', content: question }, { role: 'assistant', content: answer }], 128000, 12406);
  const resumed = footer([{ role: 'user', content: 'Résumé des échanges précédents :\n' + summary }], 128000);
  const output = runTui([
    [footer([], undefined), '/models'], ['fixture-a', ''], [empty, question], [full, '/usage'],
    ['Mica Code  /  Consommation', { key: 'q' }], [full, '/compact'], [resumed, '/new'],
    ['Nouvelle conversation', '/resume'], ['Reprendre une conversation', ''], ['Conversation reprise', '/models fixture-b'],
    ['fixture-b', ''], ['Modèle : fixture-b', '/exit'],
  ], `
    globalThis.fetch = async (url, { method, body }) => {
      if(method === 'GET') return Response.json({ data: [{ id: 'fixture-a', context_length: 128000 }, { id: 'fixture-b' }] });
      const { tools } = JSON.parse(body);
      return Response.json({ choices: [{ message: { role: 'assistant', content: tools?.length ? 'x'.repeat(4000) : 'Synthèse' } }],
        usage: { prompt_tokens: tools?.length ? 12406 : 8400, completion_tokens: 7 } });
    };`, { baseUrl: 'http://localhost:11434/v1' });
  assert.match(output, /12 413 tokens mesurés/);
  const finalScreen = output.slice(output.lastIndexOf('Modèle : fixture-b'));
  assert.ok(finalScreen.includes(resumed.replace(/\/128k · \d+%/, '/?')));
  assert.doesNotMatch(finalScreen, /dernier envoi|128k/);
});

test('/agents connecte Claude sans remplacer le leader, suit un appel en vol et annule puis impute chaque appel', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mica-agents-tui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { baseUrl: 'http://localhost:11434/v1', model: 'chef-fixture', preferencesFile: path.join(dir,'prefs.json') };
  const output = runTui([
    ['chef-fixture','/agents'],['Mica Code  /  Sous-agents',{key:'a'}],
    ['Autoriser pour les missions','Claude'],['URL API',''],['Clé API (masquée)','api-fixture'],
    ['claude-fixture',''],['[Fournisseurs]',{key:'q'}],
    ['chef-fixture','demande du leader'],['Sous-agent a1 · en cours',{key:'g',ctrl:true}],
    ['Mica Code  /  Sous-agents',{key:'x'}],['Arrêter a1',{key:'o'}],
    ['a1 · annulé',{key:'q'}],['Annulation reçue par le leader','/usage'],
    ['Mica Code  /  Consommation',{key:'tab'}],['API Claude / claude-fixture',{key:'q'}],
    ['Annulation reçue par le leader','/exit'],
  ], `
    globalThis.fetch=async(url,{method,headers,body,signal})=>{
      if(method==='GET') return Response.json({data:[{id:'claude-fixture'}]});
      if(url.hostname==='api.anthropic.com') {
        if(headers['x-api-key']!=='api-fixture') throw Error('Mauvais transport');
        await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
      }
      const b=JSON.parse(body), c=(name,args)=>({type:'function',id:name,function:{name,arguments:JSON.stringify(args)}});
      const n=b.messages.length;
      const message=n===2?{tool_calls:[c('agent_spawn',{task:'Revue annulation',provider:'claude'})]}:
        n===4?{tool_calls:[c('agent_manage',{action:'wait'})]}:
        {content:b.messages.at(-1).content.includes('cancelled')?'Annulation reçue par le leader':'mauvaise fin'};
      return Response.json({choices:[{message:{role:'assistant',...message}}],usage:{prompt_tokens:2,completion_tokens:1}});
    };`, options);
  assert.doesNotMatch(output,/api-fixture/);
  const bins=createConversations('.',options.preferencesFile).usageSnapshot().bins;
  assert.equal(bins.find(b=>b.model==='chef-fixture').calls,3);
  assert.equal(bins.find(b=>b.model==='claude-fixture').missing,1);
});

test('le terminal reconnaît le refus de quota sur GPT-6 Luna et ne relance pas le prompt', () => {
  const output = runTui([
    ['Modèle non configuré', '/models luna'], ['GPT-6 Luna', ''],
    ['Modèle : gpt-6-luna', 'OK'], ['Limite d’utilisation de ChatGPT atteinte', '/exit'],
  ], `
    import { ChatGPTOAuth } from './src/chatgpt-oauth.js';
    ChatGPTOAuth.prototype.restore = async () => true;
    ChatGPTOAuth.prototype.getAccessToken = async () => 'test';
    let generated = 0;
    globalThis.fetch = async (_, { method, body }) => {
      if (method === 'GET') return Response.json({ models: [{ slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'list' }] });
      if (++generated > 1 || JSON.parse(body).model !== 'gpt-6-luna') throw Error('Appel inattendu');
      const event = { type: 'error', code: 'subscription_sharing_usage_limit_exceeded' };
      return new Response('data: ' + JSON.stringify(event) + '\\n\\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    process.on('exit', () => { if (generated !== 1) process.exitCode = 4; });
  `);
  assert.match(output, /chatgpt\.com\/settings\/usage/);
  assert.doesNotMatch(output, /interrompu la réponse avant la fin|Connexion annulée/);
});
