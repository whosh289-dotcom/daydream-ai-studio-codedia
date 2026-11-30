import { describe, expect, test } from 'bun:test';
import { createGuestToken, guestSigningSecret, verifyGuestToken } from '../worker/guestAuth.js';
import {
  clearGuestToken,
  createGuestTokenGetter,
  GUEST_TOKEN_KEY,
  saveGuestToken,
  storedGuestToken,
} from '../src/lib/session.js';

const sessionMemory = new Map();
const localMemory = new Map();
const storage = (memory) => ({
  getItem: (key) => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
});
globalThis.sessionStorage = storage(sessionMemory);
globalThis.localStorage = storage(localMemory);

describe('guest sessions', () => {
  test('signed tokens verify only with the matching server secret', async () => {
    const secret = guestSigningSecret({ CLERK_SECRET_KEY: 'server-only-secret' });
    const token = await createGuestToken(secret);

    expect(token).toMatch(/^guest_[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/);
    expect(await verifyGuestToken(token, secret)).toMatch(/^guest:[a-f0-9]{24}$/);
    expect(await verifyGuestToken(token, guestSigningSecret({ CLERK_SECRET_KEY: 'different-secret' }))).toBeNull();
    expect(await verifyGuestToken('clerk-session-token', secret)).toBeNull();
  });

  test('prefers a dedicated secret but falls back without changing token purpose', () => {
    expect(guestSigningSecret({ GUEST_TOKEN_SECRET: 'dedicated-secret' })).toContain('dedicated-secret');
    expect(guestSigningSecret({ CLERK_SECRET_KEY: 'fallback-secret' })).toContain('fallback-secret');
    expect(guestSigningSecret({})).toBeNull();
    expect(GUEST_TOKEN_KEY).toBe('daydream:guest-token');
  });

  test('the browser token getter reads a session-only guest token', async () => {
    const token = await createGuestToken('browser-test-secret');
    localMemory.set(GUEST_TOKEN_KEY, 'old-persistent-token');
    saveGuestToken(token);
    expect(storedGuestToken()).toBe(token);
    expect(sessionStorage.getItem(GUEST_TOKEN_KEY)).toBe(token);
    expect(localStorage.getItem(GUEST_TOKEN_KEY)).toBe(null);
    await expect(createGuestTokenGetter()()).resolves.toBe(token);

    clearGuestToken();
    expect(storedGuestToken()).toBe('');
    expect(localStorage.getItem(GUEST_TOKEN_KEY)).toBe(null);
  });
});
