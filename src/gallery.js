import { emitKeypressEvents } from 'node:readline';
import process from 'node:process';
import { paintGallery, themes } from './gallery-layout.js';

const { stdin, stdout } = process;
const initial = process.argv[2];
if (initial === '--help' || initial === '-h') {
  console.log(`Usage : npm run gallery -- [1-${themes.length}]\n←/→ : changer de design · O : OLED · Espace : accueil/conversation · Q : quitter`);
} else if (!stdin.isTTY || !stdout.isTTY || process.env.TERM === 'dumb') {
  console.error('Ouvre la galerie dans un terminal interactif (par exemple Windows Terminal).');
  process.exitCode = 1;
} else if (initial !== undefined && (!/^[1-9]\d*$/.test(initial) || Number(initial) > themes.length)) {
  console.error(`Indique un numéro de design entre 1 et ${themes.length}.`);
  process.exitCode = 1;
} else {
  let index = initial === undefined ? 0 : Number(initial) - 1;
  let demo = false;
  let closed = false;
  const wasRaw = Boolean(stdin.isRaw);
  function draw() {
    if (!closed) stdout.write(paintGallery({ width: stdout.columns || 80, height: stdout.rows || 24, index, demo }));
  }
  function close() {
    if (closed) return;
    closed = true;
    stdin.off('keypress', keypress);
    stdin.off('end', close);
    stdout.off('resize', draw);
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
    stdout.write('\x1b[0m\x1b[?7h\x1b[?1049l\x1b[?25h');
    stdin.setRawMode(wasRaw);
    stdin.pause();
  }
  function keypress(text, key = {}) {
    if (key.name === 'q' || key.name === 'escape' || (key.ctrl && key.name === 'c')) return close();
    if (key.name === 'space' || key.name === 'return') demo = !demo;
    else if (key.name === 'left' || key.name === 'right') {
      index = (index + (key.name === 'left' ? -1 : 1) + themes.length) % themes.length;
    } else if (key.name === 'o') index = themes.findIndex(theme => theme.signature === 'oled');
    else if (text && /^[0-9]$/.test(text)) index = text === '0' ? 9 : Number(text) - 1;
    else return;
    draw();
  }
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.on('keypress', keypress);
  stdin.on('end', close);
  stdout.on('resize', draw);
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  stdin.resume();
  stdout.write('\x1b[?1049h\x1b[?25l\x1b[?7l');
  draw();
}
