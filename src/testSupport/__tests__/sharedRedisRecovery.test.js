const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const { claimSharedRedisRecoveryNamespace, createSharedRedisRecovery,
  SHARED_REDIS_RECOVERY_LIMITS, SHARED_REDIS_RECOVERY_SUITES } = require('../sharedRedisRecovery.js');

const TARGET = Object.freeze({ url: 'https://redis.example.invalid', token: 'offline-placeholder' });
const PRIVATE = 'private-provider-detail';
let sequence = 0;

/** Execute only fixed recovery commands on an in-memory server; never use network I/O. */
function execute(values, body) {
  return body.map(
    /** Model individual DEL/EXISTS replies, rejecting any unexpected command. */
    ([command, key]) => {
      if (command === 'del') return { result: values.delete(key) ? 1 : 0 };
      if (command === 'exists') return { result: values.has(key) ? 1 : 0 };
      throw new Error('Unexpected offline recovery command');
    }
  );
}

/** Prepare a synthetic stopped writer's reserved slots and a separately bound transport. */
function fixture(overrides = {}) {
  sequence++;
  const runId = `github-4${sequence}-1`;
  const suite = 'redis';
  const namespace = claimSharedRedisRecoveryNamespace({ runId, suite });
  const values = new Map([[namespace.key(0), 'one'], [namespace.key(32), 'two'],
    [namespace.key(127), 'three'], ['unrelated-application-key', 'retained']]);
  const transport = { ...TARGET, send: jest.fn(
    /** Return decoded replies without sharing any original writer state. */
    async ({ body }) => execute(values, body)
  ) };
  const options = { runId, suite, ...TARGET, transport, writerStopped: true,
    remoteOutcome: 'settled', ...overrides };
  return { namespace, values, transport, options };
}

/** Verify independent cleanup prerequisites, failure retention and finite transport bounds. */
describe('shared Redis independent recovery', () => {
  /** Avoid leaking mocked clocks or timers into other offline tests. */
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** Cleanup reconstructs every slot without a key journal and cannot scan application state. */
  it('cleans only the selected namespace once with the fixed eight-request budget', async () => {
    const f = fixture();
    const recovery = createSharedRedisRecovery(f.options);
    expect(f.transport.send).not.toHaveBeenCalled();
    const cleanup = recovery.cleanup();
    expect(recovery.cleanup()).toBe(cleanup);
    await expect(cleanup).resolves.toEqual({ scope: 'namespace_cleanup_only', state: 'closed',
      requests: 8, verifiedSlots: 128, failures: [] });
    expect([...f.values]).toEqual([['unrelated-application-key', 'retained']]);
    const calls = f.transport.send.mock.calls;
    expect(calls).toHaveLength(8);
    for (const [{ body, path: requestPath }] of calls) {
      expect(requestPath).toEqual(['pipeline']);
      expect(body).toHaveLength(32);
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(8192);
    }
    expect(calls.map(
      /** Check sequencing while keeping private physical keys out of diagnostics. */
      ([request]) => request.body[0][0]
    )).toEqual(['del', 'exists', 'del', 'exists', 'del', 'exists', 'del', 'exists']);
    await recovery.cleanup();
    expect(f.transport.send).toHaveBeenCalledTimes(8);
  });

  it.each(['run', 'attempt', 'suite'])('keeps a different %s namespace untouched',
    /** A mistaken metadata identity cannot broaden cleanup into another reserved set. */
    async (dimension) => {
      const f = fixture();
      const identity = dimension === 'run' ? { runId: f.options.runId.replace('github-4', 'github-5') }
        : dimension === 'attempt' ? { runId: f.options.runId.replace(/-1$/, '-2') }
          : { suite: 'rate-limit' };
      await createSharedRedisRecovery({ ...f.options, ...identity }).cleanup();
      expect(f.values.size).toBe(4);
    }
  );

  it.each([
    { runId: 'github-0-1' }, { runId: 'github-01-1' }, { runId: 'github-1-0' },
    { runId: 'github-1-1:redis' }, { runId: 'local-run' }, { suite: 'offline' },
    { runId: `github-${'1'.repeat(90)}-1` },
  ])('refuses invalid recovery identity %# before transport',
    /** Recovery supports only the versioned trusted identity contract, never arbitrary keys. */
    (identity) => {
      const f = fixture();
      expect(() => createSharedRedisRecovery({ ...f.options, ...identity })).toThrow('invalid_identity');
      expect(f.transport.send).not.toHaveBeenCalled();
    }
  );

  /** Even the longest accepted metadata keeps fixed cleanup bodies within the byte cap. */
  it.each(SHARED_REDIS_RECOVERY_SUITES)('bounds encoded bodies for suite %s',
    /** Suite labels and slot suffixes are fixed; no logical key text enters the request. */
    async (suite) => {
      const f = fixture();
      const runId = `github-${'1'.repeat(87)}-1`;
      await createSharedRedisRecovery({ ...f.options, runId, suite }).cleanup();
      for (const [request] of f.transport.send.mock.calls) {
        expect(Buffer.byteLength(JSON.stringify(request.body)))
          .toBeLessThanOrEqual(SHARED_REDIS_RECOVERY_LIMITS.bodyBytes);
      }
    }
  );

  it.each([false, undefined, 'true'])('refuses an unconfirmed stopped writer (%s)',
    /** An independent adapter must supply the exact affirmative stop attestation. */
    (writerStopped) => {
      const f = fixture();
      expect(() => createSharedRedisRecovery({ ...f.options, writerStopped })).toThrow('writer_not_stopped');
      expect(f.transport.send).not.toHaveBeenCalled();
    }
  );

  /** A target mismatch must fail before any original run metadata can cause deletion. */
  it.each(['url', 'token'])('refuses a different transport %s',
    /** Keep both expected configuration and selected transport explicit, without env fallbacks. */
    (field) => {
      const f = fixture();
      f.transport[field] = PRIVATE;
      expect(() => createSharedRedisRecovery(f.options)).toThrow('target_mismatch');
      expect(f.transport.send).not.toHaveBeenCalled();
    }
  );

  /** An adapter changed after cleanup starts must be caught before its deferred first call. */
  it.each(['url', 'token', 'send'])('rejects replacement of transport %s during scheduling',
    /** Exercise the microtask gap between reserving a request and invoking the adapter. */
    async (field) => {
      const f = fixture();
      const originalSend = f.transport.send;
      const recovery = createSharedRedisRecovery(f.options);
      const failed = expect(recovery.cleanup()).rejects.toThrow('target_mismatch');
      f.transport[field] = field === 'send' ? jest.fn() : PRIVATE;
      await failed;
      expect(recovery.summary().failures).toEqual(['target_mismatch', 'cleanup_unverified']);
      expect(originalSend).not.toHaveBeenCalled();
      if (field === 'send') expect(f.transport.send).not.toHaveBeenCalled();
      expect(f.values.size).toBe(4);
    }
  );

  it.each(['url', 'token', 'send'].flatMap(
    /** Exercise each target getter both before cleanup and in the deferred dispatch gap. */
    (field) => [[field, false], [field, true]]
  ))('settles a throwing %s getter with deferred inspection=%s',
    /** A disposed adapter must expose only static failures and never restart cleanup. */
    async (field, deferred) => {
      const f = fixture();
      const originalSend = f.transport.send;
      const originalValue = f.transport[field];
      const recovery = createSharedRedisRecovery(f.options);
      let first;
      if (deferred) first = recovery.cleanup();
      Object.defineProperty(f.transport, field, { configurable: true,
        /** Model disposed target configuration containing a private adapter error. */
        get() { throw new Error(PRIVATE); },
      });
      first ??= recovery.cleanup();
      await expect(first).rejects.toThrow('target_mismatch');
      await expect(first).rejects.not.toThrow(PRIVATE);
      expect(recovery.summary()).toMatchObject({ state: 'closed', verifiedSlots: 0,
        failures: ['target_mismatch', 'cleanup_unverified'] });
      expect(JSON.stringify(recovery.summary())).not.toContain(PRIVATE);
      Object.defineProperty(f.transport, field, { value: originalValue, writable: true });
      const second = recovery.cleanup();
      expect(second).not.toBe(first);
      await expect(second).rejects.toThrow('target_mismatch');
      expect(originalSend).not.toHaveBeenCalled();
      expect(f.values.size).toBe(4);
    }
  );

  it.each([{ keys: 1 }, { batchCommands: 64 }, { requests: 9 }, { durationMs: 30001 },
    { requestTimeoutMs: 1501 }, { requestTimeoutMs: 0 }, { durationMs: '100' }])(
    'refuses altered slot coverage or increased bounds %#',
    /** A partial enumeration cannot become a successful full-namespace cleanup. */
    (limits) => {
      const f = fixture();
      expect(() => createSharedRedisRecovery({ ...f.options, limits })).toThrow('invalid_bounds');
      expect(f.transport.send).not.toHaveBeenCalled();
    }
  );

  /** Unknown remote outcomes need explicit conservative classification by the adapter. */
  it('requires outcome classification and never upgrades an ambiguous run', async () => {
    const f = fixture();
    expect(() => createSharedRedisRecovery({ ...f.options, remoteOutcome: undefined }))
      .toThrow('invalid_outcome');
    const recovery = createSharedRedisRecovery({ ...f.options, remoteOutcome: 'ambiguous' });
    await expect(recovery.cleanup()).rejects.toThrow('unsettled_remote_outcome');
    expect(recovery.summary()).toMatchObject({ verifiedSlots: 128, requests: 8,
      scope: 'namespace_cleanup_only', failures: ['unsettled_remote_outcome'] });
    expect(f.values.size).toBe(1);
  });

  it.each(['target_mismatch', 'cleanup_time_bound'])('preserves prior ambiguity after pre-send %s',
    /** Refusing a new request must never clear uncertainty inherited from the original writer. */
    async (refusal) => {
      const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
      const f = fixture();
      const recovery = createSharedRedisRecovery({ ...f.options, remoteOutcome: 'ambiguous',
        limits: { durationMs: 1000 } });
      const failed = expect(recovery.cleanup()).rejects.toThrow(refusal);
      if (refusal === 'target_mismatch') f.transport.url = PRIVATE;
      else time.mockReturnValue(2000);
      await failed;
      expect(recovery.summary()).toMatchObject({ state: 'closed', verifiedSlots: 0,
        failures: ['unsettled_remote_outcome', refusal, 'cleanup_unverified'] });
      await expect(recovery.cleanup()).rejects.toThrow('unsettled_remote_outcome');
      expect(f.transport.send).not.toHaveBeenCalled();
      expect(f.values.size).toBe(4);
    }
  );

  /** A failed deletion never suppresses verification or subsequent slot batches. */
  it('attempts later batches and latches a provider command failure without its payload', async () => {
    const f = fixture();
    f.transport.send.mockImplementationOnce(
      /** Reject slot zero only; other commands in the same response still execute. */
      async ({ body }) => body.map(
        /** Model a mixed reply containing an intentionally private error. */
        (command, index) => index === 0 ? { error: PRIVATE } : execute(f.values, [command])[0]
      )
    );
    const recovery = createSharedRedisRecovery(f.options);
    await expect(recovery.cleanup()).rejects.toThrow('cleanup_unverified');
    expect(f.transport.send).toHaveBeenCalledTimes(8);
    expect(f.values.has(f.namespace.key(0))).toBe(true);
    expect(f.values.has(f.namespace.key(127))).toBe(false);
    expect(JSON.stringify(recovery.summary())).not.toContain(PRIVATE);
  });

  it.each([undefined, {}, [], [{ result: 0 }]])('rejects malformed pipeline envelope %#',
    /** Responses must account for every submitted command before absence is accepted. */
    async (response) => {
      const f = fixture();
      f.transport.send.mockResolvedValueOnce(response);
      const recovery = createSharedRedisRecovery(f.options);
      await expect(recovery.cleanup()).rejects.toThrow('invalid_response');
      expect(f.transport.send).toHaveBeenCalledTimes(8);
    }
  );

  it.each([{}, { result: undefined }, { result: false }, { result: '0' }, { result: 2 }, null, []])(
    'rejects malformed command acknowledgement %#',
    /** Missing or coerced numbers must not be accepted as verified Redis acknowledgements. */
    async (reply) => {
      const f = fixture();
      f.transport.send.mockImplementationOnce(
        /** Apply the delete but return one malformed acknowledgement. */
        async ({ body }) => { const replies = execute(f.values, body); replies[0] = reply; return replies; }
      );
      const recovery = createSharedRedisRecovery(f.options);
      await expect(recovery.cleanup()).rejects.toThrow('cleanup_unverified');
      expect(recovery.summary().verifiedSlots).toBe(128);
    }
  );

  it.each([false, 0, '', null, undefined, NaN, PRIVATE])('rejects an own error field %#',
    /** Even a falsy error invalidates absence; other valid zero replies still count. */
    async (error) => {
      const f = fixture();
      f.transport.send.mockImplementation(
        /** Corrupt only the first EXISTS acknowledgement after applying real fixture commands. */
        async ({ body }) => {
          const replies = execute(f.values, body);
          if (body[0][0] === 'exists' && body[0][1] === f.namespace.key(0)) {
            replies[0] = { result: 0, error };
          }
          return replies;
        }
      );
      const recovery = createSharedRedisRecovery(f.options);
      await expect(recovery.cleanup()).rejects.toThrow('cleanup_unverified');
      expect(recovery.summary()).toMatchObject({ state: 'closed', requests: 8, verifiedSlots: 127 });
      expect(JSON.stringify(recovery.summary())).not.toContain(PRIVATE);
    }
  );

  it.each([false, true])('retains transport uncertainty after deletion with async rejection=%s',
    /** Once send is reached, both synchronous throws and rejected promises leave remote uncertainty. */
    async (asyncRejection) => {
      const f = fixture();
      f.transport.send.mockImplementationOnce(
        /** Model successful remote deletion followed by a private transport exception. */
        ({ body }) => {
          execute(f.values, body);
          const error = new Error(PRIVATE);
          if (asyncRejection) return Promise.reject(error);
          throw error;
        }
      );
      const recovery = createSharedRedisRecovery(f.options);
      await expect(recovery.cleanup()).rejects.toThrow('unsettled_remote_outcome');
      expect(recovery.summary()).toMatchObject({ requests: 8, verifiedSlots: 128,
        failures: ['unsettled_remote_outcome', 'cleanup_unverified'] });
      expect(JSON.stringify(recovery.summary())).not.toContain(PRIVATE);
      await expect(recovery.cleanup()).rejects.toThrow('unsettled_remote_outcome');
      expect(f.transport.send).toHaveBeenCalledTimes(8);
    }
  );

  /** Ignoring AbortSignal must neither hang recovery nor leave its timers running. */
  it('bounds never-settling transports and consumes no retry allowance', async () => {
    jest.useFakeTimers();
    jest.spyOn(performance, 'now').mockReturnValue(1000);
    const f = fixture();
    f.transport.send.mockImplementation(
      /** Simulate an uncooperative network adapter without any actual I/O. */
      () => new Promise(/** Deliberately never acknowledge this synthetic request. */ () => {})
    );
    const recovery = createSharedRedisRecovery({ ...f.options, limits: { requestTimeoutMs: 10 } });
    const failed = expect(recovery.cleanup()).rejects.toThrow('unsettled_remote_outcome');
    await jest.runAllTimersAsync();
    await failed;
    expect(f.transport.send).toHaveBeenCalledTimes(8);
    expect(f.transport.send.mock.calls.every(
      /** Each local deadline signals cancellation even if the adapter ignores it. */
      ([request]) => request.signal.aborted
    )).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  /** Expiring the whole cleanup budget prevents remaining commands from starting. */
  it('uses the monotonic deadline to stop later batches', async () => {
    const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
    const wall = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const f = fixture();
    f.transport.send.mockImplementation(
      /** Jump wall time independently; only the monotonic budget may govern dispatch. */
      async ({ body }) => {
        time.mockReturnValue(body[0][0] === 'del' ? 1900 : 2000);
        wall.mockReturnValue(-999999);
        return execute(f.values, body);
      }
    );
    const recovery = createSharedRedisRecovery({ ...f.options, limits: { durationMs: 1000 } });
    await expect(recovery.cleanup()).rejects.toThrow('cleanup_time_bound');
    expect(f.transport.send).toHaveBeenCalledTimes(2);
    expect(recovery.summary().verifiedSlots).toBe(32);
  });

  /** A scheduling delay must not start a destructive request after the overall deadline. */
  it('checks the deadline again immediately before sending', async () => {
    const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
    const f = fixture();
    const recovery = createSharedRedisRecovery({ ...f.options, limits: { durationMs: 1000 } });
    const failed = expect(recovery.cleanup()).rejects.toThrow('cleanup_time_bound');
    time.mockReturnValue(2000);
    await failed;
    expect(f.transport.send).not.toHaveBeenCalled();
    expect(recovery.summary()).toMatchObject({ state: 'closed', verifiedSlots: 0,
      failures: ['cleanup_time_bound', 'cleanup_unverified'] });
    expect(f.values.size).toBe(4);
  });

  /** Deferred dispatch gets only the remaining budget, even if its adapter ignores abort. */
  it('caps the request timeout by the remaining time at dispatch', async () => {
    jest.useFakeTimers();
    const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
    const f = fixture();
    f.transport.send.mockImplementation(
      /** Keep the synthetic request pending until its locally enforced timeout. */
      () => new Promise(/** Deliberately leave this transport unacknowledged. */ () => {})
    );
    const recovery = createSharedRedisRecovery({ ...f.options,
      limits: { durationMs: 1000, requestTimeoutMs: 1000 } });
    const failed = expect(recovery.cleanup()).rejects.toThrow('cleanup_time_bound');
    time.mockReturnValue(1950);
    await jest.advanceTimersByTimeAsync(0);
    expect(f.transport.send).toHaveBeenCalledTimes(1);
    const signal = f.transport.send.mock.calls[0][0].signal;
    await jest.advanceTimersByTimeAsync(49);
    expect(signal.aborted).toBe(false);
    time.mockReturnValue(2000);
    await jest.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    await failed;
    expect(f.transport.send).toHaveBeenCalledTimes(1);
    expect(recovery.summary().failures).toEqual([
      'unsettled_remote_outcome', 'cleanup_unverified', 'cleanup_time_bound',
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([1999, 2000])('checks the final EXISTS reply at monotonic time %s',
    /** All requests finish; only the last reply's arrival time changes across cases. */
    async (replyTime) => {
      const time = jest.spyOn(performance, 'now').mockReturnValue(1000);
      const f = fixture();
      f.transport.send.mockImplementation(
        /** Advance the clock only on the eighth and final request. */
        async ({ body }) => {
          if (f.transport.send.mock.calls.length === 8) {
            expect(body[0][0]).toBe('exists');
            time.mockReturnValue(replyTime);
          }
          return execute(f.values, body);
        }
      );
      const recovery = createSharedRedisRecovery({ ...f.options, limits: { durationMs: 1000 } });
      if (replyTime < 2000) await expect(recovery.cleanup()).resolves.toMatchObject({ failures: [] });
      else await expect(recovery.cleanup()).rejects.toThrow('cleanup_time_bound');
      expect(f.transport.send).toHaveBeenCalledTimes(8);
      expect(recovery.summary()).toMatchObject({ state: 'closed', requests: 8, verifiedSlots: 128 });
    }
  );

  /** A terminated JS writer loses its registry; another realm can still recover its slots. */
  it('recovers an acknowledged write after terminating the original worker', async () => {
    sequence++;
    const runId = `github-7${sequence}-1`;
    const values = new Map([['application-key', 'retained']]);
    const source = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { Redis } = require(workerData.sdk);
      const { createSharedRedisIntegration } = require(workerData.helper);
      /** Bridge serialized SDK calls only to the parent's in-memory server. */
      global.fetch = async (_url, options) => {
        const response = new Promise(
          /** Await the mock server reply; never delegate to the original fetch. */
          (resolve) => parentPort.once('message', resolve)
        );
        parentPort.postMessage({ type: 'request', body: JSON.parse(options.body) });
        return new Response(JSON.stringify(await response), { status: 200 });
      };
      /** Acknowledge one write and keep the worker alive until the test terminates it. */
      async function writeOnce() {
        const owner = createSharedRedisIntegration({ ...workerData.target,
          runId: workerData.runId, suite: 'redis' });
        const Guarded = owner.wrapRedis(Redis);
        await new Guarded(workerData.target).set('private-logical-key', 'value', { ex: 60 });
        parentPort.on('message', /** Keep the writer alive without performing work. */ () => {});
        parentPort.postMessage({ type: 'acknowledged' });
      }
      writeOnce().catch(/** Report only a static failure to the parent. */ () => {
        parentPort.postMessage({ type: 'failed' });
      });
    `;
    const worker = new Worker(source, { eval: true, workerData: { runId, target: TARGET,
      sdk: require.resolve('@upstash/redis'),
      helper: path.resolve(__dirname, '../sharedRedisIntegration.js') } });
    let timer;
    try {
      await new Promise(
        /** Retain only fake Redis state outside the worker, not its logical-key registry. */
        (resolve, reject) => {
          timer = setTimeout(/** Bound a broken fixture's handshake. */ () => reject(new Error('Worker deadline')), 3000);
          worker.once('error', /** Keep worker internals out of failure output. */ () => reject(new Error('Worker failed')));
          worker.on('message',
            /** Reply to actual SDK serialization and wait for its SET acknowledgement. */
            (message) => {
              if (message.type === 'acknowledged') { resolve(); return; }
              if (message.type === 'failed') { reject(new Error('Worker write failed')); return; }
              if (message.type !== 'request') return;
              const batch = Array.isArray(message.body[0]) ? message.body : [message.body];
              const replies = batch.map(
                /** The original writer may only submit this one expiring SET. */
                ([command, key, value]) => {
                  if (command !== 'set') throw new Error('Unexpected worker command');
                  values.set(key, value);
                  return { result: Buffer.from('OK').toString('base64') };
                }
              );
              worker.postMessage(Array.isArray(message.body[0]) ? replies : replies[0]);
            }
          );
        }
      );
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
    expect(values.size).toBe(2);
    const recovery = createSharedRedisRecovery({ runId, suite: 'redis', ...TARGET,
      writerStopped: true, remoteOutcome: 'settled', transport: { ...TARGET,
        /** Independent transport reconstructs slots after the writer and all its state are gone. */
        async send({ body }) { return execute(values, body); },
      } });
    await expect(recovery.cleanup()).resolves.toMatchObject({ verifiedSlots: 128, requests: 8 });
    expect([...values]).toEqual([['application-key', 'retained']]);
  });
});
