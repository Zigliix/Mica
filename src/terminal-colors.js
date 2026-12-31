export const oledPalette = ['000000', '000000', 'f4f4f4', '999da4', 'a3d8ff'];

export function ansiColor(hex, background = false) {
  const rgb = [0, 2, 4].map(i => Number.parseInt(hex.slice(i, i + 2), 16)).join(';');
  return `\x1b[${background ? 48 : 38};2;${rgb}m`;
}
