import { describe, expect, test } from 'bun:test';
import { GLOBAL_TOOL_LIMIT, GlobalUsageLimiter, usageToolForRequest } from '../worker/usage.js';

function limiter() {
  const storage = new Map();
  const state = {
    storage: {
      get: async (key) => storage.get(key),
      put: async (key, value) => storage.set(key, value),
    },
  };
  return new GlobalUsageLimiter(state);
}

async function reserve(instance, tool) {
  const response = await instance.fetch(
    new Request(`https://usage/reserve?tool=${tool}`, { method: 'POST' }),
  );
  return { status: response.status, body: await response.json() };
}

async function release(instance, tool) {
  const response = await instance.fetch(
    new Request(`https://usage/release?tool=${tool}`, { method: 'POST' }),
  );
  return { status: response.status, body: await response.json() };
}

describe('global usage limiter', () => {
  test('maps only billable tool routes to the shared counter', () => {
    expect(usageToolForRequest('/api/adaption/responses', 'POST')).toBe('agent');
    expect(usageToolForRequest('/api/adaption/datasets', 'POST')).toBe('data');
    expect(usageToolForRequest('/api/adaption/datasets/invent', 'POST')).toBe('data');
    expect(usageToolForRequest('/api/adaption/datasets/abc/adapt', 'POST')).toBe('data');
    expect(usageToolForRequest('/api/adaption/train', 'POST')).toBe(null);
    expect(usageToolForRequest('/api/translate', 'POST')).toBe(null);
    expect(usageToolForRequest('/api/insights', 'POST')).toBe(null);
    expect(usageToolForRequest('/api/adaption/datasets/abc/download', 'GET')).toBe(null);
    expect(usageToolForRequest('/api/usage', 'GET')).toBe(null);
  });

  test('counts every use in one shared bucket and stops at 50', async () => {
    const instance = limiter();
    for (let i = 1; i <= GLOBAL_TOOL_LIMIT; i += 1) {
      const result = await reserve(instance, 'agent');
      expect(result.status).toBe(200);
      expect(result.body.used).toBe(i);
      expect(result.body.remaining).toBe(GLOBAL_TOOL_LIMIT - i);
    }

    const blocked = await reserve(instance, 'agent');
    expect(blocked.status).toBe(429);
    expect(blocked.body.used).toBe(GLOBAL_TOOL_LIMIT);
    expect(blocked.body.ok).toBe(false);
  });

  test('tracks each tool separately in the same limiter', async () => {
    const instance = limiter();
    await reserve(instance, 'agent');
    await reserve(instance, 'analyser');
    await reserve(instance, 'analyser');

    const response = await instance.fetch('https://usage/status');
    const status = await response.json();
    expect(status.limit).toBe(GLOBAL_TOOL_LIMIT);
    expect(status.counts.agent).toBe(1);
    expect(status.counts.analyser).toBe(2);
  });

  test('failed validation can give a reservation back', async () => {
    const instance = limiter();
    await reserve(instance, 'agent');
    await reserve(instance, 'agent');
    const released = await release(instance, 'agent');
    expect(released.status).toBe(200);
    expect(released.body.used).toBe(1);
    const status = await (await instance.fetch('https://usage/status')).json();
    expect(status.counts.agent).toBe(1);
    await release(instance, 'agent');
    const empty = await (await instance.fetch('https://usage/status')).json();
    expect(empty.counts.agent).toBe(0);
    const extra = await release(instance, 'agent');
    expect(extra.body.used).toBe(0);
  });

  test('an admin reset returns every shared counter to zero', async () => {
    const instance = limiter();
    await reserve(instance, 'agent');
    await reserve(instance, 'agent');
    await reserve(instance, 'analyser');
    await reserve(instance, 'data');

    const reset = await instance.fetch(
      new Request('https://usage/reset', { method: 'POST' }),
    );
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({ ok: true, counts: { agent: 0, data: 0, analyser: 0 } });

    const status = await (await instance.fetch('https://usage/status')).json();
    expect(status.counts).toEqual({ agent: 0, data: 0, analyser: 0 });
    expect((await reserve(instance, 'agent')).body.used).toBe(1);
  });

  test('rejects an unknown tool without consuming a use', async () => {
    const instance = limiter();
    const result = await reserve(instance, 'unknown');
    expect(result.status).toBe(400);
    const status = await (await instance.fetch('https://usage/status')).json();
    expect(Object.values(status.counts).reduce((sum, value) => sum + value, 0)).toBe(0);
  });
});
