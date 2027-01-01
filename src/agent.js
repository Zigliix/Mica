import { createHash, randomUUID } from 'node:crypto';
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

export const defaultMaxSteps = 64;
export const maxAgentSteps = 128;
export function validateMaxSteps(value) {
  if (!Number.isInteger(value) || value < 1 || value > maxAgentSteps) {
    throw Error(`--max-steps doit être un entier entre 1 et ${maxAgentSteps}.`);
  }
  return value;
}

// A limit is a checkpoint, not a successful answer. Keep it in the conversation so
// the next explicit user turn can continue without replaying calls from this run.
export class AgentLimitError extends Error {
  constructor(checkpoint) {
    super(checkpoint);
    this.name = 'AgentLimitError';
    this.checkpoint = checkpoint;
  }
}
const digest = value => createHash('sha256').update(value).digest('hex');
const fingerprint = (name, args, raw) => digest(name + '\n' + (args
  ? JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a],[b]) => a.localeCompare(b))))
  : raw));
const shortLabel = s => String(s ?? '').replace(/[\p{Cc}]/gu, ' ').slice(0, 180);
function receipt(name, args, result) {
  const subject = args?.path ? ' ' + shortLabel(args.path) : name === 'agent_manage' ? ' ' + shortLabel(args?.action) : '';
  const outcome = result?.error ? 'échec/refus' : result?.written ? 'écrit' :
    Number.isInteger(result?.exitCode) ? 'code ' + result.exitCode : name === 'agent_spawn' && result?.id
      ? 'lancé ' + shortLabel(result.id) : 'résultat obtenu';
  return name + subject + ' : ' + outcome;
}

export async function runAgent({ prompt, complete, execute, maxSteps = defaultMaxSteps, signal, onText, onMessage, onTool, history = [],
  permissionMode = 'ask', onAutoApprove, onUsage, onRequestContext, onChange, plan = false, compact = false, profile = {}, beforeFinal, onDiscardText }) {
  validateMaxSteps(maxSteps);
  const { messages, availableTools } = agentContext(history, permissionMode, plan, compact, profile);
  messages.push({ role: 'user', content: prompt });
  const receipts = [], reports = new Map(), handled = new Map();
  let actions = 0, lastBatch, stalled = 0, stopping;
  function collectReports(rows) {
    for (const row of rows ?? []) {
      if (typeof row?.id === 'string' && typeof row.result === 'string')
        reports.set(row.id, shortLabel(row.id) + ' (' + shortLabel(row.state) + ') : ' + row.result.slice(0, 4000));
    }
  }
  async function join() {
    const pending = await beforeFinal?.();
    signal?.throwIfAborted();
    if (!pending) return false;
    collectReports(pending.reports);
    const id = 'call_' + randomUUID();
    messages.push({ role: 'assistant', content: null, [localJoin]: true, tool_calls: [
      { type: 'function', id, function: { name: 'agent_manage', arguments: '{"action":"wait"}' } },
    ] }, { role: 'tool', tool_call_id: id, content: JSON.stringify({ agents: pending.reports }) });
    return true;
  }
  function checkpoint(reason, summary) {
    const trail = receipts.length ? '\n\nDernières opérations consignées (' + actions + ' appels traités au total) :\n' +
      receipts.map(r => '- ' + r).join('\n') : '';
    const report = !summary && reports.size ? '\n\nRapports collectés :\n' + [...reports.values()].join('\n') : '';
    return new AgentLimitError(reason + (summary ? '\n\nPoint d’étape du modèle :\n' + summary : '') + trail + report +
      '\n\nLes actions déjà exécutées restent appliquées. Pour poursuivre, vérifie l’état actuel et demande de continuer les étapes restantes, sans relancer les opérations réussies.');
  }
  for (let step = 0; step < maxSteps; step++) {
    signal?.throwIfAborted();
    // Reserve the final request for synthesis and collect children first. A
    // repeating, unchanged batch can trigger the same bounded finish earlier.
    const reason = stopping ?? (step === maxSteps - 1 ? 'Limite d’itérations (' + maxSteps + ' appels modèle) atteinte.' : undefined);
    const finalOnly = Boolean(reason);
    if (finalOnly) await join();
    const requestTools = finalOnly ? [] : availableTools;
    const requestMessages = finalOnly ? [
      { ...messages[0], content: messages[0].content + '\nDernier appel autorisé, sans outils. Réponds maintenant en signalant précisément ce qui est terminé, ce qui ne l’est pas, les vérifications faites et les étapes restantes. Ne prétends pas avoir achevé une action non effectuée.' },
      ...messages.slice(1),
    ] : messages;
    let usage, message, attempted = false;
    try {
      onRequestContext?.(requestMessages, requestTools);
      attempted = true;
      message = await complete(requestMessages, { signal, onText: finalOnly && step > 0 ? undefined : onText, availableTools: requestTools,
        reportUsage: onUsage && (value => { if (value) usage = value; }) });
    } catch (error) {
      signal?.throwIfAborted();
      if (finalOnly && step > 0) throw checkpoint(reason + ' Synthèse indisponible : ' + error.message);
      throw error;
    } finally { if (attempted) onUsage?.(usage); }
    signal?.throwIfAborted();
    if (message?.role !== 'assistant') {
      if (finalOnly && step > 0) throw checkpoint(reason + ' Synthèse invalide.');
      throw Error('Réponse API inattendue.');
    }
    const calls = message.tool_calls ?? [];
    if (!Array.isArray(calls) || calls.length > 10) {
      if (finalOnly && step > 0) throw checkpoint(reason + ' La synthèse a renvoyé des appels d’outils invalides.');
      throw Error('Liste d’appels d’outils invalide ou trop longue.');
    }
    if (finalOnly) {
      // No new call is ever executed here, even when a compatible provider
      // ignores the empty tools list. A first, tool-free response is normal.
      if (!calls.length && typeof message.content === 'string' && message.content.trim() && (step === 0 || !availableTools.length)) {
        onMessage?.(message.content);
        return message.content;
      }
      throw checkpoint(reason, typeof message.content === 'string' ? message.content.trim() : '');
    }
    if (!calls.length && beforeFinal && await join()) {
      onDiscardText?.();
      continue;
    }
    onMessage?.(message.content ?? '');
    if (!calls.length) {
      if (typeof message.content !== 'string' || !message.content.trim()) throw Error('Le modèle n’a pas donné de réponse textuelle.');
      return message.content;
    }
    if (!calls.every(call => call?.type === 'function' && typeof call.id === 'string' &&
      typeof call.function?.name === 'string' && typeof call.function.arguments === 'string') ||
      new Set(calls.map(c => c.id)).size !== calls.length) {
      throw Error('Appel d’outil invalide ou identifiant en double.');
    }
    messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls });
    const batch = [];
    for (const call of calls) {
      signal?.throwIfAborted();
      let result, args, replayed = false;
      const name = call.function.name;
      let key = fingerprint(name, undefined, call.function.arguments);
      try {
        if (!requestTools.some(t => t.function.name === name)) throw Error('Outil indisponible dans ce mode.');
        args = parseToolArguments(name, call.function.arguments, requestTools);
        key = fingerprint(name, args);
        const effect = ['write_file','edit_file','run_command','agent_spawn'].includes(name) ||
          name === 'agent_manage' && args.action === 'stop';
        const previous = effect && handled.get(call.id);
        if (previous) {
          if (previous.key !== key) throw Error('Identifiant d’action déjà utilisé : aucune nouvelle action exécutée.');
          result = previous.result;
          replayed = true;
        } else {
          onTool?.({ phase: 'start', name, path: args.path });
          // A repeated delivery of the same approved operation cannot cause a second execution.
          if (effect) handled.set(call.id, { key, result: { error: 'Résultat précédent incertain. Vérifie l’état avant toute nouvelle action.' } });
          result = await execute(name, args, { signal, permissionMode, onAutoApprove, onChange });
          if (effect) handled.set(call.id, { key, result });
        }
      } catch (error) {
        result = { error: error.code ? `Erreur fichier : ${error.code}` : error.message };
      }
      signal?.throwIfAborted();
      if (!replayed) {
        onTool?.({ phase: 'end', name, path: args?.path, error: result.error, result });
        actions++;
        receipts.push(receipt(name, args, result));
        if (receipts.length > 20) receipts.shift();
        if (name === 'agent_manage' && args?.action === 'wait') collectReports(result.agents);
      }
      const output = JSON.stringify(result);
      batch.push(digest(key + '\n' + output));
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
    const progress = batch.sort().join(':');
    stalled = progress === lastBatch ? stalled + 1 : 0;
    lastBatch = progress;
    if (stalled >= 1) stopping = 'Limite de sécurité : boucle d’outils sans nouveau résultat détectée.';
  }
  throw checkpoint('Limite d’itérations atteinte.');
}
