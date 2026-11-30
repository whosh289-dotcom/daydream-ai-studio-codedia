/**
 * Single client for the credentialed API Worker. The Worker holds the Clerk
 * secret and one studio-owned Adaption key; the browser only sends a short-lived
 * Clerk session token or a Worker-signed guest token and never handles a credential.
 */
export async function apiFetch(path, { method = 'GET', body, auth = true, timeout = 90000 } = {}, getToken) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && getToken) {
    const token = await getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  let response;
  try {
    response = await fetch(`/api/${path.replace(/^\/+/, '')}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('The request timed out. Try again.');
    throw new Error('Could not reach the studio API.');
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text;
  }

  const metered = method !== 'GET' &&
    /^(adaption\/responses|adaption\/datasets(?:\/.*)?)$/.test(path) &&
    !/\/copy$/.test(path);
  if (metered && typeof window !== 'undefined') window.dispatchEvent(new Event('daydream:usage'));

  if (!response.ok) {
    const error = new Error(apiErrorMessage(payload, response.status));
    error.status = response.status;
    error.payload = payload;
    throw error;
  }

  return payload;
}

export const adaption = {
  /** A private, isolated guest scope signed by the Worker, with no credential in the browser. */
  guestSession: () => apiFetch('guest-session', { method: 'POST', auth: false }, null),
  usage: (getToken) => apiFetch('usage', {}, getToken),
  responses: (body, getToken) => apiFetch('adaption/responses', { method: 'POST', body }, getToken),

  datasets: (getToken) => apiFetch('adaption/datasets', {}, getToken),
  dataset: (id, getToken) => apiFetch(`adaption/datasets/${encodeURIComponent(id)}`, {}, getToken),
  status: (id, getToken) => apiFetch(`adaption/datasets/${encodeURIComponent(id)}/status`, {}, getToken),

  createDataset: (body, getToken) => apiFetch('adaption/datasets', { method: 'POST', body }, getToken),
  ingest: (body, getToken) =>
    apiFetch('adaption/datasets/ingest', { method: 'POST', body, timeout: 180000 }, getToken),
  invent: (body, getToken) => apiFetch('adaption/datasets/invent', { method: 'POST', body }, getToken),
  /** Worker-side generation: returns a cloud dataset with rows already materialised. */
  launch: (body, getToken) =>
    apiFetch('adaption/datasets/launch', { method: 'POST', body, timeout: 240000 }, getToken),
  datasetAction: (id, action, body, getToken) =>
    apiFetch(`adaption/datasets/${encodeURIComponent(id)}/${action}`, { method: 'POST', body, timeout: 240000 }, getToken),
  /** Copy-on-write: edits to the starter are saved as a private workspace table. */
  copyDataset: (id, getToken) =>
    apiFetch(`adaption/datasets/${encodeURIComponent(id)}/copy`, { method: 'POST', body: {} }, getToken),

};

/** Download an authenticated dataset file as text. */
export async function downloadDataset(id, getToken) {
  const token = await getToken();
  const response = await fetch(`/api/adaption/datasets/${encodeURIComponent(id)}/download`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) {
    let message = `Download failed (${response.status}).`;
    try {
      const body = await response.json();
      message = body?.error || body?.message || message;
    } catch {
      // Keep the status-based message.
    }
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return response.text();
}

export function splitIds(value) {
  return String(value || '')
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function estimateCredits(payload) {
  const keys = [
    'estimated_credits',
    'estimatedCredits',
    'estimatedCreditsConsumed',
    'estimated_credits_consumed',
  ];
  for (const key of keys) {
    if (payload?.[key] !== undefined && payload?.[key] !== null) return payload[key];
  }
  return payload?.estimate?.credits ?? null;
}

export function extractAnswer(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.output_text === 'string') return payload.output_text;
  const chunks = [];
  for (const item of payload.output || []) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (typeof part?.text === 'string') chunks.push(part.text);
    }
  }
  if (chunks.length) return chunks.join('\n\n');
  if (typeof payload.choices?.[0]?.message?.content === 'string') return payload.choices[0].message.content;
  return 'The model returned no text.';
}

export function extractToolTrace(payload) {
  if (!payload || !Array.isArray(payload.output)) return [];
  return payload.output
    .filter((item) => item && item.type !== 'message' && item.type !== 'reasoning')
    .map((item) => ({
      type: item.type || 'tool_call',
      label: item.server_label || item.name || item.tool_name || '',
      detail: item.query || item.code || item.input || item.arguments || item.error || null,
    }));
}

export function apiErrorMessage(payload, status) {
  const body = payload && typeof payload === 'object' ? payload : null;
  const upstream = body?.error;
  const message =
    (typeof upstream === 'string' ? upstream : upstream?.message) ||
    body?.message ||
    `Request failed (${status}).`;
  return String(message);
}

export function errorMessage(error) {
  if (error?.status === 503) {
    return 'The studio service is not configured yet. Try again later.';
  }
  const message = String(error?.message || '');
  if (error?.status === 409 || /conflict/i.test(message)) {
    return 'That action conflicts with the dataset’s current state. Wait for any running job to finish, refresh the dataset, then try again.';
  }
  if (/no run has started/i.test(message)) {
    return 'This dataset has no downloadable rows yet. Ingest a public file or start an adaptation run first.';
  }
  return message || 'Something went wrong.';
}
