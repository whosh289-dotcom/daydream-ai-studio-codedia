import { describe, expect, test } from 'bun:test';
import { rowsToCsv } from '../src/lib/csv.js';

describe('Excel-ready CSV export', () => {
  test('uses a UTF-8 BOM and CRLF line endings', () => {
    const csv = rowsToCsv([{ name: 'Ada', city: 'Lucknow' }], ['name', 'city']);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain('name,city');
  });

  test('quotes commas, quotes and newlines, and keeps Unicode text', () => {
    const csv = rowsToCsv(
      [{ prompt: 'Say "hello", then stop.', answer: ' Line one\nLine two', name: 'रोहन' }],
      ['prompt', 'answer', 'name'],
    );
    expect(csv).toContain('"Say ""hello"", then stop."');
    expect(csv).toContain('" Line one\nLine two"');
    expect(csv).toContain('रोहन');
  });

  test('infers columns from rows when no explicit order is supplied', () => {
    const csv = rowsToCsv([{ a: 1, b: 2 }, { a: 3, b: 4 }]);
    expect(csv).toContain('a,b\r\n1,2\r\n3,4');
  });
});
