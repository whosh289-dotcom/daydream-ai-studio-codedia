import { describe, expect, test } from 'bun:test';
import { displayText, isDatasetId, redactDatasetIds, sanitizeForDisplay } from '../src/lib/display.js';

const ID = '1f80d88f-cc71-46d2-affe-61b0dfe521d2';

describe('friendly dataset display', () => {
  test('recognises internal ids but not human names', () => {
    expect(isDatasetId(ID)).toBe(true);
    expect(isDatasetId('Toy sales demo')).toBe(false);
  });

  test('replaces ids inside text with the dataset name', () => {
    const labelFor = (id) => (id === ID ? 'Toy sales demo' : 'Dataset');
    expect(redactDatasetIds(`Searched ${ID}`, labelFor)).toBe('Searched Toy sales demo');
    expect(redactDatasetIds('Searched Toy sales demo', labelFor)).toBe('Searched Toy sales demo');
  });

  test('sanitises nested tool trace payloads', () => {
    const labelFor = (id) => (id === ID ? 'Toy sales demo' : 'Dataset');
    const clean = sanitizeForDisplay(
      { tool: 'file_search', input: { dataset_ids: [ID], note: `rows from ${ID}` } },
      labelFor,
    );
    expect(clean).toEqual({
      tool: 'file_search',
      input: { dataset_ids: ['Toy sales demo'], note: 'rows from Toy sales demo' },
    });
  });

  test('displayText never emits a raw id', () => {
    const text = displayText({ query: `select * from ${ID}` }, () => 'Toy sales demo');
    expect(text).not.toContain(ID);
    expect(text).toContain('Toy sales demo');
  });
});
