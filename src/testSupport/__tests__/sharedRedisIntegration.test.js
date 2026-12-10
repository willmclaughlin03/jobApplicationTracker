const { Redis } = require('@upstash/redis');
const { Ratelimit } = require('@upstash/ratelimit');
const { performance } = require('node:perf_hooks');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const { createSharedRedisIntegration, SHARED_REDIS_LIMITS } = require('../sharedRedisIntegration.js');
const { exerciseExpiringRedisTestKey } = require('../redisTestKey.js');
const { createSharedRedisRecovery } = require('../sharedRedisRecovery.js');

const TARGET = { url: 'https://redis.example.invalid', token: 'offline-placeholder' };
const PRIVATE = 'private-provider-detail';
const SHA = '472e55443b62f60d0991028456c57815a387066d';
const originalFetch = global.fetch;
let wire;
let values;
let windows;
let scriptLoaded;
let intercept;
let trustedSequence = 0;

/** Encode results as the actual SDK's default Upstash base64 response format. */
function encode(value) {
  if (typeof value === 'string') return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) return value.map(encode);
  return value;
}

/** Return an in-memory HTTP response; this fixture never invokes a network API. */
function response(body) {
  return new Response(JSON.stringify(body), { status: 200 });
}

/** Model the reviewed commands to check real SDK serialization and key ownership. */
function execute(command) {
  const [name, key] = command;
  if (name === 'set') { values.set(key, command[2]); windows.set(key, Number(command[4]) * 1000); return 'OK'; }
  if (name === 'get') return values.get(key) ?? null;
  if (name === 'exists') return values.has(key) ? 1 : 0;
  if (name === 'del') return values.delete(key) ? 1 : 0;
  if (name === 'ping') return 'PONG';
  if (name === 'eval' || name === 'evalsha') {
    expect(command[2]).toBe(2);
    expect(command[4]).toBe('');
    const actualKey = command[3];
    const next = (values.get(actualKey) || 0) + Number(command[7]);
    values.set(actualKey, next);
    if (next === 1) windows.set(actualKey, Number(command[6]));
    return [next, Number(command[5])];
  }
  throw new Error('Unexpected offline command');
}

/** Simulate a cold script cache and otherwise process each exact serialized command. */
function reply(command) {
  if (command[0] === 'evalsha' && !scriptLoaded) return { error: `NOSCRIPT ${PRIVATE}` };
  if (command[0] === 'eval') scriptLoaded = true;
  return { result: encode(execute(command)) };
}

/** Build a distinct suite owner using only synthetic configuration and lower bounds. */
function scope(overrides = {}) {
  return createSharedRedisIntegration({ runId: 'offline-123-1', suite: 'offline', ...TARGET, ...overrides });
}

/** Give each trusted test its own attempt; real duplicate owners must remain refused. */
function trustedScope(overrides = {}) {
  trustedSequence++;
  const runId = `github-9${trustedSequence}-1`;
  return { runId, owner: scope({ runId, suite: 'redis', ...overrides }) };
}

/** Construct the real SDK with the same default auto-pipeline behavior as the app. */
function client(owner, options = {}, RedisClass = Redis) {
  const GuardedRedis = owner.wrapRedis(RedisClass);
  return new GuardedRedis({ ...TARGET, ...options });
}

/** Flatten actual HTTP request bodies for command-order and ownership assertions. */
function allCommands() {
  return wire.flatMap(
    /** Direct requests carry one command; SDK pipeline requests carry an array. */
    ({ body }) => Array.isArray(body[0]) ? body : [body]
  );
}

/** Exercise the real SDK and limiter over a wholly replaced HTTP transport. */
describe('shared Redis integration boundary', () => {
  /** Reset the in-memory server and replace all fetch calls before each test. */
  beforeEach(() => {
    wire = [];
    values = new Map();
    windows = new Map();
    scriptLoaded = false;
    intercept = undefined;
    global.fetch = jest.fn(
      /** Capture serialized commands; never delegate any URL to the real transport. */
      async (url, options) => {
        expect(url).toMatch(/^https:\/\/redis\.example\.invalid(?:\/pipeline|\/multi-exec)?$/);
        const body = JSON.parse(options.body);
        wire.push({ body, signal: options.signal });
        const batch = Array.isArray(body[0]) ? body : [body];
        if (intercept) return intercept(batch);
        const replies = batch.map(reply);
        return response(Array.isArray(body[0]) ? replies : replies[0]);
      }
    );
  });

  /** Restore transport and clocks even when a mocked assertion fails. */
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  /** Same fixed source on two owners must leave an application-shaped key untouched. */
  it('isolates distinct runs and preserves opaque key payloads', async () => {
    const first = scope();
    const second = scope({ runId: 'offline-124-1' });
    const key = 'rl:free:read:hourly:source:fixed\0Unicode-🔑';
    values.set(key, 'application-state');
    await client(first).set(key, 'one', { ex: 60 });
    await client(second).set(key, 'two', { ex: 60 });
    const sent = allCommands();
    expect(sent[0][1]).toMatch(/^integration-test:offline-123-1:offline:/);
    expect(sent[0][1].endsWith(key)).toBe(true);
    expect(sent[1][1]).not.toBe(sent[0][1]);
    await first.cleanup();
    expect(values.get(sent[1][1])).toBe('two');
    await second.cleanup();
    expect([...values]).toEqual([[key, 'application-state']]);
  });

  /** Reusing runner and suite IDs must still give each owner independent cleanup. */
  it('isolates owners with the same explicit run ID and suite', async () => {
    const first = scope();
    const second = scope();
    const firstRedis = client(first);
    const secondRedis = client(second);
    try {
      await firstRedis.set('same-key', 'one', { ex: 60 });
      await secondRedis.set('same-key', 'two', { ex: 60 });
      await first.cleanup();
      await expect(secondRedis.get('same-key')).resolves.toBe('two');
    } finally {
      await Promise.all([first.cleanup(), second.cleanup()]);
    }
    expect(values.size).toBe(0);
  });

  /** Actual Lua serialization must preserve the empty key, limits and window lengths. */
  it.each([false, true])('preserves fixed-window behavior with trusted slots=%s',
    /** Run the real Lua serializer and limiter on both physical-key representations. */
    async (trusted) => {
    const time = jest.spyOn(Date, 'now').mockReturnValue(3599000);
    const owner = trusted ? trustedScope().owner : scope();
    const redis = client(owner);
    const limiter = new Ratelimit({ redis, prefix: 'rl:free:auth:hourly',
      limiter: Ratelimit.fixedWindow(15, '1 h'), ephemeralCache: false, timeout: 0 });
    expect((await limiter.limit('source:fixed')).remaining).toBe(14);
    for (let index = 0; index < 14; index++) await limiter.limit('source:fixed');
    expect(await limiter.limit('source:fixed')).toMatchObject({ success: false, remaining: 0, limit: 15 });
    time.mockReturnValue(3601000);
    expect(await limiter.limit('source:fixed')).toMatchObject({ success: true, remaining: 14, limit: 15 });
    const daily = new Ratelimit({ redis, prefix: 'rl:free:auth:daily',
      limiter: Ratelimit.fixedWindow(30, '24 h'), ephemeralCache: false, timeout: 0 });
    expect((await daily.limit('source:fixed')).remaining).toBe(29);
    const commands = allCommands();
    expect(commands[0][0]).toBe('evalsha');
    expect(commands[1][0]).toBe('eval');
    expect(new Set(windows.values())).toEqual(new Set([3600000, 86400000]));
    await owner.cleanup();
    expect(values.size).toBe(0);
  });

  /** Logical equality survives client/module resets without exposing original key bytes. */
  it('retains trusted slot mappings across batches and module resets', async () => {
    const { owner } = trustedScope();
    const redis = client(owner);
    const logicalKey = 'private-logical-key\0🔑';
    await redis.multi().set(logicalKey, 'one', { ex: 60 }).get(logicalKey).exec();
    const firstKey = allCommands()[0][1];
    expect(allCommands()[1][1]).toBe(firstKey);
    expect(firstKey).not.toContain(logicalKey);
    expect(firstKey).toMatch(/:redis:0$/);
    jest.resetModules();
    const fresh = client(owner, {}, jest.requireActual('@upstash/redis').Redis);
    expect(await fresh.get(logicalKey)).toBe('one');
    await fresh.set('other', 'two', { ex: 60 });
    expect(allCommands().at(-1)[1]).toMatch(/:redis:1$/);
    await owner.cleanup();
    expect(values.size).toBe(0);
  });

  it.each([false, true])('reports original-key byte coverage with trusted slots=%s',
    /** Compare actual SDK wire keys for NUL, Unicode and malicious-looking payloads. */
    async (trusted) => {
      const owner = trusted ? trustedScope().owner : scope();
      const redis = client(owner);
      const keys = ['key\0with\0nulls', 'unicode-\u30ad\u30fc-\ud83d\udd11', "key:'; DROP TABLE users; --"];
      for (const key of keys) await redis.set(key, 'value', { ex: 60 });
      const sent = allCommands();
      expect(owner.summary().originalKeyBytes).toBe(trusted ? 'not_covered' : 'preserved');
      for (const [index, key] of keys.entries()) {
        if (trusted) expect(sent[index][1]).toMatch(new RegExp(`:redis:${index}$`));
        else expect(sent[index][1].endsWith(key)).toBe(true);
      }
      await owner.cleanup();
      expect(values.size).toBe(0);
    }
  );

  it.each([false, true])('registers provider byte tests as skipped only with trusted slots=%s',
    /** Inspect the real suite registration offline without executing any provider test body. */
    (trusted) => {
      const owner = trusted ? trustedScope().owner : scope();
      const registered = [];
      let skipped = false;
      /** Register nested suite declarations, retaining their current skip status. */
      function registerGroup(_name, register) { register(); }
      /** Model Jest's skipped groups so assertions cover actual test reporting. */
      registerGroup.skip = (_name, register) => {
        const previous = skipped;
        skipped = true;
        try { register(); } finally { skipped = previous; }
      };
      const source = readFileSync(path.resolve(__dirname, '../../server/lib/__tests__/redis.integration.test.js'), 'utf8');
      runInNewContext(source, {
        /** Supply only suite registration dependencies; no application module is loaded. */
        require(name) {
          if (name === 'node:crypto') return require(name);
          if (name.endsWith('/sharedRedisIntegration.js')) {
            return {
              /** Return the synthetic owner whose physical-key mode is under test. */
              createSharedRedisIntegration() { return owner; },
            };
          }
          if (name.endsWith('/redisTestKey.js')) return {};
          throw new Error('Unexpected suite registration dependency');
        },
        process: { env: { UPSTASH_REDIS_REST_URL: TARGET.url, UPSTASH_REDIS_REST_TOKEN: TARGET.token } },
        jest: { mock: jest.fn() }, describe: registerGroup,
        /** Record declarations only, keeping provider work entirely unexecuted. */
        it(name) { registered.push({ name, skipped }); },
        beforeEach: jest.fn(), afterEach: jest.fn(), afterAll: jest.fn(),
      });
      const names = ['handles SQL-injection-style keys without crashing',
        'handles keys with null bytes', 'handles unicode keys'];
      expect(registered.filter(
        /** Select exactly the three cases that claim provider handling of original bytes. */
        ({ name }) => names.includes(name)
      )).toEqual(names.map(
        /** Trusted runs must report each case as skipped, while local opaque mode keeps it active. */
        (name) => ({ name, skipped: trusted })
      ));
      expect(wire).toHaveLength(0);
    }
  );

  /** A second trusted owner cannot recycle live or previously cleaned slots. */
  it('refuses duplicate trusted ownership even after module reset and cleanup', async () => {
    const { runId, owner } = trustedScope();
    await client(owner).set('a', 'value', { ex: 60 });
    jest.resetModules();
    const fresh = require('../sharedRedisIntegration.js');
    expect(() => fresh.createSharedRedisIntegration({ runId, suite: 'redis', ...TARGET }))
      .toThrow('duplicate_owner');
    await owner.cleanup();
    expect(() => scope({ runId, suite: 'redis' })).toThrow('duplicate_owner');
    expect(values.size).toBe(0);
  });

  /** The finite recovery plan must never overlook keys beyond its last reserved slot. */
  it('refuses trusted slot exhaustion before dispatch and cleans all accepted slots', async () => {
    const { owner } = trustedScope();
    const redis = client(owner);
    for (let index = 0; index < SHARED_REDIS_LIMITS.keys; index++) {
      await redis.set(`logical-${index}`, 'value', { ex: 60 });
    }
    const requests = wire.length;
    await expect(redis.set('overflow', 'value', { ex: 60 })).rejects.toThrow('resource_bound');
    expect(wire).toHaveLength(requests);
    await expect(owner.cleanup()).rejects.toThrow('resource_bound');
    expect(owner.summary().cleanupRequests).toBe(8);
    expect(values.size).toBe(0);
  });

  /** Slot replacement must not weaken the memory bounds on original logical keys. */
  it('bounds trusted logical key bytes and commits no slots from refused batches', async () => {
    const { owner } = trustedScope({ limits: { ownedKeyBytes: 100 } });
    const redis = client(owner);
    await expect(redis.pipeline().get('a'.repeat(60)).get('b'.repeat(60)).exec())
      .rejects.toThrow('resource_bound');
    expect(wire).toHaveLength(0);
    expect(owner.summary().ownedKeys).toBe(0);
    await redis.set('ok', 'value', { ex: 60 });
    expect(allCommands()[0][1]).toMatch(/:redis:0$/);
    await expect(owner.cleanup()).rejects.toThrow('resource_bound');
    expect(values.size).toBe(0);
  });

  /** A possibly completed write remains failed through both original and independent cleanup. */
  it('retains ambiguous trusted writes while independent recovery removes their slots', async () => {
    const { runId, owner } = trustedScope();
    /** Acknowledge nothing after the mock server applies the SET. */
    intercept = async (batch) => { batch.forEach(execute); throw new Error(PRIVATE); };
    await expect(client(owner).set('logical-private', 'value', { ex: 60 }))
      .rejects.toThrow('request_failed');
    intercept = undefined;
    const recovery = createSharedRedisRecovery({ runId, suite: 'redis', ...TARGET,
      writerStopped: true, remoteOutcome: 'ambiguous', transport: { ...TARGET,
        /** Independent fake transport shares only server state, not the owner's registry. */
        async send({ body }) { return body.map(reply); },
      } });
    await expect(recovery.cleanup()).rejects.toThrow('unsettled_remote_outcome');
    expect(recovery.summary()).toMatchObject({ verifiedSlots: 128, requests: 8 });
    expect(values.size).toBe(0);
    await expect(owner.cleanup()).rejects.toThrow('unsettled_remote_outcome');
    expect(JSON.stringify(recovery.summary())).not.toContain(PRIVATE);
  });

  /** Trusted IDs must fail closed rather than falling back to unrecoverable random keys. */
  it.each([
    { runId: 'github-0-1', suite: 'redis' },
    { runId: 'github-1-01', suite: 'redis' },
    { runId: 'github-1-1', suite: 'unknown' },
  ])('refuses unsupported trusted identity %#',
    /** These otherwise valid generic slugs cannot enter the trusted namespace. */
    (identity) => {
      expect(() => scope(identity)).toThrow('invalid_identity');
      expect(wire).toHaveLength(0);
    }
  );

  /** Verify actual application composition, daily short-circuit and client resets. */
  it.each([false, true])('preserves application dual-window behavior with trusted slots=%s',
    /** Confirm actual app composition uses separate daily/hourly state in either namespace. */
    async (trusted) => {
    const owner = trusted ? trustedScope().owner : scope();
    const previousEnvironment = process.env;
    let applicationRedis;
    process.env = { ...previousEnvironment, NODE_ENV: 'test', VERCEL: '',
      TEMPORARY_SESSION_CEILING_SECRET_MODE: 'local',
      UPSTASH_REDIS_REST_URL: TARGET.url, UPSTASH_REDIS_REST_TOKEN: TARGET.token };
    /** Replace only constructor wiring, keeping real SDK and application modules. */
    jest.doMock('@upstash/redis', () => ({
      ...jest.requireActual('@upstash/redis'), Redis: owner.wrapRedis(Redis),
    }));
    /** Keep application diagnostics in local mocks; no log drains are initialized. */
    jest.doMock('../../shared/logger.js', () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));
    try {
      let checkRateLimit;
      /** Load the app with isolated caches and the same guarded constructor seam. */
      jest.isolateModules(() => {
        applicationRedis = require('../../server/lib/redis.js');
        ({ checkRateLimit } = require('../../server/lib/rateLimit.js'));
      });
      expect(await checkRateLimit('user:offline', 'free', 'insert')).toMatchObject({
        success: true, remaining: 29, limit: 30, window: 'hourly',
      });
      const firstCommands = allCommands();
      if (trusted) {
        expect(firstCommands[0][3]).toMatch(/:redis:0$/);
        expect(firstCommands[2][3]).toMatch(/:redis:1$/);
      } else {
        expect(firstCommands[0][3]).toContain('rl:free:insert:daily:');
        expect(firstCommands[2][3]).toContain('rl:free:insert:hourly:');
      }
      applicationRedis.resetRedisClient();
      expect(await checkRateLimit('user:offline', 'free', 'insert')).toMatchObject({
        success: true, remaining: 28, limit: 30, window: 'hourly',
      });
      const dailyKey = firstCommands[0][3];
      values.set(dailyKey, 60);
      const before = allCommands().length;
      expect(await checkRateLimit('user:offline', 'free', 'insert')).toMatchObject({
        success: false, remaining: 0, limit: 60, window: 'daily',
      });
      expect(allCommands().length - before).toBe(1);
      await owner.cleanup();
      expect(values.size).toBe(0);
    } finally {
      applicationRedis?.resetRedisClient();
      process.env = previousEnvironment;
      jest.dontMock('@upstash/redis');
      jest.dontMock('../../shared/logger.js');
    }
  });

  /** The non-auto-pipelined SDK path must receive the same ownership treatment. */
  it('covers direct SDK requests and preserves the 60-second SET expiry', async () => {
    const owner = scope();
    const redis = client(owner, { enableAutoPipelining: false });
    await redis.set('a', 'value', { ex: 60 });
    expect(wire[0].body[0]).toBe('set');
    expect([...windows.values()]).toEqual([60000]);
    expect(await redis.get('a')).toBe('value');
    await owner.cleanup();
    expect(values.size).toBe(0);
  });

  it.each(['pipeline', 'multi'])('covers real SDK %s serialization',
    /** Validate all explicit batch keys and then verify exact-key teardown. */
    async (method) => {
      const owner = scope();
      const redis = client(owner);
      await redis[method]().set('a', 'one', { ex: 60 }).set('b', 'two', { ex: 60 }).exec();
      expect(wire).toHaveLength(1);
      expect(allCommands()).toHaveLength(2);
      await owner.cleanup();
      expect(values.size).toBe(0);
    }
  );

  /** Concurrent SDK calls coalesce without dropping either key from ownership. */
  it('covers auto-pipelining and replacement clients across module resets', async () => {
    const owner = scope();
    const redis = client(owner);
    await Promise.all([redis.set('a', 'one', { ex: 60 }), redis.set('b', 'two', { ex: 60 })]);
    expect(wire).toHaveLength(1);
    jest.resetModules();
    const freshRedis = client(owner, {}, jest.requireActual('@upstash/redis').Redis);
    expect(await freshRedis.get('a')).toBe('one');
    await freshRedis.set('c', 'three', { ex: 60 });
    expect(owner.summary().ownedKeys).toBe(3);
    await owner.cleanup();
    expect(values.size).toBe(0);
  });

  it.each([
    ['flushdb', []], ['flushall', []], ['keys', ['*']], ['scan', [0]], ['scriptFlush', []],
    ['eval', ['return redis.call("FLUSHDB")', [], []]],
    ['evalsha', ['unknown', ['key'], []]],
    ['evalsha', [SHA, ['rl:free:auth:hourly:key', 'dynamic-key'], [15, 3600000, 1]]],
    ['evalsha', [SHA, ['rl:free:auth:hourly:key', ''], [15, 3600000, -1]]],
    ['set', ['key', 'value']],
    ['set', ['key', 'value', { ex: 61 }]],
  ])('refuses %s before network dispatch',
    /** Unknown commands/scripts and unbounded mutations cannot reach transport. */
    async (method, args) => {
      const owner = scope();
      await expect(client(owner)[method](...args)).rejects.toThrow('Shared Redis integration:');
      expect(wire).toHaveLength(0);
      await expect(owner.cleanup()).rejects.toThrow('Shared Redis integration:');
    }
  );

  /** A later disallowed command must prevent dispatch of the entire earlier batch. */
  it('rejects a mixed pipeline before its permitted SET can execute', async () => {
    const owner = scope();
    await expect(client(owner).pipeline().set('a', 'value', { ex: 60 }).flushdb().exec())
      .rejects.toThrow('unsupported_command');
    expect(wire).toHaveLength(0);
    expect(owner.summary().ownedKeys).toBe(0);
    await expect(owner.cleanup()).rejects.toThrow('unsupported_command');
  });

  it.each(['pipeline', 'multi'])('fails cleanup after a caught empty %s rejection',
    /** Empty batches reject inside the SDK before middleware can latch a failure. */
    async (method) => {
      const owner = scope();
      await expect(client(owner)[method]().exec()).rejects.toThrow('Pipeline is empty');
      expect(wire).toHaveLength(0);
      expect(owner.summary().failures).toEqual(['submission_failed']);
      await expect(owner.cleanup()).rejects.toThrow('submission_failed');
    }
  );

  it.each([new Error(PRIVATE), new Error(`NOSCRIPT ${PRIVATE}`), PRIVATE, null])(
    'records only a static failure after Script.exec initialization rejects (%#)',
    /** SDK failures before dispatch must survive caller catches without retaining raw details. */
    async (error) => {
      const owner = scope();
      const script = client(owner).createScript('return 1');
      await script.init(script.script);
      script.init = jest.fn().mockRejectedValue(error);
      await expect(script.exec([], [])).rejects.toBe(error);
      expect(wire).toHaveLength(0);
      expect(owner.summary().failures).toEqual(['submission_failed']);
      await expect(owner.cleanup()).rejects.toThrow('Shared Redis integration: submission_failed');
      expect(JSON.stringify(owner.summary())).not.toContain(PRIVATE);
    }
  );

  it.each(['direct', 'autoPipeline', 'pipeline', 'multi'])('permits sanitized NOSCRIPT from %s',
    /** Real SDK error wrappers for the reviewed script-cache miss must remain exempt. */
    async (method) => {
      const owner = scope();
      const redis = client(owner, { enableAutoPipelining: false });
      const args = [SHA, ['rl:free:auth:hourly:key', ''], [15, 3600000, 1]];
      const submission = method === 'direct' ? redis.evalsha(...args)
        : method === 'autoPipeline' ? redis.autoPipeline().evalsha(...args)
          : redis[method]().evalsha(...args).exec();
      await expect(submission).rejects.toThrow('NOSCRIPT');
      await expect(owner.cleanup()).resolves.toMatchObject({ failures: [] });
      expect(values.size).toBe(0);
    }
  );

  /** Accepted writes with lost replies still have recorded ownership and no retry. */
  it('cleans ambiguous writes but reports remote settlement as unqualified', async () => {
    const owner = scope();
    /** Mutate before losing the reply to model an unknown write outcome. */
    intercept = async (batch) => { batch.forEach(execute); throw new Error(PRIVATE); };
    await expect(client(owner).set('private-key', 'value', { ex: 60 })).rejects.toThrow('request_failed');
    expect(wire).toHaveLength(1);
    intercept = undefined;
    await expect(owner.cleanup()).rejects.toThrow('unsettled_remote_outcome');
    expect(values.size).toBe(0);
    expect(JSON.stringify(owner.summary())).not.toMatch(/private-key|private-provider-detail|offline-placeholder/);
  });

  /** A returned error must be scrubbed before the real SDK constructs an exception. */
  it('sanitizes provider command errors and cannot hide them in caller catches', async () => {
    const owner = scope();
    /** Return a provider error without ever dispatching outside this fixture. */
    intercept = async () => response([{ error: PRIVATE }]);
    await expect(client(owner).set('a', 'value', { ex: 60 })).rejects.not.toThrow(PRIVATE);
    intercept = undefined;
    await expect(owner.cleanup()).rejects.toThrow('command_failed');
  });

  it.each([true, false])('rejects a missing reply result with auto-pipelining=%s',
    /** A lost write acknowledgement stays ambiguous even after successful cleanup. */
    async (enableAutoPipelining) => {
      const owner = scope();
      /** Execute the write but omit its result, including through SDK decoding. */
      intercept = async (batch) => {
        batch.forEach(execute);
        return response(enableAutoPipelining ? [{}] : {});
      };
      await expect(client(owner, { enableAutoPipelining }).set('a', 'value', { ex: 60 }))
        .rejects.toThrow('request_failed');
      intercept = undefined;
      await expect(owner.cleanup()).rejects.toThrow('unsettled_remote_outcome');
      expect(owner.summary().failures).toContain('invalid_response');
      expect(values.size).toBe(0);
    }
  );

  it.each([true, false])('accepts an explicit GET miss with auto-pipelining=%s',
    /** Null is a definitive Redis result, unlike an absent acknowledgement. */
    async (enableAutoPipelining) => {
      const owner = scope();
      await expect(client(owner, { enableAutoPipelining }).get('missing')).resolves.toBeNull();
      await expect(owner.cleanup()).resolves.toMatchObject({ failures: [] });
    }
  );

  it.each(['direct', 'pipeline', 'multi'])('rejects the wrong response envelope for %s',
    /** A one-command batch is still an array; direct replies must be objects. */
    async (method) => {
      const owner = scope();
      const redis = client(owner, { enableAutoPipelining: false });
      /** Execute the write, then swap the envelope while keeping a valid result. */
      intercept = async (batch) => {
        const replies = batch.map(reply);
        return response(method === 'direct' ? replies : replies[0]);
      };
      const write = method === 'direct' ? redis.set('a', 'value', { ex: 60 })
        : redis[method]().set('a', 'value', { ex: 60 }).exec();
      await expect(write).rejects.toThrow('request_failed');
      intercept = undefined;
      await expect(owner.cleanup()).rejects.toThrow('invalid_response');
      expect(owner.summary().failures).toContain('unsettled_remote_outcome');
      expect(values.size).toBe(0);
    }
  );

  it.each([null, false, 0, 'unexpected'])('rejects an unconditional SET result of %j',
    /** The expiring-key exercise must not treat a malformed write result as success. */
    async (result) => {
      const owner = scope();
      /** Retain the possible write so teardown must still delete the recorded key. */
      intercept = async (batch) => {
        batch.forEach(execute);
        return response([{ result: encode(result) }]);
      };
      await expect(exerciseExpiringRedisTestKey(client(owner), 'a', 'value'))
        .rejects.toThrow('request_failed');
      intercept = undefined;
      await expect(owner.cleanup()).rejects.toThrow('invalid_response');
      expect(owner.summary().failures).toContain('unsettled_remote_outcome');
      expect(values.size).toBe(0);
    }
  );

  /** NUL-key refusals remain errors in the test and in teardown, without provider details. */
  it('fails cleanup after a definitive NUL-key refusal', async () => {
    const owner = scope();
    /** Reject the key before writing while retaining normal exact-key cleanup replies. */
    intercept = async (batch) => response(batch.map(
      /** Model only SET refusal so teardown can independently verify key absence. */
      (command) => command[0] === 'set' ? { error: `Invalid key ${PRIVATE}` } : reply(command)
    ));
    await expect(client(owner).set('a\0b', 'value', { ex: 60 })).rejects.toThrow('command_failed');
    await expect(owner.cleanup()).rejects.toThrow('command_failed');
    expect(values.size).toBe(0);
    expect(owner.summary().failures).toEqual(['command_failed', 'submission_failed']);
  });

  /** Premature cleanup still waits for transport before deleting, but fails the contract. */
  it('fails premature cleanup while settling requests and sharing cleanup calls', async () => {
    const owner = scope();
    let release;
    let entered;
    const started = new Promise(
      /** Expose the point where the SDK request has entered the mocked transport. */
      (resolve) => { entered = resolve; }
    );
    /** Hold the accepted write until the test explicitly releases its response. */
    intercept = (batch) => new Promise(
      /** Keep the mocked operation in flight while cleanup starts. */
      (resolve) => {
        entered();
        /** Complete this operation once, then restore ordinary mocked responses. */
        release = () => { intercept = undefined; resolve(response(batch.map(reply))); };
      }
    );
    const write = client(owner).set('a', 'value', { ex: 60 });
    await started;
    const cleanup = owner.cleanup();
    expect(owner.cleanup()).toBe(cleanup);
    expect(wire).toHaveLength(1);
    release();
    await write;
    await expect(cleanup).rejects.toThrow('unawaited_submission');
    expect(allCommands().map(
      /** Check the observable command order, independent of private physical keys. */
      ([command]) => command
    )).toEqual(['set', 'del', 'exists']);
  });

  it.each([false, true])('fails cleanup before queued SET transport, explicit autoPipeline=%s',
    /** SDK submission precedes deferred middleware, including on derived auto-pipeline clients. */
    async (explicitAutoPipeline) => {
      const owner = scope();
      const redis = client(owner);
      const write = (explicitAutoPipeline ? redis.autoPipeline() : redis).set('a', 'value', { ex: 60 });
      expect(wire).toHaveLength(0);
      const rejectedWrite = expect(write).rejects.toThrow('scope_closed');
      await expect(owner.cleanup()).rejects.toThrow('unawaited_submission');
      await rejectedWrite;
      expect(wire).toHaveLength(0);
      expect(values.size).toBe(0);
      expect(owner.summary().state).toBe('closed');
    }
  );

  it.each([false, true])('waits for pending Script.exec() with auto-pipelining=%s',
    /** Script initialization can defer dispatch beyond cleanup unless exec is tracked. */
    async (enableAutoPipelining) => {
      const owner = scope();
      const script = client(owner, { enableAutoPipelining }).createScript('return 1');
      await script.init(script.script);
      let release;
      const initialized = new Promise(
        /** Hold SDK initialization so cleanup must wait for the public exec promise. */
        (resolve) => { release = resolve; }
      );
      script.init = jest.fn().mockReturnValue(initialized);
      const execution = expect(script.exec([], [])).rejects.toThrow('scope_closed');
      const cleanup = owner.cleanup();
      try {
        await Promise.resolve();
        expect(owner.summary().state).toBe('closing');
        expect(wire).toHaveLength(0);
      } finally {
        release();
        await execution;
        await expect(cleanup).rejects.toThrow('unawaited_submission');
      }
      expect(owner.summary().state).toBe('closed');
      expect(wire).toHaveLength(0);
      expect(values.size).toBe(0);
    }
  );

  /** Even a failed DEL must not skip other owned deletions or verification. */
  it('attempts every owned cleanup command and fails if keys remain', async () => {
    const owner = scope();
    const redis = client(owner);
    await redis.pipeline().set('a', 'one', { ex: 60 }).set('b', 'two', { ex: 60 }).exec();
    /** Fail only the first DEL; let the other key and all EXISTS checks execute. */
    intercept = async (batch) => response(batch.map(
      /** Simulate per-command provider errors without changing the rest of a batch. */
      (command, index) => command[0] === 'del' && index === 0 ? { error: PRIVATE } : reply(command)
    ));
    await expect(owner.cleanup()).rejects.toThrow('cleanup_unverified');
    expect(values.size).toBe(1);
    expect(allCommands().slice(-4).map(
      /** Compare cleanup commands while leaving owned key contents private. */
      ([command]) => command
    )).toEqual(['del', 'del', 'exists', 'exists']);
  });

  /** A lost cleanup response still requires verification and a failed settlement result. */
  it('verifies after a rejected cleanup request without retrying it', async () => {
    const owner = scope();
    await client(owner).set('a', 'value', { ex: 60 });
    /** Model successful remote deletion followed by a rejected HTTP response. */
    intercept = async (batch) => {
      if (batch[0][0] === 'del') { batch.forEach(execute); throw new Error(PRIVATE); }
      return response(batch.map(reply));
    };
    await expect(owner.cleanup()).rejects.toThrow('cleanup_unverified');
    expect(owner.summary().cleanupRequests).toBe(2);
    expect(values.size).toBe(0);
  });

  /** Each key is attempted even when a preceding cleanup batch failed. */
  it('continues cleanup into later batches after a returned error', async () => {
    const owner = scope({ limits: { batchCommands: 1 } });
    const redis = client(owner);
    await redis.set('a', 'one', { ex: 60 });
    await redis.set('b', 'two', { ex: 60 });
    let firstDelete = true;
    /** Fail the first single-key batch and process every subsequent cleanup request. */
    intercept = async (batch) => {
      if (batch[0][0] === 'del' && firstDelete) {
        firstDelete = false;
        return response([{ error: PRIVATE }]);
      }
      return response(batch.map(reply));
    };
    await expect(owner.cleanup()).rejects.toThrow('cleanup_unverified');
    expect(owner.summary().cleanupRequests).toBe(4);
    expect(values.size).toBe(1);
  });

  /** String overrides must keep offsets numeric so every recorded key is verified. */
  it('normalizes string limits for cleanup batches', async () => {
    const owner = scope({ limits: { batchCommands: '2' } });
    const redis = client(owner);
    for (let index = 0; index < 5; index++) await redis.set(`key-${index}`, 'value', { ex: 60 });
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    await expect(owner.cleanup()).resolves.toMatchObject({ cleanupRequests: 6, failures: [] });
    expect(values.size).toBe(0);
    expect(wire.slice(5).map(
      /** Check the observable batch sizes without depending on generated key prefixes. */
      ({ body }) => body.length
    )).toEqual([2, 2, 2, 2, 1, 1]);
    expect(timeout.mock.calls).toEqual(Array(6).fill([SHARED_REDIS_LIMITS.requestTimeoutMs]));
  });

  /** Raw owned-key bytes may expand sixfold in JSON; cleanup has a separate reserve. */
  it('keeps escaped cleanup batches within the documented encoded reserve', async () => {
    const owner = scope();
    const redis = client(owner);
    for (let index = 0; index < 4; index++) await redis.set(`${index}${'\0'.repeat(8000)}`, 'v', { ex: 60 });
    await expect(owner.cleanup()).resolves.toMatchObject({ cleanupRequests: 2, failures: [] });
    for (const { body } of wire.slice(4)) {
      const bytes = Buffer.byteLength(JSON.stringify(body));
      expect(bytes).toBeGreaterThan(SHARED_REDIS_LIMITS.ownedKeyBytes);
      expect(bytes).toBeLessThanOrEqual(6 * SHARED_REDIS_LIMITS.ownedKeyBytes
        + 14 * SHARED_REDIS_LIMITS.batchCommands + 1);
      expect(body.length).toBeLessThanOrEqual(SHARED_REDIS_LIMITS.batchCommands);
    }
    expect(values.size).toBe(0);
  });

  it.each([1999, 2000, 2001])('checks the cleanup deadline after a final reply at %s',
    /** Slow DEL leaves only 100 ms for EXISTS; a reply at the deadline is too late. */
    async (finalTime) => {
      const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
      const owner = scope({ limits: { cleanupDurationMs: 1000 } });
      await client(owner).set('a', 'value', { ex: 60 });
      const timeout = jest.spyOn(AbortSignal, 'timeout');
      /** Move the clock as each reply arrives, including the final verification. */
      intercept = async (batch) => {
        time.mockReturnValue(batch[0][0] === 'del' ? 1900 : finalTime);
        return response(batch.map(reply));
      };
      if (finalTime < 2000) {
        await expect(owner.cleanup()).resolves.toMatchObject({ failures: [] });
      } else {
        await expect(owner.cleanup()).rejects.toThrow('cleanup_time_bound');
      }
      expect(timeout.mock.calls).toEqual([[1000], [100]]);
      expect(owner.summary().cleanupRequests).toBe(2);
      expect(values.size).toBe(0);
    }
  );

  /** Cleanup aborts may still finish remotely and must never qualify teardown success. */
  it('retains ambiguous remote outcomes when the cleanup budget aborts a request', async () => {
    const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
    const owner = scope({ limits: { cleanupDurationMs: 100 } });
    await client(owner).set('a', 'value', { ex: 60 });
    const controller = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    /** Simulate a remote deletion whose reply is lost when its request signal aborts. */
    intercept = async (batch) => {
      batch.forEach(execute);
      time.mockReturnValue(1100);
      controller.abort(new Error(PRIVATE));
      wire.at(-1).signal.throwIfAborted();
    };
    await expect(owner.cleanup()).rejects.toThrow('unsettled_remote_outcome');
    expect(timeout).toHaveBeenCalledWith(100);
    expect(owner.summary()).toMatchObject({
      state: 'closed', cleanupRequests: 1,
      failures: expect.arrayContaining(['cleanup_time_bound', 'cleanup_unverified']),
    });
    expect(values.size).toBe(0);
  });

  /** Wall-clock jumps cannot extend cleanup, and fractional budgets round down. */
  it('uses monotonic cleanup time despite wall-clock changes', async () => {
    const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
    const wall = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const owner = scope({ limits: { cleanupDurationMs: 1000 } });
    await client(owner).set('a', 'value', { ex: 60 });
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    /** Jump wall time in both directions while monotonic time reaches the deadline. */
    intercept = async (batch) => {
      const deleting = batch[0][0] === 'del';
      wall.mockReturnValue(deleting ? -1000000 : 1000000);
      time.mockReturnValue(deleting ? 1900.5 : 2000);
      return response(batch.map(reply));
    };
    await expect(owner.cleanup()).rejects.toThrow('cleanup_time_bound');
    expect(timeout.mock.calls).toEqual([[1000], [99]]);
    expect(values.size).toBe(0);
  });

  it.each([{ requests: 1 }, { commands: 1 }, { keys: 1 }])('reserves cleanup after hitting %j',
    /** Exhaust normal-operation bounds without spending the cleanup reserve. */
    async (limits) => {
      const owner = scope({ limits });
      const redis = client(owner);
      await redis.set('a', 'one', { ex: 60 });
      await expect(redis.set('b', 'two', { ex: 60 })).rejects.toThrow('resource_bound');
      await expect(owner.cleanup()).rejects.toThrow('resource_bound');
      expect(owner.summary().cleanupRequests).toBe(2);
      expect(values.size).toBe(0);
    }
  );

  it.each([
    [{ keyBytes: 1 }, 'key_bound'],
    [{ ownedKeyBytes: 1 }, 'resource_bound'],
    [{ bodyBytes: 1 }, 'resource_bound'],
    [{ totalBodyBytes: 1 }, 'resource_bound'],
  ])('refuses excess bytes under %j',
    /** Ensure byte limits refuse before any command or owned key is dispatched. */
    async (limits, code) => {
      const owner = scope({ limits });
      await expect(client(owner).set('a', 'value', { ex: 60 })).rejects.toThrow(code);
      expect(wire).toHaveLength(0);
      await expect(owner.cleanup()).rejects.toThrow(code);
    }
  );

  it.each(['x'.repeat(12000), '🔑'.repeat(3000)])('bounds large repeated keys before batch serialization (%#)',
    /** Duplicate keys evade aggregate ownership growth but still consume request bytes. */
    async (key) => {
      const owner = scope();
      const pipeline = client(owner).pipeline();
      for (let index = 0; index < 6; index++) pipeline.get(key);
      const stringify = jest.spyOn(JSON, 'stringify');
      await expect(pipeline.exec()).rejects.toThrow('resource_bound');
      expect(stringify.mock.calls.some(
        /** The full nested batch must never be allocated just to reject its size. */
        ([value]) => Array.isArray(value) && Array.isArray(value[0])
      )).toBe(false);
      expect(wire).toHaveLength(0);
      expect(owner.summary().ownedKeys).toBe(0);
      await expect(owner.cleanup()).rejects.toThrow('resource_bound');
    }
  );

  /** JSON escaping may exceed the body budget even when raw UTF-8 bytes fit. */
  it('keeps the exact encoded-body check for escaped key payloads', async () => {
    const owner = scope();
    await expect(client(owner).get('\0'.repeat(12000))).rejects.toThrow('resource_bound');
    expect(wire).toHaveLength(0);
    await expect(owner.cleanup()).rejects.toThrow('resource_bound');
  });

  /** Automatic batching cannot exceed the reviewed per-request command ceiling. */
  it('refuses an oversized batch before dispatch', async () => {
    const owner = scope({ limits: { batchCommands: 1 } });
    await expect(client(owner).pipeline().set('a', 'one', { ex: 60 }).set('b', 'two', { ex: 60 }).exec())
      .rejects.toThrow('batch_bound');
    expect(wire).toHaveLength(0);
    await expect(owner.cleanup()).rejects.toThrow('batch_bound');
  });

  /** A queued auto-pipeline must not dispatch after teardown closes the scope. */
  it('refuses work queued after closing without touching transport', async () => {
    const owner = scope();
    await owner.cleanup();
    await expect(client(owner).set('a', 'value', { ex: 60 })).rejects.toThrow('scope_closed');
    expect(wire).toHaveLength(0);
  });

  /** Namespace, payload, byte and elapsed-time caps cannot be relaxed by callers. */
  it('enforces payload and time limits and rejects increased bounds', async () => {
    expect(() => scope({ limits: { requests: SHARED_REDIS_LIMITS.requests + 1 } }))
      .toThrow('invalid_bounds');
    const owner = scope();
    const redis = client(owner);
    const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
    const wall = jest.spyOn(Date, 'now').mockReturnValue(1000);
    await redis.set('a', 'one', { ex: 60 });
    wall.mockReturnValue(1000 + SHARED_REDIS_LIMITS.durationMs * 2);
    await expect(redis.get('a')).resolves.toBe('one');
    wall.mockReturnValue(-1000);
    time.mockReturnValue(1000 + SHARED_REDIS_LIMITS.durationMs);
    await expect(redis.get('a')).rejects.toThrow('time_bound');
    await expect(redis.set('b', 'x'.repeat(SHARED_REDIS_LIMITS.valueBytes + 1), { ex: 60 }))
      .rejects.toThrow('invalid_set');
    await expect(owner.cleanup()).rejects.toThrow('time_bound');
    expect(values.size).toBe(0);
  });

  /** Direct local runs receive independent UUID namespaces without changing runner IDs. */
  it('generates unique local identities when the run ID is absent', async () => {
    const first = scope({ runId: undefined });
    const second = scope({ runId: undefined });
    await client(first).set('a', 'one', { ex: 60 });
    await client(second).set('a', 'two', { ex: 60 });
    const keys = allCommands().map(
      /** Observe the real outgoing keys to verify both local scope identities. */
      (command) => command[1]
    );
    expect(keys[0]).toMatch(/^integration-test:[a-f0-9-]{36}:offline:/);
    expect(keys[0].split(':')[1]).not.toBe(keys[1].split(':')[1]);
    await first.cleanup();
    expect(values.get(keys[1])).toBe('two');
    await second.cleanup();
    expect(values.size).toBe(0);
  });

  /** A supplied invalid identity or replacement target must still refuse dispatch. */
  it('requires a valid run identity and the selected target before dispatch', async () => {
    const invalid = scope({ runId: 'invalid:run' });
    await expect(client(invalid).ping()).rejects.toThrow('missing_run_configuration');
    const owner = scope();
    await expect(client(owner, { url: 'https://different.example.invalid' }).ping())
      .rejects.toThrow('target_mismatch');
    expect(wire).toHaveLength(0);
    await expect(owner.cleanup()).rejects.toThrow('target_mismatch');
    await expect(invalid.cleanup()).rejects.toThrow('missing_run_configuration');
  });
});
