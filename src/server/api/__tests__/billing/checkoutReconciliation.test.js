/**
 * Exercise real checkout/poll handlers across shared state and deferred writes.
 * Stripe and database boundaries are modeled; real SQL concurrency is covered
 * separately by billingMigrations.integration.test.js on a disposable project.
 */
jest.mock('../../../middleware/withRateLimit.js', () => ({ withRateLimit: handler => handler }));
jest.mock('../../../lib/supabaseServer.js', () => ({ supabaseAdmin: {} }));
const mockRows = [];
let mockSubscription = null;
const mockSync = jest.fn();
const mockRecover = jest.fn();
const mockLoad = jest.fn();
const mockCreate = jest.fn();
const mockClaim = jest.fn();
const mockUser = { id: 'checkout-owner', email: 'owner@example.com' };
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

/** Build the local canonical snapshot shared by both actual route handlers. */
function mockSnapshot() {
  return { entitled: mockSubscription?.status === 'active',
    hasSubscription: Boolean(mockSubscription), status: mockSubscription?.status ?? null,
    stripeCustomerId: 'cus_owner', stripeSubscriptionId: mockSubscription?.id ?? null };
}

jest.mock('../../../lib/billingService.js', () => {
  const actual = jest.requireActual('../../../lib/billingService.js');
  return {
    ...actual,
    loadBillingStatusOrThrow: (...args) => mockLoad(...args),
    claimPendingCheckoutSession: (...args) => mockClaim(...args),
    reconcilePendingCheckoutSession: (...args) => mockRecover(...args),
    getMintedCheckoutSessionForUser: async () => mockRows[0],
    assertStripeLivemode: jest.fn(),
    syncSubscriptionFromStripe: (...args) => mockSync(...args),
    buildAuthoritativeSubscriptionSnapshot: () => ({ exists: false }),
    markMintedCheckoutSessionTerminal: async ({ status, subscriptionId }) => {
      mockRows[0].status = status;
      if (subscriptionId && mockSubscription?.id === subscriptionId) mockRows[0].resolved = true;
    },
    getOrCreateStripeCustomer: async () => ({ stripeCustomerId: 'cus_owner' }),
    hashUserIdForIdempotency: () => 'synthetic-user-hash',
    finalizePendingCheckoutSession: async ({ id, checkoutUrl }) => {
      return Object.assign(mockRows.find(row => row.id === id), { status: 'open', checkoutUrl });
    },
    failPendingCheckoutSession: jest.fn(),
  };
});
jest.mock('../../../lib/stripeRuntime.js', () => ({
  getConfiguredStripeMode: () => 'test',
  getStripeClient: () => ({ checkout: { sessions: {
    create: (...args) => mockCreate(...args),
    retrieve: async () => ({ id: 'cs_test_completed', status: 'complete', mode: 'subscription',
      client_reference_id: mockUser.id, customer: 'cus_owner', subscription: 'sub_completed', livemode: false }),
  } } }),
}));
jest.mock('../../../lib/appUrl.js', () => ({ buildAppUrl: path => `https://example.test${path}` }));
jest.mock('../../../lib/stripeCheckoutConfig.js', () => ({ getPriceIdForPlan: () => 'price_test' }));
const checkout = require('../../../../pages/api/billing/checkout.js').default;
const poll = require('../../../../pages/api/billing/checkout-status.js').default;

/** Create one deferred boundary so races execute in a deterministic order. */
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
/** Invoke an authenticated handler, preserving its real validation and responses. */
async function request(handler, body) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await handler({ method: 'POST', body, _rateLimitUser: mockUser, _supabaseClient: {}, log: mockLog }, res);
  return res.status.mock.calls[0][0];
}
const body = { plan: 'premium_monthly', checkoutAttemptNonce: '0123456789abcdef0123456789abcdef' };

describe('checkout completion and competing claims', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSubscription = null;
    mockRows.splice(0, mockRows.length, { id: 1, status: 'open', stripeCheckoutSessionId: 'cs_test_completed' });
    mockLoad.mockImplementation(async () => mockSnapshot());
    mockRecover.mockResolvedValue(false);
    mockCreate.mockResolvedValue({ id: 'cs_test_new', url: 'https://checkout.stripe.com/new', expires_at: 2000000000 });
    mockClaim.mockImplementation(async () => {
      if (mockSubscription && !['canceled', 'incomplete_expired'].includes(mockSubscription.status)) {
        return { outcome: 'ineligible', session: null };
      }
      const unresolved = mockRows.find(row => ['complete', 'expired'].includes(row.status) && !row.resolved);
      if (unresolved) return { outcome: 'reconcile', session: unresolved };
      const open = mockRows.find(row => row.status === 'open');
      if (open) return { outcome: 'reused', session: open };
      const session = { id: mockRows.length + 1, status: 'creating' };
      mockRows.push(session);
      return { outcome: 'claimed', session };
    });
    mockSync.mockImplementation(async () => {
      mockSubscription = { id: 'sub_completed', status: 'active' };
      return { userId: mockUser.id, outcome: 'processed' };
    });
  });

  it('does not mint another session after completed polling fails to reconcile', async () => {
    mockSync.mockRejectedValueOnce(Object.assign(new Error('temporary provider failure'), { type: 'StripeAPIError' }));
    expect(await request(poll, { sessionId: 'cs_test_completed' })).toBe(503);
    expect(mockRows[0].status).toBe('complete');
    for (const checkoutAttemptNonce of [body.checkoutAttemptNonce, 'abcdef0123456789abcdef0123456789']) {
      expect(await request(checkout, { ...body, checkoutAttemptNonce })).toBe(503);
    }
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockRows).toHaveLength(1);
    // A later provider retry recovers, then the canonical active subscription blocks creation.
    expect(await request(poll, { sessionId: 'cs_test_completed' })).toBe(200);
    expect(await request(checkout, body)).toBe(409);
  });

  it('preserves the reservation while reconciliation is stalled in another tab', async () => {
    const entered = deferred();
    const release = deferred();
    mockSync.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      mockSubscription = { id: 'sub_completed', status: 'active' };
      return { userId: mockUser.id, outcome: 'processed' };
    });
    const polling = request(poll, { sessionId: 'cs_test_completed' });
    await entered.promise;
    expect(await request(checkout, body)).toBe(503);
    expect(mockCreate).not.toHaveBeenCalled();
    release.resolve();
    expect(await polling).toBe(200);
    expect(await request(checkout, body)).toBe(409);
  });

  it('rechecks a stale route snapshot at the claim after a webhook establishes active billing', async () => {
    const entered = deferred();
    const release = deferred();
    const old = mockSnapshot();
    mockLoad.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return old; });
    const attempt = request(checkout, body);
    await entered.promise;
    mockSubscription = { id: 'sub_completed', status: 'active' };
    mockRows[0].status = 'complete';
    mockRows[0].resolved = true;
    release.resolve();
    expect(await attempt).toBe(409);
    expect(mockClaim).toHaveBeenCalledTimes(1);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each(['canceled', 'incomplete_expired'])(
    'allows a verified expired attempt to be retried with %s billing and reuses the new URL', async status => {
      mockSubscription = { id: 'sub_old', status };
      mockRows[0].status = 'expired';
      mockRecover.mockImplementationOnce(async () => { mockRows[0].resolved = true; return true; });
      expect(await request(checkout, body)).toBe(200);
      expect(await request(checkout, { ...body, checkoutAttemptNonce: 'abcdef0123456789abcdef0123456789' })).toBe(200);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    }
  );
});
