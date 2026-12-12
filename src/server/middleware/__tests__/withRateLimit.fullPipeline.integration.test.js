/**
 * Full-pipeline integration tests for withRateLimit middleware
 *
 * Purpose: Exercise the complete middleware composition — auth + CSRF + real
 * rate limiting against live Upstash Redis. The existing withRateLimit
 * integration test mocks checkRateLimit; this file does not.
 *
 * Connects to:
 * - src/server/middleware/withRateLimit.js (full pipeline)
 * - src/server/lib/csrf.js (real HMAC)
 * - src/server/lib/rateLimit.js (real Upstash)
 * - src/server/lib/redis.js (real Upstash)
 * - src/server/lib/supabaseServer.js (mock at Supabase HTTP boundary only)
 *
 * Requires: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN,
 *           TEST_SUPABASE_URL, TEST_SUPABASE_SERVICE_KEY,
 *           SUPABASE_TEST_PROJECT_REF, TEST_CSRF env vars
 * Run with: npm run test:integration
 *
 * Mock boundary (external HTTP only):
 * - createApiRouteClient (supabaseApiRoute.js) — Supabase Auth HTTP calls
 * - logger — suppress output, enable spy assertions
 *
 * Real modules exercised:
 * - withRateLimit — full middleware wrapper
 * - getUserFromRequest — real destructuring, req assignment
 * - generateCsrfToken / validateCsrfToken — real HMAC-SHA256
 * - checkRateLimit — real Upstash Redis
 * - getRedisClient / logRedisDownOnce / setLastCallStatus — real Upstash Redis
 *
 * Test coverage:
 * - Full pipeline: auth → CSRF → real rate limit → handler (happy path)
 * - Rate limit headers on real response (X-RateLimit-*)
 * - 429 + Retry-After after exhausting real rate limit
 * - 503 fail-closed when Redis unavailable (no retry)
 * - strict local and Vercel source extraction for public routes
 * - GET skips CSRF but still rate limits
 */

// Multi-request setup/tests need more than the individual 10s transport deadline.
jest.setTimeout(60_000);

const { createFixtureScope, createFreshUser } = require('../../../testSupport/supabaseTestFixtures.js');
const fixtures = createFixtureScope('pipeline');

const {
    SUPABASE_TEST_PROJECT_REF_ENV_NAME,
    TEST_CSRF_FALLBACK,
    TEST_SUPABASE_BOOTSTRAP_SERVICE_ROLE_KEY,
    TEST_SUPABASE_BOOTSTRAP_URL,
    TEST_SUPABASE_ENV_NAMES,
    matchesSupabaseTestProject,
    resolveTestCsrfSecret,
    restoreEnvironmentVariable,
} = require('../../../testSupport/integrationEnvironment.js');
const {
    runIntegrationCleanup,
} = require('../../../testSupport/integrationCleanup.js');
const { createSharedRedisIntegration } = require('../../../testSupport/sharedRedisIntegration.js');
const mockSharedRedis = createSharedRedisIntegration({
    runId: process.env.INTEGRATION_TEST_RUN_ID,
    suite: 'full-pipeline',
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

/** Keep the real SDK while guarding every local and Vercel-mode client instance. */
jest.mock('@upstash/redis', () => {
    const actual = jest.requireActual('@upstash/redis');
    return { ...actual, Redis: mockSharedRedis.wrapRedis(actual.Redis) };
});

const originalCsrfSecret = process.env.CSRF_SECRET;
const originalSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const originalSupabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TEST_URL = process.env[TEST_SUPABASE_ENV_NAMES.url];
const TEST_SERVICE_KEY = process.env[TEST_SUPABASE_ENV_NAMES.serviceKey];
const TEST_PROJECT_REF = process.env[SUPABASE_TEST_PROJECT_REF_ENV_NAME];

// Install test-only HMAC configuration before csrf.js validates at import time.
process.env.CSRF_SECRET = resolveTestCsrfSecret(process.env, TEST_CSRF_FALLBACK);

const SKIP_INTEGRATION =
    !process.env.UPSTASH_REDIS_REST_URL ||
    !process.env.UPSTASH_REDIS_REST_TOKEN ||
    !TEST_URL ||
    !TEST_SERVICE_KEY ||
    !matchesSupabaseTestProject(TEST_URL, TEST_PROJECT_REF);

const describeIntegration = SKIP_INTEGRATION ? describe.skip : describe;

afterAll(() => {
    restoreEnvironmentVariable(process.env, 'CSRF_SECRET', originalCsrfSecret);
    restoreEnvironmentVariable(process.env, 'NEXT_PUBLIC_SUPABASE_URL', originalSupabaseUrl);
    restoreEnvironmentVariable(
        process.env,
        'SUPABASE_SERVICE_ROLE_KEY',
        originalSupabaseServiceRoleKey
    );
});

// ---------------------------------------------------------------------------
// Mocks — HTTP boundary only (Supabase Auth)
// ---------------------------------------------------------------------------

const mockCreateApiRouteClient = jest.fn();
jest.mock('../../lib/supabaseApiRoute.js', () => ({
    createApiRouteClient: mockCreateApiRouteClient,
}));

const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
const mockLogger = {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(() => mockLog),
};
jest.mock('../../../shared/logger.js', () => ({
    logger: mockLogger,
    attachRequestLogger: jest.fn((req) => {
        req.log = mockLog;
        return 'test-request-id';
    }),
}));

// ---------------------------------------------------------------------------
// Real modules under test
// ---------------------------------------------------------------------------

const { CSRF_COOKIE_NAME } = require('../../../shared/constants/csrf.js');
let createClient;
let withRateLimit;
let generateCsrfToken;
let redis;
let temporarySessionSecrets;

describeIntegration('withRateLimit — full pipeline integration (real Upstash)', () => {
    let testUserId;
    let testRunSuffix;
    let mockSupabaseClient;

    // Load fail-fast application modules only after Jest elects to run this
    // infrastructure-backed suite, so missing service env produces a skip.
    beforeAll(() => {
        ({ createClient } = require('../../../testSupport/supabaseTestClient.js'));
        // Fixed fake aliases exist only during product-module import. Restore them
        // before the test client validates its canonical credential boundary.
        process.env.NEXT_PUBLIC_SUPABASE_URL = TEST_SUPABASE_BOOTSTRAP_URL;
        process.env.SUPABASE_SERVICE_ROLE_KEY = TEST_SUPABASE_BOOTSTRAP_SERVICE_ROLE_KEY;
        try {
            ({ withRateLimit } = require('../withRateLimit.js'));
            ({ generateCsrfToken } = require('../../lib/csrf.js'));
            redis = require('../../lib/redis.js');
            ({ temporarySessionSecrets } = require('../../lib/temporarySessionSecrets.js'));
        } finally {
            restoreEnvironmentVariable(process.env, 'NEXT_PUBLIC_SUPABASE_URL', originalSupabaseUrl);
            restoreEnvironmentVariable(process.env, 'SUPABASE_SERVICE_ROLE_KEY', originalSupabaseServiceRoleKey);
        }
    });

    beforeAll(async () => {
        const supabase = createClient(
            TEST_URL,
            TEST_SERVICE_KEY
        );
        testUserId = (await createFreshUser(supabase, fixtures.nextEmail())).id;
        testRunSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    });

    // -- Factories -------------------------------------------------------

    function createMockSupabaseClient(user) {
        return {
            auth: {
                getUser: jest.fn().mockResolvedValue({
                    data: { user },
                    error: null,
                }),
            },
            from: jest.fn(),
        };
    }

    function createMockRequest(method) {
        return {
            method,
            headers: {},
            rawHeaders: [],
            cookies: {},
            socket: { remoteAddress: '127.0.0.1' },
        };
    }

    function createMockResponse() {
        const headers = {};
        return {
            status: jest.fn().mockReturnThis(),
            json: jest.fn().mockReturnThis(),
            setHeader: jest.fn((name, value) => { headers[name] = value; }),
            getHeader: jest.fn(name => headers[name] ?? []),
            end: jest.fn().mockReturnThis(),
            headersSent: false,
            _headers: headers,
        };
    }

    function attachCsrfToken(req, userId) {
        const token = generateCsrfToken(userId);
        req.cookies[CSRF_COOKIE_NAME] = token;
        req.headers['x-csrf-token'] = token;
        return token;
    }

    // -- Lifecycle -------------------------------------------------------

    beforeEach(() => {
        jest.clearAllMocks();

        mockSupabaseClient = createMockSupabaseClient({
            id: testUserId,
            email: 'test@integration-test.local',
        });
        mockCreateApiRouteClient.mockReturnValue(mockSupabaseClient);
    });

    /** Attempt owned Redis cleanup and remaining teardown regardless of failures. */
    afterAll(async () => {
        const cleanupSteps = [{
            label: 'full-pipeline owned Redis keys',
            /** Close dispatch and delete/verify only keys recorded by this suite. */
            cleanup: () => mockSharedRedis.cleanup(),
        }];
        if (!SKIP_INTEGRATION && testUserId) {
            const supabase = createClient(
                TEST_URL,
                TEST_SERVICE_KEY
            );
            cleanupSteps.push({
                label: 'full-pipeline auth user',
                cleanup: () => supabase.auth.admin.deleteUser(testUserId),
            });
        }
        if (redis) {
            cleanupSteps.push({
                label: 'full-pipeline Redis client',
                cleanup: () => redis.resetRedisClient(),
            });
        }

        await runIntegrationCleanup(cleanupSteps);
    }, 45000);

    // ===================================================================
    // Full pipeline: auth → CSRF → real rate limit → handler
    // ===================================================================

    describe('full pipeline happy path', () => {
        it('POST: auth → CSRF → rate limit → handler succeeds', async () => {
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn();
            attachCsrfToken(req, testUserId);

            await withRateLimit(handler, {
                requireAuth: true,
                allowedMethods: ['POST'],
            })(req, res);

            expect(handler).toHaveBeenCalledWith(req, res);
            expect(req._rateLimitUser.id).toBe(testUserId);
            expect(res.status).not.toHaveBeenCalledWith(401);
            expect(res.status).not.toHaveBeenCalledWith(403);
            expect(res.status).not.toHaveBeenCalledWith(429);
        });

        it('GET: skips CSRF but still rate limits', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();
            // No CSRF token needed for GET

            await withRateLimit(handler, {
                requireAuth: true,
                allowedMethods: ['GET'],
            })(req, res);

            expect(handler).toHaveBeenCalledWith(req, res);
            expect(res.status).not.toHaveBeenCalledWith(403);
        });
    });

    // ===================================================================
    // Rate limit headers on real response
    // ===================================================================

    describe('rate limit headers', () => {
        it('sets X-RateLimit-* headers from real Upstash response', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: true,
                allowedMethods: ['GET'],
            })(req, res);

            expect(handler).toHaveBeenCalled();

            // Verify rate limit headers were set
            const setHeaderCalls = res.setHeader.mock.calls;
            const headerNames = setHeaderCalls.map(([name]) => name);

            expect(headerNames).toContain('X-RateLimit-Limit');
            expect(headerNames).toContain('X-RateLimit-Remaining');
            expect(headerNames).toContain('X-RateLimit-Reset');
            expect(headerNames).toContain('X-RateLimit-Window');

            // Verify values are sensible
            const limitCall = setHeaderCalls.find(([n]) => n === 'X-RateLimit-Limit');
            const remainingCall = setHeaderCalls.find(([n]) => n === 'X-RateLimit-Remaining');
            const windowCall = setHeaderCalls.find(([n]) => n === 'X-RateLimit-Window');

            expect(limitCall[1]).toBeGreaterThan(0);
            expect(remainingCall[1]).toBeGreaterThanOrEqual(0);
            expect(['hourly', 'daily']).toContain(windowCall[1]);
        });
    });

    // ===================================================================
    // 429 + Retry-After after exhausting real rate limit
    // ===================================================================

    describe('429 after rate limit exhaustion', () => {
        it('returns 429 with Retry-After after exceeding auth operation limit', async () => {
            // free:auth:hourly = 15 — use auth operation for fast exhaustion
            // Each test run uses a unique user ID suffix to avoid cross-test pollution
            const uniqueUserId = `${testUserId}:pipeline-exhaust-${testRunSuffix}`;

            const exhaustClient = createMockSupabaseClient({
                id: uniqueUserId,
                email: 'exhaust@test.com',
            });

            let lastRes;
            // 16 calls to exhaust (15 limit + 1 over)
            for (let i = 0; i <= 15; i++) {
                mockCreateApiRouteClient.mockReturnValue(exhaustClient);
                const req = createMockRequest('POST');
                lastRes = createMockResponse();
                attachCsrfToken(req, uniqueUserId);

                await withRateLimit(jest.fn(), {
                    requireAuth: true,
                    allowedMethods: ['POST'],
                    operation: 'auth',
                })(req, lastRes);
            }

            // Last call should be 429
            expect(lastRes.status).toHaveBeenCalledWith(429);
            expect(lastRes.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'RATE_LIMIT_EXCEEDED' })
            );

            // Retry-After header should be set
            const retryAfterCall = lastRes.setHeader.mock.calls.find(
                ([name]) => name === 'Retry-After'
            );
            expect(retryAfterCall).toBeDefined();
            expect(retryAfterCall[1]).toBeGreaterThanOrEqual(0);
        });
    });

    // ===================================================================
    // Trusted-source extraction for public routes
    // ===================================================================

    describe('public route source extraction', () => {
        it('extracts IPv4 from socket.remoteAddress for local dev', async () => {
            // Ensure VERCEL env is not set (local dev mode)
            const originalVercel = process.env.VERCEL;
            delete process.env.VERCEL;

            const req = createMockRequest('GET');
            req.socket.remoteAddress = '192.168.1.100';
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
            })(req, res);

            expect(handler).toHaveBeenCalled();
            expect(res.status).not.toHaveBeenCalledWith(403);

            if (originalVercel !== undefined) {
                process.env.VERCEL = originalVercel;
            }
        });

        it('strips ::ffff: prefix from IPv4-mapped IPv6', async () => {
            const originalVercel = process.env.VERCEL;
            delete process.env.VERCEL;

            const req = createMockRequest('GET');
            req.socket.remoteAddress = '::ffff:10.0.0.1';
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
            })(req, res);

            expect(handler).toHaveBeenCalled();

            if (originalVercel !== undefined) {
                process.env.VERCEL = originalVercel;
            }
        });

        it('rejects IP longer than 45 characters', async () => {
            const originalVercel = process.env.VERCEL;
            delete process.env.VERCEL;

            const req = createMockRequest('GET');
            req.socket.remoteAddress = 'a'.repeat(46);
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
            })(req, res);

            // Should fail with 403 — unidentifiable client
            expect(res.status).toHaveBeenCalledWith(403);
            expect(handler).not.toHaveBeenCalled();

            if (originalVercel !== undefined) {
                process.env.VERCEL = originalVercel;
            }
        });

        it('rejects non-IP strings in remoteAddress', async () => {
            const originalVercel = process.env.VERCEL;
            delete process.env.VERCEL;

            const req = createMockRequest('GET');
            req.socket.remoteAddress = 'not-an-ip-address';
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(handler).not.toHaveBeenCalled();

            if (originalVercel !== undefined) {
                process.env.VERCEL = originalVercel;
            }
        });

        it('accepts valid IPv6 address', async () => {
            const originalVercel = process.env.VERCEL;
            delete process.env.VERCEL;

            const req = createMockRequest('GET');
            req.socket.remoteAddress = '2001:db8::1';
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
            })(req, res);

            expect(handler).toHaveBeenCalled();

            if (originalVercel !== undefined) {
                process.env.VERCEL = originalVercel;
            }
        });

        it('uses the strict Vercel source with the shared deployed Redis pair', async () => {
            const originalNodeEnv = process.env.NODE_ENV;
            const originalVercel = process.env.VERCEL;
            const originalSourceMode = process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE;
            const originalSecretMode = process.env.TEMPORARY_SESSION_CEILING_SECRET_MODE;
            const originalHmacJson = process.env.TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON;
            const originalUpstashJson = process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON;
            const sourceSegments = testUserId.replace(/-/g, '').slice(0, 24).match(/.{4}/g);
            const source = `2001:db8:${sourceSegments.join(':')}`;
            const req = createMockRequest('GET');
            req.headers['x-vercel-forwarded-for'] = source;
            req.rawHeaders = ['X-Vercel-Forwarded-For', source];
            req.socket.remoteAddress = '169.254.0.1';
            const res = createMockResponse();
            const handler = jest.fn();

            try {
                process.env.NODE_ENV = 'production';
                process.env.VERCEL = '1';
                process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
                process.env.TEMPORARY_SESSION_CEILING_SECRET_MODE = 'vercel';
                process.env.TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON = JSON.stringify({
                    schemaVersion: 1,
                    active: {
                        generation: 1,
                        keyId: 'integration-key-1',
                        key: Buffer.alloc(32, 8).toString('base64url'),
                    },
                    previous: null,
                });
                process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify({
                    schemaVersion: 1,
                    url: process.env.UPSTASH_REDIS_REST_URL,
                    token: process.env.UPSTASH_REDIS_REST_TOKEN,
                });

                await withRateLimit(handler, {
                    requireAuth: false,
                    allowedMethods: ['GET'],
                })(req, res);

                expect(handler).toHaveBeenCalled();
                expect(res.status).not.toHaveBeenCalledWith(403);
                expect(res.status).not.toHaveBeenCalledWith(503);
                expect(JSON.stringify(mockLog.info.mock.calls)).not.toContain(source);
                expect(JSON.stringify(mockLog.warn.mock.calls)).not.toContain(source);
                expect(JSON.stringify(mockLog.error.mock.calls)).not.toContain(source);
            } finally {
                restoreEnvironmentVariable(process.env, 'NODE_ENV', originalNodeEnv);
                restoreEnvironmentVariable(process.env, 'VERCEL', originalVercel);
                restoreEnvironmentVariable(
                    process.env,
                    'TEMPORARY_SESSION_CEILING_SOURCE_MODE',
                    originalSourceMode
                );
                restoreEnvironmentVariable(
                    process.env,
                    'TEMPORARY_SESSION_CEILING_SECRET_MODE',
                    originalSecretMode
                );
                restoreEnvironmentVariable(
                    process.env,
                    'TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON',
                    originalHmacJson
                );
                restoreEnvironmentVariable(
                    process.env,
                    'TEMPORARY_SESSION_CEILING_UPSTASH_JSON',
                    originalUpstashJson
                );
                temporarySessionSecrets.reset();
                redis.resetRedisClient();
            }
        });
    });

    // ===================================================================
    // Redis unavailable → 503 fail-closed (real modules)
    // ===================================================================

    describe('Redis unavailable fail-closed', () => {
        /**
         * Test: Full real pipeline — when Redis REST credentials are wiped
         * and the singleton is reset, the middleware must return 503 instead
         * of falling back to no-limit passthrough.
         *
         * This catches the regression where the retry loop was removed: if
         * anyone re-introduces a silent failure path, this test will catch it.
         */
        it('returns 503 SERVICE_UNAVAILABLE when Redis client is unavailable', async () => {
            const origUrl = process.env.UPSTASH_REDIS_REST_URL;
            const origToken = process.env.UPSTASH_REDIS_REST_TOKEN;

            // Wipe creds and reset the singleton so the next getRedisClient() returns null
            redis.resetRedisClient();
            process.env.UPSTASH_REDIS_REST_URL = '';
            process.env.UPSTASH_REDIS_REST_TOKEN = '';

            try {
                const req = createMockRequest('GET');
                const res = createMockResponse();
                const handler = jest.fn();

                await withRateLimit(handler, {
                    requireAuth: true,
                    allowedMethods: ['GET'],
                })(req, res);

                expect(res.status).toHaveBeenCalledWith(503);
                expect(res.json).toHaveBeenCalledWith(
                    expect.objectContaining({ error: 'SERVICE_UNAVAILABLE' })
                );
                expect(handler).not.toHaveBeenCalled();
            } finally {
                process.env.UPSTASH_REDIS_REST_URL = origUrl;
                process.env.UPSTASH_REDIS_REST_TOKEN = origToken;
                redis.resetRedisClient();
            }
        });
    });

    // ===================================================================
    // Method validation
    // ===================================================================

    describe('method validation', () => {
        it('rejects OPTIONS with 405', async () => {
            const req = createMockRequest('OPTIONS');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: true,
                allowedMethods: ['GET', 'POST'],
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(405);
            expect(handler).not.toHaveBeenCalled();
        });

        it('rejects methods not in allowedMethods with 405', async () => {
            const req = createMockRequest('DELETE');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: true,
                allowedMethods: ['GET', 'POST'],
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(405);
            expect(handler).not.toHaveBeenCalled();
        });
    });
});
