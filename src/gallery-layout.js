import { ansiColor, oledPalette } from './terminal-colors.js';

// Palette order: background, raised surface, text, muted text, accent.
export const themes = [
  { name: 'Charbon', palette: ['101011', '26211d', 'f7eee2', 'b8a99b', 'ffb454'], dock: 'wide', title: 'center', offset: 0.38, marker: '›', signature: 'ember' },
  { name: 'Halo', palette: ['171720', '20202d', 'e0ddea', '9996ad', 'b4a9cf'], dock: 'center', title: 'center', offset: 0.30, marker: '›' },
  { name: 'Studio', palette: ['172025', '202d35', 'd8e3e7', '91a6b0', '97b8cc'], dock: 'left', title: 'left', offset: 0.26, marker: '›' },
  { name: 'Encre', palette: ['151413', '201e1b', 'e9e2d5', 'a49b8b', 'cec1a8'], dock: 'line', title: 'left', offset: 0.40, marker: '>' },
  { name: 'Atelier', palette: ['181b24', '242834', 'dce0ea', '97a0b7', '9daed7'], dock: 'center', title: 'rail', offset: 0.33, marker: '›' },
  { name: 'Papier de nuit', palette: ['211b19', '2d2320', 'eee2d5', 'b09c91', 'c5a68f'], dock: 'center', title: 'reading', offset: 0.24, marker: '›' },
  { name: 'Basalte', palette: ['111724', '1d2b45', 'edf4ff', 'a4b3ce', '83aaff'], dock: 'bare', title: 'bottom', offset: 1, marker: '›', signature: 'cobalt' },
  { name: 'Marée', palette: ['131d24', '1d2b34', 'dbe5e8', '91a7af', '8eb6bf'], dock: 'band', title: 'left', offset: 0.27, marker: '›' },
  { name: 'Signal', palette: ['181d19', '212a24', 'dce6dd', '96a89b', 'a0bd9f'], dock: 'bare', title: 'signal', offset: 0.34, marker: '›' },
  { name: 'Ligne claire', palette: ['1d1b20', '27242a', 'e6dfe8', 'a79cac', 'c3adc6'], dock: 'keyline', title: 'compact', offset: 0.42, marker: '›' },
  { name: 'OLED', palette: oledPalette, dock: 'bare', title: 'center', offset: 0.39, marker: '›', signature: 'oled' },
];

// The gallery uses only single-cell characters. Coordinates are zero-based.
export function paintGallery({ width, height, index, demo }) {
  const theme = themes[index];
  const [bg, surface, fg, dim, accent] = theme.palette;
  const rows = Array.from({ length: height }, () => Array.from({ length: width }, () => [' ', fg, bg]));
  const fill = (x, y, w, h, color) => {
    for (let j = Math.max(y, 0); j < Math.min(y + h, height); j++) {
      for (let i = Math.max(x, 0); i < Math.min(x + w, width); i++) rows[j][i][2] = color;
    }
  };
  const text = (x, y, value, color = fg, bold = false) => {
    if (!rows[y]) return;
    let i = x;
    for (const char of value) {
      if (i >= width) break;
      if (i >= 0) { rows[y][i][0] = char; rows[y][i][1] = color; rows[y][i][3] = bold; }
      i++;
    }
  };
  const center = (y, value, color, bold) => text(Math.max(0, Math.floor((width - value.length) / 2)), y, value, color, bold);
  const line = (x, y, length, color = surface) => text(x, y, '─'.repeat(Math.max(0, length)), color);
  const inset = Math.max(2, Math.floor(width * 0.06));
  const contentWidth = Math.min(theme.title === 'reading' ? 56 : 76, width - inset * 2);
  const centered = ['center', 'reading', 'rail', 'compact'].includes(theme.title);
  const left = centered ? Math.floor((width - contentWidth) / 2) : inset;
  const centeredDock = theme.signature === 'ember' || ['center', 'keyline'].includes(theme.dock);
  const dockWidth = Math.min(width - inset * 2, theme.signature === 'ember' ? 68 : theme.dock === 'left' ? 66 : centeredDock ? 76 : width);
  const dockX = theme.signature === 'oled' ? 2 : centeredDock ? Math.floor((width - dockWidth) / 2) : inset;
  const dockY = height - 6;
  const fieldMeta = 'modèle de démo  /  effort moyen';
  function input(y, value = 'Décris ce que tu veux faire…') {
    if (theme.signature === 'ember') fill(dockX, y, dockWidth, 1, surface);
    else if (['wide', 'center', 'left', 'keyline', 'band'].includes(theme.dock)) {
      fill(theme.dock === 'band' ? 0 : dockX, y - 1, theme.dock === 'band' ? width : dockWidth, 3, surface);
    }
    if (theme.dock === 'line') line(dockX, y - 2, dockWidth, dim);
    if (theme.dock === 'keyline') line(dockX, y - 2, Math.min(7, dockWidth), accent);
    const dx = dockX + (theme.dock === 'bare' ? 0 : 2);
    if (theme.signature !== 'oled') text(dx, y, theme.marker, accent, true);
    text(dx + (theme.signature === 'oled' ? 0 : 3), y, value, demo ? fg : dim);
  }
  if (width < 30 || height < 13) {
    text(0, 0, 'Agrandis le terminal', accent);
    text(0, 1, `${index + 1}/${themes.length} · ${theme.name}`, fg);
    text(0, 3, '← → changer  Q quitter', dim);
  } else {
    if (demo) {
      const top = Math.max(1, Math.min(3, height - 19));
      const labelX = theme.title === 'rail' ? left + 2 : left;
      const bodyX = theme.title === 'rail' ? left + 2 : theme.name === 'Encre' && width > 50 ? left + 8 : left;
      const remaining = width - bodyX - inset;
      text(labelX, top, 'Toi', dim);
      text(bodyX, top + 1, 'Résume la structure de ce projet.'.slice(0, remaining));
      text(labelX, top + 3, 'Mica', accent, Boolean(theme.signature));
      if (theme.title === 'rail') for (let y = top + 3; y < Math.min(dockY - 2, top + 13); y++) text(left, y, '│', accent);
      const body = [
        ['Mica sépare l’interface de la boucle agent.', fg],
        ['Lecture  ·  src/cli.js', dim],
        ['', dim],
        ['src/', accent],
        ['  cli.js          Lance la session', fg],
        ['  agent.js        Dialogue avec le modèle', fg],
        ['  workspace.js    Gère les fichiers', fg],
        ['', dim],
        ['Tu veux que je détaille une de ces parties ?', fg],
      ];
      body.slice(0, Math.max(0, dockY - top - 5)).forEach(([value, color], i) => {
        if (value) text(bodyX, top + 4 + i, value.slice(0, remaining), color);
      });
      input(dockY, 'Explique la boucle agent');
    } else {
      const y = Math.max(1, Math.min(dockY - 5, Math.floor(height * theme.offset)));
      if (theme.title === 'bottom') {
        text(dockX, dockY - 2, 'Mica', fg, true);
        if (width >= 45) {
          text(dockX + 6, dockY - 2, '·', accent);
          text(dockX + 8, dockY - 2, fieldMeta, dim);
        }
        input(dockY);
      } else if (theme.title === 'compact') {
        center(y, 'Mica', accent);
        input(y + 3);
        center(y + 5, fieldMeta, dim);
      } else if (theme.title === 'center') {
        center(y, theme.name === 'Halo' ? 'M i c a' : 'Mica', theme.signature ? fg : accent, Boolean(theme.signature));
        center(y + 2, fieldMeta, dim);
        input(dockY);
      } else {
        if (theme.title === 'rail') for (let row = y; row < y + 4; row++) text(left, row, '│', accent);
        const x = left + (theme.title === 'rail' ? 2 : 0);
        if (theme.title === 'signal') text(x, y, '•  Mica', accent);
        else text(x, y, 'Mica', accent);
        text(x, y + 1, fieldMeta, dim);
        if (theme.title === 'reading') line(x, y + 3, Math.min(contentWidth, 36));
        else if (width >= 42) text(x, y + 3, '/ pour les commandes, ou écris un prompt.', dim);
        input(dockY);
      }
    }
    const counter = `${String(index + 1).padStart(2, '0')} / ${themes.length}  ·  ${theme.name}`;
    text(inset, height - 3, counter, accent);
    const legend = width >= 70
      ? `← →  design    Espace  ${demo ? 'accueil' : 'conversation'}    Q  quitter`
      : `← →   Espace   Q`;
    const legendX = width - inset - legend.length;
    if (legendX > inset + counter.length) text(legendX, height - 3, legend, dim);
    else text(inset, height - 2, legend, dim);
  }
  let frame = '\x1b[H';
  let oldBg, oldFg, oldBold = false;
  rows.forEach((row, i) => {
    if (i) frame += `\x1b[${i + 1};1H`;
    for (const [char, color, background, bold = false] of row) {
      if (oldBold !== bold) { frame += bold ? '\x1b[1m' : '\x1b[22m'; oldBold = bold; }
      if (oldBg !== background) { frame += ansiColor(background, true); oldBg = background; }
      if (oldFg !== color) { frame += ansiColor(color); oldFg = color; }
      frame += char;
    }
  });
  return frame + '\x1b[0m';
}
