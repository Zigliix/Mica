import { emitKeypressEvents } from 'node:readline';
import process from 'node:process';
import { runAgent } from './agent.js';
import { createApiClient, listApiModels, providerDefaults, validateApiUrl } from './providers.js';
import { ChatGPTAccount } from './chatgpt-account.js';
import { createWorkspace } from './workspace.js';
import { clean, graphemes, layout } from './tui-layout.js';
import { ansiColor, oledPalette } from './terminal-colors.js';

const commands = [
  ['/connect', 'Connecter un compte ChatGPT ou une clé API'],
  ['/model', 'Choisir un modèle'], ['/thinking', 'Changer l’effort de raisonnement'],
  ['/settings', 'Afficher les réglages de connexion'],
  ['/ls', 'Lister les fichiers'], ['/read', 'Lire un fichier'],
  ['/clear', 'Effacer la conversation'], ['/help', 'Afficher les raccourcis'], ['/exit', 'Quitter'],
];
const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
function modelId(value) {
  if (!value || /[\s\p{Cc}]/u.test(value)) throw new Error('Saisis un identifiant de modèle sans espaces.');
  return value;
}
function effortValue(value) {
  const normalized = value.toLowerCase();
  if (['', 'default', 'défaut'].includes(normalized)) return '';
  if (levels.includes(normalized)) return normalized;
  throw new Error(`Effort attendu : default, ${levels.join(', ')}.`);
}

export async function startTui({ directory, maxSteps, baseUrl, model }) {
  const { stdin, stdout } = process;
  const entries = [];
  const prompts = [];
  const history = [];
  let input = '', caret = 0, scroll = 0, maxScroll = 0, promptIndex, draft = '';
  let config = { mode: 'api', provider: 'openai', baseUrl: baseUrl || providerDefaults.openai, model: model || '', effort: '', key: '' };
  let setup, chooser, connecting, approval, active, status, lastRows = [], timer, closing = false, paste = false;
  let deferredPrompt;
  let menuEnabled = true, menuIndex = 0, dirtySize = true;
  let close;
  const done = new Promise(resolve => { close = resolve; });
  const execute = await createWorkspace(directory, details => {
    if (!active || active.signal.aborted) return false;
    add(details.exists ? 'Remplacement proposé' : 'Création proposée', `${details.path}\n\n${details.content}`);
    // Start at the end of the preview; Page précédente lets the user inspect it.
    return new Promise(resolve => { approval = resolve; schedule(); });
  });
  const setInput = text => { input = text; caret = input.length; menuIndex = 0; menuEnabled = true; };
  const add = (label, text) => {
    const entry = { label, text };
    entries.push(entry);
    schedule();
    return entry;
  };
  function matches() {
    if (!menuEnabled || setup || chooser || connecting || approval || !/^\/\S*$/.test(input)) return [];
    return commands.filter(([name]) => name.startsWith(input));
  }
  function schedule() {
    if (closing || timer) return;
    timer = setTimeout(() => { timer = undefined; draw(); }, 16);
  }
  function draw() {
    if (closing) return;
    const menu = chooser ? choices().map(({ label }, i) => `${i === menuIndex ? '›' : ' '} ${label}`)
      : matches().map(([name, description], i) => `${i === menuIndex ? '›' : ' '} ${name}  ${description}`);
    if (chooser && !menu.length) menu.push('Aucun résultat');
    if ((setup || chooser) && status) menu.unshift(status);
    const frame = layout(stdout.columns ?? 80, stdout.rows ?? 24, {
      entries, input: approval ? '' : input, caret: approval ? 0 : caret, scroll, menu,
      menuFocus: menuIndex + (chooser && status ? 1 : 0),
      model: config.model, effort: config.effort, busy: Boolean(active && !approval), awaitingApproval: Boolean(approval),
      hint: approval ? '[O] Autoriser  [N / Échap] Refuser' : status || 'Prompt',
      prefix: setup ? `${setup.label} : ` : chooser ? `${chooser.title} · ` : '', secret: setup?.secret,
    });
    maxScroll = frame.maxScroll;
    if (scroll > maxScroll) scroll = maxScroll;
    let output = '\x1b[?25l' + ansiColor(oledPalette[0], true);
    if (dirtySize) { output += '\x1b[2J'; lastRows = []; dirtySize = false; }
    frame.styledRows.forEach((row, i) => {
      if (row !== lastRows[i]) output += `\x1b[${i + 1};1H${row}`;
    });
    lastRows = frame.styledRows;
    if (frame.cursor) output += `\x1b[${frame.cursor.y + 1};${frame.cursor.x + 1}H\x1b[?25h`;
    stdout.write(output);
  }
  function choices() {
    const filter = input.trim().toLowerCase();
    return chooser?.items.filter(item => `${item.label} ${item.search || ''}`.toLowerCase().includes(filter)) ?? [];
  }
  function choose(title, items) {
    setup = undefined;
    chooser = { title, items };
    status = undefined;
    setInput('');
    schedule();
  }
  function field(label, value, submit, secret = false) {
    setup = { label, submit, secret };
    chooser = undefined;
    status = undefined;
    setInput(value);
    schedule();
  }
  function submitField() {
    const current = setup;
    try { current.submit(input.trim()); }
    catch (error) { status = error.message; if (current.secret) setInput(''); }
  }
  function pending(label, task) {
    const controller = new AbortController();
    connecting = controller;
    status = label;
    setup = undefined;
    chooser = undefined;
    setInput('');
    schedule();
    void (async () => {
      try { await task(controller.signal); }
      catch (error) {
        if (deferredPrompt) setInput(deferredPrompt);
        deferredPrompt = undefined;
        status = controller.signal.aborted ? 'Connexion annulée.' : error.message;
      } finally {
        connecting = undefined;
        schedule();
      }
    })();
  }
  function connected(next) {
    if (next.mode !== config.mode || next.baseUrl !== config.baseUrl || next.client !== config.client || next.key !== config.key) {
      history.length = 0;
    }
    config = next;
    chooser = setup = undefined;
    setInput('');
    const prompt = deferredPrompt;
    deferredPrompt = undefined;
    status = `Modèle : ${config.model}`;
    if (prompt) void generate(prompt);
    schedule();
  }
  function pickModel(next) {
    if (!next.models?.length) throw new Error('Aucun modèle conversationnel dans le catalogue.');
    choose('Choisir un modèle (filtrer)', next.models.map(item => ({
      label: `${item.id === next.model ? '• ' : ''}${item.name}${item.name !== item.id ? `  ·  ${item.id}` : ''}`,
      search: item.id,
      run: () => connected({ ...next, model: item.id,
        effort: item.efforts && !item.efforts.includes(next.effort) ? '' : next.effort }),
    })));
    if (next.mode === 'account') status = 'Compte ChatGPT connecté';
  }
  function apiCatalog(next) {
    pending('Chargement du catalogue · Échap pour annuler', async signal => {
      let models;
      try { models = await listApiModels(next, signal); }
      catch (error) {
        signal.throwIfAborted();
        if (error.status && ![404, 405, 501].includes(error.status)) throw error;
      }
      signal.throwIfAborted();
      if (models?.length) pickModel({ ...next, models });
      else field('Catalogue indisponible · identifiant du modèle', next.model, value => {
        const id = modelId(value);
        connected({ ...next, model: id, models: [{ id, name: id }] });
      });
    });
  }
  function connectApi(provider) {
    field('URL API', config.mode === 'api' && config.provider === provider ? config.baseUrl : providerDefaults[provider], value => {
      validateApiUrl(value);
      const origin = new URL(value).hostname;
      field('Clé API (masquée)', '', key => {
        if (!key && ['api.openai.com', 'api.anthropic.com'].includes(origin)) throw new Error('Une clé API est requise.');
        validateApiUrl(value, key);
        apiCatalog({ mode: 'api', provider, baseUrl: value, key, model: '', effort: '' });
      }, true);
    });
  }
  function promptRedirect(signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const cleanup = () => {
        signal.removeEventListener('abort', abort);
        if (setup === current) { setup = undefined; setInput(''); schedule(); }
      };
      const abort = () => { cleanup(); reject(signal.reason); };
      field('Lien de retour (si nécessaire)', '', value => {
        if (!value) return;
        cleanup();
        resolve(value);
      }, true);
      const current = setup;
      status = 'Connecte-toi dans le navigateur · Échap pour annuler';
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  function connectAccount(force = false) {
    pending('Connexion au compte ChatGPT…', async signal => {
      const client = new ChatGPTAccount();
      await client.login(signal, { force, onStatus: message => { status = message; schedule(); }, promptRedirect });
      status = 'Compte ChatGPT connecté · Chargement des modèles…';
      schedule();
      const models = await client.listModels(signal);
      signal.throwIfAborted();
      pickModel({ mode: 'account', client, models, model: '', effort: '' });
    });
  }
  function connect(prompt) {
    deferredPrompt = prompt;
    choose('Connexion', [
      { label: 'Compte ChatGPT', run: () => connectAccount() },
      { label: 'Nouvelle connexion ChatGPT', run: () => connectAccount(true) },
      { label: 'Clé API', run: () => choose('Type d’API', [
        { label: 'OpenAI / API compatible', run: () => connectApi('openai') },
        { label: 'Claude / Anthropic', run: () => connectApi('claude') },
      ]) },
    ]);
  }
  function showModels() {
    if (config.models?.length) pickModel(config);
    else if (config.model) apiCatalog(config);
    else connect();
  }
  function updateEffort(value) {
    const effort = effortValue(value);
    const supported = config.models?.find(item => item.id === config.model)?.efforts;
    if (effort && config.provider === 'claude') throw new Error('Mica ne règle pas l’effort de Claude pour l’instant.');
    if (effort && supported && !supported.includes(effort)) throw new Error('Ce modèle ne propose pas cet effort.');
    config.effort = effort;
    status = `Effort : ${effort || 'par défaut'}`;
  }
  function showEffort() {
    const supported = config.provider === 'claude' ? [] : config.models?.find(item => item.id === config.model)?.efforts || levels;
    choose('Effort de raisonnement', ['default', ...supported].map(value => ({ label: value, run: () => updateEffort(value) })));
  }
  function settings() {
    const connection = config.mode === 'account' ? 'ChatGPT · OAuth'
      : config.model ? `${config.provider === 'claude' ? 'Claude' : 'OpenAI'} · ${config.baseUrl}` : 'Non connecté';
    choose('Réglages', [
      { label: `Connexion · ${connection}`, run: () => connect() },
      { label: `Modèle · ${config.model || 'non sélectionné'}`, run: showModels },
      { label: `Raisonnement · ${config.effort || 'default'}`, run: showEffort },
    ]);
  }
  function resolveApproval(value) {
    const resolve = approval;
    approval = undefined;
    resolve?.(value);
    schedule();
  }
  function interrupt() {
    active?.abort();
    resolveApproval(false);
  }
  async function generate(prompt) {
    const controller = new AbortController();
    active = controller;
    scroll = 0;
    add('Toi', prompt);
    let response;
    try {
      const job = { prompt, execute, maxSteps, history, signal: controller.signal,
        onText(chunk) {
          response ??= add('Mica', '');
          response.text += chunk;
          schedule();
        },
        onMessage(text) {
          if (text) {
            response ??= add('Mica', '');
            response.text = text;
          }
          response = undefined;
          schedule();
        },
        onTool({ phase, name, path, error }) {
          if (phase === 'start') add('Outil', `${name} ${path}`);
          else if (error || name === 'write_file') add('Outil', error || `Fichier écrit : ${path}`);
        },
      };
      const answer = config.mode === 'account'
        ? await config.client.run({ ...job, model: config.model, effort: config.effort })
        : await runAgent({ ...job, complete: createApiClient(config) });
      history.push({ role: 'user', content: prompt }, { role: 'assistant', content: answer });
      if (history.length > 40) history.splice(0, 2);
    } catch (error) {
      add('Mica', controller.signal.aborted ? 'Génération interrompue.' : error.message);
    } finally {
      active = undefined;
      schedule();
    }
  }
  async function submit() {
    const line = input.trim();
    if (!line || active || connecting) return;
    setInput('');
    prompts.push(line);
    promptIndex = undefined;
    scroll = 0;
    const [command] = line.split(/\s+/, 1);
    const arg = line.slice(command.length).trim();
    try {
      if (command === '/exit') close();
      else if (command === '/clear') { entries.length = 0; history.length = 0; }
      else if (command === '/connect') connect();
      else if (command === '/settings' || command === '/config') settings();
      else if (command === '/model') showModels();
      else if (command === '/thinking') { if (arg) updateEffort(arg); else showEffort(); }
      else if (command === '/help') add('Commandes', commands.map(([name, desc]) => `${name}  ${desc}`).join('\n') +
        '\n\n/connect : Compte ChatGPT ou clé API · /model : catalogue\nEntrée : envoyer ou choisir · Alt+Entrée ou Ctrl+O : nouvelle ligne\nTab : compléter · ↑/↓ : choisir ou rappeler un prompt · Page ↑/↓ : défiler\nCtrl+U : vider le champ · Échap : fermer ou interrompre · Ctrl+C : interrompre ou quitter');
      else if (command === '/ls') {
        const result = await execute('list_files', { path: arg || '.' });
        const list = result.entries.map(entry => entry.name + (entry.type === 'directory' ? '/' : ''));
        add('Fichiers', [...list, ...(result.truncated ? ['…'] : [])].join('\n') || 'Dossier vide.');
      } else if (command === '/read') {
        if (!arg) throw new Error('Usage : /read <fichier>');
        add(arg, (await execute('read_file', { path: arg })).content);
      } else if (command.startsWith('/')) add('Mica', 'Commande inconnue. Tape /help.');
      else if (!config.model || (config.mode === 'api' && new URL(config.baseUrl).hostname === 'api.openai.com' && !config.key)) connect(line);
      else await generate(line);
    } catch (error) { add('Mica', error.message); }
    schedule();
  }
  function insert(text) {
    if (input.length + text.length > 65536) return;
    input = input.slice(0, caret) + text + input.slice(caret);
    caret += text.length;
    menuIndex = 0;
    menuEnabled = true;
  }
  function handle(text, key = {}) {
    if (key.name === 'paste-start') { paste = true; return; }
    if (key.name === 'paste-end') { paste = false; return; }
    if (key.name === 'c' && key.ctrl) {
      if (connecting && !connecting.signal.aborted) connecting.abort();
      else if (active && !active.signal.aborted) interrupt();
      else close();
      return;
    }
    if (key.name === 'escape' && !paste) {
      if (approval) resolveApproval(false);
      else if (connecting) connecting.abort();
      else if (setup || chooser) {
        setInput(deferredPrompt || '');
        deferredPrompt = undefined;
        setup = chooser = undefined;
        status = undefined;
      } else if (matches().length) menuEnabled = false;
      else if (active) interrupt();
      schedule();
      return;
    }
    if (key.name === 'pageup' || key.name === 'pagedown') {
      scroll = Math.max(0, Math.min(maxScroll, scroll + (key.name === 'pageup' ? 1 : -1) * Math.max(1, Math.floor(stdout.rows / 2))));
      schedule();
      return;
    }
    if (approval) {
      if (!paste && (key.name === 'o' || key.name === 'n')) resolveApproval(key.name === 'o');
      return;
    }
    if (connecting && !setup) return;
    if (!connecting) status = undefined;
    const options = matches();
    const items = choices();
    if (paste) {
      if (text) insert(clean(text));
      else if (['return', 'enter'].includes(key.name)) insert('\n');
    } else if (key.ctrl && key.name === 'o' || key.sequence === '\x1b[13;2u' || key.sequence === '\x1b[27;2;13~' ||
      (key.shift || key.meta) && ['return', 'enter'].includes(key.name)) {
      if (!setup && !chooser) insert('\n');
    } else if (['return', 'enter'].includes(key.name)) {
      if (setup) submitField();
      else if (chooser) {
        const selected = items[menuIndex];
        if (selected) {
          chooser = undefined;
          setInput('');
          try { selected.run(); }
          catch (error) { status = error.message; }
        }
      } else void submit();
    } else if (key.name === 'tab' && options.length) {
      const name = options[menuIndex]?.[0] ?? options[0][0];
      setInput(name + (['/read', '/ls', '/thinking'].includes(name) ? ' ' : ''));
      menuEnabled = false;
    } else if (['up', 'down'].includes(key.name) && !setup) {
      const delta = key.name === 'up' ? -1 : 1;
      if (chooser) { if (items.length) menuIndex = (menuIndex + delta + items.length) % items.length; }
      else if (options.length) menuIndex = (menuIndex + delta + options.length) % options.length;
      else if (prompts.length) {
        if (promptIndex === undefined) { draft = input; promptIndex = prompts.length; }
        promptIndex = Math.max(0, Math.min(prompts.length, promptIndex + delta));
        setInput(prompts[promptIndex] ?? draft);
      }
    } else {
      const left = () => graphemes(input.slice(0, caret)).at(-1)?.length ?? 0;
      const right = () => graphemes(input.slice(caret))[0]?.length ?? 0;
      if (key.ctrl && key.name === 'u') setInput('');
      else if (key.name === 'left') caret -= left();
      else if (key.name === 'right') caret += right();
      else if (key.name === 'home') caret = 0;
      else if (key.name === 'end') caret = input.length;
      else if (key.name === 'backspace') { const start = caret - left(); input = input.slice(0, start) + input.slice(caret); caret = start; }
      else if (key.name === 'delete') input = input.slice(0, caret) + input.slice(caret + right());
      else if (text && !key.ctrl && !key.meta && !/[\p{Cc}]/u.test(text)) insert(text);
    }
    if (menuIndex >= (chooser ? choices().length : matches().length)) menuIndex = 0;
    schedule();
  }
  const resize = () => { dirtySize = true; schedule(); };
  const wasRaw = stdin.isRaw;
  const wasPaused = stdin.isPaused();
  let entered = false;
  try {
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.on('keypress', handle);
    stdin.on('end', close);
    stdout.on('resize', resize);
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    stdin.resume();
    entered = true;
    stdout.write('\x1b[?1049h\x1b[?2004h\x1b[?7l');
    draw();
    await done;
  } finally {
    closing = true;
    clearTimeout(timer);
    interrupt();
    connecting?.abort();
    stdin.off('keypress', handle);
    stdin.off('end', close);
    stdout.off('resize', resize);
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
    if (wasPaused || !stdin.listenerCount('keypress')) stdin.pause();
    stdin.setRawMode(Boolean(wasRaw));
    if (entered) stdout.write('\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?1049l\x1b[?25h');
  }
}
