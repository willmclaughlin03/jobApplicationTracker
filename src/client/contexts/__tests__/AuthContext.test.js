/**
 * Verify session lookup failures stay distinct from confirmed anonymous sessions.
 * Covers initial resolution, focus refetches, and recovery using the real provider.
 * @jest-environment jsdom
 */
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

jest.mock('../../lib/supabaseBrowser.js', () => ({
  supabaseBrowser: { auth: { signInWithOAuth: jest.fn() } },
}));

const { AuthProvider, useAuth } = require('../AuthContext');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const originalFetch = global.fetch;
const sessionUser = { id: 'user-123', email: 'member@example.com', role: 'user' };
let latestAuth;
let root;
let container;
let now;

/** Capture the real provider value so tests can inspect state and invoke signOut. */
function AuthProbe() {
  latestAuth = useAuth();
  return null;
}

/**
 * Build the session endpoint's successful envelope for a user or confirmed absence.
 * @param {object|null} user - Session identity returned by the server.
 * @returns {object} Fetch response mock with asynchronous JSON parsing.
 */
function sessionResponse(user) {
  return { ok: true, json: jest.fn().mockResolvedValue({ data: { user }, error: null }) };
}

/**
 * Control request settlement so tests can deliver session results after sign-out.
 * @returns {{promise: Promise<object>, resolve: Function, reject: Function}} Deferred request.
 */
function deferredRequest() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Mount a fresh provider and flush the initial session lookup into AuthProbe. */
async function renderProvider() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(
    React.createElement(AuthProvider, null, React.createElement(AuthProbe))
  ));
}

/**
 * Regain tab focus after the provider's throttle expires and flush the refetch.
 * @param {number} time - Mocked wall-clock time for this visibility event.
 */
async function focusAt(time) {
  now.mockReturnValue(time);
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
}

/**
 * Queue one representative lookup failure without affecting CSRF fetches.
 * @param {string} kind - Network, HTTP, JSON, or response-contract failure to exercise.
 */
function queueSessionFailure(kind) {
  if (kind === 'network') {
    global.fetch.mockRejectedValueOnce(new Error('Network unavailable'));
  } else if (kind === 'invalid JSON') {
    global.fetch.mockResolvedValueOnce({
      ok: true, json: jest.fn().mockRejectedValue(new SyntaxError('Invalid JSON')),
    });
  } else if (kind === 'missing user') {
    global.fetch.mockResolvedValueOnce({
      ok: true, json: jest.fn().mockResolvedValue({ data: {}, error: null }),
    });
  } else if (kind === 'invalid user') {
    global.fetch.mockResolvedValueOnce(sessionResponse({ email: sessionUser.email }));
  } else if (kind === 'error envelope') {
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({ data: { user: null }, error: 'SERVICE_UNAVAILABLE' }),
    });
  } else {
    // Even a user-shaped body must not turn a failed HTTP response into a session.
    global.fetch.mockResolvedValueOnce({ ...sessionResponse(sessionUser), ok: false, status: kind });
  }
}

describe('AuthProvider session availability', () => {
  beforeEach(() => {
    latestAuth = null;
    global.fetch = jest.fn().mockResolvedValue({ ok: true });
    now = jest.spyOn(Date, 'now').mockReturnValue(100_000);
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  });

  afterEach(() => {
    if (root) act(() => root.unmount());
    container?.remove();
    root = null;
    container = null;
    jest.restoreAllMocks();
    global.fetch = originalFetch;
  });

  it('keeps the initial session loading until the server responds', async () => {
    let resolveSession;
    global.fetch.mockReturnValueOnce(new Promise((resolve) => { resolveSession = resolve; }));
    await renderProvider();
    expect(latestAuth).toMatchObject({
      user: null, loading: true, authStatus: 'loading', canPerformUserWork: false,
    });

    await act(async () => resolveSession(sessionResponse(null)));

    expect(latestAuth).toMatchObject({
      user: null, loading: false, authStatus: 'anonymous', canPerformUserWork: false,
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('exposes a confirmed user and primes CSRF for authenticated work', async () => {
    global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
    await renderProvider();

    expect(latestAuth).toMatchObject({
      user: sessionUser, loading: false, authStatus: 'authenticated', canPerformUserWork: true,
    });
    expect(global.fetch).toHaveBeenNthCalledWith(1, '/api/auth/session', { credentials: 'same-origin' });
    expect(global.fetch).toHaveBeenNthCalledWith(2, '/api/auth/csrf', { credentials: 'same-origin' });
  });

  it.each(['network', 503, 429, 'invalid JSON', 'missing user', 'invalid user', 'error envelope'])(
    'marks an initial %s failure unavailable instead of anonymous', async (kind) => {
      queueSessionFailure(kind);
      await renderProvider();

      expect(latestAuth).toMatchObject({
        user: null, loading: false, authStatus: 'unavailable', canPerformUserWork: false,
      });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['network', 503, 429, 'invalid JSON'])(
    'retains the user but pauses work after a focus %s failure and recovers', async (kind) => {
      global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
      await renderProvider();
      const previousUser = latestAuth.user;
      queueSessionFailure(kind);

      await focusAt(130_001);

      expect(latestAuth).toMatchObject({
        user: sessionUser, loading: false, authStatus: 'unavailable', canPerformUserWork: false,
      });
      expect(latestAuth.user).toBe(previousUser);
      expect(global.fetch).toHaveBeenCalledTimes(3);

      global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
      await focusAt(160_002);

      expect(latestAuth).toMatchObject({
        user: sessionUser, loading: false, authStatus: 'authenticated', canPerformUserWork: true,
      });
      expect(global.fetch).toHaveBeenCalledTimes(5);
    }
  );

  it('clears the retained user when a later focus lookup confirms an anonymous session', async () => {
    global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
    await renderProvider();
    queueSessionFailure('network');
    await focusAt(130_001);
    global.fetch.mockResolvedValueOnce(sessionResponse(null));

    await focusAt(160_002);

    expect(latestAuth).toMatchObject({
      user: null, loading: false, authStatus: 'anonymous', canPerformUserWork: false,
    });
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });

  it('recovers from an initial failure when a later focus lookup succeeds', async () => {
    queueSessionFailure('network');
    await renderProvider();
    global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));

    await focusAt(130_001);

    expect(latestAuth).toMatchObject({
      user: sessionUser, loading: false, authStatus: 'authenticated', canPerformUserWork: true,
    });
  });

  it('clears the unavailable status with the existing explicit sign-out flow', async () => {
    global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
    await renderProvider();
    queueSessionFailure('network');
    await focusAt(130_001);

    await act(async () => latestAuth.signOut());

    expect(latestAuth).toMatchObject({
      user: null, loading: false, authStatus: 'anonymous', canPerformUserWork: false,
    });
  });

  it.each([
    ['initial lookup', 'authenticated', 'success'],
    ['initial lookup', 'unavailable', 'success'],
    ['focus before sign-out', 'authenticated', 'success'],
    ['focus before sign-out', 'unavailable', 'success'],
    ['focus during sign-out', 'authenticated', 'success'],
    ['focus during sign-out', 'unavailable', 'success'],
    ['focus during sign-out', 'authenticated', 'network failure'],
    ['focus during sign-out', 'unavailable', 'network failure'],
  ])('ignores %s returning %s after sign-out settles with %s', async (timing, outcome, signOutOutcome) => {
    const lookup = deferredRequest();
    const logout = deferredRequest();
    if (timing === 'initial lookup') {
      global.fetch.mockReturnValueOnce(lookup.promise);
    } else {
      global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
    }
    await renderProvider();
    if (timing === 'focus before sign-out') {
      global.fetch.mockReturnValueOnce(lookup.promise);
      await focusAt(130_001);
    }
    global.fetch.mockReturnValueOnce(logout.promise);
    const signingOut = latestAuth.signOut();
    if (timing === 'focus during sign-out') {
      global.fetch.mockReturnValueOnce(lookup.promise);
      await focusAt(130_001);
    }

    await act(async () => {
      if (signOutOutcome === 'network failure') logout.reject(new Error('Sign-out offline'));
      else logout.resolve({ ok: true });
      await signingOut;
    });

    expect(latestAuth).toMatchObject({
      user: null, loading: false, authStatus: 'anonymous', canPerformUserWork: false,
    });
    const callsAfterSignOut = global.fetch.mock.calls.length;
    await act(async () => {
      if (outcome === 'authenticated') lookup.resolve(sessionResponse(sessionUser));
      else lookup.reject(new Error('Session offline'));
    });

    expect(latestAuth).toMatchObject({
      user: null, loading: false, authStatus: 'anonymous', canPerformUserWork: false,
    });
    expect(global.fetch).toHaveBeenCalledTimes(callsAfterSignOut);

    // A lookup started after sign-out can still confirm a new session normally.
    const nextUser = { ...sessionUser, id: 'next-user' };
    global.fetch.mockResolvedValueOnce(sessionResponse(nextUser));
    await focusAt(160_002);
    expect(latestAuth).toMatchObject({
      user: nextUser, loading: false, authStatus: 'authenticated', canPerformUserWork: true,
    });
  });
});
