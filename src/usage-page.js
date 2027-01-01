import { add, counts, group, localDay, number, shiftDay, total } from './usage-data.js';

const tabs = ['Jours', 'Modèles', 'Sessions', 'Bilan'];
const dayFmt = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: '2-digit', month: 'short' });
const shortDay = day => dayFmt.format(new Date(day + 'T12:00:00')).replace(/\.$/, '');
const modelKey = b => JSON.stringify([b.provider, b.model]);
const byModel = b => JSON.parse(b.name).join(' / ');
const sessionName = (id, current) => (id === current ? 'Active · ' : 'Session ') + id.split('/').at(-1).slice(0, 8);
const sum = bins => bins.reduce(add, counts());
const sumText = u => number(total(u)) + ' tokens mesurés';
const cache = (u, key, reports) => !u[reports] ? 'non communiqué' :
  number(u[key]) + ' tokens · ' + number(u[reports]) + '/' + number(u.calls) + ' appels renseignés';

export function openUsage(snapshot, today = localDay()) {
  const page = { snapshot, today, span: 7, offset: 0, tab: 0, index: 0, detail: false, scroll: 0, height: 6 };
  rebuild(page);
  return page;
}
function rebuild(p) {
  const { snapshot: s, today, offset, span } = p;
  p.end = shiftDay(today, -offset);
  p.start = shiftDay(p.end, 1 - span);
  p.bins = s.bins.filter(b => b.day >= p.start && b.day <= p.end);
  p.period = sum(p.bins);
  const daily = new Map(group(p.bins, b => b.day).map(x => [x.name, x]));
  p.groups = [
    Array.from({ length: span }, (_, i) => {
      const day = shiftDay(p.end, -i);
      return { ...(daily.get(day) ?? counts()), name: day, label: shortDay(day) };
    }),
    group(p.bins, modelKey).map(x => ({ ...x, label: byModel(x) })),
    group(p.bins, b => b.session).map(x => ({ ...x, label: sessionName(x.name, s.current) })),
  ];
}
function reset(p) { p.index = p.scroll = 0; p.detail = false; }
function notes(p) {
  const s = p.snapshot;
  return [
    ['TOUT L’HISTORIQUE LOCAL', 2],
    ['Tous projets · ' + sumText(add({ ...s.dated }, s.undated))],
    ['Conversation active · ' + sumText(s.active)],
    [''],
    ['ANCIEN HISTORIQUE NON DATÉ', 2],
    [sumText(s.undated) + ' · inclus dans le cumul global uniquement'],
    [number(s.undated.missing) + ' appels sans mesure · ' + number(s.undated.legacy) + ' anciens échanges sans mesure'],
    ['Les anciens cumuls ne permettent pas de retrouver leurs dates ou leurs modèles.'],
    [''],
    ['PAR FOURNISSEUR · HISTORIQUE DATÉ', 2],
    ...(s.bins.length ? group(s.bins, b => b.provider).map(b => [b.name + ' · ' + sumText(b)]) : [['Aucun relevé daté.']]),
    [''],
    ['PORTÉE DES CHIFFRES', 2],
    ['Appels enregistrés sur cette machine, tous projets Mica. Jours en heure locale.'],
    ['Le cache renseigné fait partie de l’entrée : il n’est pas ajouté une deuxième fois.'],
    ['Coût et quota du compte : non disponibles dans les relevés.'],
    ...(s.unreadable ? [[s.unreadable + ' sauvegarde(s) illisible(s) · totaux partiels', 2]] : []),
  ];
}
function detail(p) {
  const item = p.groups[p.tab][p.index];
  const bins = p.bins.filter(b => [b.day, modelKey(b), b.session][p.tab] === item.name);
  const lines = [
    [p.tab === 0 ? item.name : item.label, 2],
    [sumText(item) + ' · ' + number(item.calls) + ' appels'],
    ['Entrée : ' + number(item.input) + '   Sortie : ' + number(item.output)],
    ['Cache lu : ' + cache(item, 'read', 'readReports')],
    ['Cache écrit : ' + cache(item, 'written', 'writeReports')],
    ['Appels sans mesure : ' + number(item.missing)],
  ];
  if (!item.calls) return [[item.name, 2], ['Aucun relevé pour ce jour.']];
  for (const [tab, title, key, label] of [
    [1, 'PAR FOURNISSEUR ET MODÈLE', modelKey, byModel],
    [2, 'PAR SESSION', b => b.session, b => sessionName(b.name, p.snapshot.current)],
    [0, 'PAR JOUR', b => b.day, b => b.name],
  ]) {
    if (p.tab === tab) continue;
    lines.push([''], [title, 2]);
    for (const b of group(bins, key)) {
      lines.push([label(b) + ' · ' + sumText(b) + ' · ' + number(b.calls) + ' appels']);
    }
  }
  return lines;
}
export function usageKey(p, text, key) {
  const k = key.name;
  if (k === 'q' || text === 'q' || text === 'Q') return 'close';
  if (k === 'escape' || k === 'backspace') {
    if (!p.detail) return 'close';
    p.detail = false; p.scroll = 0; return;
  }
  const narrative = p.detail || p.tab === 3;
  const step = k === 'pageup' || k === 'pagedown' ? p.height : 1;
  if (['up', 'down', 'pageup', 'pagedown', 'home', 'end'].includes(k)) {
    const field = narrative ? 'scroll' : 'index';
    const max = narrative ? p.maxScroll ?? 0 : Math.max(0, p.groups[p.tab].length - 1);
    p[field] = k === 'home' ? 0 : k === 'end' ? max : Math.max(0, Math.min(max,
      p[field] + (['up', 'pageup'].includes(k) ? -step : step)));
    return;
  }
  if (p.detail) return;
  if (k === 'tab' || k === 'right' || k === 'left') {
    p.tab = (p.tab + (k === 'left' || key.shift ? -1 : 1) + tabs.length) % tabs.length;
    reset(p); return;
  }
  if (p.tab === 3) return;
  if ((k === 'return' || k === 'enter') && p.groups[p.tab].length) {
    p.detail = true; p.scroll = 0; return;
  }
  if (['7', '3'].includes(text)) {
    p.span = text === '7' ? 7 : 30; p.offset = 0;
  } else if (text === '[' || text === ']') {
    if (text === '[' && (!p.snapshot.earliest || p.start <= p.snapshot.earliest)) return;
    p.offset = Math.max(0, p.offset + (text === '[' ? p.span : -p.span));
  } else return;
  reset(p); rebuild(p);
}

// Avoid breaking a French word at the edge; still split long model identifiers.
function paragraph(text, columns, size, wrap) {
  const lines = [];
  let row = '';
  for (const word of text.split(/ +/)) {
    if (row && size(row + ' ' + word) > columns) { lines.push(row); row = ''; }
    if (size(word) > columns) {
      const blocks = wrap(word, columns).lines;
      row = blocks.pop(); lines.push(...blocks);
    } else row += (row ? ' ' : '') + word;
  }
  return [...lines, row];
}

// Use the same cell grid, clipping, wide-glyph metrics and OLED palette as chat.
export function paintUsage(p, w, h, { put, ellipsize, wrap, size }) {
  const inset = w >= 48 ? 2 : 1, room = w - 2 * inset;
  const line = (y, s, tone = 0) => put(inset, y, ellipsize(s, room), room, tone);
  if (h < 8 || w < 18) { line(0, 'Usage'); line(h - 1, 'q : retour', 2); return; }
  const wide = w >= 66, tall = h >= 16;
  let y = 0;
  line(y++, wide ? 'Mica Code  /  Consommation' : 'Mica / Consommation', 2);
  if (p.tab !== 3) {
    line(y++, wide ? p.span + ' jours  ·  ' + p.start + ' → ' + p.end + '  ·  tous projets'
      : p.span + ' j · ' + p.end + ' inclus', 1);
    if (tall) {
      line(y++, sumText(p.period) + '  ·  ' + number(p.period.calls) + ' appels', 2);
      line(y++, 'Entrée ' + number(p.period.input) + '  ·  Sortie ' + number(p.period.output) +
        '  ·  Sans mesure ' + number(p.period.missing), 1);
    }
  }
  if (tall) y++;
  line(y++, (w < 42 ? [tabs[p.tab], '← → onglet'].join(' · ') :
    tabs.map((t, i) => i === p.tab ? '[' + t + ']' : t).join('   ')), 2);
  const end = h - (tall ? 3 : 2);
  if (p.detail || p.tab === 3) {
    const lines = (p.detail ? detail(p) : notes(p)).flatMap(([s, tone]) =>
      paragraph(s, room, size, wrap).map(text => [text, tone]));
    p.height = Math.max(1, end - y);
    p.maxScroll = Math.max(0, lines.length - p.height);
    p.scroll = Math.min(p.maxScroll, p.scroll);
    for (const [s, tone] of lines.slice(p.scroll, p.scroll + p.height)) line(y++, s, tone);
  } else {
    const rows = p.groups[p.tab];
    const max = rows.reduce((v, b) => Math.max(v, total(b)), 0);
    const valW = Math.min(Math.max(6, number(max).length, 8), Math.floor(room / 2));
    const graphW = wide ? Math.min(20, Math.floor(room / 4)) : 0;
    const valueX = w - inset - valW;
    const graphX = valueX - graphW - 2;
    const labelW = (graphW ? graphX : valueX) - inset - 3;
    if (tall) {
      put(inset + 2, y, ['DATE LOCALE', 'FOURNISSEUR / MODÈLE', 'CONVERSATION'][p.tab], labelW, 1);
      put(valueX, y++, 'TOKENS'.padStart(valW), valW, 1);
    }
    const selected = rows[p.index];
    const focus = selected && wide && h >= 21;
    const tableEnd = end - (focus ? 4 : 0);
    p.height = Math.max(1, tableEnd - y);
    const first = Math.max(0, p.index - p.height + 1);
    rows.slice(first, first + p.height).forEach((item, i) => {
      const selected = first + i === p.index, tone = selected ? 2 : item.calls ? 0 : 1;
      put(inset, y, selected ? '›' : ' ', 1, tone);
      put(inset + 2, y, ellipsize(item.label, labelW), labelW, tone);
      if (graphW && max > 0 && total(item) > 0) {
        const bar = Math.max(1, Math.round(total(item) * graphW / max));
        put(graphX, y, '━'.repeat(bar), graphW, tone);
      }
      const value = !item.calls ? '—' : !total(item) && item.missing === item.calls ? 'n/d' : number(total(item));
      put(valueX, y++, ellipsize(value, valW).padStart(valW), valW, tone);
    });
    if (!rows.length) line(y, 'Aucun relevé sur cette période.', 1);
    if (focus) {
      line(tableEnd, '─'.repeat(room), 1);
      line(tableEnd + 1, (p.tab === 0 ? selected.name : selected.label) + '  ·  ' +
        (selected.calls ? number(selected.calls) + ' appels' : 'aucun relevé'), 2);
      if (selected.calls) {
        line(tableEnd + 2, 'Entrée ' + number(selected.input) + '  ·  Sortie ' + number(selected.output) +
          '  ·  Sans mesure ' + number(selected.missing));
        line(tableEnd + 3, 'Cache lu : ' + cache(selected, 'read', 'readReports'), 1);
      }
    }
  }
  if (tall) {
    const s = p.snapshot;
    const note = p.detail || p.tab === 3 ? (p.maxScroll ? '↑↓ défiler · ' + (p.scroll + 1) + '/' + (p.maxScroll + 1) : 'Relevés locaux')
      : s.unreadable ? s.unreadable + ' sauvegarde(s) illisible(s) · voir Bilan'
      : total(s.undated) || s.undated.legacy || s.undated.missing ? number(total(s.undated)) + ' tokens non datés · voir Bilan'
      : !p.period.calls ? 'Aucun relevé daté sur cette période' : 'Tokens mesurés · cache inclus dans l’entrée';
    line(end, note, 1);
  }
  const guide = p.detail ? '↑↓ défiler · Échap retour · q fermer' : p.tab === 3 ?
    'Tab onglet · ↑↓ défiler · q retour' : 'Tab onglet · ↑↓ choisir · Entrée détail · q retour';
  if (p.detail || p.tab === 3) { line(h - 1, room < 40 ? 'q retour · ↑↓ défiler' : guide, 1); }
  else {
    line(h - 2, room >= 48 ? '7 / 3 : 7 ou 30 jours   [ / ] : période préc. / suiv.' : '7/3 : 7/30 j · [ ] période', 1);
    line(h - 1, room >= 48 ? guide : 'q retour · Tab · ↑↓ · Entrée', 1);
  }
}
