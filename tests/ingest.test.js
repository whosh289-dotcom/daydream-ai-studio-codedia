import { describe, expect, test } from 'bun:test';
import { inferColumns, ingestDataset, isPublicHttpUrl, sourceExtension, tabularTable } from '../worker/ingest.js';

describe('worker-side ingestion', () => {
  test('accepts public http(s) URLs', () => {
    expect(isPublicHttpUrl('https://raw.githubusercontent.com/mwaskom/seaborn-data/master/iris.csv')).toBe(true);
    expect(isPublicHttpUrl('http://example.com/data.json')).toBe(true);
  });

  test('rejects local and private destinations', () => {
    for (const url of [
      'http://localhost/data.csv',
      'http://127.0.0.1/data.csv',
      'https://192.168.1.4/data.csv',
      'https://10.0.0.5/data.csv',
      'https://172.16.0.1/data.csv',
      'https://169.254.169.254/latest/meta-data',
      'file:///etc/passwd',
      'https://user:pass@example.com/data.csv',
      'not a url',
    ]) {
      expect(isPublicHttpUrl(url)).toBe(false);
    }
  });

  test('detects supported file formats from the URL or content type', () => {
    expect(sourceExtension('https://example.com/iris.csv')).toBe('csv');
    expect(sourceExtension('https://example.com/rows.JSONL?token=1')).toBe('jsonl');
    expect(sourceExtension('https://example.com/download', 'text/csv; charset=utf-8')).toBe('csv');
    expect(sourceExtension('https://example.com/download', 'application/json')).toBe('json');
    expect(sourceExtension('https://example.com/page.php')).toBe(null);
  });

  test('infers prompt and completion columns for raw tabular ingest', () => {
    expect(inferColumns('"question","answer"\n"one","two"\n', 'csv')).toEqual({ prompt: 'question', completion: 'answer' });
    expect(inferColumns('{"input":"a","output":"b"}\n', 'jsonl')).toEqual({ prompt: 'input', completion: 'output' });
    expect(inferColumns('[{"q":"a","a":"b"}]', 'json')).toEqual({ prompt: 'q', completion: 'a' });
    expect(inferColumns('onlyone\nvalue', 'csv')).toBe(null);
  });

  test('keeps every tabular column for the studio table', () => {
    const csv = tabularTable('SepalLength,SepalWidth,Name\n5.1,3.5,Iris-setosa\n', 'csv');
    expect(csv.columns).toEqual(['SepalLength', 'SepalWidth', 'Name']);
    expect(csv.rows[0].Name).toBe('Iris-setosa');

    const jsonl = tabularTable('{"a":1,"b":"x"}\n{"a":2,"c":"y"}\n', 'jsonl');
    expect(jsonl.columns).toEqual(['a', 'b', 'c']);
    expect(jsonl.rows[1]).toEqual({ a: '2', b: '', c: 'y' });

    const json = tabularTable('{"data":[{"q":"one","a":"two"}]}', 'json');
    expect(json.columns).toEqual(['q', 'a']);
  });

  test('stores the full ingested CSV alongside the two-column cloud index', async () => {
    const sourceUrl = 'https://example.com/iris.csv';
    const bytes = new TextEncoder().encode('SepalLength,SepalWidth,Name\n5.1,3.5,Iris-setosa\n');
    const calls = [];
    const sourceResponse = {
      ok: true,
      status: 200,
      headers: { get: () => 'text/csv' },
      arrayBuffer: async () => bytes,
    };
    const uploadResponse = { ok: true, status: 200 };
    const fetchImpl = async (url) => url === sourceUrl ? sourceResponse : uploadResponse;
    const upstreamFetch = async (url, options) => {
      calls.push({ url, options });
      if (String(url).endsWith('/datasets')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            dataset_id: 'cloud-123',
            upload_instructions: { url: 'https://upload.example/token', method: 'PUT' },
          }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ dataset_id: 'cloud-123', status: 'succeeded' }) };
    };
    const locals = [];

    const result = await ingestDataset({ url: sourceUrl, name: 'Iris flowers' }, {
      apiKey: 'secret-key',
      upstreamFetch,
      fetchImpl,
      onCreated: (id) => calls.push({ owned: id }),
      createLocal: (meta) => locals.push(meta),
    });

    expect((await result.json()).dataset_id).toBe('cloud-123');
    expect(JSON.parse(calls[0].options.body).source.column_mapping).toEqual({ prompt: 'SepalLength', completion: 'SepalWidth' });
    expect(locals).toHaveLength(1);
    expect(locals[0].columns).toEqual(['SepalLength', 'SepalWidth', 'Name']);
    expect(locals[0].rows).toBe(1);
    expect(locals[0].csv).toContain('Iris-setosa');
    expect(locals[0].status).toBe('succeeded');
  });
});
