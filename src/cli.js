import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import process from 'node:process';
import { createClient, runAgent } from './agent.js';
import { createWorkspace } from './workspace.js';
import { startTui } from './tui.js';

// Model and file content must not emit terminal escape sequences.
const plain = text => String(text).replace(/[^\S \n\t]|[\p{Cc}\p{Cf}]/gu, char =>
  char === '\n' || char === '\t' ? char : `\\u{${char.codePointAt(0).toString(16)}}`);
const help = '/ls [dossier]  •  /read <fichier>  •  /help  •  /exit\nOu tape une demande en langage naturel pour utiliser l’IA.';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' },
    workspace: { type: 'string', default: '.' },
    'max-steps': { type: 'string', default: '8' },
    'base-url': { type: 'string' },
    model: { type: 'string' },
  } });
  if (values.help) {
    console.log('Usage : npm start -- [--workspace chemin] [--max-steps 8] [--base-url URL] [--model nom] ["Ta demande"]');
    console.log(help);
    return;
  }
  const initialPrompt = positionals.join(' ').trim();
  if (!initialPrompt && process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb') {
    return startTui({ directory: values.workspace, maxSteps: Number(values['max-steps']),
      baseUrl: values['base-url'], model: values.model });
  }
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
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
  const question = text => rl.question(text, { signal: exit.signal });
  const approve = async ({ path, content, exists }) => {
    if (!interactive || exit.signal.aborted) return false;
    process.stderr.write(`\n${exists ? 'Remplacer' : 'Créer'} ${JSON.stringify(plain(path))} ?\n`);
    process.stderr.write(`--- Nouveau contenu (${Buffer.byteLength(content)} octets) ---\n${plain(content)}\n--- Fin ---\n`);
    return (await question('Autoriser cette écriture ? [o/N] ')).trim().toLowerCase() === 'o';
  };
  let complete;
  const execute = await createWorkspace(values.workspace, approve).catch(error => {
    rl?.close();
    throw error;
  });
  async function ask(prompt) {
    if (!complete) {
      if (!interactive && (!values['base-url'] || !values.model)) {
        throw new Error('Hors terminal interactif, indique --base-url et --model pour un serveur sans clé.');
      }
      const baseUrl = values['base-url'] ?? ((await question('URL API [https://api.openai.com/v1] : ')).trim() || 'https://api.openai.com/v1');
      const model = values.model ?? ((await question('Modèle [gpt-4.1-mini] : ')).trim() || 'gpt-4.1-mini');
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
      complete = createClient({ baseUrl, apiKey, model });
    }
    console.log(plain(await runAgent({ prompt, complete, execute, maxSteps: Number(values['max-steps']) })));
  }
  try {
    if (initialPrompt) return await ask(initialPrompt);
    console.log(`Mica — dossier : ${plain(values.workspace)}\n${help}`);
    if (!interactive) return;
    while (!exit.signal.aborted) {
      try {
        const line = (await question('agent> ')).trim();
        if (!line) continue;
        if (line === '/exit') break;
        if (line === '/help') {
          console.log(help);
        } else if (line === '/ls' || line.startsWith('/ls ')) {
          const { entries, truncated } = await execute('list_files', { path: line.slice(3).trim() || '.' });
          for (const entry of entries) console.log(plain(entry.name) + (entry.type === 'directory' ? '/' : ''));
          if (truncated) console.log('… (liste tronquée)');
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
            complete = undefined;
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
