import { listApiModels, providerDefaults, validateApiUrl } from './providers.js';
import { ChatGPTAccount } from './chatgpt-account.js';
import { effortLevels } from './model-catalog.js';

function modelId(value) {
  if (!value || /[\s\p{Cc}]/u.test(value)) throw new Error('Saisis un identifiant de modèle sans espaces.');
  return value;
}

function effortValue(value) {
  const normalized = value.toLowerCase();
  if (['', 'default', 'défaut'].includes(normalized)) return '';
  if (effortLevels.includes(normalized)) return normalized;
  throw new Error(`Effort attendu : default, ${effortLevels.join(', ')}.`);
}

export function createTuiConnection({ baseUrl, model, preferences, routes, ui, onConnectionChange, onModelChange, onProviders, onPrompt }) {
  const { add, choose, field, pending, closeMenu, setInput, focus, setStatus, savePreference } = ui;
  let account = new ChatGPTAccount();
  let attaching = false, deferredPrompt, primary;
  let config = restoreProfile(baseUrl && baseUrl !== providerDefaults.openai
    ? { mode: 'api', provider: 'openai', baseUrl, key: '' } : { mode: 'account' });
  if (model && model !== config.model) { config.model = model; config.effort = ''; }
  if (config.mode === 'api' && config.model && !['api.anthropic.com', 'api.openai.com'].includes(new URL(config.baseUrl).hostname)) registerPrimary();

  function restoreProfile(connection) {
    try { return { ...connection, ...preferences.profile(connection) }; }
    catch {
      add('Mica', 'Préférences illisibles. Réglages par défaut utilisés.');
      return { ...connection, model: '', effort: '' };
    }
  }
  function registerPrimary() { return primary = routes.attach(config); }
  function cancel() {
    const prompt = deferredPrompt;
    deferredPrompt = undefined;
    if (attaching) { attaching = false; onProviders(); }
    return prompt;
  }
  function connectionFailed(message) {
    if (attaching) add('Sous-agents', message);
    const prompt = cancel();
    if (prompt) setInput(prompt);
  }
  function connected(next, remember = true) {
    if (attaching) {
      routes.attach(next);
      attaching = false;
      closeMenu();
      onProviders();
      return;
    }
    // The first OAuth restore after /resume attaches a client to the existing conversation.
    const changedConnection = next.mode !== config.mode || next.provider !== config.provider ||
      next.baseUrl !== config.baseUrl || next.key !== config.key || (config.client && next.client !== config.client);
    if (changedConnection) { routes.clear(); onConnectionChange(); }
    if (changedConnection || next.model !== config.model) onModelChange();
    config = next;
    registerPrimary();
    if (remember) savePreference(() => preferences.setProfile(config));
    closeMenu();
    const prompt = deferredPrompt;
    deferredPrompt = undefined;
    setStatus(`Modèle : ${config.model}`);
    if (prompt) onPrompt(prompt);
  }
  function pickModel(next, filter = '', reuse = false) {
    if (!next.models?.length) throw new Error('Aucun modèle conversationnel dans le catalogue.');
    const selected = next.models.find(item => item.id === next.model);
    const select = (item, remember) => connected({ ...next, model: item.id,
      effort: item.efforts && !item.efforts.includes(next.effort) ? '' : next.effort }, remember);
    if (reuse && !filter && selected) {
      const reset = next.effort && selected.efforts && !selected.efforts.includes(next.effort);
      if (reset) add('Mica', 'Effort indisponible pour ce modèle. Retour au réglage par défaut.');
      return select(selected, Boolean(reset));
    }
    choose(`Filtrer les modèles (${next.models.length}) ↑↓`, next.models.map(item => ({
      label: `${item.id === next.model ? '• ' : ''}${item.name}${item.name.toLowerCase() !== item.id.toLowerCase() ? `  ·  ${item.id}` : ''}`,
      run: () => select(item, true),
    })));
    setInput(filter);
    if (!filter && selected) focus(next.models.indexOf(selected));
    if (next.mode === 'account') setStatus({
      online: 'Compte ChatGPT connecté',
      cache: 'Catalogue indisponible · dernière liste du compte',
      local: 'Catalogue indisponible · liste locale, accès non vérifié',
    }[next.client.catalogSource]);
    if (reuse && next.model && !selected) setStatus('Modèle enregistré indisponible · choisis un autre modèle');
  }
  function apiCatalog(next, filter = '', reuse = false) {
    pending('Chargement du catalogue · Échap pour annuler', async signal => {
      let models;
      try { models = await listApiModels(next, signal); }
      catch (error) {
        signal.throwIfAborted();
        if (error.status && ![404, 405, 501].includes(error.status)) throw error;
      }
      signal.throwIfAborted();
      if (models?.length) pickModel({ ...next, models }, filter, reuse);
      else if (next.models?.length) {
        pickModel(next, filter);
        setStatus('Catalogue indisponible · dernière liste connue');
      } else if (reuse && next.model && !filter) connected(next, false);
      else field('Catalogue indisponible · identifiant du modèle', next.model, value => {
        const id = modelId(value);
        connected({ ...next, model: id, models: [{ id, name: id }] });
      });
    }, connectionFailed);
  }
  function connectApi(provider, filter) {
    field('URL API', config.mode === 'api' && config.provider === provider ? config.baseUrl : providerDefaults[provider], value => {
      validateApiUrl(value);
      const origin = new URL(value).hostname;
      field('Clé API (masquée)', '', key => {
        if (!key && ['api.openai.com', 'api.anthropic.com'].includes(origin)) throw new Error('Une clé API est requise.');
        validateApiUrl(value, key);
        apiCatalog(restoreProfile({ mode: 'api', provider, baseUrl: value, key }), filter, true);
      }, true);
    });
  }
  function promptRedirect(signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const cleanup = () => { signal.removeEventListener('abort', abort); dismiss(); };
      const abort = () => { cleanup(); reject(signal.reason); };
      const dismiss = field('Lien de retour (si nécessaire)', '', value => {
        if (!value) return;
        cleanup();
        resolve(value);
      }, true);
      setStatus('Connecte-toi dans le navigateur · Échap pour annuler');
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  function connectAccount({ silent = false, force = false, filter } = {}) {
    pending(silent ? 'Chargement des modèles…' : 'Connexion au compte ChatGPT…', async signal => {
      const client = silent ? (attaching ? account : config.client ?? account) : new ChatGPTAccount();
      if (silent) {
        const restored = await client.restore(signal);
        signal.throwIfAborted();
        if (!restored && !attaching) return connect(deferredPrompt, filter);
        if (!restored) await client.login(signal, { onStatus: setStatus, promptRedirect });
      } else await client.login(signal, { force, onStatus: setStatus, promptRedirect });
      signal.throwIfAborted();
      account = client;
      setStatus('Compte ChatGPT connecté · Chargement des modèles…');
      const models = await client.listModels(signal);
      signal.throwIfAborted();
      const next = config.mode === 'account' ? { ...config, client, models }
        : restoreProfile({ mode: 'account', client, models });
      pickModel(next, filter, Boolean(deferredPrompt) && !force);
    }, connectionFailed);
  }
  function connect(prompt, filter) {
    deferredPrompt = prompt;
    choose('Connexion', [
      { label: 'Compte ChatGPT', run: () => connectAccount({ filter }) },
      { label: 'Nouvelle connexion ChatGPT', run: () => connectAccount({ force: true, filter }) },
      { label: 'Clé API', run: () => choose('Type d’API', [
        { label: 'OpenAI / API compatible', run: () => connectApi('openai', filter) },
        { label: 'Claude / Anthropic', run: () => connectApi('claude', filter) },
      ]) },
    ]);
  }
  function attachProvider() {
    if (!primary) { add('Sous-agents', 'Connecte d’abord le leader avec /connect.'); return; }
    attaching = true;
    const items = [
      ['chatgpt', 'Compte ChatGPT', () => connectAccount({ silent: true })],
      ['openai', 'OpenAI / API compatible', () => connectApi('openai')],
      ['claude', 'Claude / Anthropic', () => connectApi('claude')],
    ];
    choose('Autoriser pour les missions déléguées', items.filter(([id]) => id !== primary)
      .map(([, label, run]) => ({ label, run })));
  }
  function showModels(filter) {
    if (config.mode === 'api' && (config.key || config.models || config.baseUrl !== providerDefaults.openai)) {
      apiCatalog(config, filter);
    } else connectAccount({ silent: true, filter });
  }
  function ready(prompt, requireKey = true) {
    if (config.mode === 'account' && !config.client) {
      deferredPrompt = prompt;
      showModels();
    } else if (!config.model || (requireKey && config.mode === 'api' && !config.key && new URL(config.baseUrl).hostname === 'api.openai.com')) {
      connect(prompt);
    } else return true;
    return false;
  }
  function updateEffort(value) {
    const effort = effortValue(value);
    const supported = config.models?.find(item => item.id === config.model)?.efforts;
    if (effort && config.provider === 'claude') throw new Error('Mica ne règle pas l’effort de Claude pour l’instant.');
    if (effort && supported && !supported.includes(effort)) throw new Error('Ce modèle ne propose pas cet effort.');
    config.effort = effort;
    if (primary) routes.attach(config);
    savePreference(() => preferences.setProfile(config));
    setStatus(`Effort : ${effort || 'par défaut'}`);
  }
  function showEffort() {
    const supported = config.provider === 'claude' ? [] : config.models?.find(item => item.id === config.model)?.efforts || effortLevels;
    choose('Effort de raisonnement', ['default', ...supported].map(value => ({ label: value, run: () => updateEffort(value) })));
  }
  function settingsItems() {
    const connection = config.mode === 'account' ? (config.client ? 'ChatGPT · OAuth' : 'ChatGPT · connexion au premier envoi')
      : config.model ? `${config.provider === 'claude' ? 'Claude' : 'OpenAI'} · ${config.baseUrl}` : 'Non connecté';
    return [
      { label: `Connexion · ${connection}`, run: () => connect() },
      { label: `Modèle · ${config.model || 'non sélectionné'}`, run: showModels },
      { label: `Raisonnement · ${config.effort || 'default'}`, run: showEffort },
    ];
  }
  return { get config() { return config; }, get primary() { return primary; }, registerPrimary, connect, ready,
    cancel, attachProvider, showModels, updateEffort, showEffort, settingsItems };
}
