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
import { createContext, useContext, useState, useEffect, useRef } from 'react';
import { z } from 'zod';
import { supabaseBrowser } from '../lib/supabaseBrowser.js';

const AuthContext = createContext(undefined);

/** Minimum ms between /api/auth/session re-fetches on tab focus */
const SESSION_REFETCH_THROTTLE_MS = 30_000;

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
 * @returns {Promise<{user: object|null, authStatus: string}>} Resolved identity or unavailable state.
 */
async function fetchSessionUser() {
  try {
    const res = await fetch('/api/auth/session', { credentials: 'same-origin' });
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
  const lastSessionCheckRef = useRef(0);
  const sessionGenerationRef = useRef(0);

  useEffect(() => {
    // One-time cleanup: remove stale sb-* keys left in localStorage from the
    // previous Bearer token approach so they don't linger as an XSS target.
    if (typeof window !== 'undefined') {
      Object.keys(localStorage)
        .filter(k => k.startsWith('sb-'))
        .forEach(k => localStorage.removeItem(k));
    }

    // Check active session on mount via server endpoint
    const initialSessionGeneration = sessionGenerationRef.current;
    fetchSessionUser().then(({ user: sessionUser, authStatus: sessionStatus }) => {
      if (initialSessionGeneration !== sessionGenerationRef.current) return;
      if (sessionStatus !== 'unavailable') setUser(sessionUser);
      setAuthStatus(sessionStatus);
      setLoading(false);
      lastSessionCheckRef.current = Date.now();
      // Prime the CSRF cookie so state-changing requests work immediately
      if (sessionUser) {
        fetch('/api/auth/csrf', { credentials: 'same-origin' }).catch(() => {});
      }
    });

    /**
     * Recheck visible tabs at most every 30s for sign-out, expiry, or recovery.
     * Failed checks retain the last identity while authStatus pauses Home's workspace.
     */
    function handleVisibilityChange() {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastSessionCheckRef.current < SESSION_REFETCH_THROTTLE_MS) return;

      lastSessionCheckRef.current = Date.now();
      const sessionGeneration = sessionGenerationRef.current;
      fetchSessionUser().then(({ user: sessionUser, authStatus: sessionStatus }) => {
        if (sessionGeneration !== sessionGenerationRef.current) return;
        if (sessionStatus !== 'unavailable') setUser(sessionUser);
        setAuthStatus(sessionStatus);
        if (sessionUser) {
          fetch('/api/auth/csrf', { credentials: 'same-origin' }).catch(() => {});
        }
      });
    }

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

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
