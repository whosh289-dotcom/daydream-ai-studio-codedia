const BLANK = '';
const NUMBER_CLEANER = /[^0-9eE+-.]/g;
const DATE_LIKE = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{4}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})/;

const text = (value) => (value === null || value === undefined ? BLANK : String(value).trim());
const isBlank = (value) => text(value) === BLANK;
const round2 = (value) => Math.round(Number(value) * 100) / 100;
const percent = (value) => Math.round(Number(value) * 10) / 10;

function cleanName(name, index) {
  const base = text(name) || `Column ${index + 1}`;
  return base;
}

/** Parse CSV text with quoted fields, escaped quotes and CRLF support. */
export function parseCSV(input) {
  const source = String(input || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];

    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char === '\r') {
      if (source[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }

  if (field !== BLANK || row.length) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((entry) => entry.some((cell) => !isBlank(cell)));
}

/** Turn a matrix of header + values into row objects. */
export function rowsFromMatrix(matrix) {
  const clean = Array.isArray(matrix) ? matrix.filter((entry) => Array.isArray(entry)) : [];
  if (!clean.length) return [];

  const headers = clean[0].map(cleanName);
  const used = new Map();
  const names = headers.map((header) => {
    const count = used.get(header) || 0;
    used.set(header, count + 1);
    return count ? `${header} ${count + 1}` : header;
  });

  return clean.slice(1).map((entry, rowIndex) => {
    const record = {};
    names.forEach((name, index) => {
      record[name] = entry[index] === undefined ? BLANK : entry[index];
    });
    record.__row = rowIndex + 2;
    return record;
  });
}

/** Pull rows out of the shapes Adaption and common JSON files use. */
export function extractRows(payload) {
  if (Array.isArray(payload)) {
    if (payload.length && Array.isArray(payload[0])) return rowsFromMatrix(payload);
    return payload.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry));
  }
  if (!payload || typeof payload !== 'object') return [];

  if (Array.isArray(payload.columns) && Array.isArray(payload.data)) {
    return rowsFromMatrix([payload.columns, ...payload.data]);
  }

  const keys = ['rows', 'records', 'items', 'examples', 'data', 'dataset', 'results'];
  for (const key of keys) {
    const found = extractRows(payload[key]);
    if (found.length) return found;
  }

  const arrayEntry = Object.values(payload).find((value) => Array.isArray(value));
  return arrayEntry ? extractRows(arrayEntry) : [];
}

/** Parse an uploaded CSV or JSON file into row objects. */
export function parseDataFile(name, contents) {
  const source = String(contents || '').replace(/^\uFEFF/, '').trim();
  const isJSON = /\.json$/i.test(String(name || '')) || source.startsWith('[') || source.startsWith('{');
  if (isJSON) {
    let payload;
    try {
      payload = JSON.parse(source);
    } catch {
      throw new Error('That JSON file could not be read. Check the file and try again.');
    }
    const rows = extractRows(payload);
    if (!rows.length) throw new Error('No rows were found in that JSON file. Expected an array of objects or a rows/data field.');
    return rows;
  }

  const rows = rowsFromMatrix(parseCSV(source));
  if (!rows.length) throw new Error('No data rows were found in that CSV file.');
  return rows;
}

export function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const source = text(value);
  if (!source) return null;
  const cleaned = source.replace(/,/g, '').replace(NUMBER_CLEANER, '');
  if (!cleaned || cleaned === '-' || cleaned === '+' || cleaned === '.') return null;
  const result = Number(cleaned);
  return Number.isFinite(result) ? result : null;
}

function inferType(values) {
  const filled = values.map(text).filter((value) => value !== BLANK);
  if (!filled.length) return 'empty';

  const booleans = new Set(['true', 'false', 'yes', 'no']);
  if (filled.every((value) => booleans.has(value.toLowerCase()))) return 'boolean';
  if (filled.every((value) => DATE_LIKE.test(value))) return 'date';
  if (filled.every((value) => toNumber(value) !== null)) return 'number';
  return 'text';
}

function statsFor(values) {
  const numbers = values.map(toNumber).filter((value) => value !== null).sort((a, b) => a - b);
  if (!numbers.length) return null;
  const sum = numbers.reduce((total, value) => total + value, 0);
  const middle = Math.floor(numbers.length / 2);
  const median = numbers.length % 2 ? numbers[middle] : (numbers[middle - 1] + numbers[middle]) / 2;
  const quantile = (fraction) => {
    const at = (numbers.length - 1) * fraction;
    const lower = Math.floor(at);
    const upper = Math.ceil(at);
    return numbers[lower] + (numbers[upper] - numbers[lower]) * (at - lower);
  };
  const p25 = quantile(0.25);
  const p75 = quantile(0.75);
  const spread = p75 - p25;
  const mean = sum / numbers.length;
  const variance = numbers.reduce((total, value) => total + (value - mean) ** 2, 0) / numbers.length;
  return {
    min: numbers[0],
    max: numbers[numbers.length - 1],
    mean,
    median,
    sum,
    p25: round2(p25),
    p75: round2(p75),
    stdDev: round2(Math.sqrt(variance)),
    outliers: spread > 0
      ? numbers.filter((value) => value < p25 - 1.5 * spread || value > p75 + 1.5 * spread).length
      : 0,
  };
}

function isIdentifier(name) {
  return /(^|[_\s])(id|ids|code|codes|zip|pin|phone)([_\s]|$)/i.test(name);
}

function measureRank(name) {
  if (/revenue|sales|spend|total|profit/i.test(name)) return 3;
  if (/amount|value|cost|price|score/i.test(name)) return 2;
  if (/count|qty|quantity|units/i.test(name)) return 1;
  return 0;
}

function primaryMeasure(columns) {
  const numeric = columns.filter(
    (column) => column.type === 'number' && column.stats && !isIdentifier(column.name),
  );
  const ranked = numeric
    .map((column) => ({ column, rank: measureRank(column.name) }))
    .sort((a, b) => b.rank - a.rank);
  return ranked.length ? ranked[0].column : null;
}

function labelColumn(columns, rowCount) {
  const candidates = columns.filter(
    (column) => !['number', 'date'].includes(column.type) && column.unique > 1 && column.unique <= rowCount,
  );
  return candidates.find((column) => /name|product|item|city|region|category|label/i.test(column.name))
    || candidates[0]
    || null;
}

function periodOf(value) {
  const source = text(value);
  const iso = source.match(/^(\d{4})[-/](\d{1,2})/);
  if (iso) return `${iso[1]}-${String(iso[2]).padStart(2, '0')}`;
  const dated = source.match(/^(\d{1,2})[-/]\d{1,2}[-/](\d{2,4})$/);
  if (dated) return `${dated[2]}-${String(dated[1]).padStart(2, '0')}`;
  return source.slice(0, 7);
}

/** Deterministic, dataset-specific signals the readout can reason about. */
function deepSignals(rows, columns) {
  if (!rows.length) {
    return { correlations: [], concentration: [], segments: [], trend: null, extremes: null };
  }

  const numeric = columns.filter(
    (column) => column.type === 'number' && column.stats && !isIdentifier(column.name),
  );
  const measure = primaryMeasure(columns);
  const categories = columns.filter(
    (column) => !['number', 'date'].includes(column.type) && column.unique > 1 && column.unique <= Math.min(24, rows.length),
  );

  const correlations = [];
  for (let first = 0; first < numeric.length; first += 1) {
    for (let second = first + 1; second < numeric.length; second += 1) {
      const a = numeric[first];
      const b = numeric[second];
      const pairs = rows
        .map((row) => [toNumber(row[a.name]), toNumber(row[b.name])])
        .filter(([x, y]) => x !== null && y !== null);
      if (pairs.length < 3) continue;
      const meanA = pairs.reduce((total, pair) => total + pair[0], 0) / pairs.length;
      const meanB = pairs.reduce((total, pair) => total + pair[1], 0) / pairs.length;
      let covariance = 0;
      let spreadA = 0;
      let spreadB = 0;
      for (const [x, y] of pairs) {
        covariance += (x - meanA) * (y - meanB);
        spreadA += (x - meanA) ** 2;
        spreadB += (y - meanB) ** 2;
      }
      const denominator = Math.sqrt(spreadA * spreadB);
      if (!denominator) continue;
      const coefficient = covariance / denominator;
      if (Math.abs(coefficient) < 0.35) continue;
      correlations.push({ a: a.name, b: b.name, r: round2(coefficient), n: pairs.length });
    }
  }
  correlations.sort((x, y) => Math.abs(y.r) - Math.abs(x.r));

  const concentration = categories.slice(0, 5).map((column) => {
    const top = column.topValues[0] || { value: '', count: 0 };
    const topThree = column.topValues.slice(0, 3).reduce((total, entry) => total + entry.count, 0);
    return {
      column: column.name,
      top_value: shorten(top.value, 40),
      top_count: top.count,
      top_share: percent((top.count / rows.length) * 100),
      top3_share: percent((topThree / rows.length) * 100),
    };
  });

  const segments = [];
  if (measure) {
    for (const column of categories.slice(0, 3)) {
      const groups = new Map();
      let measured = 0;
      for (const row of rows) {
        const value = toNumber(row[measure.name]);
        if (value === null) continue;
        const key = text(row[column.name]) || '(blank)';
        const group = groups.get(key) || { value: key, count: 0, sum: 0 };
        group.count += 1;
        group.sum += value;
        groups.set(key, group);
        measured += value;
      }
      if (!groups.size || !measured) continue;
      const leaders = [...groups.values()]
        .sort((x, y) => y.sum - x.sum)
        .slice(0, 5)
        .map((group) => ({
          value: shorten(group.value, 28),
          count: group.count,
          sum: round2(group.sum),
          mean: round2(group.sum / group.count),
          share: percent((group.sum / measured) * 100),
        }));
      segments.push({ column: column.name, measure: measure.name, groups: leaders });
    }
  }

  let trend = null;
  const dateColumn = columns.find((column) => column.type === 'date');
  if (dateColumn && measure) {
    const buckets = new Map();
    for (const row of rows) {
      const value = toNumber(row[measure.name]);
      const day = text(row[dateColumn.name]);
      if (value === null || !day) continue;
      const period = periodOf(day);
      const bucket = buckets.get(period) || { period, count: 0, sum: 0 };
      bucket.count += 1;
      bucket.sum += value;
      buckets.set(period, bucket);
    }
    const ordered = [...buckets.values()].sort((x, y) => x.period.localeCompare(y.period)).slice(0, 12);
    if (ordered.length) {
      for (const bucket of ordered) bucket.sum = round2(bucket.sum);
      const first = ordered[0];
      const last = ordered[ordered.length - 1];
      const peak = [...ordered].sort((x, y) => y.sum - x.sum)[0];
      trend = {
        date_column: dateColumn.name,
        measure: measure.name,
        buckets: ordered,
        peak_period: peak.period,
        change_percent: first.sum ? percent(((last.sum - first.sum) / first.sum) * 100) : null,
      };
    }
  }

  let extremes = null;
  if (measure) {
    const label = labelColumn(columns, rows.length);
    const ranked = rows
      .map((row, index) => ({
        value: toNumber(row[measure.name]),
        line: row.__row || index + 1,
        label: label ? shorten(text(row[label.name]) || '(blank)', 32) : '',
      }))
      .filter((entry) => entry.value !== null)
      .sort((x, y) => y.value - x.value)
      .map((entry) => ({ ...entry, value: round2(entry.value) }));
    if (ranked.length) {
      extremes = {
        measure: measure.name,
        label_column: label?.name || '',
        top: ranked.slice(0, 3),
        bottom: ranked.slice(-3).reverse(),
      };
    }
  }

  return { correlations: correlations.slice(0, 6), concentration, segments, trend, extremes };
}

/** Build a compact, deterministic data profile. No AI call is involved. */
export function analyseRows(inputRows) {
  const rows = Array.isArray(inputRows)
    ? inputRows.filter((row) => row && typeof row === 'object' && !Array.isArray(row))
    : [];

  const names = [];
  rows.forEach((row) => {
    Object.keys(row).forEach((key) => {
      if (key !== '__row' && !names.includes(key)) names.push(key);
    });
  });

  const columns = names.map((name) => {
    const values = rows.map((row) => row[name]);
    const filled = values.filter((value) => !isBlank(value));
    const counts = new Map();
    filled.forEach((value) => {
      const key = text(value);
      counts.set(key, (counts.get(key) || 0) + 1);
    });

    const type = inferType(filled);
    return {
      name,
      type,
      filled: filled.length,
      missing: rows.length - filled.length,
      missingPercent: rows.length ? Math.round(((rows.length - filled.length) / rows.length) * 1000) / 10 : 0,
      unique: counts.size,
      topValues: [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([value, count]) => ({ value, count })),
      stats: type === 'number' ? statsFor(filled) : null,
    };
  });

  const fingerprints = new Set();
  let duplicates = 0;
  rows.forEach((row) => {
    const key = JSON.stringify(names.map((name) => text(row[name])));
    if (fingerprints.has(key)) duplicates += 1;
    else fingerprints.add(key);
  });

  return {
    rowCount: rows.length,
    columnCount: columns.length,
    columns,
    numericColumns: columns.filter((column) => column.type === 'number'),
    textColumns: columns.filter((column) => column.type === 'text' || column.type === 'boolean'),
    dateColumns: columns.filter((column) => column.type === 'date'),
    duplicateRows: duplicates,
    signals: deepSignals(rows, columns),
  };
}

const round = (value) => (Math.round(value * 100) / 100).toLocaleString();
const shorten = (value, size = 34) => (value.length > size ? `${value.slice(0, size - 1)}…` : value);

const friendlyName = (name) => String(name || 'value')
  .replace(/[_-]+/g, ' ')
  .replace(/([a-z])([A-Z])/g, '$1 $2')
  .toLowerCase();

/**
 * Product-level suggestions: turn the detected shape of a dataset into three
 * questions a person can click. This is deterministic and local, so choosing a
 * dataset never waits on another model call.
 */
export function suggestInsightQuestions(summary, limit = 3) {
  const columns = Array.isArray(summary?.columns) ? summary.columns : [];
  if (!columns.length) return [];

  const measure = primaryMeasure(columns);
  const categories = columns.filter(
    (column) => !['number', 'date'].includes(column.type) && Number(column.unique) > 1,
  );
  const dates = summary?.dateColumns?.length
    ? summary.dateColumns
    : columns.filter((column) => column.type === 'date');
  const numeric = summary?.numericColumns?.length
    ? summary.numericColumns
    : columns.filter((column) => column.type === 'number' && column.stats);
  const label = labelColumn(columns, summary?.rowCount || 10);
  const questions = [];

  if (measure && categories[0]) {
    questions.push(
      `Which ${friendlyName(categories[0].name)} has the highest ${friendlyName(measure.name)}? Show the matching rows.`,
    );
  }
  if (measure && label) {
    questions.push(
      `List the top five ${friendlyName(label.name)} values by ${friendlyName(measure.name)}, with their row numbers.`,
    );
  }
  if (measure && dates[0]) {
    questions.push(
      `How did ${friendlyName(measure.name)} change over ${friendlyName(dates[0].name)}? Name the peak and the biggest change.`,
    );
  }
  if (categories[0] && categories[1]) {
    questions.push(
      `Compare ${friendlyName(categories[0].name)} and ${friendlyName(categories[1].name)}: which groups have the most rows?`,
    );
  }
  if (numeric[0] && numeric[1]) {
    questions.push(
      `Do ${friendlyName(numeric[0].name)} and ${friendlyName(numeric[1].name)} move together? Cite the largest rows.`,
    );
  }
  if (categories[0]) {
    questions.push(
      `What is unusual about the ${friendlyName(categories[0].name)} groups, and which rows should I check first?`,
    );
  }

  const unique = [...new Set(questions)];
  if (unique.length >= limit) return unique.slice(0, limit);
  return [
    ...unique,
    ...[
      'What are the three most important patterns in this dataset? Cite the supporting rows.',
      'Which rows look like outliers, and what makes them different?',
      'Summarise this dataset for a product decision and show the numbers behind it.',
    ],
  ].slice(0, limit);
}

/** Turn a data profile into a readable, deterministic report. */
export function buildInsights(summary) {
  const insights = [];
  if (!summary || !summary.rowCount) return ['No rows to analyse yet.'];

  insights.push(`The data has ${summary.rowCount} rows across ${summary.columnCount} columns.`);
  insights.push(
    `${summary.numericColumns.length} numeric, ${summary.textColumns.length} category and ${summary.dateColumns.length} date columns were detected.`,
  );

  const worst = [...summary.columns].sort((a, b) => b.missing - a.missing)[0];
  insights.push(
    worst && worst.missing
      ? `${worst.name} has the most gaps: ${worst.missing} missing values (${worst.missingPercent}%).`
      : 'Every column is complete — no missing values found.',
  );

  const varied = [...summary.columns].sort((a, b) => b.unique - a.unique)[0];
  if (varied) insights.push(`${varied.name} is the most varied column with ${varied.unique} distinct values.`);

  summary.numericColumns.slice(0, 3).forEach((column) => {
    insights.push(
      `${column.name} averages ${round(column.stats.mean)} and runs from ${round(column.stats.min)} to ${round(column.stats.max)}.`,
    );
  });

  summary.textColumns
    .filter((column) => column.unique > 1 && column.unique <= 20)
    .slice(0, 2)
    .forEach((column) => {
      const top = column.topValues[0];
      if (top) insights.push(`The most common ${column.name} is "${shorten(top.value)}" (${top.count} rows).`);
    });

  const signals = summary.signals || {};
  const relationship = signals.correlations?.[0];
  if (relationship) {
    insights.push(
      `Strongest numeric relationship: ${relationship.a} and ${relationship.b} ${relationship.r >= 0 ? 'rise together' : 'move in opposite directions'} (r = ${relationship.r} across ${relationship.n} rows).`,
    );
  }
  const concentrated = signals.concentration?.[0];
  if (concentrated?.top_value) {
    insights.push(
      `${concentrated.column} is concentrated: "${shorten(concentrated.top_value)}" covers ${concentrated.top_share}% of rows and the top 3 values cover ${concentrated.top3_share}%.`,
    );
  }
  const leader = signals.segments?.[0]?.groups?.[0];
  if (leader) {
    const segment = signals.segments[0];
    insights.push(
      `${leader.value} leads ${segment.measure} by ${segment.column} with ${leader.sum} across ${leader.count} rows (${leader.share}% of the measured total).`,
    );
  }
  const trend = signals.trend;
  if (trend?.buckets?.length > 1 && trend.change_percent !== null) {
    const first = trend.buckets[0];
    const last = trend.buckets[trend.buckets.length - 1];
    insights.push(
      `${trend.measure} moved from ${first.sum} in ${first.period} to ${last.sum} in ${last.period} (${trend.change_percent}%); ${trend.peak_period} was the peak.`,
    );
  }
  const highest = signals.extremes?.top?.[0];
  if (highest) {
    insights.push(
      `Largest ${signals.extremes.measure}: ${highest.label || `row ${highest.line}`} at ${highest.value} (row ${highest.line}).`,
    );
  }

  insights.push(
    summary.duplicateRows
      ? `${summary.duplicateRows} duplicate rows were found.`
      : 'No duplicate rows were found.',
  );

  return insights;
}

/**
 * Turn a profile into a short decision brief using only computed signals.
 * This stays instant, works offline and never waits on a model call.
 */
export function buildReadout(summary) {
  if (!summary || !summary.rowCount) {
    return {
      headline: 'No rows to read yet.',
      findings: ['Load a dataset or a file to build a readout.'],
      risks: [],
      nextSteps: [],
    };
  }

  const signals = summary.signals || {};
  const segment = signals.segments?.[0];
  const leader = segment?.groups?.[0];
  const trend = signals.trend;
  const lastBucket = trend?.buckets?.length ? trend.buckets[trend.buckets.length - 1] : null;
  const firstBucket = trend?.buckets?.[0];
  const relationship = signals.correlations?.[0];
  const concentrated = signals.concentration?.[0];
  const highest = signals.extremes?.top?.[0];
  const worst = [...summary.columns].sort((a, b) => b.missing - a.missing)[0];
  const varied = [...summary.columns].sort((a, b) => b.unique - a.unique)[0];

  let headline = `${summary.rowCount} rows across ${summary.columnCount} columns`;
  if (leader) {
    headline = `${leader.value} leads ${friendlyName(segment.measure)} with ${leader.sum} (${leader.share}% of the measured total) across ${summary.rowCount} rows.`;
  } else if (lastBucket && firstBucket && trend.change_percent !== null) {
    headline = `${friendlyName(trend.measure)} moved from ${firstBucket.sum} in ${firstBucket.period} to ${lastBucket.sum} in ${lastBucket.period} (${trend.change_percent}%).`;
  } else if (relationship) {
    headline = `${friendlyName(relationship.a)} and ${friendlyName(relationship.b)} move ${relationship.r >= 0 ? 'together' : 'in opposite directions'} (r = ${relationship.r}).`;
  } else if (varied) {
    headline += `; ${friendlyName(varied.name)} carries the most variety with ${varied.unique} distinct values.`;
  } else {
    headline += '.';
  }

  const findings = [
    leader ? `${leader.value} accounts for ${leader.share}% of ${friendlyName(segment.measure)} across ${leader.count} rows.` : null,
    lastBucket && trend.peak_period ? `${trend.peak_period} was the peak; the first-to-last change was ${trend.change_percent}%.` : null,
    relationship
      ? `Strongest numeric relationship: ${friendlyName(relationship.a)} and ${friendlyName(relationship.b)} (r = ${relationship.r} across ${relationship.n} rows).`
      : null,
    concentrated?.top_value
      ? `${friendlyName(concentrated.column)} is concentrated around "${shorten(concentrated.top_value)}" (${concentrated.top_share}% of rows; top 3 ${concentrated.top3_share}%).`
      : null,
    highest
      ? `Largest ${friendlyName(signals.extremes.measure)}: ${highest.label || `row ${highest.line}`} at ${highest.value} (row ${highest.line}).`
      : null,
    `${summary.numericColumns.length} numeric, ${summary.textColumns.length} category and ${summary.dateColumns.length} date columns were detected.`,
  ].filter(Boolean).slice(0, 6);

  const risks = [
    worst?.missing ? `${friendlyName(worst.name)} has ${worst.missing} gaps (${worst.missingPercent}%).` : null,
    summary.duplicateRows ? `${summary.duplicateRows} duplicate rows found.` : null,
    concentrated?.top_share >= 60
      ? `${friendlyName(concentrated.column)} depends heavily on one value (${concentrated.top_share}% of rows).`
      : null,
  ].filter(Boolean);

  const nextSteps = [
    leader ? `Inspect the ${leader.value} rows before acting on the ${friendlyName(segment.measure)} pattern.` : null,
    highest ? `Review row ${highest.line} to confirm the ${friendlyName(signals.extremes.measure)} outlier.` : null,
    concentrated?.top_value
      ? `Check whether the ${friendlyName(concentrated.column)} split is expected before comparing groups.`
      : null,
    `Use the charts below to compare ${summary.columns.slice(0, 2).map((column) => friendlyName(column.name)).join(' and ') || 'the columns'}.`,
  ].filter(Boolean).slice(0, 4);

  return { headline, findings, risks, nextSteps };
}

/**
 * Quality evaluation built from the same loaded rows as the readout. It is a
 * plain calculation: no request, no model and no hidden scoring service.
 */
export function buildEvaluation(summary) {
  if (!summary || !summary.rowCount) {
    return {
      score: 0,
      grade: '—',
      headline: 'No rows to evaluate yet.',
      checks: [],
      highlights: [],
      warnings: ['Load a dataset or a file first.'],
    };
  }

  const totalCells = summary.rowCount * summary.columnCount;
  const filledCells = summary.columns.reduce((total, column) => total + (column.filled || 0), 0);
  const completeness = totalCells ? (filledCells / totalCells) * 100 : 0;
  const emptyColumns = summary.columns.filter((column) => !column.filled).length;
  const duplicateRate = (summary.duplicateRows / summary.rowCount) * 100;
  const outliers = summary.numericColumns.reduce(
    (total, column) => total + (column.stats?.outliers || 0),
    0,
  );

  const signals = summary.signals || {};
  const segment = signals.segments?.[0];
  const leader = segment?.groups?.[0];
  const relationship = signals.correlations?.[0];
  const concentrated = signals.concentration?.[0];
  const trend = signals.trend;
  const highest = signals.extremes?.top?.[0];

  const leaderLine = leader
    ? `${leader.value} leads ${friendlyName(segment.measure)} by ${friendlyName(segment.column)} with ${leader.sum} across ${leader.count} rows (${leader.share}% of the measured total).`
    : 'No clear segment leader in this table.';
  const relationshipLine = relationship
    ? `${friendlyName(relationship.a)} and ${friendlyName(relationship.b)} ${relationship.r >= 0 ? 'rise together' : 'move in opposite directions'} (r = ${relationship.r} across ${relationship.n} rows).`
    : 'No strong numeric relationship found.';
  const trendLine = trend?.buckets?.length > 1 && trend.change_percent !== null
    ? `${friendlyName(trend.measure)} moved from ${trend.buckets[0].sum} in ${trend.buckets[0].period} to ${trend.buckets[trend.buckets.length - 1].sum} in ${trend.buckets[trend.buckets.length - 1].period} (${trend.change_percent}%); ${trend.peak_period} was the peak.`
    : 'No time trend found.';
  const outlierLine = highest
    ? `Largest ${friendlyName(signals.extremes.measure)}: ${highest.label || `row ${highest.line}`} at ${highest.value} (row ${highest.line}).`
    : 'No numeric outlier found.';

  let score = Math.round(completeness);
  score -= Math.min(30, duplicateRate * 2);
  score -= Math.min(20, emptyColumns * 10);
  score -= Math.min(10, outliers > summary.rowCount * 0.1 ? 10 : 0);
  score = Math.max(0, Math.min(100, score));

  const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';
  const headline = score >= 90
    ? 'This table is ready for analysis.'
    : score >= 70
      ? 'Usable, with a few checks worth reviewing.'
      : 'Review the issues below before relying on this table.';

  return {
    score,
    grade,
    headline,
    checks: [
      {
        label: 'Completeness',
        value: `${percent(completeness)}%`,
        detail: `${filledCells} of ${totalCells} cells are filled.`,
      },
      {
        label: 'Unique rows',
        value: `${summary.rowCount - summary.duplicateRows}/${summary.rowCount}`,
        detail: summary.duplicateRows ? `${summary.duplicateRows} duplicate rows found.` : 'No duplicate rows found.',
      },
      {
        label: 'Segment leader',
        value: leader ? shorten(leader.value) : '—',
        detail: leaderLine,
      },
      {
        label: 'Relationship',
        value: relationship ? `r ${relationship.r}` : '—',
        detail: relationshipLine,
      },
      {
        label: 'Trend',
        value: trend?.change_percent !== null && trend?.change_percent !== undefined ? `${trend.change_percent}%` : '—',
        detail: trendLine,
      },
      {
        label: 'Outliers',
        value: String(outliers),
        detail: outlierLine,
      },
    ],
    highlights: [
      leaderLine,
      relationshipLine,
      trendLine,
      concentrated?.top_value
        ? `${friendlyName(concentrated.column)} is concentrated around "${shorten(concentrated.top_value)}" (${concentrated.top_share}% of rows; top 3 ${concentrated.top3_share}%).`
        : null,
      outlierLine,
    ].filter(Boolean),
    warnings: buildReadout(summary).risks,
  };
}

const COLORS = ['#1F9D6B', '#FFD84D', '#0B1324', '#5B6474', '#88CFAE', '#E8B93A'];

/** Shape rows into the data a simple SVG chart can render. */
export function chartSeries(inputRows, summary, config = {}) {
  const rows = Array.isArray(inputRows) ? inputRows : [];
  const type = config.type || 'bar';
  const limit = Math.max(3, Math.min(60, Number(config.limit) || 10));

  if (type === 'scatter') {
    const xName = config.x;
    const yName = config.y;
    const xColumn = summary?.columns?.find((column) => column.name === xName && column.type === 'number');
    const yColumn = summary?.columns?.find((column) => column.name === yName && column.type === 'number');
    const points = xColumn && yColumn
      ? rows
          .map((row) => ({ x: toNumber(row[xName]), y: toNumber(row[yName]) }))
          .filter((point) => point.x !== null && point.y !== null)
          .slice(0, 600)
      : [];
    return { type, xLabel: xName || 'x', yLabel: yName || 'y', points };
  }

  if (type === 'line' || type === 'histogram') {
    const name = config.column;
    const column = summary?.columns?.find((entry) => entry.name === name && entry.type === 'number');
    if (!column) return { type, labels: [], values: [], label: name || 'numeric column' };

    if (type === 'line') {
      const points = rows
        .map((row, index) => ({
          label: row.__row || index + 1,
          value: toNumber(row[name]),
        }))
        .filter((point) => point.value !== null)
        .slice(0, 200);
      return { type, label: name, points };
    }

    const numbers = rows.map((row) => toNumber(row[name])).filter((value) => value !== null);
    const { min, max } = column.stats;
    const count = Math.min(12, Math.max(4, Math.ceil(Math.sqrt(numbers.length)) || 4));
    if (min === max) return { type, label: name, labels: [round(min)], values: [numbers.length] };
    const width = (max - min) / count;
    const buckets = Array.from({ length: count }, (_, index) => ({
      label: `${round(min + index * width)}–${round(min + (index + 1) * width)}`,
      value: 0,
    }));
    numbers.forEach((value) => {
      const index = Math.min(count - 1, Math.floor((value - min) / width));
      buckets[index].value += 1;
    });
    return { type, label: name, labels: buckets.map((bucket) => bucket.label), values: buckets.map((bucket) => bucket.value) };
  }

  const name = config.column;
  const counts = new Map();
  rows.forEach((row) => {
    const value = text(row[name]) || '(blank)';
    counts.set(value, (counts.get(value) || 0) + 1);
  });
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const kept = sorted.slice(0, limit);
  const rest = sorted.slice(limit).reduce((total, entry) => total + entry[1], 0);
  if (rest) kept.push(['Other', rest]);
  return {
    type: type === 'pie' ? 'pie' : 'bar',
    label: name || 'column',
    labels: kept.map((entry) => shorten(entry[0], 18)),
    values: kept.map((entry) => entry[1]),
    colors: kept.map((_, index) => COLORS[index % COLORS.length]),
  };
}
