import { ADAPTION_BASE } from './routes.js';
import { parseCsv, stringifyCsv } from './translatedDatasets.js';

const SUPPORTED = ['csv', 'json', 'jsonl', 'parquet', 'pdf', 'docx', 'pptx', 'xlsx', 'html', 'zip', 'txt'];
const MAX_SOURCE_BYTES = 12 * 1024 * 1024;

const CONTENT_TYPES = {
  csv: 'text/csv; charset=utf-8',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet, noimageindex',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

/** Block loopback/private destinations; only public http(s) URLs may be ingested. */
export function isPublicHttpUrl(value) {
  try {
    const target = new URL(String(value || ''));
    if (!['http:', 'https:'].includes(target.protocol)) return false;
    if (target.username || target.password) return false;
    const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (host === '::1' || host === '::' || host === '0.0.0.0' || /^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(host)) return false;
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return false;
    if (/^169\.254\./.test(host) || /^fe80[:%]/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host) || /^::ffff:/i.test(host)) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Choose a supported format from the URL suffix, then the response content type. */
export function sourceExtension(url, contentType = '') {
  try {
    const pathname = new URL(String(url || '')).pathname.toLowerCase();
    const match = pathname.match(/\.([a-z0-9]+)$/);
    if (match && SUPPORTED.includes(match[1])) return match[1];
  } catch {
    // Fall through to the content type.
  }
  const type = String(contentType || '').toLowerCase().split(';')[0].trim();
  const byType = {
    'text/csv': 'csv',
    'application/csv': 'csv',
    'application/json': 'json',
    'text/json': 'json',
    'application/x-ndjson': 'jsonl',
    'application/jsonl': 'jsonl',
    'application/jsonlines': 'jsonl',
    'text/plain': 'txt',
    'text/html': 'html',
    'application/pdf': 'pdf',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/zip': 'zip',
    'application/vnd.apache.parquet': 'parquet',
  };
  return byType[type] || null;
}

/** Pick prompt/completion columns from a tabular file's header for raw ingest. */
export function inferColumns(text, extension) {
  const sample = String(text || '').replace(/^\uFEFF/, '');
  if (extension === 'csv') {
    const header = sample.split(/\r?\n/).find((line) => line.trim()) || '';
    const columns = (header.match(/("([^"]|"")*"|[^,])+/g) || [])
      .map((cell) => cell.trim().replace(/^"|"$/g, '').replace(/""/g, '"'))
      .filter(Boolean);
    return columns.length >= 2 ? { prompt: columns[0], completion: columns[1] } : null;
  }
  if (extension === 'jsonl') {
    for (const line of sample.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        const keys = row && typeof row === 'object' ? Object.keys(row) : [];
        return keys.length >= 2 ? { prompt: keys[0], completion: keys[1] } : null;
      } catch {
        return null;
      }
    }
    return null;
  }
  if (extension === 'json') {
    try {
      const parsed = JSON.parse(sample);
      const row = Array.isArray(parsed) ? parsed.find((item) => item && typeof item === 'object') : parsed;
      const keys = row && typeof row === 'object' ? Object.keys(row) : [];
      return keys.length >= 2 ? { prompt: keys[0], completion: keys[1] } : null;
    } catch {
      return null;
    }
  }
  return null;
}

function jsonRows(value) {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  if (value && typeof value === 'object') {
    for (const key of ['data', 'rows', 'items', 'records']) {
      const nested = jsonRows(value[key]);
      if (nested.length) return nested;
    }
    return [value];
  }
  return [];
}

/** Keep the source's full row shape for Visualize, Download and Translate. */
export function tabularTable(text, extension) {
  if (extension === 'csv') return parseCsv(text);
  if (extension === 'jsonl') {
    const rows = jsonRows(String(text || '').split(/\r?\n/).map((line) => {
      if (!line.trim()) return null;
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean));
    const columns = [];
    for (const row of rows) {
      for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
    }
    if (!columns.length || !rows.length) return null;
    return { columns, rows: rows.map((row) => Object.fromEntries(columns.map((column) => [column, jsonCell(row[column])]))) };
  }
  if (extension === 'json') {
    let parsed;
    try { parsed = JSON.parse(String(text || '')); } catch { return null; }
    const rows = jsonRows(parsed);
    const columns = [];
    for (const row of rows) {
      for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
    }
    if (!columns.length || !rows.length) return null;
    return { columns, rows: rows.map((row) => Object.fromEntries(columns.map((column) => [column, jsonCell(row[column])]))) };
  }
  return null;
}

function jsonCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function sourceFilename(url, extension) {
  let base = 'dataset';
  try {
    const part = decodeURIComponent(new URL(String(url)).pathname.split('/').filter(Boolean).pop() || '');
    base = part.replace(/\.[a-z0-9]+$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'dataset';
  } catch {
    // Use the default name.
  }
  return `${base}.${extension}`;
}

/**
 * Fetch a public source in the Worker, create the Adaption dataset, and upload
 * the bytes to its presigned destination. The browser never sees the signed URL
 * or the studio Adaption key.
 */
export async function ingestDataset(body, { apiKey, onCreated, upstreamFetch, createLocal, fetchImpl = fetch }) {
  const url = String(body?.url || '').trim();
  const name = String(body?.name || '').trim().slice(0, 120);
  if (!isPublicHttpUrl(url)) return json({ error: 'Add a public http(s) source URL.' }, 400);

  let sourceResponse;
  let currentUrl = url;
  try {
    for (let hop = 0; hop <= 3; hop += 1) {
      sourceResponse = await fetchImpl(currentUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
        headers: { Accept: '*/*', 'User-Agent': 'DaydreamStudio/1.0' },
      });
      if (sourceResponse.status >= 300 && sourceResponse.status < 400) {
        const location = sourceResponse.headers?.get?.('Location');
        if (!location || hop === 3) return json({ error: 'Too many redirects from source URL.' }, 502);
        const nextUrl = new URL(location, currentUrl).toString();
        if (!isPublicHttpUrl(nextUrl)) return json({ error: 'Redirect to a private or non-public URL is blocked.' }, 400);
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
  } catch {
    return json({ error: 'The source URL could not be reached.' }, 502);
  }
  if (!sourceResponse.ok) return json({ error: `Source returned ${sourceResponse.status}.` }, 502);

  const declaredLength = Number(sourceResponse.headers.get('Content-Length') || 0);
  if (declaredLength > MAX_SOURCE_BYTES) return json({ error: 'The source file is too large (12 MB limit).' }, 413);

  let bytes;
  try {
    if (sourceResponse.body?.getReader) {
      const reader = sourceResponse.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        total += value.byteLength;
        if (total > MAX_SOURCE_BYTES) {
          await reader.cancel().catch(() => {});
          return json({ error: 'The source file is too large (12 MB limit).' }, 413);
        }
        chunks.push(value);
      }
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      bytes = combined.buffer;
    } else {
      bytes = await sourceResponse.arrayBuffer();
    }
  } catch {
    return json({ error: 'The source file could not be read.' }, 502);
  }
  if (bytes.byteLength > MAX_SOURCE_BYTES) return json({ error: 'The source file is too large (12 MB limit).' }, 413);

  const extension = sourceExtension(url, sourceResponse.headers.get('Content-Type'));
  if (!extension) {
    return json({ error: 'Unsupported file type. Use .csv, .json, .jsonl, .parquet, .pdf, .docx, .pptx, .xlsx, .html, .zip or .txt.' }, 400);
  }

  const filename = sourceFilename(url, extension);
  const source = { files: [filename], file_format: extension, name: name || filename };

  // Tabular files can be materialised as ready rows without a credit-spending
  // adaptation run. Adaption only accepts a prompt/completion pair, so the
  // first two source columns feed the search index while the full row shape is
  // kept locally for Visualize, Download and Translate.
  let localTable = null;
  let mapping = null;
  if (['csv', 'json', 'jsonl'].includes(extension)) {
    const text = new TextDecoder().decode(bytes);
    localTable = tabularTable(text, extension);
    mapping = localTable?.columns?.length >= 2
      ? { prompt: localTable.columns[0], completion: localTable.columns[1] }
      : inferColumns(text.slice(0, 65_536), extension);
    if (mapping) {
      source.processing_mode = 'raw';
      source.column_mapping = mapping;
    }
  }

  let upstream;
  try {
    upstream = await upstreamFetch(`${ADAPTION_BASE}/datasets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ source }),
    });
  } catch {
    return json({ error: 'Adaption could not be reached.' }, 502);
  }

  const text = await upstream.text();
  let payload;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
  if (!upstream.ok) {
    const message = payload?.error?.message || payload?.message || payload?.error || `Adaption request failed (${upstream.status}).`;
    return json({ error: String(message) }, upstream.status);
  }

  const instructions = payload?.upload_instructions;
  let finalPayload = payload;
  if (instructions?.url) {
    try {
      const upload = await fetchImpl(instructions.url, {
        method: instructions.method || 'PUT',
        headers: { 'Content-Type': CONTENT_TYPES[extension] || 'application/octet-stream' },
        body: bytes,
        signal: AbortSignal.timeout(60_000),
      });
      if (!upload.ok) return json({ error: `The source file could not be uploaded (${upload.status}).` }, 502);
    } catch {
      return json({ error: 'The source file could not be uploaded to Adaption.' }, 502);
    }

    // The PUT only stages the object. Complete the upload on the dataset we
    // just created so its source config (including raw column mapping) survives.
    const createdId = payload?.dataset_id || payload?.id;
    if (createdId) {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      let completeResponse;
      try {
        completeResponse = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(createdId)}/upload/complete`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ file_size_bytes: bytes.byteLength, sha256 }),
        });
      } catch {
        return json({ error: 'Adaption could not be reached to finish the upload.' }, 502);
      }
      const completeText = await completeResponse.text();
      let completePayload;
      try { completePayload = completeText ? JSON.parse(completeText) : null; } catch { completePayload = null; }
      if (!completeResponse.ok) {
        const message = completePayload?.error?.message || completePayload?.message || completePayload?.error || `Upload completion failed (${completeResponse.status}).`;
        return json({ error: String(message) }, completeResponse.status);
      }
      finalPayload = { ...payload, ...(completePayload && typeof completePayload === 'object' ? completePayload : {}) };
    }
  }

  const datasetId = finalPayload?.dataset_id || finalPayload?.id;
  if (datasetId) {
    await onCreated?.(datasetId);
    if (localTable) {
      if (typeof createLocal !== 'function') throw new Error('Wide table storage is not configured.');
      await createLocal({
        name: source.name,
        columns: localTable.columns,
        rows: localTable.rows.length,
        csv: stringifyCsv(localTable.columns, localTable.rows),
        datasetId,
        columnMapping: mapping,
        status: 'succeeded',
        file_search_ready: true,
      });
    }
  }

  // Never return the signed upload URL or upstream account details to the browser.
  return json({
    dataset_id: datasetId || null,
    status: finalPayload?.status || payload?.status || 'pending',
    name: source.name,
    message: 'Ingest started. Poll status, then open Visualize.',
  });
}
