/**
 * Ordinary CI proof of one allowance across the composed v1 route and future-v2
 * facade label. Only HTTP, Supabase and logging leave the real application path.
 */
import { performance } from 'node:perf_hooks';
import RedisMock from 'ioredis-mock';
import {
  TEMPORARY_SESSION_REDIS_SCRIPT,
  TEMPORARY_SESSION_REDIS_SCRIPT_SHA,
} from '../../../../server/lib/temporarySessionRedisScript.js';

const originalEnv = process.env;
const originalFetch = global.fetch;
const source = [192, 0, 2, 41].join('.');
const equivalent = '::ffff:' + source;
const distinct = [192, 0, 2, 42].join('.');
const origin = 'https://synthetic.upstash.io';
const mockGetUser = jest.fn();
const mockCreateClient = jest.fn();
const mockLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
let sequence = 0;

/** Keep the real route cookie adapter, replacing the external Supabase service. */
jest.mock('@supabase/ssr', () => ({ createServerClient: mockCreateClient }));

/** Supply local logging sinks so the real middleware can record its skip decision. */
jest.mock('../../../../shared/logger.js', () => ({
  logger: mockLog,
  /** Attach the in-memory sink without forwarding the request to a logging transport. */
  attachRequestLogger(req) { req.log = mockLog; return 'synthetic'; },
}));

/** Freeze a synthetic deployed generation before either module registry initializes. */
function installEnvironment() {
  process.env = {
    NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'production', REQUEST_DURATION_LOG_ALL: '1',
    TEMPORARY_SESSION_CEILING_SOURCE_MODE: 'vercel',
    TEMPORARY_SESSION_CEILING_SECRET_MODE: 'vercel',
    TEMPORARY_SESSION_CEILING_HMAC_KEYRING_JSON: JSON.stringify({
      schemaVersion: 1, previous: null,
      active: { generation: 1, keyId: 'synthetic', key: Buffer.alloc(32, 7).toString('base64url') },
    }),
    TEMPORARY_SESSION_CEILING_UPSTASH_JSON: JSON.stringify({
      schemaVersion: 1, url: origin, token: 'synthetic-token',
    }),
    NEXT_PUBLIC_SUPABASE_URL: 'https://synthetic.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-role',
    CSRF_SECRET: 'synthetic-only-placeholder-for-offline-composition',
  };
}

/** Load isolated singleton dependencies and observe generic quota calls without replacing them. */
function loadInstance(version) {
  const instance = {};
  jest.isolateModules(() => {
    instance.generic = jest.spyOn(require('../../../../server/lib/rateLimit.js'), 'checkRateLimit');
    if (version === 'v1') instance.route = require('../../../../pages/api/auth/session.js').default;
    instance.facade = require('../../../../server/lib/temporarySessionCeiling.js').temporarySessionCeiling;
    instance.secrets = require('../../../../server/lib/temporarySessionSecrets.js').temporarySessionSecrets;
    instance.acquire = require('../../../../server/lib/redis.js').getRedisClient;
  });
  return instance;
}

/**
 * Translate only SDK pipelines for the production script. RedisMock runs Lua,
 * including TIME, all state changes and expiry. No test-side quota decisions.
 */
function interceptRedis(expireDeadline) {
  const redis = new RedisMock({ host: 'shared-ceiling', port: 7200 + ++sequence });
  redis.defineCommand('consume', { numberOfKeys: 1, lua: TEMPORARY_SESSION_REDIS_SCRIPT });
  const stats = { evalsha: 0, eval: 0, invalid: 0 };
  let loaded = false;
  let fault;
  let barrier;
  let arrivals = 0;

  /** Execute a verified one-key invocation or simulate a missing cached script. */
  async function dispatch(command) {
    const [verb, script, count, key] = command;
    if (command.length !== 4 || count !== 1 || typeof key !== 'string'
      || !/^tsc:v1:g1:synthetic:[A-Za-z0-9_-]{43}$/.test(key)
      || !((verb === 'evalsha' && script === TEMPORARY_SESSION_REDIS_SCRIPT_SHA)
        || (verb === 'eval' && script === TEMPORARY_SESSION_REDIS_SCRIPT))) {
      stats.invalid++;
      throw new Error('unexpected invocation');
    }
    stats[verb]++;
    if (verb === 'evalsha' && !loaded && fault !== 'lost lookup') {
      return { error: 'NOSCRIPT No matching script. Please use EVAL.' };
    }
    loaded = true;
    const result = await redis.consume(key);
    if (fault === 'lost lookup' || fault === 'lost fallback') {
      // A replay after one lost response would make a second charge and appear successful.
      fault = undefined;
      throw new Error('lost reply sentinel');
    }
    if (fault === 'late success') expireDeadline();
    if (fault === 'encoded result') return { result: Buffer.from(JSON.stringify(result)).toString('base64') };
    return { result };
  }

  /** Rendezvous at fetch for the final race so both clients are in flight before either charges. */
  global.fetch = async (url, init) => {
    if (url !== origin + '/pipeline' || init.method !== 'POST' || !(init.body instanceof ReadableStream)
      || init.redirect !== 'manual' || init.duplex !== 'half') {
      stats.invalid++;
      throw new Error('unexpected transport');
    }
    const commands = await new Response(init.body).json();
    if (!Array.isArray(commands) || !commands.length) {
      stats.invalid++;
      throw new Error('unexpected transport');
    }
    if (typeof fault === 'number') {
      stats.refused = (stats.refused ?? 0) + 1;
      return new Response(JSON.stringify([{ error: 'NOSCRIPT synthetic refusal' }]), { status: fault });
    }
    if (barrier) {
      arrivals++;
      if (arrivals === 2) barrier.resolve();
      await barrier.promise;
    }
    const replies = [];
    for (const command of commands) replies.push(await dispatch(command));
    return new Response(JSON.stringify(replies));
  };

  /** Read the entire stored hash and absolute expiry without returning identifiers. */
  async function snapshot() {
    const keys = await redis.keys('*');
    expect(keys.length).toBe(1);
    const fields = await redis.hgetall(keys[0]);
    return { fields, expiry: Date.now() / 1000 + await redis.ttl(keys[0]) };
  }

  /** Arm the rendezvous only for two concurrent callers on separate clients. */
  function race() { barrier = Promise.withResolvers(); }

  /** Select the synthetic response failure explicitly before the first command. */
  function failWith(scenario) { fault = scenario; }

  return { stats, snapshot, race, failWith };
}

/** Pass identical raw and normalized metadata through real source handling and count cookie reads. */
function request(address) {
  const read = jest.fn().mockReturnValue({});
  const req = {
    method: 'GET', url: '/api/auth/session',
    headers: { 'x-vercel-forwarded-for': address },
    rawHeaders: ['X-Vercel-Forwarded-For', address],
  };
  Object.defineProperty(req, 'cookies', { get: read });
  return { req, read };
}

/** Minimal Next response that retains the actual route body and case-insensitive headers. */
function response() {
  const headers = new Map();
  return {
    /** Save headers set by the route or middleware. */
    setHeader(name, value) { headers.set(name.toLowerCase(), value); return this; },
    /** Read a response header as Node would. */
    getHeader(name) { return headers.get(name.toLowerCase()); },
    /** Allow the unavailable path to clear a retry hint. */
    removeHeader(name) { headers.delete(name.toLowerCase()); },
    /** Record the route status for the response and middleware duration event. */
    status(code) { this.statusCode = code; return this; },
    /** Mark the response sent so the real pre-guard validates the writer. */
    json(body) { this.body = body; this.headersSent = true; return this; },
  };
}

const envelopes = {
  200: { data: { user: null }, error: null, message: 'Success' },
  429: { data: null, error: 'RATE_LIMIT_EXCEEDED', message: 'Rate limit exceeded. Please try again later.' },
  503: { data: null, error: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable. Please try again later.' },
};

/** Check v1 contracts at each request including positive controls for handler and cookie probes. */
async function throughRoute(instance, address) {
  const { req, read } = request(address);
  const res = response();
  const clients = mockCreateClient.mock.calls.length;
  const lookups = mockGetUser.mock.calls.length;
  await instance.route(req, res);
  const status = res.statusCode;
  const allowed = status === 200;
  expect([200, 429, 503]).toContain(status);
  expect(res.body).toEqual(envelopes[status]);
  expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  expect(res.getHeader('Set-Cookie')).toBeUndefined();
  for (const name of ['Limit', 'Remaining', 'Reset', 'Window']) {
    expect(res.getHeader('X-RateLimit-' + name)).toBeUndefined();
  }
  const retry = res.getHeader('Retry-After');
  if (status === 429) expect(Number.isInteger(retry) && retry >= 1 && retry <= 60).toBe(true);
  else expect(retry).toBeUndefined();
  expect(read.mock.calls.length).toBe(Number(allowed));
  expect(mockCreateClient.mock.calls.length - clients).toBe(Number(allowed));
  expect(mockGetUser.mock.calls.length - lookups).toBe(Number(allowed));
  const duration = mockLog.info.mock.calls.at(-1)?.[0];
  expect(duration?.event).toBe('api_request_duration');
  expect(duration?.rateLimitSkipped).toBe(allowed);
  return { status, retry };
}

/** Invoke only the existing response-neutral future label, with no new HTTP endpoint. */
async function throughFacade(instance, address) {
  const { req, read } = request(address);
  const decision = await instance.facade.evaluate(req, { routeVersion: 'v2' });
  expect(read).not.toHaveBeenCalled();
  if (decision.allowed) {
    expect(decision).toEqual({ allowed: true });
    return { status: 200 };
  }
  expect(decision).toEqual({
    allowed: false, statusCode: 429, reason: 'limit_exceeded', retryAfterSeconds: expect.any(Number),
  });
  return { status: decision.statusCode, retry: decision.retryAfterSeconds };
}

describe('shared v1 and future-v2 temporary session allowance', () => {
  let v1, v2, transport, clock;

  /** Initialize fresh module lifetimes around one intercepted HTTP boundary and Redis clock. */
  beforeEach(() => {
    // Freeze Redis TIME and TTL while allowing the SDK's actual retry delay to elapse.
    jest.useFakeTimers({ now: 0, doNotFake: ['setTimeout', 'clearTimeout'] });
    installEnvironment();
    clock = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => clock);
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    /** Exercise the actual cookie getter on every handler call so denials have a positive control. */
    mockCreateClient.mockImplementation((_url, _anon, options) => {
      options.cookies.getAll();
      return { auth: { getUser: mockGetUser } };
    });
    transport = interceptRedis(() => { clock = 3000; });
    v1 = loadInstance('v1');
    v2 = loadInstance('v2');
  });

  /** Check for unexpected commands and generic quota calls even on denial, then restore globals. */
  afterEach(() => {
    try {
      expect(transport.stats.invalid).toBe(0);
      expect(v1.generic.mock.calls.length + v2.generic.mock.calls.length).toBe(0);
    } finally {
      global.fetch = originalFetch;
      process.env = originalEnv;
      jest.restoreAllMocks();
      jest.clearAllMocks();
      jest.useRealTimers();
    }
  });

  /** Charge through separate adapters and prove distinct clients each executed real SDK pipelines. */
  async function fill(v1Count, v2Count) {
    for (let i = 0; i < v1Count; i++) expect((await throughRoute(v1, source)).status).toBe(200);
    for (let i = 0; i < v2Count; i++) expect((await throughFacade(v2, equivalent)).status).toBe(200);
    expect(transport.stats).toEqual({ evalsha: v1Count + v2Count, eval: 1, invalid: 0 });
    expect(v1.facade === v2.facade || v1.secrets === v2.secrets).toBe(false);
    const first = await v1.acquire(await v1.secrets.getRuntimePair());
    const second = await v2.acquire(await v2.secrets.getRuntimePair());
    expect(first === second).toBe(false);
    expect(first.pipelineCounter).toBe(v1Count + 1);
    expect(second.pipelineCounter).toBe(v2Count);
  }

  /** Check both 401 orders, immutable rejection state, source isolation and natural recovery. */
  it.each(['v1', 'v2'])('rejects cumulative request 401 through %s first', async (first) => {
    await fill(200, 200);
    const before = await transport.snapshot();
    expect(before.fields.c0).toBe('400');
    expect(before.expiry).toBe(61);
    jest.setSystemTime(10000);
    const order = first === 'v1' ? ['v1', 'v2'] : ['v2', 'v1'];
    for (const label of order) {
      const outcome = label === 'v1' ? await throughRoute(v1, source) : await throughFacade(v2, equivalent);
      expect(outcome).toEqual({ status: 429, retry: 51 });
      expect(await transport.snapshot()).toEqual(before);
    }
    expect(transport.stats.evalsha).toBe(402);
    expect((await throughFacade(v2, distinct)).status).toBe(200);
    expect((await throughRoute(v1, distinct)).status).toBe(200);
    expect((await throughRoute(v1, equivalent)).status).toBe(429);
    jest.setSystemTime(62000);
    expect((await throughFacade(v2, source)).status).toBe(200);
    expect((await throughRoute(v1, equivalent)).status).toBe(200);
    expect(transport.stats).toEqual({ evalsha: 407, eval: 1, invalid: 0 });
  }, 30000);

  /** A single remaining charge can be claimed by either concurrent label, never both. */
  it('shares the final charge between simultaneous clients', async () => {
    await fill(200, 199);
    transport.race();
    const results = await Promise.all([throughRoute(v1, source), throughFacade(v2, equivalent)]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 429]);
    expect(results.find(({ status }) => status === 429).retry).toBe(60);
    expect((await transport.snapshot()).fields.c0).toBe('400');
    expect(transport.stats).toEqual({ evalsha: 401, eval: 1, invalid: 0 });
  }, 30000);

  /** Transport refusals never enter the cookie, Supabase or generic AUTH paths. */
  it.each([307, 308, 421, 503])('returns a private 503 on Redis HTTP %i', async (status) => {
    transport.failWith(status);
    expect(await throughRoute(v1, source)).toEqual({ status: 503, retry: undefined });
    expect(transport.stats).toEqual({ refused: 1, evalsha: 0, eval: 0, invalid: 0 });
    expect(mockLog.warn).toHaveBeenCalledWith(
      { reason: status < 400 ? 'redirect' : 'http_refused', status }, 'Temporary session Redis transport failed'
    );
    expect(JSON.stringify(mockLog.error.mock.calls).includes('NOSCRIPT')).toBe(false);
  });

  /** Even a committed charge with an uncertain reply must not advance to the handler. */
  it.each(['lost lookup', 'lost fallback', 'encoded result', 'late success'])(
    'returns 503 for %s', async (fault) => {
      transport.failWith(fault);
      expect((await throughRoute(v1, source)).status).toBe(503);
      expect(transport.stats).toEqual({ evalsha: 1, eval: fault === 'lost lookup' ? 0 : 1, invalid: 0 });
      expect((await transport.snapshot()).fields.c0).toBe('1');
      expect(JSON.stringify(mockLog.error.mock.calls).includes('sentinel')).toBe(false);
    }
  );
});
