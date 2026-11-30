const STALE_SESSION = /no session|session.*not found|token.*(expired|invalid)|unauthori[sz]ed|signed? out/i;
const EXPIRED_MESSAGE = 'Your session expired. Sign in again.';

export const GUEST_TOKEN_KEY = 'daydream:guest-token';
export const GUEST_EXPIRED_EVENT = 'daydream:guest-expired';
export const GUEST_EXPIRED_MESSAGE = 'Your guest session ended. Continue as guest again.';

const GUEST_TOKEN_SHAPE = /^guest_[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/;

/**
 * Guest identity lives in sessionStorage so its private workspace ends with
 * the browser tab. Clerk's own session stays in its normal storage.
 */
function guestStorage() {
  return typeof sessionStorage === 'undefined' ? null : sessionStorage;
}

function forgetPersistentGuestToken() {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(GUEST_TOKEN_KEY);
  } catch {
    // Storage can be disabled; the session-only token still works.
  }
}

export function storedGuestToken() {
  return guestStorage()?.getItem(GUEST_TOKEN_KEY) || '';
}

export function saveGuestToken(token) {
  forgetPersistentGuestToken();
  guestStorage()?.setItem(GUEST_TOKEN_KEY, token);
}

export function clearGuestToken() {
  guestStorage()?.removeItem(GUEST_TOKEN_KEY);
  forgetPersistentGuestToken();
}

/** Read the Worker-signed guest token without exposing any credential logic. */
export function createGuestTokenGetter() {
  return async () => {
    const token = storedGuestToken();
    if (GUEST_TOKEN_SHAPE.test(token)) return token;

    clearGuestToken();
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(GUEST_EXPIRED_EVENT));
    throw new Error(GUEST_EXPIRED_MESSAGE);
  };
}

/**
 * Clerk can keep a stale session object after an account is removed or a token
 * is revoked. Convert that raw error into a clean sign-out instead of leaking
 * raw session ids into the UI.
 */
export function createStudioTokenGetter(getToken, signOut) {
  return async () => {
    let token;
    try {
      token = await getToken();
    } catch (error) {
      if (STALE_SESSION.test(String(error?.message || error))) {
        try { await signOut?.(); } catch { /* already signed out */ }
        throw new Error(EXPIRED_MESSAGE);
      }
      throw error;
    }

    if (!token) {
      try { await signOut?.(); } catch { /* already signed out */ }
      throw new Error(EXPIRED_MESSAGE);
    }
    return token;
  };
}
