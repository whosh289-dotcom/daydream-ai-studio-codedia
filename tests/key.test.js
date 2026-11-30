import { describe, expect, test } from 'bun:test';
import { ADAPTION_KEY, readAdaptionKey } from '../worker/key.js';

describe('studio-owned Adaption credential', () => {
  test('uses one server-side key name for every user', () => {
    expect(ADAPTION_KEY).toBe('adaption_key');
  });

  test('reads the shared key only from Worker storage', async () => {
    let requested = null;
    const env = {
      STUDIO_KV: {
        get: async (name) => {
          requested = name;
          return '  pt_live_fake123456  ';
        },
      },
    };
    expect(await readAdaptionKey(env)).toBe('pt_live_fake123456');
    expect(requested).toBe(ADAPTION_KEY);
  });

  test('returns null when storage or the credential is unavailable', async () => {
    expect(await readAdaptionKey({})).toBe(null);
    expect(await readAdaptionKey({ STUDIO_KV: { get: async () => '   ' } })).toBe(null);
  });
});
