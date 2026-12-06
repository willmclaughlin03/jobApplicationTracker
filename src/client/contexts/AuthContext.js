/**
 * Authentication Context Provider
 *
 * Purpose: Manages authentication state and provides auth methods to the app.
 * All session state is read from the server via /api/auth/session — the browser
 * never has direct access to auth tokens (httpOnly cookies).
 *
 * Connects to:
 * - /api/auth/signout for server-side session clearing
 * - /api/auth/session for server-side session checks
 * - /api/auth/csrf for CSRF token management
 * - supabaseBrowser for initiating Google OAuth redirect (PKCE flow)
 *
 * Security:
 * - Auth tokens stored in httpOnly cookies (not readable by JavaScript)
 * - Re-checks session on tab focus (throttled to 30s) for tab sync
 * - CSRF token primed on mount whenever a session is detected
 */
import { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { z } from 'zod';
import { supabaseBrowser } from '../lib/supabaseBrowser.js';

const AuthContext = createContext(undefined);

/** Minimum ms between /api/auth/session re-fetches on tab focus */
const SESSION_REFETCH_THROTTLE_MS = 30_000;
/** Bound the entire shared lookup, including reading the response body. */
const SESSION_CHECK_TIMEOUT_MS = 10_000;

// Only a successful session envelope can confirm a user or an anonymous session.
const sessionResponseSchema = z.object({
  data: z.object({
    user: z.object({ id: z.string().min(1) }).passthrough().nullable(),
  }),
  error: z.null(),
});

/**
 * Fetches the current user from the server session endpoint.
 * HTTP, network, and malformed-response failures cannot confirm an anonymous session.
 * @param {AbortSignal} signal - Cancels the request and response body at the shared deadline.
 * @returns {Promise<{user: object|null, authStatus: string}>} Resolved identity or unavailable state.
 */
async function fetchSessionUser(signal) {
  try {
    const res = await fetch('/api/auth/session', { credentials: 'same-origin', signal });
    if (!res.ok) throw new Error('Session lookup unavailable');
    const { data: { user } } = sessionResponseSchema.parse(await res.json());
    return { user, authStatus: user ? 'authenticated' : 'anonymous' };
  } catch {
    return { user: null, authStatus: 'unavailable' };
  }
}

/**
 * Provide server-confirmed session state to children, retaining identity during outages.
 * Home uses authStatus to pause private work until a later session lookup succeeds.
 * @param {{children: React.ReactNode}} props - App subtree consuming authentication.
 * @returns {React.ReactElement} Context provider with identity, availability, and auth actions.
 */
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [authStatus, setAuthStatus] = useState('loading');
  const [checkingSession, setCheckingSession] = useState(false);
  const lastSessionCheckRef = useRef(0);
  const sessionGenerationRef = useRef(0);
  const sessionCheckRef = useRef(null);
  const cancelSessionCheckRef = useRef(null);
  const activeRef = useRef(true);

  /**
   * Share one session check across mount, focus, and explicit retries.
   * Keep identity/status while pending so Home retains the account's draft owner.
   * The deadline releases retries as unavailable even if fetch/body ignores abort.
   * Sign-out and provider cleanup invalidate results before they can restore access.
   * @returns {Promise<void>|undefined} Pending check, or nothing after cleanup.
   */
  const retrySession = useCallback(() => {
    if (!activeRef.current) return;
    if (sessionCheckRef.current) return sessionCheckRef.current;
    const generation = sessionGenerationRef.current;
    lastSessionCheckRef.current = Date.now();
    setCheckingSession(true);
    const controller = new AbortController();
    let timeoutId;
    let cancelCheck;
    const cancelled = new Promise((resolve) => {
      /** Abort request/body work and settle the shared check on timeout or cleanup. */
      cancelCheck = () => {
        window.clearTimeout(timeoutId);
        controller.abort();
        resolve({ user: null, authStatus: 'unavailable' });
      };
    });
    timeoutId = window.setTimeout(cancelCheck, SESSION_CHECK_TIMEOUT_MS);
    cancelSessionCheckRef.current = cancelCheck;
    // Only the race winner can commit; late fetch/body completions have no state effects.
    const check = Promise.race([fetchSessionUser(controller.signal), cancelled]).then(({ user: sessionUser, authStatus: sessionStatus }) => {
      if (generation !== sessionGenerationRef.current) return;
      if (sessionStatus !== 'unavailable') setUser(sessionUser);
      setAuthStatus(sessionStatus);
      setLoading(false);
      lastSessionCheckRef.current = Date.now();
      if (sessionUser) {
        fetch('/api/auth/csrf', { credentials: 'same-origin' }).catch(() => {});
      }
    }).finally(() => {
      window.clearTimeout(timeoutId);
      if (sessionCheckRef.current !== check) return;
      sessionCheckRef.current = null;
      cancelSessionCheckRef.current = null;
      setCheckingSession(false);
    });
    sessionCheckRef.current = check;
    return check;
  }, []);

  useEffect(() => {
    activeRef.current = true;
    // One-time cleanup: remove stale sb-* keys left in localStorage from the
    // previous Bearer token approach so they don't linger as an XSS target.
    if (typeof window !== 'undefined') {
      Object.keys(localStorage)
        .filter(k => k.startsWith('sb-'))
        .forEach(k => localStorage.removeItem(k));
    }

    // Check active session on mount via server endpoint
    void retrySession();

    /**
     * Recheck visible tabs at most every 30s for sign-out, expiry, or recovery.
     * Failed checks retain the last identity while authStatus pauses Home's workspace.
     */
    function handleVisibilityChange() {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastSessionCheckRef.current < SESSION_REFETCH_THROTTLE_MS) return;

      void retrySession();
    }

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      activeRef.current = false;
      sessionGenerationRef.current += 1;
      sessionCheckRef.current = null;
      cancelSessionCheckRef.current?.();
      cancelSessionCheckRef.current = null;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [retrySession]);

  /**
   * Initiates Google OAuth sign-in via browser redirect
   *
   * Purpose: Triggers the Supabase PKCE OAuth flow. Generates a code challenge,
   * stores the verifier in a cookie, and redirects the browser to Google.
   * The browser returns to /auth/callback?code=... after Google authenticates.
   *
   * Connects to:
   * - supabaseBrowser for PKCE challenge generation and redirect
   * - /auth/callback page which receives the code and POSTs to the server
   *
   * Security: No credentials or tokens are handled here. Supabase manages the
   * OAuth state parameter (CSRF protection on the redirect) and PKCE challenge
   * internally. redirectTo must be absolute — Supabase's server issues the
   * final redirect to your app.
   *
   * @param {string} provider - OAuth provider name (e.g. 'google')
   * @returns {Promise<{error: Object|null}>} Only returns if redirect fails
   */
  const signInWithOAuth = async (provider) => {
    const { error } = await supabaseBrowser.auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: `${window.location.origin}/auth/callback?next=/`,
      },
    });

    if (error) {
      return { error: { message: error.message || 'Failed to initiate sign in.' } };
    }

    // In normal operation the browser navigates away before this returns.
    // This line is only reached if Supabase throws before the redirect fires.
    return { error: null };
  };

  /**
   * Signs out the current user
   *
   * Purpose: Ends user session via server-side cookie clearing
   * Connects to: /api/auth/signout for httpOnly cookie expiration
   *
   * @returns {Promise<{error: Object|null}>} Sign out result
   */
  const signOut = async () => {
    try {
      // Raw fetch (not apiRequest) — signOut uses requireAuth: false with
      // csrfProtect: false so it remains reachable with expired sessions.
      await fetch('/api/auth/signout', {
        method: 'POST',
        credentials: 'same-origin'
      });
    } catch (err) {
      // Network error — proceed to clear client state anyway
    }

    // Invalidate every lookup started before sign-out settled, including during its request.
    sessionGenerationRef.current += 1;
    sessionCheckRef.current = null;
    cancelSessionCheckRef.current?.();
    cancelSessionCheckRef.current = null;
    setCheckingSession(false);
    // Clear client state and finish loading even when the initial lookup is still pending.
    setUser(null);
    setAuthStatus('anonymous');
    setLoading(false);
    lastSessionCheckRef.current = Date.now();
    return { error: null };
  };

  const value = {
    user,
    loading,
    authStatus,
    checkingSession,
    retrySession,
    canPerformUserWork: authStatus === 'authenticated' && Boolean(user?.id),
    signInWithOAuth,
    signOut,
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

/**
 * Custom hook to access auth context
 *
 * Purpose: Provides type-safe access to auth state and methods
 * Throws: Error if used outside AuthProvider
 *
 * @returns {Object} Identity, loading/authStatus, canPerformUserWork, and sign-in/out actions.
 */
export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
