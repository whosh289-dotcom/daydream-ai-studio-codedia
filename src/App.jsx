import React, { useCallback, useEffect, useRef, useState } from 'react';
import { SignIn, useAuth, useClerk, useUser } from '@clerk/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowUpRight,
  Bot,
  ChartNoAxesCombined,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDollarSign,
  Database,
  Download,
  LayoutDashboard,
  Loader2,
  LogOut,
  Play,
  RefreshCw,
  Settings,
  UserRound,
} from 'lucide-react';
import { answerFromRows, buildAgentPrompt, formatAgentAnswer } from './lib/agentAnswers.js';
import { adaption, downloadDataset, errorMessage, estimateCredits, extractAnswer } from './lib/api.js';
import { isDatasetId, redactDatasetIds } from './lib/display.js';
import { normalizeLanguageCode } from './lib/languageCodes.js';
import { analyseRows, buildEvaluation, buildInsights, buildReadout, chartSeries, extractRows, parseDataFile, suggestInsightQuestions } from './lib/insights.js';
import { rowsToCsv } from './lib/csv.js';
import {
  clearGuestToken,
  createGuestTokenGetter,
  createStudioTokenGetter,
  GUEST_EXPIRED_EVENT,
  GUEST_EXPIRED_MESSAGE,
  saveGuestToken,
  storedGuestToken,
} from './lib/session.js';

import Chart from './components/Chart.jsx';

// Demo defaults. Every tool opens with usable values; clear any field to type
// your own. The starter toy sales dataset is published by the Worker, so no
// stale account-owned id is prefilled here.
const EMPTY_DATASET_ID = '';
const MAX_LAUNCH_ROWS = 100;
const DEMO_INGEST_URL = 'https://raw.githubusercontent.com/plotly/datasets/master/iris.csv';
const DEMO_INGEST_NAME = 'Iris flowers';
const DEMO_LAUNCH_NAME = 'Toy sales demo';
const DEMO_LAUNCH_PROMPT = 'Toy sales transactions for a construction toy brand, with transaction id, sale date, product, category, toy line, price, quantity, discount, revenue, region, payment method and customer type.';
const DEMO_AGENT_QUESTION = 'Which product generated the highest revenue_usd? Show the matching rows and row numbers.';

// One opinionated workbench instead of a blank, general-purpose wrapper.
const WORKFLOW_PRESETS = [
  {
    id: 'inventory',
    name: 'Inventory',
    description: 'Stock levels, suppliers and reorder risk by item.',
    prompt: 'Retail inventory with sku, product name, category, supplier, warehouse, units in stock, reorder point, unit cost and last counted date.',
    rows: 60,
  },
  {
    id: 'support',
    name: 'Support tickets',
    description: 'Customer issues, priority, channel and resolution time.',
    prompt: 'E-commerce support tickets with ticket id, customer segment, channel, issue type, priority, opened date, resolved date, resolution hours and satisfaction score.',
    rows: 60,
  },
  {
    id: 'pricing',
    name: 'Regional pricing',
    description: 'Price, discount and margin comparisons across regions.',
    prompt: 'Regional retail pricing with product, region, list price, discount percent, sale price, unit cost, gross margin, units sold and revenue.',
    rows: 60,
  },
];

const datasetIdOf = (item) => item?.dataset_id || item?.id || '';

const isDatasetPendingStatus = (status) =>
  ['pending', 'running', 'launching', 'queued', 'processing', 'indexing', 'awaiting_input'].includes(String(status || '').toLowerCase());

/** Friendly dataset names are the only ids people ever see. */
function datasetLabel(item, datasets = [], fallback = 'Dataset') {
  const id = datasetIdOf(item);
  const listed = datasets.find((entry) => datasetIdOf(entry) === id) || item;
  const name = String(listed?.name || listed?.source || '').trim();
  const rows = Number(listed?.row_count ?? item?.row_count);
  const readableName = name && !isDatasetId(name) && !/^[0-9a-f-]{16,}$/i.test(name) ? name : fallback;
  return Number.isFinite(rows) && rows >= 0 ? `${readableName} (${rows} rows)` : readableName;
}

function nameForDataset(id, datasets = [], detail = null) {
  const listed = datasets.find((item) => datasetIdOf(item) === id);
  return datasetLabel(listed || detail || { dataset_id: id }, datasets, 'Dataset').replace(/ \(\d+ rows\)$/, '');
}

const TOOLS = [
  {
    id: 'agent',
    name: 'Agent',
    icon: Bot,
    description:
      'Ask any custom question. The adaptation ai model reads every loaded row, with local calculation only as a fallback.',
    tags: ['Any question', 'Full table', 'Fixed model'],
  },
  {
    id: 'data',
    name: 'Adaptive Data',
    icon: Database,
    description:
      'Invent, ingest, visualize, export and translate datasets. Price invention runs before starting them.',
    tags: ['Estimate first', 'Datasets'],
  },
  {
    id: 'analyser',
    name: 'Data Analyser',
    navLabel: 'Analyser',
    icon: ChartNoAxesCombined,
    description:
      'Profile rows from an Adaption dataset or a CSV/JSON file, then get a readout with segment leaders, relationships, trends and outliers.',
    tags: ['Fast insights', 'Charts', 'Quality checks'],
  },
];

function Logo() {
  return (
    <div className="flex items-center gap-3">
      <svg className="h-9 w-9 shrink-0" viewBox="0 0 40 40" role="img" aria-label="Daydream AI Studio">
        <rect width="40" height="40" fill="#0B1324" />
        <path
          d="M8 7h6v26H8z M14 7h9v6h-9z M14 27h9v6h-9z M23 13h6v14h-6z"
          fill="#1F9D6B"
        />
        <rect x="17" y="17" width="6" height="6" fill="#FFD84D" />
        <rect x="29" y="7" width="4" height="4" fill="#FFD84D" />
      </svg>
      <span className="block">
        <span className="block text-[12px] font-black uppercase leading-none tracking-[0.08em] text-ink">Daydream</span>
        <span className="mt-1 block text-[8px] font-extrabold uppercase leading-none tracking-[0.2em] text-muted">
          AI Studio
        </span>
        <span className="mt-1.5 flex h-[3px] w-[118px]">
          <span className="h-full w-3/4 bg-signal" />
          <span className="h-full w-1/4 bg-sun" />
        </span>
      </span>
    </div>
  );
}

function Badge({ children, tone = 'mist' }) {
  const tones = {
    mist: 'border-line bg-white text-muted',
    sun: 'border-line bg-mist text-signal',
    signal: 'border-ink bg-signal text-white',
  };
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-[9px] font-extrabold uppercase tracking-[0.14em] ${tones[tone]}`}>
      {children}
    </span>
  );
}

function Spinner() {
  return <Loader2 size={14} className="animate-spin" aria-hidden="true" />;
}

function Toggle({ checked, onChange, label, hint, disabled }) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={checked}
      onClick={() => onChange(!checked)}
      className={`flex w-full items-start gap-3 rounded-none border-2 px-3 py-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-40 ${
        checked ? 'border-signal bg-mist' : 'border-line bg-white hover:border-ink'
      }`}
    >
      <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-none border-2 border-ink ${checked ? 'bg-signal text-white' : 'bg-white'}`}>
        {checked && <Check size={11} strokeWidth={4} />}
      </span>
      <span>
        <span className="block text-[11px] font-extrabold uppercase tracking-[0.1em]">{label}</span>
        {hint && <span className="mt-0.5 block text-[10px] leading-snug text-muted">{hint}</span>}
      </span>
    </button>
  );
}

function Picker({ label, value, options, onChange, placeholder = 'Choose…' }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <span className="label">{label}</span>
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className="field flex items-center justify-between gap-2 text-left"
      >
        <span className={value ? 'truncate text-ink' : 'text-muted'}>{value || placeholder}</span>
        <ChevronDown size={13} className="shrink-0" />
      </button>
      {open && (
        <div className="absolute left-0 right-0 top-full z-30 mt-1 max-h-52 overflow-y-auto border-2 border-ink bg-white shadow-hard">
          {options.length === 0 && <p className="px-3 py-2 text-[11px] text-muted">No options yet.</p>}
          {options.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => { onChange(option); setOpen(false); }}
              className={`block w-full px-3 py-2 text-left text-[11px] font-bold transition ${
                option === value ? 'bg-mist text-ink' : 'text-muted hover:bg-mist hover:text-ink'
              }`}
            >
              {option}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function DatasetPreview({ rows, summary, sourceName, onExport }) {
  const [chartType, setChartType] = useState('Bar');
  const [chartColumn, setChartColumn] = useState('');

  useEffect(() => {
    setChartColumn(summary?.columns?.[0]?.name || '');
  }, [summary]);

  const columnOptions = summary?.columns?.map((column) => column.name) || [];
  const numericNames = summary?.numericColumns?.map((column) => column.name) || [];
  const chartSpec = chartColumn
    ? chartSeries(rows, summary, { type: chartType.toLowerCase(), column: chartColumn, limit: 12 })
    : null;

  function chooseChartType(next) {
    setChartType(next);
    const kind = next.toLowerCase();
    if ((kind === 'line' || kind === 'histogram') && !numericNames.includes(chartColumn)) {
      setChartColumn(numericNames[0] || '');
    }
    if (!['line', 'histogram'].includes(kind) && !columnOptions.includes(chartColumn)) {
      setChartColumn(columnOptions[0] || '');
    }
  }

  const columns = summary?.columns?.map((column) => column.name) || [];
  const visibleRows = rows.slice(0, 20);
  const formatStat = (value) => Number(value).toLocaleString(undefined, { maximumFractionDigits: 2 });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[11px] leading-relaxed text-muted">
          <span className="mono font-bold text-ink">{sourceName || 'dataset'}</span> · {summary.rowCount} rows · {summary.columnCount} columns · {summary.duplicateRows} duplicates
          {summary.rowCount > 20 && <span className="block">Showing first 20 rows · Export CSV includes all {summary.rowCount}.</span>}
        </p>
        <button type="button" onClick={onExport} className="btn !px-2 !py-1.5"><Download size={13} /> Export CSV (Excel)</button>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <div className="overflow-auto border-2 border-line bg-white">
          <table className="w-full min-w-[560px] text-left text-[10px]">
            <thead className="bg-ink text-white">
              <tr>
                {columns.map((name) => (
                  <th key={name} className="whitespace-nowrap px-2 py-2 font-extrabold tracking-[0.08em]">{name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row, index) => (
                <tr key={`${row.__row || index}`} className="border-t border-line odd:bg-mist/40">
                  {columns.map((name) => (
                    <td key={name} className="max-w-[220px] truncate px-2 py-1.5 align-top" title={String(row[name] ?? '')}>
                      {String(row[name] ?? '') || <span className="text-muted">—</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <Picker label="Chart" value={chartType} options={['Bar', 'Pie', 'Line', 'Histogram']} onChange={chooseChartType} />
            <Picker label="Column" value={chartColumn} options={columnOptions} onChange={setChartColumn} placeholder="choose column" />
          </div>
          <Chart spec={chartSpec} />
        </div>
      </div>

      <div>
        <p className="section-kicker mb-2">Column fill</p>
        <div className="grid gap-2 sm:grid-cols-2">
          {summary.columns.map((column) => {
            const filledPercent = summary.rowCount ? Math.round((column.filled / summary.rowCount) * 100) : 0;
            return (
              <div key={column.name} className="border-2 border-line bg-white p-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-[10px] font-bold text-ink">{column.name}</span>
                  <span className="text-[9px] uppercase tracking-[0.08em] text-muted">{column.type} · {column.unique} distinct</span>
                </div>
                <div className="mt-2 h-2 bg-mist">
                  <div className="h-full bg-signal" style={{ width: `${filledPercent}%` }} />
                </div>
                <div className="mt-1 flex justify-between gap-2 text-[9px] text-muted">
                  <span>{filledPercent}% filled</span>
                  <span>{column.missing} missing</span>
                </div>
                {column.stats && (
                  <p className="mono mt-1 text-[9px] text-muted">
                    {formatStat(column.stats.min)} – {formatStat(column.stats.max)} · avg {formatStat(column.stats.mean)}
                  </p>
                )}
              </div>
            );
          })}
        </div>
        {summary.columns.length > 10 && (
          <p className="mt-2 text-[9px] text-muted">
            Showing the first 10 columns in the fill chart; the table and CSV include all {summary.columnCount}.
          </p>
        )}
      </div>

      <p className="text-[9px] text-muted">
        Table shows the first {visibleRows.length} of {summary.rowCount} rows. CSV export includes every loaded row.
      </p>
    </div>
  );
}

function Notice({ children, tone = 'info' }) {
  const tones = {
    info: 'border-line bg-white text-muted',
    error: 'border-danger/30 bg-dangerBg text-danger',
    success: 'border-signal bg-mist text-signal',
  };
  return <div className={`rounded-none border-2 px-3 py-2.5 text-[11px] leading-relaxed ${tones[tone]}`}>{children}</div>;
}

function InsightList({ title, items, accent = 'bg-signal' }) {
  if (!items?.length) return null;
  return (
    <div>
      <p className="text-[9px] font-extrabold uppercase tracking-[0.14em] text-muted">{title}</p>
      <ul className="mt-2 space-y-2">
        {items.map((item, index) => (
          <li key={`${title}-${index}`} className="flex gap-2.5 text-[12px] leading-relaxed text-ink">
            <span className={`mt-1.5 h-2 w-2 shrink-0 ${accent}`} />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Field({ label, hint, children }) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="mt-1.5 block text-[10px] leading-snug text-muted">{hint}</span>}
    </label>
  );
}

/** Pick a dataset by its friendly name; ids stay behind the scenes. */
function DatasetPicker({ datasets, value, onChange, hint, emptyLabel = 'No datasets yet' }) {
  const [open, setOpen] = useState(false);
  const list = Array.isArray(datasets) ? datasets : [];
  const selected = list.find((item) => datasetIdOf(item) === value);
  const labelFor = (item) => datasetLabel(item, list, 'Dataset');

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 border-2 border-ink bg-white px-3 py-2 text-left text-[11px] font-bold text-ink hover:bg-mist"
      >
        <span className="truncate">{selected ? labelFor(selected) : 'Choose a dataset'}</span>
        <ChevronDown size={14} className="shrink-0" />
      </button>
      {open && (
        <div className="absolute z-20 mt-1 max-h-64 w-full overflow-auto border-2 border-ink bg-white shadow-hard-sm">
          {list.length === 0 && <p className="px-3 py-2 text-[11px] text-muted">{emptyLabel}</p>}
          {list.map((item, index) => {
            const id = datasetIdOf(item) || `dataset-${index}`;
            return (
              <button
                key={id}
                type="button"
                onClick={() => { onChange(id); setOpen(false); }}
                className={`flex w-full items-center justify-between gap-3 border-b border-line px-3 py-2 text-left text-[11px] last:border-b-0 ${id === value ? 'bg-mist font-bold' : 'hover:bg-paper'}`}
              >
                <span className="truncate">{labelFor(item)}</span>
                <span className="shrink-0 text-[9px] font-extrabold uppercase tracking-[0.1em] text-muted">
                  {item.status || 'ready'}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {hint && <span className="mt-1.5 block text-[10px] leading-snug text-muted">{hint}</span>}
    </div>
  );
}

/** Scroll an action's result into view once it has actually been rendered. */
function useOutputReveal() {
  const ref = useRef(null);
  const reveal = useCallback(() => {
    const scroll = () => {
      const node = ref.current;
      // Hidden tool panels have no offsetParent; scrolling to them lands on a
      // one-pixel strip instead of the result the user asked to see.
      if (!node || node.offsetParent === null) return;
      node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(scroll));
    } else {
      scroll();
    }
  }, []);
  return [ref, reveal];
}

/** Human-readable dataset inspection, so status is not buried in raw JSON. */
function DatasetDetails({ detail, datasets = [] }) {
  const data = Array.isArray(detail) ? (detail[0] || null) : detail;
  const labelForId = (id) => nameForDataset(id, datasets, 'Dataset');
  if (!data || typeof data !== 'object') {
    return <p className="text-[11px] text-muted">Inspect a dataset to see its full status.</p>;
  }

  const label = (key) => String(key)
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (char) => char.toUpperCase());
  const readable = (value) => {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (Array.isArray(value)) return value.length ? value.map(readable).join(', ') : 'None';
    if (typeof value === 'object') {
      const entries = Object.entries(value).filter(([, item]) => item !== null && item !== undefined && item !== '');
      return entries.length ? entries.map(([key, item]) => `${label(key)}: ${readable(item)}`).join(' · ') : 'None';
    }
    return redactDatasetIds(value, labelForId);
  };

  const status = String(data.status || data.state || 'pending');
  const id = data.dataset_id || data.id || '';
  const name = data.name || '';
  const rowCount = data.row_count ?? data.rows ?? null;
  const columns = Array.isArray(data.columns) ? data.columns : [];
  const progress = data.progress && typeof data.progress === 'object' ? data.progress : null;
  const processed = Number(progress?.processed_rows);
  const total = Number(progress?.total_rows);
  const pct = Number.isFinite(Number(progress?.percent))
    ? Number(progress.percent)
    : Number.isFinite(processed) && Number.isFinite(total) && total > 0
      ? (processed / total) * 100
      : null;
  const mapping = data.configured_column_mapping || data.column_mapping;
  const errorData = data.error_data;
  const errorText = typeof errorData === 'string'
    ? errorData
    : errorData?.message || errorData?.error || '';
  const hidden = new Set([
    'dataset_id', 'id', 'name', 'status', 'state', 'row_count', 'rows',
    'columns', 'progress', 'configured_column_mapping', 'column_mapping', 'error_data',
  ]);
  const extraFields = Object.entries(data)
    .filter(([key, value]) => !hidden.has(key) && !/_id$/i.test(key) && value !== null && value !== undefined);
  const statusTone = /succeed|ready|complete/i.test(status)
    ? 'border-signal bg-mist text-signal'
    : /fail|error/i.test(status)
      ? 'border-danger bg-dangerBg text-danger'
      : 'border-ink bg-sun text-ink';

  return (
    <div className="space-y-3">
      <div className="rounded-none border-2 border-ink bg-white p-3 shadow-hard-sm">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="section-kicker">Full status</p>
            {name && <p className="mt-1 text-[12px] font-bold text-ink">{name}</p>}
            {!name && id && <p className="mt-1 text-[12px] font-bold text-ink">Selected dataset</p>}
          </div>
          <span className={`border-2 px-2 py-0.5 text-[9px] font-extrabold uppercase tracking-[0.12em] ${statusTone}`}>{status}</span>
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2">
          {[
            ['Rows', rowCount],
            ['Columns', columns.length || null],
            ['File search', data.file_search_ready ? 'Ready' : 'Not ready'],
          ].map(([key, value]) => (
            <div key={key} className="border-2 border-line bg-paper p-2">
              <p className="text-[9px] font-extrabold uppercase tracking-[0.12em] text-muted">{key}</p>
              <p className="mono mt-1 text-[12px] font-bold text-ink">{readable(value)}</p>
            </div>
          ))}
        </div>
      </div>

      {progress && (
        <div className="rounded-none border-2 border-line bg-mist p-3">
          <div className="flex items-baseline justify-between gap-2">
            <p className="section-kicker">Progress</p>
            <span className="mono text-[10px] font-bold">{pct === null ? '—' : `${Math.round(pct)}%`}</span>
          </div>
          {pct !== null && (
            <div className="mt-2 h-1.5 w-full bg-line">
              <div className="h-1.5 bg-signal" style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
            </div>
          )}
          <p className="mono mt-2 text-[10px] text-muted">
            {readable(processed)} / {readable(total)} rows · {Object.entries(progress)
              .filter(([key]) => !['percent', 'processed_rows', 'total_rows'].includes(key))
              .map(([key, value]) => `${label(key)}: ${readable(value)}`)
              .join(' · ') || 'no extra progress fields'}
          </p>
        </div>
      )}

      {columns.length > 0 && (
        <div>
          <p className="section-kicker mb-2">Columns · {columns.length}</p>
          <div className="flex flex-wrap gap-1">
            {columns.map((column) => (
              <span key={String(column)} className="mono border-2 border-line bg-white px-2 py-0.5 text-[10px] text-ink">{String(column)}</span>
            ))}
          </div>
        </div>
      )}

      {mapping && (
        <div className="rounded-none border-2 border-line bg-white p-3">
          <p className="section-kicker mb-2">Smart mapping</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {['chat', 'prompt', 'completion', 'context'].map((key) => (
              <div key={key}>
                <p className="text-[9px] font-extrabold uppercase tracking-[0.12em] text-muted">{label(key)}</p>
                <p className="mono mt-1 break-words text-[10px] text-ink">{readable(mapping[key])}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {errorText && <Notice tone="error">{redactDatasetIds(errorText, labelForId)}</Notice>}

      {extraFields.length > 0 && (
        <div className="grid gap-2 sm:grid-cols-2">
          {extraFields.map(([key, value]) => (
            <div key={key} className="border-2 border-line bg-white p-2">
              <p className="text-[9px] font-extrabold uppercase tracking-[0.12em] text-muted">{label(key)}</p>
              <p className="mono mt-1 break-words text-[10px] leading-relaxed text-ink">{readable(value)}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* --------------------------- Authentication ------------------------------ */

function AuthScreen({ onGuest, starting, error }) {
  const appearance = {
    variables: {
      colorPrimary: '#1F9D6B',
      colorPrimaryHover: '#187A55',
      colorText: '#0B1324',
      colorTextSecondary: '#5B6474',
      colorBackground: '#F4F7EB',
      colorInputBackground: '#FFFFFF',
      colorInputText: '#0B1324',
      borderRadius: '0px',
      fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SF Pro Display', 'Helvetica Neue', Arial, sans-serif",
    },
    elements: {
      card: 'border-2 border-ink bg-white shadow-hard rounded-none',
      headerTitle: 'text-ink font-black uppercase',
      headerSubtitle: 'text-muted',
      formButtonPrimary:
        'border-2 border-ink rounded-none bg-signal text-white shadow-hard-sm font-extrabold uppercase text-[11px] tracking-wider',
      socialButtonsBlockButton: 'border-2 border-ink rounded-none bg-white text-ink',
      footerActionLink: 'text-signal font-bold',
    },
  };

  return (
    <main className="studio-shell flex min-h-screen flex-col items-center justify-center gap-6 px-5 py-12">
      <Logo />
      <SignIn routing="hash" appearance={appearance} />
      <button
        type="button"
        onClick={onGuest}
        disabled={starting}
        className="btn btn-primary w-full max-w-[420px] text-[12px] font-black tracking-[0.08em]"
      >
        {starting ? <><Spinner /> Starting…</> : 'Continue as guest'}
      </button>
      {error && (
        <p className="max-w-[420px] text-center text-[10px] font-bold uppercase tracking-[0.1em] text-danger">
          {error}
        </p>
      )}
      <p className="max-w-[420px] text-center text-[10px] leading-relaxed text-muted">
        Uses Clerk, Cloudflare, and Adaption Labs to authenticate and process workspace requests.{' '}
        <a href="/THIRD_PARTY_NOTICES.txt" target="_blank" rel="noreferrer" className="underline hover:text-ink">
          Third-party notices &amp; processors
        </a>
      </p>
    </main>
  );
}

/* -------------------------------- Shell ---------------------------------- */

function AccountMenu({ user, guest, onExitGuest }) {
  const { signOut, openUserProfile } = useClerk();
  const [open, setOpen] = useState(false);
  const email = guest ? 'Guest session' : user?.primaryEmailAddress?.emailAddress || 'Signed in';
  const accountName = guest ? 'Guest' : user?.firstName || user?.fullName || 'Private';
  const avatar = guest ? null : user?.imageUrl;

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex items-center gap-2 text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink"
      >
        {avatar ? (
          <img src={avatar} alt="" className="h-5 w-5 shrink-0 border-2 border-ink object-cover" />
        ) : (
          <span className="flex h-5 w-5 shrink-0 items-center justify-center border-2 border-ink bg-signal text-white">
            <UserRound size={12} strokeWidth={3} />
          </span>
        )}
        {accountName}
        {open ? <ChevronUp size={13} strokeWidth={3} /> : <ChevronDown size={13} strokeWidth={3} />}
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-64 border-2 border-ink bg-white p-4 shadow-hard">
          <div className="border-b-2 border-line pb-3">
            <p className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink">{accountName}</p>
            <p className="mt-1 break-all text-[11px] text-muted">{email}</p>
          </div>
          {!guest && (
            <button
              type="button"
              onClick={() => openUserProfile()}
              className="mt-3 flex w-full items-center gap-2 text-[10px] font-extrabold uppercase tracking-[0.12em] text-ink hover:text-signal"
            >
              <Settings size={12} /> Manage account
              <ChevronRight size={12} className="ml-auto text-muted" />
            </button>
          )}
          <button
            type="button"
            onClick={() => (guest ? onExitGuest() : signOut())}
            className="mt-3 flex w-full items-center gap-2 text-[10px] font-extrabold uppercase tracking-[0.12em] text-ink hover:text-signal"
          >
            <LogOut size={12} /> Sign out
          </button>
        </div>
      )}
    </div>
  );
}

function NavButton({ active, onClick, label, icon: Icon }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={`flex grow basis-auto shrink-0 items-center justify-center gap-1.5 whitespace-nowrap border-2 border-ink px-3 py-2.5 text-[9px] font-extrabold uppercase tracking-[0.1em] transition lg:gap-2 lg:px-4 lg:text-[10px] lg:tracking-[0.12em] ${
        active ? 'bg-signal text-white shadow-hard-sm' : 'bg-white text-ink hover:bg-mist'
      }`}
    >
      <Icon size={15} strokeWidth={2.4} />
      {label}
    </button>
  );
}

function Studio({ getToken: studioGetToken, user, guest, onExitGuest }) {
  const [view, setView] = useState(() => {
    const hash = window.location.hash.replace('#', '');
    return TOOLS.some((tool) => tool.id === hash) ? hash : 'home';
  });
  const [usage, setUsage] = useState(null);
  // One dataset library and one selection shared by every tool. People pick
  // friendly names; the underlying id stays inside the app.
  const [datasets, setDatasets] = useState([]);
  const [activeDatasetId, setActiveDatasetId] = useState(EMPTY_DATASET_ID);
  const [handoff, setHandoff] = useState(null);
  const activeDatasetRef = useRef(EMPTY_DATASET_ID);

  const selectDataset = useCallback((id) => {
    activeDatasetRef.current = String(id || '');
    setActiveDatasetId(activeDatasetRef.current);
  }, []);

  const refreshLibrary = useCallback(async () => {
    try {
      const result = await adaption.datasets(studioGetToken);
      const list = Array.isArray(result) ? result : result?.data || result?.datasets || [];
      setDatasets(list);
      const current = activeDatasetRef.current;
      if (!current || !list.some((item) => datasetIdOf(item) === current)) {
        const fallback = list.find((item) => !isDatasetPendingStatus(item?.status)) || list[0];
        const id = datasetIdOf(fallback);
        if (id) selectDataset(id);
      }
      return list;
    } catch {
      return [];
    }
  }, [studioGetToken, selectDataset]);

  const handoffDataset = useCallback((id, name) => {
    if (!id) return;
    selectDataset(id);
    setHandoff({ id, name: name || 'Dataset', nonce: Date.now() });
  }, [selectDataset]);

  const refreshUsage = useCallback(async () => {
    try {
      setUsage(await adaption.usage(studioGetToken));
    } catch {
      setUsage(null);
    }
  }, [studioGetToken]);

  useEffect(() => {
    refreshUsage();
    window.addEventListener('daydream:usage', refreshUsage);
    return () => window.removeEventListener('daydream:usage', refreshUsage);
  }, [refreshUsage]);

  useEffect(() => { void refreshLibrary(); }, [refreshLibrary]);

  // The starter search index is published once; poll quietly until it is ready
  // so Agent stops gating file search without a manual Refresh click.
  useEffect(() => {
    if (!datasets.some((item) => item.demo && item.status === 'indexing')) return undefined;
    const timer = setInterval(() => { void refreshLibrary(); }, 5000);
    return () => clearInterval(timer);
  }, [datasets, refreshLibrary]);

  useEffect(() => {
    const onHash = () => {
      const hash = window.location.hash.replace('#', '');
      setView(TOOLS.some((tool) => tool.id === hash) ? hash : 'home');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = useCallback((id, options = {}) => {
    window.location.hash = id === 'home' ? '' : id;
    setView(id);
    // A handoff continues into the tool's output; jumping to the header first
    // fights the output scroll and leaves only a sliver of the result visible.
    if (!options.keepPosition) window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const active = TOOLS.find((tool) => tool.id === view);

  return (
    <div className="studio-shell min-h-screen bg-paper">
      <header className="bg-paper">
        <div className="mx-auto max-w-[1600px] px-4 pb-3 pt-4 lg:px-6">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-10">
              <button type="button" onClick={() => navigate('home')} className="text-left"><Logo /></button>
              <div>
                <div className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-[0.16em] text-muted">
                  <span>Studio</span><span className="text-ink">/</span><span className="text-ink">{active ? active.name : 'Workspace'}</span>
                </div>
                <UsageMeter usage={usage} />
              </div>
            </div>
            <AccountMenu user={user} guest={guest} onExitGuest={onExitGuest} />
          </div>
          <nav className="mt-3 flex flex-wrap gap-1.5" aria-label="Tools">
            <NavButton active={view === 'home'} onClick={() => navigate('home')} label="Workspace" icon={LayoutDashboard} />
            {TOOLS.map((tool) => (
              <NavButton key={tool.id} active={view === tool.id} onClick={() => navigate(tool.id)} label={tool.navLabel || tool.name} icon={tool.icon} />
            ))}
          </nav>
          <div className="mt-[5px] h-px bg-line" aria-hidden="true" />
        </div>
      </header>

      <main className="mx-auto max-w-[1024px] px-6 py-8">
        {view === 'home' && <Workspace onOpen={navigate} datasets={datasets} onHandoff={handoffDataset} />}
        {/* Keep every tool mounted so inputs, results and polls survive tab changes. */}
        <div className={view === 'agent' ? '' : 'hidden'}>
          <AgentTool
            getToken={studioGetToken}
            usage={usage}
            datasets={datasets}
            datasetId={activeDatasetId}
            onSelectDataset={selectDataset}
            handoff={handoff}
            onOpen={navigate}
          />
        </div>
        <div className={view === 'data' ? '' : 'hidden'}>
          <AdaptiveDataTool
            getToken={studioGetToken}
            usage={usage}
            datasets={datasets}
            setDatasets={setDatasets}
            refreshLibrary={refreshLibrary}
            selectedId={activeDatasetId}
            onSelectDataset={selectDataset}
            onHandoff={handoffDataset}
            onOpen={navigate}
          />
        </div>
        <div className={view === 'analyser' ? '' : 'hidden'}>
          <DataAnalyserTool
            getToken={studioGetToken}
            usage={usage}
            datasets={datasets}
            datasetId={activeDatasetId}
            onSelectDataset={selectDataset}
            refreshLibrary={refreshLibrary}
            handoff={handoff}
          />
        </div>
        <footer className="mt-10 border-t-2 border-line pt-4 text-[10px] leading-relaxed text-muted">
          Processed via Cloudflare, Clerk, and Adaption Labs. Only upload or ingest data you are authorised to share, and verify AI-generated outputs.{' '}
          <a href="/THIRD_PARTY_NOTICES.txt" target="_blank" rel="noreferrer" className="font-bold underline hover:text-ink">
            Third-party notices
          </a>
        </footer>
      </main>
    </div>
  );
}

function Workspace({ onOpen, datasets = [], onHandoff }) {
  const latest = datasets.find((item) => !isDatasetPendingStatus(item?.status)) || datasets[0];
  const latestId = datasetIdOf(latest);
  const latestName = datasetLabel(latest, datasets, 'Your latest dataset');

  return (
    <section>
      <div className="paper-panel p-5 sm:p-7">
        <p className="section-kicker">Workspace</p>
        <h1 className="mt-3 max-w-3xl text-3xl font-black uppercase leading-[1.05] tracking-tight sm:text-5xl">
          Your private{' '}
          <span className="inline-block border-2 border-ink bg-signal px-2 py-1 text-white shadow-hard-sm">AI studio.</span>
        </h1>
        <p className="mt-4 max-w-2xl text-sm leading-relaxed text-muted">
          One workflow, start to finish: create or upload a table, clean and expand it, then ask questions. Everything stays private and off search engines.
        </p>
      </div>

      <div className="paper-panel mt-4 p-5 sm:p-6">
        <p className="section-kicker mb-4">The workflow</p>
        <div className="grid gap-3 sm:grid-cols-3">
          {[
            ['Create or upload', 'Describe a table and let AI choose the columns, or import a public file.', 'data', 'Start creating'],
            ['Clean & expand', 'Preview and translate the same table without losing your columns.', 'data', 'Open datasets'],
            ['Ask questions', 'Pick a dataset and get suggested questions grounded in its real columns.', 'agent', 'Chat with data'],
          ].map(([title, copy, target, action]) => (
            <button
              key={title}
              type="button"
              onClick={() => onOpen(target)}
              className="flex flex-col items-start border-2 border-ink bg-white p-4 text-left shadow-hard-sm transition hover:bg-mist"
            >
              <span className="flex h-7 w-7 items-center justify-center border-2 border-ink bg-sun"><ChevronRight size={14} /></span>
              <span className="mt-3 text-[12px] font-black uppercase tracking-[0.08em]">{title}</span>
              <span className="mt-2 text-[11px] leading-relaxed text-muted">{copy}</span>
              <span className="mt-4 inline-flex items-center gap-1 text-[10px] font-extrabold uppercase tracking-[0.12em] text-signal">
                {action} <ChevronRight size={13} />
              </span>
            </button>
          ))}
        </div>
        {latestId && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t-2 border-line pt-4">
            <p className="text-[11px] leading-relaxed text-muted">
              {latest?.demo && <span className="tag mr-2">Starter dataset</span>}
              Continue with <span className="font-bold text-ink">{latestName}</span>.
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => { onHandoff(latestId, latestName); onOpen('analyser', { keepPosition: true }); }} className="btn btn-primary">Analyze this dataset</button>
            </div>
          </div>
        )}
      </div>

      <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
        <h2 className="section-kicker">Tools · {TOOLS.length}</h2>
        <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
          Click a card to open the tool
        </span>
      </div>

      <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {TOOLS.map((tool) => (
          <button
            key={tool.id}
            type="button"
            onClick={() => onOpen(tool.id)}
            className="paper-panel group flex flex-col p-4 text-left transition hover:-translate-y-1 hover:bg-mist"
          >
            <div className="flex justify-end">
              <ArrowUpRight size={16} className="transition group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
            </div>
            <tool.icon size={26} className="mt-7 text-signal" strokeWidth={2.2} />
            <h3 className="mt-4 text-lg font-black uppercase leading-none">{tool.name}</h3>
            <p className="mt-2 text-xs leading-relaxed text-muted">{tool.description}</p>
            <span className="mt-4 flex flex-wrap gap-1.5">
              {tool.tags.map((tag) => <span key={tag} className="tag">{tag}</span>)}
            </span>
            <span className="mt-5 inline-flex items-center gap-1 text-[10px] font-extrabold uppercase tracking-[0.12em]">
              Open tool <ChevronRight size={13} />
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function ToolHeader({ kicker, title, description, usage, tool }) {
  const limit = usage?.limit ?? 50;
  const used = usage?.counts?.[tool];
  const exhausted = typeof used === 'number' && used >= limit;
  return (
    <section>
      <p className="text-[10px] font-extrabold uppercase tracking-[0.18em] text-muted">{kicker}</p>
      <h1 className="mt-2.5 text-3xl font-black leading-none tracking-tight text-ink sm:text-[34px]">{title}</h1>
      <p className="mt-3.5 max-w-3xl text-[13px] leading-[1.65] text-muted">{description}</p>
      <p className={`mt-2 text-[10px] font-extrabold uppercase tracking-[0.12em] ${exhausted ? 'text-danger' : 'text-muted'}`}>
        {typeof used === 'number'
          ? `Global usage · ${used}/${limit} · tool runs shared across all accounts${exhausted ? ' · limit reached' : ''}`
          : `Global limit · ${limit} tool runs per tool · shared across all accounts`}
      </p>
    </section>
  );
}

function UsageMeter({ usage }) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="Global usage limits">
      <span className="text-[9px] font-extrabold uppercase tracking-[0.12em] text-muted">Global</span>
      {usage
        ? Object.entries(usage.tools || {}).map(([id, label]) => {
            const used = usage.counts?.[id] ?? 0;
            const full = used >= usage.limit;
            return (
              <span
                key={id}
                className={`border border-ink px-1.5 py-0.5 text-[9px] font-extrabold uppercase tracking-[0.08em] ${full ? 'bg-danger text-white' : 'bg-white text-ink'}`}
              >
                {label} {used}/{usage.limit}
              </span>
            );
          })
        : <span className="text-[9px] font-bold uppercase tracking-[0.08em] text-muted">Loading limits…</span>}
    </div>
  );
}

function RunResult({ result, error, busy, datasets = [] }) {
  const labelForId = (id) => nameForDataset(id, datasets, 'Dataset');
  if (busy) return <Notice><span className="inline-flex items-center gap-2"><Spinner /> Running…</span></Notice>;
  if (error) return <Notice tone="error">{redactDatasetIds(error, labelForId)}</Notice>;
  if (!result?.text) return null;
  return (
    <div className="space-y-3">
      {result.note && (
        <Notice tone={result.kind === 'ai' ? 'success' : 'error'}>
          {redactDatasetIds(result.note, labelForId)}
        </Notice>
      )}
      <div className="paper-panel p-4">
        <p className="section-kicker mb-2">Answer from all rows</p>
        <div className="markdown-body text-sm leading-relaxed"><ReactMarkdown remarkPlugins={[remarkGfm]}>{result.text}</ReactMarkdown></div>
        <p className="mt-4 border-t-2 border-line pt-3 text-[10px] font-bold uppercase tracking-[0.12em] text-muted">
          {result.kind === 'ai'
            ? `Studio answer from ${result.rowCount} loaded rows · verify important numbers`
            : `Local fallback from ${result.rowCount} loaded rows`}
        </p>
      </div>
    </div>
  );
}

/* -------------------------------- Agent ---------------------------------- */

function AgentTool({ getToken, usage, datasets = [], datasetId = '', onSelectDataset, handoff, onOpen }) {
  const [question, setQuestion] = useState(DEMO_AGENT_QUESTION);
  const [rows, setRows] = useState([]);
  const [profile, setProfile] = useState(null);
  const [suggestions, setSuggestions] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [agentOutputRef, revealAgentOutput] = useOutputReveal();

  // Load the full table once. Suggestions and answers both come from these
  // rows, so a question is never limited to a handful of search results.
  useEffect(() => {
    let active = true;
    setRows([]);
    setProfile(null);
    setSuggestions([]);
    if (!datasetId) return () => { active = false; };
    void (async () => {
      try {
        let nextRows = [];
        try {
          nextRows = extractRows(await adaption.dataset(datasetId, getToken));
        } catch {
          nextRows = [];
        }
        if (!nextRows.length) {
          const text = await downloadDataset(datasetId, getToken);
          nextRows = parseDataFile('dataset.csv', text);
        }
        if (!active) return;
        const summary = analyseRows(nextRows);
        setRows(nextRows);
        setProfile(summary);
        setSuggestions(suggestInsightQuestions(summary));
      } catch {
        if (active) {
          setRows([]);
          setProfile(null);
          setSuggestions([]);
        }
      }
    })();
    return () => { active = false; };
  }, [datasetId, getToken]);

  useEffect(() => {
    if (!handoff?.id) return;
    setQuestion(`What are the most important patterns in ${handoff.name}? Answer from every loaded row.`);
    revealAgentOutput();
  }, [handoff?.nonce, handoff?.id, handoff?.name, revealAgentOutput]);

  async function run() {
    if (!question.trim()) { setError('Write a question first.'); revealAgentOutput(); return; }
    if (!datasetId) { setError('Choose a dataset first.'); revealAgentOutput(); return; }
    if (!rows.length) { setError('The table is still loading. Try again in a moment.'); revealAgentOutput(); return; }
    setBusy(true);
    setError('');
    setResult(null);
    revealAgentOutput();
    try {
      const payload = await adaption.responses(
        buildAgentPrompt(rows, question.trim(), profile || analyseRows(rows)),
        getToken,
      );
      const rawText = String(extractAnswer(payload) || '').trim();
      if (!rawText || /no text/i.test(rawText)) throw new Error('The adaptation ai model returned no answer.');
      setResult({
        text: formatAgentAnswer(rawText),
        note: 'Answer written by the adaptation ai model from all loaded rows.',
        kind: 'ai',
        rowCount: rows.length,
      });
    } catch (err) {
      const fallback = answerFromRows(rows, question.trim(), profile || analyseRows(rows));
      setResult({
        text: formatAgentAnswer(fallback.text),
        note: `AI answer unavailable; used a local calculation instead. ${errorMessage(err)}`,
        kind: `local-${fallback.kind}`,
        rowCount: rows.length,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <ToolHeader kicker="Ask" title="Agent" description="Ask any custom question about the selected table. The adaptation ai model reads the full table, so a search snippet can never hide rows." usage={usage} tool="agent" />

      <div className="mt-7 grid gap-4 lg:grid-cols-[minmax(0,2.35fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <div className="paper-panel p-4 sm:p-5">
            <p className="section-kicker mb-3">Ask about your data</p>
            <Field label="Choose dataset" hint="Pick a friendly table name. The studio keeps the cloud reference for you.">
              <DatasetPicker
                datasets={datasets}
                value={datasetId}
                onChange={onSelectDataset}
                emptyLabel="Create or ingest a table in Adaptive Data first"
              />
            </Field>
            <div className="mt-4">
              <Field label="Question" hint="Pick a suggested question below or write your own.">
                <textarea className="field min-h-32 resize-y" value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Ask one clear question…" />
              </Field>
            </div>
            <button type="button" onClick={run} disabled={busy} className="btn btn-primary mt-5 w-full sm:w-auto">
              {busy ? <Spinner /> : <Play size={14} />} Run agent
            </button>
          </div>

          <div ref={agentOutputRef} className="min-h-24 scroll-mt-24" aria-live="polite">
            {handoff?.id === datasetId && !result && !error && !busy && (
              <Notice tone="info">Ready to chat with <span className="font-bold text-ink">{handoff.name}</span>. Your question is filled in — press Run agent when you’re ready.</Notice>
            )}
            <RunResult result={result} error={error} busy={busy} datasets={datasets} />
          </div>
        </div>

        <aside className="space-y-4">
          <div className="soft-panel p-4">
            <p className="section-kicker mb-2">Suggested questions</p>
            {suggestions.length ? (
              <div className="space-y-2">
                {suggestions.map((item) => (
                  <button
                    key={item}
                    type="button"
                    onClick={() => setQuestion(item)}
                    className="flex w-full items-start gap-2 border-2 border-line bg-white px-3 py-2 text-left text-[11px] leading-relaxed text-ink transition hover:border-ink hover:bg-mist"
                  >
                    <span className="mt-0.5 text-signal"><ChevronRight size={13} /></span>
                    <span>{item}</span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="text-[11px] leading-relaxed text-muted">
                {datasetId ? 'Reading the table shape…' : 'Suggestions appear once you choose a dataset.'}
              </p>
            )}
            {!datasets.length && (
              <button type="button" onClick={() => onOpen('data')} className="mt-3 inline-flex items-center gap-1 text-[10px] font-extrabold uppercase tracking-[0.12em] text-signal">
                Create data first <ChevronRight size={13} />
              </button>
            )}
          </div>
          <div className="soft-panel p-4">
            <p className="section-kicker mb-2">Before you run</p>
            <ul className="space-y-2 text-[11px] leading-relaxed text-muted">
              <li>• The question and dataset are prefilled for the demo; change either one.</li>
              <li>• Custom questions are sent with the full table, not a search snippet.</li>
              <li>• If the model is unavailable, a local calculation is shown instead.</li>
            </ul>
          </div>
          <div className="soft-panel p-4">
            <p className="section-kicker mb-2">Model</p>
            <p className="text-[11px] leading-relaxed text-muted">Fixed by the studio. There is nothing to configure here.</p>
          </div>
        </aside>
      </div>
    </section>
  );
}

/* ---------------------------- Adaptive Data ------------------------------ */

const DATA_TABS = [
  ['launch', 'Launch'],
  ['ingest', 'Ingest'],
  ['datasets', 'Datasets'],
  ['translate', 'Translate'],
];

// Some upstream actions create a dataset that the list endpoint
// omits until later. Keep those locally so every started run is visible.
function mergeDatasetLists(upstream, extras) {
  const byId = new Map();
  for (const item of extras || []) {
    const id = item?.dataset_id || item?.id;
    if (id) byId.set(id, item);
  }
  for (const item of upstream || []) {
    const id = item?.dataset_id || item?.id;
    if (id) byId.set(id, { ...byId.get(id), ...item });
  }
  return [...byId.values()].sort((a, b) =>
    String(b?.created_at || '').localeCompare(String(a?.created_at || '')),
  );
}

function AdaptiveDataTool({
  getToken,
  usage,
  datasets = [],
  setDatasets,
  refreshLibrary,
  selectedId: selectedIdProp = '',
  onSelectDataset,
  onHandoff,
  onOpen,
}) {
  const [tab, setTab] = useState('launch');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [datasetNotice, setDatasetNotice] = useState('');

  const [name, setName] = useState(DEMO_LAUNCH_NAME);
  const [prompt, setPrompt] = useState(DEMO_LAUNCH_PROMPT);
  // The AI chooses the schema by default. This field is only an optional override.
  const [columns, setColumns] = useState('');
  const [rows, setRows] = useState('100');
  const [ack, setAck] = useState(true);
  const [ingestUrl, setIngestUrl] = useState(DEMO_INGEST_URL);
  const [ingestName, setIngestName] = useState(DEMO_INGEST_NAME);
  const selectedId = selectedIdProp;
  const [datasetDetail, setDatasetDetail] = useState(null);
  const [actionParams, setActionParams] = useState({
    rows: '',
    language: 'hi',
  });
  const [previewRows, setPreviewRows] = useState([]);
  const [previewSummary, setPreviewSummary] = useState(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewSourceId, setPreviewSourceId] = useState('');
  const [datasetWatch, setDatasetWatch] = useState(null);
  const watchTimer = useRef(null);
  const activeWatchId = useRef(null);
  // Launch stays on its own button until the new dataset is ready.
  const pendingRun = useRef(null);
  const extraDatasetsRef = useRef([]);
  // The prefilled demo id may be deleted. Only pick a different owned dataset
  // until the user explicitly chooses one from the dropdown.
  const datasetChoiceTouched = useRef(false);
  const selectedIdRef = useRef(selectedIdProp);
  const selectDataset = (id) => {
    selectedIdRef.current = String(id || '');
    onSelectDataset?.(selectedIdRef.current);
  };
  const [dataOutputRef, revealDataOutput] = useOutputReveal();
  const [datasetDetailRef, revealDatasetDetail] = useOutputReveal();
  const [previewRef, revealPreview] = useOutputReveal();

  const stopWatching = () => {
    if (watchTimer.current) {
      clearInterval(watchTimer.current);
      watchTimer.current = null;
    }
    activeWatchId.current = null;
  };

  useEffect(() => () => stopWatching(), []);

  // Launch stays "loading" until normal polling confirms the new dataset is
  // ready. Other dataset watches never clear that spinner.
  const finishPendingRun = (id, message) => {
    if (pendingRun.current?.id !== id) return;
    const { readyNote } = pendingRun.current;
    pendingRun.current = null;
    setBusy('');
    setNote(message || readyNote || 'Ready. Your dataset is available below.');
    setTab('datasets');
  };

  const datasetStatusFor = (id) => {
    const listed = datasets.find((item) => (item?.dataset_id || item?.id) === id)?.status;
    // The list refreshes in the background. A terminal status there wins over
    // an older running status left in the details panel.
    if (listed && !isDatasetPendingStatus(listed)) return listed;
    if (datasetDetail?.dataset_id === id && datasetDetail.status) return datasetDetail.status;
    if (listed) return listed;
    return datasetWatch?.id === id ? datasetWatch.status : null;
  };

  const isDatasetPending = (id) => isDatasetPendingStatus(datasetStatusFor(id));
  const isGeneratedDataset = (item) =>
    Boolean(item?.generated || item?.source === 'studio-generated');

  // Adaptive Data reports progress in plain language; raw upstream JSON is
  // never shown in the browser.
  const showNote = (message) => {
    setNote(message || '');
    setError('');
    setDatasetNotice('');
  };
  const fail = (err) => { setError(errorMessage(err)); setNote(''); };

  const isMissingDatasetError = (err) =>
    err?.status === 404 && /dataset not found|not found in this workspace/i.test(errorMessage(err));

  // Invent and import are asynchronous upstream. Keep the UI honest by polling
  // the new dataset until rows are materialised instead of implying they exist.
  function watchDataset(id) {
    stopWatching();
    activeWatchId.current = id;
    setDatasetWatch({ id, status: 'pending', row_count: null, progress: null });
    let done = false;
    const poll = async () => {
      if (done || activeWatchId.current !== id) return;
      try {
        const detail = await adaption.dataset(id, getToken);
        if (activeWatchId.current !== id) return;
        if (id === selectedIdRef.current) setDatasetDetail(detail);
        updateKnownDataset(id, detail);
        setDatasetWatch({ id, status: detail.status, row_count: detail.row_count, progress: detail.progress });
        if (['succeeded', 'failed'].includes(detail.status)) {
          done = true;
          finishPendingRun(id, detail.status === 'succeeded'
            ? undefined
            : `Run finished with status: ${detail.status}. Check Status in Datasets.`);
          stopWatching();
          // Some upstream datasets stay row_count:null even after success. Load
          // the real CSV so rows, columns and charts appear without another click.
          if (detail.status === 'succeeded') {
            void visualizeDataset(id, false).then((profile) => {
              setDatasetWatch((prev) => prev?.id === id && !Number.isFinite(prev.row_count) && Number.isFinite(profile?.rowCount)
                ? { ...prev, row_count: profile.rowCount }
                : prev);
              // A finished run should land on the rows, not just leave the page
              // where the user clicked Start.
              if (profile) revealPreview();
              else revealDatasetDetail();
            }).catch(() => {
              revealDatasetDetail();
            });
          } else {
            revealDatasetDetail();
          }
          return;
        }
      } catch (err) {
        const stillActive = activeWatchId.current === id;
        done = true;
        finishPendingRun(id, 'Could not confirm readiness automatically. Check Status in Datasets.');
        stopWatching();
        revealDatasetDetail();
        if (stillActive && isMissingDatasetError(err)) void clearMissingDataset(id);
        return;
      }
    };
    void poll();
    if (!done && !watchTimer.current) watchTimer.current = setInterval(poll, 5000);
  }

  async function priceInvent() {
    if (!prompt.trim()) { setError('Write a dataset prompt first.'); revealDataOutput(); return; }
    setBusy('price'); setError('');
    revealDataOutput();
    try {
      const estimateRows = Math.min(MAX_LAUNCH_ROWS, Math.max(1, Math.floor(Number(rows) || 100)));
      const result = await adaption.invent({ name, dataset_prompt: prompt, rows: estimateRows, estimate: true }, getToken);
      showNote(`Indicative estimate: ${estimateCredits(result) ?? 'unknown'} credits. No rows were created.`);
    } catch (err) { fail(err); } finally { setBusy(''); }
  }

  async function startInvent() {
    if (!prompt.trim()) { setError('Write a dataset prompt first.'); revealDataOutput(); return; }
    if (!ack) { setError('Confirm the credit spend before starting.'); revealDataOutput(); return; }
    setBusy('start'); setError('');
    revealDataOutput();
    try {
      const result = await adaption.launch({ name, dataset_prompt: prompt, columns, rows: Number(rows) || 100 }, getToken);
      const id = result?.dataset_id || result?.id;
      const delivered = result?.delivered_rows ?? result?.row_count;
      const rowLabel = Number.isFinite(delivered) ? delivered : 'generated';
      const columnLabel = result?.columns?.length ? ` · ${result.columns.length} AI-named columns` : '';
      const sourceLabel = result?.schema_source === 'ai' ? 'AI chose the column names.' : 'Your column names were used.';
      const extras = [
        delivered > 20 ? 'Preview shows 20 rows; Export CSV includes all.' : '',
        result?.clamped ? 'Row count was capped at 100.' : '',
        result?.failed_batches ? `${result.failed_batches} batch(es) returned no rows.` : '',
      ].filter(Boolean).join(' ');
      const indexing = result?.status === 'indexing' || result?.file_search_ready === false;
      const readyMessage = id
        ? `Ready · ${rowLabel} rows${columnLabel}. ${sourceLabel} Columns and charts load automatically below.${extras ? ` ${extras}` : ''}`
        : 'Run finished, but no dataset was returned. Check Status in Datasets.';
      const loadingMessage = id && indexing
        ? `Launching · ${rowLabel} rows${columnLabel}. ${sourceLabel} The search index is finishing. You can use other tools while it finishes.${extras ? ` ${extras}` : ''}`
        : readyMessage;
      pendingRun.current = id && indexing ? { id, readyNote: readyMessage } : null;
      showNote(loadingMessage);
      if (id) {
        datasetChoiceTouched.current = true;
        selectDataset(id);
        rememberDataset({
          dataset_id: id,
          name: result?.name || name || 'Launched table',
          status: result?.status || 'succeeded',
          row_count: result?.row_count ?? delivered ?? null,
          created_at: new Date().toISOString(),
          generated: true,
          source: 'studio-generated',
          columns: result?.columns || [],
        });
        setDatasetDetail({ dataset_id: id, status: result?.status || 'succeeded', row_count: result?.row_count ?? null });
        watchDataset(id);
      }
      if (!pendingRun.current) {
        setTab('datasets');
        setBusy('');
      }
    } catch (err) {
      pendingRun.current = null;
      fail(err);
      setBusy('');
    }
  }

  async function startIngest() {
    if (!ingestUrl.trim()) { setError('Add a public source URL.'); revealDataOutput(); return; }
    setBusy('ingest'); setError('');
    revealDataOutput();
    try {
      const url = ingestUrl.trim();
      const result = await adaption.ingest({ url, name: ingestName.trim() }, getToken);
      const id = result?.dataset_id || result?.id;
      showNote(`Ingest started. This one becomes ready in seconds; you can use other tools while it runs and rows appear below when it succeeds.`);
      if (id) {
        datasetChoiceTouched.current = true;
        selectDataset(id);
        rememberDataset({
          dataset_id: id,
          name: ingestName.trim() || 'Imported table',
          status: 'running',
          created_at: new Date().toISOString(),
        });
        setDatasetDetail(null);
        watchDataset(id);
      }
      setTab('datasets');
    } catch (err) { fail(err); } finally { setBusy(''); }
  }

  // A stale prefilled id makes Inspect/Status look broken. Once the
  // owned list is known, silently switch to a real dataset unless the user has
  // deliberately chosen an id themselves.
  function autoSelectDataset(merged) {
    if (datasetChoiceTouched.current) return;
    const current = String(selectedIdRef.current || '').trim();
    if (current && merged.some((item) => (item?.dataset_id || item?.id) === current)) return;
    const fallback = merged.find((item) => !isDatasetPendingStatus(item?.status)) || merged[0];
    const id = fallback?.dataset_id || fallback?.id;
    if (!id || id === current) return;
    selectDataset(id);
    setDatasetDetail(null);
    setDatasetWatch(null);
    setPreviewRows([]);
    setPreviewSummary(null);
    setPreviewError('');
  }

  const loadDatasets = useCallback(async () => {
    // A background refresh while a run is pending must not clear its spinner.
    const background = Boolean(pendingRun.current);
    if (!background) setBusy('list');
    setError('');
    try {
      const result = await adaption.datasets(getToken);
      const list = Array.isArray(result) ? result : result?.data || result?.datasets || [];
      const listedIds = new Set(list.map((item) => item?.dataset_id || item?.id).filter(Boolean));
      extraDatasetsRef.current = extraDatasetsRef.current.filter((item) => !listedIds.has(item.dataset_id || item.id));
      const merged = mergeDatasetLists(list, extraDatasetsRef.current);
      setDatasets(merged);
      autoSelectDataset(merged);
    } catch (err) { fail(err); } finally { if (!background) setBusy(''); }
  }, [getToken]);

  // Background refresh: Translate finishes upstream,
  // so the owned list must update without a manual Refresh click. This one is
  // quiet — it must not disable the action buttons while it runs.
  const refreshDatasets = useCallback(async () => {
    try {
      const result = await adaption.datasets(getToken);
      const list = Array.isArray(result) ? result : result?.data || result?.datasets || [];
      const listedIds = new Set(list.map((item) => item?.dataset_id || item?.id).filter(Boolean));
      extraDatasetsRef.current = extraDatasetsRef.current.filter((item) => !listedIds.has(item.dataset_id || item.id));
      // Action-created datasets can stay absent from the list until they finish.
      // Poll those directly so their status and rows still update in the UI.
      const pendingExtras = extraDatasetsRef.current.filter((item) => isDatasetPendingStatus(item.status));
      if (pendingExtras.length) {
        const updates = await Promise.all(pendingExtras.map(async (item) => {
          const id = item.dataset_id || item.id;
          try {
            const detail = await adaption.dataset(id, getToken);
            const record = Array.isArray(detail) ? detail[0] : detail;
            return record?.dataset_id === id ? { id, detail: record } : null;
          } catch {
            return null;
          }
        }));
        for (const update of updates) {
          if (!update) continue;
          extraDatasetsRef.current = extraDatasetsRef.current.map((item) =>
            (item.dataset_id || item.id) === update.id ? { ...item, ...update.detail } : item,
          );
        }
      }
      const merged = mergeDatasetLists(list, extraDatasetsRef.current);
      setDatasets(merged);
      autoSelectDataset(merged);
      setDatasetDetail((prev) => {
        if (!prev?.dataset_id) return prev;
        const current = merged.find((item) => (item?.dataset_id || item?.id) === prev.dataset_id);
        return current?.status && current.status !== prev.status
          ? { ...prev, status: current.status, row_count: current.row_count ?? prev.row_count }
          : prev;
      });
    } catch {
      // A transient list failure must not break the visible selection.
    }
  }, [getToken]);

  // Upstream 404s are a stale local id, not a reason to leave the user staring
  // at an old panel. Refresh the owned list and explain what happened.
  async function clearMissingDataset(id) {
    stopWatching();
    extraDatasetsRef.current = extraDatasetsRef.current.filter((item) => (item.dataset_id || item.id) !== id);
    if (!id || selectedId === id) {
      datasetChoiceTouched.current = false;
      selectDataset('');
      setDatasetDetail(null);
      setDatasetWatch(null);
      setPreviewRows([]);
      setPreviewSummary(null);
      setPreviewError('');
    }
    setNote('');
    await loadDatasets();
    setDatasetNotice('That dataset is no longer in this workspace. The dataset list has been refreshed.');
  }

  function handleDatasetError(err, id) {
    if (isMissingDatasetError(err)) {
      void clearMissingDataset(id);
      return true;
    }
    fail(err);
    return false;
  }

  // Switching datasets must not leave the previous one's detail, watcher or
  // preview behind — that stale state used to keep Visualize disabled.
  function chooseDataset(id) {
    const target = String(id || '');
    datasetChoiceTouched.current = true;
    // Selecting the dataset we are already watching must not cancel its poll.
    if (datasetWatch?.id !== target) stopWatching();
    selectDataset(target);
    setDatasetDetail(null);
    setDatasetWatch(null);
    setPreviewRows([]);
    setPreviewSummary(null);
    setPreviewError('');
    setDatasetNotice('');
  }

  function rememberDataset(item) {
    const id = item?.dataset_id || item?.id;
    if (!id) return;
    if (!extraDatasetsRef.current.some((existing) => (existing.dataset_id || existing.id) === id)) {
      extraDatasetsRef.current = [...extraDatasetsRef.current, item];
    }
    setDatasets((prev) => mergeDatasetLists(prev, extraDatasetsRef.current));
  }

  function updateKnownDataset(id, patch) {
    let changed = false;
    extraDatasetsRef.current = extraDatasetsRef.current.map((item) => {
      if ((item.dataset_id || item.id) !== id) return item;
      changed = true;
      return { ...item, ...patch };
    });
    setDatasets((prev) => prev.map((item) => ((item.dataset_id || item.id) === id ? { ...item, ...patch } : item)));
    return changed;
  }

  useEffect(() => { if (tab === 'datasets') loadDatasets(); }, [tab, loadDatasets]);

  useEffect(() => {
    if (tab !== 'datasets') return;
    if (!datasets.some((item) => isDatasetPendingStatus(item?.status))) return;
    const timer = setInterval(refreshDatasets, 5000);
    return () => clearInterval(timer);
  }, [tab, datasets, refreshDatasets]);

  async function inspect(kind) {
    if (!selectedId.trim()) { setError('Choose a dataset first.'); revealDataOutput(); return; }
    setBusy(kind); setError('');
    revealDatasetDetail();
    try {
      let result;
      if (kind === 'status') {
        // Status alone is a thin object. Combine it with the full cloud record
        // so the panel shows the complete, readable state instead of raw JSON.
        const [detail, status] = await Promise.all([
          adaption.dataset(selectedId, getToken),
          adaption.status(selectedId, getToken),
        ]);
        result = {
          ...(detail || {}),
          ...(status || {}),
          dataset_id: detail?.dataset_id || status?.dataset_id || selectedId,
        };
      } else {
        result = await adaption.dataset(selectedId, getToken);
      }
      setDatasetDetail(result);
      setError('');
      setDatasetNotice('');
      setNote(`${kind === 'status' ? 'Status' : 'Inspection'} ready. Full details are shown above.`);
    } catch (err) { handleDatasetError(err, selectedId); } finally { setBusy(''); }
  }

  async function download(id = selectedId) {
    const target = String(id || selectedId || '').trim();
    if (!target) { setError('Choose a dataset first.'); revealDataOutput(); return; }
    setBusy('download'); setError('');
    revealDataOutput();
    try {
      const text = await downloadDataset(target, getToken);
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${nameForDataset(target, datasets).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-|-$/g, '') || 'dataset'}.csv`;
      anchor.click();
      URL.revokeObjectURL(url);
      setNote(`Downloaded ${nameForDataset(target, datasets)}.`);
    } catch (err) { handleDatasetError(err, target); } finally { setBusy(''); }
  }

  async function makeStarterCopy() {
    if (!selectedId.trim()) { setError('Choose the starter dataset first.'); revealDataOutput(); return; }
    setBusy('copy'); setError('');
    revealDataOutput();
    try {
      const copy = await adaption.copyDataset(selectedId, getToken);
      const id = copy?.dataset_id || copy?.id;
      if (!id) throw new Error('The starter copy could not be created.');
      const alreadySaved = datasets.some((item) => datasetIdOf(item) === id);
      rememberDataset(copy);
      datasetChoiceTouched.current = true;
      chooseDataset(id);
      showNote(alreadySaved
        ? 'Opened your existing starter copy. Later edits reuse the same table; the shared original is unchanged.'
        : 'Downloaded your private starter copy once. Later edits reuse the same table; the shared original is unchanged.');
    } catch (err) { fail(err); } finally { setBusy(''); }
  }

  async function visualizeDataset(id = selectedId, reveal = true) {
    const target = String(id || selectedId || '').trim();
    if (!target) { setError('Choose a dataset first.'); revealDataOutput(); return null; }
    if (reveal) revealPreview();
    setPreviewSourceId(target);
    setPreviewBusy(true);
    setPreviewError('');
    setPreviewSummary(null);
    setPreviewRows([]);
    try {
      const text = await downloadDataset(target, getToken);
      const parsed = parseDataFile(`${target}.csv`, text);
      const profile = analyseRows(parsed);
      setPreviewRows(parsed);
      setPreviewSummary(profile);
      setNote(`Preview ready: ${profile.rowCount} rows · ${profile.columnCount} columns.`);
      setError('');
      return profile;
    } catch (err) {
      if (isMissingDatasetError(err)) {
        void clearMissingDataset(target);
        return null;
      }
      setPreviewError(errorMessage(err));
      return null;
    } finally {
      setPreviewBusy(false);
    }
  }

  function exportPreview() {
    if (!previewRows.length) return;
    const csv = rowsToCsv(previewRows, previewSummary?.columns?.map((column) => column.name));
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${nameForDataset(previewSourceId || selectedId, datasets).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-|-$/g, '') || 'dataset'}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
    setNote('Excel-ready CSV exported through the browser.');
  }

  async function runAction(action) {
    if (!selectedId.trim()) { setError('Choose a dataset first.'); revealDataOutput(); return; }
    if (action === 'translate' && !resolvedLanguage) {
      setError('Enter a language name or ISO code, e.g. Hindi or hi.');
      revealDataOutput();
      return;
    }
    const sourceName = nameForDataset(selectedId, datasets, 'Dataset');
    const languageLabel = actionParams.language.trim() || resolvedLanguage || '';
    setBusy(action); setError('');
    revealDataOutput();
    showNote(`Translating ${sourceName} into ${languageLabel}. Rows and columns stay the same; the finished table opens below.`);
    try {
      const result = await adaption.datasetAction(selectedId, action, { language: resolvedLanguage }, getToken);
      const newId = result?.dataset_id || result?.id;
      const copyNote = selectedDataset?.demo ? ' A private copy was saved in your workspace first.' : '';
      showNote(`Translated ${sourceName} into ${languageLabel}.${copyNote} Rows and columns are unchanged.`);
      if (newId) {
        datasetChoiceTouched.current = true;
        selectDataset(newId);
        rememberDataset({
          dataset_id: newId,
          name: result?.name || `${sourceName} (translated)`,
          status: result?.status || 'succeeded',
          row_count: result?.row_count ?? null,
          created_at: new Date().toISOString(),
          generated: true,
          source: 'studio-translated',
          kind: 'translated',
          source_dataset_id: selectedId,
          columns: result?.columns || [],
          file_search_ready: result?.file_search_ready ?? false,
        });
        setDatasetDetail({
          dataset_id: newId,
          status: result?.status || 'succeeded',
          row_count: result?.row_count ?? null,
          file_search_ready: result?.file_search_ready ?? false,
        });
        setTab('datasets');
        watchDataset(newId);
      }
      setBusy('');
    } catch (err) {
      handleDatasetError(err, selectedId);
      setBusy('');
    }
  }

  const selectedDataset = datasets.find((item) => (item?.dataset_id || item?.id) === selectedId)
    || (datasetDetail?.dataset_id === selectedId ? datasetDetail : null);
  const selectedGenerated = isGeneratedDataset(selectedDataset);
  const selectedStarter = Boolean(selectedDataset?.demo);
  const selectedPending = isDatasetPending(selectedId);
  const resolvedLanguage = normalizeLanguageCode(actionParams.language);

  return (
    <section>
      <ToolHeader kicker="Data" title="Adaptive Data" description="Invent a dataset, preview rows and charts, export an Excel-ready CSV, then translate it. Price runs before starting them." usage={usage} tool="data" />

      <div className="mt-6 flex flex-wrap gap-2">
        {DATA_TABS.map(([id, label]) => (
          <button key={id} type="button" onClick={() => { setTab(id); setError(''); setNote(''); setDatasetNotice(''); }} className={`rounded-none border-2 border-ink px-3 py-2 text-[10px] font-extrabold uppercase tracking-[0.12em] transition ${tab === id ? 'bg-signal text-white shadow-hard-sm' : 'bg-white text-ink hover:bg-mist'}`}>
            {label}
          </button>
        ))}
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <div className="paper-panel p-4 sm:p-5">
          {tab === 'launch' && (
            <>
              <p className="section-kicker mb-3">Launch · generate ready rows</p>
              <p className="mb-4 text-[11px] leading-relaxed text-muted">Describe the table you want. The AI chooses the column names and writes real rows; you only set a name and a row count. Up to 100 rows, with the first 20 shown in the preview and all rows in the CSV export.</p>
              <div className="mb-4 flex flex-wrap gap-2">
                {WORKFLOW_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    title={preset.description}
                    onClick={() => { setName(preset.name); setPrompt(preset.prompt); setRows(String(preset.rows)); setColumns(''); }}
                    className="border-2 border-ink bg-white px-3 py-1.5 text-[10px] font-extrabold uppercase tracking-[0.1em] hover:bg-mist"
                  >
                    {preset.name}
                  </button>
                ))}
              </div>
              <Field label="Name" hint="A friendly name you will see in every dataset picker."><input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Toy sales, Q3" /></Field>
              <div className="mt-4"><Field label="Dataset prompt"><textarea className="field min-h-28 resize-y" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe the rows you want to invent." /></Field></div>
              <details className="mt-4 border-2 border-line bg-white px-3 py-2">
                <summary className="cursor-pointer text-[10px] font-extrabold uppercase tracking-[0.12em] text-muted">Optional: choose column names yourself</summary>
                <p className="mt-2 text-[10px] leading-snug text-muted">Leave blank and the AI will name up to 24 columns from the prompt.</p>
                <input className="field mt-2 mono" value={columns} onChange={(e) => setColumns(e.target.value)} placeholder="AI chooses automatically" />
              </details>
              <div className="mt-4 max-w-xs"><Field label="Rows" hint="Defaults to 100, up to 100."><input className="field" type="number" min="1" max={MAX_LAUNCH_ROWS} value={rows} onChange={(e) => setRows(e.target.value)} placeholder="100" /></Field></div>
              <label className="mt-4 flex items-start gap-2 text-[11px] leading-relaxed">
                <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5 h-4 w-4 accent-signal" />
                <span>I understand that starting this run spends studio credits.</span>
              </label>
              <div className="mt-5 flex flex-wrap gap-2">
                <button type="button" onClick={priceInvent} disabled={!!busy} className="btn">{busy === 'price' ? <Spinner /> : <CircleDollarSign size={14} />} Indicative price</button>
                <button type="button" onClick={startInvent} disabled={!!busy} className="btn btn-primary">{busy === 'start' ? <Spinner /> : <Play size={14} />} Start run</button>
              </div>
            </>
          )}

          {tab === 'ingest' && (
            <>
              <p className="section-kicker mb-3">Ingest · public URL</p>
              <Field label="Source URL" hint="Hugging Face, Kaggle, Google Sheets, or a public object URL ending in .csv, .json, .jsonl or .parquet."><input className="field" value={ingestUrl} onChange={(e) => setIngestUrl(e.target.value)} placeholder="https://…" /></Field>
              <div className="mt-4"><Field label="Dataset name" hint="Optional for URL imports."><input className="field" value={ingestName} onChange={(e) => setIngestName(e.target.value)} /></Field></div>
              <button type="button" onClick={startIngest} disabled={!!busy} className="btn btn-primary mt-5">{busy === 'ingest' ? <Spinner /> : <Play size={14} />} Start ingest</button>
            </>
          )}

          {tab === 'datasets' && (
            <>
              <div className="flex items-center justify-between gap-3">
                <p className="section-kicker">Your datasets</p>
                <button type="button" onClick={loadDatasets} disabled={!!busy} className="btn !px-2 !py-1.5"><RefreshCw size={12} /> Refresh</button>
              </div>
              <div className="mt-3 grid max-h-64 gap-2 overflow-auto">
                {datasets.length === 0 && <p className="text-[11px] text-muted">No datasets yet. Launch or ingest one above.</p>}
                {datasets.map((item, index) => {
                  const id = datasetIdOf(item) || `dataset-${index}`;
                  return (
                    <button key={id} type="button" onClick={() => chooseDataset(id)} className={`rounded-none border-2 px-3 py-2 text-left ${selectedId === id ? 'border-signal bg-mist' : 'border-line bg-white hover:border-ink'}`}>
                      <span className="block text-[11px] font-bold">{datasetLabel(item, datasets, 'Dataset')}</span>
                      <span className="mt-0.5 block text-[9px] font-extrabold uppercase tracking-[0.1em] text-muted">
                        {item.demo ? 'Starter · edits save as your copy' : item.status || 'ready'}
                      </span>
                    </button>
                  );
                })}
              </div>
              {(datasets.some((item) => (item?.dataset_id || item?.id) === selectedId) || datasetWatch?.id === selectedId || datasetDetail?.dataset_id === selectedId) && (() => {
                const status = datasetStatusFor(selectedId);
                const listed = datasets.find((item) => (item?.dataset_id || item?.id) === selectedId);
                const detailRows = datasetDetail?.dataset_id === selectedId ? datasetDetail.row_count : null;
                const rowCount = Number.isFinite(detailRows)
                  ? detailRows
                  : Number.isFinite(listed?.row_count)
                    ? listed.row_count
                    : datasetWatch?.id === selectedId ? datasetWatch.row_count : null;
                const progress = datasetWatch?.id === selectedId ? datasetWatch.progress : null;
                const pct = Number.isFinite(progress?.percent)
                  ? progress.percent
                  : Number.isFinite(progress?.processed_rows) && Number.isFinite(progress?.total_rows) && progress.total_rows > 0
                    ? (progress.processed_rows / progress.total_rows) * 100
                    : null;
                return (
                  <div className="mt-3 rounded-none border-2 border-line bg-mist p-3">
                    <p className="section-kicker mb-1">Dataset status · {status || 'pending'}</p>
                    <p className="text-[11px] leading-relaxed text-muted">
                      {status === 'succeeded'
                        ? Number.isFinite(rowCount)
                          ? `Ready · ${rowCount} rows. Rows, columns and charts are loaded below.`
                          : 'Ready. The row table below is loaded from the finished table.'
                        : status === 'failed'
                          ? 'Generation failed. Check Inspect for the error.'
                          : status === 'indexing'
                            ? 'Indexing · the search index is finishing. Loading stays active until it is ready.'
                            : Number.isFinite(progress?.processed_rows)
                            ? `Generating · ${progress.processed_rows}${Number.isFinite(progress.total_rows) ? ` / ${progress.total_rows}` : ''} rows written. This panel updates automatically.`
                            : 'Waiting for the table to finish. This panel updates automatically.'}
                    </p>
                    {pct !== null && (
                      <div className="mt-2 h-1.5 w-full bg-line">
                        <div className="h-1.5 bg-signal" style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
                      </div>
                    )}
                  </div>
                );
              })()}
              {selectedStarter && (
                <div className="mt-3 rounded-none border-2 border-line bg-mist p-3">
                  <p className="section-kicker mb-1">Starter dataset</p>
                  <p className="text-[11px] leading-relaxed text-muted">This is the shared original. Download your own copy once; every later edit reuses it, so nobody changes the starter for anyone else.</p>
                  <button type="button" onClick={makeStarterCopy} disabled={!!busy} className="btn mt-3">{busy === 'copy' ? <Spinner /> : <Play size={14} />} Download your copy</button>
                </div>
              )}
              {!isDatasetPending(selectedId) && selectedId && (
                <div className="mt-3 flex flex-wrap gap-2 border-t-2 border-line pt-3">
                  <button
                    type="button"
                    onClick={() => { onHandoff?.(selectedId, nameForDataset(selectedId, datasets)); onOpen?.('analyser', { keepPosition: true }); }}
                    className="btn btn-primary"
                  >
                    <ChartNoAxesCombined size={14} /> Analyze this dataset
                  </button>
                </div>
              )}
              {(error || previewError) && (
                <div className="mt-3"><Notice tone="error">{error || previewError}</Notice></div>
              )}
              <div className="mt-4"><Field label="Dataset"><DatasetPicker datasets={datasets} value={selectedId} onChange={chooseDataset} /></Field></div>
              {selectedGenerated && (
                <div className="mt-3 rounded-none border-2 border-line bg-white p-3 text-[11px] leading-relaxed text-muted">
                  This table is ready in the cloud. Visualize and Download show every original column, and the same selection works in Agent and every dataset action.
                </div>
              )}
              <div className="mt-4 flex flex-wrap gap-2">
                <button type="button" onClick={() => inspect('get')} disabled={!!busy} className="btn">Inspect</button>
                <button type="button" onClick={() => inspect('status')} disabled={!!busy} className="btn">Status</button>
                <button type="button" onClick={() => visualizeDataset()} disabled={!!busy || previewBusy || isDatasetPending(selectedId)} className="btn">{previewBusy ? <Spinner /> : <ChartNoAxesCombined size={14} />} Visualize</button>
                <button type="button" onClick={download} disabled={!!busy || isDatasetPending(selectedId)} className="btn btn-primary">{busy === 'download' ? <Spinner /> : <Download size={14} />} Download</button>
              </div>
            </>
          )}

          {tab === 'translate' && (
            <>
              <p className="section-kicker mb-3">Translate · target language</p>
              <Field label="Dataset" hint="Choose from the tables in your workspace."><DatasetPicker datasets={datasets} value={selectedId} onChange={chooseDataset} /></Field>
              {selectedGenerated && (
                <div className="mt-3"><Notice tone="info">Translate rewrites the text in a copy of this table with the same rows and columns.</Notice></div>
              )}
              {selectedStarter && (
                <div className="mt-3"><Notice tone="info">Your edits are saved as your own copy. The shared starter never changes.</Notice></div>
              )}
              {selectedPending && (
                <div className="mt-3"><Notice tone="info">This dataset is still preparing. Wait until its status is ready before starting Translate.</Notice></div>
              )}
              <div className="mt-3"><Notice tone="info">Translate rewrites every text cell in the same rows and columns; no extra rows are added. It applies the selected language.</Notice></div>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <Field label="Language" hint={actionParams.language.trim() ? (resolvedLanguage ? `Applying ${resolvedLanguage}` : 'Not a recognised language') : 'Name or ISO 639-1 code, e.g. Hindi or hi.'}><input className="field" value={actionParams.language} onChange={(e) => setActionParams({ ...actionParams, language: e.target.value })} placeholder="Hindi or hi" /></Field>
                <p className="text-[11px] leading-relaxed text-muted">Every text cell is translated in place; the row and column count stays the same.</p>
              </div>
              <div className="mt-5 flex flex-wrap gap-2">
                <button type="button" onClick={() => runAction('translate')} disabled={!!busy || selectedPending} className="btn btn-primary">{busy === 'translate' ? <Spinner /> : <Play size={14} />} Start translate</button>
              </div>
            </>
          )}
        </div>

        <aside className="space-y-4">
          <div className="soft-panel p-4">
            <p className="section-kicker mb-2">Run order</p>
            <ol className="space-y-2 text-[11px] leading-relaxed text-muted">
              <li>1. Create or upload a table. Price a generation before starting it.</li>
              <li>2. Clean or expand it, then open the ready table below.</li>
              <li>3. Hand the same table to the Analyser or Agent with one click.</li>
            </ol>
          </div>
          <div className="soft-panel p-4">
            <p className="section-kicker mb-2">Where data lives</p>
            <p className="text-[11px] leading-relaxed text-muted">Every table stays in your private cloud workspace. Visualize, Download, Translate, the Analyser and Agent all work on the same selection; nothing is stored on this device.</p>
          </div>
          <div ref={datasetDetailRef} className="soft-panel min-h-24 scroll-mt-24 p-4" aria-live="polite">
            <p className="section-kicker mb-2">Dataset details</p>
            <DatasetDetails detail={datasetDetail} datasets={datasets} />
          </div>
        </aside>
      </div>

      <div ref={previewRef} className="min-h-24 scroll-mt-24" aria-live="polite">
        {previewBusy && <div className="mt-4"><Notice><span className="inline-flex items-center gap-2"><Spinner /> Loading preview…</span></Notice></div>}
        {previewSummary && (
          <div className="paper-panel mt-4 p-4 sm:p-5">
            <p className="section-kicker mb-4">Dataset visualization</p>
            <DatasetPreview rows={previewRows} summary={previewSummary} sourceName={nameForDataset(previewSourceId || selectedId, datasets)} onExport={exportPreview} />
          </div>
        )}
        {previewError && <div className="mt-4"><Notice tone="error">{previewError}</Notice></div>}
      </div>

      <div ref={dataOutputRef} className="mt-4 min-h-24 scroll-mt-24 space-y-3" aria-live="polite">
        {(note || error || datasetNotice) && <p className="section-kicker">Output</p>}
        {note && <Notice tone="success">{note}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
        {datasetNotice && <Notice tone="error">{datasetNotice}</Notice>}
      </div>
    </section>
  );
}

/* ------------------------------ Data Analyser ----------------------------- */

function DataAnalyserTool({ getToken, usage, datasets = [], datasetId: selectedDatasetId = '', onSelectDataset, refreshLibrary, handoff }) {
  const [source, setSource] = useState('dataset');
  const datasetId = selectedDatasetId;
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState(null);
  const [report, setReport] = useState(null);
  const [chartType, setChartType] = useState('Bar');
  const [chartColumn, setChartColumn] = useState('');
  const [chartX, setChartX] = useState('');
  const [chartY, setChartY] = useState('');
  const [chartLimit, setChartLimit] = useState('12');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [analysisOutputRef, revealAnalysisOutput] = useOutputReveal();

  useEffect(() => {
    if (handoff?.id && handoff.id !== datasetId) onSelectDataset?.(handoff.id);
  }, [handoff?.nonce, handoff?.id, datasetId, onSelectDataset]);

  useEffect(() => {
    if (!handoff?.id) return;
    setSource('dataset');
    revealAnalysisOutput();
    void loadDatasetRows(handoff.id);
  }, [handoff?.nonce, handoff?.id, revealAnalysisOutput]);

  function clearStaleDataset(err) {
    const message = errorMessage(err);
    if (err?.status !== 404 || !/dataset not found|not found in this workspace/i.test(message)) return false;
    onSelectDataset?.('');
    setRows([]);
    setSummary(null);
    setReport(null);
    setError('That table is no longer in this workspace. Choose another one.');
    return true;
  }

  function acceptRows(nextRows, name) {
    revealAnalysisOutput();
    const profile = analyseRows(nextRows);
    setRows(nextRows);
    setSummary(profile);
    setReport(buildEvaluation(profile));
    setFileName(name);
    setError('');
    const allColumns = profile.columns.map((column) => column.name);
    const numericColumns = profile.numericColumns.map((column) => column.name);
    setChartType('Bar');
    setChartColumn(allColumns.find((column) => !numericColumns.includes(column)) || allColumns[0] || '');
    setChartX(numericColumns[0] || '');
    setChartY(numericColumns[1] || numericColumns[0] || '');
    setChartLimit('12');
  }

  async function loadDatasetRows(targetId = datasetId) {
    const target = String(targetId || '').trim();
    if (!target) {
      setError('Choose a dataset first.');
      revealAnalysisOutput();
      return;
    }
    setBusy('rows');
    setError('');
    try {
      const payload = await adaption.dataset(target, getToken);
      let nextRows = extractRows(payload);
      if (!nextRows.length) {
        const download = await downloadDataset(target, getToken);
        nextRows = parseDataFile('dataset.csv', download);
      }
      acceptRows(nextRows, nameForDataset(target, datasets, payload));
    } catch (err) {
      if (!clearStaleDataset(err)) setError(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  async function loadFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy('file');
    setError('');
    try {
      const contents = await file.text();
      acceptRows(parseDataFile(file.name, contents), file.name);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      event.target.value = '';
      setBusy('');
    }
  }

  function downloadReport() {
    if (!summary) return;
    const readout = buildReadout(summary);
    const reportText = [
      'DAYDREAM AI STUDIO — DATA ANALYSIS REPORT',
      `Source: ${fileName || 'dataset'}`,
      `Rows: ${summary.rowCount} · Columns: ${summary.columnCount}`,
      '',
      'READOUT',
      readout.headline,
      ...readout.findings.map((line) => `- ${line}`),
      ...(readout.risks.length ? ['', 'QUALITY RISKS', ...readout.risks.map((line) => `- ${line}`)] : []),
      ...(readout.nextSteps.length ? ['', 'NEXT STEPS', ...readout.nextSteps.map((line) => `- ${line}`)] : []),
      '',
      'EVALUATION',
      `Score: ${report?.score ?? '—'} · Grade: ${report?.grade ?? '—'}`,
      ...(report?.headline ? [report.headline] : []),
      ...(report?.highlights || []).map((line) => `- ${line}`),
      '',
      'COMPUTED SIGNALS',
      ...buildInsights(summary).map((line) => `- ${line}`),
      '',
      'COLUMNS',
      ...summary.columns.map(
        (column) => `- ${column.name}: ${column.type}, ${column.filled} filled, ${column.unique} distinct`,
      ),
    ].join('\n');
    const url = URL.createObjectURL(new Blob([reportText], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'daydream-analysis-report.txt';
    link.click();
    URL.revokeObjectURL(url);
  }

  const columnNames = summary?.columns.map((column) => column.name) || [];
  const numericNames = summary?.numericColumns.map((column) => column.name) || [];
  const insights = summary ? buildInsights(summary) : [];
  const readout = summary ? buildReadout(summary) : null;
  const kind = chartType.toLowerCase();
  const chartReady = summary && chartType && (kind === 'scatter' ? chartX && chartY : chartColumn);
  const chartSpec = chartReady
    ? chartSeries(rows, summary, {
        type: kind,
        column: chartColumn,
        x: chartX,
        y: chartY,
        limit: Number(chartLimit) || 12,
      })
    : null;

  function chooseChartType(next) {
    setChartType(next);
  }

  return (
    <section>
      <ToolHeader
        kicker="Analysis"
        title="Data Analyser"
        description="Profile rows from an Adaption dataset or a CSV/JSON file, then get a readout with segment leaders, relationships, trends and outliers."
        usage={usage}
        tool="analyser"
      />

      <div className="mt-7 grid gap-4 lg:grid-cols-[minmax(0,2.35fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <div className="paper-panel p-5">
            <p className="section-kicker mb-3">Data source</p>
            <div className="flex flex-wrap gap-1.5 border-b-2 border-line pb-3">
              {['file', 'dataset'].map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => { setSource(option); setError(''); }}
                  className={`border-2 border-ink px-3 py-2 text-[10px] font-extrabold uppercase tracking-[0.12em] ${
                    source === option ? 'bg-signal text-white shadow-hard-sm' : 'bg-white text-ink hover:bg-mist'
                  }`}
                >
                  {option === 'file' ? 'CSV / JSON file' : 'Studio dataset'}
                </button>
              ))}
            </div>

            {source === 'file' ? (
              <div className="mt-4">
                <label className="label" htmlFor="analyser-file">Choose a file</label>
                <input
                  id="analyser-file"
                  type="file"
                  accept=".csv,.json,.txt,text/csv,application/json"
                  onChange={loadFile}
                  disabled={!!busy}
                  className="field file:mr-3 file:border-2 file:border-ink file:bg-white file:px-3 file:py-1 file:text-[10px] file:font-extrabold file:uppercase"
                />
                <p className="mt-1.5 text-[10px] leading-snug text-muted">
                  CSV with a header row, or JSON containing an array of objects or a rows/data field. Profiled instantly in your browser; the readout appears with the profile.
                </p>
              </div>
            ) : (
              <div className="mt-4">
                <div className="mb-3"><Notice tone="info">For an external dataset, ingest it first in Adaptive Data → Ingest: Hugging Face, Kaggle, Google Sheets, or a public object URL ending in .csv, .json, .jsonl or .parquet. Then choose it from the list below.</Notice></div>
                <Field label="Dataset" hint="Choose by name. The studio keeps the cloud reference for you.">
                  <DatasetPicker
                    datasets={datasets}
                    value={datasetId}
                    onChange={(id) => { onSelectDataset?.(id); setReport(null); }}
                    emptyLabel="Create or ingest a table in Adaptive Data first"
                  />
                </Field>
                <div className="mt-3">
                  <button type="button" onClick={() => loadDatasetRows()} disabled={!!busy} className="btn btn-primary">
                    {busy === 'rows' ? <Spinner /> : <Play size={14} />} Run evaluation
                  </button>
                  <p className="mt-1.5 text-[10px] leading-snug text-muted">Loads the selected table and computes the readout, signals and quality checks in the browser.</p>
                </div>
              </div>
            )}

            {summary && (
              <div className="mt-4 border-t-2 border-line pt-3">
                <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">Readout is ready with the profile below.</span>
              </div>
            )}

            {error && <div className="mt-4"><Notice tone="error">{error}</Notice></div>}
          </div>

          <div ref={analysisOutputRef} className="mt-4 min-h-24 scroll-mt-24 space-y-4" aria-live="polite">
            {(summary || report) && <p className="section-kicker">Output</p>}
            {summary && (
            <>
              <div className="paper-panel p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="section-kicker">Profile summary</p>
                    <p className="mt-1 text-[11px] text-muted">Source: <span className="mono font-bold text-ink">{fileName}</span></p>
                  </div>
                  <button type="button" onClick={downloadReport} className="btn"><Download size={13} /> Download report</button>
                </div>
                <div className="mt-4 grid gap-3 sm:grid-cols-4">
                  {[
                    ['Rows', summary.rowCount],
                    ['Columns', summary.columnCount],
                    ['Numeric', summary.numericColumns.length],
                    ['Duplicates', summary.duplicateRows],
                  ].map(([label, value]) => (
                    <div key={label} className="border-2 border-ink bg-white p-3 shadow-hard-sm">
                      <p className="text-[9px] font-extrabold uppercase tracking-[0.14em] text-muted">{label}</p>
                      <p className="mt-1 text-2xl font-black text-ink">{value}</p>
                    </div>
                  ))}
                </div>
                <div className="mt-5 border-t-2 border-line pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="section-kicker">Readout</p>
                    <span className="text-[9px] font-bold uppercase tracking-[0.12em] text-muted">Ready</span>
                  </div>
                  {readout && (
                    <div className="mt-3 space-y-4">
                      <p className="border-l-4 border-signal bg-mist p-3 text-[13px] font-semibold leading-relaxed text-ink">
                        {readout.headline}
                      </p>
                      <InsightList title="Findings" items={readout.findings} />
                      {readout.risks.length > 0 && (
                        <InsightList title="Quality risks" items={readout.risks} accent="bg-sun" />
                      )}
                      <InsightList title="Next steps" items={readout.nextSteps} accent="bg-ink" />
                    </div>
                  )}
                </div>

                <div className="mt-5 border-t-2 border-line pt-4">
                  <p className="section-kicker mb-3">Signals</p>
                  <ul className="space-y-2">
                    {insights.map((insight, index) => (
                      <li key={`${insight}-${index}`} className="flex gap-3 text-[12px] leading-relaxed text-ink">
                        <span className="mt-1.5 h-2 w-2 shrink-0 bg-signal" />
                        <span>{insight}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              <div className="paper-panel p-5">
                <p className="section-kicker mb-4">Chart builder</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Picker label="Chart type" value={chartType} options={['Bar', 'Line', 'Pie', 'Histogram', 'Scatter']} onChange={chooseChartType} />
                  {kind === 'scatter' ? (
                    <>
                      <Picker label="X column" value={chartX} options={numericNames} onChange={setChartX} placeholder="numeric column" />
                      <Picker label="Y column" value={chartY} options={numericNames} onChange={setChartY} placeholder="numeric column" />
                    </>
                  ) : kind === 'line' || kind === 'histogram' ? (
                    <Picker label="Column" value={chartColumn} options={numericNames} onChange={setChartColumn} placeholder="numeric column" />
                  ) : (
                    <>
                      <Picker label="Column" value={chartColumn} options={columnNames} onChange={setChartColumn} />
                      <Picker label="Max groups" value={chartLimit} options={['5', '8', '12', '20']} onChange={setChartLimit} />
                    </>
                  )}
                </div>
                <div className="mt-4 border-2 border-line bg-white p-3">
                  <Chart spec={chartSpec} />
                </div>
              </div>
            </>
          )}

          {report && (
            <div className="paper-panel p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="section-kicker">Evaluation</p>
                <span className="text-[9px] font-bold uppercase tracking-[0.12em] text-muted">From loaded rows</span>
              </div>
              <p className="mt-3 border-l-4 border-signal bg-mist p-3 text-[12px] font-semibold leading-relaxed text-ink">
                {report.headline}
              </p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <div className="border-2 border-ink bg-signal p-3 text-white shadow-hard-sm">
                  <p className="text-[9px] font-extrabold uppercase tracking-[0.14em]">Quality score</p>
                  <p className="mt-1 text-2xl font-black">{report.score ?? '—'}</p>
                </div>
                <div className="border-2 border-ink bg-white p-3 shadow-hard-sm">
                  <p className="text-[9px] font-extrabold uppercase tracking-[0.14em]">Grade</p>
                  <p className="mt-1 text-2xl font-black text-ink">{report.grade ?? '—'}</p>
                </div>
              </div>
              <div className="mt-5 border-t-2 border-line pt-4">
                <p className="section-kicker mb-3">Checks</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(report.checks || []).map((check) => (
                    <div key={check.label} className="border-2 border-line bg-white p-3">
                      <div className="flex items-baseline justify-between gap-2">
                        <p className="text-[10px] font-extrabold uppercase tracking-[0.12em] text-muted">{check.label}</p>
                        <p className="mono text-[12px] font-bold text-ink">{check.value}</p>
                      </div>
                      <p className="mt-1 text-[11px] leading-snug text-muted">{check.detail}</p>
                    </div>
                  ))}
                </div>
              </div>
              {report.highlights?.length > 0 && (
                <div className="mt-5 border-t-2 border-line pt-4">
                  <p className="section-kicker mb-3">Computed signals</p>
                  <ul className="space-y-2">
                    {report.highlights.map((line, index) => (
                      <li key={`${line}-${index}`} className="flex gap-3 text-[12px] leading-relaxed text-ink">
                        <span className="mt-1.5 h-2 w-2 shrink-0 bg-signal" />
                        <span>{line}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {report.warnings?.length > 0 && (
                <div className="mt-5 border-t-2 border-line pt-4">
                  <p className="section-kicker mb-3">Quality risks</p>
                  <ul className="space-y-1.5 text-[11px] leading-relaxed text-muted">
                    {report.warnings.map((line, index) => <li key={`${line}-${index}`}>• {line}</li>)}
                  </ul>
                </div>
              )}
              <p className="mt-4 text-[10px] leading-snug text-muted">Calculated from the loaded rows in your browser.</p>
            </div>
          )}
          </div>
        </div>

        <aside className="paper-panel p-4 lg:mt-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="section-kicker">Datasets on this account</p>
            <button type="button" onClick={() => refreshLibrary?.()} disabled={!!busy} className="link-button"><RefreshCw size={12} /> Refresh</button>
          </div>
          <div className="mt-3 space-y-2">
            {datasets.length === 0 && !error && (
              <p className="text-[11px] leading-relaxed text-muted">No datasets yet. Upload a file, or start one in Adaptive Data.</p>
            )}
            {datasets.slice(0, 8).map((dataset, index) => {
              const id = datasetIdOf(dataset) || `dataset-${index}`;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => { onSelectDataset?.(id); setSource('dataset'); setReport(null); }}
                  className="flex w-full items-center justify-between gap-2 rounded-none border-2 border-line bg-white px-3 py-2 text-left hover:border-ink hover:bg-mist"
                >
                  <span className="truncate text-[11px] font-bold text-ink">{datasetLabel(dataset, datasets, 'Dataset')}</span>
                  <ChevronRight size={13} />
                </button>
              );
            })}
          </div>
          <div className="mt-5 border-t-2 border-line pt-4">
            <p className="section-kicker mb-2">What it reads</p>
            <ul className="space-y-2 text-[11px] leading-relaxed text-muted">
              <li>• Rows from a CSV/JSON file or a studio dataset.</li>
              <li>• Column types, gaps, ranges and duplicate rows.</li>
              <li>• A readout with leaders, gaps and next steps.</li>
              <li>• Bar, line, pie, histogram and scatter charts.</li>
              <li>• Local quality evaluation from the same rows as the readout.</li>
            </ul>
          </div>
        </aside>
      </div>
    </section>
  );
}

/* --------------------------------- App ----------------------------------- */

export default function App() {
  const { isLoaded, isSignedIn, getToken, signOut } = useAuth();
  const { user } = useUser();
  const [guestMode, setGuestMode] = useState(() => Boolean(storedGuestToken()));
  const [guestStarting, setGuestStarting] = useState(false);
  const [guestError, setGuestError] = useState('');

  const clerkGetToken = useCallback(createStudioTokenGetter(getToken, signOut), [getToken, signOut]);
  const guestGetToken = useCallback(createGuestTokenGetter(), []);

  const exitGuest = useCallback(() => {
    clearGuestToken();
    setGuestMode(false);
    setGuestError('');
  }, []);

  const startGuest = useCallback(async () => {
    setGuestStarting(true);
    setGuestError('');
    try {
      const session = await adaption.guestSession();
      if (!session?.token) throw new Error('Guest session was not created.');
      saveGuestToken(session.token);
      setGuestMode(true);
    } catch (error) {
      setGuestError(error?.message || 'Could not start the guest session. Try again.');
    } finally {
      setGuestStarting(false);
    }
  }, []);

  useEffect(() => {
    const onExpired = () => {
      setGuestMode(false);
      setGuestError(GUEST_EXPIRED_MESSAGE);
    };
    window.addEventListener(GUEST_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(GUEST_EXPIRED_EVENT, onExpired);
  }, []);

  if (!isLoaded && !guestMode) {
    return (
      <div className="studio-shell flex min-h-screen items-center justify-center">
        <span className="flex items-center gap-2 text-[11px] font-extrabold uppercase tracking-[0.14em]"><Spinner /> Loading studio…</span>
      </div>
    );
  }

  if (isSignedIn) {
    return <Studio getToken={clerkGetToken} user={user} guest={false} />;
  }
  if (guestMode) {
    return <Studio getToken={guestGetToken} user={null} guest onExitGuest={exitGuest} />;
  }
  return <AuthScreen onGuest={startGuest} starting={guestStarting} error={guestError} />;
}
