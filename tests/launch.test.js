import { describe, expect, test } from 'bun:test';
import { askWithRetry, inferLaunchColumns, launchBatches, launchColumns, launchCsv, launchDataset, mapWithConcurrency, mergeLaunchRows, parseLaunchRows, parseTypedRows } from '../worker/launch.js';

describe('launch dataset generation', () => {
  test('reads prompt/completion rows from structured model output', () => {
    const rows = parseLaunchRows(
      { rows: [{ prompt: 'Define photosynthesis', completion: 'Plants convert light into chemical energy.' }] },
      5,
    );
    expect(rows).toEqual([
      { prompt: 'Define photosynthesis', completion: 'Plants convert light into chemical energy.' },
    ]);
  });

  test('accepts a JSON string and common field aliases without inventing rows', () => {
    const rows = parseLaunchRows('{"rows":[{"question":"Why is the sky blue?","answer":"Rayleigh scattering."}]}', 3);
    expect(rows).toEqual([{ prompt: 'Why is the sky blue?', completion: 'Rayleigh scattering.' }]);
    expect(parseLaunchRows('{"rows":[{"prompt":"only one side"}]}', 3)).toEqual([]);
  });

  test('caps the delivered rows at the target', () => {
    const rows = parseLaunchRows({
      rows: Array.from({ length: 8 }, (_, i) => ({ prompt: `p${i}`, completion: `c${i}` })),
    }, 2);
    expect(rows).toEqual([
      { prompt: 'p0', completion: 'c0' },
      { prompt: 'p1', completion: 'c1' },
    ]);
  });

  test('splits larger launches into short parallel batches', () => {
    expect(launchBatches(5)).toMatchObject([{ index: 1, of: 1, offset: 0, size: 5, total: 5, angle: 'core concepts and definitions' }]);
    expect(launchBatches(25).map((batch) => batch.size)).toEqual([5, 5, 5, 5, 5]);
    expect(launchBatches(50).map((batch) => batch.offset)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45]);
  });

  test('uses short batches and caps launches at 100 rows', () => {
    expect(launchBatches(50).map((batch) => batch.size)).toEqual(Array(10).fill(5));
    expect(launchBatches(100).map((batch) => batch.size)).toEqual(Array(10).fill(10));
    expect(launchBatches(1000).map((batch) => batch.size)).toEqual(Array(10).fill(10));
    expect(launchBatches(5000)[0].total).toBe(100);
  });

  test('parsers and merge respect the 100-row cap', () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ prompt: `p${i}`, completion: `c${i}` }));
    expect(parseLaunchRows({ rows: many }, 5000)).toHaveLength(100);
    expect(mergeLaunchRows([many], 5000)).toHaveLength(100);
  });

  test('runs generation with bounded parallelism', async () => {
    let active = 0;
    let peak = 0;
    const result = await mapWithConcurrency(Array.from({ length: 12 }, (_, i) => i), 4, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return value * 2;
    });
    expect(peak).toBe(4);
    expect(result).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]);
  });

  test('retries a rate-limited inference call after the requested cooldown', async () => {
    let calls = 0;
    const sleeps = [];
    const value = await askWithRetry(
      'key',
      {},
      async () => {
        calls += 1;
        if (calls === 1) throw new Error('Inference rate limit reached; retry after 60 seconds');
        return { parsed: { ok: true } };
      },
      2,
      async (ms) => { sleeps.push(ms); },
    );
    expect(value.parsed).toEqual({ ok: true });
    expect(calls).toBe(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(61_000);
  });

  test('merges batches without duplicate prompts and never exceeds the target', () => {
    const rows = mergeLaunchRows([
      [{ prompt: 'Alpha', completion: 'A' }, { prompt: 'Beta', completion: 'B' }],
      [{ prompt: 'alpha', completion: 'Duplicate' }, { prompt: 'Gamma', completion: 'C' }],
    ], 3);
    expect(rows).toEqual([
      { prompt: 'Alpha', completion: 'A' },
      { prompt: 'Beta', completion: 'B' },
      { prompt: 'Gamma', completion: 'C' },
    ]);
  });

  test('normalises a user schema and reads only those typed columns', () => {
    const columns = launchColumns('Toy Sales, Units Sold, revenue!');
    expect(columns).toEqual(['toy_sales', 'units_sold', 'revenue']);
    expect(parseTypedRows({
      rows: [{ toy_sales: 'Dino kit', units_sold: '12', revenue: '240', ignored: 'x' }],
    }, columns, 3)).toEqual([{ toy_sales: 'Dino kit', units_sold: '12', revenue: '240' }]);
  });

  test('allows wide schemas up to 24 columns', () => {
    const columns = launchColumns(Array.from({ length: 30 }, (_, i) => `Column ${i + 1}`).join(','));
    expect(columns).toHaveLength(24);
    expect(columns[0]).toBe('column_1');
    expect(columns[23]).toBe('column_24');
  });

  test('lets the model choose a mixed text and numeric schema', async () => {
    const columns = await inferLaunchColumns('key', 'toy sales data', async () => ({
      parsed: { columns: [{ name: 'Product' }, { name: 'Units Sold' }, { name: 'Revenue USD' }] },
    }));
    expect(columns).toEqual(['product', 'units_sold', 'revenue_usd']);
  });

  test('defaults schema inference to a 100-row target', async () => {
    let input = '';
    await inferLaunchColumns('key', 'toy sales data', async (_apiKey, config) => {
      input = config.input;
      return { parsed: { columns: [{ name: 'Product' }, { name: 'Revenue' }] } };
    });
    expect(input).toMatch(/<target_rows>\s*100\s*<\/target_rows>/);
  });

  test('retries malformed batch output instead of failing the whole launch', async () => {
    let calls = 0;
    const reply = (payload, ok = true, status = 200) => ({ ok, status, text: async () => JSON.stringify(payload) });
    const response = await launchDataset(
      { name: 'Retry test', dataset_prompt: 'Generate one inventory row.', columns: 'item,units', rows: 1 },
      {
        askJson: async () => {
          calls += 1;
          if (calls === 1) throw new Error('The model did not return structured output.');
          return { parsed: { rows: [{ item: 'Dino kit', units: '12' }] } };
        },
        upstreamFetch: async (url, options) => {
          if (String(url).includes('/retrieval-index') && options.method === 'POST') {
            return reply({ dataset_id: 'cloud-retry', status: 'running' }, true, 202);
          }
          return reply({ dataset_id: 'cloud-retry', status: 'succeeded', upload_instructions: { url: 'https://upload.example/token', method: 'PUT' } });
        },
        fetchImpl: async () => ({ ok: true, status: 200 }),
        sleep: async () => {},
        createLocal: async (data) => ({ dataset_id: data.datasetId }),
        onCreated: async () => {},
      },
    );
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    const body = await response.json();
    expect(body.row_count).toBe(1);
    expect(body.failed_batches).toBe(0);
  });

  test('writes a custom schema CSV instead of forcing prompt/completion', () => {
    const columns = ['product', 'units_sold', 'revenue'];
    const csv = launchCsv([{ product: 'Dino kit', units_sold: '12', revenue: '240' }], columns);
    expect(csv.startsWith('\uFEFFproduct,units_sold,revenue\r\n')).toBe(true);
    expect(csv).toContain('Dino kit,12,240\r\n');
  });

  test('writes a strict two-column CSV with escaped cells', () => {
    const csv = launchCsv([{ prompt: 'Say "hello", please', completion: 'Hello.' }]);
    expect(csv.startsWith('\uFEFFprompt,completion\r\n')).toBe(true);
    expect(csv).toContain('"Say ""hello"", please",Hello.\r\n');
  });

  test('publishes a cloud search index and keeps the wide CSV in the cloud', async () => {
    let captured = null;
    let owned = null;
    const calls = [];
    const reply = (payload, ok = true, status = 200) => ({ ok, status, text: async () => JSON.stringify(payload) });
    const response = await launchDataset(
      {
        name: 'Toy sales',
        dataset_prompt: 'Generate toy sales rows.',
        columns: 'product, units_sold, revenue',
        rows: 1,
      },
      {
        askJson: async () => ({ parsed: { rows: [{ product: 'Dino kit', units_sold: '12', revenue: '240' }] } }),
        upstreamFetch: async (url, options) => {
          calls.push({ url, options });
          if (calls.length === 1) {
            return reply({ dataset_id: 'cloud-123', upload_instructions: { url: 'https://upload.example/token', method: 'PUT' } });
          }
          if (url.includes('/retrieval-index') && options.method === 'POST') {
            return reply({ dataset_id: 'cloud-123', status: 'running' }, true, 202);
          }
          if (url.includes('/retrieval-index')) {
            return reply({ dataset_id: 'cloud-123', status: 'succeeded' });
          }
          return reply({ dataset_id: 'cloud-123', status: 'succeeded' });
        },
        fetchImpl: async () => ({ ok: true, status: 200 }),
        sleep: async () => {},
        createLocal: async (data) => {
          captured = data;
          return { dataset_id: data.datasetId };
        },
        onCreated: async (id) => { owned = id; },
      },
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(4);
    expect(JSON.parse(calls[3].options.body)).toEqual({ text_columns: ['original_prompt', 'original_completion'] });
    expect(captured.datasetId).toBe('cloud-123');
    expect(captured.status).toBe('indexing');
    expect(captured.file_search_ready).toBe(false);
    expect(captured.columns).toEqual(['product', 'units_sold', 'revenue']);
    expect(captured.csv).toContain('Dino kit,12,240');
    expect(owned).toBe('cloud-123');
    const body = await response.json();
    expect(body.dataset_id).toBe('cloud-123');
    expect(body.cloud).toBe(true);
    expect(body.status).toBe('indexing');
    expect(body.file_search_ready).toBe(false);
    expect(body.local).toBeUndefined();
    expect(body.columns).toEqual(['product', 'units_sold', 'revenue']);
  });

  test('clamps oversized row requests to the 100-row demo cap', async () => {
    let generated = 0;
    const reply = (payload, ok = true, status = 200) => ({ ok, status, text: async () => JSON.stringify(payload) });
    const response = await launchDataset(
      { name: 'Capped table', dataset_prompt: 'Generate inventory rows.', columns: 'item,units', rows: 5000 },
      {
        askJson: async () => {
          generated += 1;
          return { parsed: { rows: Array.from({ length: 10 }, (_, i) => ({ item: `Item ${generated}-${i}`, units: String(i + 1) })) } };
        },
        upstreamFetch: async (url, options) => {
          if (String(url).includes('/retrieval-index') && options.method === 'POST') {
            return reply({ dataset_id: 'cloud-capped', status: 'running' }, true, 202);
          }
          return reply({ dataset_id: 'cloud-capped', status: 'succeeded', upload_instructions: { url: 'https://upload.example/token', method: 'PUT' } });
        },
        fetchImpl: async () => ({ ok: true, status: 200 }),
        sleep: async () => {},
        createLocal: async (data) => ({ dataset_id: data.datasetId }),
        onCreated: async () => {},
      },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.requested_rows).toBe(100);
    expect(body.clamped).toBe(true);
    expect(body.row_count).toBe(100);
    expect(body.status).toBe('indexing');
    expect(body.file_search_ready).toBe(false);
  });
});
