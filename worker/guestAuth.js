/**
 * Guest sessions are signed by the Worker using a server-side secret. The token
 * carries only a random id; the browser never sees the Adaption key or Clerk
 * secret, and each guest gets a separate ownership scope in STUDIO_KV.
 */

export const GUEST_PREFIX = 'guest_';
const GUEST_TTL_SECONDS = 24 * 60 * 60;

const encoder = new TextEncoder();

/** Domain-separate guest tokens from Clerk tokens without adding a new binding. */
export function guestSigningSecret(env) {
  const secret = env?.GUEST_TOKEN_SECRET || env?.CLERK_SECRET_KEY;
  return secret ? `guest-session:${secret}` : null;
}

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sign(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return base64Url(new Uint8Array(signature));
}

function sameSignature(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

export async function createGuestToken(secret) {
  if (!secret) throw new Error('Guest sessions are not configured.');
  const expHex = (Math.floor(Date.now() / 1000) + GUEST_TTL_SECONDS).toString(16).padStart(8, '0').slice(-8);
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const randHex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const payload = `${expHex}${randHex}`;
  return `${GUEST_PREFIX}${payload}.${await sign(secret, payload)}`;
}

export async function verifyGuestToken(token, secret) {
  if (typeof token !== 'string' || !token.startsWith(GUEST_PREFIX)) return null;
  const value = token.slice(GUEST_PREFIX.length);
  const dot = value.indexOf('.');
  if (dot < 0) return null;
  const payload = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  if (!/^[a-f0-9]{24}$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;
  if (!secret) return null;

  const expiresAt = Number.parseInt(payload.slice(0, 8), 16);
  if (!Number.isFinite(expiresAt) || expiresAt < Math.floor(Date.now() / 1000)) return null;

  try {
    const expected = await sign(secret, payload);
    return sameSignature(signature, expected) ? `guest:${payload}` : null;
  } catch {
    return null;
  }
}
