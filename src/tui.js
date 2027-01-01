import path from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import process from 'node:process';
import { AgentLimitError, agentContext, defaultMaxSteps, runAgent } from './agent.js';
import { contextBytes, estimateTokens, measuredInput } from './context-meter.js';
import { createApiClient } from './providers.js';
import { createTuiConnection } from './tui-connection.js';
import { createMouseHandler } from './tui-input.js';
import { createWorkspace } from './workspace.js';
import { createPreferences } from './preferences.js';
import { createConversations, compactPrompt } from './conversations.js';
import { usageProvider } from './usage-data.js';
import { openUsage, usageKey } from './usage-page.js';
import { createRoutes, createTeam, leaderProfile } from './subagents.js';
import { agentKey, openAgents, stateLabel } from './agents-page.js';
import { createUndo } from './undo.js';
import { automaticAction, parsePermissionMode, permissionModes, riskNotice } from './permissions.js';
import { clean, entryOffset, graphemes, layout } from './tui-layout.js';
import { fileDiff } from './diff.js';
import { ansiColor, oledPalette } from './terminal-colors.js';

const commands = [
  ['/connect', 'Connecter un compte ChatGPT ou une clé API'],
  ['/models', 'Actualiser et filtrer les modèles (ex. /models astra)'], ['/thinking', 'Changer l’effort de raisonnement'],
  ['/settings', 'Afficher les réglages de connexion'],
  ['/permissions', 'Choisir les permissions (ask, auto, full)'],
  ['/pwd', 'Afficher le dossier de travail'], ['/ls', 'Lister les fichiers'], ['/read', 'Lire un fichier'],
  ['/resume', 'Reprendre une conversation du projet'],
  ['/agents', 'Sous-agents, tâches et fournisseurs (Ctrl+G)'],
  ['/usage', 'Consommation par jour, modèle et session'],
  ['/compact', 'Résumer le contexte actif'], ['/plan', 'Plan en lecture seule (/plan off pour quitter)'],
  ['/undo', 'Annuler les dernières écritures du projet'],
  ['/tree', 'Aller à un message du fil actuel'],
  ['/clear', 'Nouvelle conversation (/new)'], ['/help', 'Afficher les raccourcis'], ['/exit', 'Quitter'],
];
const normalizeSearch = value => value.toLowerCase().replace(/[-_\s]+/g, ' ');

export async function startTui({ directory, maxSteps = defaultMaxSteps, baseUrl, model, permissions, preferencesFile, initialPage, enableAgents = true }) {
  const { stdin, stdout } = process;
  const workspace = path.resolve(directory);
  const preferences = createPreferences(workspace, preferencesFile);
  const entries = [];
  const prompts = [];
  const conversations = createConversations(workspace, preferencesFile);
  const undo = createUndo(workspace, preferencesFile);
  let usagePage = initialPage === 'usage' ? openUsage(conversations.usageSnapshot()) : undefined;
  const routes = createRoutes();
  let agentsPage = initialPage === 'agents' ? openAgents() : undefined;
  let lastTeam, agentsEnabled = enableAgents;
  const agentsView = () => ({ rows: lastTeam?.rows() ?? [], providers: routes.catalog(), primary: connection.primary,
    busy: Boolean(active || connecting || approval), enabled: agentsEnabled });
  let plan = false;
  let input = '', caret = 0, promptIndex, draft = '';
  // An unset top follows new output. Scrolling up pins the first visible line.
  let scrollTop, maxScroll = 0, chatHeight = 0, captureWheel = false;
  const handleMouse = createMouseHandler(scrollBy);
  const mouseOff = '\x1b[?1000l\x1b[?1006l', alternateScroll = '\x1b[?1007h';
  const mouseOn = '\x1b[?1007l\x1b[?1006h\x1b[?1000h';
  let setup, chooser, connecting, approval, active, status, lastRows = [], timer, closing = false, paste = false;
  let menuEnabled = true, menuIndex = 0, dirtySize = true;
  let close;
  const done = new Promise(resolve => { close = resolve; });
  const execute = await createWorkspace(workspace, details => {
    if (!active || active.signal.aborted || details.signal?.aborted) return false;
    agentsPage = undefined;
    const source = details.actor ? details.actor + ' · ' : '';
    scrollTop = undefined;
    const command = details.name === 'run_command';
    if (command) {
      add(`${source}Commande proposée · ${details.shell}`,
        `${details.cwd}\nAccès système avec tes droits. Sortie transmise au modèle.\n${riskNotice(details)}\n\n${details.command}`);
    } else showDiff(details, source + (details.exists ? 'Modification proposée' : 'Création proposée'));
    return new Promise(resolve => {
      const abort = () => { if (approval === pending) resolveApproval(false); };
      const pending = { resolve(value) { details.signal?.removeEventListener('abort', abort); resolve(value); }, command, visible: false };
      approval = pending;
      details.signal?.addEventListener('abort', abort, { once: true });
      schedule();
    });
  });
  const setInput = text => { input = text; caret = input.length; menuIndex = 0; menuEnabled = true; };
  const add = (label, text) => {
    const entry = { label, text };
    entries.push(entry);
    schedule();
    return entry;
  };
  function showDiff(details, title) {
    const entry = add(`${title} · ${details.path}`, fileDiff(details));
    entry.diff = true;
  }
  function savePreference(save) {
    try { save(); }
    catch { add('Mica', 'Réglage appliqué, mais impossible de sauvegarder les préférences.'); }
  }
  const connection = createTuiConnection({ baseUrl, model, preferences, routes,
    ui: { add, choose, field, pending, setInput, savePreference,
      closeMenu() { chooser = setup = undefined; setInput(''); schedule(); },
      focus(index) { menuIndex = index; }, setStatus(text) { status = text; schedule(); } },
    onConnectionChange() { conversations.reset(); lastTeam = undefined; refreshContext(); },
    onModelChange() { lastInput = undefined; },
    onProviders() { agentsPage = openAgents(); agentsPage.tab = 1; schedule(); },
    onPrompt(prompt) { void generate(prompt); },
  });
  let permissionMode = 'ask';
  if (permissions !== undefined) permissionMode = parsePermissionMode(permissions);
  else {
    try { permissionMode = preferences.permissions(); }
    catch { permissionMode = 'ask'; }
  }
  let idleBytes, requestBytes, lastInput;
  function refreshContext() {
    const { messages, availableTools } = agentContext(conversations.history, permissionMode, plan, false, agentsEnabled ? leaderProfile : {});
    idleBytes = contextBytes(messages, availableTools);
  }
  refreshContext();
  function contextView() {
    const draft = active || setup || chooser || connecting || approval || input.trimStart().startsWith('/') ? '' : input.trim();
    return { tokens: estimateTokens(requestBytes ?? idleBytes, draft), last: lastInput,
      limit: connection.config.models?.find(item => item.id === connection.config.model)?.contextWindow };
  }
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
      usagePage, agentsPage, agentsView: agentsPage && agentsView(), context: !usagePage && !agentsPage && contextView(), entries, input: approval ? '' : input, caret: approval ? 0 : caret, scrollTop, menu,
      menuFocus: menuIndex + (chooser && status ? 1 : 0),
      permissionLabel: plan ? 'Plan · lecture seule' : permissionModes[permissionMode].label,
      model: connection.config.model, effort: connection.config.effort, workspace, busy: Boolean(active && !approval), awaitingApproval: Boolean(approval),
      hint: approval ? `[O] ${approval.command ? 'Exécuter la commande' : 'Écrire le fichier'}  [N / Échap] Refuser` : status || 'Prompt · Molette + sélection · F2 secours',
      prefix: setup ? `${setup.label} : ` : chooser ? `${chooser.title} · ` : '', secret: setup?.secret,
    });
    maxScroll = frame.maxScroll;
    chatHeight = frame.chatHeight;
    if (chatHeight && scrollTop >= maxScroll) scrollTop = undefined;
    let output = '\x1b[?25l' + ansiColor(oledPalette[0], true);
    if (dirtySize) { output += '\x1b[2J'; lastRows = []; dirtySize = false; }
    frame.styledRows.forEach((row, i) => {
      if (row !== lastRows[i]) output += `\x1b[${i + 1};1H${row}`;
    });
    lastRows = frame.styledRows;
    if (frame.cursor) output += `\x1b[${frame.cursor.y + 1};${frame.cursor.x + 1}H\x1b[?25h`;
    stdout.write(output);
    if (approval) approval.visible = Boolean(frame.cursor);
  }
  function choices() {
    if (!chooser) return [];
    const filter = normalizeSearch(input.trim());
    return chooser.items.filter(item => normalizeSearch(item.search || item.label).includes(filter));
  }
  function choose(title, items) {
    setup = undefined;
    chooser = { title, items };
    status = undefined;
    setInput('');
    schedule();
  }
  function field(label, value, submit, secret = false) {
    const current = setup = { label, submit, secret };
    chooser = undefined;
    status = undefined;
    setInput(value);
    schedule();
    return () => { if (setup === current) { setup = undefined; setInput(''); schedule(); } };
  }
  function submitField() {
    const current = setup;
    try { current.submit(input.trim()); }
    catch (error) { status = error.message; if (current.secret) setInput(''); }
  }
  function pending(label, task, onFailure) {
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
        status = controller.signal.aborted ? 'Connexion annulée.' : error.message;
        onFailure?.(status);
      } finally {
        if (connecting === controller) connecting = undefined;
        schedule();
      }
    })();
  }
  function setPermissions(value) {
    permissionMode = parsePermissionMode(value);
    refreshContext();
    savePreference(() => preferences.setPermissions(permissionMode));
    const { label, description } = permissionModes[permissionMode];
    status = `Permissions · ${label} — ${description}`;
  }
  function showPermissions() {
    choose('Permissions du projet', Object.entries(permissionModes).map(([mode, { label, description }]) => ({
      label: `${mode === permissionMode ? '• ' : ''}${label} · ${description}`,
      run: () => setPermissions(mode),
    })));
    menuIndex = Object.keys(permissionModes).indexOf(permissionMode);
  }
  function settings() {
    choose('Réglages', [
      ...connection.settingsItems(),
      { label: `Permissions · ${permissionModes[permissionMode].label}`, run: showPermissions },
    ]);
  }
  function resolveApproval(value) {
    const resolve = approval?.resolve;
    approval = undefined;
    resolve?.(value);
    schedule();
  }
  function interrupt() {
    active?.abort();
    resolveApproval(false);
  }
  function resumeConversation(filter) {
    const saved = conversations.list();
    if (!saved.length) {
      status = 'Aucune conversation enregistrée pour ce projet.';
      return;
    }
    choose('Reprendre une conversation ↑↓', saved.map(({ label, file }) => ({
      label,
      run() {
        const turns = conversations.resume(file);
        lastTeam = undefined;
        lastInput = undefined;
        refreshContext();
        entries.length = 0;
        scrollTop = undefined;
        for (const { prompt, answer } of turns) {
          entries.push({ label: 'Toi', text: prompt, role: 'user' }, { label: 'Mica', text: answer, role: 'assistant' });
        }
        status = `Conversation reprise · ${turns.length} échange${turns.length > 1 ? 's' : ''}`;
      },
    })));
    setInput(filter);
  }
  function showTree(filter) {
    let turn = 0;
    const items = entries.filter(entry => entry.role).map(entry => {
      const question = entry.role === 'user';
      if (question) turn++;
      const text = entry.text.replace(/\s+/gu, ' ').trim();
      const label = `${question ? turn + ' · Toi' : '  └ Mica'} · ${text}`;
      return {
        label: label.slice(0, 160), search: label,
        run() { scrollTop = entryOffset(entries, entry, stdout.columns ?? 80); },
      };
    });
    if (!items.length) { status = 'Aucun message dans cette conversation.'; return; }
    if (/^[1-9]\d*$/.test(filter)) {
      const target = items.find(item => item.label.startsWith(filter + ' ·'));
      if (!target) throw new Error('Numéro d’échange introuvable.');
      return target.run();
    }
    choose('Aller à un message ↑↓', items);
    setInput(filter);
  }
  async function generate(prompt) {
    const compact = prompt === '/compact';
    const { config } = connection;
    const controller = new AbortController();
    active = controller;
    scrollTop = undefined;
    add('Toi', prompt).role = 'user';
    let response, team;
    try {
      const changed = undo.begin();
      const auto = details => {
        if (details.name === 'run_command') add(permissionModes[permissionMode].label, automaticAction(details));
        else showDiff(details, (details.actor ? details.actor + ' · ' : '') + 'Écriture automatique');
      };
      if (agentsEnabled && !compact) {
        const primary = connection.registerPrimary();
        team = createTeam({ routes, primary, execute, maxSteps, permissionMode, plan, signal: controller.signal,
          onChange: changed, onAutoApprove: auto, onUsage: (raw, meta) => conversations.recordUsage(raw, meta),
          onUpdate(id, state) {
            if (id) {
              lastTeam = team;
              const row = team.rows().find(r => r.id === id);
              if (['running','done','partial','failed','cancelled'].includes(state))
                add('Sous-agent ' + id + ' · ' + stateLabel[state], row.provider + '/' + row.model + ' · ' + row.task.slice(0, 100));
            }
            schedule();
          },
        });
      }
      const job = { prompt: compact ? compactPrompt : prompt, execute, maxSteps, history: conversations.history, signal: controller.signal, permissionMode,
        compact, plan, onChange: changed, ...(team && { profile: leaderProfile, execute: team.execute, beforeFinal: team.beforeFinal }),
        onRequestContext(messages, availableTools) {
          requestBytes = contextBytes(messages, availableTools);
          schedule();
        },
        onUsage(raw) {
          lastInput = measuredInput(raw);
          conversations.recordUsage(raw, { model: config.model, provider: usageProvider(config) });
        },
        onAutoApprove: auto,
        onDiscardText() {
          if (response) { entries.splice(entries.indexOf(response), 1); response = undefined; schedule(); }
        },
        onText(chunk) {
          if (team?.pendingReports()) return; // Hide a premature final until the leader has the reports.
          response ??= add('Mica', '');
          response.text += chunk;
          schedule();
        },
        onMessage(text) {
          if (text) {
            response ??= add('Mica', '');
            response.text = text;
            response.role = 'assistant';
          }
          response = undefined;
          schedule();
        },
        onTool({ phase, name, path, error, result }) {
          if (phase === 'start') add('Outil', name === 'run_command' ? name : `${name} ${path || '.'}`);
          else if (name === 'run_command' && !error) {
            const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trimEnd();
            add(`Commande · code ${result.exitCode ?? 'inconnu'}`, output.slice(0, 4096) +
              (result.truncated || output.length > 4096 ? '\n… sortie tronquée' : ''));
          }
          else if (error || name === 'write_file' || name === 'edit_file') add('Outil', error || `Fichier écrit : ${path}`);
        },
      };
      const answer = config.mode === 'account'
        ? await config.client.run({ ...job, model: config.model, effort: config.effort })
        : await runAgent({ ...job, complete: createApiClient(config) });
      try {
        if (compact) { conversations.compact(answer); lastInput = undefined; }
        else conversations.append(prompt, answer, config.model);
      }
      catch { add('Mica', 'Impossible de sauvegarder cet échange sur le disque.'); }
    } catch (error) {
      if (error instanceof AgentLimitError && !compact && !controller.signal.aborted) {
        if (response) entries.splice(entries.indexOf(response), 1);
        add('Mica · Point d’étape', error.checkpoint).role = 'assistant';
        try { conversations.append(prompt, error.checkpoint, config.model); }
        catch { add('Mica', 'Impossible de sauvegarder ce point d’étape.'); }
      } else add('Mica', controller.signal.aborted ? 'Génération interrompue.' : error.message);
    } finally {
      await team?.close();
      active = undefined;
      requestBytes = undefined;
      refreshContext();
      schedule();
    }
  }
  async function submit() {
    const line = input.trim();
    if (line === '/agents' && !connecting) { setInput(''); agentsPage = openAgents(); schedule(); return; }
    if (!line || active || connecting) return;
    setInput('');
    prompts.push(line);
    promptIndex = undefined;
    const [command] = line.split(/\s+/, 1);
    if (command !== '/tree' && command !== '/usage') scrollTop = undefined;
    const arg = line.slice(command.length).trim();
    try {
      if (command === '/exit') close();
      else if (command === '/clear' || command === '/new') {
        entries.length = 0;
        lastTeam = undefined;
        conversations.reset();
        lastInput = undefined;
        refreshContext();
        status = 'Nouvelle conversation';
      }
      else if (command === '/resume') resumeConversation(arg);
      else if (command === '/usage') usagePage = openUsage(conversations.usageSnapshot());
      else if (command === '/undo') {
        if (plan) throw new Error('Quitte le mode Plan avec /plan off pour annuler des écritures.');
        pending('Restauration…', async signal => {
          try { add('Annulation', await undo.restore(execute, signal)); }
          catch (error) { add('Annulation interrompue', error.message); }
        });
      }
      else if (command === '/plan') {
        if (arg && !['on','off'].includes(arg)) throw new Error('Usage : /plan [on|off]');
        plan = arg !== 'off';
        refreshContext();
        status = plan ? 'Plan actif · lecture seule · /plan off pour passer à l’édition' : 'Édition activée';
      }
      else if (command === '/compact') {
        if (!conversations.turns.length) throw new Error('Aucun échange à résumer.');
        if (connection.ready('/compact', false)) await generate('/compact');
      }
      else if (command === '/tree') showTree(arg);
      else if (command === '/connect') connection.connect();
      else if (command === '/settings' || command === '/config') settings();
      else if (command === '/permissions') { if (arg) setPermissions(arg); else showPermissions(); }
      else if (command === '/models' || command === '/model') connection.showModels(arg);
      else if (command === '/thinking') { if (arg) connection.updateEffort(arg); else connection.showEffort(); }
      else if (command === '/help') add('Commandes', commands.map(([name, desc]) => `${name}  ${desc}`).join('\n') +
        '\n\n/connect : Compte ChatGPT ou clé API · /models : catalogue\nEntrée : envoyer ou choisir · Alt+Entrée ou Ctrl+O : nouvelle ligne\nTab : compléter · ↑/↓ : défiler ou choisir · Ctrl+↑/↓ : historique des prompts\nMolette : défiler · Glisser : sélectionner · F2 : mode souris compatible, Maj+glisser · Page ↑/↓ : défiler · Ctrl+Début/Fin : début ou fin de la conversation\nCtrl+U : vider le champ · Échap : fermer ou interrompre · Ctrl+C : interrompre ou quitter');
      else if (command === '/pwd') add('Dossier de travail', workspace);
      else if (command === '/ls') {
        const result = await execute('read_directory', { path: arg || '.' });
        const list = result.entries.map(entry => entry.name + (entry.type === 'directory' ? '/' : ''));
        add('Fichiers', [...list, ...(result.truncated ? ['…'] : [])].join('\n') || 'Dossier vide.');
      } else if (command === '/read') {
        if (!arg) throw new Error('Usage : /read <fichier>');
        add(arg, (await execute('read_file', { path: arg })).content);
      } else if (command.startsWith('/')) add('Mica', 'Commande inconnue. Tape /help.');
      else if (connection.ready(line)) await generate(line);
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
  function scrollBy(lines) {
    if (agentsPage) { agentKey(agentsPage, '', { name: lines < 0 ? 'up' : 'down' }, agentsView()); schedule(); return; }
    if (usagePage) {
      for (let i = 0; i < Math.min(3, Math.abs(lines)); i++) usageKey(usagePage, '', { name: lines < 0 ? 'up' : 'down' });
      schedule(); return;
    }
    if (!chatHeight) return;
    const top = Math.max(0, (scrollTop ?? maxScroll) + lines);
    scrollTop = top >= maxScroll ? undefined : top;
    schedule();
  }
  function handle(text, key = {}) {
    if (!paste && handleMouse(key.sequence)) return;
    if (!paste && key.name === 'f2' && !key.ctrl && !key.meta) {
      captureWheel = !captureWheel;
      stdout.write(captureWheel ? mouseOn : mouseOff + alternateScroll);
      status = captureWheel ? 'Molette active · Maj+glisser pour sélectionner · F2 retour' : 'Sélection native active · Molette ou ↑/↓ pour défiler';
      schedule(); return;
    }
    if (key.name === 'paste-start') { paste = true; return; }
    if (key.name === 'paste-end') { paste = false; return; }
    if (key.name === 'c' && key.ctrl) {
      if (connecting && !connecting.signal.aborted) connecting.abort();
      else if (active && !active.signal.aborted) interrupt();
      else close();
      return;
    }
    if (!paste && key.ctrl && key.name === 'g' && !setup && !chooser && !connecting && !usagePage) {
      agentsPage = agentsPage ? undefined : openAgents(); schedule(); return;
    }
    if (agentsPage) {
      if (!paste && !key.ctrl && !key.meta) {
        const action = agentKey(agentsPage, text, key, agentsView());
        if (action === 'close') agentsPage = undefined;
        else if (action === 'attach') { agentsPage = undefined; connection.attachProvider(); }
        else if (action === 'toggle') { agentsEnabled = !agentsEnabled; refreshContext(); }
        else if (action?.cancel) lastTeam?.cancel(action.cancel);
        else if (action?.remove) routes.remove(action.remove);
      }
      schedule(); return;
    }
    if (usagePage) {
      if (!paste && !key.ctrl && !key.meta && usageKey(usagePage, text, key) === 'close') usagePage = undefined;
      schedule(); return;
    }
    if (key.name === 'escape' && !paste) {
      if (approval) resolveApproval(false);
      else if (connecting) connecting.abort();
      else if (setup || chooser) {
        setInput(connection.cancel() || '');
        setup = chooser = undefined;
        status = undefined;
      } else if (matches().length) menuEnabled = false;
      else if (active) interrupt();
      schedule();
      return;
    }
    if (!paste && key.ctrl && (key.name === 'home' || key.name === 'end')) {
      scrollBy(key.name === 'home' ? -maxScroll : maxScroll);
      return;
    }
    if (!paste && (key.name === 'pageup' || key.name === 'pagedown')) {
      scrollBy((key.name === 'pageup' ? -1 : 1) * Math.max(1, chatHeight - 1));
      return;
    }
    // Windows Terminal sends ordinary cursor keys in alternate-scroll mode.
    // Treat those as scroll commands before prompt editing, preserving a draft.
    if (!paste && !captureWheel && !key.ctrl && !key.meta && !key.shift && ['up','down'].includes(key.name) && !setup && !chooser && !matches().length) {
      scrollBy(key.name === 'up' ? -3 : 3); return;
    }
    if (approval) {
      if (!paste && !key.ctrl && !key.meta && (key.name === 'n' || (key.name === 'o' && approval.visible))) {
        resolveApproval(key.name === 'o');
      }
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
      else if (prompts.length && (captureWheel || key.ctrl || key.meta)) {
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
    stdout.write('\x1b[?1049h\x1b[?2004h\x1b[?7l' + mouseOff + alternateScroll);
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
    if (entered) stdout.write(mouseOff + alternateScroll + '\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?1049l\x1b[?25h');
  }
}
