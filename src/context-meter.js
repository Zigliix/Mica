// Local heuristic, not model tokenization. Measure only input Mica will send,
// never terminal entries, API credentials or cumulative usage. Cache the base
// between edits rather than encoding the whole conversation on every redraw.
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
export const contextBytes = (messages, tools) => bytes(messages) + (tools.length ? bytes(tools) : 0);
export const estimateTokens = (baseBytes, draft = '') => Math.ceil((baseBytes +
  (draft ? 1 + bytes({ role: 'user', content: draft }) : 0)) / 4);

const count = n => Number.isSafeInteger(n) && n >= 0;
export function measuredInput(raw) {
  const input = raw?.input_tokens ?? raw?.prompt_tokens;
  if (!count(input)) return;
  // Anthropic separates cache creation/reads from uncached input. On OpenAI
  // cached_tokens is already part of input/prompt_tokens.
  const read = raw.cache_read_input_tokens ?? 0, written = raw.cache_creation_input_tokens ?? 0;
  if (count(read) && count(written) && count(input + read + written)) return input + read + written;
}
const short = n => {
  for (const [factor, suffix] of [[1e9,'G'],[1e6,'M'],[1e3,'k']]) {
    if (n >= factor) return Number((n / factor).toFixed(1)) + suffix;
  }
  return String(n);
};
export function contextFooter({ tokens, limit, last }, width) {
  if (!count(tokens)) return '';
  const known = count(limit) && limit > 0;
  const amount = '~' + short(tokens), ratio = amount + '/' + (known ? short(limit) : '?');
  const percent = known ? ' · ' + Math.round(tokens / limit * 100) + '%' : '';
  const prior = count(last) ? ' · dernier envoi ' + short(last) : '';
  return ['Contexte ' + ratio + percent + prior, 'Contexte ' + ratio + percent,
    'Ctx ' + ratio, ratio, amount].find(s => s.length <= width) || '';
}
