import { configuredColumnMapping, inferColumnMapping } from '../src/lib/columnMapping.js';

/**
 * Launch tables are cloud records. The wide CSV stays in Worker KV because
 * Adaption's raw ingest forces prompt/completion and discards extra columns;
 * a separate prompt/completion index is published to Adaption so Agent file
 * search can still read the generated values. Both pieces are keyed by the
 * Adaption dataset id and scoped to the signed-in Clerk user.
 */

const META_PREFIX = 'generated-dataset:';
const CSV_PREFIX = 'generated-csv:';

export function generatedDatasetDetail(meta) {
  if (!meta) return null;
  const { owner_user_id, ...publicMeta } = meta;
  return publicMeta;
}

export async function createGeneratedDataset(env, { userId, name, columns, rows, csv, datasetId, searchDatasetId, columnMapping, source = 'studio-generated', kind = 'uploaded', status = 'succeeded', file_search_ready = true } = {}) {
  if (!env.STUDIO_KV) throw new Error('Dataset storage is not configured.');
  const id = String(datasetId || '').trim();
  if (!id) throw new Error('A cloud dataset id is required.');
  const now = new Date().toISOString();
  const rowCount = Number(rows) || 0;
  const normalizedStatus = String(status || 'succeeded');
  const ready = normalizedStatus === 'succeeded' ? Boolean(file_search_ready) : false;
  const meta = {
    dataset_id: id,
    id,
    name: String(name || 'Launched table').slice(0, 120),
    kind,
    source,
    generated: true,
    search_dataset_id: searchDatasetId || id,
    status: normalizedStatus,
    row_count: rowCount,
    columns: columns || [],
    file_search_ready: ready,
    created_at: now,
    updated_at: now,
    // Row materialisation is independent of file search: Translate can return
    // complete rows while their search index is still building.
    progress: normalizedStatus === 'succeeded'
      ? { percent: 100, processed_rows: rowCount, total_rows: rowCount }
      : { percent: 0, processed_rows: 0, total_rows: rowCount },
    configured_column_mapping: configuredColumnMapping(columnMapping || inferColumnMapping(columns)),
    owner_user_id: userId,
  };
  await env.STUDIO_KV.put(`${META_PREFIX}${id}`, JSON.stringify(meta));
  await env.STUDIO_KV.put(`${CSV_PREFIX}${id}`, String(csv || ''));
  return meta;
}

export async function readGeneratedDataset(env, id, userId) {
  if (!env.STUDIO_KV || !id) return null;
  const raw = await env.STUDIO_KV.get(`${META_PREFIX}${id}`);
  if (!raw) return null;
  let meta;
  try { meta = JSON.parse(raw); } catch { return null; }
  return meta?.owner_user_id === userId ? meta : null;
}

export async function listGeneratedDatasets(env, ownedIds, userId) {
  const out = [];
  for (const id of ownedIds || []) {
    const meta = await readGeneratedDataset(env, id, userId);
    if (meta) out.push(generatedDatasetDetail(meta));
  }
  return out;
}

export async function updateGeneratedDataset(env, id, userId, patch = {}) {
  const meta = await readGeneratedDataset(env, id, userId);
  if (!meta) return null;
  const { csv, ...metaPatch } = patch;
  const updated = {
    ...meta,
    ...metaPatch,
    dataset_id: id,
    id,
    owner_user_id: userId,
    updated_at: new Date().toISOString(),
  };
  await env.STUDIO_KV.put(`${META_PREFIX}${id}`, JSON.stringify(updated));
  if (csv !== undefined) await env.STUDIO_KV.put(`${CSV_PREFIX}${id}`, String(csv || ''));
  return updated;
}

export async function readGeneratedDatasetCsv(env, id, userId) {
  const meta = await readGeneratedDataset(env, id, userId);
  if (!meta || !env.STUDIO_KV) return null;
  return env.STUDIO_KV.get(`${CSV_PREFIX}${id}`);
}

export async function deleteGeneratedDataset(env, id, userId) {
  const meta = await readGeneratedDataset(env, id, userId);
  if (!meta) return false;
  await env.STUDIO_KV.delete(`${META_PREFIX}${id}`);
  await env.STUDIO_KV.delete(`${CSV_PREFIX}${id}`);
  return true;
}
