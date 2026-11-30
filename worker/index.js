import { verifyToken } from '@clerk/backend';
import { askForJson } from './assistant.js';
import {
  demoDatasetDetail,
  demoDatasetDownload,
  ensureDemoDataset,
  forkDemoDataset,
  publicDemoCopy,
  readDemoId,
  refreshDemoIndex,
} from './demoDataset.js';
import { createGuestToken, GUEST_PREFIX, guestSigningSecret, verifyGuestToken } from './guestAuth.js';
import { readAdaptionKey } from './key.js';
import { upstreamFetch } from './upstream.js';
import { ingestDataset } from './ingest.js';
import { askWithRetry, launchDataset } from './launch.js';
import {
  createGeneratedDataset,
  deleteGeneratedDataset,
  generatedDatasetDetail,
  listGeneratedDatasets,
  readGeneratedDataset,
  readGeneratedDatasetCsv,
  updateGeneratedDataset,
} from './generatedDatasets.js';
import { deleteRawDataset } from './rawDataset.js';
import {
  downloadDatasetCsv,
  parseCsv,
  publishCleanTranslation,
  stringifyCsv,
  translateRowsInPlace,
} from './translatedDatasets.js';
import {
  buildContinuationBody,
  buildFinalizeBody,
  mergeFinalizedPayload,
  needsFinalAnswer,
  toolEvidence,
  userTextFromResponsesBody,
} from './responses.js';
import { readGlobalUsage, releaseGlobalUsage, resetGlobalUsage, reserveGlobalUsage, usageToolForRequest } from './usage.js';
import { normalizeCountryCode, normalizeLanguageCode } from '../src/lib/languageCodes.js';

export { GlobalUsageLimiter } from './usage.js';
import {
  ADAPTION_BASE,
  buildUpstreamUrl,
  datasetActionBodyError,
  extractDatasetId,
  fileSearchDatasetIds,
  filterByIds,
  isCreationPath,
  isDatasetListPath,
  isDatasetScopedPath,
  issuerFromPublishableKey,
  mapStudioPath,
  parseAllowedOrigins,
  parseResponsesBody,
  redactResponseIds,
  responsesBodyError,
  sanitizeResponsesBody,
} from './routes.js';

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const ALLOWED_DATASET_ACTIONS = new Set(['get', 'status', 'download', 'copy', 'adapt', 'translate']);
const SECURITY_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet, noimageindex',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  NEL: '{"max_age": 0}',
  'Report-To': '{}',
  'x-zero-retention': 'enforced',
};

function corsHeaders(request, env) {
  const origin = request?.headers?.get('Origin') || '';
  const allowed = parseAllowedOrigins(env?.ALLOWED_ORIGINS);
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    Vary: 'Origin',
  };
}

function sameSecret(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Reservations are attached to the request so failed requests give quota back. */
const usageReservations = new WeakMap();

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extra },
  });
}

/** Verify the Clerk or Worker-signed guest token on every studio request. */
async function authenticate(request, env) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return { ok: false, status: 401, error: 'Sign in to use the studio.' };

  if (token.startsWith(GUEST_PREFIX)) {
    const guestUserId = await verifyGuestToken(token, guestSigningSecret(env));
    return guestUserId
      ? { ok: true, userId: guestUserId }
      : { ok: false, status: 401, error: 'Guest session expired. Continue as guest again.' };
  }

  if (!env.CLERK_SECRET_KEY) return { ok: false, status: 503, error: 'Clerk is not configured on the API Worker.' };

  const options = { secretKey: env.CLERK_SECRET_KEY };
  const issuer = issuerFromPublishableKey(env.CLERK_PUBLISHABLE_KEY);
  if (issuer) options.issuer = issuer;
  const origins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  if (origins.length) options.authorizedParties = origins;

  try {
    const result = await verifyToken(token, options);
    const claims = result?.data || result;
    if (result?.errors?.length || !claims?.sub) {
      return { ok: false, status: 401, error: 'Session token could not be verified.' };
    }
    return { ok: true, userId: claims.sub };
  } catch {
    return { ok: false, status: 401, error: 'Session token could not be verified.' };
  }
}

async function readOwnedIds(env, userId, kind) {
  if (!env.STUDIO_KV) return null;
  try {
    const raw = await env.STUDIO_KV.get(`user:${userId}:${kind}`);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

async function addOwnedId(env, userId, kind, id) {
  if (!env.STUDIO_KV || !id) return;
  const ids = (await readOwnedIds(env, userId, kind)) || [];
  if (!ids.includes(id)) {
    ids.push(id);
    await env.STUDIO_KV.put(`user:${userId}:${kind}`, JSON.stringify(ids));
  }
}

async function removeOwnedId(env, userId, kind, id) {
  if (!env.STUDIO_KV || !id) return;
  const key = `user:${userId}:${kind}`;
  const ids = (await readOwnedIds(env, userId, kind)) || [];
  const kept = ids.filter((item) => item !== id);
  if (kept.length === ids.length) return;
  if (kept.length) await env.STUDIO_KV.put(key, JSON.stringify(kept));
  else await env.STUDIO_KV.delete(key);
}

/** Let normal UI polling finish a cloud search index. */
async function refreshGeneratedMeta(env, auth, meta, apiKey) {
  if (!meta || meta.file_search_ready) return meta;
  const status = String(meta.status || '').toLowerCase();
  // Translate returns finished rows with the search index still finishing, so
  // a succeeded table can also have a pending file-search flag.
  const rowsPending = ['indexing', 'pending', 'running'].includes(status);
  if (!rowsPending && status !== 'succeeded') return meta;

  const id = meta.dataset_id || meta.id;
  const searchId = meta.search_dataset_id || id;
  const endpoint = `${ADAPTION_BASE}/datasets/${encodeURIComponent(searchId)}/retrieval-index`;

  try {
    const response = await upstreamFetch(endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    const text = await response.text();
    const payload = text ? JSON.parse(text) : null;
    if (!response.ok || !payload) return meta;
    const upstreamStatus = String(payload.status || payload.index?.status || '').toLowerCase();
    const rows = Number(payload.row_count ?? meta.row_count) || 0;

    if (['succeeded', 'ready', 'completed'].includes(upstreamStatus)) {
      return await updateGeneratedDataset(env, id, auth.userId, {
        status: 'succeeded',
        file_search_ready: true,
        row_count: rows,
        progress: payload.progress || { percent: 100, processed_rows: rows, total_rows: rows },
      }) || meta;
    }
    if (['failed', 'error'].includes(upstreamStatus) && rowsPending) {
      return await updateGeneratedDataset(env, id, auth.userId, {
        status: 'failed',
        error_data: {
          message: payload.error_data?.message || payload.error || payload.message ||
            'The cloud search index failed to build.',
        },
      }) || meta;
    }
  } catch {
    // Keep the polling status unchanged if the upstream job is still starting.
  }
  return meta;
}

async function generatedDatasetRoute(request, env, auth, datasetScope, meta, apiKey) {
  const id = datasetScope.id;
  const method = String(request.method || 'GET').toUpperCase();
  meta = (await refreshGeneratedMeta(env, auth, meta, apiKey)) || meta;

  if (method === 'GET' && datasetScope.action === 'get') {
    return json(generatedDatasetDetail(meta));
  }
  if (method === 'GET' && datasetScope.action === 'status') {
    if (['indexing', 'pending', 'running'].includes(String(meta.status || '').toLowerCase())) {
      return json({ dataset_id: id, status: meta.status, row_count: meta.row_count, progress: meta.progress, error_data: meta.error_data || null });
    }
    try {
      const response = await upstreamFetch(`${ADAPTION_BASE}/datasets/${encodeURIComponent(id)}/status`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      });
      const text = await response.text();
      let payload;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
      if (response.ok && payload?.status) return json(payload);
    } catch {
      // Fall back to the cloud record's own status if Adaption is unavailable.
    }
    return json({ dataset_id: id, status: meta.status, row_count: meta.row_count, progress: meta.progress, error_data: meta.error_data || null });
  }
  if (method === 'GET' && datasetScope.action === 'download') {
    let csv = await readGeneratedDatasetCsv(env, id, auth.userId);
    let columns = Array.isArray(meta.columns) ? meta.columns.map(String) : [];
    let rowCount = Number(meta.row_count) || 0;
    let needsCacheUpdate = false;

    if (csv === null || !csv.trim()) {
      if (['indexing', 'pending', 'running'].includes(String(meta.status || '').toLowerCase())) {
        return json({ error: 'This table is still being built. Its file will appear here when it finishes.' }, 409);
      }
      try {
        csv = await downloadDatasetCsv(apiKey, meta.search_dataset_id || id, upstreamFetch);
      } catch (error) {
        return json({ error: error?.message || 'The file could not be downloaded yet.' }, 502);
      }
      needsCacheUpdate = true;
    }

    const header = parseCsv(csv).columns;
    if (!columns.length || !rowCount) {
      columns = header;
      rowCount = parseCsv(csv).rows.length;
      needsCacheUpdate = true;
    }

    if (needsCacheUpdate) {
      await updateGeneratedDataset(env, id, auth.userId, {
        csv,
        columns,
        row_count: rowCount,
        status: 'succeeded',
        file_search_ready: true,
      });
    }

    const safeName = String(meta.name || 'table').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 60) || 'table';
    return new Response(csv, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeName}.csv"`,
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  }
  if (method === 'DELETE' && datasetScope.action === 'get') {
    await deleteRawDataset(apiKey, meta.search_dataset_id || id, upstreamFetch);
    await deleteGeneratedDataset(env, id, auth.userId);
    await removeOwnedId(env, auth.userId, 'datasets', id);
    if (meta.search_dataset_id && meta.search_dataset_id !== id) {
      await removeOwnedId(env, auth.userId, 'datasets', meta.search_dataset_id);
    }
    return json({ ok: true, dataset_id: id });
  }
  return json({ error: 'This generated table action is not supported.' }, 400);
}

function translationLanguage(body, action) {
  const raw = action === 'translate'
    ? body?.language || body?.pairs?.[0]?.language
    : body?.languages?.[0];
  return normalizeLanguageCode(raw);
}

/** Translate cells in place and publish the unchanged row shape as a cloud table. */
async function translatedDatasetRoute(request, env, auth, datasetScope, apiKey, forkedDemo = null) {
  const action = datasetScope.action;
  const sourceId = datasetScope.id;
  let body;
  try {
    body = JSON.parse((await request.text()) || '{}');
  } catch {
    return json({ error: 'Invalid translation request.' }, 400);
  }

  if (body?.estimate) {
    return json({ estimate: true, estimated_credits_consumed: 1, estimated_new_rows: 0 });
  }

  const owned = await readOwnedIds(env, auth.userId, 'datasets');
  if (owned === null) return json({ error: 'Dataset ownership storage is not configured.' }, 503);
  if (!owned.includes(sourceId) && forkedDemo?.id !== sourceId) {
    return json({ error: 'Dataset not found in this workspace.' }, 404);
  }

  const language = translationLanguage(body, action);
  if (!language) return json({ error: 'Enter a valid target language name or ISO code.' }, 400);
  const country = action === 'translate'
    ? normalizeCountryCode(body?.country || body?.pairs?.[0]?.country) || ''
    : '';

  let searchId = '';
  let studioId = '';
  try {
    const sourceMeta = (forkedDemo?.id === sourceId ? forkedDemo.meta : null)
      || await readGeneratedDataset(env, sourceId, auth.userId);
    const sourceCsv = forkedDemo?.id === sourceId
      ? forkedDemo.csv
      : sourceMeta
        ? await readGeneratedDatasetCsv(env, sourceId, auth.userId)
        : await downloadDatasetCsv(apiKey, sourceId, upstreamFetch);
    if (sourceCsv === null || sourceCsv === undefined) {
      return json({ error: 'The source dataset has no CSV to translate.' }, 404);
    }

    const { columns, rows } = parseCsv(sourceCsv);
    if (!columns.length || !rows.length) {
      return json({ error: 'The source dataset has no rows to translate.' }, 400);
    }

    const label = 'translated';
    const name = `${sourceMeta?.name || `Dataset ${sourceId.slice(0, 8)}`} (${label})`;
    const translatedRows = await translateRowsInPlace(apiKey, {
      columns,
      rows,
      language,
      country,
      askJson: (key, config, groupIndex) => askWithRetry(key, config, askForJson, groupIndex),
    });

    searchId = await publishCleanTranslation(apiKey, {
      name,
      rows: translatedRows,
      columns,
      upstreamFetch,
      fetchImpl: fetch,
    });
    studioId = crypto.randomUUID();
    await addOwnedId(env, auth.userId, 'datasets', studioId);
    await addOwnedId(env, auth.userId, 'datasets', searchId);
    await createGeneratedDataset(env, {
      userId: auth.userId,
      name,
      columns,
      rows: translatedRows.length,
      csv: stringifyCsv(columns, translatedRows),
      datasetId: studioId,
      searchDatasetId: searchId,
      source: `studio-${label}`,
      status: 'succeeded',
      file_search_ready: false,
    });

    return json({
      dataset_id: studioId,
      id: studioId,
      name,
      status: 'succeeded',
      row_count: translatedRows.length,
      columns,
      file_search_ready: false,
    });
  } catch (error) {
    // Undo any cloud record created before the failure so the workspace never
    // shows a half-published translation.
    if (studioId) {
      await deleteGeneratedDataset(env, studioId, auth.userId).catch(() => {});
      await removeOwnedId(env, auth.userId, 'datasets', studioId);
    }
    if (searchId) {
      await deleteRawDataset(apiKey, searchId, upstreamFetch).catch(() => {});
      await removeOwnedId(env, auth.userId, 'datasets', searchId);
    }
    return json({ error: error?.message || 'The dataset could not be translated.' }, 502);
  }
}

/** Stable per-user retry key for credit-spending dataset actions. */
async function studioIdempotencyKey(userId, label, rawBody) {
  const bytes = new TextEncoder().encode(`${userId}:${label}:${rawBody || ''}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function parseUpstream(response) {
  const type = response.headers.get('Content-Type') || '';
  const text = await response.text();
  if (!type.includes('application/json')) return { ok: response.ok, payload: text, contentType: type };
  try {
    return { ok: response.ok, payload: text ? JSON.parse(text) : null, contentType: type };
  } catch {
    return { ok: response.ok, payload: text, contentType: type };
  }
}

function upstreamError(response, payload) {
  const error = payload && typeof payload === 'object' ? payload.error : null;
  const message =
    (typeof error === 'string' ? error : error?.message) ||
    payload?.message ||
    payload?.detail ||
    `Adaption request failed (${response.status}).`;
  return json({ error: String(message) }, response.status);
}

export default {
  async fetch(request, env, ctx) {
    const response = await this.route(request, env, ctx);
    const reservedTool = usageReservations.get(request);
    usageReservations.delete(request);
    if (reservedTool && response?.status >= 400 && response.status < 500) {
      await releaseGlobalUsage(env, reservedTool);
    }
    return response;
  },

  async route(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...SECURITY_HEADERS, ...corsHeaders(request, env) } });
    }

    const incoming = new URL(request.url);
    if (!incoming.pathname.startsWith('/api/')) return json({ error: 'Not found.' }, 404);
    if (/(\.\.|\/\/|\\|%2e|%2f|%5c)/i.test(incoming.pathname)) {
      return json({ error: 'Unknown API path.' }, 404);
    }
    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > MAX_JSON_BODY_BYTES) {
      return json({ error: 'Request body is too large.' }, 413);
    }
    const method = String(request.method || 'GET').toUpperCase();

    // Guest entry point: no Clerk session and no upstream call. The signed token
    // scopes every later request to a fresh, isolated STUDIO_KV owner.
    if (incoming.pathname === '/api/guest-session') {
      if (method !== 'POST') return json({ error: 'Not found.' }, 404);
      try {
        return json({ token: await createGuestToken(guestSigningSecret(env)) });
      } catch {
        return json({ error: 'Guest sessions are not configured.' }, 503);
      }
    }

    // Admin reset is authenticated by its own token, not by a studio guest or
    // Clerk session, so it still works when the shared counter is exhausted.
    if (incoming.pathname === '/api/usage/reset' && method === 'POST') {
      const expected = String(env.ADMIN_RESET_TOKEN || '');
      if (!expected) return json({ error: 'The usage reset is not configured.' }, 503);
      if (!sameSecret(request.headers.get('x-admin-token'), expected)) {
        return json({ error: 'Not authorized.' }, 401);
      }
      const usage = await resetGlobalUsage(env);
      return usage
        ? json(usage)
        : json({ error: 'The global usage limiter is not configured.' }, 503);
    }

    const auth = await authenticate(request, env);
    if (!auth.ok) return json({ error: auth.error }, auth.status);

    const apiKey = await readAdaptionKey(env);
    if (!apiKey) {
      return json({ error: 'The studio Adaption account is not configured.' }, 503);
    }

    // These routes were deliberately removed from the studio UI.
    if (
      incoming.pathname === '/api/adaption/tools' ||
      /^\/api\/adaption\/responses\/.+/.test(incoming.pathname) ||
      !incoming.pathname.startsWith('/api/adaption/') && incoming.pathname !== '/api/usage'
    ) {
      return json({ error: 'Not found.' }, 404);
    }

    if (incoming.pathname === '/api/usage' && method === 'GET') {
      const usage = await readGlobalUsage(env);
      return usage
        ? json(usage)
        : json({ error: 'The global usage limiter is not configured.' }, 503);
    }

    let mappedPath = mapStudioPath(incoming.pathname.slice(5));
    if (!mappedPath || mappedPath.includes('..') || mappedPath.endsWith('/')) {
      return json({ error: 'Unknown API path.' }, 404);
    }

    const datasetScope = isDatasetScopedPath(mappedPath);
    const allowedTopLevel =
      (mappedPath === 'responses' && method === 'POST') ||
      (mappedPath === 'datasets' && ['GET', 'HEAD'].includes(method)) ||
      (mappedPath === 'datasets/launch' && method === 'POST') ||
      (mappedPath === 'datasets/ingest' && method === 'POST') ||
      (mappedPath === 'datasets/invent' && method === 'POST') ||
      (datasetScope && ALLOWED_DATASET_ACTIONS.has(datasetScope.action));
    if (!allowedTopLevel) {
      return json({ error: 'Unknown API path.' }, 404);
    }

    // Evaluation is a local calculation from rows already loaded in the UI.
    // There is no upstream scoring call to make from this Worker.
    if (datasetScope?.action === 'evaluation') {
      return json({ error: 'Evaluation is computed in the browser from loaded rows.' }, 404);
    }

    // The starter table is shared and readable by everyone. Edits are saved as
    // a private copy in the caller's workspace, so the original never changes.
    const demoId = await readDemoId(env);
    let demoAdaptBody = null;
    let forkedDemo = null;
    if (datasetScope && demoId && datasetScope.id === demoId) {
      // A user downloads the starter once. Reuse that same private copy for
      // later edits instead of creating a new one on every action.
      const demoOwnedIds = (await readOwnedIds(env, auth.userId, 'datasets')) || [];
      if (['GET', 'HEAD'].includes(method)) {
        if (datasetScope.action === 'get' || datasetScope.action === 'status') {
          return json(await refreshDemoIndex(env, apiKey, upstreamFetch));
        }
        if (datasetScope.action === 'download') {
          const csv = await demoDatasetDownload(env, demoId);
          if (csv === null) return json({ error: 'The starter dataset has no CSV yet.' }, 404);
          return new Response(csv, {
            status: 200,
            headers: {
              ...SECURITY_HEADERS,
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="toy-sales-demo.csv"',
              'Content-Security-Policy': "default-src 'none'; sandbox",
            },
          });
        }
        return json({ error: 'This starter dataset action is not supported.' }, 400);
      }

      if (method !== 'POST') {
        return json({ error: 'The starter dataset cannot be deleted. Your own copies can be deleted.' }, 403);
      }

      if (datasetScope.action === 'copy') {
        const copy = await forkDemoDataset(env, demoId, auth.userId, { ownedIds: demoOwnedIds });
        if (!copy) return json({ error: 'The starter copy could not be created.' }, 503);
        await addOwnedId(env, auth.userId, 'datasets', copy.dataset_id);
        return json(publicDemoCopy(copy));
      }

      if (datasetScope.action === 'adapt') {
        let body;
        try {
          body = JSON.parse((await request.text()) || '{}');
        } catch {
          return json({ error: 'Invalid request body.' }, 400);
        }
        if (body?.estimate === true) {
          // Saving smart defaults is a local write to the private copy. It must
          // not touch the shared starter or spend a generation run upstream.
          const copy = await forkDemoDataset(env, demoId, auth.userId, {
            columnMapping: body.column_mapping,
            ownedIds: demoOwnedIds,
          });
          if (!copy) return json({ error: 'The starter copy could not be created.' }, 503);
          await addOwnedId(env, auth.userId, 'datasets', copy.dataset_id);
          forkedDemo = { id: copy.dataset_id, sourceId: demoId, meta: copy, csv: await demoDatasetDownload(env, demoId) };
          return json({ ...publicDemoCopy(copy), estimate: true, estimated_credits_consumed: 0, estimated_new_rows: 0 });
        }
        demoAdaptBody = JSON.stringify(body);
      }

      const copy = await forkDemoDataset(env, demoId, auth.userId, { ownedIds: demoOwnedIds });
      if (!copy) return json({ error: 'The starter copy could not be created.' }, 503);
      await addOwnedId(env, auth.userId, 'datasets', copy.dataset_id);
      forkedDemo = { id: copy.dataset_id, sourceId: demoId, meta: copy, csv: await demoDatasetDownload(env, demoId) };
      mappedPath = mappedPath.replace(`datasets/${datasetScope.id}`, `datasets/${copy.dataset_id}`);
      datasetScope.id = copy.dataset_id;
    }

    if (isDatasetListPath(mappedPath) && ['GET', 'HEAD'].includes(method)) {
      try {
        await ensureDemoDataset(env, apiKey, upstreamFetch);
      } catch (error) {
        console.error('Starter dataset setup failed:', error?.message || String(error));
      }
    }

    // One shared counter across every account. Reserve before calling Adaption
    // so a quota reached response never spends an upstream request.
    const usageTool = usageToolForRequest(incoming.pathname, method);
    if (usageTool) {
      const reservation = await reserveGlobalUsage(env, usageTool);
      if (!reservation.ok) {
        return json(
          { error: reservation.error || 'The global tool limit has been reached.', usage: reservation },
          reservation.status || 429,
        );
      }
      usageReservations.set(request, usageTool);
    }

    // Translate rewrites cells in place, so it must read the original wide CSV
    // before generated-table action mapping switches to the search id.
    if (datasetScope && method === 'POST' && datasetScope.action === 'translate') {
      return translatedDatasetRoute(request, env, auth, datasetScope, apiKey, forkedDemo);
    }

    let generatedMeta = datasetScope
      ? (forkedDemo?.id === datasetScope.id ? forkedDemo.meta : null)
        || await readGeneratedDataset(env, datasetScope.id, auth.userId)
      : null;

    // Generated tables keep their own cloud CSV for Visualize/Download, but their
    // upstream search dataset uses original_prompt/original_completion. Dataset
    // actions must target that search schema even when it shares the studio id.
    let usesSearchDataset = false;
    if (generatedMeta && method === 'POST' && datasetScope.action === 'adapt') {
      usesSearchDataset = true;
      if (generatedMeta.search_dataset_id && generatedMeta.search_dataset_id !== datasetScope.id) {
        mappedPath = mappedPath.replace(`datasets/${datasetScope.id}`, `datasets/${generatedMeta.search_dataset_id}`);
        datasetScope.id = generatedMeta.search_dataset_id;
      }
    }
    if (generatedMeta && (method === 'GET' || method === 'DELETE')) {
      return generatedDatasetRoute(request, env, auth, datasetScope, generatedMeta, apiKey);
    }

    // Launch generates real rows in the Worker, publishes a cloud search index,
    // and keeps the original wide CSV in Worker KV for Visualize and Download.
    if (incoming.pathname === '/api/adaption/datasets/launch' && method === 'POST') {
      let launchBody;
      try {
        launchBody = JSON.parse((await request.text()) || '{}');
      } catch {
        return json({ error: 'Invalid launch request.' }, 400);
      }
      return launchDataset(launchBody, {
        apiKey,
        upstreamFetch,
        askJson: askForJson,
        onCreated: (id) => addOwnedId(env, auth.userId, 'datasets', id),
        createLocal: ({ name, columns, rows, csv, datasetId, status, file_search_ready }) =>
          createGeneratedDataset(env, { userId: auth.userId, name, columns, rows, csv, datasetId, status, file_search_ready }),
      });
    }

    // Public URL imports are fetched and uploaded from the Worker so the
    // browser never handles a signed S3 URL or an upstream credential.
    if (incoming.pathname === '/api/adaption/datasets/ingest' && method === 'POST') {
      let ingestBody;
      try {
        ingestBody = JSON.parse((await request.text()) || '{}');
      } catch {
        return json({ error: 'Invalid ingest request.' }, 400);
      }
      return ingestDataset(ingestBody, {
        apiKey,
        upstreamFetch,
        onCreated: (id) => addOwnedId(env, auth.userId, 'datasets', id),
        createLocal: ({ name, columns, rows, csv, datasetId, columnMapping, status, file_search_ready }) =>
          createGeneratedDataset(env, {
            userId: auth.userId,
            name,
            columns,
            rows,
            csv,
            datasetId,
            columnMapping,
            source: 'studio-ingest',
            status,
            file_search_ready,
          }),
      });
    }

    if (datasetScope) {
      const owned = await readOwnedIds(env, auth.userId, 'datasets');
      if (owned === null) return json({ error: 'Dataset ownership storage is not configured.' }, 503);
      // Action mapping can point back at the starter's search index. That is
      // still an authorized read for a request that already forked the starter.
      if (!owned.includes(datasetScope.id) && forkedDemo?.id !== datasetScope.id && forkedDemo?.sourceId !== datasetScope.id) {
        return json({ error: 'Dataset not found in this workspace.' }, 404);
      }
    }
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    };
    if (!['GET', 'HEAD'].includes(method)) headers['Content-Type'] = 'application/json';

    let upstreamBody = ['GET', 'HEAD'].includes(method) ? undefined : (demoAdaptBody ?? await request.text());
    let finalAnswerUserText = '';

    if (method === 'POST' && upstreamBody && datasetScope?.action === 'adapt') {
      let body;
      try {
        body = JSON.parse(upstreamBody);
      } catch {
        return json({ error: 'Invalid request body.' }, 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return json({ error: 'Invalid request body.' }, 400);
      }
      if (datasetScope?.action) {
        const error = datasetActionBodyError(datasetScope.action, body);
        if (error) return json({ error }, 400);
      }
      body.idempotency_key = await studioIdempotencyKey(
        auth.userId,
        `${mappedPath}:${datasetScope.action}`,
        JSON.stringify(body),
      );
      upstreamBody = JSON.stringify(body);
    }
    if (usesSearchDataset && datasetScope.action === 'adapt' && upstreamBody) {
      // The search index is always a prompt/completion dataset, even when the
      // studio table uses its own columns. Map any chosen input columns onto it.
      try {
        const parsedBody = JSON.parse(upstreamBody);
        if (parsedBody && typeof parsedBody === 'object') {
          const mapping = parsedBody.column_mapping && typeof parsedBody.column_mapping === 'object'
            ? { ...parsedBody.column_mapping }
            : {};
          const hasValue = (value) => Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '';
          const unsupported = ['chat', 'context', 'image', 'universal_prompt'].filter((key) => hasValue(mapping[key]));
          if (unsupported.length) {
            return json({
              error: `Generated cloud tables only support prompt/completion mapping; unsupported: ${unsupported.join(', ')}.`,
            }, 400);
          }
          parsedBody.column_mapping = {
            ...mapping,
            prompt: 'original_prompt',
            completion: 'original_completion',
          };
          upstreamBody = JSON.stringify(parsedBody);
        }
      } catch {
        // Invalid bodies are passed through and rejected by the upstream API.
      }
    }
    if (mappedPath === 'responses' && method === 'POST') {
      const parsedBody = parseResponsesBody(upstreamBody);
      const bodyError = responsesBodyError(parsedBody);
      if (bodyError) return json({ error: bodyError }, 400);
      finalAnswerUserText = userTextFromResponsesBody(parsedBody);
      const fileIds = fileSearchDatasetIds(parsedBody);
      if (fileIds.length) {
        const owned = await readOwnedIds(env, auth.userId, 'datasets');
        if (owned === null) return json({ error: 'Dataset ownership storage is not configured.' }, 503);
        const currentDemoId = await readDemoId(env);
        const starter = currentDemoId ? await demoDatasetDetail(env, currentDemoId) : null;
        if (fileIds.some((id) => !owned.includes(id) && id !== currentDemoId)) {
          return json({ error: 'Dataset not found in this workspace.' }, 404);
        }
        if (starter && fileIds.includes(currentDemoId) && !starter.file_search_ready) {
          return json({ error: 'The starter dataset is still preparing its search index. Try again in a moment.' }, 409);
        }
        const upstreamIds = new Map();
        for (const id of fileIds) {
          const meta = await readGeneratedDataset(env, id, auth.userId);
          upstreamIds.set(id, meta?.search_dataset_id || id);
        }
        if ([...upstreamIds].some(([id, mapped]) => id !== mapped)) {
          parsedBody.tools = parsedBody.tools.map((tool) =>
            tool?.type === 'file_search' && Array.isArray(tool.dataset_ids)
              ? { ...tool, dataset_ids: tool.dataset_ids.map((id) => upstreamIds.get(id) || id) }
              : tool,
          );
        }
      }
      // Code execution sessions are named by the signed-in user, never by the browser.
      parsedBody.tools = (Array.isArray(parsedBody.tools) ? parsedBody.tools : []).map((tool) =>
        tool?.type === 'code_execution'
          ? { type: 'code_execution', session_id: `agent:${auth.userId}`.slice(0, 120), session_mode: 'ephemeral' }
          : tool,
      );
      upstreamBody = JSON.stringify(sanitizeResponsesBody(parsedBody));
    }

    let upstream;
    try {
      upstream = await upstreamFetch(buildUpstreamUrl(request.url, mappedPath), {
        method,
        headers,
        body: upstreamBody,
      });
    } catch (error) {
      console.error('Adaption upstream error:', error?.message || String(error));
      return json({ error: 'Adaption could not be reached.' }, 502);
    }

    // Downloads are binary/text artifacts; stream them back untouched.
    if (datasetScope?.action === 'download') {
      if (!upstream.ok) {
        return json({ error: `Download failed (${upstream.status}).` }, upstream.status);
      }
      const responseHeaders = {
        ...SECURITY_HEADERS,
        'Content-Type': upstream.headers.get('Content-Type') || 'application/octet-stream',
        'Content-Disposition': upstream.headers.get('Content-Disposition') || 'attachment; filename="dataset.csv"',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      };
      return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
    }

    if (datasetScope && method === 'DELETE' && upstream.ok) {
      await removeOwnedId(env, auth.userId, 'datasets', datasetScope.id);
    }

    const parsed = await parseUpstream(upstream);
    if (!parsed.ok) return upstreamError(upstream, parsed.payload);

    const payload = parsed.payload;
    let result = payload;

    // Built-in tools can exhaust the call budget before the model writes its
    // answer. Continue the stored response first; replay evidence only if that
    // repair is unavailable. Response ids never leave this Worker.
    if (mappedPath === 'responses' && method === 'POST' && needsFinalAnswer(payload)) {
      const upstreamUrl = buildUpstreamUrl(request.url, mappedPath);
      const responseId = typeof payload?.id === 'string' && payload.id.startsWith('resp_') ? payload.id : '';
      let recovered = false;

      if (responseId) {
        try {
          const continuation = await upstreamFetch(upstreamUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(buildContinuationBody(responseId)),
          });
          const continued = await parseUpstream(continuation);
          if (continued.ok) {
            const merged = mergeFinalizedPayload(payload, continued.payload);
            if (merged) {
              result = merged;
              recovered = true;
            }
          }
        } catch (error) {
          console.error('Stored response continuation failed:', error?.message || String(error));
        }
      }

      if (!recovered && finalAnswerUserText && toolEvidence(payload).length) {
        try {
          const finalizeResponse = await upstreamFetch(upstreamUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(buildFinalizeBody(finalAnswerUserText, toolEvidence(payload))),
          });
          const finalized = await parseUpstream(finalizeResponse);
          if (finalized.ok) result = mergeFinalizedPayload(payload, finalized.payload) || result;
        } catch (error) {
          console.error('Evidence replay finalization failed:', error?.message || String(error));
        }
      }
    }

    if (isCreationPath(method, mappedPath)) {
      await addOwnedId(env, auth.userId, 'datasets', extractDatasetId(payload));
    } else if (datasetScope && method === 'POST') {
      const newId = extractDatasetId(payload);
      if (newId && newId !== datasetScope.id) {
        await addOwnedId(env, auth.userId, 'datasets', newId);
      }
    }

    if (isDatasetListPath(mappedPath)) {
      const owned = (await readOwnedIds(env, auth.userId, 'datasets')) || [];
      result = filterByIds(payload, owned);
      const generated = await listGeneratedDatasets(env, owned, auth.userId);
      const currentDemoId = await readDemoId(env);
      const starter = currentDemoId ? await refreshDemoIndex(env, apiKey, upstreamFetch) : null;
      const featured = [starter, ...generated].filter(Boolean);
      const featuredIds = new Set(featured.map((item) => item.dataset_id || item.id));
      const withoutFeatured = (items) => (Array.isArray(items) ? items : [])
        .filter((item) => !featuredIds.has(item?.dataset_id || item?.id));

      if (Array.isArray(result)) {
        result = [...featured, ...withoutFeatured(result)];
      } else if (result && typeof result === 'object') {
        const upstream = withoutFeatured(result.datasets || result.data || []);
        result = { ...result, datasets: [...featured, ...upstream], next_cursor: result.next_cursor ?? null };
      }
    }
    if (mappedPath.startsWith('responses')) result = redactResponseIds(result);

    return json(result, upstream.status);
  },
};
