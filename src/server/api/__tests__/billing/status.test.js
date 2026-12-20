jest.mock('../../../middleware/withRateLimit.js', () => ({
  withRateLimit: (handler) => handler,
}));

const mockLoadBillingStatusOrThrow = jest.fn();

jest.mock('../../../lib/billingService.js', () => ({
  loadBillingStatusOrThrow: mockLoadBillingStatusOrThrow,
}));

const handler = require('../../../../pages/api/billing/status.js').default;
const { ERROR_MESSAGES } = require('../../../../shared/errors.js');

describe('/api/billing/status handler', () => {
  const mockUser = { id: 'user-billing-status' };
  const mockClient = { from: jest.fn() };
  const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

  /**
   * Create a mock billing-status GET request.
   *
   * Purpose: tests exercise the handler with Express-like request fields.
   * Params/vars: no params; uses module-scoped mockUser, mockClient, and mockLog.
   * Returns: request with method, _rateLimitUser, _supabaseClient, and log.
   * Side effects/connections: relies on shared mocks reset by beforeEach.
   */
  function createMockReq() {
    return {
      method: 'GET',
      _rateLimitUser: mockUser,
      _supabaseClient: mockClient,
      log: mockLog,
    };
  }

  /**
   * Create a mock billing-status response.
   *
   * Purpose: tests assert response envelopes and cache headers without a real
   * response object.
   * Params/vars: no params; uses jest.fn() stubs and mockReturnThis() chaining.
   * Returns: response with status, json, and setHeader mocks.
   * Side effects/connections: mock calls are inspected by the status tests.
   */
  function createMockRes() {
    return {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns canonical local billing fields with cache-hardening headers', async () => {
    mockLoadBillingStatusOrThrow.mockResolvedValue({
      entitled: true,
      entitlement: 'premium',
      status: 'active',
      currentPeriodEnd: '2026-06-01T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      hasCustomerMapping: true,
      stripeCustomerId: 'cus_local_123',
      hasSubscription: true,
    });
    const req = createMockReq();
    const res = createMockRes();

    await handler(req, res);

    expect(mockLoadBillingStatusOrThrow).toHaveBeenCalledWith(mockUser.id, mockClient, mockLog);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(res.setHeader).toHaveBeenCalledWith('CDN-Cache-Control', 'no-store');
    expect(res.setHeader).toHaveBeenCalledWith('Pragma', 'no-cache');
    expect(res.setHeader).toHaveBeenCalledWith('Vary', 'Cookie');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          entitled: true,
          entitlement: 'premium',
          status: 'active',
          currentPeriodEnd: '2026-06-01T00:00:00.000Z',
          cancelAtPeriodEnd: false,
          hasCustomerMapping: true,
          hasPortalCustomer: true,
          hasSubscription: true,
        },
        error: null,
      })
    );
  });

  it('reports hasPortalCustomer as false when a local customer row exists without a Stripe customer id', async () => {
    mockLoadBillingStatusOrThrow.mockResolvedValue({
      entitled: false,
      entitlement: null,
      status: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      hasCustomerMapping: true,
      stripeCustomerId: null,
      hasSubscription: false,
    });
    const req = createMockReq();
    const res = createMockRes();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          hasCustomerMapping: true,
          hasPortalCustomer: false,
        }),
      })
    );
  });

  /** Failed reads must return one private error without exception details or a free-tier snapshot. */
  it('returns a sanitized, non-cacheable 503 when the local billing read fails', async () => {
    mockLoadBillingStatusOrThrow.mockRejectedValue(new Error('billing read failed'));
    const req = createMockReq();
    const res = createMockRes();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledTimes(1);
    expect(res.json.mock.calls[0][0]).toStrictEqual({
      data: null,
      error: 'SERVICE_UNAVAILABLE',
      message: ERROR_MESSAGES.SERVICE_UNAVAILABLE,
    });

    const headers = new Headers();
    for (const [name, value] of res.setHeader.mock.calls) {
      headers.set(name, value);
    }
    expect(headers.get('Cache-Control')).toBe('private, no-store');
    expect(headers.get('CDN-Cache-Control')).toBe('no-store');
    expect(headers.get('Pragma')).toBe('no-cache');
    expect(headers.get('Vary')).toBe('Cookie');
  });
});
