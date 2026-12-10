const { notifyAdmin } = require('./_notify');

const PRIMARY_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const FALLBACK_MODEL = process.env.CLAUDE_FALLBACK_MODEL || 'claude-opus-5-5';

// Per-model request settings; a model not listed here gets a plain request
const MODEL_PARAMS = {
  'claude-sonnet-5-5': { thinking: { type: 'between_tools' }, output_config: { effort: 'high' }, fallbacks: 'default' },
  'claude-opus-5-5': { output_config: { effort: 'low' }, fallbacks: 'default' },
};

function send(model, body) {
  const params = MODEL_PARAMS[model] || {};
  // Without between_tools the model may think first, and thinking counts toward max_tokens
  const maxTokens = params.thinking?.type === 'between_tools' ? body.max_tokens : body.max_tokens * 2;
  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': process.env.ANTHROPIC_API_KEY,
    'anthropic-version': '2023-06-01',
  };
  if (params.fallbacks) headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  return fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, ...params, model, max_tokens: maxTokens }),
  });
}

// Calls the primary model; if Anthropic no longer serves it (e.g. retired), alerts the operator and retries on the fallback model
async function callClaude(body) {
  const res = await send(PRIMARY_MODEL, body);
  if (res.status !== 404 || FALLBACK_MODEL === PRIMARY_MODEL) return res;
  const detail = await res.clone().text().catch(() => '');
  if (!detail.includes('not_found_error')) return res;

  console.error(`Model ${PRIMARY_MODEL} unavailable, using ${FALLBACK_MODEL}:`, detail.slice(0, 300));
  await notifyAdmin(
    `model:${PRIMARY_MODEL}`,
    `Wise Agent: model ${PRIMARY_MODEL} není dostupný`,
    `Anthropic odmítl model ${PRIMARY_MODEL}:\n${detail.slice(0, 500)}\n\n`
      + `Agent i demo teď běží na záložním modelu ${FALLBACK_MODEL}, který může být dražší.\n`
      + `Nastav ve Vercelu proměnnou CLAUDE_MODEL na aktuální model a web znovu nasaď.`,
    24 * 60 * 60,
  );
  return send(FALLBACK_MODEL, body);
}

// true / false when Anthropic says whether it serves the model, null when the check itself failed
async function isModelAvailable(model = PRIMARY_MODEL) {
  try {
    const res = await fetch(`https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`, {
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    });
    if (res.status === 404) return false;
    return res.ok ? true : null;
  } catch {
    return null;
  }
}

module.exports = { callClaude, isModelAvailable };
