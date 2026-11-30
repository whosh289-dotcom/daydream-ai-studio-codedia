import { ADAPTION_BASE } from './routes.js';

const CONTENT_TYPE = 'text/csv; charset=utf-8';
// Raw ingest maps prompt/completion onto original_prompt/original_completion in
// the upstream search representation; the index must use those stored names.
const INDEX_COLUMNS = ['original_prompt', 'original_completion'];
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cell(value) {
  const text = String(value ?? '').replace(/\u0000/g, '').replace(/\r?\n/g, ' ').trim().slice(0, 1800);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Adaption can only index prompt/completion pairs. Flatten every generated
 * column into searchable text so Agent file search can still find exact values
 * from a wide table while Visualize keeps the original CSV untouched.
 */
export function searchCsv(rows, columns, name = 'Generated table') {
  const fields = columns?.length ? columns : ['prompt', 'completion'];
  const label = String(name || 'Generated table').slice(0, 120);
  const lines = (rows || []).map((row, index) => {
    const pairs = fields.map((field) => `${field}=${String(row?.[field] ?? '')}`).join(', ');
    const lead = fields.slice(0, 3).map((field) => `${field}=${String(row?.[field] ?? '')}`).join(', ');
    return `${cell(`${label} · row ${index + 1}: ${lead}`)},${cell(`Fields: ${pairs}`)}`;
  });
  return `\uFEFFprompt,completion\r\n${lines.join('\r\n')}\r\n`;
}

function messageFrom(payload, status) {
  const detail = payload?.error?.message || payload?.message || payload?.error;
  if (typeof detail === 'string') return detail;
  if (detail && typeof detail === 'object') {
    const parts = ['message', 'code', 'type', 'status'].map((key) => detail[key]).filter(Boolean);
    if (parts.length) return parts.join(' · ');
  }
  return `Adaption request failed (${status}).`;
}

/** Create and finish a raw prompt/completion dataset from generated rows. */
export async function uploadRawDataset(apiKey, { name, csv, upstreamFetch, fetchImpl = fetch } = {}) {
  const bytes = new TextEncoder().encode(String(csv || ''));
  const filename = `${String(name || 'generated-table').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'generated-table'}-search.csv`;

  const created = await upstreamFetch(`${ADAPTION_BASE}/datasets`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      source: {
        files: [filename],
        file_format: 'csv',
        name: String(name || 'Generated table').slice(0, 100),
        processing_mode: 'raw',
        column_mapping: { prompt: 'prompt', completion: 'completion' },
      },
    }),
  });
  const createdText = await created.text();
  let payload;
  try { payload = createdText ? JSON.parse(createdText) : null; } catch { payload = null; }
  if (!created.ok) throw new Error(messageFrom(payload, created.status));

  const instructions = payload?.upload_instructions;
  const datasetId = payload?.dataset_id || payload?.id;
  if (!instructions?.url || !datasetId) throw new Error('Adaption did not return upload instructions for the search index.');

  const upload = await fetchImpl(instructions.url, {
    method: instructions.method || 'PUT',
    headers: { 'Content-Type': CONTENT_TYPE },
    body: bytes,
    signal: AbortSignal.timeout(60_000),
  });
  if (!upload.ok) throw new Error(`The search index could not be uploaded (${upload.status}).`);

  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const completed = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(datasetId)}/upload/complete`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file_size_bytes: bytes.byteLength, sha256 }),
  });
  const completeText = await completed.text();
  let completePayload;
  try { completePayload = completeText ? JSON.parse(completeText) : null; } catch { completePayload = null; }
  if (!completed.ok) throw new Error(messageFrom(completePayload, completed.status));

  return datasetId;
}

/** Adaption reports a raw dataset as ready only after its retrieval index is built. */
export async function waitForRawDatasetReady(apiKey, datasetId, upstreamFetch, { attempts = 24, delayMs = 1000, sleep = defaultSleep } = {}) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(datasetId)}/status`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    const text = await response.text();
    let payload;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    if (response.ok && payload) {
      const status = String(payload.status || payload.dataset?.status || '').toLowerCase();
      if (status === 'succeeded' || status === 'ready' || status === 'completed') return payload;
      if (status === 'failed' || status === 'error') {
        throw new Error(String(payload.error_data?.message || payload.error || 'The cloud search index failed to build.'));
      }
      last = payload;
    }
    await sleep(delayMs);
  }
  throw new Error(`The cloud search index did not become ready in time${last?.status ? ` (${last.status})` : ''}.`);
}

/** Ask Adaption to build the retrieval index needed by Agent file search. */
export async function indexRawDataset(apiKey, datasetId, upstreamFetch) {
  const response = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(datasetId)}/retrieval-index`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text_columns: INDEX_COLUMNS }),
  });
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  if (!response.ok) throw new Error(messageFrom(payload, response.status));
  return payload;
}

/** File search only accepts a dataset after Adaption's retrieval index succeeds. */
export async function waitForRetrievalIndex(apiKey, datasetId, upstreamFetch, { attempts = 120, delayMs = 1000, sleep = defaultSleep } = {}) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(datasetId)}/retrieval-index`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    const text = await response.text();
    let payload;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    if (response.ok && payload) {
      const status = String(payload.status || payload.index?.status || '').toLowerCase();
      if (status === 'succeeded' || status === 'ready' || status === 'completed') return payload;
      if (status === 'failed' || status === 'error') {
        throw new Error(String(payload.error_data?.message || payload.error || payload.message || 'The retrieval index failed to build.'));
      }
      last = payload;
    }
    await sleep(delayMs);
  }
  throw new Error(`The retrieval index did not become ready in time${last?.status ? ` (${last.status})` : ''}.`);
}

/** Remove the cloud search index when its generated table is deleted. */
export async function deleteRawDataset(apiKey, datasetId, upstreamFetch) {
  if (!datasetId) return false;
  try {
    const response = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(datasetId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    return response.ok;
  } catch {
    return false;
  }
}
