import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync, readdirSync, renameSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(root, 'dist');
const output = path.join(dist, 'mica.exe');

function checkDirectory(dir) {
  mkdirSync(dir, { recursive: true });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Invalid build directory: ' + dir);
}

export function smoke(exe, cwd) {
  // No network, no sign-in, no real usage-history reads.
  const env = { ...process.env, PATH: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') };
  delete env.NODE_OPTIONS;
  const invoke = args => execFileSync(exe, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  if (!invoke(['--help']).includes('Usage : mica')) throw Error('Built application failed --help.');
  if (!invoke(['/agents']).includes('session interactive')) throw Error('Built application failed /agents.');
  const startup = invoke([]);
  if (!startup.includes('Mica Code') || !startup.includes(cwd)) throw Error('Built application failed offline startup.');
}

export function buildWindows() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  // SEA's ESM/VFS support makes a single EXE possible without npm dependencies or a custom bundler.
  if (process.platform !== 'win32' || major < 26 || (major === 26 && minor < 12)) {
    throw Error('Building mica.exe requires Windows and Node.js 26.12 or later.');
  }
  checkDirectory(dist);
  const assets = {};
  function add(relative) {
    const full = path.join(root, relative);
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Invalid bundled file: ' + relative);
    assets[relative.replaceAll('\\', '/')] = full;
  }
  function visit(relative) {
    const directory = path.join(root, relative);
    if (lstatSync(directory).isSymbolicLink()) throw Error('Invalid source directory: ' + relative);
    for (const e of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(relative, e.name);
      if (e.isDirectory()) visit(file);
      else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) {
        add(file);
        execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'inherit', windowsHide: true });
      }
    }
  }
  visit('src');
  add('package.json');
  add('assets/mascot.svg');
  // SEA's VFS root contains the bootstrap; other modules retain their original
  // paths and import.meta.url. Include only code, package metadata and public art.
  const stage = mkdtempSync(path.join(dist, '.build-'));
  const checkDir = mkdtempSync(path.join(tmpdir(), 'mica-smoke-'));
  try {
    const main = path.join(stage, 'entry.mjs');
    const config = path.join(stage, 'sea.json');
    const exe = path.join(stage, 'mica.exe');
    writeFileSync(main, "import './src/cli.js';\n", { flag: 'wx' });
    writeFileSync(config, JSON.stringify({
      main, output: exe, mainFormat: 'module', disableExperimentalSEAWarning: true,
      useVfs: true, useSnapshot: false, useCodeCache: false, execArgvExtension: 'none', assets,
    }), { flag: 'wx' });
    console.log('Building standalone Mica (' + process.version + ')...');
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    execFileSync(process.execPath, ['--build-sea=' + config], { env, stdio: 'inherit', cwd: root, windowsHide: true });
    smoke(exe, checkDir);
    renameSync(exe, output);
    console.log('Build OK: ' + output + ' (' + (statSync(output).size / 1048576).toFixed(1) + ' MiB)');
    return output;
  } finally {
    // These are uniquely created, known directories; never delete the repository or user data.
    if (path.dirname(realpathSync(stage)) !== realpathSync(dist)) throw Error('Unexpected build staging directory.');
    if (path.dirname(realpathSync(checkDir)) !== realpathSync(tmpdir())) throw Error('Unexpected smoke directory.');
    rmSync(stage, { recursive: true, force: true });
    rmSync(checkDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { buildWindows(); } catch (e) { console.error('Build failed: ' + e.message); process.exitCode = 1; }
}
