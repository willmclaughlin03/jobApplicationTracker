/**
 * Run the pinned SDK and production executor against synthetic replies. Exercise
 * both the SDK boundary and the transmissions inside Node's native Fetch.
 */
import { setImmediate as nextTurn } from 'node:timers/promises';
import { errors } from '@upstash/redis';
import { logger } from '../../../shared/logger.js';
import { getRedisClient, resetRedisClient } from '../redis.js';
import {
  executeTemporarySessionRedisScript,
  TEMPORARY_SESSION_REDIS_SCRIPT,
  TEMPORARY_SESSION_REDIS_SCRIPT_SHA,
} from '../temporarySessionRedisScript.js';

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

/** Return one synthetic HTTP response per pipeline, including failed HTTP responses. */
function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

/** Supply replies in fetch order. A replay would receive a plausible success. */
function intercept(...responses) {
  const batches = [];
  /** Record only serialized verbs and reject any unexpected transport shape. */
  global.fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    if (url !== pair.redis.url + '/pipeline' || init.method !== 'POST'
      || headers.has('Upstash-Encoding') || headers.get('content-type') !== 'application/json'
      || headers.get('authorization') !== 'Bearer ' + pair.redis.token
      || init.cache !== 'no-store' || init.redirect !== 'manual' || init.keepalive !== false
      || init.duplex !== 'half' || !(init.body instanceof ReadableStream)) {
      throw new Error('unexpected transport');
    }
    const commands = await new Response(init.body).json();
    batches.push(commands.map(([verb]) => verb));
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response ?? reply(commands.map(() => allowed));
  };
  return batches;
}

/** Exercise the application command path with a fixed non-expiring synthetic clock. */
function execute(client, options = {}, key = 'synthetic-key') {
  return executeTemporarySessionRedisScript(client, key, { now: () => 0, deadlineAt: 3000, ...options });
}

/** Check every warning argument so provider text and extra calls cannot slip through. */
function expectTransportWarning(fields) {
  expect(logger.warn.mock.calls).toStrictEqual([[fields, 'Temporary session Redis transport failed']]);
}

/**
 * Send every native dispatch, including any implicit retry, to this in-memory
 * dispatcher. Consume Undici's actual outgoing iterator once, without cloning or
 * replacing the Fetch body. Unexpected transmissions get a plausible success.
 * Keep only counts, known command names and synthetic-input equality checks.
 */
function observeTransmissions(nativeFetch, ...steps) {
  const stats = { calls: 0, attempts: 0, posts: 0, alternate: 0, batches: [], valid: true };
  const dispatcher = {
    /** Count each attempt before reading bytes, even a redirect rewritten to GET. */
    dispatch({ origin, path, method, body }, handler) {
      stats.attempts++;
      if (method === 'POST') stats.posts++;
      if (origin !== pair.redis.url) stats.alternate++;
      const step = steps.shift() ?? {};
      let stopped = false;

      /** Terminate an aborted or broken dispatch once without leaking transport details. */
      function fail() {
        if (stopped) return;
        stopped = true;
        handler.onError(new Error('NOSCRIPT synthetic transport failure'));
      }

      /** Read the wire bytes and respond through Undici's real status and body handling. */
      async function respond() {
        const chunks = [];
        if (body) for await (const chunk of body) chunks.push(Buffer.from(chunk));
        const commands = body ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : [];
        const batch = [];
        for (const [verb, script, count, key] of commands) {
          const lookup = verb === 'evalsha';
          stats.valid &&= path === '/pipeline' && count === 1 && (lookup || verb === 'eval')
            && script === (lookup ? TEMPORARY_SESSION_REDIS_SCRIPT_SHA : TEMPORARY_SESSION_REDIS_SCRIPT)
            && key === (step.indexed ? 'slot-' + batch.length : step.key ?? 'synthetic-key');
          batch.push(lookup ? 'evalsha' : verb === 'eval' ? 'eval' : 'unexpected');
        }
        stats.batches.push(batch);
        step.received?.();
        if (stopped) return;
        if (step.loss) return fail();
        const status = step.status ?? 200;
        const headers = status >= 300 && status < 400
          ? [Buffer.from('location'), Buffer.from(step.cross ? 'https://alternate.invalid/pipeline' : '/pipeline')]
          : [];
        handler.onHeaders(status, headers, () => {}, 'synthetic');
        const replies = step.replies ?? (status === 200 ? Array(Math.max(1, batch.length)).fill(allowed) : [missing]);
        handler.onData(Buffer.from(step.invalidJson ? '{' : JSON.stringify(replies)));
        if (step.brokenBody || step.reading) {
          await nextTurn();
          if (step.brokenBody) return fail();
          step.reading();
          if (stopped) return;
        }
        stopped = true;
        handler.onComplete([]);
      }

      handler.onConnect(fail);
      respond().catch(fail);
      return true;
    },
  };

  /** Set the per-call dispatcher last so no request can escape to the network. */
  global.fetch = (input, init) => {
    stats.calls++;
    if (typeof dispatcher.dispatch !== 'function') throw new Error('offline dispatcher required');
    return nativeFetch(input, { ...init, dispatcher });
  };
  return stats;
}

describe('temporary session Redis transport', () => {
  const originalFetch = global.fetch;
  let client;

  /** Isolate the client cache and prevent accidental network access during construction. */
  beforeEach(async () => {
    logger.warn.mockClear();
    global.fetch = jest.fn().mockRejectedValue(new Error('unexpected fetch'));
    client = await getRedisClient(pair);
  });

  /** Discard client state and restore the enclosing offline boundary. */
  afterEach(() => {
    resetRedisClient();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  /** Every uncertain native response is terminal, including on the permitted fallback. */
  it.each([
    ...[201, 206, 421, 503].map((status) => ['lookup', 'HTTP ' + status, { status }, 'http_refused']),
    ...[301, 302, 303, 307, 308].map((status) => ['lookup', 'HTTP ' + status, { status }, 'redirect']),
    ...[307, 308, 421].flatMap((status) => [
      ['fallback', 'HTTP ' + status, { status }, status === 421 ? 'http_refused' : 'redirect'],
      ['concurrent', 'HTTP ' + status, { status }, status === 421 ? 'http_refused' : 'redirect'],
    ]),
    ['lookup', 'cross-origin redirect', { status: 307, cross: true }, 'redirect'],
    ['lookup', 'lost reply', { loss: true }, 'transport_error'],
    ['fallback', 'lost reply', { loss: true }, 'transport_error'],
    ['concurrent', 'lost reply', { loss: true }, 'transport_error'],
    ['lookup', 'broken response body', { brokenBody: true }, 'transport_error'],
    ['lookup', 'invalid JSON', { invalidJson: true }, 'invalid_json'],
    ['lookup', 'non-array response', { replies: missing }, 'malformed_reply'],
    ['lookup', 'conflicting fields', { replies: [{ ...missing, result: false }] }, 'malformed_reply'],
    ['fallback', 'second NOSCRIPT', { replies: [missing] }, null],
    ['concurrent', 'truncated pipeline', { replies: [missing] }, 'length_mismatch'],
    ['concurrent', 'oversized pipeline', { replies: [allowed, missing, allowed] }, 'length_mismatch'],
  ])('stops native %s on %s', async (stage, _case, step, warning) => {
    const fallback = stage === 'fallback';
    const concurrent = stage === 'concurrent';
    const stats = observeTransmissions(originalFetch, ...(fallback ? [{ replies: [missing] }] : []), step);
    const outcomes = await Promise.allSettled(concurrent ? [execute(client), execute(client)] : [execute(client)]);
    const decisions = outcomes.map((item) => item.value?.status ?? item.reason?.name);
    const count = fallback ? 2 : 1;
    expect({ ...stats, decisions }).toEqual({
      calls: count, attempts: count, posts: count, alternate: 0, valid: true,
      batches: fallback ? [['evalsha'], ['eval']] : concurrent ? [['evalsha', 'evalsha']] : [['evalsha']],
      decisions: Array(outcomes.length).fill(unavailable.name),
    });
    for (const { reason } of outcomes) {
      expect(reason).toMatchObject(unavailable);
      expect(reason.cause).toBeUndefined();
    }
    if (warning === null) expect(logger.warn).not.toHaveBeenCalled();
    else expectTransportWarning(step.loss ? { reason: warning } : { reason: warning, status: step.status ?? 200 });
  });

  /** A genuine cache miss permits exactly one EVAL with the original script and identity. */
  it.each([false, true])('allows a valid native decision with cache miss %s', async (miss) => {
    const stats = observeTransmissions(originalFetch, { replies: [miss ? missing : allowed] });
    await expect(execute(client)).resolves.toEqual({ status: 'allowed' });
    expect(logger.warn).not.toHaveBeenCalled();
    const count = miss ? 2 : 1;
    expect(stats).toEqual({ calls: count, attempts: count, posts: count, alternate: 0, valid: true,
      batches: miss ? [['evalsha'], ['eval']] : [['evalsha']] });
  });

  /** Cover aborts before headers and while the response body is still pending. */
  it.each(['received', 'reading'])('does not retransmit a native request aborted at %s', async (phase) => {
    const controller = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
    const stats = observeTransmissions(originalFetch, { [phase]: () => controller.abort() });
    await expect(execute(client)).rejects.toMatchObject(unavailable);
    expect(stats).toMatchObject({ calls: 1, attempts: 1, posts: 1, alternate: 0, valid: true });
    expectTransportWarning(phase === 'received' ? { reason: 'aborted' } : { reason: 'aborted', status: 200 });
  });

  /** A redirected success must be discarded without logging its body or destination. */
  it('refuses an already redirected HTTP 200', async () => {
    const response = reply([allowed]);
    Object.defineProperty(response, 'redirected', { value: true });
    intercept(response);
    await expect(execute(client)).rejects.toMatchObject(unavailable);
    expectTransportWarning({ reason: 'redirect', status: 200 });
  });

  /** A failed warning must never replace the generic error at the SDK boundary. */
  it('preserves the transport error when logging throws', async () => {
    intercept(reply(missing, 503));
    /** Simulate a failing log sink after a refused request. */
    logger.warn.mockImplementationOnce(() => { throw new Error('logger failure'); });
    await expect(client.time()).rejects.toThrow('temporary session Redis transport is unavailable');
    expectTransportWarning({ reason: 'http_refused', status: 503 });
  });

  /** The dedicated sender must not translate another SDK endpoint into a pipeline. */
  it('rejects multi-exec before native dispatch', async () => {
    const stats = observeTransmissions(originalFetch);
    await expect(client.multi().time().exec()).rejects.toThrow('temporary session Redis transport is unavailable');
    expect(stats).toMatchObject({ calls: 0, attempts: 0 });
  });

  /** One late caller cannot take an allow or a fallback from another pipeline slot. */
  it('checks individual deadlines and associates the only eligible native fallback', async () => {
    let now = 0;
    const stats = observeTransmissions(originalFetch, {
      replies: [allowed, missing, { result: ['1', 0, 0] }, missing, allowed],
      indexed: true, received: () => { now = 1000; },
    }, { key: 'slot-3', replies: [{ result: [1, 1, 9] }] });
    const outcomes = await Promise.allSettled([1000, 1000, 2000, 2000, 2000].map((deadlineAt, index) =>
      execute(client, { now: () => now, deadlineAt }, 'slot-' + index)));
    expect(outcomes).toMatchObject([
      { status: 'rejected', reason: unavailable }, { status: 'rejected', reason: unavailable },
      { status: 'rejected', reason: unavailable },
      { status: 'fulfilled', value: { status: 'rate_limited', retryAfterSeconds: 9 } },
      { status: 'fulfilled', value: { status: 'allowed' } },
    ]);
    expect(stats).toEqual({ calls: 2, attempts: 2, posts: 2, alternate: 0, valid: true,
      batches: [Array(5).fill('evalsha'), ['eval']] });
  });

  /** An expired budget must not even reach the HTTP layer. */
  it('skips native dispatch at deadline equality', async () => {
    const stats = observeTransmissions(originalFetch);
    await expect(execute(client, { deadlineAt: 0 })).rejects.toMatchObject(unavailable);
    expect(stats).toMatchObject({ calls: 0, attempts: 0 });
  });

  /** Each HTTP operation gets its own timeout and the previous successful sync token. */
  it('carries read-your-writes state through fallback and clears it on omission', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const miss = reply([missing]);
    miss.headers.set('upstash-sync-token', 'synthetic-sync');
    const batches = intercept(miss);
    const send = global.fetch;
    const matched = [];
    /** Compare only synthetic synchronization state and the operation's actual signal. */
    global.fetch = (url, init) => {
      matched.push(init.signal === timeout.mock.results.at(-1)?.value
        && new Headers(init.headers).get('upstash-sync-token') === (matched.length === 1 ? 'synthetic-sync' : ''));
      return send(url, init);
    };
    await expect(execute(client)).resolves.toEqual({ status: 'allowed' });
    await expect(execute(client)).resolves.toEqual({ status: 'allowed' });
    expect(batches).toEqual([['evalsha'], ['eval'], ['evalsha']]);
    expect(matched).toEqual([true, true, true]);
    expect(timeout.mock.calls).toEqual([[1500], [1500], [1500]]);
    expect(new Set(timeout.mock.results.map(({ value }) => value)).size).toBe(3);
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

  /** Valid Lua results remain integer tuples through the SDK. */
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

  /** Strings, malformed structures and invalid numeric bounds are uncertain. */
  it.each([
    ['numeric strings', ['1', '0', '0']],
    ['mixed types', [1, '0', 0]],
    ['string retry', [1, 1, '12']],
    ['stringified tuple', '[1,0,0]'],
    ['short', [1, 0]],
    ['long', [1, 0, 0, 0]],
    ['version', [2, 0, 0]],
    ['status', [1, 3, 0]],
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
    const batches = intercept(reply([allowed, { result: ['1', 0, 0] }, missing]),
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
    ['SDK transport exception', new errors.UpstashError('NOSCRIPT missing')],
    ['HTTP error', reply(missing, 503)],
    ['malformed JSON', new Response('NOSCRIPT missing')],
    ['other command error', reply([{ error: 'ERR NOSCRIPT' }])],
    ['inexact code', reply([{ error: 'NOSCRIPTED' }])],
    ['stringified array error', reply([{ error: ['NOSCRIPT'] }])],
    ['conflicting result and error', reply([{ ...allowed, ...missing }])],
    ['conflicting true result and error', reply([{ result: true, ...missing }])],
    ['conflicting false result and error', reply([{ result: false, ...missing }])],
    ['missing command', reply([])],
    ['empty command', reply([{}])],
    ['null command', reply([null])],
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
