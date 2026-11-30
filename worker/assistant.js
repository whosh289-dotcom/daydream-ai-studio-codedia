import { ADAPTION_BASE, ADAPTION_DEFAULT_MODEL } from './routes.js';
import { extractResponseText, parseJsonObject } from './json.js';
import { upstreamFetch } from './upstream.js';

/**
 * Structured model calls made by the Worker itself. The browser never builds
 * these requests and never chooses a model. The fixed identifier is assigned
 * here, next to the server-side Adaption key that authorises the call.
 */

function describeDetail(detail) {
  if (typeof detail === 'string' || typeof detail === 'number') return String(detail);
  if (detail && typeof detail === 'object') {
    const parts = ['message', 'code', 'type', 'status', 'reason']
      .map((key) => detail[key])
      .filter((value) => value !== undefined && value !== null)
      .map((value) => (typeof value === 'object' ? describeDetail(value) : String(value)));
    if (parts.length) return parts.join(' · ');
    try { return JSON.stringify(detail); } catch { /* fall through */ }
  }
  return String(detail || '');
}

function upstreamMessage(text, status) {
  try {
    const payload = JSON.parse(text);
    const detail = payload?.details?.message || payload?.message || payload?.error;
    if (detail) return describeDetail(detail).slice(0, 300);
  } catch {
    // Use the raw text below.
  }
  return String(text || '').slice(0, 300) || `Adaption request failed (${status}).`;
}

async function callOnce(apiKey, config = {}) {
  const {
    instructions,
    input,
    temperature = 0.1,
    maxOutputTokens = 6000,
    modelId,
  } = config;
  const body = {
    input: [{ role: 'user', content: [{ type: 'input_text', text: String(input || '') }] }],
    instructions: String(instructions || ''),
    tools: [],
    tool_choice: 'none',
    temperature,
    max_output_tokens: maxOutputTokens,
  };
  // Only Worker code may choose an alternate hosted model. Browser requests
  // still go through /api/adaption/responses, where the model is overwritten.
  body.model = modelId || ADAPTION_DEFAULT_MODEL;

  const upstream = await upstreamFetch(`${ADAPTION_BASE}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const text = await upstream.text();
  if (!upstream.ok) throw new Error(upstreamMessage(text, upstream.status));

  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    throw new Error('Adaption returned an unreadable response.');
  }

  const answer = extractResponseText(payload);
  return { payload, answer, parsed: parseJsonObject(answer) };
}

/** Plain text completion for tasks that do not need structured output. */
export async function askForText(apiKey, config) {
  const { answer } = await callOnce(apiKey, config);
  if (!answer.trim()) throw new Error('The model returned an empty response.');
  return answer;
}

export async function askForJson(apiKey, config) {
  const first = await callOnce(apiKey, config);
  if (first.parsed) return first;

  // Reasoning models can spend the whole output budget before writing the JSON.
  // Callers that need low latency can cap the larger-budget attempt themselves.
  const retryTokens = config.retryTokens ?? 12000;
  if (!config.maxOutputTokens || config.maxOutputTokens < retryTokens) {
    const retry = await callOnce(apiKey, { ...config, maxOutputTokens: retryTokens });
    if (retry.parsed) return retry;
  }

  throw new Error('The model did not return structured output. Try again.');
}
