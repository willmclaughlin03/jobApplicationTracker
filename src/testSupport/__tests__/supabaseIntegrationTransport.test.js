const { context } = require('../supabaseIntegrationTestFixtures');
const { validateSupabaseIntegrationPolicy } = require('../supabaseIntegrationPolicy');

const { createSupabaseIntegrationTransport } = require('../supabaseIntegrationTransport');

/** Create a bounded synthetic Web stream, including deliberately deceptive header metadata. */
function response(chunks = ['{}'], status = 200, extra = {}) {
  return { status, redirected: false, body: new ReadableStream({
    /** Enqueue exact test bytes so streaming caps are exercised rather than pre-parsed JSON. */
    start(controller) { for (const chunk of chunks) controller.enqueue(Buffer.from(chunk)); controller.close(); },
  }), ...extra };
}

/** Inject the entire transport; no real network or SDK instance exists in these tests. */
function channel(policy, send) {
  return createSupabaseIntegrationTransport({ policy,
    transport: { target: policy.target.origin, retries: 0, redirect: 'error', send } });
}

const { createSupabaseIntegrationOwnership } = require('../supabaseIntegrationOwnership');

/** Copy only synthetic JSON fixtures to simulate process-independent persistence. */
function copy(value) { return JSON.parse(JSON.stringify(value)); }

/** Model atomic snapshot CAS; this fake is contract evidence, never a real durability qualification. */
function memoryStore(policy) {
  let snapshot = { complete: true, scope: { runId: policy.runId, sourceSha: policy.sourceSha,
    approvalRevision: policy.approvalRevision, targetRevision: policy.target.revision },
  revision: 0, recoveryClaimed: false, records: [] };
  return {
    load: jest.fn(/** Read a fresh complete snapshot, not a controller's old registry. */ async () => copy(snapshot)),
    compareAndSwap: jest.fn(/** Reject concurrent/stale claims before atomically replacing the fixture. */ async (request) => {
      if (request.expectedRevision !== snapshot.revision) return { acknowledged: false, revision: snapshot.revision };
      snapshot = copy(request.snapshot);
      return { acknowledged: true, revision: snapshot.revision };
    }),
    /** Inspect private synthetic persistence only inside offline tests. */
    snapshot() { return copy(snapshot); },
  };
}

/** Reserve an exact synthetic Auth identity without any password, token or arbitrary payload. */
function authIntent(number = 1) {
  return { id: number.toString(16).padStart(32, '0'), suiteId: 'suite_a', operationId: 'auth_identity_create',
    resourceId: 'auth_identity', selector: { type: 'auth_identity', identity: `fixture-${number}@example.invalid` },
    parentId: null };
}

/** Create a read request whose string body has a known UTF-8 payload size. */
function request(policy, body = '{}') {
  return { target: policy.target.origin, suiteId: 'suite_a', operationId: 'read', body };
}

describe('bounded injected Supabase transport', /** Exercise observable cancellation/resource boundaries. */ () => {
  afterEach(/** Restore timer machinery after each deterministic timeout test. */ () => { jest.useRealTimers(); });

  test('requires an injected single-attempt transport', /** No default may reach global fetch. */ () => {
    const { policy } = context();
    expect(/** Invoke the boundary lazily so Jest can assert its static refusal. */ () => createSupabaseIntegrationTransport({ policy })).toThrow('invalid_input');
    expect(/** Invoke the boundary lazily so Jest can assert its static refusal. */ () => createSupabaseIntegrationTransport({ policy, transport: {
      target: policy.target.origin, retries: 1, redirect: 'error', send: jest.fn(),
    } })).toThrow('invalid_input');
  });

  test('completes a streamed response while withholding all raw content', /** Private bytes stay inside the decoder only. */ async () => {
    const { policy } = context();
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => response(['private-sentinel']));
    const runner = channel(policy, send);
    const inspect = jest.fn();
    const result = await runner.work.request(request(policy), { inspect });
    expect(result).toMatchObject({ ok: true, admitted: true, dispatched: true,
      responseCompleted: true, remoteOutcome: 'unsettled' });
    expect(inspect.mock.calls[0][0].toString()).toBe('private-sentinel');
    expect(JSON.stringify([result, runner.summary()])).not.toContain('private-sentinel');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ retries: 0, redirect: 'error' });
  });

  test.each(['requests', 'responseBytes', 'requestBytes'])('atomically reserves the final %s allowance',
    /** Concurrent callers cannot both consume the final request or byte reservation. */ async (limit) => {
      const { policy } = context(/** Reduce synthetic capacity to exercise the final allowance without provider traffic. */ (p) => {
        if (limit === 'requests') p.budgets.work.requests = p.suites[0].budgets.work.requests = 1;
        if (limit === 'responseBytes') p.budgets.work.responseBytes = p.suites[0].budgets.work.responseBytes = 128;
        if (limit === 'requestBytes') {
          p.perRequest.requestBytes = 2;
          p.budgets.work.requestBytes = p.suites[0].budgets.work.requestBytes = 2;
        }
      });
      const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => response());
      const runner = channel(policy, send);
      const results = await Promise.all([runner.work.request(request(policy)), runner.work.request(request(policy))]);
      expect(results.filter(/** Count admitted callers to verify atomic reservation of the final allowance. */ (r) => r.admitted)).toHaveLength(1);
      expect(runner.summary().work.reserved).toBe(1);
      expect(runner.summary().cleanup.reserved).toBe(0);
      expect(send.mock.calls.length).toBeLessThanOrEqual(1);
      expect(results.some(/** Identify the static budget refusal among competing callers. */ (r) => r.code === 'resource_bound')).toBe(true);
    });

  test.each(['oversized', 'target', 'operation', 'cancelled'])('refuses %s work before dispatch',
    /** Invalid input cannot consume or invoke a provider attempt. */ async (kind) => {
      const { policy } = context();
      const send = jest.fn();
      const runner = channel(policy, send);
      const input = request(policy);
      const options = {};
      if (kind === 'oversized') input.body = 'x'.repeat(4097);
      if (kind === 'target') input.target = 'https://other.invalid';
      if (kind === 'operation') input.operationId = 'unknown';
      if (kind === 'cancelled') { const ac = new AbortController(); ac.abort('private-sentinel'); options.signal = ac.signal; }
      const result = await runner.work.request(input, options);
      expect(result.dispatched).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect((await runner.work.request(request(policy))).code).toBe('closed');
    });

  test.each(['headers', 'body'])('bounds stalled %s and cleans timers', /** Deadline remains active through EOF. */ async (stage) => {
    jest.useFakeTimers();
    const { policy } = context();
    let sentSignal;
    const send = jest.fn(/** Capture cancellation while stalling synthetic headers or body consumption. */ async ({ signal }) => {
      sentSignal = signal;
      if (stage === 'headers') return new Promise(/** Leave synthetic headers unresolved to verify the independent local deadline. */ () => {});
      return { status: 200, redirected: false, body: new ReadableStream() };
    });
    const runner = channel(policy, send);
    const pending = runner.work.request(request(policy));
    await jest.advanceTimersByTimeAsync(101);
    expect(await pending).toMatchObject({ ok: false, code: 'timeout', dispatched: true, responseCompleted: false });
    expect(sentSignal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    expect(runner.summary().work.ambiguous).toBe(1);
  });

  test.each([undefined, '1'])('caps streamed bytes despite content length %s', /** Untrusted headers cannot bypass streaming bounds. */ async (length) => {
    const { policy } = context();
    const runner = channel(policy, /** Return a synthetic streamed provider reply without network or SDK calls. */ async () => response(['x'.repeat(100), 'y'.repeat(100)], 200,
      { headers: { 'content-length': length } }));
    expect(await runner.work.request(request(policy))).toMatchObject({ code: 'response_bound', dispatched: true, responseCompleted: false });
  });

  test.each(['success', 'rejection'])('ignores late %s after cancellation', /** Late promises remain handled and cannot revive counters. */ async (kind) => {
    jest.useFakeTimers();
    const { policy } = context();
    let resolve;
    let reject;
    const send = jest.fn(/** Retain deferred completion handles to exercise cancellation and late settlement safely. */ () => new Promise(/** Retain deferred completion handles to exercise cancellation and late settlement safely. */ (yes, no) => { resolve = yes; reject = no; }));
    const runner = channel(policy, send);
    const ac = new AbortController();
    const remove = jest.spyOn(ac.signal, 'removeEventListener');
    const inspect = jest.fn();
    const pending = runner.work.request(request(policy), { signal: ac.signal, inspect });
    await jest.advanceTimersByTimeAsync(0);
    ac.abort('private-sentinel');
    const result = await pending;
    const before = runner.summary();
    if (kind === 'success') resolve(response(['private-sentinel']));
    else reject(new Error('private-sentinel'));
    await jest.advanceTimersByTimeAsync(0);
    expect(result).toMatchObject({ ok: false, code: 'cancelled', remoteOutcome: 'unsettled' });
    expect(runner.summary()).toEqual(before);
    expect(inspect).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(jest.getTimerCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('refuses redirects without retrying or leaking provider errors', /** Follow-up requests are never authorized implicitly. */ async () => {
    const { policy } = context();
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => response([], 302));
    const runner = channel(policy, send);
    expect(await runner.work.request(request(policy))).toMatchObject({ code: 'redirect' });
    expect(send).toHaveBeenCalledTimes(1);
    const { policy: otherPolicy } = context();
    const other = channel(otherPolicy, /** Simulate a private provider failure to verify static diagnostics and preserved ambiguity. */ async () => { throw new Error('private-sentinel'); });
    const result = await other.work.request(request(otherPolicy));
    expect(result.code).toBe('transport_failed');
    expect(JSON.stringify(result)).not.toContain('private-sentinel');
  });

  test('requires durable permits for mutations and consumes each once', /** Repeated mutation invocation never reuses durable intent. */ async () => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    const permit = await ownership.reserve(authIntent());
    const input = { ...request(policy), operationId: 'auth_identity_create' };
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => response());
    const runner = channel(policy, send);
    expect((await runner.work.request(input, { permit })).ok).toBe(true);
    expect((await runner.work.request(input, { permit })).ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    const { policy: otherPolicy } = context();
    const unowned = channel(otherPolicy, send);
    expect(await unowned.work.request({ ...request(otherPolicy), operationId: 'auth_identity_create' }))
      .toMatchObject({ code: 'invalid_ownership', dispatched: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('rechecks target and expiry after admission immediately before dispatch', /** A queued send cannot use a changed target or elapsed suite deadline. */ async () => {
    for (const changedTarget of [true, false]) {
      const { policy, setNow } = context();
      const send = jest.fn();
      const transport = { target: policy.target.origin, retries: 0, redirect: 'error', send };
      const runner = createSupabaseIntegrationTransport({ policy, transport });
      const pending = runner.work.request(request(policy));
      if (changedTarget) transport.target = 'https://other.invalid';
      else setNow(10000);
      expect(await pending).toMatchObject({ admitted: true, dispatched: false, ok: false });
      expect(send).not.toHaveBeenCalled();
      expect(runner.summary().work.reserved).toBe(1);
    }
  });

  test('refuses malformed signals without exposing a raw exception', /** Invalid cancellation input cannot escape the sanitized result boundary. */ async () => {
    const { policy } = context();
    const send = jest.fn();
    expect(await channel(policy, send).work.request(request(policy), { signal: {} }))
      .toMatchObject({ ok: false, code: 'invalid_input', dispatched: false });
    expect(send).not.toHaveBeenCalled();
  });

  test('cannot reset the run budget by constructing another transport', /** Only one controller can own a validated policy's counters. */ async () => {
    const { policy } = context(/** Exhaust the single work request while preserving the cleanup reservation. */
      (p) => { p.budgets.work.requests = p.suites[0].budgets.work.requests = 1; });
    const send = jest.fn(/** Complete the sole authorized synthetic work request. */ async () => response());
    const runner = channel(policy, send);
    expect((await runner.work.request(request(policy))).ok).toBe(true);
    expect(/** Reusing the policy must not allocate fresh read counters. */ () => channel(policy, send)).toThrow('invalid_input');
    expect((await runner.work.request(request(policy))).code).toBe('resource_bound');
    expect(send).toHaveBeenCalledTimes(1);
    expect(runner.summary().cleanup).toMatchObject({ reserved: 0, closed: false });
  });

  test('revalidated policies share work and cleanup counters while distinct runs stay independent',
    /** Recreating policy objects must preserve reservations and closure for the approved run. */ async () => {
      const { policy } = context(/** Leave a single work request to expose a reset allowance. */
        (p) => { p.budgets.work.requests = p.suites[0].budgets.work.requests = 1; });
      const send = jest.fn(/** Complete synthetic requests without contacting a provider. */ async () => response());
      const runner = channel(policy, send);
      expect((await runner.work.request(request(policy))).ok).toBe(true);
      const restoredPolicy = validateSupabaseIntegrationPolicy(policy, /** Retain the approved scope with a new policy identity. */ () => 1000);
      const restored = channel(restoredPolicy, send);
      expect(restored.summary()).toEqual(runner.summary());
      expect(await restored.work.request(request(restoredPolicy))).toMatchObject({ code: 'resource_bound', admitted: false });
      expect(runner.summary().work).toMatchObject({ reserved: 1, closed: true });
      expect(await runner.work.request(request(policy))).toMatchObject({ code: 'closed', admitted: false });
      const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
      await ownership.reserve(authIntent());
      const { claimSupabaseIntegrationRecovery } = require('../supabaseIntegrationOwnership');
      const claim = await claimSupabaseIntegrationRecovery(ownership, policy);
      const permit = claim.issue(claim.records[0], 'cleanup', 'auth_identity_lookup');
      expect((await runner.cleanup.request({ ...request(policy), operationId: 'auth_identity_lookup' }, { permit })).ok).toBe(true);
      expect(restored.summary()).toEqual(runner.summary());
      expect(restored.summary().cleanup).toMatchObject({ reserved: 1, completed: 1, closed: false });
      const { policy: otherPolicy } = context();
      const independent = channel(otherPolicy, send);
      expect(independent.summary().work.reserved).toBe(0);
      expect((await independent.work.request(request(otherPolicy))).ok).toBe(true);
      expect(independent.summary().cleanup.reserved).toBe(0);
      expect(send).toHaveBeenCalledTimes(3);
    });

  test('revalidated policies share active concurrency reservations',
    /** A second wrapper cannot dispatch while the approved run's sole active slot is occupied. */ async () => {
      const { policy } = context(/** Allow multiple requests but only one concurrent dispatch. */
        (p) => { p.budgets.work.concurrency = p.suites[0].budgets.work.concurrency = 1; });
      const restoredPolicy = validateSupabaseIntegrationPolicy(policy, /** Recreate only policy identity, preserving all limits. */ () => 1000);
      const send = jest.fn(/** Return a complete response if shared cancellation has not stopped dispatch. */ async () => response());
      const runner = channel(policy, send);
      const restored = channel(restoredPolicy, send);
      const pending = runner.work.request(request(policy));
      expect(restored.summary().work.active).toBe(1);
      expect(await restored.work.request(request(restoredPolicy))).toMatchObject({ code: 'resource_bound', admitted: false });
      await pending;
      expect(runner.summary()).toEqual(restored.summary());
      expect(runner.summary().work).toMatchObject({ reserved: 1, active: 0, closed: true });
      expect(send).not.toHaveBeenCalled();
    });

  test('rejects changed allowances under an already controlled approved scope',
    /** Revalidation cannot widen the original run contract while retaining its approval identity. */ async () => {
      const { policy } = context(/** Pin one work request in the original controller. */
        (p) => { p.budgets.work.requests = p.suites[0].budgets.work.requests = 1; });
      const send = jest.fn();
      channel(policy, send);
      const changed = copy(policy);
      changed.budgets.work.requests = changed.suites[0].budgets.work.requests = 2;
      const changedPolicy = validateSupabaseIntegrationPolicy(changed, /** Keep the synthetic clock within approval. */ () => 1000);
      expect(/** Reject altered approval contents before allocating any additional capacity. */
        () => channel(changedPolicy, send)).toThrow('invalid_input');
      expect(send).not.toHaveBeenCalled();
    });

  test.each(['listener', 'timer'])('does not queue a send after %s setup fails',
    /** Setup errors must be synchronous to admission so a rejected race cannot still dispatch. */ async (stage) => {
      jest.useFakeTimers();
      const { policy } = context();
      const send = jest.fn(/** A setup failure must prevent this otherwise successful provider call. */ async () => response());
      const runner = channel(policy, send);
      const signal = { aborted: false,
        addEventListener: jest.fn(/** Simulate a malformed external signal failing during registration. */ () => {
          if (stage === 'listener') throw new Error('private-sentinel');
        }), removeEventListener: jest.fn() };
      const timer = stage === 'timer' ? jest.spyOn(global, 'setTimeout').mockImplementationOnce(
        /** Fail before the transport can create its send task. */ () => { throw new Error('private-sentinel'); }) : null;
      try {
        const result = await runner.work.request(request(policy), { signal });
        expect(result).toMatchObject({ ok: false, admitted: true, dispatched: false });
        expect(send).not.toHaveBeenCalled();
        expect(signal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function));
        expect(runner.summary().work.active).toBe(0);
        expect(JSON.stringify(result)).not.toContain('private-sentinel');
        expect(jest.getTimerCount()).toBe(0);
      } finally { timer?.mockRestore(); }
    });

  test('listener removal failure preserves the sanitized success and remaining cleanup',
    /** An untrusted signal cannot prevent local abort, reader cleanup, or active-count release. */ async () => {
      jest.useFakeTimers();
      const { policy } = context();
      const reader = { read: jest.fn().mockResolvedValue({ done: true }), cancel: jest.fn(), releaseLock: jest.fn() };
      const send = jest.fn(/** Supply an observable stream reader without retaining any raw response in the result. */
        async () => ({ status: 200, redirected: false, body: {
          /** Return the reader whose final cancellation can be counted despite a failing external listener. */
          getReader() { return reader; },
        } }));
      const runner = channel(policy, send);
      const signal = { aborted: false, addEventListener: jest.fn(),
        removeEventListener: jest.fn(/** Throw a private error during external listener disposal. */ () => { throw new Error('private-sentinel'); }) };
      const result = await runner.work.request(request(policy), { signal });
      expect(result).toMatchObject({ ok: true, code: 'response_completed', dispatched: true });
      expect(JSON.stringify(result)).not.toContain('private-sentinel');
      expect(send.mock.calls[0][0].signal.aborted).toBe(true);
      expect(reader.cancel).toHaveBeenCalledTimes(2);
      expect(runner.summary().work).toMatchObject({ active: 0, completed: 1, failed: 0 });
      expect(jest.getTimerCount()).toBe(0);
    });

  test.each(['listener', 'abort', 'reader'])('checks the deadline after synchronous %s disposal',
    /** Final disposal cannot commit a late success or mislabel the transport's own abort as cancellation. */ async (stage) => {
      jest.useFakeTimers();
      const { policy, setNow } = context();
      let cancellations = 0;
      const reader = { read: jest.fn().mockResolvedValue({ done: true }), releaseLock: jest.fn(),
        cancel: jest.fn(/** Advance time only on the outer request's final reader cleanup. */ () => {
          if (++cancellations === 2 && stage === 'reader') setNow(1100);
        }) };
      const send = jest.fn(/** Observe the transport's disposal abort without creating provider I/O. */ async ({ signal }) => {
        signal.addEventListener('abort', /** Simulate synchronous adapter cleanup consuming the remaining window. */ () => {
          if (stage === 'abort') setNow(1100);
        });
        return { status: 200, redirected: false, body: {
          /** Expose a controlled reader whose second cancellation occurs during final disposal. */ getReader() { return reader; },
        } };
      });
      const signal = { aborted: false, addEventListener: jest.fn(),
        removeEventListener: jest.fn(/** Listener disposal may consume time even when its private error is swallowed. */ () => {
          if (stage === 'listener') { setNow(1100); throw new Error('private-sentinel'); }
        }) };
      const runner = channel(policy, send);
      const result = await runner.work.request(request(policy), { signal });
      expect(result).toMatchObject({ ok: false, code: 'timeout', responseCompleted: true });
      expect(JSON.stringify(result)).not.toContain('private-sentinel');
      expect(runner.summary().work).toMatchObject({ active: 0, failed: 1 });
      expect(jest.getTimerCount()).toBe(0);
    });

  test('bounds consecutive empty body chunks even when the injected clock stays fixed',
    /** A microtask-only stream must terminate locally without relying on timers being delivered. */ async () => {
      jest.useFakeTimers();
      const { policy } = context();
      let reads = 0;
      const reader = { cancel: jest.fn(), releaseLock: jest.fn(),
        read: jest.fn(/** The finite test sentinel prevents a broken implementation from hanging Jest indefinitely. */ async () => {
          if (++reads > 128) throw new Error('private-sentinel');
          return { done: false, value: new Uint8Array(0) };
        }) };
      const runner = channel(policy, /** Inject an immediately resolving stream with no byte progress. */ async () => ({
        status: 200, redirected: false, body: {
          /** Return the empty-chunk stream whose local read count must remain bounded. */ getReader() { return reader; },
        },
      }));
      expect(await runner.work.request(request(policy))).toMatchObject({ ok: false, code: 'response_bound', responseBytes: 0 });
      expect(reads).toBeLessThanOrEqual(128);
      expect(runner.summary().work.active).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

  test('resets the empty-read bound after byte progress', /** Harmless empty chunks between finite payload chunks remain supported. */ async () => {
    const { policy } = context();
    const chunks = [...Array(40).fill(''), 'a', ...Array(40).fill(''), 'b'];
    const inspect = jest.fn();
    const runner = channel(policy, /** Return a finite response with progress separating empty reads. */ async () => response(chunks));
    expect(await runner.work.request(request(policy), { inspect })).toMatchObject({ ok: true, responseBytes: 2 });
    expect(inspect.mock.calls[0][0].toString()).toBe('ab');
  });

  test.each(['queued', 'headers', 'body', 'decoder', 'release'])('checks the request deadline at %s without timer delivery',
    /** Per-request expiry must remain a timeout through the final decoder and response boundary. */ async (stage) => {
      jest.useFakeTimers();
      const { policy, setNow } = context();
      const reader = { read: jest.fn(/** Advance the injected clock at EOF without running the timer queue. */ async () => {
        if (stage === 'body') setNow(1100);
        return { done: true };
      }), cancel: jest.fn(), releaseLock: jest.fn(/** Advance time after the task's last check but before its public completion. */ () => {
        if (stage === 'release') setNow(1100);
      }) };
      const send = jest.fn(/** Advance the header clock or expose a controlled body reader. */ async () => {
        if (stage === 'headers') setNow(1100);
        return ['body', 'release'].includes(stage) ? { status: 200, redirected: false, body: {
          /** Connect the synthetic response to the deadline-advancing reader. */ getReader() { return reader; },
        } } : response();
      });
      const runner = channel(policy, send);
      const inspect = jest.fn(/** Exercise deadline enforcement after synchronous response decoding too. */ () => {
        if (stage === 'decoder') setNow(1100);
      });
      const pending = runner.work.request(request(policy), { inspect });
      if (stage === 'queued') setNow(1100);
      expect(await pending).toMatchObject({ ok: false, code: 'timeout', dispatched: stage !== 'queued' });
      expect(send).toHaveBeenCalledTimes(stage === 'queued' ? 0 : 1);
      expect(runner.summary().work.active).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

  test.each(['clock', 'timer'])('reports authorization expiry when that window ends first via %s',
    /** The authorization deadline remains distinct from the later per-request deadline. */ async (source) => {
      jest.useFakeTimers();
      const { policy, setNow } = context();
      setNow(9950);
      const send = jest.fn(/** Complete at authorization expiry or stall until its timer fires. */ async () => {
        if (source === 'timer') return new Promise(/** Deliberately leave headers pending for local expiry. */ () => {});
        setNow(10000); return response();
      });
      const runner = channel(policy, send);
      const pending = runner.work.request(request(policy));
      if (source === 'timer') await jest.advanceTimersByTimeAsync(50);
      expect(await pending).toMatchObject({ ok: false, code: 'expired', dispatched: true });
      expect(jest.getTimerCount()).toBe(0);
    });
});
