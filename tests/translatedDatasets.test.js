import { describe, expect, test } from 'bun:test';
import {
  downloadDatasetCsv,
  parseCsv,
  publishCleanTranslation,
  stringifyCsv,
  translateRowsInPlace,
} from '../worker/translatedDatasets.js';

const SOURCE_CSV = '\uFEFFgreeting,transaction_id,note\r\n"Hello, team",T1003,"—"\r\nWorld,T1004,\r\n';

function mockAskJson(translations = {}) {
  return async (_apiKey, config) => {
    const match = config.input.match(/<cells>([\s\S]*?)<\/cells>/);
    const cells = JSON.parse(match[1]);
    return {
      parsed: {
        cells: cells.map((cell) => ({ r: cell.r, c: cell.c, t: translations[cell.t] || cell.t })),
      },
    };
  };
}

describe('translated datasets', () => {
  test('parses quoted cells, commas and a UTF-8 BOM', () => {
    const parsed = parseCsv(SOURCE_CSV);
    expect(parsed.columns).toEqual(['greeting', 'transaction_id', 'note']);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual({ greeting: 'Hello, team', transaction_id: 'T1003', note: '—' });
    expect(parsed.rows[1]).toEqual({ greeting: 'World', transaction_id: 'T1004', note: '' });
  });

  test('writes the same columns and rows back to CSV', () => {
    const { columns, rows } = parseCsv(SOURCE_CSV);
    const csv = stringifyCsv(columns, rows);
    expect(parseCsv(csv)).toEqual({ columns, rows });
  });

  test('translates text cells in place without adding rows or columns', async () => {
    const { columns, rows } = parseCsv(SOURCE_CSV);
    const translated = await translateRowsInPlace('key', {
      columns,
      rows,
      language: 'es',
      askJson: mockAskJson({ 'Hello, team': 'Hola, equipo', World: 'Mundo' }),
    });

    expect(translated).toHaveLength(2);
    expect(Object.keys(translated[0])).toEqual(columns);
    expect(translated[0].greeting).toBe('Hola, equipo');
    expect(translated[0].transaction_id).toBe('T1003');
    expect(translated[0].note).toBe('—');
    expect(translated[1].greeting).toBe('Mundo');
    expect(translated[1].transaction_id).toBe('T1004');
    expect(csvHasMetadata(stringifyCsv(columns, translated))).toBe(false);
  });

  test('asks the fixed fast model to translate every supplied cell', async () => {
    const { columns, rows } = parseCsv(SOURCE_CSV);
    const configs = [];
    await translateRowsInPlace('key', {
      columns,
      rows,
      language: 'hi',
      country: 'IN',
      askJson: async (_apiKey, config) => {
        configs.push(config);
        return { parsed: { cells: [] } };
      },
    });

    expect(configs.length).toBeGreaterThan(0);
    expect(configs[0].modelId).toBe('gemma-4-31b-it');
    expect(configs[0].instructions).toMatch(/every human-language word/i);
    expect(configs[0].instructions).toMatch(/never add, remove or merge rows/i);
    expect(configs[0].input).toContain('<target_language>hi</target_language>');
    expect(configs[0].input).toContain('<country>IN</country>');
  });

  test('keeps cells through when they contain no translatable letters', async () => {
    const columns = ['id', 'amount'];
    const rows = [{ id: '1003', amount: '12.50' }];
    let calls = 0;
    const translated = await translateRowsInPlace('key', {
      columns,
      rows,
      language: 'es',
      askJson: async () => { calls += 1; return { parsed: { cells: [] } }; },
    });
    expect(calls).toBe(0);
    expect(translated).toEqual(rows);
  });

  test('does not truncate long cells before translating them', async () => {
    const longCell = 'Hello team, '.repeat(200);
    const columns = ['message'];
    const rows = [{ message: longCell }];
    let input = '';
    await translateRowsInPlace('key', {
      columns,
      rows,
      language: 'es',
      askJson: async (_apiKey, config) => {
        input = config.input;
        return { parsed: { cells: [] } };
      },
    });
    expect(input).toContain(longCell);
  });

  test('downloads the source CSV as JSON instead of text/csv', async () => {
    let headers;
    const upstreamFetch = async (_url, options) => {
      headers = options.headers;
      return { ok: true, status: 200, text: async () => SOURCE_CSV };
    };
    const csv = await downloadDatasetCsv('key', 'source-id', upstreamFetch);
    expect(csv).toBe(SOURCE_CSV);
    expect(headers.Accept).toBe('application/json');
  });

  test('publishes translated rows as a searchable cloud table', async () => {
    const calls = [];
    let uploaded = '';
    const upstreamFetch = async (url, options) => {
      calls.push({ url, options });
      if (String(url).endsWith('/datasets') && options.method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            dataset_id: 'clean-cloud-id',
            upload_instructions: { url: 'https://upload.example/search.csv', method: 'PUT' },
          }),
        };
      }
      if (String(url).endsWith('/datasets/clean-cloud-id/status')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'succeeded' }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    };
    const fetchImpl = async (_url, options) => {
      uploaded = typeof options.body === 'string'
        ? options.body
        : new TextDecoder('utf-8', { ignoreBOM: true }).decode(options.body);
      return { ok: true, status: 200, text: async () => '' };
    };
    const { columns, rows } = parseCsv(SOURCE_CSV);
    const translated = rows.map((row) => ({ ...row, greeting: 'Hola, equipo' }));

    const id = await publishCleanTranslation('key', {
      name: 'toy sales (translated)',
      rows: translated,
      columns,
      upstreamFetch,
      fetchImpl,
    });

    expect(id).toBe('clean-cloud-id');
    expect(uploaded.startsWith('\uFEFFprompt,completion\r\n')).toBe(true);
    expect(uploaded).toContain('Hola, equipo');
    expect(calls.some((call) => String(call.url).endsWith('/datasets/clean-cloud-id/status') && call.options.method === 'GET')).toBe(true);
    expect(calls.some((call) => String(call.url).endsWith('/retrieval-index') && call.options.method === 'POST')).toBe(true);
  });
});

function csvHasMetadata(csv) {
  return /target_language|target_language_code|source_language|translation_join_id/.test(csv);
}
