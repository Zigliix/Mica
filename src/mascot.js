import { readFileSync } from 'node:fs';
import { ansiColor, oledPalette } from './terminal-colors.js';

// The bundled SVG uses one unit rectangle per pixel. Merge its two dark blues at small sizes.
const svg = readFileSync(new URL('../assets/mascot.svg', import.meta.url), 'utf8');
const pixels = Array.from({ length: 16 }, () => Array(16).fill(null));
const highlight = 'ffffff';
const outline = 'a5d4f5';
const fill = '3b6092';
for (const [, x, y, color] of svg.matchAll(/<rect x="(\d+)" y="(\d+)" width="1" height="1" fill="#([a-f\d]{6})"\s*\/>/gi)) {
  const hex = color.toLowerCase();
  if (Number(x) < 16 && Number(y) < 16) pixels[y][x] = hex === highlight || hex === outline ? hex : fill;
}

// Bit order: upper left, upper right, lower left, lower right.
const quadrantGlyphs = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█';
const rgb = color => [0, 2, 4].map(i => Number.parseInt(color.slice(i, i + 2), 16));
const distance = (a, b) => rgb(a).reduce((sum, channel, i) => sum + (channel - rgb(b)[i]) ** 2, 0);

function region(index, size, sourceSize) {
  const start = Math.round(index * sourceSize / size);
  const end = Math.round((index + 1) * sourceSize / size);
  const midpoint = Math.floor((index + 0.5) * sourceSize / size);
  return end > start ? [start, end] : [midpoint, midpoint + 1];
}

function samplePixel(x, y, width, height) {
  const [left, right] = region(x, width, pixels[0].length);
  const [top, bottom] = region(y, height, pixels.length);
  const sample = pixels.slice(top, bottom).flatMap(row => row.slice(left, right));
  const visible = sample.filter(Boolean);
  if (visible.length < Math.ceil(sample.length / 2)) return null;
  return visible.find(color => color === highlight) ?? visible.find(color => color === outline) ?? visible[0];
}

function paintCell(quadrants) {
  const colors = [...new Set(quadrants.filter(Boolean))];
  if (!colors.length) return null;
  const transparent = quadrants.includes(null);
  let best;
  // A text cell supports two colors. Keep transparency when needed, otherwise pick the closest pair.
  for (const fg of colors) for (const bg of transparent ? [null] : colors) {
    let mask = 0;
    let error = 0;
    quadrants.forEach((color, i) => {
      if (!color) return;
      const fgError = distance(color, fg);
      const bgError = bg ? distance(color, bg) : Infinity;
      if (fgError <= bgError) mask |= 1 << i;
      error += Math.min(fgError, bgError) * (color === highlight ? 2 : 1);
    });
    if (!best || error < best.error) best = { fg, bg, mask, error };
  }
  return { glyph: quadrantGlyphs[best.mask], ink: ansiColor(best.fg) + ansiColor(best.bg ?? oledPalette[0], true) };
}

function sprite(width, height) {
  return Array.from({ length: height }, (_, row) => Array.from({ length: width }, (_, col) => {
    const pixel = (dx, dy) => samplePixel(col * 2 + dx, row * 2 + dy, width * 2, height * 2);
    return paintCell([pixel(0, 0), pixel(1, 0), pixel(0, 1), pixel(1, 1)]);
  }));
}

export const mascot = { full: sprite(8, 4), compact: sprite(6, 3) };
