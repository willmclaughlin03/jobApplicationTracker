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
    jest.useFakeTimers({ doNotFake: ['Date'] });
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
    jest.useRealTimers();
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
    expect(global.fetch).toHaveBeenNthCalledWith(1, '/api/auth/session', {
      credentials: 'same-origin', signal: expect.any(AbortSignal),
    });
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

  it('shares an explicit retry with repeat clicks and focus while retaining unavailable identity', async () => {
    global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
    await renderProvider();
    queueSessionFailure('network');
    await focusAt(130_001);
    const previousUser = latestAuth.user;
    const lookup = deferredRequest();
    global.fetch.mockReturnValueOnce(lookup.promise);
    let pending;
    act(() => {
      pending = latestAuth.retrySession();
      expect(latestAuth.retrySession()).toBe(pending);
    });
    await focusAt(160_002);
    expect(global.fetch).toHaveBeenCalledTimes(4);
    expect(latestAuth).toMatchObject({
      user: sessionUser, loading: false, authStatus: 'unavailable',
      canPerformUserWork: false, checkingSession: true,
    });
    expect(latestAuth.user).toBe(previousUser);
    await act(async () => {
      lookup.reject(new Error('Still unavailable'));
      await pending;
    });
    expect(latestAuth.user).toBe(previousUser);
    expect(latestAuth).toMatchObject({ authStatus: 'unavailable', checkingSession: false });
    global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
    await act(async () => latestAuth.retrySession());
    expect(latestAuth).toMatchObject({
      user: sessionUser, authStatus: 'authenticated', canPerformUserWork: true, checkingSession: false,
    });
  });

  /** A stalled initial request must release loading and allow another shared lookup. */
  it('bounds the initial session lookup without confirming anonymity', async () => {
    const lookup = deferredRequest();
    global.fetch.mockReturnValueOnce(lookup.promise);
    await renderProvider();
    const signal = global.fetch.mock.calls[0][1].signal;
    let pending;
    act(() => { pending = latestAuth.retrySession(); });

    await act(async () => jest.advanceTimersByTime(10_000));
    expect(latestAuth).toMatchObject({
      user: null, loading: false, authStatus: 'unavailable', checkingSession: false,
      canPerformUserWork: false,
    });
    await pending;
    expect(signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    global.fetch.mockResolvedValueOnce(sessionResponse(null));
    await act(async () => latestAuth.retrySession());
    await act(async () => lookup.resolve(sessionResponse(sessionUser)));
    expect(latestAuth).toMatchObject({ user: null, authStatus: 'anonymous' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  /** Fetch and body stalls share one deadline; late results must not alter a newer check. */
  it.each([
    ['fetch', 'retry'], ['response body', 'retry'],
    ['fetch', 'focus'], ['response body', 'focus'],
  ])('releases a stalled %s and recovers through %s without accepting its late result', async (phase, recovery) => {
    global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
    await renderProvider();
    queueSessionFailure('network');
    await focusAt(130_001);
    const previousUser = latestAuth.user;
    const stalled = deferredRequest();
    const bodyResponse = { ok: true, json: jest.fn().mockReturnValue(stalled.promise) };
    if (phase === 'fetch') global.fetch.mockReturnValueOnce(stalled.promise);
    else global.fetch.mockResolvedValueOnce(bodyResponse);
    let pending;
    await act(async () => { pending = latestAuth.retrySession(); });
    const signal = global.fetch.mock.calls[3][1].signal;
    await act(async () => jest.advanceTimersByTime(9_999));
    expect(latestAuth.retrySession()).toBe(pending);
    await focusAt(160_002);
    expect(global.fetch).toHaveBeenCalledTimes(4);
    expect(latestAuth.checkingSession).toBe(true);
    if (phase === 'response body') expect(bodyResponse.json).toHaveBeenCalledTimes(1);

    await act(async () => jest.advanceTimersByTime(1));
    expect(latestAuth).toMatchObject({
      authStatus: 'unavailable', checkingSession: false, loading: false, canPerformUserWork: false,
    });
    expect(latestAuth.user).toBe(previousUser);
    await pending;
    expect(signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);

    const newer = deferredRequest();
    global.fetch.mockReturnValueOnce(newer.promise);
    if (recovery === 'focus') {
      await focusAt(190_003);
    } else {
      await act(async () => { void latestAuth.retrySession(); });
    }
    expect(global.fetch).toHaveBeenCalledTimes(5);
    const nextUser = { ...sessionUser, id: 'new-session-owner' };
    // Ignore abort in the mock to prove stale body/fetch completions are harmless.
    await act(async () => stalled.resolve(phase === 'fetch'
      ? sessionResponse(null)
      : { data: { user: null }, error: null }));
    expect(latestAuth.user).toBe(previousUser);
    expect(latestAuth.checkingSession).toBe(true);
    await act(async () => newer.resolve(sessionResponse(nextUser)));
    expect(latestAuth).toMatchObject({
      user: nextUser, authStatus: 'authenticated', checkingSession: false, canPerformUserWork: true,
    });
    expect(jest.getTimerCount()).toBe(0);
    expect(global.fetch).toHaveBeenCalledTimes(6);
  });

  /** Lifecycle cancellation must release the request and timer even if fetch ignores abort. */
  it.each(['sign-out', 'unmount'])('cancels a hung shared check on %s', async (action) => {
    const lookup = deferredRequest();
    global.fetch.mockReturnValueOnce(lookup.promise);
    await renderProvider();
    const signal = global.fetch.mock.calls[0][1].signal;
    const pending = latestAuth.retrySession();
    if (action === 'sign-out') {
      await act(async () => latestAuth.signOut());
    } else {
      await act(async () => root.unmount());
      root = null;
    }
    expect(signal?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    await pending;
    await act(async () => lookup.resolve(sessionResponse(sessionUser)));
    expect(global.fetch).toHaveBeenCalledTimes(action === 'sign-out' ? 2 : 1);
  });

  it.each([null, { ...sessionUser, id: 'next-user' }])(
    'accepts confirmed identity changes from an explicit retry: %j', async (nextUser) => {
      global.fetch.mockResolvedValueOnce(sessionResponse(sessionUser));
      await renderProvider();
      queueSessionFailure('network');
      await focusAt(130_001);
      global.fetch.mockResolvedValueOnce(sessionResponse(nextUser));
      await act(async () => latestAuth.retrySession());
      expect(latestAuth).toMatchObject({
        user: nextUser,
        authStatus: nextUser ? 'authenticated' : 'anonymous',
        canPerformUserWork: Boolean(nextUser),
      });
    }
  );

  it('discards a pending retry after provider cleanup without priming CSRF', async () => {
    queueSessionFailure('network');
    await renderProvider();
    const lookup = deferredRequest();
    global.fetch.mockReturnValueOnce(lookup.promise);
    let pending;
    act(() => { pending = latestAuth.retrySession(); });
    const retrySession = latestAuth.retrySession;
    act(() => root.unmount());
    root = null;
    await act(async () => {
      lookup.resolve(sessionResponse(sessionUser));
      await pending;
      await retrySession();
    });
    expect(global.fetch).toHaveBeenCalledTimes(2);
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
    ['retry before sign-out', 'authenticated', 'success'],
    ['retry before sign-out', 'unavailable', 'success'],
    ['retry during sign-out', 'authenticated', 'success'],
    ['retry during sign-out', 'unavailable', 'network failure'],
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
    if (timing === 'retry before sign-out') {
      global.fetch.mockReturnValueOnce(lookup.promise);
      act(() => { void latestAuth.retrySession(); });
    }
    global.fetch.mockReturnValueOnce(logout.promise);
    const signingOut = latestAuth.signOut();
    if (timing === 'focus during sign-out') {
      global.fetch.mockReturnValueOnce(lookup.promise);
      await focusAt(130_001);
    }
    if (timing === 'retry during sign-out') {
      global.fetch.mockReturnValueOnce(lookup.promise);
      act(() => { void latestAuth.retrySession(); });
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
