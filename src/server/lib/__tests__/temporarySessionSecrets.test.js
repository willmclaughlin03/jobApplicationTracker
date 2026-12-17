import {
  createTemporarySessionSecrets,
  parseTemporarySessionHmacSecret,
  parseTemporarySessionRedisSecret,
  resolveTemporarySessionSecretMode,
} from '../temporarySessionSecrets.js';

const KEY_ONE = Buffer.alloc(32, 1).toString('base64url');
const KEY_TWO = Buffer.alloc(32, 2).toString('base64url');

/**
 * Builds a strict synthetic HMAC configuration fixture.
 *
 * @param {object} active active key fields
 * @param {object|null} previous previous key fields
 * @returns {object} strict keyring payload
 */
function hmacSecret(active = { generation: 1, keyId: 'gate1-key-1', key: KEY_ONE }, previous = null) {
  return { schemaVersion: 1, active, previous };
}

/**
 * Builds a strict synthetic Redis configuration fixture.
 *
 * @param {string} token synthetic token value
 * @returns {object} strict Redis payload
 */
function redisSecret(token = 'synthetic-token-one') {
  return { schemaVersion: 1, url: 'https://synthetic-gate1.upstash.io', token };
}

/**
 * Builds an explicit Vercel runtime environment with both JSON values.
 *
 * @param {object} [overrides] environment overrides
 * @returns {object} isolated environment snapshot
 */
function vercelEnvironment(overrides = {}) {
  return {
    NODE_ENV: 'production',
    VERCEL: '1',
    TEMPORARY_SESSION_CEILING_SECRET_MODE: 'vercel',
    TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON: JSON.stringify(hmacSecret()),
    TEMPORARY_SESSION_CEILING_UPSTASH_JSON: JSON.stringify(redisSecret()),
    ...overrides,
  };
}

describe('temporarySessionSecrets schemas', () => {
  it('accepts one steady generation and one adjacent bridge pair', () => {
    expect(parseTemporarySessionHmacSecret(hmacSecret()).active.generation).toBe(1);
    expect(parseTemporarySessionHmacSecret(hmacSecret(
      { generation: 2, keyId: 'gate1-key-2', key: KEY_TWO },
      { generation: 1, keyId: 'gate1-key-1', key: KEY_ONE }
    )).previous.generation).toBe(1);
  });

  it.each([
    hmacSecret({ generation: 3, keyId: 'gate1-key-3', key: KEY_TWO }),
    hmacSecret(
      { generation: 2, keyId: 'gate1-key-2', key: KEY_TWO },
      { generation: 0, keyId: 'gate1-key-1', key: KEY_ONE }
    ),
    hmacSecret(
      { generation: 2, keyId: 'same-id', key: KEY_TWO },
      { generation: 1, keyId: 'same-id', key: KEY_ONE }
    ),
    { ...hmacSecret(), extra: true },
  ])('rejects unknown, mismatched, or non-strict keyrings', (payload) => {
    expect(() => parseTemporarySessionHmacSecret(payload)).toThrow(
      'temporary session secrets are unavailable'
    );
  });

  it.each([
    { ...redisSecret(), extra: true },
    { ...redisSecret(), url: 'http://synthetic-gate1.upstash.io' },
    { ...redisSecret(), url: 'https://user:password@synthetic-gate1.upstash.io' },
    { ...redisSecret(), url: 'https://redis.example.test' },
    { ...redisSecret(), url: 'https://synthetic-gate1.upstash.io/path' },
    { ...redisSecret(), token: '' },
    redisSecret(null),
    redisSecret(123),
    redisSecret('x'.repeat(2_049)),
    redisSecret('   '),
    redisSecret(' token'),
    redisSecret('token '),
    redisSecret('tok en'),
    redisSecret('tok\ten'),
    redisSecret('token\r\n'),
    redisSecret('tok\u00a0en'),
    redisSecret('tok\u0000en'),
    redisSecret('tok\u007fen'),
    redisSecret('tok\u009fen'),
  ])('rejects malformed or non-Upstash Redis payloads (case %#)', (payload) => {
    expect(() => parseTemporarySessionRedisSecret(payload)).toThrow(
      'temporary session secrets are unavailable'
    );
  });

  it('rejects malformed and oversized JSON payloads', () => {
    expect(() => parseTemporarySessionRedisSecret('{')).toThrow(
      'temporary session secrets are unavailable'
    );
    expect(() => parseTemporarySessionRedisSecret('x'.repeat(8_193))).toThrow(
      'temporary session secrets are unavailable'
    );
  });

  it('requires explicit Vercel mode and a consistent runtime marker', () => {
    expect(resolveTemporarySessionSecretMode({ env: vercelEnvironment() })).toBe('vercel');
    expect(resolveTemporarySessionSecretMode({
      env: { NODE_ENV: 'production', TEMPORARY_SESSION_CEILING_SECRET_MODE: 'vercel' },
    })).toBeNull();
    expect(resolveTemporarySessionSecretMode({
      env: { NODE_ENV: 'production', VERCEL: '1', TEMPORARY_SESSION_CEILING_SECRET_MODE: 'local' },
    })).toBeNull();
    expect(resolveTemporarySessionSecretMode({
      env: { NODE_ENV: 'test', VERCEL: '1', TEMPORARY_SESSION_CEILING_SECRET_MODE: 'vercel' },
    })).toBeNull();
    expect(resolveTemporarySessionSecretMode({ env: { NODE_ENV: 'production' } })).toBeNull();
  });
});

describe('temporarySessionSecrets instance cache', () => {
  it('atomically freezes both Vercel values and emits configuration success once', async () => {
    const env = vercelEnvironment();
    const onEvent = jest.fn();
    const loader = createTemporarySessionSecrets({ env, onEvent });

    const [first, second] = await Promise.all([
      loader.getRuntimePair(),
      loader.getRuntimePair(),
    ]);

    expect(second).toBe(first);
    expect(first).toMatchObject({
      hmac: { active: { generation: 1, keyId: 'gate1-key-1' }, previous: null },
      redis: { url: 'https://synthetic-gate1.upstash.io', token: 'synthetic-token-one' },
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.hmac)).toBe(true);
    expect(Object.isFrozen(first.redis)).toBe(true);
    expect(Object.isFrozen(first.cacheIdentity)).toBe(true);
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith('configurationSucceeded');
    expect(loader.getSnapshot()).toEqual({ hasCachedPair: true, permanentFailure: false });
  });

  it('ignores environment changes after success until the test reset seam runs', async () => {
    const env = vercelEnvironment();
    const loader = createTemporarySessionSecrets({ env, onEvent: jest.fn() });
    const first = await loader.getRuntimePair();

    env.TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON = JSON.stringify(hmacSecret(
      { generation: 2, keyId: 'gate1-key-2', key: KEY_TWO },
      { generation: 1, keyId: 'gate1-key-1', key: KEY_ONE }
    ));
    env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify(
      redisSecret('synthetic-token-two')
    );

    expect(await loader.getRuntimePair()).toBe(first);
    loader.reset();
    await expect(loader.getRuntimePair()).resolves.toMatchObject({
      hmac: { active: { generation: 2 }, previous: { generation: 1 } },
      redis: { token: 'synthetic-token-two' },
    });
  });

  it('memoizes one sanitized permanent failure and never falls back to standalone Redis values', async () => {
    const secretSentinel = 'never-emit-this-config-sentinel';
    const env = vercelEnvironment({
      TEMPORARY_SESSION_CEILING_UPSTASH_JSON: `{"schemaVersion":1,"token":"${secretSentinel}"}`,
      UPSTASH_REDIS_REST_URL: 'https://fallback.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'standalone-fallback-token',
    });
    const onEvent = jest.fn();
    const loader = createTemporarySessionSecrets({ env, onEvent });

    const firstError = await loader.getRuntimePair().catch((error) => error);
    env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify(redisSecret('corrected-token'));
    const secondError = await loader.getRuntimePair().catch((error) => error);

    expect(firstError).toMatchObject({
      name: 'TemporarySessionSecretsUnavailableError',
      message: 'temporary session secrets are unavailable',
    });
    expect(secondError).toMatchObject({
      name: 'TemporarySessionSecretsUnavailableError',
      message: 'temporary session secrets are unavailable',
    });
    expect(onEvent.mock.calls).toEqual([['configurationFailed']]);
    expect(loader.getSnapshot()).toEqual({ hasCachedPair: false, permanentFailure: true });
    expect(JSON.stringify({
      firstError: { name: firstError.name, message: firstError.message },
      secondError: { name: secondError.name, message: secondError.message },
      renderedErrors: [String(firstError), firstError.stack, String(secondError), secondError.stack],
      events: onEvent.mock.calls,
      snapshot: loader.getSnapshot(),
    })).not.toContain(secretSentinel);

    loader.reset();
    await expect(loader.getRuntimePair()).resolves.toMatchObject({
      redis: { token: 'corrected-token' },
    });
  });

  /**
   * Concurrent readers must share a single Redis-stage failure for valid JSON
   * with an invalid character. Reset must preserve valid Latin-1 bytes even
   * at the maximum token length.
   */
  it.each([
    '\u0001', // Control character
    '\u0100', // First character above Latin-1
    '\u{1f600}', // Surrogate pair
    '\ud800', // Lone surrogate
  ])('retains one sanitized token failure until reset (case %#)', async (invalidCharacter) => {
    const env = vercelEnvironment({
      TEMPORARY_SESSION_CEILING_UPSTASH_JSON: JSON.stringify(redisSecret(`token-sentinel${invalidCharacter}suffix`)),
    });
    const onEvent = jest.fn();
    const loader = createTemporarySessionSecrets({ env, onEvent });
    const results = await Promise.allSettled([loader.getRuntimePair(), loader.getRuntimePair()]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      expect(result.reason).toMatchObject({
        name: 'TemporarySessionSecretsUnavailableError',
        message: 'temporary session secrets are unavailable',
      });
      expect(result.reason.stack).not.toContain('token-sentinel');
    }

    const corrected = 'a+/=._-\u00a1\u00ff'.padEnd(2_048, 'x');
    env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify(redisSecret(corrected));
    await expect(loader.getRuntimePair()).rejects.toThrow('temporary session secrets are unavailable');
    const diagnostics = loader.getDiagnosticSnapshot();
    expect(diagnostics).toMatchObject({
      validationAttempts: 1, validationStage: 'redis', hmacInput: 'present', redisInput: 'present',
      hasCachedPair: false, permanentFailure: true,
    });
    expect(JSON.stringify(diagnostics)).not.toContain('token-sentinel');
    expect(JSON.stringify(diagnostics)).not.toContain(KEY_ONE);
    expect(onEvent.mock.calls).toEqual([['configurationFailed']]);

    loader.reset();
    const pair = await loader.getRuntimePair();
    expect(pair.redis.token === corrected).toBe(true);
    expect(Object.isFrozen(pair.redis)).toBe(true);
    expect(onEvent.mock.calls).toEqual([['configurationFailed'], ['configurationSucceeded']]);
  });

  it('keeps local fixtures instance-stable and reloads them only after reset', async () => {
    let payloads = { hmacSecret: hmacSecret(), redisSecret: redisSecret() };
    const provider = jest.fn(() => payloads);
    const loader = createTemporarySessionSecrets({
      mode: 'local',
      env: { NODE_ENV: 'test' },
      localSecretProvider: provider,
      onEvent: jest.fn(),
    });
    const first = await loader.getRuntimePair();
    payloads = {
      hmacSecret: hmacSecret(
        { generation: 2, keyId: 'gate1-key-2', key: KEY_TWO },
        { generation: 1, keyId: 'gate1-key-1', key: KEY_ONE }
      ),
      redisSecret: redisSecret('synthetic-token-two'),
    };

    expect(await loader.getRuntimePair()).toBe(first);
    expect(provider).toHaveBeenCalledTimes(1);
    loader.reset();
    await expect(loader.getRuntimePair()).resolves.toMatchObject({
      hmac: { active: { generation: 2 } },
      redis: { token: 'synthetic-token-two' },
    });
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it('installs no partial pair when either deployed value is missing', async () => {
    for (const missingName of [
      'TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON',
      'TEMPORARY_SESSION_CEILING_UPSTASH_JSON',
    ]) {
      const env = vercelEnvironment();
      delete env[missingName];
      const loader = createTemporarySessionSecrets({ env, onEvent: jest.fn() });

      await expect(loader.getRuntimePair()).rejects.toThrow(
        'temporary session secrets are unavailable'
      );
      expect(loader.getSnapshot()).toEqual({ hasCachedPair: false, permanentFailure: true });
    }
  });
});

describe('temporarySessionSecrets value-free diagnostics', () => {
  /** First-use capture must precede observers and survive parallel calls without re-reading configuration. */
  it('records real initialization once before telemetry and preserves it across later observations', async () => {
    const env = vercelEnvironment({ TEMPORARY_SESSION_CEILING_UPSTASH_JSON: undefined });
    const read = jest.fn(() => undefined);
    Object.defineProperty(env, 'TEMPORARY_SESSION_CEILING_UPSTASH_JSON', { get: read });
    let atTelemetry;
    const loader = createTemporarySessionSecrets({ env,
      onEvent: () => { atTelemetry = loader.getDiagnosticSnapshot().initialization; } });
    expect(loader.getDiagnosticSnapshot().initialization).toBeNull();
    expect(read).not.toHaveBeenCalled();
    await Promise.allSettled([loader.getRuntimePair(), loader.getRuntimePair(), loader.getRuntimePair()]);
    expect(read).toHaveBeenCalledTimes(1);
    const record = loader.getDiagnosticSnapshot().initialization;
    expect(record).toBe(atTelemetry);
    expect(record).toEqual({ schemaVersion: 1, priorHasCachedPair: false, priorPermanentFailure: false,
      validationAttemptsBefore: 0, validationAttempts: 1, effectiveMode: 'vercel', validationStage: 'redis',
      hmacInput: 'present', redisInput: 'missing', hasCachedPair: false, permanentFailure: true });
    expect(Object.isFrozen(record)).toBe(true);
    expect(() => { record.validationAttempts = 2; }).toThrow();
    expect(JSON.stringify(record)).not.toContain(KEY_ONE);
    loader.reset();
    expect(loader.getDiagnosticSnapshot().initialization).toBeNull();
  });

  /** An instrumentation failure loses evidence only; cache semantics and secret decisions remain unchanged. */
  it.each([true, false])('contains record failures without reconstructing history (success=%s)', async (success) => {
    const loader = createTemporarySessionSecrets({ env: vercelEnvironment(success ? {} : {
      TEMPORARY_SESSION_CEILING_UPSTASH_JSON: undefined }), onEvent: jest.fn() });
    const freeze = Object.freeze;
    let captureAttempts = 0;
    const spy = jest.spyOn(Object, 'freeze').mockImplementation((value) => {
      if (Object.hasOwn(value, 'validationAttemptsBefore')) { captureAttempts++; throw new Error('diagnostic sentinel'); }
      return freeze(value);
    });
    try {
      const results = await Promise.allSettled([loader.getRuntimePair(), loader.getRuntimePair()]);
      expect(results.map((result) => result.status)).toEqual(Array(2).fill(success ? 'fulfilled' : 'rejected'));
      expect(loader.getDiagnosticSnapshot()).toMatchObject({ initialization: null, validationAttempts: 1,
        hasCachedPair: success, permanentFailure: !success });
      expect(captureAttempts).toBe(1);
    } finally { spy.mockRestore(); }
    await loader.getRuntimePair().catch(() => undefined);
    expect(loader.getDiagnosticSnapshot().initialization).toBeNull();
  });
  it.each([
    ['both missing', { TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON: undefined,
      TEMPORARY_SESSION_CEILING_UPSTASH_JSON: undefined }, 'hmac', 'missing', 'missing'],
    ['HMAC missing', { TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON: undefined }, 'hmac', 'missing', 'present'],
    ['HMAC malformed', { TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON: '{' }, 'hmac', 'present', 'present'],
    ['Redis missing', { TEMPORARY_SESSION_CEILING_UPSTASH_JSON: undefined }, 'redis', 'present', 'missing'],
    ['Redis malformed', { TEMPORARY_SESSION_CEILING_UPSTASH_JSON: '{' }, 'redis', 'present', 'present'],
  ])('attributes %s and preserves failure facts without reparsing', async (_name, overrides, stage, hmacInput, redisInput) => {
    const env = vercelEnvironment(overrides);
    const readHmac = jest.fn(() => env.TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON);
    const readRedis = jest.fn(() => env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON);
    const loaderEnv = { ...env };
    Object.defineProperty(loaderEnv, 'TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON', { get: readHmac });
    Object.defineProperty(loaderEnv, 'TEMPORARY_SESSION_CEILING_UPSTASH_JSON', { get: readRedis });
    const randomBytesFunction = jest.fn(() => Buffer.alloc(16, 7));
    const onEvent = jest.fn();
    const loader = createTemporarySessionSecrets({ env: loaderEnv, onEvent, randomBytesFunction });
    await expect(loader.getRuntimePair()).rejects.toThrow('temporary session secrets are unavailable');
    expect(randomBytesFunction).not.toHaveBeenCalled();
    const first = loader.getDiagnosticSnapshot();
    expect(first).toEqual({
      loaderId: '07'.repeat(16), validationAttempts: 1, effectiveMode: 'vercel',
      validationStage: stage, hmacInput, redisInput, hasCachedPair: false, permanentFailure: true,
      initialization: { schemaVersion: 1, priorHasCachedPair: false, priorPermanentFailure: false,
        validationAttemptsBefore: 0, validationAttempts: 1, effectiveMode: 'vercel', validationStage: stage,
        hmacInput, redisInput, hasCachedPair: false, permanentFailure: true },
    });
    env.TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON = JSON.stringify(hmacSecret());
    env.TEMPORARY_SESSION_CEILING_UPSTASH_JSON = JSON.stringify(redisSecret());
    await expect(loader.getRuntimePair()).rejects.toThrow('temporary session secrets are unavailable');
    expect(loader.getDiagnosticSnapshot()).toEqual(first);
    expect(readHmac).toHaveBeenCalledTimes(1);
    expect(readRedis).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls).toEqual([['configurationFailed']]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(randomBytesFunction).toHaveBeenCalledTimes(1);
  });

  it('keeps successful facts stable, contains no payloads and changes attribution at reset', async () => {
    const randomBytesFunction = jest.fn().mockReturnValueOnce(Buffer.alloc(16, 3))
      .mockReturnValueOnce(Buffer.alloc(16, 4));
    const loader = createTemporarySessionSecrets({ env: vercelEnvironment(), onEvent: jest.fn(), randomBytesFunction });
    const pair = await loader.getRuntimePair();
    const first = loader.getDiagnosticSnapshot();
    expect(await loader.getRuntimePair()).toBe(pair);
    expect(loader.getDiagnosticSnapshot()).toEqual(first);
    expect(first).toMatchObject({ validationAttempts: 1, validationStage: 'complete',
      hasCachedPair: true, permanentFailure: false });
    for (const sentinel of [KEY_ONE, 'gate1-key-1', 'synthetic-token-one', 'https://synthetic-gate1.upstash.io']) {
      expect(JSON.stringify(first)).not.toContain(sentinel);
    }
    loader.reset();
    const reset = loader.getDiagnosticSnapshot();
    expect(reset.loaderId).not.toBe(first.loaderId);
    expect(reset).toMatchObject({ validationAttempts: 0, validationStage: 'not_attempted',
      effectiveMode: 'not_attempted', hmacInput: 'not_read', redisInput: 'not_read',
      hasCachedPair: false, permanentFailure: false });
  });

  it('distinguishes mode rejection from payload validation', async () => {
    const loader = createTemporarySessionSecrets({ env: vercelEnvironment({
      TEMPORARY_SESSION_CEILING_SECRET_MODE: 'local',
    }), onEvent: jest.fn() });
    await expect(loader.getRuntimePair()).rejects.toThrow();
    expect(loader.getDiagnosticSnapshot()).toMatchObject({ effectiveMode: 'invalid',
      validationStage: 'mode', hmacInput: 'not_read', redisInput: 'not_read', permanentFailure: true });
  });

  it.each([() => { throw new Error('random sentinel'); }, () => Buffer.alloc(15), () => 'wrong'])(
    'omits unavailable attribution without changing success or retrying randomness (%#)', async (randomBytesFunction) => {
      const random = jest.fn(randomBytesFunction);
      const loader = createTemporarySessionSecrets({ env: vercelEnvironment(), onEvent: jest.fn(), randomBytesFunction: random });
      const pair = await loader.getRuntimePair();
      expect(loader.getDiagnosticSnapshot().loaderId).toBeNull();
      expect(loader.getDiagnosticSnapshot().loaderId).toBeNull();
      expect(await loader.getRuntimePair()).toBe(pair);
      expect(random).toHaveBeenCalledTimes(1);
    });
});
