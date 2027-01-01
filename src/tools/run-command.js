import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const windows = process.platform === 'win32';
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const gitBash = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
const bash = windows ? gitBash : '/bin/bash';
const useBash = !windows || existsSync(gitBash);
const executable = useBash ? bash : path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const commandShell = useBash ? (windows ? 'Git Bash' : 'Bash') : 'Windows PowerShell';

function commandEnvironment() {
  // Avoid forwarding app credentials and interpreter startup hooks such as BASH_ENV.
  const keys = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP'];
  if (windows) keys.push('SystemRoot', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles');
  return Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]]));
}

function capture(stream) {
  const buffer = Buffer.alloc(32 * 1024);
  let length = 0;
  let truncated = false;
  // Drain even after the cap so a verbose process cannot block on its pipe.
  stream.on('data', chunk => {
    const copied = chunk.copy(buffer, length);
    length += copied;
    if (copied < chunk.length) truncated = true;
  });
  return () => ({ text: buffer.toString('utf8', 0, length), truncated });
}

function stopTree(child) {
  if (!child.pid) return;
  if (windows) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    execFile(path.join(system32, 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
      { windowsHide: true, timeout: 3000, env: commandEnvironment() }, error => {
        if (error) child.kill();
      });
  } else {
    // detached creates a separate process group on Unix.
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { child.kill('SIGKILL'); }
  }
}

export async function runCommand({ command, dangerous, risk_reason }, { root, approve, signal, timeoutMs = 60_000 }) {
  signal?.throwIfAborted();
  if (typeof command !== 'string' || !command.trim() || command.length > 4096 ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(command)) {
    throw new Error('Commande attendue sur une seule ligne, sans caractères de contrôle (4 096 caractères max).');
  }
  const approved = await approve?.({ name: 'run_command', command, cwd: root, shell: commandShell,
    ...(typeof dangerous === 'boolean' && { dangerous }),
    ...(typeof risk_reason === 'string' && { riskReason: risk_reason.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 240) }),
  });
  signal?.throwIfAborted();
  if (approved !== true) return { error: 'Commande refusée par l’utilisateur.' };

  const args = useBash ? ['--noprofile', '--norc', '-c', command] : [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' + command,
  ];
  const child = spawn(executable, args, {
    cwd: root, env: commandEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !windows,
  });
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  let timedOut = false;
  function stop() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    timedOut = !signal?.aborted;
    stopTree(child);
    // An orphaned process may still hold an inherited pipe.
    child.stdout.destroy();
    child.stderr.destroy();
  }
  const timer = setTimeout(stop, timeoutMs);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    signal?.throwIfAborted();
    const out = stdout();
    const err = stderr();
    return { exitCode, stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated, timedOut,
      ...(timedOut && { error: 'Délai d’exécution dépassé.' }) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
