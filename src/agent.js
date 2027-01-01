import { randomUUID } from 'node:crypto';
import { parseToolArguments, tools } from './workspace.js';
import { systemPrompt } from './permissions.js';

// A locally completed join is a tool result, never a message from the user.
// The symbol is in-process only and cannot be supplied by a model or serialized over HTTP.
export const localJoin = Symbol('local join');

export function createClient({ baseUrl, apiKey, model, reasoningEffort, request = fetch }) {
  const endpoint = new URL(`${baseUrl.replace(/\/+$/, '')}/chat/completions`);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('URL API invalide.');
  }
  if (apiKey && endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    throw new Error('HTTPS est requis pour envoyer une clé à un serveur distant.');
  }
  return async (messages, { signal, onText, reportUsage, availableTools = tools } = {}) => {
    const timeout = AbortSignal.timeout(90_000);
    const stream = Boolean(onText);
    const response = await request(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
      body: JSON.stringify({ model, messages, ...(availableTools.length && { tools: availableTools }), ...(stream && { stream }),
        ...(stream && reportUsage && { stream_options: { include_usage: true } }),
        ...(reasoningEffort && { reasoning_effort: reasoningEffort }) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`L’API a répondu HTTP ${response.status}. Vérifie le modèle, l’URL et la clé.`);
    if (stream && response.headers.get('content-type')?.includes('text/event-stream')) {
      return readStream(response.body, onText, reportUsage);
    }
    const payload = await response.json();
    reportUsage?.(payload.usage);
    return payload.choices?.[0]?.message;
  };
}

async function readStream(body, onText, reportUsage) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  const calls = new Map();
  let content = '';
  let pending = '';
  let finished = false;
  function consume(event) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return false;
    if (data === '[DONE]') { finished = true; return true; }
    const payload = JSON.parse(data);
    if (payload.usage) reportUsage?.(payload.usage);
    if (payload.error) throw new Error('Le fournisseur a interrompu le flux.');
    const choice = payload.choices?.[0];
    if (choice?.finish_reason && !['stop', 'tool_calls'].includes(choice.finish_reason)) {
      throw new Error('Le fournisseur a terminé la réponse avant la fin.');
    }
    finished ||= Boolean(choice?.finish_reason);
    const delta = choice?.delta;
    if (typeof delta?.content === 'string') {
      content += delta.content;
      onText(delta.content);
    }
    for (const part of delta?.tool_calls ?? []) {
      if (!Number.isInteger(part.index) || part.index < 0 || part.index >= 10) throw new Error('Index d’outil invalide.');
      const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      call.id += part.id ?? '';
      call.function.name += part.function?.name ?? '';
      call.function.arguments += part.function?.arguments ?? '';
      calls.set(part.index, call);
    }
    return false;
  }
  try {
    let doneEvent = false;
    while (!doneEvent) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let separator;
      while ((separator = /\r?\n\r?\n/.exec(pending))) {
        const event = pending.slice(0, separator.index);
        pending = pending.slice(separator.index + separator[0].length);
        if ((doneEvent = consume(event))) break;
      }
    }
    if (!doneEvent && pending.trim()) consume(pending);
    if (!finished) throw new Error('Flux interrompu avant la fin de la réponse.');
    return { role: 'assistant', content, ...(calls.size && {
      tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call),
    }) };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function agentContext(history, permissionMode, plan, compact = false, profile = {}) {
  return { messages: [{ role: 'system', content: systemPrompt(permissionMode) + (profile.instructions ? '\n' + profile.instructions : '') + (plan ? '\nMode Plan. Explore en lecture seule et propose un plan à valider.' : '') }, ...history],
    availableTools: compact ? [] : [...tools.filter(t => (!plan || ['read_file','read_directory','glob','search_files'].includes(t.function.name)) && (!profile.allow || profile.allow.includes(t.function.name))), ...(profile.extraTools ?? [])] };
}

export async function runAgent({ prompt, complete, execute, maxSteps = 8, signal, onText, onMessage, onTool, history = [],
  permissionMode = 'ask', onAutoApprove, onUsage, onRequestContext, onChange, plan = false, compact = false, profile = {}, beforeFinal, onDiscardText }) {
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 50) throw new Error('maxSteps doit être compris entre 1 et 50.');
  const { messages, availableTools } = agentContext(history, permissionMode, plan, compact, profile);
  messages.push({ role: 'user', content: prompt });
  for (let step = 0; step < maxSteps; step++) {
    signal?.throwIfAborted();
    onRequestContext?.(messages, availableTools);
    let usage;
    let message;
    try {
      message = await complete(messages, { signal, onText, availableTools,
        reportUsage: onUsage && (value => { if (value) usage = value; }) });
    } finally { onUsage?.(usage); }
    signal?.throwIfAborted();
    if (message?.role !== 'assistant') throw new Error('Réponse API inattendue.');
    const calls = message.tool_calls ?? [];
    if (!Array.isArray(calls) || calls.length > 10) throw new Error('Liste d’appels d’outils invalide ou trop longue.');
    if (!calls.length && beforeFinal) {
      const pending = await beforeFinal();
      signal?.throwIfAborted();
      if (pending) {
        onDiscardText?.();
        if (step === maxSteps - 1) { onMessage?.(pending.fallback); return pending.fallback; }
        const id = 'call_' + randomUUID();
        messages.push({ role: 'assistant', content: null, [localJoin]: true, tool_calls: [
          { type: 'function', id, function: { name: 'agent_manage', arguments: '{"action":"wait"}' } },
        ] }, { role: 'tool', tool_call_id: id, content: JSON.stringify({ agents: pending.reports }) });
        continue;
      }
    }
    onMessage?.(message.content ?? '');
    if (!calls.length) {
      if (typeof message.content !== 'string' || !message.content.trim()) throw new Error('Le modèle n’a pas donné de réponse textuelle.');
      return message.content;
    }
    if (!calls.every(call => call?.type === 'function' && typeof call.id === 'string' &&
      typeof call.function?.name === 'string' && typeof call.function.arguments === 'string')) {
      throw new Error('Appel d’outil invalide.');
    }
    if (step === maxSteps - 1) {
      // Do not execute new actions at the limit; recover reports from already-started work.
      const pending = await beforeFinal?.();
      signal?.throwIfAborted();
      if (pending) { onMessage?.(pending.fallback); return pending.fallback; }
      break;
    }
    messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls });
    for (const call of calls) {
      signal?.throwIfAborted();
      let result;
      let args;
      try {
        if (!availableTools.some(t => t.function.name === call.function.name)) throw new Error('Outil indisponible dans ce mode.');
        args = parseToolArguments(call.function.name, call.function.arguments, availableTools);
        onTool?.({ phase: 'start', name: call.function.name, path: args.path });
        result = await execute(call.function.name, args, { signal, permissionMode, onAutoApprove, onChange });
      } catch (error) {
        result = { error: error.code ? `Erreur fichier : ${error.code}` : error.message };
      }
      signal?.throwIfAborted();
      onTool?.({ phase: 'end', name: call.function.name, path: args?.path, error: result.error, result });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  throw new Error('Limite d’itérations atteinte sans réponse finale. Des actions déjà approuvées ont pu être effectuées.');
}
