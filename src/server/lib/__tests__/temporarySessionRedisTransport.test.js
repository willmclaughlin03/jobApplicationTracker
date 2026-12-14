/**
 * Run the pinned SDK and production executor with only the HTTP boundary replaced.
 * Retain command names and batch sizes, never request bodies or credentials.
 */
import { getRedisClient, resetRedisClient } from '../redis.js';
import { executeTemporarySessionRedisScript } from '../temporarySessionRedisScript.js';

/** Keep client initialization and diagnostics local to this suite. */
jest.mock('../../../shared/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const pair = Object.freeze({
  redis: Object.freeze({ url: 'https://synthetic.upstash.io', token: 'synthetic-token' }),
  cacheIdentity: Object.freeze({}),
});
const unavailable = {
  name: 'TemporarySessionRedisUnavailableError',
  message: 'temporary session Redis evaluation is unavailable',
};
const missing = { error: 'NOSCRIPT No matching script. Please use EVAL.' };
const allowed = { result: [1, 0, 0] };

/** Encode synthetic Redis bulk strings as the default SDK transport expects. */
function bulk(value) {
  return Buffer.from(value).toString('base64');
}

/** Return one synthetic HTTP response per pipeline, including failed HTTP responses. */
function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

/** Supply replies in fetch order. A replay would receive a plausible success. */
function intercept(...responses) {
  const batches = [];
  /** Record only serialized verbs and reject any unexpected transport shape. */
  global.fetch = async (url, init) => {
    if (!url.endsWith('/pipeline') || init.headers['Upstash-Encoding'] !== 'base64') {
      throw new Error('unexpected transport');
    }
    const commands = JSON.parse(init.body);
    batches.push(commands.map(([verb]) => verb));
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response ?? reply(commands.map(() => allowed));
  };
  return batches;
}

/** Exercise the application command path with a fixed non-expiring synthetic clock. */
function execute(client) {
  return executeTemporarySessionRedisScript(client, 'synthetic-key', { now: () => 0, deadlineAt: 3000 });
}

describe('temporary session Redis transport', () => {
  const originalFetch = global.fetch;
  let client;

  /** Isolate the client cache and prevent accidental network access during construction. */
  beforeEach(async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('unexpected fetch'));
    client = await getRedisClient(pair);
  });

  /** Discard client state and restore the enclosing offline boundary. */
  afterEach(() => {
    resetRedisClient();
    global.fetch = originalFetch;
  });

  /** A lost reply may have already charged every command in the batch. */
  it.each(['evalsha', 'eval', 'concurrent'])('never replays uncertain %s work', async (stage) => {
    const loss = new Error('lost response sentinel');
    const batches = stage === 'eval' ? intercept(reply([missing]), loss) : intercept(loss);
    const operations = [execute(client)];
    if (stage === 'concurrent') operations.push(execute(client));
    const outcomes = await Promise.allSettled(operations);
    expect(batches).toEqual(stage === 'eval' ? [['evalsha'], ['eval']]
      : stage === 'concurrent' ? [['evalsha', 'evalsha']] : [['evalsha']]);
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('rejected');
      expect(outcome.reason).toMatchObject(unavailable);
      expect(outcome.reason.cause).toBeUndefined();
    }
  });

  /** Valid Lua results remain integer tuples after SDK decoding. */
  it.each([
    [[1, 0, 0], { status: 'allowed' }],
    [[1, 1, 1], { status: 'rate_limited', retryAfterSeconds: 1 }],
    [[1, 1, 60], { status: 'rate_limited', retryAfterSeconds: 60 }],
    [[1, 2, 0], { status: 'invalid_state' }],
  ])('preserves valid Lua decision %#', async (result, expected) => {
    const batches = intercept(reply([{ result }]));
    await expect(execute(client)).resolves.toEqual(expected);
    expect(batches).toEqual([['evalsha']]);
  });

  /** Decoded strings, malformed structures and invalid numeric bounds are uncertain. */
  it.each([
    ['numeric strings', ['1', '0', '0'].map(bulk)],
    ['mixed types', [1, bulk('0'), 0]],
    ['string retry', [1, 1, bulk('12')]],
    ['encoded tuple', bulk('[1,0,0]')],
    ['short', [1, 0]],
    ['long', [1, 0, 0, 0]],
    ['version', [2, 0, 0]],
    ['zero retry', [1, 1, 0]],
    ['excess retry', [1, 1, 61]],
    ['fractional retry', [1, 1, 1.5]],
    ['nested', [[1, 0, 0]]],
    ['object', { status: 'allowed' }],
    ['null', null],
  ])('rejects %s without fallback', async (_label, result) => {
    const batches = intercept(reply([{ result }]));
    await expect(execute(client)).rejects.toMatchObject(unavailable);
    expect(batches).toEqual([['evalsha']]);
  });

  /** Verify each automatic pipeline slot is independently validated, including fallback. */
  it('isolates valid, malformed and missing-script replies in a shared pipeline', async () => {
    const batches = intercept(reply([allowed, { result: [bulk('1'), 0, 0] }, missing]),
      reply([{ result: [1, 1, 9] }]));
    const outcomes = await Promise.allSettled([execute(client), execute(client), execute(client)]);
    expect(batches).toEqual([['evalsha', 'evalsha', 'evalsha'], ['eval']]);
    expect(outcomes).toMatchObject([
      { status: 'fulfilled', value: { status: 'allowed' } },
      { status: 'rejected', reason: unavailable },
      { status: 'fulfilled', value: { status: 'rate_limited', retryAfterSeconds: 9 } },
    ]);
  });

  /** HTTP errors and malformed pipeline entries must not become authoritative misses. */
  it.each([
    ['ordinary exception', new Error('NOSCRIPT missing')],
    ['pipeline-like exception', new Error('Command failed: NOSCRIPT missing')],
    ['HTTP error', reply(missing, 503)],
    ['malformed JSON', new Response('NOSCRIPT missing')],
    ['other command error', reply([{ error: 'ERR NOSCRIPT' }])],
    ['inexact code', reply([{ error: 'NOSCRIPTED' }])],
    ['stringified array error', reply([{ error: ['NOSCRIPT'] }])],
    ['conflicting result and error', reply([{ ...allowed, ...missing }])],
    ['missing command', reply([])],
  ])('fails closed on %s', async (_label, response) => {
    const batches = intercept(response);
    await expect(execute(client)).rejects.toMatchObject(unavailable);
    expect(batches).toEqual([['evalsha']]);
  });

  /** An incomplete reply cannot safely associate results with callers. */
  it('denies the whole truncated pipeline', async () => {
    const batches = intercept(reply([allowed]));
    const outcomes = await Promise.allSettled([execute(client), execute(client)]);
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: unavailable });
    expect(batches).toEqual([['evalsha', 'evalsha']]);
  });

  /** A second cache error is terminal even with exact wording. */
  it('limits a definite cache miss to one fallback', async () => {
    const batches = intercept(reply([missing]), reply([missing]));
    await expect(execute(client)).rejects.toMatchObject(unavailable);
    expect(batches).toEqual([['evalsha'], ['eval']]);
  });
});
