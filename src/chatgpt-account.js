import { localJoin, runAgent } from './agent.js';
import { ChatGPTOAuth } from './chatgpt-oauth.js';
import { chatGPTModels, fallbackModels } from './model-catalog.js';
import { tools } from './workspace.js';

const endpoint = 'https://api.openai.com/v1/responses';

// The direct ChatGPT route can reject a request *after* admitting the SSE stream (HTTP 200).
// Only render machine-readable diagnostics, never the API's free-form body, message or input.
function safeCode(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,95}$/.test(value) ? value : undefined;
}

function responseFailure(payload, status, httpStatus) {
  const code = safeCode(payload?.error?.code) ?? safeCode(payload?.code);
  const reason = safeCode(payload?.incomplete_details?.reason);
  const details = [httpStatus && `HTTP ${httpStatus}`, code, status === 'incomplete' && reason].filter(Boolean).join(', ');
  const suffix = details ? ` (${details})` : '';
  let message;
  if (code === 'subscription_sharing_usage_limit_exceeded') {
    message = 'Limite d’utilisation de ChatGPT atteinte pour cette demande. Consulte https://chatgpt.com/settings/usage';
  } else if (code === 'subscription_sharing_usage_unavailable') {
    message = 'ChatGPT ne peut pas vérifier la disponibilité du quota. Réessaie plus tard';
  } else if (status === 'incomplete') {
    message = 'Réponse ChatGPT incomplète';
  } else if (status === 'cancelled') {
    message = 'Réponse annulée par ChatGPT';
  } else if (httpStatus === 401) {
    message = 'Authentification refusée par ChatGPT. Vérifie le compte connecté';
  } else if (httpStatus === 403) {
    message = 'Accès refusé par ChatGPT. Vérifie les autorisations du compte';
  } else if (httpStatus === 429 || httpStatus >= 500) {
    message = 'ChatGPT ne peut pas traiter la demande. Réessaie plus tard';
  } else {
    message = 'ChatGPT a renvoyé une erreur';
  }
  return new Error(message + suffix + '.');
}

async function readHttpError(response) {
  // A proxy can return an arbitrary error page. Bound what we read, and only use structured fields.
  const reader = response.body?.getReader();
  if (!reader) return responseFailure(null, 'failed', response.status);
  const decoder = new TextDecoder();
  let text = '', size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16 * 1024) return responseFailure(null, 'failed', response.status);
      text += decoder.decode(value, { stream: true });
    }
    let payload;
    try { payload = JSON.parse(text + decoder.decode()); } catch { /* HTML or opaque body */ }
    return responseFailure(payload, 'failed', response.status);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function responseOutput(payload, describe, reportUsage) {
  reportUsage?.(payload?.usage);
  if (payload?.error || ['failed', 'incomplete', 'cancelled'].includes(payload?.status)) {
    throw responseFailure(payload, payload.status);
  }
  if (!Array.isArray(payload?.output)) throw new Error(`Réponse ChatGPT inattendue (${describe}).`);
  return payload.output;
}

async function readResponse(response, onText, reportUsage) {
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
    let event;
    try { event = JSON.parse(data); }
    catch { throw new Error(`Événement ChatGPT invalide (${describe}).`); }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') onText?.(event.delta);
    if (['error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(event.type)) {
      reportUsage?.(event.response?.usage);
      const payload = event.response ?? event;
      throw responseFailure(payload, payload.status ?? event.type.replace(/^response\./, ''));
    }
    if (event.type === 'response.completed') return responseOutput(event.response, describe, reportUsage);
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
      return responseOutput(payload, describe, reportUsage);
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
  #knownModels = new Map(fallbackModels.map(model => [model.id, model]));
  #lastCatalog;
  catalogSource = 'local';

  get usingFallback() { return this.catalogSource !== 'online'; }

  constructor({ oauth = new ChatGPTOAuth(), request = fetch } = {}) {
    this.oauth = oauth;
    this.request = request;
  }
  login(signal, interaction) {
    return this.oauth.login(signal, interaction);
  }
  restore(signal) {
    return this.oauth.restore(signal);
  }
  async listModels(signal) {
    signal.throwIfAborted();
    const token = await this.oauth.getAccessToken(signal);
    let models;
    try {
      // Never send the account token to a user-configured API URL.
      const response = await this.request('https://api.openai.com/v1/models', {
        method: 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
      if (response.ok) models = chatGPTModels(await response.json());
      else await response.body?.cancel();
    } catch {
      // An unavailable catalog should not block Responses. OAuth errors propagate above.
    }
    signal.throwIfAborted();
    if (!models) {
      this.catalogSource = this.#lastCatalog ? 'cache' : 'local';
      return this.#lastCatalog ?? fallbackModels;
    }
    this.catalogSource = 'online';
    this.#lastCatalog = models;
    for (const model of models) this.#knownModels.set(model.id, model);
    return models;
  }
  async run({ model, effort, ...job }) {
    const selected = this.#knownModels.get(model);
    if (!selected) throw new Error('Modèle ChatGPT introuvable.');
    if (effort && !selected.efforts.includes(effort)) throw new Error('Ce modèle ne propose pas cet effort.');
    const assistantTurns = new Map();
    return runAgent({ ...job, complete: async ([system, ...messages], { signal, onText, availableTools, reportUsage }) => {
      const modelTools = availableTools.map(tool => ({ type: 'function', ...tool.function, strict: false }));
      const input = messages.flatMap((message, index) => {
        if (message[localJoin]) return message.tool_calls.map(call => ({ type: 'function_call', call_id: call.id,
          name: call.function.name, arguments: call.function.arguments }));
        if (message.role === 'assistant' && assistantTurns.has(index)) return assistantTurns.get(index);
        if (message.role === 'tool') return [{
          type: 'function_call_output', call_id: message.tool_call_id, output: message.content,
        }];
        return [{ role: message.role, content: message.content }];
      });
      const body = JSON.stringify({ model, instructions: system.content, input, tools: modelTools, store: false, stream: true,
        include: ['reasoning.encrypted_content'], ...(effort && { reasoning: { effort } }),
      });
      // A transport/memory ceiling only; encrypted continuation state is opaque, not prompt text.
      if (job.maxWireBytes && Buffer.byteLength(body) > job.maxWireBytes) {
        throw Error(`Requête du sous-agent trop volumineuse pour le transport (${Math.ceil(Buffer.byteLength(body) / 1024)} Kio, limite ${Math.floor(job.maxWireBytes / 1024)} Kio).`);
      }
      const token = await this.oauth.getAccessToken(signal);
      const timeout = AbortSignal.timeout(90_000);
      const response = await this.request(endpoint, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
        body,
      });
      if (!response.ok) throw await readHttpError(response);
      const output = await readResponse(response, onText, reportUsage);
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
