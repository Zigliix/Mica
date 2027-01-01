const half = [
  '...LL.........',
  '....LL........',
  '......LL......',
  '........LL....',
  '.........LLLLL',
  '........LDDDDD',
  '.......LDDWWDD',
  '.......LDDWWDD',
  '......LBBDDDDL',
  '.....LBBSBBLLL',
  '....LBBSBBLLDD',
  '...LBBLLBBLDDD',
  '..LBBLLBBLDDDD',
  '..LBBBBBLDDDDD',
  '..LLLLLLLDDDDD',
  '...LLLL......D',
];

export const palette = {
  '.': null,
  L: [165, 212, 245],
  B: [76, 115, 175],
  S: [116, 161, 220],
  D: [31, 45, 80],
  W: [245, 249, 255],
};

export const sprite = half.map((row, y) => {
  const full = [
    ...(row + [...row].reverse().join(''))
  ];

  // Séparation diagonale des ailes repliées.
  if (y >= 9 && y <= 14) {
    const seam = 9 + (y - 9) * 2;

    for (let x = 9; x <= 18; x++) {
      if (full[x] !== '.') {
        full[x] = Math.abs(x - seam) <= 1 ? 'L' : 'B';
      }
    }
  }

  return full.join('');
});

// Quadrants Unicode : quatre pixels par caractère.
const glyphs = [
  ' ', '▘', '▝', '▀',
  '▖', '▌', '▞', '▛',
  '▗', '▚', '▐', '▜',
  '▄', '▙', '▟', '█'
];

const reset = '\x1b[0m';

function sgr(rgb, foreground) {
  if (rgb === null) {
    return `\x1b[${foreground ? 39 : 49}m`;
  }

  return `\x1b[${foreground ? 38 : 48};2;${rgb.join(';')}m`;
}

export function renderCells({
  blink = false,
  background = [0, 0, 0]
} = {}) {
  const rows = sprite.map(row =>
    blink ? row.replaceAll('W', 'D') : row
  );

  const rgb = key => palette[key] ?? background;

  const distance = (a, b) =>
    rgb(a).reduce(
      (sum, v, i) => sum + (v - rgb(b)[i]) ** 2,
      0
    );

  return Array.from(
    { length: rows.length / 2 },
    (_, cy) => Array.from(
      { length: rows[0].length / 2 },
      (_, cx) => {
        const x = cx * 2;
        const y = cy * 2;

        const pixels = [
          rows[y][x],
          rows[y][x + 1],
          rows[y + 1][x],
          rows[y + 1][x + 1],
        ];

        const colors = [...new Set(pixels)];

        let best = null;

        const backgrounds = colors.includes('.')
          ? ['.']
          : colors;

        for (const bg of backgrounds) {
          for (const fg of colors.filter(c => c !== '.')) {
            let mask = 0;
            let error = 0;

            for (let k = 0; k < 4; k++) {
              const pixel = pixels[k];
              const f = distance(pixel, fg);
              const b = distance(pixel, bg);

              if (
                pixel !== '.' &&
                (bg === '.' || f < b)
              ) {
                mask |= 1 << k;
                error += f;
              } else {
                error += b;
              }
            }

            if (!best || error < best.error) {
              best = {
                glyph: glyphs[mask],
                mask,
                fg,
                bg,
                error
              };
            }
          }
        }

        return best ?? {
          glyph: ' ',
          mask: 0,
          fg: '.',
          bg: '.',
          error: 0
        };
      }
    )
  );
}

export function renderMascot(options = {}) {
  return renderCells(options).map(row =>
    row.map(cell =>
      sgr(palette[cell.fg], true) +
      sgr(palette[cell.bg], false) +
      cell.glyph
    ).join('') + reset
  );
}

export function renderHeader({
  title = 'Mica',
  subtitle = '',
  blink = false,
  background = [0, 0, 0]
} = {}) {
  const lines = renderMascot({ blink, background });
  const middle = Math.floor(lines.length / 2) - 1;

  return lines.map((line, i) => {
    if (i === middle) {
      return line + '  ' +
        sgr(palette.L, true) + title + reset;
    }

    if (i === middle + 1 && subtitle) {
      return line + '  \x1b[90m' + subtitle + reset;
    }

    return line;
  });
}