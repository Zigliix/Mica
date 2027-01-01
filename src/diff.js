import { ansiColor } from './terminal-colors.js';

export const diffColors = [ansiColor('69db94'), ansiColor('ff818b')];
export const diffStyle = line => line.startsWith('+') ? 3 : line.startsWith('-') ? 4 : line.startsWith('@@') ? 2 : 1;

function lines(text) {
  if (!text) return [];
  const rows = text.split('\n');
  if (!rows.at(-1)) rows.pop();
  else rows[rows.length - 1] += ' ⟨sans saut final⟩';
  return rows;
}

export function fileDiff({ previous, content, exists }) {
  if (previous === content) return exists ? 'Aucune différence' : '+ ⟨fichier vide⟩';
  const a = lines(previous), b = lines(content);
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  // Bound the LCS table for large rewrites. Unmatched blocks still show every changed line.
  const stride = endB - start + 1;
  const cells = (endA - start + 1) * stride;
  const table = cells <= 1_000_000 ? new Uint32Array(cells) : null;
  const index = (i, j) => (i - start) * stride + j - start;
  if (table) {
    for (let i = endA - 1; i >= start; i--) {
      for (let j = endB - 1; j >= start; j--) {
        const k = index(i, j);
        table[k] = a[i] === b[j] ? 1 + table[k + stride + 1] : Math.max(table[k + 1], table[k + stride]);
      }
    }
  }
  const output = [];
  const show = (prefix, text) => output.push(prefix + ' ' + text.replace(/\r$/, ' ␍'));
  let i = start, j = start;
  function context(count) {
    if (count > 5) {
      show(' ', a[i]); show(' ', a[i + 1]);
      i += count - 2; j += count - 2;
      output.push(`@@ -${i + 1} +${j + 1} @@`);
      count = 2;
    }
    while (count-- > 0) { show(' ', a[i++]); j++; }
  }
  const first = Math.max(0, start - 2);
  output.push(`@@ -${first + 1} +${first + 1} @@`);
  for (let n = first; n < start; n++) show(' ', a[n]);
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) {
      let n = 1;
      while (i + n < endA && j + n < endB && a[i + n] === b[j + n]) n++;
      context(n);
    } else if (i < endA && (j === endB || !table || table[index(i + 1, j)] >= table[index(i, j + 1)])) {
      show('-', a[i++]);
    } else show('+', b[j++]);
  }
  context(Math.min(2, a.length - endA));
  return output.join('\n');
}

export function terminalDiff(details, plain, color) {
  return fileDiff(details).split('\n').map(line => {
    const tone = diffColors[diffStyle(line) - 3];
    return color && tone ? tone + plain(line) + '\x1b[39m' : plain(line);
  }).join('\n');
}
