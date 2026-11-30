import { describe, expect, test } from 'bun:test';
import {
  DEMO_COLUMNS,
  DEMO_ID_KEY,
  DEMO_NAME,
  DEMO_ROWS,
  demoDatasetDetail,
  demoDatasetDownload,
  demoDatasetRecord,
  demoSearchCsv,
  demoWideCsv,
  ensureDemoDataset,
  forkDemoDataset,
  publicDemoCopy,
  refreshDemoIndex,
} from '../worker/demoDataset.js';

function kvStub(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    put: async (key, value) => { store.set(key, String(value)); },
    delete: async (key) => { store.delete(key); },
  };
}

function reply(payload, ok = true, status = 200) {
  return { ok, status, text: async () => JSON.stringify(payload) };
}

describe('starter toy sales dataset', () => {
  test('is deterministic, realistic and internally consistent', () => {
    expect(DEMO_ROWS).toHaveLength(100);
    expect(new Set(DEMO_ROWS.map((row) => row.transaction_id)).size).toBe(100);
    expect(DEMO_ROWS[0]).toEqual({
      transaction_id: 'TS-0001',
      sale_date: '2026-01-01',
      product: 'Brick Builder Set',
      category: 'Construction',
      toy_line: 'Brick Lab',
      price_usd: '24.99',
      quantity: '1',
      discount_pct: '0',
      revenue_usd: '24.99',
      region: 'North',
      payment_method: 'card',
      customer_type: 'new',
    });
    for (const row of DEMO_ROWS) {
      const expected = Number(row.price_usd) * Number(row.quantity) * (1 - Number(row.discount_pct) / 100);
      expect(Math.abs(Number(row.revenue_usd) - expected)).toBeLessThanOrEqual(0.01);
    }
  });

  test('keeps every original column for Visualize and Download', () => {
    const csv = demoWideCsv();
    expect(csv.startsWith(`\uFEFF${DEMO_COLUMNS.join(',')}\r\n`)).toBe(true);
    expect(csv).toContain('TS-0001,2026-01-01,Brick Builder Set');
    expect(csv).toContain('24.99,1,0,24.99');
  });

  test('flattens the wide columns into a searchable prompt/completion index', () => {
    const csv = demoSearchCsv();
    expect(csv.startsWith('\uFEFFprompt,completion\r\n')).toBe(true);
    expect(csv).toContain('product=Brick Builder Set');
    expect(csv).toContain('revenue_usd=24.99');
  });

  test('exposes only friendly workspace metadata', () => {
    const record = demoDatasetRecord('cloud-123', { fileSearchReady: true });
    expect(record.name).toBe(DEMO_NAME);
    expect(record.demo).toBe(true);
    expect(record.kind).toBe('demo');
    expect(record.status).toBe('succeeded');
    expect(record.file_search_ready).toBe(true);
    expect(record.row_count).toBe(100);
    expect(record.configured_column_mapping.prompt).toBe('product');
    expect(record.configured_column_mapping.completion).toBe('revenue_usd');
    expect(record).not.toHaveProperty('owner_user_id');
  });

  test('publishes the shared index once and reuses it', async () => {
    const kv = kvStub();
    const calls = [];
    const upstreamFetch = async (url, options) => {
      calls.push({ url, options });
      if (calls.length === 1) {
        return reply({ dataset_id: 'cloud-demo', upload_instructions: { url: 'https://upload.example/token' } });
      }
      if (String(url).includes('upload/complete')) return reply({ status: 'succeeded' });
      return reply({ dataset_id: 'cloud-demo', status: 'running' }, true, 202);
    };
    const env = { STUDIO_KV: kv };

    const first = await ensureDemoDataset(env, 'studio-key', upstreamFetch, async () => ({ ok: true, status: 200 }));
    expect(first?.dataset_id).toBe('cloud-demo');
    expect(first?.file_search_ready).toBe(false);
    expect(kv.store.get(DEMO_ID_KEY)).toBe('cloud-demo');
    expect(calls).toHaveLength(3);

    const second = await ensureDemoDataset(env, 'studio-key', upstreamFetch, async () => ({ ok: true, status: 200 }));
    expect(second?.dataset_id).toBe('cloud-demo');
    expect(calls).toHaveLength(3);
  });

  test('status poll marks the starter index ready', async () => {
    const kv = kvStub({
      [DEMO_ID_KEY]: 'cloud-demo',
      'demo:toy-sales-ready': '0',
    });
    const upstreamFetch = async () => reply({ status: 'succeeded' });
    const ready = await refreshDemoIndex({ STUDIO_KV: kv }, 'studio-key', upstreamFetch);
    expect(ready.file_search_ready).toBe(true);
    expect(ready.status).toBe('succeeded');
    expect(kv.store.get('demo:toy-sales-ready')).toBe('1');
  });

  test('download works for the demo id and nothing else', async () => {
    const kv = kvStub({ [DEMO_ID_KEY]: 'cloud-demo', 'demo:toy-sales-ready': '1' });
    const env = { STUDIO_KV: kv };
    expect(await demoDatasetDownload(env, 'cloud-demo')).toContain('transaction_id,sale_date,product');
    expect(await demoDatasetDownload(env, 'another-id')).toBeNull();
    expect((await demoDatasetDetail(env, 'cloud-demo')).file_search_ready).toBe(true);
    expect(await demoDatasetDetail(env, 'another-id')).toBeNull();
  });

  test('edits start with a private copy; the shared starter is untouched', async () => {
    const kv = kvStub({ [DEMO_ID_KEY]: 'cloud-demo', 'demo:toy-sales-ready': '1' });
    const env = { STUDIO_KV: kv };
    const copy = await forkDemoDataset(env, 'cloud-demo', 'user-1', {
      column_mapping: { prompt: 'product', completion: 'revenue_usd' },
    });
    expect(copy.name).toBe('Toy sales demo (your copy)');
    expect(copy.source).toBe('studio-demo-copy');
    expect(copy.kind).toBe('demo-copy');
    expect(copy.search_dataset_id).toBe('cloud-demo');
    expect(copy.file_search_ready).toBe(true);
    expect(copy.configured_column_mapping.prompt).toBe('product');
    expect(publicDemoCopy(copy)).not.toHaveProperty('owner_user_id');
    expect(publicDemoCopy(copy).name).toBe(copy.name);
    const stored = JSON.parse(kv.store.get(`generated-dataset:${copy.dataset_id}`));
    expect(stored.owner_user_id).toBe('user-1');
    expect(kv.store.get(`generated-csv:${copy.dataset_id}`)).toContain('transaction_id,sale_date,product');
    expect(kv.store.has('generated-dataset:cloud-demo')).toBe(false);
  });

  test('a user downloads the starter only once and later edits reuse that copy', async () => {
    const kv = kvStub({ [DEMO_ID_KEY]: 'cloud-demo', 'demo:toy-sales-ready': '1' });
    const env = { STUDIO_KV: kv };

    const first = await forkDemoDataset(env, 'cloud-demo', 'user-1');
    const second = await forkDemoDataset(env, 'cloud-demo', 'user-1', {
      columnMapping: { prompt: 'region', completion: 'revenue_usd' },
      ownedIds: [first.dataset_id],
    });

    expect(second.dataset_id).toBe(first.dataset_id);
    expect(second.configured_column_mapping.prompt).toBe('region');
    const datasetKeys = [...kv.store.keys()].filter((key) => key.startsWith('generated-dataset:'));
    expect(datasetKeys).toEqual([`generated-dataset:${first.dataset_id}`]);
    expect(kv.store.get(`generated-csv:${first.dataset_id}`)).toContain('transaction_id,sale_date,product');
    expect(kv.store.has('generated-dataset:cloud-demo')).toBe(false);
  });
});
