import { describe, expect, test } from 'bun:test';
import {
  createGeneratedDataset,
  deleteGeneratedDataset,
  generatedDatasetDetail,
  listGeneratedDatasets,
  readGeneratedDataset,
  readGeneratedDatasetCsv,
  updateGeneratedDataset,
} from '../worker/generatedDatasets.js';

function fakeEnv() {
  const values = new Map();
  return {
    STUDIO_KV: {
      get: async (key) => values.get(key) ?? null,
      put: async (key, value) => { values.set(key, String(value)); },
      delete: async (key) => { values.delete(key); },
    },
  };
}

describe('cloud generated tables', () => {
  test('uses the Adaption dataset id and scopes it to one user', async () => {
    const env = fakeEnv();
    const stored = await createGeneratedDataset(env, {
      userId: 'user_1',
      name: 'Toy sales',
      columns: ['product', 'units_sold', 'revenue'],
      rows: 2,
      csv: '\uFEFFproduct,units_sold,revenue\r\nDino,12,240\r\n',
      datasetId: '627a98ae-a330-4773-b140-30a35008430a',
    });
    expect(stored.dataset_id).toBe('627a98ae-a330-4773-b140-30a35008430a');
    expect(stored.generated).toBe(true);
    expect(stored.source).toBe('studio-generated');
    expect(stored.search_dataset_id).toBe(stored.dataset_id);
    expect(stored.configured_column_mapping).toEqual({
      prompt: null,
      completion: null,
      chat: null,
      context: [],
      image: null,
    });
    expect(await readGeneratedDataset(env, stored.dataset_id, 'user_1')).toMatchObject({
      status: 'succeeded',
      row_count: 2,
      columns: ['product', 'units_sold', 'revenue'],
    });
    expect(await readGeneratedDataset(env, stored.dataset_id, 'user_2')).toBe(null);
    expect(await readGeneratedDatasetCsv(env, stored.dataset_id, 'user_1')).toContain('Dino,12,240');
    const listed = await listGeneratedDatasets(env, [stored.dataset_id, 'not-generated'], 'user_1');
    expect(listed).toHaveLength(1);
    expect(listed[0].name).toBe('Toy sales');
    expect('owner_user_id' in listed[0]).toBe(false);
    expect(generatedDatasetDetail(stored).owner_user_id).toBeUndefined();
    expect(await deleteGeneratedDataset(env, stored.dataset_id, 'user_1')).toBe(true);
    expect(await readGeneratedDataset(env, stored.dataset_id, 'user_1')).toBe(null);
    expect(await readGeneratedDatasetCsv(env, stored.dataset_id, 'user_1')).toBe(null);
  });

  test('supports background translation records and stores CSV patches separately', async () => {
    const env = fakeEnv();
    const pending = await createGeneratedDataset(env, {
      userId: 'user_1',
      name: 'toy sales (translated)',
      datasetId: '898dea57-5217-4eb8-b115-1fb9c7bc2201',
      status: 'running',
      file_search_ready: false,
    });
    expect(pending.status).toBe('running');
    expect(pending.file_search_ready).toBe(false);

    const updated = await updateGeneratedDataset(env, pending.id, 'user_1', {
      status: 'succeeded',
      columns: ['original_prompt', 'original_completion'],
      rows: 2,
      row_count: 2,
      csv: '\uFEFForiginal_prompt,original_completion\r\nHindi,Hindi text\r\n',
      search_dataset_id: 'clean-cloud-id',
      file_search_ready: true,
    });
    expect(updated.status).toBe('succeeded');
    expect(updated.csv).toBeUndefined();
    expect(await readGeneratedDatasetCsv(env, pending.id, 'user_1')).toContain('Hindi,Hindi text');
    expect(generatedDatasetDetail(updated).columns).toEqual(['original_prompt', 'original_completion']);
  });

  test('marks finished rows complete while file search is still starting', async () => {
    const env = fakeEnv();
    const translated = await createGeneratedDataset(env, {
      userId: 'user_1',
      name: 'toy sales (translated)',
      datasetId: 'translated-cloud-id',
      rows: 100,
      status: 'succeeded',
      file_search_ready: false,
    });
    expect(translated.status).toBe('succeeded');
    expect(translated.file_search_ready).toBe(false);
    expect(translated.progress).toEqual({ percent: 100, processed_rows: 100, total_rows: 100 });
  });

  test('keeps a generated output separate until its file is cached', async () => {
    const env = fakeEnv();
    const pending = await createGeneratedDataset(env, {
      userId: 'user_1',
      name: 'Toy sales demo (rewritten)',
      datasetId: 'generated-cloud-id',
      searchDatasetId: 'generated-cloud-id',
      source: 'studio-generated',
      kind: 'generated',
      status: 'running',
      file_search_ready: false,
    });
    expect(pending.status).toBe('running');
    expect(pending.file_search_ready).toBe(false);
    expect(generatedDatasetDetail(pending).source).toBe('studio-generated');

    const csv = '\uFEFForiginal_prompt,original_completion,enhanced_prompt,enhanced_completion\r\nQuestion,Answer,Better question,Better answer\r\n';
    const ready = await updateGeneratedDataset(env, pending.id, 'user_1', {
      csv,
      columns: ['original_prompt', 'original_completion', 'enhanced_prompt', 'enhanced_completion'],
      row_count: 1,
      status: 'succeeded',
      file_search_ready: true,
    });
    expect(await readGeneratedDatasetCsv(env, pending.id, 'user_1')).toContain('Better answer');
    expect(generatedDatasetDetail(ready)).toMatchObject({
      row_count: 1,
      status: 'succeeded',
      file_search_ready: true,
      search_dataset_id: pending.id,
    });
  });

  test('detects prompt/completion mapping only when the columns exist', async () => {
    const env = fakeEnv();
    const stored = await createGeneratedDataset(env, {
      userId: 'user_1',
      name: 'Launch table',
      columns: ['original_prompt', 'original_completion', 'metadata'],
      rows: 1,
      csv: '\uFEFForiginal_prompt,original_completion,metadata\r\nQuestion,Answer,x\r\n',
      datasetId: 'launch-table',
    });
    expect(stored.configured_column_mapping).toMatchObject({
      prompt: 'original_prompt',
      completion: 'original_completion',
      chat: null,
    });
  });

  test('requires a cloud dataset id', async () => {
    await expect(createGeneratedDataset(fakeEnv(), { userId: 'user_1', rows: 1 })).rejects.toThrow('dataset id');
  });
});
