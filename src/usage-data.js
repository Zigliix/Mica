// Only persist metering counters, never provider payloads, endpoints or prompts.
const integer = n => Number.isSafeInteger(n) && n >= 0;
const fields = ['calls', 'missing', 'input', 'output', 'read', 'written', 'readReports', 'writeReports'];
export const counts = () => Object.fromEntries(fields.map(k => [k, 0]));
export const total = u => u.input + u.output;
export const number = n => n.toLocaleString('fr-FR').replace(/[\u00a0\u202f]/g, ' ');
export function add(target, source) {
  for (const k of fields) target[k] += source[k] ?? 0;
  return target;
}
export function localDay(date = new Date()) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}
// Calendar arithmetic, not 24-hour steps (local DST transitions).
export function shiftDay(day, offset) {
  const d = new Date(day + 'T12:00:00');
  d.setDate(d.getDate() + offset);
  return localDay(d);
}
export function usageProvider({ mode, provider, baseUrl }) {
  if (mode === 'account') return 'ChatGPT';
  if (provider === 'claude') return 'API Claude';
  return new URL(baseUrl).hostname === 'api.openai.com' ? 'OpenAI' : 'API compatible';
}
function label(s, fallback) {
  return typeof s === 'string' && s && !/[\p{Cc}\p{Cf}]/u.test(s) ? s.slice(0, 160) : fallback;
}
export function meter(raw, meta = {}, date = new Date()) {
  const bin = { day: localDay(date), provider: label(meta.provider, 'Source inconnue'),
    model: label(meta.model, 'Modèle inconnu'), ...counts(), calls: 1 };
  const input = raw?.input_tokens ?? raw?.prompt_tokens;
  const output = raw?.output_tokens ?? raw?.completion_tokens;
  if (!integer(input) || !integer(output)) { bin.missing = 1; return bin; }
  // Responses/chat.completions include cache hits in input; Messages reports
  // cache reads and creation separately from its uncached input_tokens.
  const read = raw.cache_read_input_tokens ?? raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens;
  const written = raw.cache_creation_input_tokens;
  bin.input = input + (integer(raw.cache_read_input_tokens) ? raw.cache_read_input_tokens : 0) +
    (integer(written) ? written : 0);
  bin.output = output;
  if (integer(read)) { bin.readReports = 1; bin.read = read; }
  if (integer(written)) { bin.writeReports = 1; bin.written = written; }
  return bin;
}
export function recordMeter(data, raw, meta) {
  const bin = meter(raw, meta);
  data.usage.input += bin.input;
  data.usage.output += bin.output;
  data.usage.missing += bin.missing;
  data.usageDays ??= [];
  const previous = data.usageDays.find(b => b.day === bin.day && b.provider === bin.provider && b.model === bin.model);
  if (previous) add(previous, bin);
  else data.usageDays.push(bin);
}
export function sessionStats(data, id) {
  if (data.version !== 1 || !Array.isArray(data.turns)) throw Error('Format inconnu.');
  const u = data.usage ?? { legacy: data.turns.length };
  if (!u || typeof u !== 'object' || ['input','output','missing','legacy'].some(k => !integer(u[k] ?? 0))) throw Error('Totaux invalides.');
  const bins = data.usageDays ?? [];
  if (!Array.isArray(bins) || bins.some(b => !b || !/^\d{4}-\d{2}-\d{2}$/.test(b.day) ||
    shiftDay(b.day, 0) !== b.day || !fields.every(k => integer(b[k])) || b.missing > b.calls ||
    b.readReports > b.calls - b.missing || b.writeReports > b.calls - b.missing)) throw Error('Relevé invalide.');
  const dated = bins.reduce(add, counts());
  const undated = { input: (u.input ?? 0) - dated.input, output: (u.output ?? 0) - dated.output,
    missing: (u.missing ?? 0) - dated.missing, legacy: u.legacy ?? 0 };
  if (!Object.values(undated).every(integer)) throw Error('Relevés incohérents.');
  return { id, undated, bins: bins.map(b => ({ ...b, provider: label(b.provider, 'Source inconnue'),
    model: label(b.model, 'Modèle inconnu'), session: id })) };
}
export function collectUsage(sessions, current, unreadable) {
  const bins = sessions.flatMap(s => s.bins);
  const dated = bins.reduce(add, counts());
  const undated = { input: 0, output: 0, missing: 0, legacy: 0 };
  let active;
  for (const s of sessions) {
    for (const k of Object.keys(undated)) undated[k] += s.undated[k];
    if (s.id === current) active = add(s.bins.reduce(add, counts()), s.undated);
  }
  return { bins, dated, undated, active: active ?? counts(), current, unreadable,
    earliest: bins.reduce((d, b) => d && d < b.day ? d : b.day, null) };
}
export function group(bins, key) {
  const groups = new Map();
  for (const b of bins) {
    const name = key(b);
    if (!groups.has(name)) groups.set(name, { name, ...counts() });
    add(groups.get(name), b);
  }
  return [...groups.values()].sort((a, b) => total(b) - total(a) || a.name.localeCompare(b.name));
}
export function dailyReport(s, today = localDay()) {
  const all = add({ ...s.dated }, s.undated);
  const format = (title, u) => `${title} · ${number(total(u))} tokens mesurés (${number(u.input)} en entrée, ${number(u.output)} en sortie)`;
  const days = new Map(group(s.bins, b => b.day).map(b => [b.name, b]));
  return [format('Cette conversation', s.active), format('Toutes les conversations · tous projets', all),
    '7 derniers jours · date locale · tokens mesurés',
    ...Array.from({ length: 7 }, (_, i) => { const day = shiftDay(today, -i), b = days.get(day);
      return day + '  ' + (b ? number(total(b)) + (b.missing ? ' · ' + b.missing + ' sans mesure' : '') : 'aucun relevé'); }),
    `Non datés : ${number(total(s.undated))} tokens · Non comptés : ${number(all.missing)} appels et ${number(s.undated.legacy)} anciens échanges`,
    ...(s.unreadable ? [s.unreadable + ' sauvegarde(s) illisible(s)'] : [])].join('\n');
}
