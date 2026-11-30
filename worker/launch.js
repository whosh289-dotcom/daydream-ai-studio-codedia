import { cleanString, parseJsonObject } from './json.js';
import { FAST_INSTRUCT_MODEL } from './models.js';
import { deleteRawDataset, indexRawDataset, searchCsv, uploadRawDataset, waitForRawDatasetReady, waitForRetrievalIndex } from './rawDataset.js';

const MAX_ROWS = 100;
const MAX_FIELD_CHARS = 180;
const MAX_COLUMNS = 24;
const SMALL_CHUNK_ROWS = 5;
const MEDIUM_CHUNK_ROWS = 10;
const LARGE_CHUNK_ROWS = 55;
const BATCH_CONCURRENCY = 10;
const LAUNCH_ANGLES = [
  'core concepts and definitions',
  'common misconceptions',
  'step-by-step methods',
  'worked examples',
  'practice questions',
  'comparisons and contrasts',
  'real-world applications',
  'troubleshooting and edge cases',
  'short revision recaps',
  'advanced follow-ups',
];
const SECURITY_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet, noimageindex',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS },
  });
}

function launchError(error) {
  const candidates = [
    error?.message?.message,
    error?.message,
    error?.details?.message,
    error?.error?.message,
    error?.detail,
    error?.reason,
    error?.code,
    error?.name,
    error,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' || typeof candidate === 'number') return String(candidate);
  }
  const detail = error && typeof error === 'object' ? error : {};
  const keys = Object.keys(detail).slice(0, 6);
  if (keys.length) return keys.map((key) => `${key}=${String(detail[key])}`).join(', ');
  return String(error);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The shared inference account rate limits bursts, so wait and retry once. */
export async function askWithRetry(apiKey, config, askJson, index = 0, sleep = defaultSleep) {
  let last;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await askJson(apiKey, config);
    } catch (error) {
      last = error;
      const text = launchError(error);
      if (!/rate.?limit|rate_limit_exceeded|retry after/i.test(text) || attempt === 1) throw error;
      const seconds = Number(text.match(/retry after\s+(\d+)/i)?.[1] || 20);
      const wait = Math.min(70_000, Math.max(5_000, seconds * 1000 + 1000)) + (index % 5) * 750;
      await sleep(wait);
    }
  }
  throw last;
}

/** Legacy prompt/completion parser for upstream-style raw datasets. */
export function parseLaunchRows(value, expected = MAX_ROWS) {
  const object = typeof value === 'string' ? parseJsonObject(value) : value;
  const list = Array.isArray(object)
    ? object
    : Array.isArray(object?.rows)
      ? object.rows
      : Array.isArray(object?.data)
        ? object.data
        : [];
  const target = Math.min(MAX_ROWS, Math.max(1, Math.floor(Number(expected) || 1)));
  const rows = [];
  for (const item of list) {
    const prompt = cleanString(item?.prompt ?? item?.input ?? item?.question, MAX_FIELD_CHARS);
    const completion = cleanString(item?.completion ?? item?.output ?? item?.answer, MAX_FIELD_CHARS);
    if (prompt && completion) rows.push({ prompt, completion });
    if (rows.length >= target) break;
  }
  return rows;
}

/** Normalise an optional user schema into safe lowercase CSV column names. */
export function launchColumns(value) {
  if (Array.isArray(value)) {
    return launchColumns(value.map((item) => (
      typeof item === 'string' ? item : item?.name || item?.column || item?.key || ''
    )).join(', '));
  }
  const raw = String(value || '');
  if (!raw.trim()) return null;
  const seen = new Set();
  const columns = [];
  for (const part of raw.split(/[,\n]/)) {
    const name = cleanString(part, 80)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    columns.push(name);
    if (columns.length >= MAX_COLUMNS) break;
  }
  return columns.length ? columns : null;
}

/** Let the Worker's fixed fast model choose a useful table shape from the prompt. */
export async function inferLaunchColumns(apiKey, datasetPrompt, askJson, targetRows = 100) {
  const generated = await askWithRetry(apiKey, {
    instructions: [
      'Choose the full column schema for a realistic dataset. Return JSON only: {"columns":["...","..."]}. No markdown or notes.',
      `Use as many columns as the prompt genuinely needs, up to ${MAX_COLUMNS}, with lowercase snake_case names. Do not pad a two-column idea with fake fields.`,
      'Let the prompt decide the shape: text labels, categories, dates, IDs and numeric measures are all valid. When measures are relevant, include at least two so charts are useful.',
      'For larger tables include columns that allow distinct rows, such as id, date, region, category or product.',
      'Put units in the column name, never inside the values. Do not choose prompt/completion unless the user explicitly asks for Q&A text.',
    ].join('\n'),
    input: `<dataset_prompt>\n${datasetPrompt}\n</dataset_prompt>\n<target_rows>\n${targetRows}\n</target_rows>`,
    temperature: 0.1,
    modelId: FAST_INSTRUCT_MODEL,
    maxOutputTokens: 800,
    retryTokens: 800,
  }, askJson);
  const parsed = generated.parsed || parseJsonObject(generated.answer);
  const columns = launchColumns(parsed?.columns || parsed?.schema || parsed?.fields || parsed?.headers || parsed);
  if (!columns || columns.length < 2) {
    throw new Error('The model did not choose usable columns. Add them yourself or rephrase the prompt.');
  }
  return columns;
}

/** Read typed rows from structured model output using a fixed column list. */
export function parseTypedRows(value, columns, expected = MAX_ROWS) {
  const object = typeof value === 'string' ? parseJsonObject(value) : value;
  const list = Array.isArray(object)
    ? object
    : Array.isArray(object?.rows)
      ? object.rows
      : Array.isArray(object?.data)
        ? object.data
        : [];
  const target = Math.min(MAX_ROWS, Math.max(1, Math.floor(Number(expected) || 1)));
  const fields = columns || [];
  const rows = [];
  for (const item of list) {
    const byKey = new Map();
    if (item && typeof item === 'object') {
      for (const [key, val] of Object.entries(item)) byKey.set(String(key).trim().toLowerCase(), val);
    }
    const row = {};
    let filled = 0;
    for (const field of fields) {
      const text = cleanString(byKey.get(field), MAX_FIELD_CHARS);
      row[field] = text;
      if (text) filled += 1;
    }
    if (!filled) continue;
    rows.push(row);
    if (rows.length >= target) break;
  }
  return rows;
}

/** Bigger tables use bigger batches so they finish without hundreds of calls. */
export function launchBatches(target) {
  const total = Math.min(MAX_ROWS, Math.max(1, Math.floor(Number(target) || 1)));
  const chunk = total <= 50
    ? SMALL_CHUNK_ROWS
    : total <= 200 ? MEDIUM_CHUNK_ROWS : LARGE_CHUNK_ROWS;
  const batches = [];
  for (let offset = 0; offset < total; offset += chunk) {
    const size = Math.min(chunk, total - offset);
    const index = batches.length + 1;
    const base = LAUNCH_ANGLES[(index - 1) % LAUNCH_ANGLES.length];
    batches.push({
      index,
      of: Math.ceil(total / chunk),
      offset,
      size,
      total,
      angle: total > 50 ? `${base} · variation ${index}` : base,
    });
  }
  return batches;
}

/** Keep a bounded number of upstream sockets open at once. */
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Merge parallel batches without repeating prompts or exceeding the target. */
export function mergeLaunchRows(batches, target) {
  const seen = new Set();
  const rows = [];
  const limit = Math.min(MAX_ROWS, Math.max(1, Math.floor(Number(target) || 1)));
  for (const batch of batches) {
    for (const row of batch || []) {
      const key = (row.prompt
        ? String(row.prompt)
        : Object.values(row).map((value) => String(value || '')).join('\u0001'))
        .trim()
        .toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
      if (rows.length >= limit) return rows;
    }
  }
  return rows;
}

function csvCell(value) {
  let text = String(value || '').replace(/\u0000/g, '').replace(/\r?\n/g, ' ').trim().slice(0, MAX_FIELD_CHARS);
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function launchCsv(rows, columns) {
  const fields = columns?.length ? columns : ['prompt', 'completion'];
  const head = `\uFEFF${fields.join(',')}\r\n`;
  return head + rows.map((row) => fields.map((field) => csvCell(row[field])).join(',')).join('\r\n') + '\r\n';
}

const NUMERIC_HINT = /(count|num|qty|units|total|revenue|sales|price|amount|cost|rating|score|percent|rate|year|age|length|width|height|weight|temp|duration|value|budget|stock|inventory)/;

function launchInstructions(batch, columns) {
  const example = columns?.length
    ? `{"rows":[${JSON.stringify(Object.fromEntries(columns.map((name) => [name, '...'])))}]}`
    : '{"rows":[{"prompt":"...","completion":"..."}]}';
  return [
    `Return JSON only: ${example}. No markdown.`,
    columns?.length
      ? `Exactly ${batch.size} objects. Use only these columns: ${columns.join(', ')}.`
      : `Exactly ${batch.size} objects. Distinct prompts. Direct answers, no placeholders.`,
    `Focus this batch on ${batch.angle}. Cover rows ${batch.offset + 1}-${batch.offset + batch.size} of ${batch.total}; make every row freshly worded, never a repeat of another batch.`,
    columns?.filter((name) => NUMERIC_HINT.test(name)).length
      ? `Write ${columns.filter((name) => NUMERIC_HINT.test(name)).join(', ')} as plain numbers without currency symbols, commas or units. Keep every other value short.`
      : 'Keep every value short; use plain numbers for measures and short text for labels.',
    `Each field under ${MAX_FIELD_CHARS} characters. No ids, notes or extra keys.`,
  ].join('\n');
}

/**
 * Launch replaces the slow, asynchronous Adaption invent run with a Worker-side
 * generation step: the fixed fast instruct model chooses a table shape when one
 * is not supplied, writes real rows, then publishes a cloud search index and
 * keeps the original wide CSV in Worker KV for Visualize and Download.
 */
export async function launchDataset(body, { apiKey, onCreated, upstreamFetch, askJson, createLocal, fetchImpl, sleep } = {}) {
  if (typeof askJson !== 'function' || typeof upstreamFetch !== 'function') {
    return json({ error: 'The launch service is not configured.' }, 503);
  }
  const datasetPrompt = cleanString(body?.dataset_prompt, 4000);
  if (!datasetPrompt) return json({ error: 'Write a dataset prompt first.' }, 400);

  const requested = Math.floor(Number(body?.rows) || 100);
  const target = Math.min(MAX_ROWS, Math.max(1, requested));
  const name = cleanString(body?.name, 120) || 'Launched dataset';
  const requestedColumns = launchColumns(body?.columns);
  if (requestedColumns && requestedColumns.length < 2) {
    return json({ error: 'Add at least two columns, for example: product, units_sold, revenue.' }, 400);
  }
  const schemaSource = requestedColumns ? 'requested' : 'ai';
  let columns = requestedColumns;
  if (!columns) {
    try {
      columns = await inferLaunchColumns(apiKey, datasetPrompt, askJson, target);
    } catch (error) {
      return json({ error: `Could not choose table columns: ${launchError(error)}` }, 502);
    }
  }

  // Bounded parallelism keeps generation fast without opening hundreds of
  // sockets at once. One malformed batch is retried before giving up on it.
  const batches = launchBatches(target);
  const failedBatches = [];
  const generatedBatches = await mapWithConcurrency(batches, BATCH_CONCURRENCY, async (batch) => {
    const maxOutputTokens = Math.min(10000, 400 + batch.size * columns.length * 35);
    const config = {
      instructions: launchInstructions(batch, columns),
      input: `<dataset_prompt>\n${datasetPrompt}\n</dataset_prompt>\n<batch_focus>\n${batch.angle}\n</batch_focus>`,
      temperature: 0.2,
      modelId: FAST_INSTRUCT_MODEL,
      maxOutputTokens,
      retryTokens: maxOutputTokens,
    };
    let lastError;
    // A large launch has many batches, so one malformed reply should not waste
    // all the other generated rows. Retry before giving up on that batch.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const generated = await askWithRetry(apiKey, config, askJson, batch.index - 1);
        const parsed = generated.parsed || generated.answer;
        const rows = columns ? parseTypedRows(parsed, columns, batch.size) : parseLaunchRows(parsed, batch.size);
        if (rows.length) return rows;
        lastError = new Error('no structured rows');
      } catch (error) {
        lastError = error;
      }
    }
    failedBatches.push({ index: batch.index, error: launchError(lastError) });
    return [];
  });

  const rows = mergeLaunchRows(generatedBatches, target);
  if (!rows.length) {
    return json({ error: 'The model returned no usable rows. Try a more specific prompt.' }, 502);
  }

  // Two cloud records: the original wide CSV for Visualize/Download, and a
  // prompt/completion index in Adaption for Agent file search. The browser only
  // ever sees the Adaption dataset id; nothing is kept on the user's device.
  // The index is finished by normal status polling, so one Worker invocation
  // never burns the Free-plan subrequest budget on long upstream polling loops.
  const asyncIndex = true;
  let searchDatasetId;
  try {
    searchDatasetId = await uploadRawDataset(apiKey, {
      name,
      csv: searchCsv(rows, columns, name),
      upstreamFetch,
      fetchImpl,
    });
  } catch (error) {
    return json({ error: `The cloud search index could not be created: ${launchError(error)}` }, 502);
  }

  let searchStatus;
  try {
    await waitForRawDatasetReady(apiKey, searchDatasetId, upstreamFetch, { attempts: 8, delayMs: 1000, sleep });
    await indexRawDataset(apiKey, searchDatasetId, upstreamFetch);
  } catch (error) {
    await deleteRawDataset(apiKey, searchDatasetId, upstreamFetch);
    return json({ error: `The cloud search index could not become ready: ${launchError(error)}` }, 502);
  }

  try {
    if (typeof createLocal !== 'function') throw new Error('Generated table storage is not configured.');
    await createLocal({
      name,
      columns,
      rows: rows.length,
      csv: launchCsv(rows, columns),
      datasetId: searchDatasetId,
      status: asyncIndex ? 'indexing' : 'succeeded',
      file_search_ready: !asyncIndex,
    });
    await onCreated?.(searchDatasetId);
  } catch (error) {
    await deleteRawDataset(apiKey, searchDatasetId, upstreamFetch);
    return json({ error: `The generated table could not be stored: ${launchError(error)}` }, 503);
  }

  return json({
    dataset_id: searchDatasetId,
    id: searchDatasetId,
    name,
    status: asyncIndex ? 'indexing' : searchStatus?.status || 'succeeded',
    row_count: rows.length,
    delivered_rows: rows.length,
    columns,
    schema_source: schemaSource,
    batch_count: batches.length,
    failed_batches: failedBatches.length,
    batch_rows: generatedBatches.map((batch) => batch.length),
    requested_rows: target,
    clamped: target !== requested,
    engine: 'Cloudflare Worker · Adaption cloud index',
    cloud: true,
    file_search_ready: !asyncIndex,
    message: asyncIndex
      ? 'Generated rows are stored in the cloud. Visualize and Download work now; the Agent search index is finishing.'
      : 'Generated rows are stored in the cloud. Visualize, Download and Agent file search are enabled now.',
  });
}
