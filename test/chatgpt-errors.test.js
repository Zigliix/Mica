import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatGPTAccount } from '../src/chatgpt-account.js';

const item = { type: 'message', content: [{ type: 'output_text', text: 'été' }] };
const sensitive = 'DO_NOT_ECHO_PRIVATE_DIAGNOSTIC';
const quota = 'subscription_sharing_usage_limit_exceeded';
function sse(events) {
  const text = events.map(e => 'data: ' + (typeof e === 'string' ? e : JSON.stringify(e)) + '\r\n\r\n').join('');
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(c) {
    for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3));
    c.close();
  } }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}
function run(response, extra = {}) {
  const account = new ChatGPTAccount({ oauth: { getAccessToken: async () => 'test' }, request: async () => response });
  return account.run({ model: 'gpt-5.4', prompt: 'OK', maxSteps: 1, signal: new AbortController().signal, ...extra });
}
function matches(...patterns) {
  return error => {
    for (const pattern of patterns) assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /DO_NOT_ECHO_PRIVATE_DIAGNOSTIC/);
    return true;
  };
}

test('quota après HTTP 200 : le premier événement error conserve la cause sans nouvelle génération', async () => {
  const err = { code: quota, message: sensitive };
  const failed = { type: 'response.failed', response: { status: 'failed', error: err } };
  let attempts = 0, delivered = 0;
  await assert.rejects(run(sse([{ type: 'error', ...err }, failed]), {
    onRequestContext: () => attempts++, onMessage: () => delivered++,
  }), matches(/limite/i, /subscription_sharing_usage_limit_exceeded/, /chatgpt\.com\/settings\/usage/));
  assert.equal(attempts, 1);
  assert.equal(delivered, 0);
});

test('response.failed après du texte et un item.done ne valide pas une réponse partielle', async () => {
  const chunks = [], delivered = [], usages = [];
  const usage = { input_tokens: 15, output_tokens: 2 };
  await assert.rejects(run(sse([{ type: 'response.output_text.delta', delta: 'été' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_unavailable', message: sensitive }, usage } },
  ]), { onText: s => chunks.push(s), onMessage: s => delivered.push(s), onUsage: x => usages.push(x) }),
  matches(/subscription_sharing_usage_unavailable/, /réessaie plus tard/i));
  assert.deepEqual(chunks, ['été']);
  assert.deepEqual(delivered, []);
  assert.deepEqual(usages, [usage]);
});

test('response.incomplete expose la raison, avec ou sans SSE', async () => {
  const response = { status: 'incomplete', output: [item], incomplete_details: { reason: 'max_output_tokens' } };
  for (const r of [sse([{ type: 'response.incomplete', response }]), Response.json(response)]) {
    await assert.rejects(run(r), matches(/incomplète/i, /max_output_tokens/));
  }
});

test('limite aussi identifiée en HTTP 429, erreur opaque en HTTP 503 sans fausse reconnexion', async () => {
  await assert.rejects(run(Response.json({ error: { code: quota, message: sensitive } }, { status: 429 })),
    matches(/HTTP 429/i, /subscription_sharing_usage_limit_exceeded/));
  await assert.rejects(run(new Response(sensitive, { status: 503 })), e => {
    matches(/HTTP 503/, /réessaie plus tard/i)(e);
    assert.doesNotMatch(e.message, /connect/);
    return true;
  });
});

test('erreur sans code ou code invalide : pas de texte externe, pas de faux succès', async () => {
  for (const error of [{ message: sensitive }, { code: '<invalid> '+sensitive, message: sensitive }]) {
    await assert.rejects(run(sse([{ type: 'error', error }])), matches(/erreur/i));
  }
});

test('annulation distante, fin du transport et DONE seul ne sont pas response.completed', async () => {
  await assert.rejects(run(sse([{ type: 'response.cancelled', response: { status: 'cancelled' } }])), matches(/annulée/i));
  for (const events of [[{ type: 'response.output_item.done', item }], ['[DONE]']]) {
    await assert.rejects(run(sse(events)), matches(/flux.*interrompu/i));
  }
});

test('response.completed morcelé reste le seul succès SSE et conserve texte et usage', async () => {
  const usage = { input_tokens: 7, output_tokens: 1 }, usages = [], chunks = [];
  const result = await run(sse([{ type: 'response.output_text.delta', delta: 'été' },
    { type: 'response.output_text.done', text: 'été' }, { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { output: [item], status: 'completed', usage } }, '[DONE]']),
    { onText: s => chunks.push(s), onUsage: x => usages.push(x) });
  assert.equal(result, 'été'); assert.deepEqual(chunks, ['été']); assert.deepEqual(usages, [usage]);
});
