import { number, total } from './usage-data.js';

export const stateLabel = { queued: 'en attente', running: 'en cours', stopping: 'arrêt demandé', cancelled: 'annulé', done: 'terminé', partial: 'rapport partiel', failed: 'échec' };
const live = state => ['queued', 'running'].includes(state);
export const openAgents = () => ({ tab: 0, index: 0, scroll: 0, height: 1, detail: false });

export function agentKey(p, text, key, view) {
  const { rows, providers, busy, primary } = view;
  const items = p.tab ? providers : rows, current = items[p.index], k = key.name;
  if (p.confirm) {
    const id = p.confirm; p.confirm = undefined;
    if (k === 'o' || text === 'o') return { cancel: id };
    return;
  }
  if (k === 'q' || text === 'q') return 'close';
  if (k === 'escape' || k === 'backspace') {
    if (!p.detail) return 'close';
    p.detail = false; p.scroll = 0; return;
  }
  if (['up','down','pageup','pagedown','home','end'].includes(k)) {
    const field = p.detail ? 'scroll' : 'index';
    const max = p.detail ? p.maxScroll ?? 0 : Math.max(0, items.length - 1);
    const step = k.startsWith('page') ? p.height : 1;
    p[field] = k === 'home' ? 0 : k === 'end' ? max : Math.max(0, Math.min(max, p[field] + (['up','pageup'].includes(k) ? -step : step)));
    return;
  }
  if (p.tab === 0 && current && live(current.state) && (text === 'x' || k === 'x')) { p.confirm = current.id; return; }
  if (p.detail) return;
  if (['left','right','tab'].includes(k)) { p.tab = 1 - p.tab; p.index = p.scroll = 0; return; }
  if (['return','enter'].includes(k) && current) { p.detail = true; p.scroll = 0; return; }
  if (!busy && (text === '+' || k === 'a')) return 'attach';
  if (!busy && p.tab && k === 'd' && current?.provider && current.provider !== primary) return { remove: current.provider };
  if (!busy && k === 'e') return 'toggle';
}

export function paintAgents(p, w, h, { put, ellipsize, wrap }, { rows, providers, primary, busy, enabled }) {
  const x = w > 55 ? 2 : 1, room = Math.max(1, w - x * 2);
  const line = (y, s, tone = 0) => put(x, y, ellipsize(s, room), room, tone);
  if (h < 7 || w < 18) { line(0, 'Sous-agents', 2); line(h - 1, 'q : retour'); return; }
  let y = 0;
  line(y++, 'Mica Code  /  Sous-agents', 2);
  line(y++, p.tab ? 'Tâches   [Fournisseurs]' : '[Tâches]   Fournisseurs', 2);
  if (h >= 12) line(y++, 'Délégation ' + (enabled ? 'activée' : 'désactivée') + ' · 3 simultanés · dernière demande déléguée', 1);
  const items = p.tab ? providers : rows;
  p.index = Math.min(p.index, Math.max(0, items.length - 1));
  const item = items[p.index];
  const end = h - (h >= 12 ? 3 : 2);
  p.height = Math.max(1, end - y);
  if (p.detail && item) {
    const narrative = p.tab ? [
      item.label + ' · ' + item.provider + (primary === item.provider ? ' · leader' : ''),
      'Modèle par défaut : ' + item.defaultModel, 'Effort : ' + (item.effort || 'défaut'),
      'Les agents ne reçoivent que leur mission et les fichiers qu’ils consultent.',
    ] : [
      item.id + ' · ' + stateLabel[item.state] + (item.tool ? ' · ' + item.tool : ''),
      item.provider + ' / ' + item.model + ' · effort ' + (item.effort || 'défaut'),
      number(total(item.usage)) + ' tokens mesurés · ' + item.usage.calls + ' appels · ' + item.usage.missing + ' sans mesure',
      'Entrée ' + number(item.usage.input) + ' · sortie ' + number(item.usage.output),
      item.write_paths.length ? 'Écriture : ' + item.write_paths.join(', ') : 'Lecture seule',
      '', 'MISSION', item.task, '', 'RÉSULTAT', item.result ?? 'Pas encore de résultat.',
    ];
    const lines = narrative.flatMap(s => wrap(s, room).lines);
    p.maxScroll = Math.max(0, lines.length - p.height); p.scroll = Math.min(p.scroll, p.maxScroll);
    for (const s of lines.slice(p.scroll, p.scroll + p.height)) line(y++, s);
  } else if (items.length) {
    const first = Math.max(0, p.index - p.height + 1);
    for (const [i, it] of items.slice(first, first + p.height).entries()) {
      const description = p.tab ? it.provider + (it.provider === primary ? ' [leader]' : '') + ' · ' + it.defaultModel :
        it.id + ' · ' + stateLabel[it.state] + ' · ' + it.provider + '/' + it.model + ' · ' + it.task.replace(/\s+/gu, ' ');
      line(y++, (i + first === p.index ? '> ' : '  ') + description, i + first === p.index ? 2 : 0);
    }
  } else {
    line(y++, p.tab ? 'Aucun fournisseur connecté.' : 'Aucun sous-agent lancé.', 1);
    if (h >= 12) line(y++, p.tab ? 'Choisis le leader avec /connect.' : 'Exemple : « Délègue deux revues en parallèle. »');
  }
  if (p.confirm) { line(h - 2, 'Arrêter ' + p.confirm + ' ? [o] oui · autre touche : non', 2); return; }
  if (h >= 12) line(h - 3, busy ? 'En direct · Ctrl+G revient au chat' : 'a : connecter un fournisseur · e : activer/désactiver', 1);
  line(h - 2, p.tab ? 'd : retirer un fournisseur secondaire' : 'x : arrêter la tâche sélectionnée', 1);
  line(h - 1, p.detail ? '↑↓ défiler · Échap retour · q fermer' : 'Tab onglet · ↑↓ choisir · Entrée détail · q retour', 1);
}
