/**
 * Tests for redis.js
 *
 * Purpose: Verify Redis client configuration that can be tested without a live
 * Upstash instance.
 *
 * Connects to: src/server/lib/redis.js
 */

const mockRedisConstructor = jest.fn();
const TEST_HMAC_KEY = Buffer.alloc(32, 7).toString('base64url');
const { performance } = require('node:perf_hooks');

jest.mock('@upstash/redis', () => ({
    Redis: mockRedisConstructor,
}));

const mockLogger = {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
};

jest.mock('../../../shared/logger.js', () => ({
    logger: mockLogger,
}));

describe('redis.js', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io';
        process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
        mockRedisConstructor.mockImplementation(function MockRedis(config) {
            this.config = config;
            this.ping = jest.fn();
            this.enableAutoPipelining = config.enableAutoPipelining ?? true;
            this.use = jest.fn();
        });
    });

    afterEach(() => {
        process.env = { ...originalEnv };
    });

    /**
     * Test: Redis client receives a request-scoped abort signal factory.
     *
     * Why: Upstash Ratelimit's own timeout is fail-open, so network latency must
     * be bounded at the Redis HTTP client layer where aborts throw and preserve
     * the app's fail-closed rate-limit contract.
     */
    it('configures a per-request timeout signal for Upstash Redis HTTP calls', async () => {
        const redis = require('../redis.js');

        const client = await redis.getRedisClient();

        expect(client).not.toBeNull();
        expect(mockRedisConstructor).toHaveBeenCalledWith(
            expect.objectContaining({
                url: 'https://example.upstash.io',
                token: 'test-token',
                signal: expect.any(Function),
            })
        );

        const signalFactory = mockRedisConstructor.mock.calls[0][0].signal;
        const signal = signalFactory();
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal.aborted).toBe(false);
    });

    /**
     * Invalid Redis tokens fail with a fixed validation reason.
     *
     * Why: credential diagnostics must distinguish bounded token failures
     * without placing any part of the secret token into application logs.
     */
    it.each([
        ['missing', undefined, 'token_missing'],
        ['non-string', { secret: 'non-string-secret' }, 'token_not_string'],
        ['empty', '', 'token_empty'],
        ['oversized', `oversized-secret-${'x'.repeat(2_048)}`, 'token_too_long'],
        ['blank', '   ', 'token_invalid_characters'],
        ['leading space', ' secret', 'token_invalid_characters'],
        ['trailing newline', 'secret\n', 'token_invalid_characters'],
        ['embedded tab', 'secret\tsuffix', 'token_invalid_characters'],
        ['Unicode space', 'secret\u00a0suffix', 'token_invalid_characters'],
        ['control character', 'secret\u009fsuffix', 'token_invalid_characters'],
    ])('rejects a %s Redis token without logging its value', async (_caseName, token, validationError) => {
        const redis = require('../redis.js');
        const runtimePair = Object.freeze({
            redis: Object.freeze({
                url: process.env.UPSTASH_REDIS_REST_URL,
                token,
            }),
            cacheIdentity: Object.freeze({}),
        });

        await expect(redis.getRedisClient(runtimePair)).resolves.toBeNull();
        expect(mockRedisConstructor).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(
            { validationError },
            'Invalid Redis token configuration'
        );
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain('secret');
    });

    /**
     * Invalid URLs retain the existing validation log when the token is invalid too.
     *
     * Why: token validation must not replace the established URL diagnostic or
     * expose token-derived data when both credential fields fail validation.
     */
    it('preserves Redis URL validation logging ahead of token validation', async () => {
        const redis = require('../redis.js');
        const runtimePair = Object.freeze({
            redis: Object.freeze({
                url: 'http://example.upstash.io',
                token: { secret: 'non-string-secret' },
            }),
            cacheIdentity: Object.freeze({}),
        });

        await expect(redis.getRedisClient(runtimePair)).resolves.toBeNull();
        expect(mockRedisConstructor).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(
            { validationError: 'Redis URL must be HTTPS' },
            'Invalid Redis URL configuration'
        );
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain('secret');
    });

    /**
     * A supplied pair can reuse a known cache identity. Validate its current
     * token before lookup so an existing client cannot mask malformed input.
     */
    it('rejects a malformed supplied token even when the client identity is cached', async () => {
        const { getRedisClient } = require('../redis.js');
        const redis = { url: process.env.UPSTASH_REDIS_REST_URL, token: 'a+/=._-'.padEnd(2_048, 'x') };
        const pair = { redis, cacheIdentity: Object.freeze({}) };
        const client = await getRedisClient(pair);
        expect(client.config.token === redis.token).toBe(true);

        const invalid = { ...pair, redis: { ...redis, token: 'secret\u0001suffix' } };
        await expect(getRedisClient(invalid)).resolves.toBeNull();
        expect(mockLogger.error.mock.calls).toEqual([[
            { validationError: 'token_invalid_characters' }, 'Invalid Redis token configuration',
        ]]);
        expect(await getRedisClient(pair) === client).toBe(true);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(1);
    });

    /**
     * Restoring the original local token must recover the same cache identity.
     * An invalid intermediate value must never replace the local snapshot.
     */
    it('keeps malformed standalone tokens out of the snapshot and client cache', async () => {
        process.env.NODE_ENV = 'test';
        delete process.env.VERCEL;
        process.env.TEMPORARY_SESSION_CEILING_SECRET_MODE = 'local';
        const { getRedisClient } = require('../redis.js');
        const original = process.env.UPSTASH_REDIS_REST_TOKEN;
        const client = await getRedisClient();
        expect(client).not.toBeNull();

        for (const token of ['   ', 'secret suffix', 'secret\u007fsuffix']) {
            process.env.UPSTASH_REDIS_REST_TOKEN = token;
            await expect(getRedisClient()).resolves.toBeNull();
            expect(mockLogger.error).toHaveBeenLastCalledWith(
                { validationError: 'token_invalid_characters' }, 'Invalid Redis token configuration'
            );
        }
        process.env.UPSTASH_REDIS_REST_TOKEN = original;
        expect(await getRedisClient() === client).toBe(true);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(1);
    });

    /**
     * Alternating immutable credential identities reuse their retained clients.
     *
     * Why: the temporary-session ceiling and generic rate limiter can alternate
     * identities even when both credential paths remain active in one process.
     */
    it('reuses clients when runtime-pair and generic-local callers alternate', async () => {
        process.env.NODE_ENV = 'test';
        process.env.TEMPORARY_SESSION_CEILING_SECRET_MODE = 'local';
        const redis = require('../redis.js');
        const runtimePair = Object.freeze({
            redis: Object.freeze({
                url: process.env.UPSTASH_REDIS_REST_URL,
                token: process.env.UPSTASH_REDIS_REST_TOKEN,
            }),
            cacheIdentity: Object.freeze({}),
        });

        const runtimeClient = await redis.getRedisClient(runtimePair);
        const genericClient = await redis.getRedisClient();

        expect(genericClient).not.toBe(runtimeClient);
        expect(await redis.getRedisClient(runtimePair)).toBe(runtimeClient);
        expect(await redis.getRedisClient()).toBe(genericClient);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(2);
    });

    /**
     * The identity cache evicts the least-recently-used client at its fixed cap.
     *
     * Why: credential refreshes must not allow retired Redis clients to grow
     * without bound over the lifetime of a server process.
     */
    it('bounds retained Redis clients and evicts the least-recently-used identity', async () => {
        const redis = require('../redis.js');
        const pairs = ['first', 'second', 'third'].map((name) => Object.freeze({
            redis: Object.freeze({
                url: `https://${name}-synthetic.upstash.io`,
                token: `synthetic-token-${name}`,
            }),
            cacheIdentity: Object.freeze({}),
        }));

        const first = await redis.getRedisClient(pairs[0]);
        const second = await redis.getRedisClient(pairs[1]);
        expect(await redis.getRedisClient(pairs[0])).toBe(first);
        await redis.getRedisClient(pairs[2]);

        expect(await redis.getRedisClient(pairs[0])).toBe(first);
        expect(await redis.getRedisClient(pairs[1])).not.toBe(second);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(4);
    });

    /**
     * Deployed Vercel mode may not fall back to standalone Redis credentials.
     */
    it('does not use standalone credentials after deployed configuration fails', async () => {
        process.env.NODE_ENV = 'production';
        process.env.VERCEL = '1';
        process.env.TEMPORARY_SESSION_CEILING_SECRET_MODE = 'vercel';
        delete process.env.TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON;
        delete process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON;
        const redis = require('../redis.js');

        await expect(redis.getRedisClient()).resolves.toBeNull();
        expect(mockRedisConstructor).not.toHaveBeenCalled();
    });

    /** Seeds one deployed pair, distinct from the standalone credentials in beforeEach. */
    function installDeployedPair() {
        process.env.NODE_ENV = 'production';
        process.env.VERCEL = '1';
        process.env.TEMPORARY_SESSION_CEILING_SECRET_MODE = 'vercel';
        process.env.TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON = JSON.stringify({
            schemaVersion: 1,
            active: { generation: 1, keyId: 'gate1-key-1', key: TEST_HMAC_KEY },
            previous: null,
        });
        process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify({
            schemaVersion: 1,
            url: 'https://deployed-synthetic.upstash.io',
            token: 'deployed-token-one',
        });
    }

    /**
     * Keep the standalone fixtures valid during a deployed failure. Correcting
     * the environment and resetting clients must not bypass the loader sentinel.
     */
    it('blocks generic Redis after token rejection until the deployed loader resets', async () => {
        installDeployedPair();
        const valid = process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON;
        process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify({
            ...JSON.parse(valid), token: 'secret suffix',
        });
        const { getRedisClient, resetRedisClient } = require('../redis.js');
        const { temporarySessionSecrets } = require('../temporarySessionSecrets.js');

        await expect(getRedisClient()).resolves.toBeNull();
        process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = valid;
        resetRedisClient();
        await expect(getRedisClient()).resolves.toBeNull();
        expect(temporarySessionSecrets.getSnapshot()).toEqual({ hasCachedPair: false, permanentFailure: true });
        expect(mockRedisConstructor).not.toHaveBeenCalled();
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain('secret suffix');

        temporarySessionSecrets.reset();
        const client = await getRedisClient();
        expect(client.config.token === JSON.parse(valid).token).toBe(true);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(1);
    });

    /** Both startup orders must preserve the per-purpose transport policy on one pair. */
    it.each(['generic', 'temporary'])('isolates deployed clients with %s first', async (first) => {
        installDeployedPair();
        const { getRedisClient, resetRedisClient } = require('../redis.js');
        const { getTemporarySessionRuntimePair } = require('../temporarySessionSecrets.js');
        const pair = await getTemporarySessionRuntimePair();
        const initial = await getRedisClient(first === 'generic' ? undefined : pair);
        const generic = await getRedisClient();
        const temporary = await getRedisClient(pair);

        expect(initial === (first === 'generic' ? generic : temporary)).toBe(true);
        expect(generic === temporary).toBe(false);
        expect(generic.config.retry).toBeUndefined();
        expect(generic.config.automaticDeserialization).toBeUndefined();
        expect(generic.config.responseEncoding).toBeUndefined();
        expect(temporary.config.retry).toEqual({ retries: 0 });
        expect(temporary.config.automaticDeserialization).toBe(false);
        expect(temporary.config.responseEncoding).toBe(false);
        expect(temporary.config.enableAutoPipelining).toBe(true);
        expect(temporary.use).toHaveBeenCalledTimes(1);
        expect(generic.use).not.toHaveBeenCalled();
        const timeout = jest.spyOn(AbortSignal, 'timeout');
        try {
            for (const client of [generic, temporary]) {
                expect(client.config.url === pair.redis.url && client.config.token === pair.redis.token).toBe(true);
                expect(client.config.signal()).not.toBe(client.config.signal());
            }
            expect(timeout.mock.calls).toEqual([[1500], [1500], [1500], [1500]]);
        } finally {
            timeout.mockRestore();
        }
        expect(await getRedisClient(pair) === temporary).toBe(true);
        expect(await getRedisClient() === generic).toBe(true);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(2);

        // The generic hit made the temporary client oldest across both purposes.
        const other = Object.freeze({ ...pair, cacheIdentity: Object.freeze({}) });
        await getRedisClient(other);
        expect(await getRedisClient() === generic).toBe(true);
        const replaced = await getRedisClient(pair);
        expect(replaced === temporary).toBe(false);
        expect(replaced.config.retry).toEqual({ retries: 0 });
        expect(mockRedisConstructor).toHaveBeenCalledTimes(4);

        resetRedisClient();
        expect(await getRedisClient(pair) === replaced).toBe(false);
        expect(await getRedisClient() === generic).toBe(false);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(6);
    });

    /** Concurrent acquisition must install exactly one guarded client for the shared pair. */
    it('keeps concurrent callers isolated by purpose on the same deployed identity', async () => {
        installDeployedPair();
        const { getRedisClient } = require('../redis.js');
        const pair = await require('../temporarySessionSecrets.js').getTemporarySessionRuntimePair();
        const [generic, temporary, again, repeated] = await Promise.all([
            getRedisClient(), getRedisClient(pair), getRedisClient(), getRedisClient(pair),
        ]);
        expect(generic === again && temporary === repeated && generic !== temporary).toBe(true);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(2);
        expect(generic.use).not.toHaveBeenCalled();
        expect(temporary.use).toHaveBeenCalledTimes(1);
    });

    /** Never cache a partially initialized client or expose its constructor failure. */
    it.each(['constructor', 'pipeline', 'middleware'])('fails closed on temporary %s failure', async (stage) => {
        installDeployedPair();
        const { getRedisClient } = require('../redis.js');
        const pair = await require('../temporarySessionSecrets.js').getTemporarySessionRuntimePair();
        /** Simulate a sensitive SDK error during construction or middleware installation. */
        function fail() { throw new Error('private sentinel'); }
        mockRedisConstructor.mockImplementationOnce(stage === 'constructor' ? fail
            : () => ({ enableAutoPipelining: stage !== 'pipeline', use: fail }));
        expect(await getRedisClient(pair)).toBeNull();
        expect(mockLogger.error.mock.calls).toEqual([[
            { reason: 'client_initialization_failed' }, 'Failed to initialize Redis client',
        ]]);
        const recovered = await getRedisClient(pair);
        expect(recovered.use).toHaveBeenCalledTimes(1);
        expect(await getRedisClient(pair) === recovered).toBe(true);
        expect(mockRedisConstructor).toHaveBeenCalledTimes(2);
    });

    /**
     * Generic consumers retain the same immutable Vercel runtime credentials.
     *
     * Why: environment mutation must not split the generic limiter from the
     * temporary-session ceiling during one deployment instance.
     */
    it('uses the memoized Vercel runtime pair for generic consumers', async () => {
        installDeployedPair();
        const redis = require('../redis.js');

        await redis.getRedisClient();
        process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify({
            schemaVersion: 1,
            url: 'https://changed-synthetic.upstash.io',
            token: 'deployed-token-two',
        });
        redis.resetRedisClient();
        await redis.getRedisClient();

        expect(mockRedisConstructor).toHaveBeenCalledTimes(2);
        expect(mockRedisConstructor.mock.calls[0][0]).toMatchObject({
            url: 'https://deployed-synthetic.upstash.io',
            token: 'deployed-token-one',
        });
        expect(mockRedisConstructor.mock.calls[1][0]).toMatchObject({
            url: 'https://deployed-synthetic.upstash.io',
            token: 'deployed-token-one',
        });
    });

    /**
     * Generic-only function instances must rotate the shared configuration event.
     *
     * Why: the singleton records one success or permanent failure, and repeated
     * generic Redis acquisition must emit that bounded result exactly once even
     * when no temporary-session route executes in the same instance.
     */
    it.each([
        ['success', 'configurationSucceeded', false],
        ['failure', 'configurationFailed', true],
    ])('emits one bounded Vercel configuration %s summary for generic-only access', async (
        _caseName,
        expectedEvent,
        shouldFail
    ) => {
        const hmacSentinel = Buffer.alloc(32, 9).toString('base64url');
        const redisUrlSentinel = 'https://generic-observability-sentinel.upstash.io';
        const redisTokenSentinel = 'generic-observability-token-sentinel';
        process.env.NODE_ENV = 'production';
        process.env.VERCEL = '1';
        process.env.TEMPORARY_SESSION_CEILING_SECRET_MODE = 'vercel';
        process.env.TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON = shouldFail
            ? `{"schemaVersion":1,"active":{"key":"${hmacSentinel}"`
            : JSON.stringify({
                schemaVersion: 1,
                active: { generation: 1, keyId: 'generic-key-1', key: hmacSentinel },
                previous: null,
            });
        process.env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify({
            schemaVersion: 1,
            url: redisUrlSentinel,
            token: redisTokenSentinel,
        });
        process.env.NEXT_BUILD_ID = 'generic-build-1';
        process.env.VERCEL_DEPLOYMENT_ID = 'generic-deployment-1';
        let monotonicTime = 0;
        const performanceNowSpy = jest
            .spyOn(performance, 'now')
            .mockImplementation(() => monotonicTime);

        try {
            const redis = require('../redis.js');

            if (shouldFail) {
                await expect(redis.getRedisClient()).resolves.toBeNull();
            } else {
                await expect(redis.getRedisClient()).resolves.not.toBeNull();
            }
            expect(mockLogger.info).not.toHaveBeenCalled();

            monotonicTime = 60_000;
            await redis.getRedisClient();
            monotonicTime = 120_000;
            await redis.getRedisClient();

            const summaryCalls = mockLogger.info.mock.calls.filter(
                ([fields]) => fields?.event === 'temporary_session_ceiling_summary'
            );
            expect(summaryCalls).toHaveLength(1);
            expect(summaryCalls[0]).toEqual([
                expect.objectContaining({
                    reportingWindowMs: 60_000,
                    attribution: expect.objectContaining({
                        buildId: 'generic-build-1',
                        deploymentId: 'generic-deployment-1',
                    }),
                    events: expect.objectContaining({
                        configurationSucceeded: expectedEvent === 'configurationSucceeded' ? 1 : 0,
                        configurationFailed: expectedEvent === 'configurationFailed' ? 1 : 0,
                    }),
                }),
                'Temporary session ceiling summary',
            ]);
            const serializedLogs = JSON.stringify([
                ...mockLogger.info.mock.calls,
                ...mockLogger.warn.mock.calls,
                ...mockLogger.error.mock.calls,
                ...mockLogger.debug.mock.calls,
            ]);
            expect(serializedLogs).not.toContain(hmacSentinel);
            expect(serializedLogs).not.toContain(redisUrlSentinel);
            expect(serializedLogs).not.toContain(redisTokenSentinel);
        } finally {
            performanceNowSpy.mockRestore();
        }
    });
});
