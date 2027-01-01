import { createClient } from './agent.js';
import { apiModel } from './model-catalog.js';
import { tools } from './workspace.js';

export const providerDefaults = { openai: 'https://api.openai.com/v1', claude: 'https://api.anthropic.com/v1' };

function apiUrl(baseUrl, resource, apiKey) {
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('URL API invalide.');
  }
  if (apiKey && url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('HTTPS est requis pour envoyer une clé à un serveur distant.');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${resource}`;
  return url;
}

function headers(provider, key) {
  return provider === 'claude' ? { 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key }) }
    : key ? { Authorization: `Bearer ${key}` } : {};
}

async function request(config, resource, { signal, body, requestFetch = fetch, cursor } = {}) {
  const url = apiUrl(config.baseUrl, resource, config.key);
  if (cursor) url.searchParams.set('after_id', cursor);
  const timeout = AbortSignal.timeout(90_000);
  const response = await requestFetch(url, {
    method: body ? 'POST' : 'GET', headers: { ...headers(config.provider, config.key), ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error',
  });
  if (!response.ok) {
    const error = new Error(`L’API ${config.provider === 'claude' ? 'Claude' : 'OpenAI'} a répondu HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return response;
}

export async function listApiModels(config, signal, requestFetch) {
  const models = new Map();
  let cursor;
  for (let page = 0; page < 8; page++) {
    const response = await request(config, 'models', { signal, cursor, requestFetch });
    const body = await response.json();
    if (!Array.isArray(body.data)) throw new Error('Le fournisseur ne renvoie pas de catalogue de modèles.');
    for (const item of body.data) {
      const model = apiModel(item, config.provider);
      if (model) models.set(model.id, model);
    }
    if (config.provider !== 'claude' || !body.has_more || !body.last_id || body.last_id === cursor) break;
    cursor = body.last_id;
  }
  return [...models.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function anthropicMessages(messages) {
  const chat = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content };
      const last = chat.at(-1);
      if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(block);
      else chat.push({ role: 'user', content: [block] });
    } else if (message.role === 'assistant' && message.tool_calls?.length) {
      const content = message.content ? [{ type: 'text', text: message.content }] : [];
      for (const call of message.tool_calls) {
        content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) });
      }
      chat.push({ role: 'assistant', content });
    } else chat.push({ role: message.role, content: message.content });
  }
  return chat;
}

async function claudeMessage(response, onText, reportUsage) {
  let usage;
  let blocks;
  let reason;
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    const body = await response.json();
    usage = body.usage;
    blocks = body.content;
    reason = body.stop_reason;
  } else {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    blocks = [];
    let pending = '';
    let stopped = false;
    function event(frame) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) return;
      const item = JSON.parse(data);
      if (item.message?.usage || item.usage) usage = { ...usage, ...item.message?.usage, ...item.usage };
      if (item.type === 'error') throw new Error('Claude a interrompu le flux.');
      if (item.type === 'content_block_start') {
        blocks[item.index] = { ...item.content_block };
        if (item.content_block.type === 'text' && item.content_block.text) onText?.(item.content_block.text);
      }
      if (item.type === 'content_block_delta' && blocks[item.index]) {
        const block = blocks[item.index];
        if (item.delta.type === 'text_delta') { block.text += item.delta.text; onText?.(item.delta.text); }
        if (item.delta.type === 'input_json_delta') block.json = (block.json || '') + item.delta.partial_json;
      }
      if (item.type === 'message_delta') reason = item.delta?.stop_reason;
      if (item.type === 'message_stop') stopped = true;
    }
    try {
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += value;
        let match;
        while ((match = /\r?\n\r?\n/.exec(pending))) {
          event(pending.slice(0, match.index));
          pending = pending.slice(match.index + match[0].length);
        }
      }
      if (!stopped && pending.trim()) event(pending);
      if (!stopped) throw new Error('Flux Claude interrompu avant la fin.');
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  reportUsage?.(usage);
  if (!Array.isArray(blocks) || !['end_turn', 'stop_sequence', 'tool_use'].includes(reason)) {
    throw new Error('Claude a terminé la réponse avant la fin.');
  }
  const calls = blocks.filter(block => block.type === 'tool_use').map(block => ({
    id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.json ? JSON.parse(block.json) : block.input) },
  }));
  return { role: 'assistant', content: blocks.filter(block => block.type === 'text').map(block => block.text).join(''),
    ...(calls.length && { tool_calls: calls }) };
}

export function createApiClient(config) {
  if (config.provider !== 'claude') return createClient({ baseUrl: config.baseUrl, apiKey: config.key, model: config.model, reasoningEffort: config.effort });
  return async (messages, { signal, onText, reportUsage, availableTools = tools } = {}) => {
    const response = await request(config, 'messages', { signal, body: {
      model: config.model, max_tokens: 4096, stream: Boolean(onText), system: messages[0]?.content,
      messages: anthropicMessages(messages), tools: availableTools.map(({ function: tool }) => ({
        name: tool.name, description: tool.description, input_schema: tool.parameters,
      })),
    } });
    return claudeMessage(response, onText, reportUsage);
  };
}

export function validateApiUrl(baseUrl, key = '') { apiUrl(baseUrl, 'models', key); }
