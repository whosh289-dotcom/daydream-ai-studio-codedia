/** Column mapping helpers shared by the browser UI and the Worker. */

const CHAT_COLUMNS = ['chat', 'messages'];
const PAIRS = [
  ['original_prompt', 'original_completion'],
  ['enhanced_prompt', 'enhanced_completion'],
  ['prompt', 'completion'],
  ['question', 'answer'],
  ['input', 'output'],
  ['instruction', 'response'],
];

export function columnNames(columns) {
  if (!Array.isArray(columns)) return [];
  return columns
    .map((column) => String(typeof column === 'string' ? column : column?.name ?? column?.column ?? '').trim().toLowerCase())
    .filter(Boolean);
}

/** Detect common input columns. Return null when the table uses its own schema. */
export function inferColumnMapping(columns) {
  const names = columnNames(columns);
  const chat = CHAT_COLUMNS.find((name) => names.includes(name));
  if (chat) return { chat, prompt: '', completion: '' };
  for (const [prompt, completion] of PAIRS) {
    if (names.includes(prompt) && names.includes(completion)) {
      return { chat: '', prompt, completion };
    }
  }
  return null;
}

/** A prefilled input/output pair for tables without a standard pair. */
export function suggestColumnMapping(columns) {
  const detected = inferColumnMapping(columns);
  if (detected) return detected;
  const names = columnNames(columns);
  if (!names.length) return null;

  const textScore = (name) => {
    let score = /name|title|question|prompt|text|description|category|subject|product/i.test(name) ? 2 : 0;
    if (/(^|_)(id|date|code)($|_)/.test(name)) score -= 2;
    return score;
  };
  const numericScore = (name) => {
    if (/revenue/i.test(name)) return 5;
    if (/total/i.test(name)) return 4;
    if (/amount|profit|margin/i.test(name)) return 3;
    if (/price|sales|cost/i.test(name)) return 2;
    if (/unit|quantity|count|score|number/i.test(name)) return 1;
    return 0;
  };
  const input = [...names].sort((a, b) => textScore(b) - textScore(a))[0] || '';
  const output = names.filter((name) => name !== input).sort((a, b) => numericScore(b) - numericScore(a))[0] || '';
  return { chat: '', prompt: input, completion: output };
}

/** True when every named column actually exists in the table. */
export function mappingMatchesColumns(mapping, columns) {
  const names = columnNames(columns);
  const exists = (name) => !name || !names.length || names.includes(String(name).trim().toLowerCase());
  return exists(mapping?.chat) && exists(mapping?.prompt) && exists(mapping?.completion);
}

/** Worker metadata shape; nulls mean the user must choose the columns. */
export function configuredColumnMapping(mapping) {
  return {
    chat: String(mapping?.chat || '').trim() || null,
    prompt: String(mapping?.prompt || '').trim() || null,
    completion: String(mapping?.completion || '').trim() || null,
    context: [],
    image: null,
  };
}
