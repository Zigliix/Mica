import { ansiColor, oledPalette } from './terminal-colors.js';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const graphemes = text => Array.from(segmenter.segment(text), item => item.segment);
export const clean = text => String(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ')
  .replace(/[\p{Cc}\p{Cf}]/gu, char => ['\n', '\u200d'].includes(char) ? char : '�');

function width(char) {
  const cp = char.codePointAt(0);
  if (/^\p{Mark}+$/u.test(char)) return 0;
  if (/\p{Emoji_Presentation}|\uFE0F|\u20E3/u.test(char) || cp >= 0x1100 && (
    cp <= 0x115f || cp >= 0x2e80 && cp <= 0xa4cf || cp >= 0xac00 && cp <= 0xd7a3 ||
    cp >= 0xf900 && cp <= 0xfaff || cp >= 0xfe10 && cp <= 0xfe6f ||
    cp >= 0xff01 && cp <= 0xff60 || cp >= 0xffe0 && cp <= 0xffe6 || cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}
const size = text => graphemes(text).reduce((sum, char) => sum + width(char), 0);

export function wrap(text, columns, caret) {
  const lines = [''];
  let col = 0;
  let index = 0;
  let cursor;
  const next = () => { lines.push(''); col = 0; };
  for (let char of graphemes(clean(text))) {
    const length = char.length;
    if (char === '\n') {
      if (index === caret) cursor = { x: col, y: lines.length - 1 };
      next();
    } else {
      if (width(char) > columns) char = '�';
      if (col + width(char) > columns) next();
      if (index === caret) cursor = { x: col, y: lines.length - 1 };
      lines[lines.length - 1] += char;
      col += width(char);
    }
    index += length;
  }
  if (caret !== undefined && !cursor) cursor = { x: col, y: lines.length - 1 };
  return { lines, cursor };
}

const tones = oledPalette.slice(2).map(color => ansiColor(color));
// Paint each changed row independently; background is set once by the terminal renderer.
function formatRow(row, styles) {
  let output = '\x1b[22m' + tones[0];
  let previous = 0;
  row.forEach((char, i) => {
    if (!char) return;
    const style = styles[i];
    if (style !== previous) {
      if (style === 3 || previous === 3) output += style === 3 ? '\x1b[1m' : '\x1b[22m';
      output += tones[style === 3 ? 0 : style];
      previous = style;
    }
    output += char;
  });
  return output;
}

export function layout(w, h, state) {
  const grid = Array.from({ length: h }, () => Array(w).fill(' '));
  const styles = grid.map(() => Array(w).fill(0));
  const put = (x, y, text, limit = w - x, style = 0) => {
    if (y < 0 || y >= h || x < 0) return;
    const edge = Math.min(w, x + limit);
    for (const char of graphemes(clean(text).split('\n')[0])) {
      const n = width(char);
      if (!n) continue;
      if (x + n > edge) break;
      styles[y][x] = style;
      grid[y][x++] = char;
      if (n === 2) grid[y][x++] = '';
    }
  };
  const center = (y, text, style) => put(Math.max(0, Math.floor((w - size(text)) / 2)), y, text, w, style);
  const result = (cursor, maxScroll = 0) => ({
    rows: grid.map(row => row.join('')), styledRows: grid.map((row, i) => formatRow(row, styles[i])), cursor, maxScroll,
  });
  if (w < 10 || h < 6) {
    put(0, 0, 'Terminal trop petit', w, 1);
    return result(null);
  }

  const inset = Math.max(2, Math.floor(w * 0.06));
  const column = Math.min(76, w - inset * 2);
  const x = Math.floor((w - column) / 2);
  const promptX = 2;
  const room = w - promptX * 2;
  const { input, caret, hint, prefix = '', secret, entries, menu, menuFocus = 0, scroll, model, effort, busy, awaitingApproval } = state;
  const prefixText = secret ? prefix + '•'.repeat(graphemes(input.slice(0, caret)).length) : prefix + input.slice(0, caret);
  const value = prefix + (secret ? '•'.repeat(graphemes(input).length) : input);
  const isPlaceholder = !value;
  const { lines, cursor } = wrap(value || hint, room, isPlaceholder ? 0 : prefixText.length);
  const promptHeight = Math.min(lines.length, Math.max(1, Math.floor(h * 0.35)), h - 3);
  const dock = h - 2;
  const py = Math.max(1, dock - promptHeight + 1);
  const start = Math.min(Math.max(0, cursor.y - promptHeight + 1), lines.length - promptHeight);
  const menuLimit = Math.min(7, Math.max(0, py - 2));
  const menuStart = Math.max(0, menuFocus - menuLimit + 1);
  const menuLines = menu.slice(menuStart, menuStart + menuLimit);
  const menuY = py - menuLines.length;
  const chatTop = h >= 15 ? 3 : 1;
  const area = Math.max(0, menuY - chatTop - 1);
  let maxScroll = 0;

  if (!entries.length && menuY >= 4) {
    const titleY = Math.max(0, Math.min(menuY - 4, Math.floor(h * 0.39)));
    center(titleY, 'Mica', 3);
    const modelName = model || 'Modèle non configuré';
    const combined = `${modelName}  /  ${effort || 'Effort par défaut'}`;
    if (size(combined) <= w - 2) center(titleY + 2, combined, 1);
    else for (const [i, line] of wrap(modelName, Math.max(1, w - 2)).lines.slice(0, 2).entries()) center(titleY + 2 + i, line, 1);
  } else if (entries.length && area) {
    const transcript = entries.flatMap(({ label, text }, index) => [
      ...(index ? [['', 0]] : []),
      ...(label ? wrap(label, column).lines.map(line => [line, label === 'Mica' ? 2 : 1]) : []),
      ...wrap(text, column).lines.map(line => [line, 0]),
    ]);
    if (busy) transcript.push(['', 0], ['Génération… Échap pour interrompre', 1]);
    maxScroll = Math.max(0, transcript.length - area);
    const end = transcript.length - Math.min(maxScroll, scroll);
    const visible = transcript.slice(Math.max(0, end - area), end);
    visible.forEach(([line, style], i) => put(x, chatTop + i, line, column, style));
  }

  menuLines.forEach((line, i) => put(promptX, menuY + i, line, room, line.startsWith('›') ? 2 : 1));
  lines.slice(start, start + promptHeight).forEach((line, i) => {
    put(promptX, py + i, line, room, isPlaceholder && !awaitingApproval ? 1 : 0);
  });
  return result({ x: promptX + Math.min(cursor.x, room - 1), y: py + cursor.y - start }, maxScroll);
}
