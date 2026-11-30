import { describe, expect, test } from 'bun:test';
import { analyseRows, buildEvaluation, buildInsights, buildReadout, chartSeries, parseDataFile, toNumber } from '../src/lib/insights.js';

describe('data analyser insights', () => {
  test('parses quoted CSV cells and normalised files', () => {
    const rows = parseDataFile('people.csv', 'name,note,spend\n"Ada","said ""hi""","1,250"\nLin,,980\n');
    expect(rows.length).toBe(2);
    expect(rows[0].name).toBe('Ada');
    expect(rows[0].note).toBe('said "hi"');
    expect(toNumber(rows[0].spend)).toBe(1250);

    const json = parseDataFile('rows.json', JSON.stringify({ rows: [{ city: 'Pune', score: 8 }, { city: 'Nagpur', score: 9 }] }));
    expect(json.length).toBe(2);
    expect(json[1].city).toBe('Nagpur');
  });

  test('profiles columns, gaps and duplicates', () => {
    const rows = [
      { city: 'Pune', spend: 100, status: 'done' },
      { city: 'Pune', spend: 200, status: '' },
      { city: 'Delhi', spend: 300, status: 'done' },
      { city: 'Pune', spend: 100, status: 'done' },
    ];
    const summary = analyseRows(rows);
    expect(summary.rowCount).toBe(4);
    expect(summary.columnCount).toBe(3);
    expect(summary.duplicateRows).toBe(1);
    const spend = summary.columns.find((column) => column.name === 'spend');
    expect(spend.type).toBe('number');
    expect(spend.stats.mean).toBe(175);
    const status = summary.columns.find((column) => column.name === 'status');
    expect(status.missing).toBe(1);
    expect(status.topValues[0]).toEqual({ value: 'done', count: 3 });
  });

  test('finds segment leaders, concentration, relationships, trends and extremes', () => {
    const summary = analyseRows([
      { month: '2025-01', region: 'North', product: 'Alpha', revenue: 100, units: 10 },
      { month: '2025-01', region: 'South', product: 'Beta', revenue: 50, units: 5 },
      { month: '2025-02', region: 'North', product: 'Alpha', revenue: 200, units: 20 },
      { month: '2025-02', region: 'North', product: 'Beta', revenue: 150, units: 15 },
    ]);
    const signals = summary.signals;

    expect(signals.correlations.find((entry) => entry.a === 'revenue' && entry.b === 'units')?.r).toBe(1);
    expect(signals.concentration.find((entry) => entry.column === 'region')).toMatchObject({
      top_value: 'North',
      top_share: 75,
      top3_share: 100,
    });
    expect(signals.segments.find((entry) => entry.column === 'region')?.groups[0]).toMatchObject({
      value: 'North',
      sum: 450,
      share: 90,
    });
    expect(signals.trend.buckets.map((bucket) => bucket.period)).toEqual(['2025-01', '2025-02']);
    expect(signals.trend.change_percent).toBe(133.3);
    expect(signals.trend.peak_period).toBe('2025-02');
    expect(signals.extremes.top[0]).toMatchObject({ label: 'North', value: 200, line: 3 });

    const report = buildInsights(summary).join(' ');
    expect(report).toContain('Strongest numeric relationship');
    expect(report).toContain('leads revenue by region');
    expect(report).toContain('peak');
  });

  test('prefers a business measure and ignores identifier columns', () => {
    const summary = analyseRows([
      { order_id: 1, total_revenue_usd: 10, unit_price_usd: 5 },
      { order_id: 2, total_revenue_usd: 30, unit_price_usd: 6 },
    ]);
    expect(summary.signals.extremes.measure).toBe('total_revenue_usd');
    expect(summary.signals.extremes.top[0].value).toBe(30);
    expect(summary.signals.correlations).toEqual([]);
  });

  test('builds a decision readout from the same computed signals', () => {
    const summary = analyseRows([
      { month: '2025-01', region: 'North', product: 'Alpha', revenue: 100, units: 10 },
      { month: '2025-01', region: 'South', product: 'Beta', revenue: 50, units: 5 },
      { month: '2025-02', region: 'North', product: 'Alpha', revenue: 200, units: 20 },
      { month: '2025-02', region: 'North', product: 'Beta', revenue: 150, units: 15 },
    ]);
    const readout = buildReadout(summary);
    expect(readout.headline).toContain('North leads revenue');
    expect(readout.findings.join(' ')).toContain('r = 1');
    expect(readout.findings.join(' ')).toContain('peak');
    expect(readout.nextSteps.join(' ')).toContain('North');
    expect(JSON.stringify(readout)).not.toMatch(/ai|model|provider/i);
  });

  test('evaluates the loaded rows with local segment, relationship, trend and outlier logic', () => {
    const summary = analyseRows([
      { month: '2025-01', region: 'North', product: 'Alpha', revenue: 100, units: 10 },
      { month: '2025-01', region: 'South', product: 'Beta', revenue: 50, units: 5 },
      { month: '2025-02', region: 'North', product: 'Alpha', revenue: 200, units: 20 },
      { month: '2025-02', region: 'North', product: 'Beta', revenue: 150, units: 15 },
    ]);
    const evaluation = buildEvaluation(summary);
    const text = JSON.stringify(evaluation);

    expect(evaluation.score).toBe(100);
    expect(evaluation.grade).toBe('A');
    expect(text).toContain('North leads revenue by region');
    expect(text).toContain('r = 1');
    expect(text).toContain('peak');
    expect(text).toContain('Largest revenue');
    expect(text).not.toMatch(/\b(ai|model|provider)\b/i);
  });

  test('writes a readable report without an AI call', () => {
    const report = buildInsights(
      analyseRows([
        { city: 'Pune', spend: 10 },
        { city: 'Delhi', spend: 20 },
      ]),
    );
    expect(report.join(' ')).toContain('2 rows across 2 columns');
    expect(report.join(' ')).toContain('spend averages 15');
    expect(report.join(' ')).toContain('No duplicate rows');
  });

  test('shapes every chart type from any selected column', () => {
    const rows = [
      { city: 'Pune', spend: 10, age: 20 },
      { city: 'Delhi', spend: 20, age: 30 },
      { city: 'Pune', spend: 30, age: 40 },
    ];
    const summary = analyseRows(rows);

    expect(chartSeries(rows, summary, { type: 'bar', column: 'city' }).values).toEqual([2, 1]);
    expect(chartSeries(rows, summary, { type: 'pie', column: 'city' }).type).toBe('pie');
    expect(chartSeries(rows, summary, { type: 'line', column: 'spend' }).points.length).toBe(3);
    expect(chartSeries(rows, summary, { type: 'histogram', column: 'spend' }).values.reduce((a, b) => a + b, 0)).toBe(3);
    expect(chartSeries(rows, summary, { type: 'scatter', x: 'age', y: 'spend' }).points.length).toBe(3);
  });
});
