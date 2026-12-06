/**
 * Tests for billing success page polling and session authority
 *
 * Purpose: Verify checkout-status outcomes and ensure uncertain sessions pause
 * polling and hide billing results until session authority is restored.
 *
 * Connects to:
 * - src/pages/billing/success.js
 * - src/client/contexts/AuthContext.js
 * - src/client/lib/api.js
 *
 * @jest-environment jsdom
 */

const React = require('react');
const { createRoot } = require('react-dom/client');
const { act } = require('react');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mockRouter = {
  isReady: true,
  push: jest.fn(),
  query: { session_id: 'cs_test_123' },
};

const mockUseAuth = jest.fn();
const mockApiPost = jest.fn();

/** Keep the real shared shell in page tests without invoking Next's font loader. */
jest.mock('next/font/local', () => ({
  __esModule: true,
  default: jest.fn().mockReturnValue({ variable: 'mock-public-font-variable' }),
}));

jest.mock('next/router', () => ({
  useRouter: () => mockRouter,
}));

jest.mock('next/link', () => {
  const React = require('react');

  return function MockLink({ href, children, ...props }) {
    return React.createElement('a', { href, ...props }, children);
  };
});

jest.mock('../../../client/contexts/AuthContext', () => ({
  useAuth: mockUseAuth,
}));

jest.mock('../../../client/lib/api.js', () => ({
  api: {
    post: (...args) => mockApiPost(...args),
  },
}));

let BillingSuccessPage;
let container;
let root;

/**
 * Render the billing success page into a detached jsdom root and flush the
 * initial mount work so assertions can inspect the settled UI.
 *
 * @returns {Promise<HTMLElement>}
 */
async function renderBillingSuccessPage() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root.render(React.createElement(BillingSuccessPage));
  });

  await flushAsyncWork();
  return container;
}

/**
 * Flush pending microtasks created by async poll work and state updates.
 *
 * @returns {Promise<void>}
 */
async function flushAsyncWork() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/**
 * Advance fake timers and flush the async work triggered by the fired poll.
 *
 * @param {number} delayMs
 * @returns {Promise<void>}
 */
async function advanceTimersAndFlush(delayMs) {
  await act(async () => {
    jest.advanceTimersByTime(delayMs);
    await Promise.resolve();
    await Promise.resolve();
  });
}

/**
 * Unmount the current React root and remove the test container so each test
 * starts from a clean DOM and mock state.
 */
function cleanup() {
  if (root) {
    act(() => root.unmount());
  }

  if (container?.parentNode) {
    document.body.removeChild(container);
  }

  container = null;
  root = null;
}

describe('BillingSuccessPage', () => {
  beforeAll(() => {
    BillingSuccessPage = require('../../../pages/billing/success.js').default;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockRouter.isReady = true;
    mockRouter.query = { session_id: 'cs_test_123' };
    mockUseAuth.mockReturnValue({
      user: { id: 'user-123', email: 'billing@example.com' },
      loading: false,
    });
    mockApiPost.mockReset();
  });

  afterEach(() => {
    cleanup();
    jest.useRealTimers();
  });

  /** The redirect alone must not announce access; only a verified response may do so. */
  it('announces confirmed access and presents dashboard navigation in reading order', async () => {
    mockApiPost
      .mockResolvedValueOnce({ data: { data: { state: 'pending' } } })
      .mockResolvedValueOnce({ data: { data: { state: 'active' } } });

    const el = await renderBillingSuccessPage();
    const status = el.querySelector('[role="status"]');
    expect(status.textContent).toContain('Finalizing billing');
    expect(status.textContent).not.toContain('Premium access is active');

    await advanceTimersAndFlush(3000);

    expect(status.textContent).toContain('Premium access is active');
    expect(Array.from(el.querySelectorAll('main a')).map((link) => [link.textContent, link.getAttribute('href')]))
      .toEqual([['Dashboard', '/'], ['Back to billing', '/billing']]);
    await advanceTimersAndFlush(60000);
    expect(mockApiPost).toHaveBeenCalledTimes(2);
  });

  it('stops polling and shows a terminal error when a checkout-status poll rejects', async () => {
    mockApiPost
      .mockResolvedValueOnce({
        data: { data: { state: 'pending' } },
        error: null,
        meta: { status: 200, retryAfterSeconds: null },
      })
      .mockRejectedValueOnce(new Error('checkout-status failed'));

    const el = await renderBillingSuccessPage();

    expect(mockApiPost).toHaveBeenNthCalledWith(1, '/api/billing/checkout-status', {
      sessionId: 'cs_test_123',
    });
    expect(el.textContent).toContain('Finalizing billing');

    await advanceTimersAndFlush(3000);

    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('Checkout could not be confirmed');
    expect(el.textContent).toContain(
      'We could not confirm premium access. Return to billing to check your subscription status.'
    );
    expect(el.textContent).not.toContain('Please wait for payment status to update');
    expect(el.textContent).not.toContain('Finalizing billing');
    expect(el.textContent).not.toContain('Polling schedule');
    expect(el.textContent).not.toContain('0s, 3s, 10s, 30s, and 60s');
    expect(el.textContent).not.toContain('Refresh status');

    await advanceTimersAndFlush(60000);

    expect(mockApiPost).toHaveBeenCalledTimes(2);
  });

  /** A retained identity must not authorize polling or expose billing outcomes. */
  it.each([null, { id: 'user-123' }])('shows the unavailable shell without polling or redirecting for user %p', async (user) => {
    mockUseAuth.mockReturnValue({
      user,
      loading: false,
      authStatus: 'unavailable',
      canPerformUserWork: false,
    });

    const el = await renderBillingSuccessPage();

    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Session temporarily unavailable');
    expect(el.textContent).not.toContain('Finalizing billing');
    expect(el.textContent).not.toContain('Premium access is active');
    expect(el.textContent).not.toContain('Refresh status');
    await advanceTimersAndFlush(60000);

    expect(mockApiPost).not.toHaveBeenCalled();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  /** Either explicit authority signal must be able to block a retained identity. */
  it.each([
    { authStatus: 'unavailable' },
    { authStatus: 'authenticated', canPerformUserWork: false },
  ])('blocks polling when session authority denies work: %p', async (authority) => {
    mockUseAuth.mockReturnValue({ user: { id: 'user-123' }, loading: false, ...authority });
    const el = await renderBillingSuccessPage();

    expect(el.textContent).toContain('Session temporarily unavailable');
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  /** The legacy provider and explicit signed-out states retain their login redirect. */
  it.each([undefined, 'anonymous', 'signed_out_local'])('redirects confirmed signed-out state %p without polling', async (authStatus) => {
    mockUseAuth.mockReturnValue({ user: null, loading: false, authStatus });
    await renderBillingSuccessPage();

    expect(mockApiPost).not.toHaveBeenCalled();
    expect(mockRouter.push).toHaveBeenCalledWith('/login');
  });

  /** Reusing the same user object must still clean up retries when authority changes. */
  it('stops scheduled polling and resumes only after the session is authenticated again', async () => {
    const user = { id: 'user-123' };
    mockUseAuth.mockReturnValue({ user, loading: false, authStatus: 'authenticated', canPerformUserWork: true });
    mockApiPost.mockResolvedValue({ data: { data: { state: 'pending' } } });
    const el = await renderBillingSuccessPage();
    expect(mockApiPost).toHaveBeenCalledTimes(1);

    mockUseAuth.mockReturnValue({ user, loading: false, authStatus: 'unavailable', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    expect(el.textContent).toContain('Session temporarily unavailable');
    await advanceTimersAndFlush(60000);
    expect(mockApiPost).toHaveBeenCalledTimes(1);

    mockUseAuth.mockReturnValue({ user, loading: false, authStatus: 'loading', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    expect(el.textContent).toContain('Loading...');
    await advanceTimersAndFlush(60000);
    expect(mockApiPost).toHaveBeenCalledTimes(1);

    mockApiPost.mockResolvedValue({ data: { data: { state: 'active' } } });
    mockUseAuth.mockReturnValue({ user, loading: false, authStatus: 'authenticated', canPerformUserWork: true });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('Premium access is active');
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  /** Auth recovery preserves Retry-After, including repeated outages during the wait. */
  it('waits for the remaining cooldown before resuming polling after auth recovery', async () => {
    const user = { id: 'user-123' };
    const authenticated = { user, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
    const unavailable = { ...authenticated, authStatus: 'unavailable', canPerformUserWork: false };
    let resolveRecoveryPoll;
    mockUseAuth.mockReturnValue(authenticated);
    mockApiPost
      .mockResolvedValueOnce({
        data: { error: 'RATE_LIMIT_EXCEEDED' },
        meta: { status: 429, retryAfterSeconds: 5 },
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRecoveryPoll = resolve; }));
    const el = await renderBillingSuccessPage();
    expect(el.querySelector('button').textContent).toBe('Refresh status in 5s');

    mockUseAuth.mockReturnValue(unavailable);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    await advanceTimersAndFlush(1000);
    mockUseAuth.mockReturnValue(authenticated);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));

    expect(mockApiPost).toHaveBeenCalledTimes(1);
    expect(el.querySelector('button').textContent).toBe('Refresh status in 4s');
    expect(el.querySelector('button').disabled).toBe(true);
    await act(async () => el.querySelector('button').click());
    expect(mockApiPost).toHaveBeenCalledTimes(1);
    await advanceTimersAndFlush(1000);
    expect(el.querySelector('button').textContent).toBe('Refresh status in 3s');

    mockUseAuth.mockReturnValue(unavailable);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    await advanceTimersAndFlush(1000);
    mockUseAuth.mockReturnValue(authenticated);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    expect(el.querySelector('button').textContent).toBe('Refresh status in 2s');
    await advanceTimersAndFlush(1999);
    expect(mockApiPost).toHaveBeenCalledTimes(1);

    await advanceTimersAndFlush(1);
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(el.querySelector('button').disabled).toBe(true);
    await act(async () => el.querySelector('button').click());
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    await act(async () => resolveRecoveryPoll({ data: { data: { state: 'active' } } }));
    expect(el.textContent).toContain('Premium access is active');
    await advanceTimersAndFlush(60000);
    expect(mockApiPost).toHaveBeenCalledTimes(2);
  });

  /** A canceled request still owns Retry-After for the retained account and checkout. */
  it('retains a cooldown received during an auth pause without accepting the stale outcome', async () => {
    const authenticated = { user: { id: 'user-123' }, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
    let resolvePoll;
    mockUseAuth.mockReturnValue(authenticated);
    mockApiPost
      .mockResolvedValueOnce({ data: { data: { state: 'error' } } })
      .mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }))
      .mockResolvedValueOnce({ data: { data: { state: 'active' } } });
    const el = await renderBillingSuccessPage();
    await act(async () => el.querySelector('button').click());
    mockUseAuth.mockReturnValue({ ...authenticated, authStatus: 'unavailable', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    await act(async () => resolvePoll({
      data: { error: 'RATE_LIMIT_EXCEEDED' },
      meta: { status: 429, retryAfterSeconds: 5 },
    }));
    expect(el.textContent).toContain('Session temporarily unavailable');
    await advanceTimersAndFlush(1000);
    // A fresh user object for the same account must preserve the deadline.
    mockUseAuth.mockReturnValue({ ...authenticated, user: { ...authenticated.user } });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('Please wait for payment status to update');
    expect(el.textContent).not.toContain('Polling paused');
    expect(el.querySelector('button').textContent).toBe('Refresh status in 4s');
    expect(el.querySelector('button').disabled).toBe(true);
    await act(async () => el.querySelector('button').click());
    await advanceTimersAndFlush(3999);
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    await advanceTimersAndFlush(1);
    expect(mockApiPost).toHaveBeenCalledTimes(3);
    expect(el.textContent).toContain('Premium access is active');
  });

  /** Changing either owner key must reject old metadata, even after returning to it. */
  it.each([
    ['account', false], ['checkout session', false], ['sign-out', false],
    ['account', true], ['checkout session', true],
  ])(
    'discards a canceled cooldown after a %s change, returning to the original owner: %s', async (change, returnToOriginal) => {
      const authenticated = { user: { id: 'user-123' }, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
      let resolvePoll;
      mockUseAuth.mockReturnValue(authenticated);
      mockApiPost
        .mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }))
        .mockResolvedValue({ data: { data: { state: 'active' } } });
      const el = await renderBillingSuccessPage();
      mockUseAuth.mockReturnValue({
        ...authenticated,
        user: change === 'account' ? { id: 'user-456' } : change === 'sign-out' ? null : authenticated.user,
        authStatus: change === 'sign-out' ? 'anonymous' : 'unavailable',
        canPerformUserWork: false,
      });
      if (change === 'checkout session') mockRouter.query = { session_id: 'cs_test_other' };
      await act(async () => root.render(React.createElement(BillingSuccessPage)));
      const recovered = change === 'account' && !returnToOriginal
        ? { ...authenticated, user: { id: 'user-456' } }
        : authenticated;
      mockUseAuth.mockReturnValue(recovered);
      if (returnToOriginal) mockRouter.query = { session_id: 'cs_test_123' };
      await act(async () => root.render(React.createElement(BillingSuccessPage)));
      expect(mockApiPost).toHaveBeenCalledTimes(2);
      await act(async () => resolvePoll({
        data: { error: 'RATE_LIMIT_EXCEEDED' },
        meta: { status: 429, retryAfterSeconds: 60 },
      }));
      expect(el.textContent).toContain('Premium access is active');
      mockUseAuth.mockReturnValue({ ...recovered, authStatus: 'unavailable', canPerformUserWork: false });
      await act(async () => root.render(React.createElement(BillingSuccessPage)));
      mockUseAuth.mockReturnValue(recovered);
      await act(async () => root.render(React.createElement(BillingSuccessPage)));
      expect(mockApiPost).toHaveBeenCalledTimes(3);
      expect(el.textContent).toContain('Premium access is active');
    }
  );

  /** Accepted cooldowns also belong only to the account and checkout that received them. */
  it.each(['account', 'checkout session'])('clears an existing cooldown on a %s change', async (change) => {
    const authenticated = { user: { id: 'user-123' }, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
    mockUseAuth.mockReturnValue(authenticated);
    mockApiPost
      .mockResolvedValueOnce({ data: { error: 'RATE_LIMIT_EXCEEDED' }, meta: { status: 429, retryAfterSeconds: 60 } })
      .mockResolvedValueOnce({ data: { data: { state: 'active' } } });
    const el = await renderBillingSuccessPage();
    if (change === 'account') mockUseAuth.mockReturnValue({ ...authenticated, user: { id: 'user-456' } });
    else mockRouter.query = { session_id: 'cs_test_other' };
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(mockApiPost).toHaveBeenLastCalledWith('/api/billing/checkout-status', {
      sessionId: change === 'checkout session' ? 'cs_test_other' : 'cs_test_123',
    });
    expect(el.textContent).toContain('Premium access is active');
  });

  /** A stale successful poll cannot erase a newer run's cooldown or confirm access. */
  it('discards stale billing outcomes without clearing the current cooldown', async () => {
    const authenticated = { user: { id: 'user-123' }, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
    const unavailable = { ...authenticated, authStatus: 'unavailable', canPerformUserWork: false };
    let resolvePoll;
    mockUseAuth.mockReturnValue(authenticated);
    mockApiPost
      .mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }))
      .mockResolvedValueOnce({ data: { error: 'RATE_LIMIT_EXCEEDED' }, meta: { status: 429, retryAfterSeconds: 5 } })
      .mockResolvedValueOnce({ data: { data: { state: 'active' } } });
    const el = await renderBillingSuccessPage();
    mockUseAuth.mockReturnValue(unavailable);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    mockUseAuth.mockReturnValue(authenticated);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    await act(async () => resolvePoll({ data: { data: { state: 'active' } } }));
    expect(el.textContent).toContain('Polling paused');
    expect(el.textContent).not.toContain('Premium access is active');
    mockUseAuth.mockReturnValue(unavailable);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    mockUseAuth.mockReturnValue(authenticated);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    await advanceTimersAndFlush(4999);
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    await advanceTimersAndFlush(1);
    expect(mockApiPost).toHaveBeenCalledTimes(3);
  });

  /** A current result cannot erase a cooldown delivered by the canceled same-owner request. */
  it.each(['pending', 'rejection'])(
    'preserves a late cooldown when the current poll settles with %s', async (settlement) => {
      const authenticated = { user: { id: 'user-123' }, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
      const unavailable = { ...authenticated, authStatus: 'unavailable', canPerformUserWork: false };
      let resolveOld;
      let resolveCurrent;
      let rejectCurrent;
      mockUseAuth.mockReturnValue(authenticated);
      mockApiPost
        .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve, reject) => {
          resolveCurrent = resolve;
          rejectCurrent = reject;
        }))
        .mockResolvedValue({ data: { data: { state: 'active' } } });
      const el = await renderBillingSuccessPage();
      mockUseAuth.mockReturnValue(unavailable);
      await act(async () => root.render(React.createElement(BillingSuccessPage)));
      mockUseAuth.mockReturnValue(authenticated);
      await act(async () => root.render(React.createElement(BillingSuccessPage)));
      await act(async () => resolveOld({
        data: { error: 'RATE_LIMIT_EXCEEDED' }, meta: { status: 429, retryAfterSeconds: 5 },
      }));
      await act(async () => {
        if (settlement === 'pending') resolveCurrent({ data: { data: { state: 'pending' } } });
        else rejectCurrent(new Error('Checkout unavailable'));
      });
      expect(el.textContent).toContain(settlement === 'pending'
        ? 'Finalizing billing' : 'Checkout could not be confirmed');
      expect(el.textContent).not.toContain('Polling paused');
      // Another pause/resume observes the stored deadline after either settlement path.
      mockUseAuth.mockReturnValue(unavailable);
      await act(async () => root.render(React.createElement(BillingSuccessPage)));
      mockUseAuth.mockReturnValue(authenticated);
      await act(async () => root.render(React.createElement(BillingSuccessPage)));
      await advanceTimersAndFlush(4999);
      expect(mockApiPost).toHaveBeenCalledTimes(2);
      await advanceTimersAndFlush(1);
      expect(mockApiPost).toHaveBeenCalledTimes(3);
      expect(el.textContent).toContain('Premium access is active');
    }
  );

  /** A queued backoff tick must reread late Retry-After metadata without consuming its index. */
  it('defers a queued poll to a late cooldown deadline and keeps the remaining backoff budget', async () => {
    const authenticated = { user: { id: 'user-123' }, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
    let resolveOld;
    mockUseAuth.mockReturnValue(authenticated);
    mockApiPost
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValue({ data: { data: { state: 'pending' } } });
    const el = await renderBillingSuccessPage();
    mockUseAuth.mockReturnValue({ ...authenticated, authStatus: 'unavailable', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    mockUseAuth.mockReturnValue(authenticated);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    await advanceTimersAndFlush(1000);
    await act(async () => resolveOld({
      data: { error: 'RATE_LIMIT_EXCEEDED' }, meta: { status: 429, retryAfterSeconds: 5 },
    }));
    await advanceTimersAndFlush(2000);
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('Finalizing billing');
    await advanceTimersAndFlush(2999);
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    await advanceTimersAndFlush(1);
    expect(mockApiPost).toHaveBeenCalledTimes(3);
    await advanceTimersAndFlush(6999);
    expect(mockApiPost).toHaveBeenCalledTimes(3);
    await advanceTimersAndFlush(1);
    expect(mockApiPost).toHaveBeenCalledTimes(4);
    await advanceTimersAndFlush(20000);
    expect(mockApiPost).toHaveBeenCalledTimes(5);
    await advanceTimersAndFlush(30000);
    expect(mockApiPost).toHaveBeenCalledTimes(6);
    expect(el.textContent).toContain('Still processing');
    await advanceTimersAndFlush(60000);
    expect(mockApiPost).toHaveBeenCalledTimes(6);
  });

  /** A late same-owner 429 can extend the deadline without changing the next displayed second. */
  it('continues an active countdown after a canceled poll extends its deadline', async () => {
    const authenticated = { user: { id: 'user-123' }, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
    let resolvePoll;
    mockUseAuth.mockReturnValue(authenticated);
    mockApiPost
      .mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }))
      .mockResolvedValueOnce({ data: { error: 'RATE_LIMIT_EXCEEDED' }, meta: { status: 429, retryAfterSeconds: 5 } })
      .mockResolvedValueOnce({ data: { data: { state: 'active' } } });
    const el = await renderBillingSuccessPage();
    mockUseAuth.mockReturnValue({ ...authenticated, authStatus: 'unavailable', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    mockUseAuth.mockReturnValue(authenticated);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    expect(el.querySelector('button').textContent).toBe('Refresh status in 5s');
    await advanceTimersAndFlush(1000);
    expect(el.querySelector('button').textContent).toBe('Refresh status in 4s');

    await act(async () => resolvePoll({
      data: { error: 'RATE_LIMIT_EXCEEDED' }, meta: { status: 429, retryAfterSeconds: 5 },
    }));
    await advanceTimersAndFlush(1000);
    expect(el.querySelector('button').textContent).toBe('Refresh status in 4s');
    await advanceTimersAndFlush(1000);
    expect(el.querySelector('button').textContent).toBe('Refresh status in 3s');
    await advanceTimersAndFlush(1000);
    await advanceTimersAndFlush(1000);
    expect(el.querySelector('button').textContent).toBe('Refresh status in 1s');
    await advanceTimersAndFlush(999);
    expect(el.querySelector('button').disabled).toBe(true);
    await act(async () => el.querySelector('button').click());
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    await advanceTimersAndFlush(1);
    expect(el.querySelector('button').textContent).toBe('Refresh status');
    expect(el.querySelector('button').disabled).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    await act(async () => el.querySelector('button').click());
    expect(mockApiPost).toHaveBeenCalledTimes(3);
    expect(el.textContent).toContain('Premium access is active');
  });

  /** Expiry while auth is unavailable permits one request only after successful recovery. */
  it('resumes immediately when auth recovers after the cooldown expires', async () => {
    const user = { id: 'user-123' };
    const authenticated = { user, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
    mockUseAuth.mockReturnValue(authenticated);
    mockApiPost
      .mockResolvedValueOnce({
        data: { error: 'RATE_LIMIT_EXCEEDED' },
        meta: { status: 429, retryAfterSeconds: 5 },
      })
      .mockResolvedValueOnce({ data: { data: { state: 'active' } } });
    const el = await renderBillingSuccessPage();
    mockUseAuth.mockReturnValue({ ...authenticated, authStatus: 'unavailable', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    await advanceTimersAndFlush(6000);
    expect(mockApiPost).toHaveBeenCalledTimes(1);

    mockUseAuth.mockReturnValue(authenticated);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('Premium access is active');
  });

  /** Leaving the page cancels a recovery request waiting for the existing cooldown. */
  it('cancels deferred cooldown recovery when the page unmounts', async () => {
    const user = { id: 'user-123' };
    const authenticated = { user, loading: false, authStatus: 'authenticated', canPerformUserWork: true };
    mockUseAuth.mockReturnValue(authenticated);
    mockApiPost.mockResolvedValue({
      data: { error: 'RATE_LIMIT_EXCEEDED' },
      meta: { status: 429, retryAfterSeconds: 5 },
    });
    await renderBillingSuccessPage();
    mockUseAuth.mockReturnValue({ ...authenticated, authStatus: 'unavailable', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    mockUseAuth.mockReturnValue(authenticated);
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    cleanup();
    expect(jest.getTimerCount()).toBe(0);
    await advanceTimersAndFlush(6000);

    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  /** A normal rate-limit response remains a manual retry after its countdown expires. */
  it('does not add automatic retries when the cooldown expires without auth recovery', async () => {
    mockApiPost.mockResolvedValue({
      data: { error: 'RATE_LIMIT_EXCEEDED' },
      meta: { status: 429, retryAfterSeconds: 2 },
    });
    const el = await renderBillingSuccessPage();
    await advanceTimersAndFlush(1000);
    await advanceTimersAndFlush(1000);

    expect(el.querySelector('button').textContent).toBe('Refresh status');
    expect(el.querySelector('button').disabled).toBe(false);
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  /** Late requests from the paused run cannot replace the recovery UI or add retries. */
  it('ignores an in-flight poll that completes after session authority becomes unavailable', async () => {
    const user = { id: 'user-123' };
    let resolvePoll;
    mockUseAuth.mockReturnValue({ user, loading: false, authStatus: 'authenticated', canPerformUserWork: true });
    mockApiPost.mockImplementationOnce(() => new Promise((resolve) => { resolvePoll = resolve; }));
    const el = await renderBillingSuccessPage();

    mockUseAuth.mockReturnValue({ user, loading: false, authStatus: 'unavailable', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));
    await act(async () => resolvePoll({ data: { data: { state: 'pending' } } }));
    await advanceTimersAndFlush(60000);

    expect(mockApiPost).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('Session temporarily unavailable');
    expect(el.textContent).not.toContain('Finalizing billing');
  });

  /** A completed checkout does not override a later loss of session authority. */
  it('hides confirmed access when the retained user loses session authority', async () => {
    const user = { id: 'user-123' };
    mockUseAuth.mockReturnValue({ user, loading: false, authStatus: 'authenticated', canPerformUserWork: true });
    mockApiPost.mockResolvedValue({ data: { data: { state: 'active' } } });
    const el = await renderBillingSuccessPage();
    expect(el.textContent).toContain('Premium access is active');

    mockUseAuth.mockReturnValue({ user, loading: false, authStatus: 'unavailable', canPerformUserWork: false });
    await act(async () => root.render(React.createElement(BillingSuccessPage)));

    expect(el.textContent).toContain('Session temporarily unavailable');
    expect(el.textContent).not.toContain('Premium access is active');
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  it('shows a terminal error without polling when the checkout session id is missing', async () => {
    mockRouter.query = {};

    const el = await renderBillingSuccessPage();

    expect(mockApiPost).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Checkout could not be confirmed');
    expect(el.textContent).not.toContain('Please wait for payment status to update');
    expect(el.textContent).not.toContain('Refresh status');
  });

  it('reserves payment-status wait copy for an explicit unresolved status', async () => {
    mockApiPost
      .mockResolvedValueOnce({
        data: { data: { state: 'error' } },
        error: null,
        meta: { status: 200, retryAfterSeconds: null },
      })
      .mockResolvedValueOnce({
        data: { data: { state: 'active' } },
        error: null,
        meta: { status: 200, retryAfterSeconds: null },
      });

    const el = await renderBillingSuccessPage();
    const refreshButton = el.querySelector('button');

    if (!refreshButton) {
      throw new Error('Expected the unresolved payment-status refresh button to render.');
    }

    expect(el.textContent).toContain('Please wait for payment status to update');
    expect(el.textContent).not.toContain('Checkout could not be confirmed');
    expect(el.textContent).not.toContain('Polling schedule');
    expect(el.textContent).not.toContain('0s, 3s, 10s, 30s, and 60s');
    expect(refreshButton.textContent).toBe('Refresh status');
    expect(refreshButton.disabled).toBe(false);

    await act(async () => {
      refreshButton.click();
      await Promise.resolve();
    });
    await flushAsyncWork();

    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(mockApiPost).toHaveBeenNthCalledWith(2, '/api/billing/checkout-status', {
      sessionId: 'cs_test_123',
    });
    expect(el.textContent).toContain('Premium access is active');
    expect(el.textContent).not.toContain('Please wait for payment status to update');

    await advanceTimersAndFlush(60_001);

    expect(mockApiPost).toHaveBeenCalledTimes(2);
  });

  it('latches manual refresh clicks until the refresh-triggered poll settles', async () => {
    mockApiPost
      .mockResolvedValueOnce({
        data: { error: 'RATE_LIMIT_EXCEEDED' },
        error: null,
        meta: { status: 429, retryAfterSeconds: 0 },
      })
      .mockImplementationOnce(() => new Promise(() => {}));

    const el = await renderBillingSuccessPage();
    const refreshButton = el.querySelector('button[type="button"]');

    if (!refreshButton) {
      throw new Error('Expected the manual refresh button to render.');
    }

    expect(refreshButton.disabled).toBe(false);
    expect(el.textContent).toContain('Polling paused');

    await act(async () => {
      refreshButton.click();
      await Promise.resolve();
    });

    await flushAsyncWork();

    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(refreshButton.disabled).toBe(true);

    await act(async () => {
      refreshButton.click();
      await Promise.resolve();
    });

    expect(mockApiPost).toHaveBeenCalledTimes(2);
  });
});
