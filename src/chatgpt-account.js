import { runAgent } from './agent.js';
import { ChatGPTOAuth } from './chatgpt-oauth.js';
import { tools } from './workspace.js';

const endpoint = 'https://api.openai.com/v1/responses';
const modelTools = tools.map(tool => ({ type: 'function', ...tool.function, strict: false }));
const standardEfforts = ['none', 'low', 'medium', 'high', 'xhigh'];
const catalog = [
  { id: 'gpt-5.5', name: 'GPT-5.5', efforts: standardEfforts },
  { id: 'gpt-5.4', name: 'GPT-5.4', efforts: standardEfforts },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', efforts: standardEfforts },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', efforts: standardEfforts },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: standardEfforts.slice(1) },
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', efforts: standardEfforts.slice(1) },
];

function responseOutput(payload, describe) {
  if (payload?.error || ['failed', 'incomplete', 'cancelled'].includes(payload?.status)) {
    const code = payload.error?.code;
    throw new Error(`ChatGPT n’a pas terminé la réponse${typeof code === 'string' && /^[a-z0-9_]{1,60}$/i.test(code) ? ` (${code})` : ''}.`);
  }
  if (!Array.isArray(payload?.output)) throw new Error(`Réponse ChatGPT inattendue (${describe}).`);
  return payload.output;
}

async function readResponse(response, onText) {
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const describe = `HTTP ${response.status}, ${mediaType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mediaType) ? mediaType : 'format inconnu'}`;
  if (!response.body) throw new Error(`Réponse ChatGPT vide (${describe}).`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let format;
  function consume(frame) {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    const event = JSON.parse(data);
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') onText?.(event.delta);
    if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) {
      throw new Error('ChatGPT a interrompu la réponse avant la fin.');
    }
    if (event.type === 'response.completed') return responseOutput(event.response, describe);
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      if (pending.length > 10 * 1024 * 1024) throw new Error(`Réponse ChatGPT trop volumineuse (${describe}).`);
      if (!format) {
        const first = pending.trimStart()[0];
        if (!first) continue;
        if (first === '<') throw new Error(`ChatGPT a renvoyé une page web au lieu d’une réponse API (${describe}).`);
        format = first === '{' || first === '[' ? 'json' : 'stream';
      }
      if (format === 'json') continue;
      let separator;
      while ((separator = /\r?\n\r?\n/.exec(pending))) {
        const output = consume(pending.slice(0, separator.index));
        if (output) return output;
        pending = pending.slice(separator.index + separator[0].length);
      }
    }
    if (format === 'json') {
      let payload;
      try { payload = JSON.parse(pending); }
      catch { throw new Error(`Réponse JSON ChatGPT invalide (${describe}).`); }
      return responseOutput(payload, describe);
    }
    const output = consume(pending);
    if (output) return output;
    throw new Error(`Flux ChatGPT interrompu ou vide (${describe}).`);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class ChatGPTAccount {
  constructor({ oauth = new ChatGPTOAuth(), request = fetch } = {}) {
    this.oauth = oauth;
    this.request = request;
  }
  login(signal, interaction) {
    return this.oauth.login(signal, interaction);
  }
  async listModels(signal) {
    signal.throwIfAborted();
    return catalog;
  }
  async run({ model, effort, ...job }) {
    const selected = catalog.find(item => item.id === model);
    if (!selected) throw new Error('Modèle ChatGPT introuvable.');
    if (effort && !selected.efforts.includes(effort)) throw new Error('Ce modèle ne propose pas cet effort.');
    const assistantTurns = new Map();
    return runAgent({ ...job, complete: async ([system, ...messages], { signal, onText }) => {
      const input = messages.flatMap((message, index) => {
        if (message.role === 'assistant' && assistantTurns.has(index)) return assistantTurns.get(index);
        if (message.role === 'tool') return [{
          type: 'function_call_output', call_id: message.tool_call_id, output: message.content,
        }];
        return [{ role: message.role, content: message.content }];
      });
      const token = await this.oauth.getAccessToken(signal);
      const timeout = AbortSignal.timeout(90_000);
      const response = await this.request(endpoint, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
        body: JSON.stringify({ model, instructions: system.content, input, tools: modelTools, store: false, stream: true,
          include: ['reasoning.encrypted_content'], ...(effort && { reasoning: { effort } }),
        }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`ChatGPT a répondu HTTP ${response.status}. Vérifie l’accès au modèle ou relance /connect.`);
      }
      const output = await readResponse(response, onText);
      signal?.throwIfAborted();
      assistantTurns.set(messages.length, output.filter(item => item?.type === 'message' || item?.type === 'function_call' ||
        (item?.type === 'reasoning' && item.encrypted_content)));
      const toolCalls = output.filter(item => item?.type === 'function_call').map(item => ({
        id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments },
      }));
      const content = output.filter(item => item?.type === 'message' && Array.isArray(item.content))
        .flatMap(item => item.content).filter(part => part?.type === 'output_text').map(part => part.text).join('');
      return { role: 'assistant', content, tool_calls: toolCalls };
    } });
  }
}
