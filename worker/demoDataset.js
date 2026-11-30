import { suggestColumnMapping, configuredColumnMapping } from '../src/lib/columnMapping.js';
import { createGeneratedDataset, generatedDatasetDetail, readGeneratedDataset, updateGeneratedDataset } from './generatedDatasets.js';
import { ADAPTION_BASE } from './routes.js';
import { indexRawDataset, searchCsv, uploadRawDataset } from './rawDataset.js';

/**
 * A ready-made toy sales table for every account and guest. The wide CSV is
 * deterministic and lives here; the only cloud artefact is one shared search
 * index, published once into Worker KV and reused by all workspaces.
 */
export const DEMO_NAME = 'Toy sales demo';
export const DEMO_ID_KEY = 'demo:toy-sales-id';
const READY_KEY = 'demo:toy-sales-ready';
const LOCK_KEY = 'demo:toy-sales-lock';
const LOCK_MS = 10 * 60 * 1000;

export const DEMO_COLUMNS = [
  'transaction_id',
  'sale_date',
  'product',
  'category',
  'toy_line',
  'price_usd',
  'quantity',
  'discount_pct',
  'revenue_usd',
  'region',
  'payment_method',
  'customer_type',
];

const PRODUCTS = [
  ['Brick Builder Set', 'Construction', 'Brick Lab'],
  ['Dino Dig Kit', 'Science', 'Prehistoric Pals'],
  ['Space Rover Kit', 'Science', 'Orbit Builders'],
  ['Marble Run', 'Construction', 'Loop Works'],
  ['Robot Arm', 'STEM', 'Mini Engineers'],
  ['Puzzle Cube', 'Puzzles', 'Twist & Turn'],
  ['Wooden Train Set', 'Preschool', 'Railway Town'],
  ['Chemistry Lab', 'Science', 'Little Scientists'],
  ['Robot Dog', 'STEM', 'Pocket Robots'],
  ['Animal Figures', 'Preschool', 'Wild World'],
];
const REGIONS = ['North', 'South', 'East', 'West'];
const PAYMENTS = ['card', 'bank transfer', 'cash', 'wallet'];
const CUSTOMERS = ['new', 'returning', 'member'];
const PRICES = [24.99, 34.5, 42, 18.75, 59.99, 12.25, 47.5, 29.99, 69, 15.5];

function money(value) {
  return Number(value).toFixed(2);
}

/** Fixed rows: no model call, no randomness, identical for every user. */
export function toySalesRows() {
  return Array.from({ length: 100 }, (_, index) => {
    const [product, category, toyLine] = PRODUCTS[index % PRODUCTS.length];
    const price = PRICES[(index * 3) % PRICES.length];
    const quantity = 1 + ((index * 2) % 6);
    const discount = [0, 0, 5, 10, 15][index % 5];
    const revenue = money(price * quantity * (1 - discount / 100));
    return {
      transaction_id: `TS-${String(index + 1).padStart(4, '0')}`,
      sale_date: `2026-${String((index % 12) + 1).padStart(2, '0')}-${String((index % 27) + 1).padStart(2, '0')}`,
      product,
      category,
      toy_line: toyLine,
      price_usd: money(price),
      quantity: String(quantity),
      discount_pct: String(discount),
      revenue_usd: revenue,
      region: REGIONS[index % REGIONS.length],
      payment_method: PAYMENTS[index % PAYMENTS.length],
      customer_type: CUSTOMERS[index % CUSTOMERS.length],
    };
  });
}

export const DEMO_ROWS = toySalesRows();

function csvCell(value) {
  let text = String(value ?? '').replace(/\u0000/g, '').replace(/\r?\n/g, ' ').trim();
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The original wide table used by Visualize, Analyse, Inspect and Download. */
export function demoWideCsv(rows = DEMO_ROWS) {
  const lines = (rows || []).map((row) => DEMO_COLUMNS.map((column) => csvCell(row[column])).join(','));
  return `\uFEFF${DEMO_COLUMNS.join(',')}\r\n${lines.join('\r\n')}\r\n`;
}

/** Adaption can only index prompt/completion, so flatten all columns. */
export function demoSearchCsv() {
  return searchCsv(DEMO_ROWS, DEMO_COLUMNS, DEMO_NAME);
}

export function demoDatasetRecord(id, { fileSearchReady = false } = {}) {
  if (!id) return null;
  const ready = Boolean(fileSearchReady);
  return {
    dataset_id: id,
    id,
    name: DEMO_NAME,
    kind: 'demo',
    source: 'studio-demo',
    sourceLabel: 'Starter dataset',
    demo: true,
    generated: true,
    search_dataset_id: id,
    status: ready ? 'succeeded' : 'indexing',
    row_count: DEMO_ROWS.length,
    columns: DEMO_COLUMNS,
    configured_column_mapping: configuredColumnMapping(suggestColumnMapping(DEMO_COLUMNS)),
    file_search_ready: ready,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    progress: ready
      ? { percent: 100, processed_rows: DEMO_ROWS.length, total_rows: DEMO_ROWS.length }
      : { percent: 0, processed_rows: 0, total_rows: DEMO_ROWS.length },
  };
}

export async function readDemoId(env) {
  if (!env?.STUDIO_KV) return null;
  return (await env.STUDIO_KV.get(DEMO_ID_KEY)) || null;
}

export async function isDemoDataset(env, id) {
  if (!id) return false;
  return (await readDemoId(env)) === String(id);
}

export async function demoDatasetDetail(env, id) {
  if (!env?.STUDIO_KV || !(await isDemoDataset(env, id))) return null;
  const ready = (await env.STUDIO_KV.get(READY_KEY)) === '1';
  return demoDatasetRecord(id, { fileSearchReady: ready });
}

export async function demoDatasetDownload(env, id) {
  return (await isDemoDataset(env, id)) ? demoWideCsv() : null;
}

/**
 * Copy-on-write for the starter. Each user downloads the shared table once
 * into one private studio record; later edits reuse that same record. Actions
 * read the shared source but publish their own new dataset, so
 * the starter index is only ever read, never changed.
 */
export async function forkDemoDataset(env, sourceId, userId, { columnMapping, ownedIds } = {}) {
  const source = await demoDatasetDetail(env, sourceId);
  if (!source || !userId) return null;

  for (const id of ownedIds || []) {
    const existing = await readGeneratedDataset(env, id, userId);
    const isStarterCopy = existing && (
      existing.copied_from === sourceId ||
      (existing.source === 'studio-demo-copy' && existing.search_dataset_id === sourceId)
    );
    if (!isStarterCopy) continue;
    const mapping = columnMapping && typeof columnMapping === 'object'
      ? configuredColumnMapping(columnMapping)
      : null;
    const updated = mapping
      ? await updateGeneratedDataset(env, id, userId, { configured_column_mapping: mapping })
      : existing;
    return { ...(updated || existing), copied_from: sourceId, sourceLabel: 'Your copy of the starter' };
  }

  const copyId = crypto.randomUUID();
  const mapping = columnMapping && typeof columnMapping === 'object'
    ? configuredColumnMapping(columnMapping)
    : source.configured_column_mapping;
  const created = await createGeneratedDataset(env, {
    userId,
    name: `${DEMO_NAME} (your copy)`,
    columns: source.columns,
    rows: source.row_count,
    csv: demoWideCsv(),
    datasetId: copyId,
    searchDatasetId: sourceId,
    columnMapping: mapping,
    source: 'studio-demo-copy',
    kind: 'demo-copy',
    status: source.status,
    file_search_ready: source.file_search_ready,
  });
  const copy = await updateGeneratedDataset(env, copyId, userId, {
    copied_from: sourceId,
    sourceLabel: 'Your copy of the starter',
  });
  return { ...(copy || created), copied_from: sourceId, sourceLabel: 'Your copy of the starter' };
}

/** Strip the owner field before a freshly forked copy is sent to the browser. */
export function publicDemoCopy(copy) {
  return copy ? { ...generatedDatasetDetail(copy), copied_from: copy.copied_from, sourceLabel: copy.sourceLabel } : null;
}

/**
 * Publish the shared search index once. A short KV lock stops concurrent
 * first visitors from creating duplicate upstream datasets.
 */
export async function ensureDemoDataset(env, apiKey, upstreamFetch, fetchImpl = fetch) {
  if (!env?.STUDIO_KV || !apiKey) return null;
  const existing = await readDemoId(env);
  if (existing) return demoDatasetDetail(env, existing);

  const lockedAt = Number((await env.STUDIO_KV.get(LOCK_KEY)) || 0);
  if (lockedAt && Date.now() - lockedAt < LOCK_MS) return null;
  await env.STUDIO_KV.put(LOCK_KEY, String(Date.now()));

  try {
    const id = await uploadRawDataset(apiKey, {
      name: DEMO_NAME,
      csv: demoSearchCsv(),
      upstreamFetch,
      fetchImpl,
    });
    await indexRawDataset(apiKey, id, upstreamFetch);
    await env.STUDIO_KV.put(DEMO_ID_KEY, id);
    await env.STUDIO_KV.put(READY_KEY, '0');
    return demoDatasetDetail(env, id);
  } catch (error) {
    console.error('Starter dataset could not be published:', error?.message || String(error));
    return null;
  } finally {
    await env.STUDIO_KV.delete(LOCK_KEY).catch(() => undefined);
  }
}

/** Front the retrieval-index poll with a friendly status for the starter table. */
export async function refreshDemoIndex(env, apiKey, upstreamFetch) {
  const id = await readDemoId(env);
  if (!id) return null;
  if ((await env.STUDIO_KV.get(READY_KEY)) === '1') return demoDatasetDetail(env, id);

  try {
    const response = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(id)}/retrieval-index`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    const text = await response.text();
    const payload = text ? JSON.parse(text) : null;
    const status = String(payload?.status || payload?.index?.status || '').toLowerCase();
    if (response.ok && ['succeeded', 'ready', 'completed'].includes(status)) {
      await env.STUDIO_KV.put(READY_KEY, '1');
    }
  } catch {
    // Keep the indexing status and let the next poll pick it up.
  }
  return demoDatasetDetail(env, id);
}
