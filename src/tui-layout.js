import { ansiColor, oledPalette } from './terminal-colors.js';
import { contextFooter } from './context-meter.js';
import { paintAgents } from './agents-page.js';
import { paintUsage } from './usage-page.js';
import { mascot } from './mascot.js';
import { diffColors, diffStyle } from './diff.js';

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

// Scrolling a long conversation should only rewrap new or changed messages.
const wrappedEntries = new WeakMap();
const promptX = 2;
export function entryOffset(entries, target, width) {
  let offset = 0;
  for (const entry of entries) {
    if (entry === target) return offset;
    offset += messageLines(entry, Math.max(1, width - promptX * 2)).length + 1;
  }
}
function messageLines(entry, columns) {
  const { label, text } = entry;
  const cached = wrappedEntries.get(entry);
  if (cached?.columns === columns && cached.label === label && cached.text === text) return cached.lines;
  const lines = label ? wrap(label, columns).lines.map(line => [line, label === 'Mica' ? 2 : 1]) : [];
  if (entry.diff) {
    for (const row of text.split('\n')) {
      const style = diffStyle(row);
      for (const line of wrap(row, columns).lines) lines.push([line, style]);
    }
  } else for (const line of wrap(text, columns).lines) lines.push([line, 0]);
  wrappedEntries.set(entry, { columns, label, text, lines });
  return lines;
}

function ellipsize(text, columns, keepEnd = false) {
  const value = clean(text).replaceAll('\n', '�');
  if (size(value) <= columns) return value;
  if (columns <= 1) return columns === 1 ? '…' : '';
  const chars = graphemes(value);
  const take = (chars, limit) => {
    let result = '';
    for (const char of chars) {
      limit -= width(char);
      if (limit < 0) break;
      result += char;
    }
    return result;
  };
  if (!keepEnd) return take(chars, columns - 1) + '…';
  const head = take(chars, Math.floor((columns - 1) / 3));
  const tail = take(chars.reverse(), columns - 1 - size(head));
  return head + '…' + graphemes(tail).reverse().join('');
}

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

const tones = [...oledPalette.slice(2).map(color => ansiColor(color)), ...diffColors];
const background = ansiColor(oledPalette[0], true);
// Paint each changed row independently; background is set once by the terminal renderer.
function formatRow(row, styles) {
  let output = '\x1b[22m' + tones[0];
  let previous = 0;
  row.forEach((char, i) => {
    if (!char) return;
    const style = styles[i];
    if (style !== previous) {
      if (typeof previous === 'string') output += background;
      output += typeof style === 'string' ? style : tones[style];
      previous = style;
    }
    output += char;
  });
  return typeof previous === 'string' ? output + background : output;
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
  const result = (cursor, maxScroll = 0, chatHeight = 0) => ({
    rows: grid.map(row => row.join('')), styledRows: grid.map((row, i) => formatRow(row, styles[i])), cursor, maxScroll, chatHeight,
  });
  if (state.agentsPage) {
    paintAgents(state.agentsPage, w, h, { put, ellipsize, wrap }, state.agentsView);
    return result(null);
  }
  if (state.usagePage) {
    paintUsage(state.usagePage, w, h, { put, ellipsize, wrap, size });
    return result(null);
  }
  if (w < 10 || h < 6) {
    put(0, 0, 'Terminal trop petit', w, 1);
    return result(null);
  }

  const { model, effort, workspace } = state;
  const sprite = w >= 28 && h >= 14 ? mascot.full : w >= 20 && h >= 12 ? mascot.compact : [];
  const brandX = sprite.length ? sprite[0].length + 2 : 1;
  const titleY = Math.max(0, Math.floor((sprite.length - 1) / 2));
  const showDetails = h >= 9;
  const brandHeight = Math.max(sprite.length, titleY + (showDetails ? (workspace ? 3 : 2) : 1));
  sprite.forEach((row, y) => row.forEach((pixel, i) => {
    if (pixel) put(1 + i, y, pixel.glyph, 1, pixel.ink);
  }));
  put(brandX, titleY, 'Mica Code', 9, 2);
  if (state.permissionLabel) put(brandX + 10, titleY, `· ${state.permissionLabel}`, w - brandX - 10, 1);
  if (showDetails) {
    const width = w - brandX - 1;
    const modelName = model || 'Modèle non configuré';
    const reasoning = effort || 'défaut';
    const summary = `Effort : ${reasoning} · ${modelName}`;
    const details = size(summary) <= width ? summary : `${reasoning} · ${modelName}`;
    put(brandX, titleY + 1, ellipsize(details, width), width, 1);
    if (workspace) put(brandX, titleY + 2, ellipsize(workspace, width, true), width, 1);
  }

  const room = w - promptX * 2;
  const { input, caret, hint, prefix = '', secret, entries, menu, menuFocus = 0, scroll, busy, awaitingApproval } = state;
  const prefixText = secret ? prefix + '•'.repeat(graphemes(input.slice(0, caret)).length) : prefix + input.slice(0, caret);
  const value = prefix + (secret ? '•'.repeat(graphemes(input).length) : input);
  const isPlaceholder = !value;
  const { lines, cursor } = wrap(value || hint, room, isPlaceholder ? 0 : prefixText.length);
  const promptHeight = Math.min(lines.length, Math.max(1, Math.floor(h * 0.35)), h - 3);
  const dock = h - 2;
  const py = Math.max(1, dock - promptHeight + 1);
  const start = Math.min(Math.max(0, cursor.y - promptHeight + 1), lines.length - promptHeight);
  const menuLimit = Math.min(Math.max(7, Math.floor(h / 2)), Math.max(0, py - brandHeight - 1));
  const menuStart = Math.max(0, menuFocus - menuLimit + 1);
  const menuLines = menu.slice(menuStart, menuStart + menuLimit);
  const menuY = py - menuLines.length;
  const chatTop = brandHeight + 1;
  const area = Math.max(0, menuY - chatTop - 1);
  let maxScroll = 0;

  if (entries.length && area) {
    const blocks = entries.map(entry => messageLines(entry, room));
    if (busy) blocks.push([['Génération… Échap : interrompre · Ctrl+G : sous-agents', 1]]);
    const total = blocks.reduce((sum, block) => sum + block.length + 1, -1);
    maxScroll = Math.max(0, total - area);
    const top = Math.max(0, Math.min(maxScroll, state.scrollTop ?? maxScroll - (scroll ?? 0)));
    let row = -top;
    for (const block of blocks) {
      if (row >= area) break;
      for (let i = Math.max(0, -row); i < block.length && row + i < area; i++) {
        const [line, style] = block[i];
        put(promptX, chatTop + row + i, line, room, style);
      }
      row += block.length + 1;
    }
    if (maxScroll > 0) {
      const length = Math.max(1, Math.floor(area * area / total));
      const offset = Math.round(top * (area - length) / maxScroll);
      for (let i = 0; i < area; i++) {
        const thumb = i >= offset && i < offset + length;
        put(w - 1, chatTop + i, thumb ? '┃' : '│', 1, thumb ? 2 : 1);
      }
    }
  }

  menuLines.forEach((line, i) => put(promptX, menuY + i, line, room, line.startsWith('›') ? 2 : 1));
  lines.slice(start, start + promptHeight).forEach((line, i) => {
    put(promptX, py + i, line, room, isPlaceholder && !awaitingApproval ? 1 : 0);
  });
  if (state.context) {
    const footer = contextFooter(state.context, w - 1);
    put(w - 1 - size(footer), h - 1, footer, size(footer), 1);
  }
  return result({ x: promptX + Math.min(cursor.x, room - 1), y: py + cursor.y - start }, maxScroll, area);
}
