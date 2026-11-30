/**
 * One global usage limiter for the whole studio. The counter lives in a single
 * Durable Object, so all Clerk accounts share the same allowance and requests
 * are serialised before a use is counted.
 */
export const GLOBAL_TOOL_LIMIT = 50;

export const USAGE_TOOLS = {
  agent: 'Agent',
  data: 'Adaptive Data',
  analyser: 'Analyser',
};

const COUNTER_KEY = 'counts';
const DO_NAME = 'global';

function emptyCounts() {
  return Object.fromEntries(Object.keys(USAGE_TOOLS).map((key) => [key, 0]));
}

async function readCounts(state) {
  const stored = await state.storage.get(COUNTER_KEY);
  const counts = emptyCounts();
  for (const key of Object.keys(counts)) counts[key] = Number(stored?.[key]) || 0;
  return counts;
}

function usageResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export class GlobalUsageLimiter {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(typeof request === 'string' ? request : request.url);
    const method = typeof request === 'string' ? 'GET' : String(request.method || 'GET');

    if (method === 'GET' && url.pathname === '/status') {
      return usageResponse({ limit: GLOBAL_TOOL_LIMIT, tools: USAGE_TOOLS, counts: await readCounts(this.state) });
    }

    if (method === 'POST' && url.pathname === '/reset') {
      await this.state.storage.put(COUNTER_KEY, emptyCounts());
      return usageResponse({ ok: true, counts: await readCounts(this.state) });
    }

    if (method === 'POST' && url.pathname === '/release') {
      const tool = url.searchParams.get('tool');
      if (!Object.hasOwn(USAGE_TOOLS, tool)) {
        return usageResponse({ error: 'Unknown tool.' }, 400);
      }
      const counts = await readCounts(this.state);
      if (counts[tool] > 0) {
        counts[tool] -= 1;
        await this.state.storage.put(COUNTER_KEY, counts);
      }
      return usageResponse({ ok: true, tool, used: counts[tool] });
    }

    if (method === 'POST' && url.pathname === '/reserve') {
      const tool = url.searchParams.get('tool');
      if (!Object.hasOwn(USAGE_TOOLS, tool)) {
        return usageResponse({ error: 'Unknown tool.' }, 400);
      }

      const counts = await readCounts(this.state);
      const used = counts[tool];
      if (used >= GLOBAL_TOOL_LIMIT) {
        return usageResponse(
          { ok: false, tool, used, limit: GLOBAL_TOOL_LIMIT, remaining: 0, error: `${USAGE_TOOLS[tool]} has reached the global ${GLOBAL_TOOL_LIMIT}-use limit.` },
          429,
        );
      }

      counts[tool] = used + 1;
      await this.state.storage.put(COUNTER_KEY, counts);
      return usageResponse({
        ok: true,
        tool,
        used: counts[tool],
        limit: GLOBAL_TOOL_LIMIT,
        remaining: GLOBAL_TOOL_LIMIT - counts[tool],
      });
    }

    return usageResponse({ error: 'Not found.' }, 404);
  }
}

function stub(env) {
  if (!env.USAGE_LIMITER) return null;
  return env.USAGE_LIMITER.get(env.USAGE_LIMITER.idFromName(DO_NAME));
}

export async function readGlobalUsage(env) {
  const binding = stub(env);
  if (!binding) return null;
  const response = await binding.fetch('https://usage/status');
  if (!response.ok) return null;
  return response.json();
}

export async function reserveGlobalUsage(env, tool) {
  const binding = stub(env);
  if (!binding) {
    return { ok: false, status: 503, error: 'The global usage limiter is not configured.' };
  }
  const response = await binding.fetch(
    new Request(`https://usage/reserve?tool=${encodeURIComponent(tool)}`, { method: 'POST' }),
  );
  const payload = await response.json().catch(() => ({}));
  return { ...payload, status: response.status, ok: response.ok && payload.ok !== false };
}

/** Admin-only reset of every shared tool counter. */
export async function resetGlobalUsage(env) {
  const binding = stub(env);
  if (!binding) return null;
  const response = await binding.fetch(
    new Request('https://usage/reset', { method: 'POST' }),
  );
  if (!response.ok) return null;
  return response.json();
}

/** Give a reservation back when a request fails validation or authorization. */
export async function releaseGlobalUsage(env, tool) {
  const binding = stub(env);
  if (!binding) return;
  await binding.fetch(
    new Request(`https://usage/release?tool=${encodeURIComponent(tool)}`, { method: 'POST' }),
  );
}

/** Which studio route counts as one use of which shared tool. */
export function usageToolForRequest(pathname, method) {
  const path = String(pathname || '').replace(/^\/api\//, '');
  if (method !== 'POST') return null;

  if (path === 'adaption/responses') return 'agent';
  // Forking the starter is a local KV copy, not a model or upload run.
  if (/^adaption\/datasets\/.+\/copy$/.test(path)) return null;
  if (path === 'adaption/datasets' || /^adaption\/datasets\/.+/.test(path)) return 'data';

  return null;
}
