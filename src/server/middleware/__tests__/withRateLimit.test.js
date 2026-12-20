/**
 * Tests for withRateLimit middleware
 *
 * Purpose: Verify rate limiting middleware correctly identifies clients,
 * validates IPs, handles edge cases, and returns proper error responses
 *
 * Connects to: server/middleware/withRateLimit.js
 *
 * Test coverage:
 * - normalizeIp: IPv4/IPv6 validation, format rejection, length caps
 * - extractIdentifier: Auth user extraction, IP fallback, null on invalid
 * - withRateLimit: Header setting, 429/503/403 responses, error codes
 * - Double auth prevention: req._rateLimitUser caching
 * - allowedMethods guard: fail-closed default, quota protection
 */

const mockGetUserFromRequest = jest.fn();
jest.mock('../../lib/supabaseServer.js', () => ({
    AUTH_ERROR_CODES: {
        AUTH_INVALID: 'AUTH_INVALID',
        AUTH_NOT_FOUND: 'AUTH_NOT_FOUND',
        AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE',
    },
    getUserFromRequest: mockGetUserFromRequest,
}));

const mockCheckRateLimit = jest.fn();
jest.mock('../../lib/rateLimit.js', () => ({
    checkRateLimit: mockCheckRateLimit,
}));

const mockValidateCsrfToken = jest.fn().mockReturnValue(true);
// Stub out csrf.js so the module-level CSRF_SECRET check doesn't throw.
// CSRF behaviour is tested separately in withRateLimit.csrf.test.js.
jest.mock('../../lib/csrf.js', () => ({
    validateCsrfToken: mockValidateCsrfToken,
}));

const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../../shared/logger.js', () => ({
    logger: {
        info: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        child: jest.fn(() => mockLog),
    },
    attachRequestLogger: jest.fn((req) => {
        req.log = mockLog;
        return 'test-request-id';
    }),
}));

const { withRateLimit } = require('../withRateLimit.js');
const { ERROR_MESSAGES } = require('../../../shared/errors.js');
const {
    legacySourceIdentifier,
} = require('../../../testSupport/redisTestKey.js');

describe('withRateLimit middleware', () => {
    const mockUser = { id: 'user-abc-123', email: 'test@example.com' };
    const originalNodeEnv = process.env.NODE_ENV;
    const originalRequestDurationLogAll = process.env.REQUEST_DURATION_LOG_ALL;
    const originalVercel = process.env.VERCEL;
    const originalSourceMode = process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE;

    const createMockRequest = (method, headers = {}, socket = {}, rawHeaders = []) => ({
        method,
        headers: {
            authorization: 'Bearer valid-token',
            ...headers,
        },
        socket: {
            remoteAddress: '192.168.1.1',
            ...socket,
        },
        rawHeaders,
    });

    const createMockResponse = () => {
        const res = {
            statusCode: 200,
            headersSent: false,
            json: jest.fn().mockReturnThis(),
            setHeader: jest.fn(),
            removeHeader: jest.fn(),
            end: jest.fn().mockReturnThis(),
        };
        res.status = jest.fn((statusCode) => {
            res.statusCode = statusCode;
            return res;
        });
        return res;
    };

    /**
     * Finds the structured request-duration log emitted by the middleware.
     *
     * Purpose: observability tests need to ignore unrelated warning/error logs
     * and assert only the Axiom-facing duration event shape.
     *
     * @returns {Array|undefined} The matching logger call tuple, if emitted.
     */
    function getRequestDurationLogCall() {
        return mockLog.info.mock.calls.find(
            ([logData, message]) => logData?.event === 'api_request_duration' && message === 'API request duration'
        );
    }

    /**
     * Verifies the exact protected-response cache policy on a response mock.
     *
     * Purpose: all protected middleware exits share one frozen cache contract,
     * so individual failure-path tests should assert the same exact value.
     *
     * @param {object} res - Response mock whose setHeader calls are observable.
     * @returns {void}
     */
    function expectPrivateNoStore(res) {
        expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    }

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.NODE_ENV = 'test';
        delete process.env.VERCEL;
        delete process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE;
        mockGetUserFromRequest.mockResolvedValue({ user: mockUser, error: null, supabaseClient: { auth: { getUser: jest.fn() } } });
        mockCheckRateLimit.mockResolvedValue({
            success: true,
            limit: 20,
            remaining: 19,
            reset: Date.now() + 3600000,
            window: 'hourly',
        });
        mockValidateCsrfToken.mockReturnValue(true);
    });

    afterEach(() => {
        if (originalNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = originalNodeEnv;
        }
        if (originalRequestDurationLogAll === undefined) {
            delete process.env.REQUEST_DURATION_LOG_ALL;
        } else {
            process.env.REQUEST_DURATION_LOG_ALL = originalRequestDurationLogAll;
        }
        if (originalVercel === undefined) {
            delete process.env.VERCEL;
        } else {
            process.env.VERCEL = originalVercel;
        }
        if (originalSourceMode === undefined) {
            delete process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE;
        } else {
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = originalSourceMode;
        }
        jest.restoreAllMocks();
    });

    // =========================================================================
    // normalizeIp validation (findings a + e)
    // =========================================================================
    describe('IP validation and normalization (requireAuth: false)', () => {
        /**
         * Test: Valid IPv4 addresses pass through normalizeIp
         * Edge case: Verifies the regex accepts standard dotted-quad format
         * Note: IP path only reachable with requireAuth: false (public routes)
         */
        it('should accept valid IPv4 addresses', async () => {
            const req = createMockRequest('GET', {}, { remoteAddress: '10.0.0.1' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('10.0.0.1'),
                expect.any(String),
                expect.any(String)
            );
        });

        /**
         * Test: IPv4-mapped IPv6 addresses get prefix stripped
         * Edge case: Node.js often reports IPv4 connections as ::ffff:x.x.x.x
         */
        it('should strip ::ffff: prefix from IPv4-mapped IPv6', async () => {
            const req = createMockRequest('GET', {}, { remoteAddress: '::ffff:192.168.1.1' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('192.168.1.1'),
                expect.any(String),
                expect.any(String)
            );
        });

        /**
         * Test: Valid IPv6 addresses are accepted
         * Edge case: compressed colon notation must canonicalize from the socket
         */
        it('should accept valid IPv6 addresses', async () => {
            const req = createMockRequest('GET', {}, { remoteAddress: '2001:db8::1' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('2001:db8::1'),
                expect.any(String),
                expect.any(String)
            );
        });

        /**
         * Test: Arbitrary strings are rejected
         * Security: Prevents spoofed headers from creating arbitrary rate limit keys
         */
        it('should reject non-IP strings', async () => {
            const req = createMockRequest(
                'GET',
                {},
                { remoteAddress: "'; DROP TABLE users;--" }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    error: 'UNIDENTIFIABLE_CLIENT',
                })
            );
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: Extremely long strings are rejected
         * Security: Prevents memory abuse via oversized rate limit keys
         */
        it('should reject IPs longer than 45 characters', async () => {
            const longString = 'a'.repeat(46);
            const req = createMockRequest(
                'GET',
                {},
                { remoteAddress: longString }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: Malformed dotted-quad values are rejected
         * Security: Regex-shaped IPv4 strings with invalid octets must not become rate-limit keys
         */
        it('should reject malformed IPv4 strings that only look like addresses', async () => {
            const req = createMockRequest(
                'GET',
                {},
                { remoteAddress: '999.999.999.999' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: Empty strings are rejected
         * Edge case: Header present but empty value
         */
        it('should reject empty string IPs', async () => {
            const req = createMockRequest(
                'GET',
                {},
                { remoteAddress: '' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(handler).not.toHaveBeenCalled();
        });
    });

    // =========================================================================
    // extractIdentifier and double auth (findings b + c)
    // =========================================================================
    describe('identifier extraction', () => {
        /**
         * Test: Authenticated users get user-based identifier
         * Verifies: user:{id} format used for auth users
         */
        it('should use user ID for authenticated requests', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                `user:${mockUser.id}`,
                expect.any(String),
                expect.any(String)
            );
        });

        /**
         * Test: Auth result cached on req._rateLimitUser (finding b)
         * Prevents: Double auth call when handler also needs user object
         */
        it('should attach authenticated user to req._rateLimitUser', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(req._rateLimitUser).toEqual(mockUser);
            expect(req._supabaseClient).toBeDefined();
        });

        /**
         * Test: Public routes use IP-based identifier
         * Verifies: versioned canonical source format used with requireAuth: false
         */
        it('should use IP for public routes (requireAuth: false)', async () => {
            const req = createMockRequest('GET', {}, { remoteAddress: '10.0.0.5' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('10.0.0.5'),
                expect.any(String),
                expect.any(String)
            );
        });

        /**
         * Test: No valid identifier returns 403 on public routes (finding c)
         * Prevents: Shared 'anonymous' bucket that rate-limits all unidentified users
         */
        it('should return 403 when no valid IP on public route', async () => {
            const req = createMockRequest(
                'GET',
                {},
                { remoteAddress: undefined }
            );
            delete req.headers['x-real-ip'];
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    error: 'UNIDENTIFIABLE_CLIENT',
                })
            );
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: the strict Vercel source feeds the versioned generic identity.
         */
        it('uses the singleton Vercel source and ignores every fallback', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-vercel-forwarded-for': '203.0.113.1', 'x-forwarded-for': '10.0.0.1' },
                { remoteAddress: '169.254.0.1' },
                ['X-Vercel-Forwarded-For', '203.0.113.1']
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('203.0.113.1'),
                expect.any(String),
                expect.any(String)
            );
        });
    });

    // =========================================================================
    // Vercel source extraction security
    // =========================================================================
    describe('Vercel source extraction security', () => {

        /**
         * Test: Vercel mode with no trusted header returns 403 with no socket fallback.
         */
        it('returns 403 in Vercel mode when the trusted header is absent', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                {},
                { remoteAddress: '169.254.0.1' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'UNIDENTIFIABLE_CLIENT' })
            );
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: Vercel source values containing a port fail closed.
         */
        it('rejects a port-bearing Vercel source', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-vercel-forwarded-for': '198.51.100.42:12345' },
                { remoteAddress: '169.254.0.1' },
                ['X-Vercel-Forwarded-For', '198.51.100.42:12345']
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: x-forwarded-for is never a deployed fallback.
         */
        it('rejects x-forwarded-for when the trusted Vercel source is absent', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-forwarded-for': '10.0.0.1, 192.168.1.1, 203.0.113.50' },
                { remoteAddress: '169.254.0.1' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: malformed Vercel source values fail closed.
         */
        it('rejects malformed x-vercel-forwarded-for values', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-vercel-forwarded-for': '999.999.999.999' },
                { remoteAddress: '169.254.0.1' },
                ['X-Vercel-Forwarded-For', '999.999.999.999']
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        it('rejects x-forwarded-for arrays without throwing', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-forwarded-for': ['10.0.0.1, 192.168.1.1', '203.0.113.50'] },
                { remoteAddress: '169.254.0.1' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        it('should reject malformed rightmost x-forwarded-for entries', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-forwarded-for': '10.0.0.1, 999.999.999.999' },
                { remoteAddress: '169.254.0.1' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        it('fails closed on normalized arrays and repeated raw Vercel headers', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-vercel-forwarded-for': ['203.0.113.1', '203.0.113.2'] },
                { remoteAddress: '169.254.0.1' },
                [
                    'X-Vercel-Forwarded-For', '203.0.113.1',
                    'x-vercel-forwarded-for', '203.0.113.2',
                ]
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: spoofed x-forwarded-for lists cannot create a generic identity.
         */
        it('rejects spoofed x-forwarded-for prefix entries', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-forwarded-for': '1.2.3.4, 203.0.113.99' },
                { remoteAddress: '169.254.0.1' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        it.each([
            ['raw and normalized disagreement',
                { 'x-vercel-forwarded-for': '203.0.113.10' },
                ['X-Vercel-Forwarded-For', '203.0.113.11']],
            ['comma list',
                { 'x-vercel-forwarded-for': '203.0.113.10, 203.0.113.11' },
                ['X-Vercel-Forwarded-For', '203.0.113.10, 203.0.113.11']],
            ['surrounding whitespace',
                { 'x-vercel-forwarded-for': ' 203.0.113.10' },
                ['X-Vercel-Forwarded-For', ' 203.0.113.10']],
            ['casing-created raw duplicate',
                { 'x-vercel-forwarded-for': '203.0.113.10' },
                [
                    'X-Vercel-Forwarded-For', '203.0.113.10',
                    'x-vercel-forwarded-for', '203.0.113.10',
                ]],
        ])('rejects %s through the complete wrapper', async (_label, headers, rawHeaders) => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                headers,
                { remoteAddress: '169.254.0.1' },
                rawHeaders
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        it('fails closed when Vercel mode and runtime configuration contradict', async () => {
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'local';
            const req = createMockRequest(
                'GET',
                { 'x-vercel-forwarded-for': '203.0.113.20' },
                { remoteAddress: '169.254.0.1' },
                ['X-Vercel-Forwarded-For', '203.0.113.20']
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
        });

        it('does not place the source or serialized identifier into logs', async () => {
            const address = '203.0.113.77';
            const identifier = legacySourceIdentifier(address);
            process.env.NODE_ENV = 'production';
            process.env.VERCEL = '1';
            process.env.TEMPORARY_SESSION_CEILING_SOURCE_MODE = 'vercel';
            const req = createMockRequest(
                'GET',
                { 'x-vercel-forwarded-for': address },
                { remoteAddress: '169.254.0.1' },
                ['X-Vercel-Forwarded-For', address]
            );
            const res = createMockResponse();

            await withRateLimit(jest.fn(), {
                requireAuth: false,
                allowedMethods: ['GET'],
            })(req, res);

            const serializedLogs = JSON.stringify({
                info: mockLog.info.mock.calls,
                warn: mockLog.warn.mock.calls,
                error: mockLog.error.mock.calls,
                debug: mockLog.debug.mock.calls,
            });
            expect(serializedLogs).not.toContain(address);
            expect(serializedLogs).not.toContain(identifier);
            expect(serializedLogs).not.toContain('source:v1:');
        });

        /**
         * Test: explicit local/test mode uses socket.remoteAddress.
         * Context: No proxy in local dev, socket address is the real client.
         */
        it('should use socket.remoteAddress in local dev', async () => {
            const req = createMockRequest(
                'GET',
                { 'x-vercel-forwarded-for': '203.0.113.1' },
                { remoteAddress: '127.0.0.1' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('127.0.0.1'),
                expect.any(String),
                expect.any(String)
            );
            // The Vercel header must not be used in local/test mode.
            expect(mockCheckRateLimit).not.toHaveBeenCalledWith(
                legacySourceIdentifier('203.0.113.1'),
                expect.any(String),
                expect.any(String)
            );
            expect(handler).toHaveBeenCalled();
        });

        /**
         * Test: forwarding headers are ignored in local dev.
         * Security: In local dev, proxy headers could be from a different tool
         * and should not override the direct socket connection.
         */
        it('should ignore x-forwarded-for in local dev and use socket', async () => {
            const req = createMockRequest(
                'GET',
                { 'x-forwarded-for': '203.0.113.99' },
                { remoteAddress: '10.0.0.7' }
            );
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('10.0.0.7'),
                expect.any(String),
                expect.any(String)
            );
            expect(handler).toHaveBeenCalled();
        });
    });

    // =========================================================================
    // Error codes and response format (finding f)
    // =========================================================================
    describe('error response format', () => {
        /**
         * Test: 429 response uses short error code, not full message
         * Fixes: Clients can programmatically distinguish error types
         */
        it('should return short error code for rate limit exceeded', async () => {
            mockCheckRateLimit.mockResolvedValue({
                success: false,
                limit: 20,
                remaining: 0,
                reset: Date.now() + 1000,
                window: 'hourly',
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(429);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    error: 'RATE_LIMIT_EXCEEDED',
                })
            );
        });

        /**
         * Test: 503 response uses short error code
         */
        it('should return short error code for service unavailable', async () => {
            mockCheckRateLimit.mockResolvedValue({
                success: false,
                unavailable: true,
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    error: 'SERVICE_UNAVAILABLE',
                })
            );
        });

        /**
         * Test: Unexpected errors return 503 with short code
         */
        it('should return SERVICE_UNAVAILABLE on unexpected errors', async () => {
            mockCheckRateLimit.mockRejectedValue(new Error('Redis connection failed'));
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    error: 'SERVICE_UNAVAILABLE',
                })
            );
        });
    });

    // =========================================================================
    // Rate limit headers and passthrough
    // =========================================================================
    describe('rate limit headers', () => {
        /**
         * Test: Rate limit headers are set on successful responses
         */
        it('should set rate limit headers on response', async () => {
            const resetTime = Date.now() + 3600000;
            mockCheckRateLimit.mockResolvedValue({
                success: true,
                limit: 20,
                remaining: 19,
                reset: resetTime,
                window: 'hourly',
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', 20);
            expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', 19);
            expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Reset', resetTime);
            expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Window', 'hourly');
        });

        /**
         * Test: Retry-After header set on 429 responses
         */
        it('should set Retry-After header when rate limited', async () => {
            mockCheckRateLimit.mockResolvedValue({
                success: false,
                limit: 20,
                remaining: 0,
                reset: Date.now() + 30000,
                window: 'hourly',
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.setHeader).toHaveBeenCalledWith(
                'Retry-After',
                expect.any(Number)
            );
        });
    });

    // =========================================================================
    // Request-duration observability
    // =========================================================================
    describe('request-duration observability', () => {
        /**
         * Test: Successful protected requests emit structured duration metadata.
         * Verifies: Axiom-facing logs include method, operation, status, request
         * id, duration, rate-limit window, and skipped=false without body data.
         */
        it('logs duration metadata for successful protected requests', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn((innerReq, innerRes) => innerRes.status(200).json({ data: true }));

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            const durationLog = getRequestDurationLogCall();
            expect(durationLog).toBeDefined();
            expect(durationLog[0]).toEqual(
                expect.objectContaining({
                    event: 'api_request_duration',
                    requestId: 'test-request-id',
                    method: 'GET',
                    operation: 'read',
                    statusCode: 200,
                    durationMs: expect.any(Number),
                    rateLimitWindow: 'hourly',
                    rateLimitSkipped: false,
                })
            );
        });

        /**
         * Test: Duration logging survives failed rate-limit checks.
         * Verifies: Redis/unavailable responses still produce timing evidence
         * without invoking the wrapped handler or requiring a successful window.
         */
        it('logs duration metadata when the rate-limit check is unavailable', async () => {
            mockCheckRateLimit.mockResolvedValue({ success: false, unavailable: true });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(handler).not.toHaveBeenCalled();
            const durationLog = getRequestDurationLogCall();
            expect(durationLog[0]).toEqual(
                expect.objectContaining({
                    event: 'api_request_duration',
                    method: 'GET',
                    operation: 'read',
                    statusCode: 503,
                    rateLimitWindow: null,
                    rateLimitSkipped: false,
                })
            );
        });

        /**
         * Test: Emergency skip paths annotate the duration log.
         * Verifies: skipped rate limiting is observable without calling Redis.
         */
        it('logs when a request skips Redis-backed rate limiting', async () => {
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn((innerReq, innerRes) => innerRes.status(503).json({
                data: null,
                error: 'BILLING_CHECKOUT_DISABLED',
            }));

            await withRateLimit(handler, {
                allowedMethods: ['POST'],
                operation: 'billing_write',
                skipRateLimitWhen: () => true,
            })(req, res);

            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            const durationLog = getRequestDurationLogCall();
            expect(durationLog[0]).toEqual(
                expect.objectContaining({
                    operation: 'billing_write',
                    statusCode: 503,
                    rateLimitWindow: null,
                    rateLimitSkipped: true,
                })
            );
        });

        /**
         * Test: Production sampling suppresses ordinary fast 2xx timing logs.
         * Verifies: head-based sampling controls log volume when neither slow
         * duration nor 5xx status forces an event.
         */
        it('suppresses unsampled fast successful requests in production', async () => {
            process.env.NODE_ENV = 'production';
            jest.spyOn(Math, 'random').mockReturnValue(0.5);
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn((innerReq, innerRes) => innerRes.status(200).json({ data: true }));

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(getRequestDurationLogCall()).toBeUndefined();
        });

        /**
         * Test: Explicit pre-production all-log mode bypasses sampling.
         * Verifies: deployed pre-production builds can log every duration event
         * even when NODE_ENV is production-shaped.
         */
        it('logs all production-shaped requests when the duration all-log flag is enabled', async () => {
            process.env.NODE_ENV = 'production';
            process.env.REQUEST_DURATION_LOG_ALL = 'true';
            jest.spyOn(Math, 'random').mockReturnValue(0.5);
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn((innerReq, innerRes) => innerRes.status(200).json({ data: true }));

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            const durationLog = getRequestDurationLogCall();
            expect(durationLog[0]).toEqual(
                expect.objectContaining({
                    statusCode: 200,
                    rateLimitWindow: 'hourly',
                    rateLimitSkipped: false,
                })
            );
        });

        /**
         * Test: Production 5xx responses bypass sampling.
         * Verifies: error responses stay observable even when the request was
         * outside the sampled head-based cohort.
         */
        it('logs unsampled 5xx requests in production', async () => {
            process.env.NODE_ENV = 'production';
            jest.spyOn(Math, 'random').mockReturnValue(0.5);
            mockCheckRateLimit.mockResolvedValue({ success: false, unavailable: true });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            const durationLog = getRequestDurationLogCall();
            expect(durationLog[0]).toEqual(
                expect.objectContaining({
                    statusCode: 503,
                    rateLimitSkipped: false,
                })
            );
        });

        /**
         * Test: Production slow requests bypass sampling.
         * Verifies: high-latency 2xx requests remain visible even when the
         * request did not hit the 1% head sample.
         */
        it('logs unsampled slow successful requests in production', async () => {
            process.env.NODE_ENV = 'production';
            jest.spyOn(Math, 'random').mockReturnValue(0.5);
            jest.spyOn(Date, 'now')
                .mockReturnValueOnce(1000)
                .mockReturnValueOnce(2501);
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn((innerReq, innerRes) => innerRes.status(200).json({ data: true }));

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            const durationLog = getRequestDurationLogCall();
            expect(durationLog[0]).toEqual(
                expect.objectContaining({
                    statusCode: 200,
                    durationMs: 1501,
                    rateLimitWindow: 'hourly',
                })
            );
        });
    });

    // =========================================================================
    // Method handling
    // =========================================================================
    describe('unmapped methods', () => {
        /**
         * Test: OPTIONS returns 405 without rate limiting or calling handler
         * Edge case: OPTIONS is not in allowedMethods, so it is rejected
         * before any auth or rate-limit work is performed
         */
        it('should return 405 for OPTIONS without rate limiting', async () => {
            const req = createMockRequest('OPTIONS');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler)(req, res);

            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(405);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'METHOD_NOT_ALLOWED' }));
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: HEAD with no allowedMethods returns 405 (fail-closed default)
         * Verifies: Unmapped or undeclared methods are rejected before quota
         */
        it('should return 405 for other unmapped methods', async () => {
            const req = createMockRequest('HEAD');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler)(req, res);

            expect(res.status).toHaveBeenCalledWith(405);
            expect(handler).not.toHaveBeenCalled();
        });
    });

    // =========================================================================
    // Retry-After edge cases
    // =========================================================================
    describe('Retry-After calculation', () => {
        /**
         * Test: Retry-After defaults to 60s when reset is null
         * Edge case: checkRateLimit may return null reset on certain failures
         */
        it('should default Retry-After to 60 when reset is null', async () => {
            mockCheckRateLimit.mockResolvedValue({
                success: false,
                limit: 20,
                remaining: 0,
                reset: null,
                window: 'hourly',
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.setHeader).toHaveBeenCalledWith('Retry-After', 60);
            expect(res.status).toHaveBeenCalledWith(429);
        });

        /**
         * Test: Retry-After clamps to 0 when reset is in the past
         * Edge case: Math.max(0, ...) prevents negative Retry-After values
         */
        it('should clamp Retry-After to 0 when reset is in the past', async () => {
            mockCheckRateLimit.mockResolvedValue({
                success: false,
                limit: 20,
                remaining: 0,
                reset: Date.now() - 10000,
                window: 'hourly',
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.setHeader).toHaveBeenCalledWith('Retry-After', 0);
        });
    });

    // =========================================================================
    // Handler passthrough on success
    // =========================================================================
    describe('successful passthrough', () => {
        /**
         * Test: Handler receives original req and res on success
         * Verifies: Middleware doesn't swallow the request
         */
        it('should call handler with req and res when rate limit passes', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(handler).toHaveBeenCalledWith(req, res);
            expect(handler).toHaveBeenCalledTimes(1);
        });

        /**
         * Test: Handler is NOT called when rate limited
         * Verifies: 429 response short-circuits the request
         */
        it('should not call handler when rate limited', async () => {
            mockCheckRateLimit.mockResolvedValue({
                success: false,
                limit: 20,
                remaining: 0,
                reset: Date.now() + 1000,
                window: 'hourly',
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(handler).not.toHaveBeenCalled();
        });
    });

    // =========================================================================
    // requireAuth: true (protected routes) — auth failure behavior
    // =========================================================================
    describe('requireAuth: true (protected routes)', () => {
        /**
         * After permitted metering, deny access once and preserve only cookie
         * cleanup already requested by authentication for an invalid session.
         */
        it.each([
            { errorCode: 'AUTH_NOT_FOUND', cookies: [] },
            {
                errorCode: 'AUTH_INVALID',
                cookies: ['test-a=; Max-Age=0; Path=/', 'test-b=; Max-Age=0; Path=/'],
            },
        ])('returns a private 401 without retry for $errorCode', async ({ errorCode, cookies }) => {
            /** Simulate auth writing any required deletions before reporting denial. */
            mockGetUserFromRequest.mockImplementationOnce(async (_req, response) => {
                if (cookies.length) response.setHeader('Set-Cookie', [...cookies]);
                return { user: null, error: 'Synthetic auth denial', errorCode };
            });
            const req = createMockRequest('GET', {}, { remoteAddress: '10.0.0.1' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('10.0.0.1'),
                'free',
                'auth'
            );
            expect(handler).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledTimes(1);
            expect(res.status).toHaveBeenCalledWith(401);
            expect(res.json).toHaveBeenCalledTimes(1);
            expect(res.json.mock.calls[0][0]).toStrictEqual({
                data: null,
                error: 'UNAUTHORIZED',
                message: ERROR_MESSAGES.UNAUTHORIZED,
            });
            expect(res.end).not.toHaveBeenCalled();

            const headers = new Map();
            const cookieWrites = [];
            for (const [name, value] of res.setHeader.mock.calls) {
                const header = name.toLowerCase();
                headers.set(header, value);
                if (header === 'set-cookie') cookieWrites.push(value);
            }
            expect(headers.get('cache-control')).toBe('private, no-store');
            expect(headers.has('retry-after')).toBe(false);
            expect(cookieWrites).toStrictEqual(cookies.length ? [cookies] : []);
            expect(res.removeHeader).not.toHaveBeenCalledWith(
                expect.stringMatching(/^(set-cookie|cache-control)$/i)
            );
        });

        it('should return 429 when protected-route auth failures exhaust the IP auth bucket', async () => {
            const reset = Date.now() + 60000;
            mockGetUserFromRequest.mockResolvedValue({ user: null, error: 'No auth' });
            mockCheckRateLimit.mockResolvedValueOnce({
                success: false,
                limit: 15,
                remaining: 0,
                reset,
                window: 'hourly',
            });
            const req = createMockRequest('GET', {}, { remoteAddress: '10.0.0.1' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                legacySourceIdentifier('10.0.0.1'),
                'free',
                'auth'
            );
            expect(res.status).toHaveBeenCalledWith(429);
            expect(res.setHeader).toHaveBeenCalledWith('Retry-After', 60);
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: Auth service crash returns 503, does NOT fall back to IP
         * Verifies: Even when auth throws, protected routes don't degrade to IP
         */
        it('should return 503 when getUserFromRequest throws on protected route', async () => {
            mockGetUserFromRequest.mockRejectedValue(new Error('Auth service down'));
            const req = createMockRequest('GET', {}, { remoteAddress: '10.0.0.99' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(res.setHeader).toHaveBeenCalledWith('Retry-After', 5);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'SERVICE_UNAVAILABLE' })
            );
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
            expect(mockLog.error).toHaveBeenCalledWith(
                expect.objectContaining({ event: 'auth_backend_unavailable', method: 'GET' }),
                'Auth service error on protected route'
            );
        });

        /**
         * Test: Structured auth-unavailable results return 503 with Retry-After
         * Verifies: Backend outages are not flattened into unauthenticated 401s
         */
        it('should return 503 when auth result is AUTH_UNAVAILABLE', async () => {
            mockGetUserFromRequest.mockResolvedValue({
                user: null,
                error: 'Authentication service unavailable',
                errorCode: 'AUTH_UNAVAILABLE',
            });
            const req = createMockRequest('GET', {}, { remoteAddress: '10.0.0.99' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(res.setHeader).toHaveBeenCalledWith('Retry-After', 5);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'SERVICE_UNAVAILABLE' })
            );
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
            expect(mockLog.error).toHaveBeenCalledWith(
                expect.objectContaining({ event: 'auth_backend_unavailable', method: 'GET' }),
                'Auth backend unavailable on protected route'
            );
        });

        /**
         * Test: _rateLimitUser is NOT set when auth fails on protected route
         * Verifies: No stale user data leaks into the request
         */
        it('should not set _rateLimitUser when auth fails', async () => {
            mockGetUserFromRequest.mockResolvedValue({ user: null, error: 'No auth' });
            const req = createMockRequest('GET', {}, { remoteAddress: '10.0.0.1' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(req._rateLimitUser).toBeUndefined();
        });
    });

    // =========================================================================
    // HTTP method → operation mapping
    // =========================================================================
    describe('HTTP method mapping', () => {
        /**
         * Test: All mapped methods trigger rate limiting with correct operation
         * Verifies: POST→insert, PUT→update, PATCH→update, DELETE→delete
         */
        it.each([
            ['POST', 'insert'],
            ['PUT', 'update'],
            ['PATCH', 'update'],
            ['DELETE', 'delete'],
            ['GET', 'read'],
        ])('should map %s to %s operation', async (method, operation) => {
            const req = createMockRequest(method);
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: [method] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                `user:${mockUser.id}`,
                'free',
                operation
            );
        });
    });

    // =========================================================================
    // setRateLimitHeaders edge cases
    // =========================================================================
    describe('rate limit header edge cases', () => {
        /**
         * Test: remaining=0 still sets the header (falsy but valid)
         * Edge case: 0 is falsy in JS but is a meaningful value
         */
        it('should set X-RateLimit-Remaining when remaining is 0', async () => {
            mockCheckRateLimit.mockResolvedValue({
                success: true,
                limit: 20,
                remaining: 0,
                reset: Date.now() + 1000,
                window: 'hourly',
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', 0);
        });

        /**
         * Test: limit=0 still sets the header (falsy but valid)
         * Edge case: A tier could theoretically have a 0 limit
         */
        it('should set X-RateLimit-Limit when limit is 0', async () => {
            mockCheckRateLimit.mockResolvedValue({
                success: true,
                limit: 0,
                remaining: 0,
                reset: Date.now() + 1000,
                window: 'hourly',
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', 0);
        });
    });

    // =========================================================================
    // Handler throws — error propagation behavior
    // =========================================================================
    describe('handler error propagation', () => {
        /**
         * Test: When the wrapped async handler rejects, middleware catches it
         * and returns 500 INTERNAL_SERVER_ERROR (not leaked to Next.js)
         */
        it('should return 500 when handler throws an Error', async () => {
            const error = new Error('Handler exploded');
            const handler = jest.fn().mockRejectedValue(error);
            const req = createMockRequest('GET');
            const res = createMockResponse();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(handler).toHaveBeenCalledWith(req, res);
            expect(res.status).toHaveBeenCalledWith(500);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'INTERNAL_SERVER_ERROR' })
            );
        });

        /**
         * Test: Non-Error throws (e.g. string) are also caught
         */
        it('should return 500 when handler throws a non-Error value', async () => {
            const handler = jest.fn().mockRejectedValue('string error');
            const req = createMockRequest('GET');
            const res = createMockResponse();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(500);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'INTERNAL_SERVER_ERROR' })
            );
        });

        /**
         * Test: Handler error is logged with context for observability
         */
        it('should log handler errors with method and operation context', async () => {
            const error = new Error('Handler exploded');
            const handler = jest.fn().mockRejectedValue(error);
            const req = createMockRequest('GET');
            const res = createMockResponse();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(mockLog.error).toHaveBeenCalledWith(
                expect.objectContaining({ err: error, method: 'GET' }),
                'Unhandled handler error'
            );
        });

        /**
         * Test: If handler partially sent response before throwing,
         * middleware does not attempt to send again (avoids ERR_HTTP_HEADERS_SENT)
         */
        it('should not send error response when headers already sent', async () => {
            const handler = jest.fn().mockRejectedValue(new Error('Mid-stream crash'));
            const req = createMockRequest('GET');
            const res = createMockResponse();
            res.headersSent = true;

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            // Should NOT attempt to send a response
            expect(res.status).not.toHaveBeenCalled();
            // Should close the connection cleanly
            expect(res.end).toHaveBeenCalled();
        });

        /**
         * Test: Handler rejecting with undefined is still caught and returns 500
         */
        it('should return 500 when handler rejects with undefined', async () => {
            const handler = jest.fn().mockRejectedValue(undefined);
            const req = createMockRequest('GET');
            const res = createMockResponse();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(500);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'INTERNAL_SERVER_ERROR' })
            );
        });

        /**
         * Test: Handler error response does not leak internal details
         */
        it('should not include stack traces in handler error responses', async () => {
            const handler = jest.fn().mockRejectedValue(new Error('Secret internal detail'));
            const req = createMockRequest('GET');
            const res = createMockResponse();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            const responseBody = res.json.mock.calls[0][0];
            const serialized = JSON.stringify(responseBody);
            expect(serialized).not.toContain('Secret internal detail');
            expect(serialized).not.toContain('at ');
            expect(serialized).not.toContain('.js:');
        });

        /**
         * Test: Middleware-level errors (Redis) still return 503 and log correctly
         */
        it('should not include stack traces in middleware error responses', async () => {
            mockCheckRateLimit.mockRejectedValue(new Error('Redis connection failed'));
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            const responseBody = res.json.mock.calls[0][0];
            const serialized = JSON.stringify(responseBody);
            expect(serialized).not.toContain('Redis connection failed');
            expect(serialized).not.toContain('at ');
            expect(serialized).not.toContain('.js:');
        });

        /**
         * Test: checkRateLimit throw is caught and results in 503 (fail-closed)
         * One-time logging happens in redis.js, not in the middleware.
         */
        it('should return 503 when checkRateLimit throws', async () => {
            mockCheckRateLimit.mockRejectedValue(new Error('Redis connection failed'));
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(handler).not.toHaveBeenCalled();
        });

        it('should let emergency handlers skip Redis-backed rate limit checks after auth and CSRF', async () => {
            mockCheckRateLimit.mockRejectedValue(new Error('Redis connection failed'));
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn((innerReq, innerRes) => innerRes.status(503).json({
                data: null,
                error: 'BILLING_CHECKOUT_DISABLED',
                message: 'Checkout is temporarily unavailable.',
            }));

            await withRateLimit(handler, {
                allowedMethods: ['POST'],
                operation: 'billing_write',
                skipRateLimitWhen: () => true,
            })(req, res);

            expect(mockGetUserFromRequest).toHaveBeenCalled();
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).toHaveBeenCalledWith(req, res);
            expect(res.status).toHaveBeenCalledWith(503);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    error: 'BILLING_CHECKOUT_DISABLED',
                })
            );
        });
    });

    // =========================================================================
    // IP whitespace rejection
    // =========================================================================
    describe('IP normalization edge cases (requireAuth: false)', () => {
        /**
         * Test: Leading/trailing whitespace in a local source fails closed.
         * Edge case: canonical source bytes never normalize ambiguous padding.
         */
        it('should reject whitespace around IP addresses', async () => {
            const req = createMockRequest('GET', {}, { remoteAddress: '  10.0.0.1  ' });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { requireAuth: false, allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });
    });

    // =========================================================================
    // allowedMethods guard (fail-closed behaviour)
    // =========================================================================
    describe('allowedMethods guard (fail-closed)', () => {
        /**
         * Test: allowedMethods omitted → 405 for any mapped method, no auth, no quota
         * Verifies: Fail-closed default — developers must explicitly declare what
         * methods a route accepts, preventing silent quota drain on mis-routed requests
         */
        it('should return 405 and skip auth and quota when allowedMethods is not provided', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler)(req, res);

            expect(res.status).toHaveBeenCalledWith(405);
            expect(mockGetUserFromRequest).not.toHaveBeenCalled();
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: Empty allowedMethods array → 405
         * Edge case: Explicit empty array is still fail-closed
         */
        it('should return 405 when allowedMethods is an empty array', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: [] })(req, res);

            expect(res.status).toHaveBeenCalledWith(405);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: Method not in allowedMethods → 405, no quota consumed, no auth
         * Core fix: Prevents quota drain from mis-routed mapped methods
         * (e.g. DELETE /api/jobs draining delete quota before route returns 405)
         */
        it('should return 405 and skip quota when method is not in allowedMethods', async () => {
            const req = createMockRequest('DELETE');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET', 'POST'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(405);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(mockGetUserFromRequest).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Test: Method in allowedMethods → proceeds through auth, quota, and handler
         * Verifies: Happy path still works with allowedMethods declared
         */
        it('should proceed when method is in allowedMethods', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalled();
            expect(handler).toHaveBeenCalledWith(req, res);
        });

        /**
         * Test: Only methods listed in allowedMethods are permitted
         * Verifies: Method-level granularity — POST allowed, GET rejected on same config
         */
        it('should only permit methods listed in allowedMethods', async () => {
            const handler = jest.fn();

            const postReq = createMockRequest('POST');
            const postRes = createMockResponse();
            await withRateLimit(handler, { allowedMethods: ['POST'] })(postReq, postRes);

            const getReq = createMockRequest('GET');
            const getRes = createMockResponse();
            await withRateLimit(handler, { allowedMethods: ['POST'] })(getReq, getRes);

            expect(handler).toHaveBeenCalledTimes(1);
            expect(getRes.status).toHaveBeenCalledWith(405);
            expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
        });
    });

    // =========================================================================
    // Admin tier selection + non-admin probing fallback
    // =========================================================================
    describe('admin tier selection', () => {
        /**
         * Test: Admin user + admin operation → uses ADMIN tier
         * Why: Admin quotas must apply only when both the user role and the
         *      requested operation are admin-scoped.
         */
        it('should use admin tier when admin user calls an admin operation', async () => {
            mockGetUserFromRequest.mockResolvedValue({
                user: { id: 'admin-1', app_metadata: { role: 'admin' } },
                error: null,
                supabaseClient: { auth: { getUser: jest.fn() } },
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                allowedMethods: ['GET'],
                operation: 'admin_read',
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                'user:admin-1',
                'admin',
                'admin_read'
            );
        });

        /**
         * Test: Admin user + non-admin operation → still uses FREE tier
         * Prevents: Admins implicitly getting inflated quotas on normal CRUD
         */
        it('should use free tier when admin user calls a non-admin operation', async () => {
            mockGetUserFromRequest.mockResolvedValue({
                user: { id: 'admin-2', app_metadata: { role: 'admin' } },
                error: null,
                supabaseClient: { auth: { getUser: jest.fn() } },
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, { allowedMethods: ['GET'] })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                'user:admin-2',
                'free',
                'read'
            );
        });

        it('should use paid tier when a subscribed admin user calls billing_write', async () => {
            mockGetUserFromRequest.mockResolvedValue({
                user: {
                    id: 'admin-3',
                    app_metadata: { role: 'admin' },
                    billing: { subscribed: true },
                },
                error: null,
                supabaseClient: { auth: { getUser: jest.fn() } },
            });
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                allowedMethods: ['POST'],
                operation: 'billing_write',
                csrfProtect: false,
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                'user:admin-3',
                'paid',
                'billing_write'
            );
        });

        /**
         * Test: Admin users do not bypass billing_write into admin tier logic
         * Billing routes must stay on the explicit billing quotas unless the
         * operation is admin_read or admin_write.
         */
        it('should keep admin users on free tier behavior for billing_write operations', async () => {
            mockGetUserFromRequest.mockResolvedValue({
                user: { id: 'admin-3', app_metadata: { role: 'admin' } },
                error: null,
                supabaseClient: { auth: { getUser: jest.fn() } },
            });
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                allowedMethods: ['POST'],
                operation: 'billing_write',
                csrfProtect: false,
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                'user:admin-3',
                'free',
                'billing_write'
            );
        });

        /**
         * Test: Non-admin user + admin operation → falls back to AUTH quota
         * Security: Repeated probing of admin endpoints by non-admins is throttled
         *           under the FREE:auth bucket. The route-level 403 still blocks
         *           access; rate limiting prevents enumeration abuse.
         */
        it('should fall back to free:auth when non-admin probes an admin operation', async () => {
            mockGetUserFromRequest.mockResolvedValue({
                user: { id: 'user-1', app_metadata: { role: 'user' } },
                error: null,
                supabaseClient: { auth: { getUser: jest.fn() } },
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                allowedMethods: ['GET'],
                operation: 'admin_write',
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                'user:user-1',
                'free',
                'auth'
            );
        });

        /**
         * Test: User with no app_metadata.role is treated as non-admin
         * Edge case: Missing/undefined metadata must not leak admin access
         */
        it('should treat user with no role metadata as non-admin when probing admin op', async () => {
            mockGetUserFromRequest.mockResolvedValue({
                user: { id: 'user-2' }, // no app_metadata
                error: null,
                supabaseClient: { auth: { getUser: jest.fn() } },
            });
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                allowedMethods: ['GET'],
                operation: 'admin_read',
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                'user:user-2',
                'free',
                'auth'
            );
        });
    });

    // =========================================================================
    // operationByMethod per-method mapping
    // =========================================================================
    describe('operationByMethod mapping', () => {
        /**
         * Test: operationByMethod overrides the derived METHOD_TO_OPERATIONS
         * Use case: A route that accepts both GET and POST but wants both treated
         *           as a single operation category (e.g. 'auth').
         */
        it('should use operationByMethod entry for the request method', async () => {
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                allowedMethods: ['GET', 'POST'],
                operationByMethod: { GET: 'read', POST: 'auth' },
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                expect.any(String),
                'free',
                'auth'
            );
        });

        /**
         * Test: operationByMethod takes precedence over operation override
         * Verifies the precedence chain:
         *   operationByMethod > operationOverride > METHOD_TO_OPERATIONS
         */
        it('should prefer operationByMethod over operation override', async () => {
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                allowedMethods: ['POST'],
                operation: 'insert',
                operationByMethod: { POST: 'auth' },
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                expect.any(String),
                'free',
                'auth'
            );
        });

        /**
         * Test: operationByMethod miss falls through to operation override
         * Edge case: A partial operationByMethod map does not clobber fallbacks
         */
        it('should fall through to operation override when method not in operationByMethod', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                allowedMethods: ['GET', 'POST'],
                operation: 'auth',
                operationByMethod: { POST: 'insert' },
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledWith(
                expect.any(String),
                'free',
                'auth'
            );
        });
    });

    describe('pre-rate-limit guard boundary', () => {
        /**
         * Method and operation validation must finish before an opt-in guard.
         */
        it.each([
            ['OPTIONS', ['GET'], 'auth'],
            ['POST', ['GET'], 'auth'],
            ['CUSTOM', ['CUSTOM'], null],
        ])('does not invoke the guard for invalid method/operation case %s', async (
            method,
            allowedMethods,
            operation
        ) => {
            const preRateLimitGuard = jest.fn(() => ({ allowed: true }));
            const req = createMockRequest(method);
            const res = createMockResponse();

            await withRateLimit(jest.fn(), {
                requireAuth: false,
                allowedMethods,
                operation,
                preRateLimitGuard,
                writePreRateLimitGuardResponse: jest.fn(),
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(405);
            expect(preRateLimitGuard).not.toHaveBeenCalled();
            expect(mockGetUserFromRequest).not.toHaveBeenCalled();
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
        });

        /**
         * Public identity, skip logic, Redis, and the handler must follow the guard.
         */
        it('runs an allowed guard before the public-route pipeline', async () => {
            const order = [];
            const req = { method: 'GET', headers: {}, socket: {} };
            Object.defineProperty(req.socket, 'remoteAddress', {
                get: () => {
                    order.push('identity');
                    return '192.0.2.100';
                },
            });
            const res = createMockResponse();
            const preRateLimitGuard = jest.fn(() => {
                order.push('guard');
                return { allowed: true };
            });
            const skipRateLimitWhen = jest.fn(() => {
                order.push('skip');
                return false;
            });
            mockCheckRateLimit.mockImplementation(async () => {
                order.push('redis');
                return { success: true };
            });
            const handler = jest.fn(() => {
                order.push('handler');
            });

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard,
                writePreRateLimitGuardResponse: jest.fn(),
                skipRateLimitWhen,
            })(req, res);

            expect(order).toEqual(['guard', 'skip', 'identity', 'redis', 'handler']);
        });

        /**
         * An exact public skip bypasses every legacy identity and Redis read.
         */
        it('bypasses public identity and generic Redis only for exact true', async () => {
            const identityRead = jest.fn(() => {
                throw new Error('identity must not be read');
            });
            const req = { method: 'GET', headers: {}, socket: {} };
            Object.defineProperty(req.socket, 'remoteAddress', { get: identityRead });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard: () => ({ allowed: true }),
                writePreRateLimitGuardResponse: jest.fn(),
                skipRateLimitWhen: () => true,
            })(req, res);

            expect(identityRead).not.toHaveBeenCalled();
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).toHaveBeenCalledWith(req, res);
        });

        /**
         * Skip exceptions and non-boolean results remain sanitized and fail closed.
         */
        it.each([
            ['exception', () => { throw new Error('synthetic skip failure'); }, 'callback_error', 'synthetic skip failure'],
            ['null', () => null, 'result_not_boolean', null],
            ['truthy string', () => 'true', 'result_not_boolean', null],
        ])('returns 503 before public identity for a malformed %s skip', async (
            _label,
            skip,
            expectedCause,
            expectedErrorMessage
        ) => {
            const identityRead = jest.fn(() => '192.0.2.102');
            const req = { method: 'GET', headers: {}, socket: {} };
            Object.defineProperty(req.socket, 'remoteAddress', { get: identityRead });
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard: () => ({ allowed: true }),
                writePreRateLimitGuardResponse: jest.fn(),
                skipRateLimitWhen: skip,
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('synthetic skip failure');
            expect(identityRead).not.toHaveBeenCalled();
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
            const [skipLogContext] = mockLog.error.mock.calls.find(
                ([context]) => context.event === 'rate_limit_skip_invalid'
            );
            expect(skipLogContext).toEqual(expect.objectContaining({ cause: expectedCause }));
            if (expectedErrorMessage) {
                expect(skipLogContext.err).toEqual(expect.objectContaining({
                    message: expectedErrorMessage,
                }));
            } else {
                expect(skipLogContext).not.toHaveProperty('err');
            }
        });

        /**
         * Protected malformed skips fail closed after authenticated CSRF validation.
         */
        it('returns a sanitized 503 for a throwing protected-route skip', async () => {
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn();
            const skipError = new Error('protected synthetic skip failure');
            const skipRateLimitWhen = jest.fn(() => {
                throw skipError;
            });

            await withRateLimit(handler, {
                requireAuth: true,
                allowedMethods: ['POST'],
                operation: 'auth',
                preRateLimitGuard: () => ({ allowed: true }),
                writePreRateLimitGuardResponse: jest.fn(),
                skipRateLimitWhen,
            })(req, res);

            expect(mockGetUserFromRequest).toHaveBeenCalledWith(req, res);
            expect(mockValidateCsrfToken).toHaveBeenCalledWith(req, mockUser.id);
            expect(skipRateLimitWhen).toHaveBeenCalledWith(req);
            expect(res.status).toHaveBeenCalledWith(503);
            expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain(
                'protected synthetic skip failure'
            );
            expect(mockLog.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    event: 'rate_limit_skip_invalid',
                    cause: 'callback_error',
                    err: skipError,
                }),
                'Rate limit skip evaluation failed'
            );
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Protected auth, CSRF, Redis, and handler work must also occur strictly
         * after an allowed guard.
         */
        it('runs a billing-style protected skip after auth and CSRF', async () => {
            const order = [];
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const preRateLimitGuard = jest.fn(() => {
                order.push('guard');
                return { allowed: true };
            });
            mockGetUserFromRequest.mockImplementation(async () => {
                order.push('auth');
                return { user: mockUser, error: null, supabaseClient: {} };
            });
            mockValidateCsrfToken.mockImplementation(() => {
                order.push('csrf');
                return true;
            });
            mockCheckRateLimit.mockImplementation(async () => {
                order.push('redis');
                return { success: true };
            });
            const skipRateLimitWhen = jest.fn(() => {
                order.push('skip');
                return true;
            });
            const handler = jest.fn(() => {
                order.push('handler');
            });

            await withRateLimit(handler, {
                allowedMethods: ['POST'],
                operation: 'auth',
                preRateLimitGuard,
                writePreRateLimitGuardResponse: jest.fn(),
                skipRateLimitWhen,
            })(req, res);

            expect(order).toEqual(['guard', 'auth', 'csrf', 'skip', 'handler']);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
        });

        /**
         * Valid 429 and 503 rejections must be written without downstream work.
         */
        it.each([
            [{ allowed: false, statusCode: 429, reason: 'limit_exceeded', retryAfterSeconds: 12 }, 429],
            [{ allowed: false, statusCode: 503, reason: 'source_unavailable' }, 503],
        ])('short-circuits a valid guard rejection with status %s', async (decision, statusCode) => {
            const identityRead = jest.fn(() => '192.0.2.101');
            const req = { method: 'GET', headers: {}, socket: {} };
            Object.defineProperty(req.socket, 'remoteAddress', { get: identityRead });
            const res = createMockResponse();
            const handler = jest.fn();
            const skipRateLimitWhen = jest.fn();
            const writer = jest.fn((_request, response) => {
                response.status(statusCode).json({ error: 'guard rejection' });
                response.headersSent = true;
                return response;
            });

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard: () => decision,
                writePreRateLimitGuardResponse: writer,
                skipRateLimitWhen,
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(statusCode);
            expect(identityRead).not.toHaveBeenCalled();
            expect(mockGetUserFromRequest).not.toHaveBeenCalled();
            expect(mockValidateCsrfToken).not.toHaveBeenCalled();
            expect(skipRateLimitWhen).not.toHaveBeenCalled();
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Synchronous and asynchronous guard exceptions must use the legacy 503.
         */
        it.each([
            ['throws', () => { throw new Error('guard failure'); }],
            ['rejects', () => Promise.reject(new Error('guard rejection'))],
        ])('fails closed when the guard %s', async (_description, preRateLimitGuard) => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard,
                writePreRateLimitGuardResponse: jest.fn(),
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(res.json).toHaveBeenCalledWith({
                data: null,
                error: 'SERVICE_UNAVAILABLE',
                message: 'Service temporarily unavailable. Please try again later.',
            });
            expect(mockLog.error).toHaveBeenCalledWith({
                event: 'pre_rate_limit_guard_failure',
                reason: 'guard_error',
            }, 'Pre-rate-limit guard failed closed');
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Missing and malformed decisions cannot be delegated to a route writer.
         */
        it.each([
            null,
            undefined,
            {},
            [],
            { allowed: false, statusCode: 503 },
            { allowed: false, statusCode: 400, reason: 'invalid_status' },
            { allowed: false, statusCode: 503, reason: 'INVALID REASON' },
            { allowed: false, statusCode: 503, reason: 'a'.repeat(65) },
            { allowed: false, statusCode: 429, reason: 'limit_exceeded' },
            { allowed: false, statusCode: 429, reason: 'limit_exceeded', retryAfterSeconds: 0 },
            {
                allowed: false,
                statusCode: 429,
                reason: 'limit_exceeded',
                retryAfterSeconds: Number.MAX_SAFE_INTEGER + 1,
            },
        ])('fails closed for malformed guard decision %#', async (decision) => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();
            const writer = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard: () => decision,
                writePreRateLimitGuardResponse: writer,
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(mockLog.error).toHaveBeenCalledWith({
                event: 'pre_rate_limit_guard_failure',
                reason: 'invalid_decision',
            }, 'Pre-rate-limit guard failed closed');
            expect(writer).not.toHaveBeenCalled();
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Supplying only one callable boundary option is a fail-closed configuration error.
         */
        it.each([
            [{ preRateLimitGuard: () => ({ allowed: true }) }],
            [{ writePreRateLimitGuardResponse: jest.fn() }],
            [{ preRateLimitGuard: true, writePreRateLimitGuardResponse: jest.fn() }],
            [{ preRateLimitGuard: jest.fn(), writePreRateLimitGuardResponse: true }],
        ])('fails closed for incomplete guard configuration %#', async (guardOptions) => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                ...guardOptions,
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(mockLog.error).toHaveBeenCalledWith({
                event: 'pre_rate_limit_guard_failure',
                reason: 'invalid_configuration',
            }, 'Pre-rate-limit guard failed closed');
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Writer exceptions, rejections, and silent completion must become a
         * clean retry-free 503 while the response remains replaceable.
         */
        it.each([
            ['throws', () => { throw new Error('writer failure'); }, 'writer_error'],
            ['rejects', () => Promise.reject(new Error('writer rejection')), 'writer_error'],
            ['returns without writing', () => undefined, 'writer_incomplete'],
        ])('fails closed when the response writer %s', async (
            _description,
            writer,
            failureReason
        ) => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();
            res.setHeader('Retry-After', 60);

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard: () => ({
                    allowed: false,
                    statusCode: 503,
                    reason: 'source_unavailable',
                }),
                writePreRateLimitGuardResponse: writer,
            })(req, res);

            expect(res.removeHeader).toHaveBeenCalledWith('Retry-After');
            expect(res.status).toHaveBeenCalledWith(503);
            expect(mockLog.error).toHaveBeenCalledWith({
                event: 'pre_rate_limit_guard_failure',
                reason: failureReason,
            }, 'Pre-rate-limit guard failed closed');
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * A writer that fails after committing headers may only close the stream.
         */
        it('ends a partially started response instead of writing a second envelope', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard: () => ({
                    allowed: false,
                    statusCode: 503,
                    reason: 'source_unavailable',
                }),
                writePreRateLimitGuardResponse: (_request, response) => {
                    response.headersSent = true;
                    throw new Error('partial writer failure');
                },
            })(req, res);

            expect(res.end).toHaveBeenCalledTimes(1);
            expect(mockLog.error).toHaveBeenCalledWith({
                event: 'pre_rate_limit_guard_failure',
                reason: 'writer_error',
            }, 'Pre-rate-limit guard failed closed');
            expect(res.status).not.toHaveBeenCalled();
            expect(res.json).not.toHaveBeenCalled();
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Guard-owned fields cannot impersonate the middleware Redis-skip sentinel.
         */
        it('ignores forged skip metadata on an allowed guard decision', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard: () => ({ allowed: true, skipped: true }),
                writePreRateLimitGuardResponse: jest.fn(),
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
            expect(handler).toHaveBeenCalledTimes(1);
        });

        /**
         * The generic seam may await an allowed guard without changing downstream behavior.
         */
        it('continues after an asynchronous allowed guard', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                operation: 'auth',
                preRateLimitGuard: async () => ({ allowed: true }),
                writePreRateLimitGuardResponse: jest.fn(),
            })(req, res);

            expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
            expect(handler).toHaveBeenCalledTimes(1);
        });

        /**
         * Route-owned cache policy must cover middleware responses as well as handlers.
         */
        it('applies an opted-in Cache-Control header before middleware work', async () => {
            const req = createMockRequest('POST');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
                cacheControl: 'private, no-store',
            })(req, res);

            expect(res.setHeader.mock.calls[0]).toEqual([
                'Cache-Control',
                'private, no-store',
            ]);
            expect(res.statusCode).toBe(405);
            expect(mockCheckRateLimit).not.toHaveBeenCalled();
            expect(handler).not.toHaveBeenCalled();
        });

        /**
         * Routes that do not opt in retain their original headers and pipeline.
         */
        it('does not add a global Cache-Control header for unrelated routes', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            const handler = jest.fn();

            await withRateLimit(handler, {
                requireAuth: false,
                allowedMethods: ['GET'],
            })(req, res);

            expect(res.setHeader).not.toHaveBeenCalledWith('Cache-Control', expect.anything());
            expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
            expect(handler).toHaveBeenCalledTimes(1);
        });
    });

    describe('protected cache policy', () => {
        it.each([
            ['OPTIONS method rejection', 'OPTIONS', async () => {}],
            ['unsupported method rejection', 'DELETE', async () => {}],
            ['signed-out authentication', 'GET', async () => {
                mockGetUserFromRequest.mockResolvedValue({
                    user: null,
                    error: 'User not found',
                    errorCode: 'AUTH_NOT_FOUND',
                });
            }],
            ['authentication backend unavailability', 'GET', async () => {
                mockGetUserFromRequest.mockResolvedValue({
                    user: null,
                    error: 'Authentication service unavailable',
                    errorCode: 'AUTH_UNAVAILABLE',
                });
            }],
            ['CSRF rejection', 'POST', async () => {
                mockValidateCsrfToken.mockReturnValue(false);
            }],
            ['rate-limit rejection', 'GET', async () => {
                mockCheckRateLimit.mockResolvedValue({
                    success: false,
                    limit: 20,
                    remaining: 0,
                    reset: Date.now() + 1000,
                    window: 'hourly',
                });
            }],
            ['Redis unavailability', 'GET', async () => {
                mockCheckRateLimit.mockResolvedValue({ success: false, unavailable: true });
            }],
            ['handler success', 'GET', async () => {}],
            ['handler exception', 'GET', async () => {}],
        ])('sets private no-store before %s', async (scenario, method, configure) => {
            await configure();
            const req = createMockRequest(method);
            const res = createMockResponse();
            const handler = scenario === 'handler exception'
                ? jest.fn().mockRejectedValue(new Error('handler failed'))
                : jest.fn();

            await withRateLimit(handler, {
                requireAuth: true,
                allowedMethods: ['GET', 'POST'],
            })(req, res);

            expect(res.setHeader.mock.calls[0]).toEqual([
                'Cache-Control',
                'private, no-store',
            ]);
            expectPrivateNoStore(res);
        });

        it('sets private no-store on protected source-identification failure', async () => {
            mockGetUserFromRequest.mockResolvedValue({
                user: null,
                error: 'User not found',
                errorCode: 'AUTH_NOT_FOUND',
            });
            const req = createMockRequest(
                'GET',
                {},
                { remoteAddress: 'not-an-ip-address' }
            );
            const res = createMockResponse();

            await withRateLimit(jest.fn(), { allowedMethods: ['GET'] })(req, res);

            expect(res.status).toHaveBeenCalledWith(403);
            expectPrivateNoStore(res);
        });

        it.each([
            ['invalid guard decision', {
                preRateLimitGuard: () => ({ allowed: false, statusCode: 503 }),
                writePreRateLimitGuardResponse: jest.fn(),
            }],
            ['invalid protected skip', {
                skipRateLimitWhen: () => 'not-a-boolean',
            }],
        ])('sets private no-store on %s failure', async (_scenario, extraOptions) => {
            const req = createMockRequest('GET');
            const res = createMockResponse();

            await withRateLimit(jest.fn(), {
                requireAuth: true,
                allowedMethods: ['GET'],
                ...extraOptions,
            })(req, res);

            expect(res.status).toHaveBeenCalledWith(503);
            expectPrivateNoStore(res);
        });

        it('prevents a protected route from downgrading the cache policy', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();

            await withRateLimit(jest.fn(), {
                requireAuth: true,
                allowedMethods: ['GET'],
                cacheControl: 'public, max-age=3600',
            })(req, res);

            expect(res.setHeader.mock.calls[0]).toEqual([
                'Cache-Control',
                'private, no-store',
            ]);
            expect(res.setHeader).not.toHaveBeenCalledWith(
                'Cache-Control',
                'public, max-age=3600'
            );
        });

        it('does not attempt to rewrite cache policy after headers have started', async () => {
            const req = createMockRequest('GET');
            const res = createMockResponse();
            res.headersSent = true;

            await withRateLimit(jest.fn(), { allowedMethods: ['GET'] })(req, res);

            expect(res.setHeader).not.toHaveBeenCalledWith(
                'Cache-Control',
                expect.anything()
            );
        });

        it('keeps public routes unchanged unless they explicitly opt into no-store', async () => {
            const defaultReq = createMockRequest('GET');
            const defaultRes = createMockResponse();

            await withRateLimit(jest.fn(), {
                requireAuth: false,
                allowedMethods: ['GET'],
            })(defaultReq, defaultRes);

            expect(defaultRes.setHeader).not.toHaveBeenCalledWith(
                'Cache-Control',
                expect.anything()
            );

            const optedInReq = createMockRequest('POST');
            const optedInRes = createMockResponse();
            await withRateLimit(jest.fn(), {
                requireAuth: false,
                allowedMethods: ['GET'],
                cacheControl: 'private, no-store',
            })(optedInReq, optedInRes);

            expect(optedInRes.setHeader.mock.calls[0]).toEqual([
                'Cache-Control',
                'private, no-store',
            ]);
            expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
        });
    });
});
