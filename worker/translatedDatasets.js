import { cleanString } from './json.js';
import { FAST_INSTRUCT_MODEL } from './models.js';
import { ADAPTION_BASE } from './routes.js';
import { indexRawDataset, searchCsv, uploadRawDataset, waitForRawDatasetReady } from './rawDataset.js';

/**
 * Translate a dataset in place. Adaption's expand/translate actions create extra
 * rows, so the studio instead sends each row's text cells to the fixed fast
 * model and writes the translated value back into the same cell.
 */

const MAX_ROWS_PER_CALL = 12;
const MAX_INPUT_CHARS_PER_CALL = 14000;
const MAX_CELL_CHARS = 8000;
const TRANSLATION_CONCURRENCY = 6;

const escapeCell = (value) => {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Small dependency-free CSV reader for Worker-side datasets. */
export function parseCsv(text) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const table = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      row.push(cell);
      cell = '';
      if (row.some((value) => String(value).trim() !== '')) table.push(row);
      row = [];
    } else {
      cell += char;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    if (row.some((value) => String(value).trim() !== '')) table.push(row);
  }

  const columns = (table.shift() || []).map((name) => String(name).trim());
  const rows = table.map((values) =>
    Object.fromEntries(columns.map((name, position) => [name, values[position] ?? ''])),
  );
  return { columns, rows };
}

/** Write the same columns and rows back to an Excel-openable CSV. */
export function stringifyCsv(columns, rows) {
  const lines = [columns, ...rows.map((row) => columns.map((column) => row?.[column] ?? ''))];
  return `\uFEFF${lines.map((line) => line.map(escapeCell).join(',')).join('\r\n')}\r\n`;
}

export async function downloadDatasetCsv(apiKey, datasetId, upstreamFetch) {
  const response = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(datasetId)}/download`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`The source dataset could not be downloaded (${response.status}): ${detail}`);
  }
  return response.text();
}

const hasLetters = (value) => /\p{L}/u.test(String(value ?? ''));

function mapWithConcurrency(items, limit, work) {
  const results = new Array(items.length);
  let cursor = 0;
  const runner = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await work(items[index], index);
    }
  };
  return Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner)).then(() => results);
}

function translationInstructions(language, country) {
  const variant = country ? ` Use ${country} conventions for dates, numbers and currency.` : '';
  return [
    `You are a neural machine translation engine. Translate every human-language word in the supplied cells into ${language}.${variant}`,
    'Keep numbers, dates, identifiers, codes, URLs, emails, symbols and punctuation unchanged. If a cell is already in the target language, copy it unchanged.',
    'Never add, remove or merge rows. Never translate column names; translate only the supplied cell text.',
    'Return strict JSON only: {"cells":[{"r":0,"c":0,"t":"translated text"}]}. Include every supplied r/c pair exactly once, in any order. No markdown or commentary.',
  ].join('\n');
}

function translationInput(language, country, cells) {
  return [
    `<target_language>${cleanString(language, 24)}</target_language>`,
    country ? `<country>${cleanString(country, 8)}</country>` : '',
    '<cells>',
    JSON.stringify(cells.map((cell) => ({ r: cell.r, c: cell.c, t: cell.t }))),
    '</cells>',
  ].filter(Boolean).join('\n');
}

function readTranslatedCells(payload, wanted) {
  const found = new Map();
  const returned = Array.isArray(payload?.cells) ? payload.cells : [];
  for (const item of returned) {
    const key = `${Number(item?.r)}:${Number(item?.c)}`;
    if (!wanted.has(key)) continue;
    const text = cleanString(item?.t, MAX_CELL_CHARS);
    if (text) found.set(key, text);
  }
  return found;
}

/**
 * Translate every text cell in place. Rows and columns are never added; cells
 * without letters, numeric codes and empty values are copied through.
 */
export async function translateRowsInPlace(apiKey, { columns, rows, language, country, askJson, onProgress } = {}) {
  const translated = rows.map((row) => Object.fromEntries(columns.map((column) => [column, row?.[column] ?? ''])));
  const groups = [];
  let group = [];
  let groupChars = 0;

  rows.forEach((row, rowIndex) => {
    const cells = columns.map((column, columnIndex) => {
      const value = String(row?.[column] ?? '');
      if (!hasLetters(value)) return null;
      return { r: rowIndex, c: columnIndex, t: value.slice(0, MAX_CELL_CHARS) };
    }).filter(Boolean);
    const size = cells.reduce((total, cell) => total + cell.t.length, 0);
    if (group.length && (group.length >= MAX_ROWS_PER_CALL || groupChars + size > MAX_INPUT_CHARS_PER_CALL)) {
      groups.push(group);
      group = [];
      groupChars = 0;
    }
    group.push({ cells, size });
    groupChars += size;
  });
  if (group.length) groups.push(group);

  if (!groups.length) return translated;

  await mapWithConcurrency(groups, TRANSLATION_CONCURRENCY, async (item, groupIndex) => {
    const cells = item.flatMap((row) => row.cells);
    if (!cells.length) return;
    const wanted = new Set(cells.map((cell) => `${cell.r}:${cell.c}`));
    const budget = Math.min(12000, Math.max(1200, Math.ceil(item.reduce((sum, row) => sum + row.size, 0) / 2)));
    const config = {
      modelId: FAST_INSTRUCT_MODEL,
      instructions: translationInstructions(language, country),
      input: translationInput(language, country, cells),
      temperature: 0.1,
      maxOutputTokens: budget,
      retryTokens: 12000,
    };
    const { parsed } = await askJson(apiKey, config, groupIndex);
    const values = readTranslatedCells(parsed, wanted);

    const missing = cells.filter((cell) => !values.has(`${cell.r}:${cell.c}`));
    if (missing.length) {
      const repair = await askJson(apiKey, {
        ...config,
        input: translationInput(language, country, missing),
        maxOutputTokens: Math.min(12000, budget + 2400),
      }, groupIndex);
      for (const [key, value] of readTranslatedCells(repair.parsed, new Set(missing.map((cell) => `${cell.r}:${cell.c}`)))) {
        values.set(key, value);
      }
    }

    for (const cell of cells) {
      const value = values.get(`${cell.r}:${cell.c}`);
      if (value) translated[cell.r][columns[cell.c]] = value;
    }
    if (onProgress) onProgress(groupIndex + 1, groups.length);
  });

  return translated;
}

/** Publish flattened prompt/completion text for Agent search. */
export async function publishCleanTranslation(apiKey, { name, rows, columns, upstreamFetch, fetchImpl } = {}) {
  const searchableCsv = searchCsv(rows, columns, name);
  const datasetId = await uploadRawDataset(apiKey, { name, csv: searchableCsv, upstreamFetch, fetchImpl });
  // upload/complete can return before the rows are queryable. Asking for the
  // retrieval index too early is rejected as "no data that can be indexed yet".
  await waitForRawDatasetReady(apiKey, datasetId, upstreamFetch, { attempts: 8, delayMs: 1000 });
  await indexRawDataset(apiKey, datasetId, upstreamFetch);
  return datasetId;
}
