// Fixed reasoning.effort values accepted by the Responses client.
export const effortLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const standardEfforts = ['none', 'low', 'medium', 'high', 'xhigh'];
const gpt6Efforts = ['low', 'medium', 'high', 'xhigh', 'max'];

export const fallbackModels = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: gpt6Efforts },
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', efforts: gpt6Efforts },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: gpt6Efforts },
  { id: 'gpt-5.5', name: 'GPT-5.5', efforts: standardEfforts },
  { id: 'gpt-5.4', name: 'GPT-5.4', efforts: standardEfforts },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', efforts: standardEfforts },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', efforts: standardEfforts },
];

function modelEntry(id, name, metadata) {
  if (typeof id !== 'string' || !id || /[\s\p{Cc}\p{Cf}]/u.test(id)) return;
  const label = typeof name === 'string' && !/[\p{Cc}\p{Cf}]/u.test(name) && name.trim();
  // Context-window metadata only. Output limits and model names cannot establish capacity.
  const contextWindow = [metadata?.context_window, metadata?.context_length].find(n => Number.isSafeInteger(n) && n > 0);
  return { id, name: label || id, ...(contextWindow && { contextWindow }) };
}

export function apiModel(item, provider) {
  const model = modelEntry(item?.id, item?.display_name, item);
  if (provider === 'openai' && model && /(?:embedding|moderation|realtime|audio|whisper|tts|image|dall-e|sora|transcribe)/i.test(model.id)) return;
  return model;
}

// Sign in with ChatGPT returns an ordered picker, unlike the API-key catalog.
// https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
export function chatGPTModels(body) {
  const account = Array.isArray(body?.models);
  const items = account ? body.models : body?.data;
  if (!Array.isArray(items)) throw new Error('Catalogue ChatGPT invalide.');
  const models = new Map();
  for (const item of items) {
    if (item?.visibility != null && item.visibility !== 'list') continue;
    const model = account ? modelEntry(item?.slug, item?.display_name, item) : apiModel(item, 'openai');
    if (!model || models.has(model.id)) continue;
    const known = fallbackModels.find(entry => entry.id === model.id);
    if (known && model.name === model.id) model.name = known.name;
    const levels = item.supported_reasoning_levels;
    // Modes such as persistent require a different request than a fixed effort.
    model.efforts = Array.isArray(levels)
      ? [...new Set(levels.map(level => level?.effort ?? level).filter(value => effortLevels.includes(value)))]
      : known?.efforts ?? standardEfforts;
    models.set(model.id, model);
  }
  return [...models.values()];
}
