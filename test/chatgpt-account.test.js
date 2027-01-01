import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAccountStore } from '../src/account-store.js';
import { ChatGPTAccount } from '../src/chatgpt-account.js';
import { ChatGPTOAuth } from '../src/chatgpt-oauth.js';

test('Mica valide le retour OAuth et sert sa page sans passer par Pi', async () => {
  const signal = AbortSignal.timeout(10_000);
  let page;
  let challenge;
  let saved;
  const store = { load: async () => saved, save: async value => { saved = value; } };
  const oauth = new ChatGPTOAuth({ getDeviceId: randomUUID, store,
    launchBrowser(value) {
      const url = new URL(value);
      assert.equal(url.origin, 'https://auth.openai.com');
      assert.equal(url.searchParams.get('agent_name_hint'), 'Mica');
      challenge = url.searchParams.get('code_challenge');
      const redirect = new URL(url.searchParams.get('redirect_uri'));
      redirect.search = new URLSearchParams({ client_id: 'client-test', code: 'code-test', state: 'incorrect' });
      page = (async () => {
        const invalid = await fetch(redirect, { signal });
        assert.equal(invalid.status, 400);
        await invalid.text();
        redirect.searchParams.set('state', url.searchParams.get('state'));
        const response = await fetch(redirect, { signal });
        assert.equal(response.status, 200);
        return response.text();
      })();
      return page.then(() => {});
    },
    async request(url, options) {
      assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body.get('client_id'), 'client-test');
      assert.equal(options.body.get('code'), 'code-test');
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), challenge);
      return Response.json({ access_token: 'accès-test', refresh_token: 'renouvellement-test',
        expires_in: 3600, scope: 'chatgpt.tokens.use.direct' });
    },
  });
  await oauth.login(signal, { onStatus() {}, promptRedirect: signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  assert.match(await page, /<h1>Connexion reçue<\/h1><p>Tu peux fermer cet onglet\.<\/p>/);
  assert.equal(await oauth.getAccessToken(signal), 'accès-test');
  const restored = new ChatGPTOAuth({ store, launchBrowser() { assert.fail('Le compte enregistré doit être restauré sans navigateur.'); } });
  await restored.login(signal, {});
  assert.equal(await restored.getAccessToken(signal), 'accès-test');
});

test('restauration silencieuse : pas de navigateur et renouvellement de la session expirée', async () => {
  const signal = AbortSignal.timeout(3000);
  let saved;
  const oauth = new ChatGPTOAuth({
    store: { load: async () => saved, save: async value => { saved = value; } },
    launchBrowser() { assert.fail('Pas de connexion interactive'); },
    async request(_, { body }) {
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('refresh_token'), 'ancien');
      return Response.json({ access_token: 'nouveau', refresh_token: 'suite', expires_in: 3600,
        scope: 'chatgpt.tokens.use.direct' });
    },
  });
  assert.equal(await oauth.restore(signal), false);
  saved = { access: 'expiré', refresh: 'ancien', clientId: 'test', expires: 0 };
  assert.equal(await oauth.restore(signal), true);
  assert.equal(saved.refresh, 'suite');
  assert.equal(await oauth.getAccessToken(signal), 'nouveau');
});

test('annuler un sous-agent pendant un refresh partagé ne déconnecte pas un autre appel', async () => {
  const stored={access:'a',refresh:'r',clientId:'client',expires:Date.now()+60000};
  const gate=Promise.withResolvers(); let refreshes=0;
  const oauth=new ChatGPTOAuth({store:{load:async()=>stored,save:async()=>{}},request:async(_,{signal})=>{
    refreshes++; await gate.promise; signal.throwIfAborted();
    return Response.json({access_token:'nouveau',refresh_token:'après',expires_in:3600,scope:'chatgpt.tokens.use.direct'});
  }});
  const cancel=new AbortController(), sibling=AbortSignal.timeout(3000);
  assert.equal(await oauth.restore(sibling),true);
  stored.expires=0;
  const first=oauth.getAccessToken(cancel.signal), other=oauth.getAccessToken(sibling);
  cancel.abort(); await assert.rejects(first,{name:'AbortError'});
  gate.resolve(); assert.equal(await other,'nouveau'); assert.equal(refreshes,1);
});

test('le catalogue du compte conserve l’ordre et envoie le slug et l’effort sélectionnés à Responses', async () => {
  const signal = AbortSignal.timeout(3000);
  const client = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'test' }, async request(url, options) {
    if (options.method === 'GET') return Response.json({ models: [
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list',
        supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(effort => ({ effort })) },
      { slug: 'gpt-hidden', visibility: 'hide' },
      { slug: 'gpt-6.3-astra', display_name: 'Doublon', visibility: 'list' },
      { slug: 'autre-modele', display_name: 'Autre', visibility: 'list', supported_reasoning_levels: [] },
      null, { slug: 'invalide\n', visibility: 'list' },
    ] });
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'gpt-6.3-astra');
    assert.deepEqual(body.reasoning, { effort: 'max' });
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] });
  } });
  const models = await client.listModels(signal);
  assert.equal(client.catalogSource, 'online');
  assert.deepEqual(models, [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'autre-modele', name: 'Autre', efforts: [] },
  ]);
  const job = { model: models[0].id, prompt: 'Salut', signal };
  await assert.rejects(client.run({ ...job, effort: 'none' }), /effort/);
  assert.equal(await client.run({ ...job, effort: 'max' }), 'OK');
});

test('un rafraîchissement met à jour les efforts et ne rajoute pas les modèles absents ou masqués', async () => {
  const signal = AbortSignal.timeout(3000);
  const model = { slug: 'gpt-6.3-astra', visibility: 'list' };
  const client = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'test' },
    request: async () => Response.json({ models: [model] }) });
  assert.equal((await client.listModels(signal)).length, 1);
  model.supported_reasoning_levels = [{ effort: 'high' }];
  assert.deepEqual((await client.listModels(signal))[0].efforts, ['high']);
  await assert.rejects(client.run({ model: model.slug, effort: 'max', prompt: 'Salut', signal }), /effort/);
  model.visibility = 'hide';
  assert.deepEqual(await client.listModels(signal), []);
  assert.equal(client.usingFallback, false);
});

test('le catalogue ChatGPT distant fournit des modèles utilisables et reste disponible hors ligne', async () => {
  const signal = AbortSignal.timeout(3000);
  const requests = [];
  const client = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'test' }, async request(url, options) {
    requests.push({ url: String(url), options });
    if (options.method === 'POST') return Response.json({ output: [
      { type: 'message', content: [{ type: 'output_text', text: 'OK' }] },
    ] });
    if (requests.length > 1) return new Response(null, { status: 403 });
    return Response.json({ data: [{ id: 'gpt-test' }, { id: 'gpt-image-1' }, { id: 'gpt-test' }] });
  } });
  const models = await client.listModels(signal);
  assert.deepEqual(models.map(item => item.id), ['gpt-test']);
  assert.equal(requests[0].url, 'https://api.openai.com/v1/models');
  assert.equal(requests[0].options.method, 'GET');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(client.usingFallback, false);
  assert.deepEqual(await client.listModels(signal), models);
  assert.equal(client.usingFallback, true);
  assert.equal(client.catalogSource, 'cache');
  assert.equal(await client.run({ model: 'gpt-test', prompt: 'Salut', signal }), 'OK');
  assert.equal(JSON.parse(requests[2].options.body).model, 'gpt-test');
  await assert.rejects(client.listModels(AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(requests.length, 3);
});

test('un refus du seul catalogue ne bloque pas le compte, une erreur OAuth reste visible', async () => {
  const signal = AbortSignal.timeout(3000);
  const oauth = { getAccessToken: async () => 'test' };
  const client = new ChatGPTAccount({ oauth, request: async () => new Response(null, { status: 401 }) });
  const models = await client.listModels(signal);
  assert.ok(models.some(item => item.id === 'gpt-5.4'));
  assert.ok(models.some(item => item.id === 'gpt-6.3-astra'));
  assert.equal(client.catalogSource, 'local');
  assert.equal(client.usingFallback, true);
  oauth.getAccessToken = async () => { throw new Error('Session expirée'); };
  await assert.rejects(client.listModels(signal), /Session expirée/);
});

test('le client ChatGPT utilise seulement les outils Mica et renvoie leur résultat au modèle', async () => {
  const model = 'gpt-5.4';
  const reasoning = { type: 'reasoning', id: 'rs_test', encrypted_content: 'contenu-test' };
  const call = { type: 'function_call', id: 'fc_test', call_id: 'call_1', name: 'read_file', arguments: '{"path":"test.txt"}' };
  const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Lu.' }] };
  const requests = [];
  const text = [];
  const client = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'accès-test' }, async request(url, options) {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.Authorization, 'Bearer accès-test');
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.equal(body.model, model);
    assert.equal(body.store, false);
    assert.deepEqual(body.include, ['reasoning.encrypted_content']);
    requests.push(body);
    const first = requests.length === 1;
    const events = [
      ...(!first ? [{ type: 'response.output_text.delta', delta: 'Lu.' }] : []),
      { type: 'response.completed', response: { output: first ? [reasoning, call] : [message] } },
    ];
    const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''));
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    } }), { headers: { 'content-type': 'application/octet-stream' } });
  } });
  const answer = await client.run({ model, prompt: 'Lis test.txt', signal: new AbortController().signal,
    onText: chunk => text.push(chunk), async execute(name, args) {
      assert.equal(name, 'read_file');
      assert.deepEqual(args, { path: 'test.txt' });
      return { content: 'vérifié' };
    },
  });
  assert.equal(answer, 'Lu.');
  assert.deepEqual(text, ['Lu.']);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].tools.map(tool => tool.name).sort(), ['edit_file', 'glob', 'read_directory', 'read_file', 'run_command', 'search_files', 'write_file']);
  assert.deepEqual(requests[1].input.slice(1), [reasoning, call,
    { type: 'function_call_output', call_id: 'call_1', output: '{"content":"vérifié"}' },
  ]);
});

test('la réponse JSON remplace le SSE sans perdre le texte', async () => {
  const client = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'accès-test' }, request: async () =>
    Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Salut.' }] }] }),
  });
  assert.equal(await client.run({ model: 'gpt-5.4', prompt: 'Salut' }), 'Salut.');
});

test('une page HTML donne un diagnostic sans afficher son contenu', async () => {
  const client = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'accès-test' }, request: async () =>
    new Response('<html>contenu privé</html>', { headers: { 'content-type': 'text/html' } }),
  });
  await assert.rejects(client.run({ model: 'gpt-5.4', prompt: 'Salut' }), /page web.*HTTP 200, text\/html/);
});

test('le compte Windows est enregistré et relu via DPAPI', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mica-account-'));
  try {
    const file = path.join(directory, 'Mica', 'accounts.json');
    const credential = { access: 'fake-access-token', refresh: 'fake-refresh-token', clientId: 'test', expires: 42 };
    await createAccountStore({ file }).save(credential);
    assert.doesNotMatch(await readFile(file, 'utf8'), /fake-(access|refresh)-token/);
    assert.deepEqual(await createAccountStore({ file }).load(), credential);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
