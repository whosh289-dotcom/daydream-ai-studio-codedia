import { describe, expect, test } from 'bun:test';
import { deleteRawDataset, indexRawDataset, searchCsv, uploadRawDataset, waitForRawDatasetReady, waitForRetrievalIndex } from '../worker/rawDataset.js';

function response(payload, ok = true, status = 200) {
  return { ok, status, text: async () => JSON.stringify(payload) };
}

describe('cloud search index', () => {
  test('flattens every generated column into a prompt/completion index', () => {
    const csv = searchCsv(
      [{ product: 'Dino kit', units_sold: '12', revenue: '240' }],
      ['product', 'units_sold', 'revenue'],
      'Toy sales',
    );
    expect(csv.startsWith('\uFEFFprompt,completion\r\n')).toBe(true);
    expect(csv).toContain('product=Dino kit');
    expect(csv).toContain('units_sold=12');
    expect(csv).toContain('revenue=240');
  });

  test('creates and completes a raw dataset in the cloud', async () => {
    const calls = [];
    let created = false;
    const upstreamFetch = async (url, options) => {
      calls.push({ url, options });
      if (!created) {
        created = true;
        return response({
          dataset_id: 'cloud-123',
          upload_instructions: { url: 'https://upload.example/token', method: 'PUT' },
        });
      }
      return response({ dataset_id: 'cloud-123', status: 'succeeded' });
    };
    const uploads = [];
    const fetchImpl = async (url, options) => {
      uploads.push({ url, options });
      return { ok: true, status: 200 };
    };

    const id = await uploadRawDataset('secret-key', {
      name: 'Toy sales',
      csv: searchCsv([{ product: 'Dino', units_sold: '1', revenue: '2' }], ['product', 'units_sold', 'revenue']),
      upstreamFetch,
      fetchImpl,
    });

    expect(id).toBe('cloud-123');
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0].options.body).source.processing_mode).toBe('raw');
    expect(JSON.parse(calls[0].options.body).source.column_mapping).toEqual({ prompt: 'prompt', completion: 'completion' });
    expect(uploads[0].url).toBe('https://upload.example/token');
    expect(uploads[0].options.body).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(calls[1].options.body)).toMatchObject({ file_size_bytes: expect.any(Number), sha256: expect.any(String) });
  });

  test('waits until Adaption reports the retrieval index as ready', async () => {
    const statuses = ['running', 'succeeded'];
    const calls = [];
    const sleeps = [];
    const upstreamFetch = async (url) => {
      calls.push(url);
      return response({ status: statuses.shift() || 'succeeded' });
    };
    const payload = await waitForRawDatasetReady('secret-key', 'cloud-123', upstreamFetch, {
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(payload.status).toBe('succeeded');
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([1000]);
  });

  test('builds the retrieval index with Adaption renamed raw columns', async () => {
    let body = null;
    const upstreamFetch = async (url, options) => {
      expect(url).toContain('/datasets/cloud-123/retrieval-index');
      expect(options.method).toBe('POST');
      body = JSON.parse(options.body);
      return response({ dataset_id: 'cloud-123', status: 'running' }, true, 202);
    };
    const payload = await indexRawDataset('secret-key', 'cloud-123', upstreamFetch);
    expect(payload.status).toBe('running');
    expect(body).toEqual({ text_columns: ['original_prompt', 'original_completion'] });
  });

  test('polls the retrieval index until file search is ready', async () => {
    const statuses = ['running', 'succeeded'];
    const calls = [];
    const sleeps = [];
    const upstreamFetch = async (url) => {
      calls.push(url);
      return response({ status: statuses.shift() || 'succeeded' });
    };
    const payload = await waitForRetrievalIndex('secret-key', 'cloud-123', upstreamFetch, {
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(payload.status).toBe('succeeded');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('/datasets/cloud-123/retrieval-index');
    expect(sleeps).toEqual([1000]);
  });

  test('deletes the cloud search index when a generated table is removed', async () => {
    const calls = [];
    const upstreamFetch = async (url, options) => {
      calls.push({ url, options });
      return response({ ok: true });
    };
    expect(await deleteRawDataset('secret-key', 'cloud-123', upstreamFetch)).toBe(true);
    expect(calls[0].url).toContain('/datasets/cloud-123');
    expect(calls[0].options.method).toBe('DELETE');
  });
});
