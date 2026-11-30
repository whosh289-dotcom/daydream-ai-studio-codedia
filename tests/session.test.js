import { describe, expect, test } from 'bun:test';
import { createStudioTokenGetter } from '../src/lib/session.js';

describe('studio session handling', () => {
  test('passes a valid token through', async () => {
    const getToken = async () => 'token';
    let signedOut = false;
    const token = await createStudioTokenGetter(getToken, async () => { signedOut = true; })();
    expect(token).toBe('token');
    expect(signedOut).toBe(false);
  });

  test('turns a stale Clerk session error into a friendly sign-out', async () => {
    const getToken = async () => { throw new Error('No session was found with id sess_123'); };
    let signedOut = false;
    const getter = createStudioTokenGetter(getToken, async () => { signedOut = true; });
    await expect(getter()).rejects.toThrow('Your session expired. Sign in again.');
    expect(signedOut).toBe(true);
  });

  test('signs out when no token is returned', async () => {
    let signedOut = false;
    const getter = createStudioTokenGetter(async () => null, async () => { signedOut = true; });
    await expect(getter()).rejects.toThrow('Your session expired. Sign in again.');
    expect(signedOut).toBe(true);
  });
});
