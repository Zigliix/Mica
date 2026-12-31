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
  assert.deepEqual(requests[0].tools.map(tool => tool.name).sort(), ['list_files', 'read_file', 'write_file']);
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
