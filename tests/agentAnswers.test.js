import { describe, expect, test } from 'bun:test';
import { answerFromRows, buildAgentPrompt, formatAgentAnswer } from '../src/lib/agentAnswers.js';
import { analyseRows } from '../src/lib/insights.js';

const rows = [
  { month: '2026-01', product: 'Alpha', revenue: 100, units: 10 },
  { month: '2026-01', product: 'Beta', revenue: 50, units: 5 },
  { month: '2026-02', product: 'Alpha', revenue: 200, units: 20 },
  { month: '2026-02', product: 'Alpha', revenue: 150, units: 15 },
];

describe('local Agent answers', () => {
  test('aggregates the full table instead of a search snippet', () => {
    const answer = answerFromRows(
      rows,
      'Which product generated the highest revenue? Show the matching rows and row numbers.',
    );
    expect(answer.kind).toBe('top-groups');
    expect(answer.text).toContain('Alpha');
    expect(answer.text).toContain('450');
    expect(answer.text).toContain('#1, #3, #4');
    expect(answer.text).not.toMatch(/ai|model|provider|file search/i);
  });

  test('answers top N with real row numbers', () => {
    const answer = answerFromRows(rows, 'List the top two product values by revenue, with their row numbers.');
    expect(answer.text).toContain('Alpha');
    expect(answer.text).toContain('Beta');
    expect(answer.text).toContain('#1, #3, #4');
  });

  test('explains trends, relationships, outliers and counts from the same rows', () => {
    const trend = answerFromRows(rows, 'How did revenue change over month? Name the peak.');
    expect(trend.kind).toBe('trend');
    expect(trend.text).toContain('2026-02 was the peak');

    const relationship = answerFromRows(rows, 'Do revenue and units move together? Cite the largest rows.');
    expect(relationship.kind).toBe('relationship');
    expect(relationship.text).toContain('r = 1');

    const outliers = answerFromRows(rows, 'Which rows look like outliers?');
    expect(outliers.kind).toBe('outliers');
    expect(outliers.text).toContain('#3');

    const counts = answerFromRows(rows, 'Which groups have the most rows by product?');
    expect(counts.kind).toBe('counts');
    expect(counts.text).toContain('Alpha');
    expect(counts.text).toContain('3');
  });

  test('builds a model prompt from all rows without tools or preset answers', () => {
    const prompt = buildAgentPrompt(rows, 'Which month had the best unit efficiency?', analyseRows(rows));
    expect(prompt.tools).toEqual([]);
    expect(prompt.tool_choice).toBe('none');
    expect(prompt.max_output_tokens).toBe(8192);
    const text = prompt.input[0].content[0].text;
    expect(text).toContain('row,month,product,revenue,units');
    expect(text).toContain('4,2026-02,Alpha,150,15');
    expect(text).toContain('Which month had the best unit efficiency?');
    expect(text).not.toMatch(/file_search|Wooden Train Set leads/i);
  });

  test('compacts a pasted wide table into readable row bullets', () => {
    const formatted = formatAgentAnswer([
      'Product: Wooden Train Set',
      '',
      '| row | transaction_id | sale_date | product | category | toy_line | price_usd | quantity | discount_pct | revenue_usd | region | payment_method | customer_type |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
      '| 57 | TS-0057 | 2026-09-03 | Wooden Train Set | Preschool | Railway Town | 69.00 | 5 | 0 | 345.00 | North | card | member |',
    ].join('\n'));
    expect(formatted).toContain('- row: 57 · product: Wooden Train Set · revenue_usd: 345.00 · sale_date: 2026-09-03');
    expect(formatted).not.toContain('transaction_id');
    expect(formatted).not.toContain('|:---');
  });
});
