import { describe, expect, test } from 'bun:test';
import { configuredColumnMapping, inferColumnMapping, mappingMatchesColumns, suggestColumnMapping } from '../src/lib/columnMapping.js';

describe('column mapping inference', () => {
  test('detects standard prompt/completion pairs', () => {
    expect(inferColumnMapping(['original_prompt', 'original_completion', 'score'])).toEqual({
      chat: '',
      prompt: 'original_prompt',
      completion: 'original_completion',
    });
    expect(inferColumnMapping([{ name: 'question' }, { name: 'answer' }])).toEqual({
      chat: '',
      prompt: 'question',
      completion: 'answer',
    });
  });

  test('detects a chat column without inventing prompt/completion fields', () => {
    expect(inferColumnMapping(['chat', 'metadata'])).toEqual({ chat: 'chat', prompt: '', completion: '' });
  });

  test('returns null for arbitrary schemas', () => {
    expect(inferColumnMapping(['transaction_id', 'product_name', 'revenue'])).toBe(null);
    expect(inferColumnMapping(['prompt'])).toBe(null);
    expect(inferColumnMapping(null)).toBe(null);
  });

  test('worker metadata keeps unknown columns unmapped', () => {
    expect(configuredColumnMapping(inferColumnMapping(['product_name', 'revenue']))).toEqual({
      chat: null,
      prompt: null,
      completion: null,
      context: [],
      image: null,
    });
  });

  test('suggests a sensible prefilled pair for arbitrary tables', () => {
    expect(suggestColumnMapping([
      'transaction_id', 'sale_date', 'product_id', 'product_name', 'category',
      'unit_price_usd', 'total_revenue_usd', 'store_region',
    ])).toEqual({ chat: '', prompt: 'product_name', completion: 'total_revenue_usd' });
    expect(suggestColumnMapping(['original_prompt', 'original_completion'])).toEqual({
      chat: '', prompt: 'original_prompt', completion: 'original_completion',
    });
    expect(suggestColumnMapping(null)).toBe(null);
  });

  test('ignores prefilled columns that do not exist in the selected table', () => {
    const columns = ['product_name', 'total_revenue_usd'];
    expect(mappingMatchesColumns({ prompt: 'product_name', completion: 'total_revenue_usd' }, columns)).toBe(true);
    expect(mappingMatchesColumns({ prompt: 'original_prompt', completion: 'original_completion' }, columns)).toBe(false);
    expect(mappingMatchesColumns({ chat: 'chat' }, columns)).toBe(false);
  });
});
