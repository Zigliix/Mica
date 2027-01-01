import { parseArgs } from 'node:util';
import path from 'node:path';
import { isSea } from 'node:sea';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import process from 'node:process';
import { createRoutes, createTeam, leaderProfile } from './subagents.js';
import { AgentLimitError, defaultMaxSteps, validateMaxSteps } from './agent.js';
import { stateLabel } from './agents-page.js';
import { createWorkspace } from './workspace.js';
import { createPreferences } from './preferences.js';
import { createConversations, compactPrompt } from './conversations.js';
import { usageProvider } from './usage-data.js';
import { createUndo } from './undo.js';
import { automaticAction, parsePermissionMode, permissionModes, riskNotice } from './permissions.js';
import { startTui } from './tui.js';
import { terminalDiff } from './diff.js';

// Model and file content must not emit terminal escape sequences.
const plain = text => String(text).replace(/[^\S \n\t]|[\p{Cc}\p{Cf}]/gu, char =>
  char === '\n' || char === '\t' ? char : `\\u{${char.codePointAt(0).toString(16)}}`);
const help = '/agents  •  /tree [numéro]  •  /resume [filtre]  •  /clear  •  /pwd  •  /ls [dossier]  •  /read <fichier>  •  /permissions [ask|auto|full]  •  /help  •  /exit\nOu tape une demande en langage naturel pour utiliser l’IA.';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' },
    workspace: { type: 'string', default: '.' },
    'max-steps': { type: 'string', default: String(defaultMaxSteps) },
    'base-url': { type: 'string' },
    model: { type: 'string' },
    permissions: { type: 'string' },
    'no-agents': { type: 'boolean', default: false },
  } });
  if (values.help) {
    console.log('Usage : ' + (isSea() ? 'mica' : 'npm start --') + ' [--workspace chemin] [--max-steps 64] [--base-url URL] [--model nom] [--no-agents] [--permissions ask|auto|full] ["Ta demande"]');
    console.log(help);
    return;
  }
  const maxSteps = validateMaxSteps(Number(values['max-steps']));
  const initialPrompt = positionals.join(' ').trim();
  if ((!initialPrompt || ['/usage','/agents'].includes(initialPrompt)) && process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb') {
    return startTui({ directory: values.workspace, maxSteps,
      baseUrl: values['base-url'], model: values.model, permissions: values.permissions, initialPage: initialPrompt.slice(1), enableAgents: !values['no-agents'] });
  }
  // Explicit slash command also works in scripts/pipes, without credentials or raw mode.
  if (initialPrompt === '/agents') return console.log('Aucun sous-agent dans ce processus. Ouvre /agents dans la session interactive de Mica.');
  if (initialPrompt === '/usage') return console.log(plain(createConversations(values.workspace).usageReport()));
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const preferences = interactive ? createPreferences(values.workspace) : undefined;
  const conversations = interactive ? createConversations(values.workspace) : undefined;
  let permissionMode = parsePermissionMode(values.permissions ?? 'ask');
  if (interactive && values.permissions === undefined) {
    try { permissionMode = preferences.permissions(); }
    catch { console.error('Préférences illisibles. Confirmation systématique activée.'); }
  }
  let muted = false;
  let rl;
  const exit = new AbortController();
  if (interactive) {
    // Avoid terminal echo and readline history while entering the API key.
    const output = new Writable({ write(chunk, encoding, callback) {
      if (!muted) process.stderr.write(chunk, encoding);
      callback();
    } });
    Object.defineProperty(output, 'columns', { get: () => process.stderr.columns });
    rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
    rl.on('close', () => exit.abort());
    rl.on('SIGINT', () => rl.close());
  }
  const question = (text, signal) => rl.question(text, { signal: signal ? AbortSignal.any([signal, exit.signal]) : exit.signal });
  const approve = async details => {
    if (!interactive || exit.signal.aborted) return false;
    const { name, command, cwd, shell, path, exists } = details;
    if (details.actor) console.error('Sous-agent ' + plain(details.actor));
    if (name === 'run_command') {
      process.stderr.write(`\nCommande proposée · ${shell} · ${plain(cwd)}\nAccès système avec tes droits. Sortie transmise au modèle.\n${plain(riskNotice(details))}\n\n${plain(command)}\n`);
      return (await question('Exécuter cette commande ? [o/N] ', details.signal)).trim().toLowerCase() === 'o';
    }
    process.stderr.write(`\n${exists ? 'Remplacer' : 'Créer'} ${JSON.stringify(plain(path))} ?\n`);
    process.stderr.write(terminalDiff(details, plain, process.stderr.isTTY) + '\n');
    return (await question('Autoriser cette écriture ? [o/N] ', details.signal)).trim().toLowerCase() === 'o';
  };
  const routes = createRoutes();
  let primary, activeModel, activeProvider, lastTeam;
  const undo = interactive ? createUndo(values.workspace) : undefined;
  let plan = false;
  const execute = await createWorkspace(values.workspace, approve).catch(error => {
    rl?.close();
    throw error;
  });
  async function ask(prompt, compact = false) {
    if (!primary) {
      if (!interactive && (!values['base-url'] || !values.model)) {
        throw new Error('Hors terminal interactif, indique --base-url et --model pour un serveur sans clé.');
      }
      const baseUrl = values['base-url'] ?? ((await question('URL API [https://api.openai.com/v1] : ')).trim() || 'https://api.openai.com/v1');
      const connection = { mode: 'api', provider: 'openai', baseUrl };
      let saved;
      try { saved = preferences?.profile(connection); }
      catch { console.error('Modèle enregistré indisponible.'); }
      const model = values.model ?? (saved?.model || (await question('Modèle [gpt-4.1-mini] : ')).trim() || 'gpt-4.1-mini');
      const needsKey = new URL(baseUrl).hostname === 'api.openai.com';
      let apiKey;
      if (interactive) {
        process.stderr.write(needsKey ? 'Clé API (saisie masquée) : ' : 'Clé API (saisie masquée, Entrée si inutile) : ');
        muted = true;
        try {
          apiKey = (await question('')).trim();
        } finally {
          muted = false;
          process.stderr.write('\n');
        }
      }
      if (needsKey && !apiKey) throw new Error('Une clé est requise pour l’API OpenAI.');
      const effort = saved?.model === model ? saved.effort : '';
      primary = routes.attach({ ...connection, key: apiKey, model, effort });
      activeModel = model;
      activeProvider = usageProvider(connection);
      if (interactive && !values.model && !saved?.model) {
        try { preferences.setProfile({ ...connection, model, effort }); }
        catch { console.error('Impossible de sauvegarder le modèle.'); }
      }
    }
    const changed = undo?.begin();
    const auto = details => {
      console.error(plain((details.actor ? details.actor + ' · ' : '') + automaticAction(details)));
      if (interactive && details.name !== 'run_command') console.error(terminalDiff(details, plain, true));
    };
    const counted = conversations && ((raw, meta) => conversations.recordUsage(raw, meta));
    const team = compact || values['no-agents'] ? undefined : createTeam({ routes, primary, execute, permissionMode, plan,
      maxSteps, signal: exit.signal, onChange: changed, onAutoApprove: auto, onUsage: counted,
      onUpdate(id, state) {
        if (id) { lastTeam = team; if (state !== 'queued') console.error(plain('Sous-agent ' + id + ' · ' + stateLabel[state])); }
      } });
    let answer;
    try {
      answer = await routes.resolve(primary).run({ prompt, execute: team?.execute ?? execute, permissionMode, signal: exit.signal, compact, plan,
        ...(team && { profile: leaderProfile, beforeFinal: team.beforeFinal }), onUsage: counted && (raw => counted(raw, { model: activeModel, provider: activeProvider })),
        onChange: changed, history: conversations?.history, onAutoApprove: auto, maxSteps });
    } catch (error) {
      if (!(error instanceof AgentLimitError)) throw error;
      if (compact) throw error; // Never replace a complete history with an interrupted compaction.
      answer = error.checkpoint;
      if (!interactive) process.exitCode = 1;
    } finally { await team?.close(); }
    console.log(plain(answer));
    try { if (compact) conversations.compact(answer); else conversations?.append(prompt, answer, activeModel); }
    catch { console.error('Impossible de sauvegarder cet échange sur le disque.'); }
  }
  async function resumeConversation(filter) {
    const saved = conversations.list().filter(item => item.label.toLowerCase().includes(filter.toLowerCase()));
    if (!saved.length) return console.log('Aucune conversation trouvée pour ce projet.');
    saved.forEach(({ label }, index) => console.log(`${index + 1}. ${plain(label)}`));
    const value = (await question('Numéro de conversation (Entrée pour annuler) : ')).trim();
    if (!value) return;
    const item = saved[Number(value) - 1];
    if (!item) throw new Error('Numéro de conversation invalide.');
    lastTeam = undefined;
    for (const { prompt, answer } of conversations.resume(item.file)) {
      console.log(`Toi> ${plain(prompt)}\nMica> ${plain(answer)}`);
    }
  }
  try {
    if (initialPrompt) return await ask(initialPrompt);
    console.log(`Mica Code — dossier : ${plain(path.resolve(values.workspace))}\n${help}`);
    if (!interactive) return;
    while (!exit.signal.aborted) {
      try {
        const line = (await question(`[${permissionModes[permissionMode].label}] agent> `)).trim();
        if (!line) continue;
        if (line === '/exit') break;
        if (line === '/help') {
          console.log(help);
          console.log('/usage  •  /compact  •  /undo  •  /plan [on|off]');
        } else if (line === '/usage') console.log(conversations.usageReport());
        else if (line === '/agents') console.log(plain(lastTeam?.rows().map(j => j.id + ' · ' + stateLabel[j.state] + ' · ' + j.model + ' · ' + j.task + '\n' + j.result).join('\n') || 'Aucun sous-agent lancé.'));
        else if (line === '/undo') {
          if (plan) throw new Error('Quitte le mode Plan avec /plan off.');
          console.log(plain(await undo.restore(execute)));
        } else if (line === '/compact') {
          if (!conversations.turns.length) throw new Error('Aucun échange à résumer.');
          await ask(compactPrompt, true);
        } else if (['/plan', '/plan on', '/plan off'].includes(line)) {
          plan = line !== '/plan off';
          console.log(plan ? 'Plan actif · lecture seule · /plan off pour passer à l’édition' : 'Édition activée');
        } else if (line === '/clear' || line === '/new') {
          conversations.reset(); lastTeam = undefined;
          console.log('Nouvelle conversation');
        } else if (line === '/tree' || line.startsWith('/tree ')) {
          const turns = conversations.turns;
          if (!turns.length) { console.log('Aucun message dans cette conversation.'); continue; }
          const arg = line.slice(5).trim();
          if (!arg) turns.forEach(({ prompt }, i) => console.log(`${i + 1} · ${plain(prompt.replace(/\s+/g, ' ').slice(0, 100))}`));
          const value = arg || (await question('Numéro d’échange (Entrée pour annuler) : ')).trim();
          if (!value) continue;
          const turn = turns[Number(value) - 1];
          if (!turn) throw new Error('Numéro d’échange introuvable.');
          console.log(`Toi> ${plain(turn.prompt)}\nMica> ${plain(turn.answer)}`);
        } else if (line === '/resume' || line.startsWith('/resume ')) {
          await resumeConversation(line.slice('/resume'.length).trim());
        } else if (line === '/permissions' || line.startsWith('/permissions ')) {
          const value = line.slice('/permissions'.length).trim();
          if (value) {
            permissionMode = parsePermissionMode(value);
            preferences.setPermissions(permissionMode);
          }
          for (const [mode, option] of Object.entries(permissionModes)) {
            console.log(`${permissionMode === mode ? '•' : ' '} ${mode} · ${option.label} · ${option.description}`);
          }
        } else if (line === '/ls' || line.startsWith('/ls ')) {
          const { entries, truncated } = await execute('read_directory', { path: line.slice(3).trim() || '.' });
          for (const entry of entries) console.log(plain(entry.name) + (entry.type === 'directory' ? '/' : ''));
          if (truncated) console.log('… (liste tronquée)');
        } else if (line === '/pwd') {
          console.log(plain((await execute('read_directory', {})).cwd));
        } else if (line === '/read' || line.startsWith('/read ')) {
          const file = line.slice(5).trim();
          if (!file) throw new Error('Usage : /read <fichier>');
          console.log(plain((await execute('read_file', { path: file })).content));
        } else if (line.startsWith('/')) {
          console.error('Commande inconnue. Tape /help.');
        } else {
          try {
            await ask(line);
          } catch (error) {
            primary = undefined;
            throw error;
          }
        }
      } catch (error) {
        if (!exit.signal.aborted) console.error(`Erreur : ${plain(error.message)}`);
      }
    }
  } catch (error) {
    if (!exit.signal.aborted) throw error;
  } finally {
    rl?.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(`Erreur : ${plain(error.message)}`);
  process.exitCode = 1;
}
