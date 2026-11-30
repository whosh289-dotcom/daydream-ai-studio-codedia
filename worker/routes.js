export const ADAPTION_BASE = 'https://api.prod.adaptionlabs.ai/api/v1';
export const ADAPTION_DEFAULT_MODEL = 'qwen3.5-397b';

/** Map a studio API path to the Adaption REST path. */
export function mapStudioPath(pathname) {
  const clean = String(pathname || '').replace(/^\/+/, '');
  let path = clean.startsWith('api/') ? clean.slice(4) : clean;
  if (path.startsWith('adaption/')) path = path.slice(9);
  return path;
}

export function buildUpstreamUrl(requestUrl, mappedPath) {
  const url = new URL(requestUrl);
  return `${ADAPTION_BASE}/${mappedPath}${url.search}`;
}

/** Publishable keys embed the Frontend API host: base64("<host>$"). */
export function issuerFromPublishableKey(key) {
  try {
    const encoded = String(key || '').replace(/^pk_(test|live)_/, '');
    const decoded = atob(encoded).replace(/\$$/, '');
    if (!decoded || !decoded.includes('.')) return null;
    return `https://${decoded}`;
  } catch {
    return null;
  }
}

export function parseAllowedOrigins(value) {
  return String(value || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function extractDatasetId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return payload.dataset_id || payload.id || payload.dataset?.dataset_id || payload.dataset?.id || null;
}

export function isDatasetScopedPath(mappedPath) {
  // /datasets/:id/... and /datasets/:id — but not /datasets or /datasets/invent...
  const match = mappedPath.match(/^datasets\/([^/]+)(?:\/(.*))?$/);
  if (!match) return null;
  const id = match[1];
  const reserved = ['invent', 'launch', 'ingest', 'upload', 'combine'];
  if (reserved.includes(id)) return null;
  return { id, action: match[2] || 'get' };
}

export function isDatasetListPath(mappedPath) {
  return mappedPath === 'datasets';
}

export function isCreationPath(method, mappedPath) {
  const upper = String(method || 'GET').toUpperCase();
  return (
    (upper === 'POST' && mappedPath === 'datasets') ||
    (upper === 'POST' && mappedPath === 'datasets/invent')
  );
}

export function filterByIds(payload, ids) {
  const owned = new Set(ids);
  const keep = (item) => owned.has(item?.dataset_id || item?.id);
  if (Array.isArray(payload)) return payload.filter(keep);
  if (!payload || typeof payload !== 'object') return payload;
  for (const key of ['data', 'datasets', 'runs', 'items']) {
    if (!Array.isArray(payload[key])) continue;
    const filtered = payload[key].filter(keep);
    const result = { ...payload, [key]: filtered };
    for (const countKey of ['total_count', 'total', 'count']) {
      if (countKey in payload) result[countKey] = filtered.length;
    }
    return result;
  }
  return payload;
}

const SEARCH_MODES = ['vector', 'lexical', 'hybrid'];
const SESSION_MODES = ['persistent', 'ephemeral'];

/** Parse an Agent request once so the Worker can enforce policy before forwarding. */
export function parseResponsesBody(raw) {
  let body = raw;
  if (typeof raw === 'string') {
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return null;
    }
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

/** Reject malformed tools instead of letting them bypass ownership checks. */
export function responsesBodyError(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Invalid responses request body.';
  if (body.input === undefined || body.input === null) return 'Add a question before running the agent.';
  if (body.tools !== undefined && !Array.isArray(body.tools)) return 'tools must be an array.';
  if (body.tool_choice !== undefined && !validToolChoice(body.tool_choice)) return 'Invalid tool_choice.';
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    if (!tool || typeof tool !== 'object') return 'Invalid tool.';
    if (tool.type === 'code_execution') {
      if (tool.session_mode !== undefined && !SESSION_MODES.includes(tool.session_mode)) return 'Invalid code_execution.session_mode.';
      continue;
    }
    if (tool.type !== 'file_search') return 'Unsupported tool type.';
    if (!Array.isArray(tool.dataset_ids) || tool.dataset_ids.length < 1 || tool.dataset_ids.length > 32 ||
      tool.dataset_ids.some((id) => typeof id !== 'string' && typeof id !== 'number')) {
      return 'file_search.dataset_ids must contain 1 to 32 dataset ids.';
    }
    if (tool.search_mode !== undefined && !SEARCH_MODES.includes(tool.search_mode)) return 'Invalid file_search.search_mode.';
  }
  return '';
}

function validToolChoice(value) {
  if (value === 'auto' || value === 'none') return true;
  return Boolean(
    value && typeof value === 'object' && value.type === 'function' &&
    ['file_search', 'code_execution'].includes(value.name),
  );
}

function normalizeTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((tool) => tool?.type === 'file_search' || tool?.type === 'code_execution')
    .map((tool) => {
      if (tool.type === 'file_search') {
        return {
          type: 'file_search',
          dataset_ids: tool.dataset_ids.map((id) => String(id)).filter(Boolean),
          search_mode: SEARCH_MODES.includes(tool.search_mode) ? tool.search_mode : 'hybrid',
        };
      }
      const clean = { type: 'code_execution' };
      if (tool.session_id) clean.session_id = String(tool.session_id).slice(0, 120);
      if (SESSION_MODES.includes(tool.session_mode)) clean.session_mode = tool.session_mode;
      return clean;
    });
}

/** The browser never picks a model, store flag, or prior response id. */
export function sanitizeResponsesBody(body) {
  const clean = { ...body };
  delete clean.previous_response_id;
  clean.model = ADAPTION_DEFAULT_MODEL;
  // Kept on so the Worker can continue a stored response without re-running
  // file search. The id never leaves the Worker.
  clean.store = true;
  clean.background = false;
  const requestedTokens = Number(body.max_output_tokens);
  clean.max_output_tokens = Number.isInteger(requestedTokens) && requestedTokens > 0
    ? Math.min(requestedTokens, 8192)
    : 8192;
  clean.max_tool_calls = 8;
  clean.tool_choice = validToolChoice(clean.tool_choice) ? clean.tool_choice : 'auto';
  clean.tools = normalizeTools(clean.tools);
  if (typeof clean.instructions !== 'string' || !clean.instructions.trim()) {
    clean.instructions =
      'Use tools only when they are needed. After a few tool calls, stop searching and write a final text answer from the evidence you collected.';
  }
  return clean;
}

export function fileSearchDatasetIds(body) {
  if (!Array.isArray(body?.tools)) return [];
  return body.tools.flatMap((tool) =>
    tool?.type === 'file_search' && Array.isArray(tool.dataset_ids)
      ? tool.dataset_ids.map((id) => String(id)).filter(Boolean)
      : [],
  );
}

/** Keep Adaption response ids on the server; the browser only sees the answer. */
export function redactResponseIds(value) {
  if (typeof value === 'string') return value.startsWith('resp_') ? '[redacted]' : value;
  if (Array.isArray(value)) return value.map(redactResponseIds);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => key !== 'previous_response_id' && !(key === 'id' && typeof item === 'string' && item.startsWith('resp_')))
      .map(([key, item]) => [key, redactResponseIds(item)]),
  );
}

function validCount(value) {
  return Number.isInteger(value) && value >= 0 && value <= 100000;
}

function hasValue(value) {
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '';
}

/** Validate dataset actions before a shared quota is spent or upstream is called. */
export function datasetActionBodyError(action, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Invalid action request body.';
  if (action === 'adapt') {
    const mapping = body.column_mapping;
    if (body.estimate !== true && (!mapping || typeof mapping !== 'object' || Array.isArray(mapping))) {
      return 'Add a column mapping before adapting.';
    }
    if (mapping && typeof mapping === 'object') {
      if (hasValue(mapping.chat) && ['prompt', 'completion', 'context', 'image', 'universal_prompt'].some((key) => hasValue(mapping[key]))) {
        return 'Chat mapping cannot be combined with prompt, completion, context, image or universal_prompt.';
      }
      if (hasValue(mapping.universal_prompt) && !hasValue(mapping.context) && !hasValue(mapping.image)) {
        return 'Universal prompt mapping needs context or image columns.';
      }
      for (const key of ['prompt', 'completion', 'reasoning_trace', 'chosen', 'rejected', 'image']) {
        if (key in mapping && mapping[key] !== null && typeof mapping[key] !== 'string') {
          return `${key} must be a column name.`;
        }
      }
    }
    const jobs = body.job_specification;
    if (jobs && typeof jobs === 'object' && 'max_rows' in jobs && !validCount(jobs.max_rows)) {
      return 'job_specification.max_rows must be an integer from 0 to 100000.';
    }
    return '';
  }
  return '';
}


