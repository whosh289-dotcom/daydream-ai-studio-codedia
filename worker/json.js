/** Pure helpers for reading structured output from the Adaption Responses API. */

export function extractResponseText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.output_text === 'string' && payload.output_text.trim()) return payload.output_text;

  const chunks = [];
  for (const item of Array.isArray(payload.output) ? payload.output : []) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (typeof part?.text === 'string' && part.text.trim()) chunks.push(part.text);
    }
  }
  if (chunks.length) return chunks.join('\n\n');

  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  if (typeof choice?.message?.content === 'string') return choice.message.content;
  return '';
}

/** Strip code fences and parse the first JSON object in a model reply. */
export function parseJsonObject(text) {
  const source = String(text || '')
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  try {
    const value = JSON.parse(source.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Keep only short, printable strings from an untrusted structured reply. */
export function cleanString(value, limit = 4000) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\u0000/g, '').trim().slice(0, limit);
}

export function stringList(value, limit = 12) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => cleanString(typeof entry === 'string' ? entry : entry?.text || entry?.detail, 800))
    .filter(Boolean)
    .slice(0, limit);
}
