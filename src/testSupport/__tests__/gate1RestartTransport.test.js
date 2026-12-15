/** Real pinned SDK with offline Fetch fixtures and an in-memory native dispatcher. */
const { Redis } = require('@upstash/redis');
const { createTransportGuard } = require('../../../scripts/gate1-restart-transport.js');
const { getRedisClient, resetRedisClient } = require('../../server/lib/redis.js');
const { executeTemporarySessionRedisScript, TEMPORARY_SESSION_REDIS_SCRIPT,
  TEMPORARY_SESSION_REDIS_SCRIPT_SHA } = require('../../server/lib/temporarySessionRedisScript.js');
const { performance } = require('node:perf_hooks');

const KEY = 'synthetic-key-never-retain';
const ORIGIN = 'https://synthetic.upstash.io';
const originalFetch = globalThis.fetch;

/** Keep application client diagnostics in this isolated test process. */
jest.mock('../../shared/logger.js', () => ({ logger: { debug: jest.fn(), error: jest.fn() } }));

/** Acquire the same temporary client used for decisions and TIME in the real worker. */
function workerClient() {
  return getRedisClient({ redis: { url: ORIGIN, token: 'synthetic-token' }, cacheIdentity: {} });
}

/** Consume the guard's fresh one-use stream exactly once in synthetic backends. */
async function forwardedCommands(init) {
  if (!(init.body instanceof ReadableStream) || init.keepalive || init.duplex !== 'half'
    || init.redirect !== 'manual') throw new Error('unexpected guarded transport');
  return new Response(init.body).json();
}

/**
 * Serializes synthetic pipeline reply items into a JSON HTTP 200 Response for mocks.
 * Returns that Response with an in-memory body; no network request occurs.
 */
function response(items) {
  return new Response(JSON.stringify(items), { status: 200, headers: { 'content-type': 'application/json' } });
}

/**
 * Wraps mock fetchImpl in a guard with synthetic identity/script inputs and a 402-decision cap.
 * Returns { guard, redis, failure } with a real SDK client and failure spy for assertions.
 * Replaces globalThis.fetch with guard.fetch; afterEach restores the original fetch.
 * SDK retries/pipelining stay enabled, but all sends use the injected fake backend.
 */
function fixture(fetchImpl) {
  const failure = jest.fn();
  const guard = createTransportGuard({ fetchImpl, origin: ORIGIN, redisKey: KEY,
    script: TEMPORARY_SESSION_REDIS_SCRIPT, scriptSha: TEMPORARY_SESSION_REDIS_SCRIPT_SHA,
    maxDecisions: 402, onFailure: failure });
  globalThis.fetch = guard.fetch;
  const redis = new Redis({ url: ORIGIN, token: 'synthetic-token-never-retain',
    signal: () => AbortSignal.timeout(80) });
  return { guard, redis, failure };
}

/** Executes the unchanged application script wrapper against the real SDK. */
function evaluate(redis) {
  return executeTemporarySessionRedisScript(redis, KEY, {
    now: () => performance.now(), deadlineAt: performance.now() + 3000 });
}

/**
 * Wraps command (default: the synthetic EVALSHA tuple) in a one-command pipeline.
 * Returns POST options with a JSON body and a new 1,000 ms timeout signal for guard tests;
 * creates that signal without sending traffic or changing globalThis.fetch.
 */
function options(command = ['evalsha', TEMPORARY_SESSION_REDIS_SCRIPT_SHA, 1, KEY]) {
  return { method: 'POST', body: JSON.stringify([command]), signal: AbortSignal.timeout(1000) };
}

/** Restore the outer offline boundary and discard any worker client. */
afterEach(() => {
  globalThis.fetch = originalFetch;
  resetRedisClient();
});

describe('GATE-1 retry observer with real Upstash SDK', () => {
  it('preserves four concurrent allowed decisions in one automatic pipeline', async () => {
    const backend = jest.fn(async (_url, init) => response((await forwardedCommands(init)).map(() => ({ result: [1, 0, 0] }))));
    const { guard, redis } = fixture(backend);
    expect(await Promise.all(Array.from({ length: 4 }, () => evaluate(redis))))
      .toEqual(Array.from({ length: 4 }, () => ({ status: 'allowed' })));
    expect(backend).toHaveBeenCalledTimes(1);
    expect(guard.snapshot()).toMatchObject({ forwarded: 1, evalsha: 4, commands: 4,
      retriesBlocked: 0, active: 0, failure: null });
  });

  it('blocks SDK replay after a reply is lost, even when a later send could succeed', async () => {
    let charged = 0;
    const backend = jest.fn(async () => {
      charged += 1;
      if (charged === 1) throw new TypeError('secret-provider-payload');
      return response([{ result: [1, 0, 0] }]);
    });
    const { guard, redis, failure } = fixture(backend);
    await expect(evaluate(redis)).rejects.toThrow('temporary session Redis evaluation is unavailable');
    expect(charged).toBe(1);
    expect(guard.snapshot().retriesBlocked).toBeGreaterThan(0);
    expect(guard.snapshot()).toMatchObject({ failure: 'transport_uncertain', forwarded: 1, active: 0 });
    expect(failure).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(guard.snapshot())).not.toMatch(/secret|synthetic-key|synthetic-token|upstash\.io/);
  });

  it('allows definite NOSCRIPT fallback through the unchanged application executor', async () => {
    const backend = jest.fn(async (_url, init) => response((await forwardedCommands(init)).map((command) =>
      command[0] === 'evalsha' ? { error: 'NOSCRIPT No matching script.' } : { result: [1, 0, 0] })));
    const { guard, redis } = fixture(backend);
    expect(await evaluate(redis)).toEqual({ status: 'allowed' });
    expect(guard.snapshot()).toMatchObject({ forwarded: 2, evalsha: 1, eval: 1,
      noscript: 1, commands: 2, failure: null });
  });

  it('handles a mixed pipeline with one definitely missing script', async () => {
    const backend = jest.fn(async (_url, init) => response((await forwardedCommands(init)).map((command, index) =>
      command[0] === 'evalsha' && index === 0 ? { error: 'NOSCRIPT missing' } : { result: [1, 0, 0] })));
    const { guard, redis } = fixture(backend);
    const results = await Promise.all(Array.from({ length: 4 }, () => evaluate(redis)));
    expect(results.every((value) => value.status === 'allowed')).toBe(true);
    expect(guard.snapshot()).toMatchObject({ evalsha: 4, eval: 1, noscript: 1, failure: null });
  });

  it('blocks replay of a whole pipeline after an uncertain result', async () => {
    const backend = jest.fn(async () => { throw new TypeError('synthetic loss'); });
    const { guard, redis } = fixture(backend);
    const outcomes = await Promise.allSettled(Array.from({ length: 4 }, () => evaluate(redis)));
    expect(outcomes.every((value) => value.status === 'rejected')).toBe(true);
    expect(backend).toHaveBeenCalledTimes(1);
    expect(guard.snapshot()).toMatchObject({ evalsha: 4, failure: 'transport_uncertain' });
  });

  it('rejects even a cloned new request after the first uncertainty', async () => {
    const backend = jest.fn(async () => { throw new Error('private'); });
    const { guard } = fixture(backend);
    await expect(guard.fetch(`${ORIGIN}/pipeline`, options())).rejects.toThrow('transport_uncertain');
    await expect(guard.fetch(`${ORIGIN}/pipeline`, options())).rejects.toThrow('transport_uncertain');
    expect(backend).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicated request objects even after a successful reply', async () => {
    const backend = jest.fn(async () => response([{ result: [1, 0, 0] }]));
    const { guard } = fixture(backend);
    const init = options();
    await guard.fetch(`${ORIGIN}/pipeline`, init);
    await expect(guard.fetch(`${ORIGIN}/pipeline`, init)).rejects.toThrow('retry_detected');
    expect(backend).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['invalid URL', 'invalid-url', options(), 'transport_contract'],
    ['invalid JSON', `${ORIGIN}/pipeline`, { ...options(), body: '{' }, 'transport_contract'],
    ['wrong origin', `${ORIGIN}.invalid/pipeline`, options(), 'transport_contract'],
    ['reset', `${ORIGIN}/pipeline`, options(['flushdb']), 'transport_contract'],
    ['extended expiry', `${ORIGIN}/pipeline`, options(['expire', KEY, 120]), 'transport_contract'],
    ['different identity', `${ORIGIN}/pipeline`, options(['evalsha', TEMPORARY_SESSION_REDIS_SCRIPT_SHA, 1, 'different']), 'transport_contract'],
    ['unearned EVAL', `${ORIGIN}/pipeline`, options(['eval', TEMPORARY_SESSION_REDIS_SCRIPT, 1, KEY]), 'budget'],
    ['unknown script', `${ORIGIN}/pipeline`, options(['evalsha', 'unknown', 1, KEY]), 'transport_contract'],
  ])('blocks %s before forwarding', async (_name, url, init, code) => {
    const backend = jest.fn();
    const { guard, failure } = fixture(backend);
    await expect(guard.fetch(url, init)).rejects.toThrow(code);
    await expect(guard.fetch(`${ORIGIN}/pipeline`, options())).rejects.toThrow(code);
    expect(backend).not.toHaveBeenCalled();
    expect(guard.snapshot()).toMatchObject({ failure: code, forwarded: 0, active: 0 });
    expect(failure).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledWith(code);
  });

  it.each([
    ['redirect', () => new Response(null, { status: 307, headers: { location: 'https://private.invalid' } }), 'transport_contract'],
    ['oversized', () => new Response('x'.repeat(32769)), 'response_size'],
    ['invalid JSON', () => new Response('private-invalid-json'), 'transport_uncertain'],
    ['provider error', () => response([{ error: 'provider-secret-details' }]), 'redis_error'],
    ['inexact NOSCRIPT', () => response([{ error: 'prefix NOSCRIPT private' }]), 'redis_error'],
    ['conflicting NOSCRIPT', () => response([{ error: 'NOSCRIPT missing', result: false }]), 'redis_error'],
    ['wrong reply count', () => response([]), 'transport_contract'],
  ])('stops on %s without exposing raw data', async (_name, makeResponse, code) => {
    const backend = jest.fn(async () => makeResponse());
    const { guard } = fixture(backend);
    await expect(guard.fetch(`${ORIGIN}/pipeline`, options())).rejects.toThrow(code);
    expect(JSON.stringify(guard.snapshot())).not.toMatch(/private|provider-secret/);
    expect(guard.snapshot()).toMatchObject({ failure: code, forwarded: 1, active: 0 });
    expect(backend.mock.calls[0][1].redirect).toBe('manual');
  });

  it('caps independent clock reads and allows no key inspection', async () => {
    const backend = jest.fn(async () => response([{ result: [1000, 0] }]));
    const { guard } = fixture(backend);
    await guard.fetch(`${ORIGIN}/pipeline`, options(['time']));
    await expect(guard.fetch(`${ORIGIN}/pipeline`, options(['time']))).rejects.toThrow('budget');
    expect(backend).toHaveBeenCalledTimes(1);
  });

  /** Exercise the real worker client, clock, pipeline inspection and one fallback credit. */
  it('forwards TIME and an aligned streamed pipeline with one cache miss', async () => {
    const { guard } = fixture(async (_url, init) => {
      const commands = await forwardedCommands(init);
      return response(commands.map(([verb], index) => {
        if (verb === 'time') return { result: [1000, 0] };
        if (verb === 'evalsha' && index === 0) return { error: 'NOSCRIPT missing' };
        return { result: [1, 0, 0] };
      }));
    });
    const redis = await workerClient();
    await expect(redis.time()).resolves.toEqual([1000, 0]);
    const results = await Promise.all(Array.from({ length: 4 }, () => evaluate(redis)));
    expect(results.every(({ status }) => status === 'allowed')).toBe(true);
    expect(guard.snapshot()).toMatchObject({ time: 1, commands: 6, evalsha: 4, eval: 1,
      active: 0, noscript: 1, forwarded: 3, failure: null });
  });

  /** Count transmissions below native Fetch, including retries invisible to guard counters. */
  it.each([307, 308, 421])('never forwards a second POST on native HTTP %i', async (status) => {
    let attempts = 0;
    let valid = false;
    const dispatcher = {
      /** Drain Undici's real upload iterator, then inject a refusal or a replay success. */
      dispatch({ method, origin, body }, handler) {
        attempts++;
        handler.onConnect(() => {});
        /** Compare the inspected command transiently without saving body or key material. */
        async function respond() {
          const chunks = [];
          for await (const chunk of body) chunks.push(Buffer.from(chunk));
          valid = method === 'POST' && origin === ORIGIN
            && Buffer.concat(chunks).toString('utf8') === options().body;
          const headers = status === 421 ? [] : [Buffer.from('location'), Buffer.from('https://alternate.invalid')];
          handler.onHeaders(attempts === 1 ? status : 200, headers, () => {}, 'synthetic');
          handler.onData(Buffer.from(JSON.stringify([{ result: [1, 0, 0] }])));
          handler.onComplete([]);
        }
        respond().catch(() => handler.onError(new Error('synthetic failure')));
        return true;
      },
    };
    const { guard } = fixture((url, init) => originalFetch(url, { ...init, dispatcher }));
    const redis = await workerClient();
    await expect(evaluate(redis)).rejects.toThrow('temporary session Redis evaluation is unavailable');
    await expect(guard.fetch(ORIGIN + '/pipeline', options())).rejects.toThrow('transport_contract');
    expect({ attempts, valid }).toEqual({ attempts: 1, valid: true });
    expect(guard.snapshot()).toMatchObject({ forwarded: 1, active: 0, failure: 'transport_contract' });
  });

  /** Validate the same JSON bytes that would be forwarded for both SDK body formats. */
  it.each(['string', 'stream'])('accepts plain %s JSON but blocks a leading BOM', async (kind) => {
    const init = options();
    /** Return a fresh reply even if a malformed second request slips through. */
    const backend = jest.fn(async () => response([{ result: [1, 0, 0] }]));
    const { guard } = fixture(backend);
    /** Wrap each input in a fresh one-shot stream for the streamed variant. */
    function body(json) { return kind === 'stream' ? new Blob([json]).stream() : json; }
    await expect(guard.fetch(ORIGIN + '/pipeline', { ...init, body: body(init.body) }))
      .resolves.toHaveProperty('status', 200);
    await expect(guard.fetch(ORIGIN + '/pipeline', { ...init, body: body('\uFEFF' + init.body) }))
      .rejects.toThrow('transport_contract');
    expect(backend).toHaveBeenCalledTimes(1);
    expect(guard.snapshot()).toMatchObject({ active: 0, forwarded: 1, commands: 1, failure: 'transport_contract' });
  });

  /** A split upload at the cap is valid. A single extra byte must never reach Fetch. */
  it.each([65536, 65537])('checks the cumulative streamed request size at %i bytes', async (size) => {
    const init = options();
    const json = init.body;
    const body = new ReadableStream({
      /** Split across chunks to ensure the limit covers the entire upload. */
      start(controller) {
        controller.enqueue(Buffer.from(json));
        controller.enqueue(Buffer.alloc(size - Buffer.byteLength(json), 32));
        controller.close();
      },
    });
    const { guard } = fixture(async (_url, forwarded) => {
      const commands = await forwardedCommands(forwarded);
      return response(commands.map(() => ({ result: [1, 0, 0] })));
    });
    const result = guard.fetch(ORIGIN + '/pipeline', { ...init, body });
    if (size === 65536) await expect(result).resolves.toHaveProperty('status', 200);
    else await expect(result).rejects.toThrow('transport_contract');
    expect(body.locked).toBe(false);
    expect(guard.snapshot()).toMatchObject({ active: 0, forwarded: Number(size === 65536) });
  });

  /** Unsupported inputs and malformed chunks cannot be coerced into valid commands. */
  it.each(['oversized string', 'buffer', 'text chunk', 'wrong key'])('rejects %s before sending', async (kind) => {
    const { guard } = fixture(jest.fn());
    const init = options();
    const bodies = {
      'oversized string': init.body.padEnd(65537),
      buffer: Buffer.from(init.body),
      'text chunk': new ReadableStream({
        /** A stream of strings is not a byte stream, even if the text is valid JSON. */
        start(controller) { controller.enqueue(init.body); controller.close(); },
      }),
      'wrong key': new Blob([options(['evalsha', TEMPORARY_SESSION_REDIS_SCRIPT_SHA, 1, 'other']).body]).stream(),
    };
    await expect(guard.fetch(ORIGIN + '/pipeline', { ...init, body: bodies[kind] })).rejects.toThrow('transport_contract');
    expect(guard.snapshot()).toMatchObject({ active: 0, forwarded: 0, failure: 'transport_contract' });
  });

  /** Stop must release pending reads even when the producer never finishes cancellation. */
  it.each(['timeout', 'stop', 'concurrency'])('cancels outstanding inspections on %s', async (reason) => {
    const { guard, failure } = fixture(jest.fn());
    const controller = new AbortController();
    const cancel = jest.fn(() => new Promise(() => {}));
    const streams = Array.from({ length: reason === 'concurrency' ? 5 : 1 }, () => new ReadableStream({ cancel }));
    const pending = streams.map((body) =>
      guard.fetch(ORIGIN + '/pipeline', { ...options(), body, signal: controller.signal }));
    if (reason === 'timeout') controller.abort();
    if (reason === 'stop') guard.stop();
    const results = await Promise.allSettled(pending);
    expect(results.every((item) => item.reason?.code === 'cancelled')).toBe(true);
    expect(streams.every((body) => !body.locked)).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(Math.min(4, streams.length));
    expect(failure).toHaveBeenCalledTimes(1);
    expect(guard.snapshot()).toMatchObject({ active: 0, forwarded: 0, failure: 'cancelled' });
  });

  /** A missing reply after dispatch is uncertain unless the guard already latched a stop reason. */
  it.each([
    ['request abort', 'transport_uncertain'],
    ['stop', 'cancelled'],
    ['stop then request abort', 'deadline'],
  ])('releases a stalled response on %s and preserves the first failure', async (scenario, code) => {
    const reading = Promise.withResolvers();
    const controller = new AbortController();
    const cancel = jest.fn();
    const stream = new ReadableStream({ pull: reading.resolve, cancel }, { highWaterMark: 0 });
    const { guard, failure } = fixture(async () => new Response(stream));
    const pending = guard.fetch(ORIGIN + '/pipeline', { ...options(), signal: controller.signal });
    await reading.promise;
    if (scenario === 'stop') guard.stop();
    if (scenario === 'stop then request abort') guard.stop('deadline');
    if (scenario !== 'stop') controller.abort();
    await expect(pending).rejects.toThrow(code);
    await expect(guard.fetch(ORIGIN + '/pipeline', options())).rejects.toThrow(code);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledWith(code);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
    expect(guard.snapshot()).toMatchObject({ active: 0, forwarded: 1, failure: code });
  });
});
