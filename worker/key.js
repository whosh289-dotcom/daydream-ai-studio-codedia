/**
 * One Adaption credential for the whole studio, held only by the Worker.
 * Users authenticate with Clerk; they never provide or see this key.
 */
export const ADAPTION_KEY = 'adaption_key';

export async function readAdaptionKey(env) {
  if (!env?.STUDIO_KV) return null;
  const stored = await env.STUDIO_KV.get(ADAPTION_KEY);
  const value = String(stored || '').trim();
  return value || null;
}
