import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

// DPAPI binds the encrypted data to the current Windows user. Secrets travel over stdin, not command arguments.
function dpapi(operation, input, signal) {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; ` +
    `$data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ` +
    `$out=[Security.Cryptography.ProtectedData]::${operation}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    '[Console]::Out.Write([Convert]::ToBase64String($out));';
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, signal, timeout: 15_000 }, (error, stdout) => {
        if (error || !stdout.trim()) reject(new Error('Impossible d’utiliser la protection Windows du compte Mica.'));
        else resolve(stdout.trim());
      });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function createAccountStore({ file, protect, unprotect } = {}) {
  if (!file && process.platform !== 'win32') return undefined;
  file ??= path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Mica', 'accounts.json');
  protect ??= (value, signal) => dpapi('Protect', Buffer.from(value).toString('base64'), signal);
  unprotect ??= async (value, signal) => Buffer.from(await dpapi('Unprotect', value, signal), 'base64').toString('utf8');
  return {
    async load(signal) {
      let text;
      try { text = await readFile(file, { encoding: 'utf8', signal }); }
      catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
      const saved = JSON.parse(text);
      if (saved?.version !== 1 || typeof saved.chatgpt !== 'string' || !saved.chatgpt) {
        throw new Error('Format du compte enregistré inconnu.');
      }
      return JSON.parse(await unprotect(saved.chatgpt, signal));
    },
    async save(credential, signal) {
      const chatgpt = await protect(JSON.stringify(credential), signal);
      await mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: 1, chatgpt }, null, 2) + '\n', { flag: 'wx', mode: 0o600, signal });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
      }
    },
  };
}
