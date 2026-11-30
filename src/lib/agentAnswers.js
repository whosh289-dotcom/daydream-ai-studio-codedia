import { analyseRows, buildEvaluation, buildReadout, toNumber } from './insights.js';

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

const round2 = (value) => Math.round(Number(value) * 100) / 100;
const friendlyName = (name) => String(name || 'value')
  .replace(/[_-]+/g, ' ')
  .replace(/([a-z])([A-Z])/g, '$1 $2')
  .toLowerCase();

const formatNumber = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '—');
  return Number.isInteger(number)
    ? number.toLocaleString('en-US')
    : number.toLocaleString('en-US', { maximumFractionDigits: 2 });
};

const isIdentifier = (name) => /(^|[_\s])(id|ids|code|codes|zip|pin|phone)([_\s]|$)/i.test(name);
const measureRank = (name) => {
  if (/revenue|sales|spend|total|profit/i.test(name)) return 3;
  if (/amount|value|cost|price|score/i.test(name)) return 2;
  if (/count|qty|quantity|units/i.test(name)) return 1;
  return 0;
};

function askedCount(question, fallback = 1) {
  const source = String(question || '').toLowerCase();
  const digits = source.match(/\b(top|first|best|list)\s+(\d{1,2})\b/);
  if (digits) return Math.max(1, Math.min(25, Number(digits[2])));
  const words = source.match(/\b(top|first|best|list)\s+(one|two|three|four|five|six|seven|eight|nine|ten)\b/);
  if (words) return NUMBER_WORDS[words[2]] || fallback;
  return fallback;
}

function chooseMeasure(summary, question) {
  const source = String(question || '').toLowerCase();
  const candidates = (summary.numericColumns || [])
    .filter((column) => column.stats && !isIdentifier(column.name));
  const mentioned = candidates.find((column) =>
    source.includes(column.name.toLowerCase()) || source.includes(friendlyName(column.name)),
  );
  if (mentioned) return mentioned;
  return [...candidates].sort((a, b) => measureRank(b.name) - measureRank(a.name))[0] || null;
}

function chooseCategories(summary, question, limit = 2) {
  const source = String(question || '').toLowerCase();
  const candidates = (summary.columns || []).filter(
    (column) => !['number', 'date'].includes(column.type) && Number(column.unique) > 1,
  );
  return candidates.filter((column) =>
    source.includes(column.name.toLowerCase()) || source.includes(friendlyName(column.name)),
  ).slice(0, limit);
}

function groupByCategory(rows, category, measure) {
  const groups = new Map();
  rows.forEach((row, index) => {
    const key = String(row[category.name] ?? '').trim() || '(blank)';
    const group = groups.get(key) || { value: key, count: 0, sum: 0, lines: [], best: null };
    group.count += 1;
    group.lines.push(index + 1);
    const value = toNumber(row[measure.name]);
    if (value !== null) {
      group.sum += value;
      if (!group.best || value > group.best.value) group.best = { value, line: index + 1 };
    }
    groups.set(key, group);
  });
  return [...groups.values()].sort((a, b) => b.sum - a.sum || a.value.localeCompare(b.value));
}

function countByCategory(rows, category) {
  const counts = new Map();
  rows.forEach((row) => {
    const key = String(row[category.name] ?? '').trim() || '(blank)';
    counts.set(key, (counts.get(key) || 0) + 1);
  });
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function rowNumbers(lines, limit = 6) {
  const chosen = lines.slice(0, limit).map((line) => `#${line}`);
  if (lines.length > limit) chosen.push(`+${lines.length - limit} more`);
  return chosen.join(', ');
}

function markdownTable(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((cells) => `| ${cells.join(' | ')} |`),
  ].join('\n');
}

function topGroupAnswer(rows, summary, question, measure, categories) {
  const category = categories[0]
    || (summary.columns || []).find(
      (column) => !['number', 'date'].includes(column.type) && Number(column.unique) > 1,
    );
  if (!measure || !category) return null;

  const limit = askedCount(question, 1);
  const groups = groupByCategory(rows, category, measure).slice(0, limit);
  if (!groups.length) return null;

  const table = markdownTable(
    ['#', friendlyName(category.name), friendlyName(measure.name), 'Rows'],
    groups.map((group, index) => [
      String(index + 1),
      group.value,
      formatNumber(round2(group.sum)),
      String(group.count),
    ]),
  );
  const leader = groups[0];
  const matching = `Matching rows: ${rowNumbers(leader.lines)}.`;
  const bestRow = leader.best
    ? `The largest single ${friendlyName(measure.name)} value in that group is ${formatNumber(leader.best.value)} on row #${leader.best.line}.`
    : '';
  return {
    kind: 'top-groups',
    text: [
      `**Top ${groups.length} ${friendlyName(measure.name)} by ${friendlyName(category.name)}**`,
      '',
      table,
      '',
      `${leader.value} leads with ${formatNumber(round2(leader.sum))} across ${leader.count} rows.`,
      matching,
      bestRow,
    ].filter(Boolean).join('\n'),
  };
}

function comparisonAnswer(rows, summary, question) {
  const categories = chooseCategories(summary, question, 4);
  if (!categories.length) return null;
  const blocks = categories.slice(0, 2).map((category) => {
    const counts = countByCategory(rows, category).slice(0, 8);
    return [
      `**Rows by ${friendlyName(category.name)}**`,
      '',
      markdownTable([friendlyName(category.name), 'Rows'], counts.map(([value, count]) => [value, String(count)])),
    ].join('\n');
  });
  return { kind: 'counts', text: blocks.join('\n\n') };
}

function trendAnswer(summary) {
  const trend = summary.signals?.trend;
  if (!trend?.buckets?.length) return null;
  const table = markdownTable(
    ['Period', friendlyName(trend.measure), 'Rows'],
    trend.buckets.map((bucket) => [bucket.period, formatNumber(bucket.sum), String(bucket.count)]),
  );
  return {
    kind: 'trend',
    text: [
      `**${friendlyName(trend.measure)} over ${friendlyName(trend.date_column)}**`,
      '',
      table,
      '',
      `${trend.peak_period} was the peak. First-to-last change: ${trend.change_percent ?? '—'}%.`,
    ].join('\n'),
  };
}

function relationshipAnswer(rows, summary) {
  const relationship = summary.signals?.correlations?.[0];
  if (!relationship) return null;
  const rowsForMeasure = rows
    .map((row, index) => ({ value: toNumber(row[relationship.a]), line: index + 1 }))
    .filter((entry) => entry.value !== null)
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);
  const cited = rowsForMeasure.map((entry) => `#${entry.line} (${formatNumber(entry.value)})`).join(', ');
  return {
    kind: 'relationship',
    text: [
      `**Strongest numeric relationship**`,
      '',
      `${friendlyName(relationship.a)} and ${friendlyName(relationship.b)} ${relationship.r >= 0 ? 'rise together' : 'move in opposite directions'} (r = ${relationship.r} across ${relationship.n} rows).`,
      cited ? `Largest ${friendlyName(relationship.a)} rows: ${cited}.` : '',
    ].filter(Boolean).join('\n'),
  };
}

function outlierAnswer(summary) {
  const extremes = summary.signals?.extremes;
  const evaluation = buildEvaluation(summary);
  if (!extremes?.top?.length) return null;
  const table = markdownTable(
    ['Row', 'Value'],
    extremes.top.map((entry) => [`#${entry.line}${entry.label ? ` ${entry.label}` : ''}`, formatNumber(entry.value)]),
  );
  const outlierCheck = evaluation.checks.find((check) => check.label === 'Outliers');
  return {
    kind: 'outliers',
    text: [
      `**Largest ${friendlyName(extremes.measure)} values**`,
      '',
      table,
      '',
      outlierCheck?.detail || '',
    ].filter(Boolean).join('\n'),
  };
}

function qualityAnswer(summary) {
  const evaluation = buildEvaluation(summary);
  return {
    kind: 'quality',
    text: [
      `**Quality check**`,
      '',
      `${evaluation.headline} Score ${evaluation.score}/100 · Grade ${evaluation.grade}.`,
      '',
      ...evaluation.checks.map((check) => `- ${check.label}: ${check.value}. ${check.detail}`),
      ...(evaluation.warnings.length ? ['', ...evaluation.warnings.map((warning) => `- ${warning}`)] : []),
    ].join('\n'),
  };
}

function readoutAnswer(summary) {
  const readout = buildReadout(summary);
  const highlights = buildEvaluation(summary).highlights;
  return {
    kind: 'readout',
    text: [
      '**What the full table shows**',
      '',
      readout.headline,
      ...readout.findings.map((line) => `- ${line}`),
      '',
      ...highlights.map((line) => `- ${line}`),
      ...(readout.nextSteps.length ? ['', ...readout.nextSteps.map((line) => `- ${line}`)] : []),
    ].join('\n'),
  };
}

/**
 * Answer dataset questions from every loaded row with plain code. No retrieval
 * step and no model call: the result is reproducible from the same CSV.
 */
export function answerFromRows(inputRows, question, providedSummary = null) {
  const rows = Array.isArray(inputRows) ? inputRows : [];
  const summary = providedSummary || analyseRows(rows);
  if (!rows.length || !summary.rowCount) {
    return { kind: 'empty', text: 'Choose a dataset with rows, then ask again.' };
  }

  const source = String(question || '').toLowerCase();
  const measure = chooseMeasure(summary, source);
  const categories = chooseCategories(summary, source);

  if (/\b(compare|which groups|most rows|count by|how many rows)\b/.test(source)) {
    return comparisonAnswer(rows, summary, source) || readoutAnswer(summary);
  }
  if (/\b(trend|over time|change|peak|growth|decline|month)\b/.test(source)) {
    return trendAnswer(summary) || readoutAnswer(summary);
  }
  if (/\b(relationship|correlat|move together|move in opposite)\b/.test(source)) {
    return relationshipAnswer(rows, summary) || readoutAnswer(summary);
  }
  if (/\b(outliers?|unusual|anomal|check first|weird)\b/.test(source)) {
    return outlierAnswer(summary) || readoutAnswer(summary);
  }
  if (/\b(missing|gaps|duplicate|completeness|quality)\b/.test(source)) {
    return qualityAnswer(summary);
  }
  if (/\b(highest|most|top|largest|best|generated|leads|maximum)\b/.test(source)) {
    return topGroupAnswer(rows, summary, source, measure, categories) || readoutAnswer(summary);
  }
  return readoutAnswer(summary);
}

const MAX_PROMPT_ROWS = 500;
const MAX_TABLE_CHARS = 60000;

function promptCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/\u0000/g, '').replace(/\r?\n/g, ' ').trim();
  return /[",]/.test(text) ? JSON.stringify(text) : text;
}

/** Serialise the loaded rows so a custom question can be answered from all of them. */
export function agentTableText(inputRows, summary = null) {
  const rows = Array.isArray(inputRows) ? inputRows : [];
  const columns = (summary?.columns || []).map((column) => column.name);
  const names = columns.length
    ? columns
    : [...new Set(rows.flatMap((row) => Object.keys(row || {})))];
  const header = ['row', ...names].join(',');
  const lines = [header];
  let used = header.length + 1;
  let included = 0;
  let truncated = false;

  for (const [index, row] of rows.entries()) {
    const line = [String(index + 1), ...names.map((name) => promptCell(row?.[name]))].join(',');
    if (used + line.length + 1 > MAX_TABLE_CHARS || included >= MAX_PROMPT_ROWS) {
      truncated = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
    included += 1;
  }

  const note = truncated
    ? `\n\nThe table was truncated after ${included} of ${rows.length} rows to fit the request.`
    : '';
  return `${lines.join('\n')}${note}`;
}

/** Worker-approved body: fixed model, no tools, and every loaded row in the prompt. */
export function buildAgentPrompt(rows, question, summary = null) {
  const table = agentTableText(rows, summary);
  return {
    instructions: [
      'Answer the user’s question using only the table supplied in the user message.',
      'The first column named "row" is the 1-based row number. Use it when the question asks for rows.',
      'Do not call tools. Do not invent values. If the table is insufficient, say exactly what is missing.',
      'Prefer exact numbers, group totals and brief row citations. Answer immediately in compact Markdown; do not show reasoning.',
      'Use short bullets, never a wide table. If you cite rows, include at most four columns: row, label, measure and one supporting field. Never paste full rows.',
    ].join(' '),
    input: [{
      role: 'user',
      content: [{
        type: 'input_text',
        text: [
          `Question: ${String(question || '').trim()}`,
          '',
          'Table:',
          table,
          '',
          'Answer:',
        ].join('\n'),
      }],
    }],
    tools: [],
    tool_choice: 'none',
    max_output_tokens: 8192,
  };
}

function tableCells(line) {
  const text = String(line || '').trim();
  if (!text.startsWith('|') || !text.endsWith('|')) return null;
  return text.slice(1, -1).split('|').map((cell) => cell.trim());
}

function isSeparator(cells) {
  return Array.isArray(cells) && cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function compactTable(header, rows) {
  const names = header.map((name) => String(name || '').replace(/\*\*/g, '').trim());
  const rowIndex = Math.max(0, names.findIndex((name) => /^row(?: number)?$/i.test(name)));
  const chosen = [rowIndex];
  const priorities = [
    /product|item|name|label|category|region/i,
    /revenue|sales|value|amount|total|avg|average|(?:^|[_\s])count(?:[_\s]|$)/i,
    /date|quantity|discount|method|type/i,
  ];
  for (const pattern of priorities) {
    const index = names.findIndex((name, position) => !chosen.includes(position) && pattern.test(name));
    if (index >= 0) chosen.push(index);
  }
  for (let index = 0; index < names.length && chosen.length < 4; index += 1) {
    if (!chosen.includes(index)) chosen.push(index);
  }
  return rows.slice(0, 8).map((cells) => {
    const parts = chosen.map((index) => `${names[index]}: ${cells[index] ?? ''}`.trim());
    return `- ${parts.join(' · ')}`;
  }).join('\n');
}

/** Keep model answers readable: turn any pasted wide CSV table into short bullets. */
export function formatAgentAnswer(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const output = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = tableCells(lines[index]);
    if (!header || header.length <= 4) {
      output.push(lines[index]);
      continue;
    }
    let next = index + 1;
    if (next < lines.length && isSeparator(tableCells(lines[next]))) next += 1;
    const rows = [];
    while (next < lines.length) {
      const cells = tableCells(lines[next]);
      if (!cells || cells.length !== header.length) break;
      rows.push(cells);
      next += 1;
    }
    if (!rows.length) {
      output.push(lines[index]);
      continue;
    }
    output.push(compactTable(header, rows));
    index = next - 1;
  }
  return output.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
