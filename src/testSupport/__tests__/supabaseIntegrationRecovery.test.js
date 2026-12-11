const { validateSupabaseIntegrationPolicy } = require('../supabaseIntegrationPolicy');

/** Build synthetic explicit budgets/identities only; these are never live execution defaults. */
function policyInput() {
  const work = { requests: 8, requestBytes: 32768, responseBytes: 1024, concurrency: 2 };
  const cleanup = { requests: 24, requestBytes: 98304, responseBytes: 3072, concurrency: 1 };
  const resources = ['auth_identity', 'owner', 'receipt', 'date', 'catalog'].map(
    /** Give each selector an independently reviewed synthetic resource and cleanup operation pair. */
    (type) => ({ id: type, selectorType: type, container: type === 'auth_identity' ? 'auth.users' : type,
      lookupOperation: `${type}_lookup`, cleanupOperation: `${type}_remove`,
      catalogName: type === 'catalog' ? 'temporary_probe' : null,
      expectation: type === 'catalog' ? 'd'.repeat(64) : null })
  );
  const operations = resources.flatMap(
    /** Model one mutation and two exact recovery operations per synthetic resource. */
    (resource) => [
      { id: `${resource.id}_create`, phase: 'work', action: 'mutate', resourceId: resource.id },
      { id: resource.lookupOperation, phase: 'cleanup', action: 'read', resourceId: resource.id },
      { id: resource.cleanupOperation, phase: 'cleanup', action: 'mutate', resourceId: resource.id },
    ]
  );
  operations.push({ id: 'read', phase: 'work', action: 'read', resourceId: 'auth_identity' });
  return { version: 1, sourceSha: 'a'.repeat(40), runId: 'b'.repeat(32), approvalRevision: 'c'.repeat(32),
    target: { origin: 'https://private-sentinel.invalid', revision: 'e'.repeat(32) },
    approvedAt: 900, startedAt: 1000, workDeadlineAt: 10000, deadlineAt: 20000, expiresAt: 21000,
    perRequest: { timeoutMs: 100, requestBytes: 4096, responseBytes: 128 },
    budgets: { total: { requests: 32, requestBytes: 131072, responseBytes: 4096, concurrency: 3 }, work, cleanup },
    suites: [{ id: 'suite_a', workDeadlineAt: 10000, deadlineAt: 20000,
      operations: operations.map(/** Approve only explicitly enumerated synthetic operations. */ (o) => o.id),
      budgets: { work: { ...work }, cleanup: { ...cleanup } } }],
    operations, resources, ownership: { maxRecords: 10, maxBytes: 20000,
      selectorTypes: ['auth_identity', 'owner', 'receipt', 'date', 'catalog'] } };
}

/** Validate a private fixture with a controlled clock; optional edits exercise rejected policy boundaries. */
function context(change) {
  const input = policyInput();
  if (change) change(input);
  let now = 1000;
  const policy = validateSupabaseIntegrationPolicy(input,
    /** Keep time deterministic and injectable; never read environment or provider state. */ () => now);
  return { policy,
    /** Advance the synthetic clock to test expiry and rollback. */
    setNow(value) { now = value; } };
}

/** Split synthetic quotas across two suites so refusal isolation is tested below the shared run caps. */
function addSecondSuite(input) {
  for (const phase of ['work', 'cleanup']) {
    for (const key of ['requests', 'requestBytes', 'responseBytes']) input.suites[0].budgets[phase][key] /= 2;
    input.suites[0].budgets[phase].concurrency = 1;
  }
  input.budgets.cleanup.concurrency = 2;
  input.budgets.total.concurrency = 4;
  input.suites.push({ ...JSON.parse(JSON.stringify(input.suites[0])), id: 'suite_b' });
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

const { createSupabaseIntegrationRecovery } = require('../supabaseIntegrationRecovery');
const { consumeOwnershipPermit } = require('../supabaseIntegrationOwnership');

/** Decode bounded synthetic replies only; real exact-lookup/cleanup semantics need a reviewed adapter. */
function adapters(policy) {
  const result = {};
  for (const resource of policy.resources) {
    result[resource.id] = {
      /** Interpret a complete exact-lookup result without scanning or adding selectors. */
      lookup(bytes) { return JSON.parse(bytes.toString()); },
      /** Interpret one cleanup response without assuming remote settlement. */
      cleanup(bytes) { return JSON.parse(bytes.toString()); },
    };
  }
  return result;
}

/** Return only the small constrained reply shape expected by the injected decoders. */
function reply(value) { return response([JSON.stringify(value)]); }

describe('independent exact recovery', /** Test failure continuation, ambiguity and consumed claims offline. */ () => {
  test('absent now preserves original ambiguity and every reservation', /** Lookup observations cannot qualify the original run. */ async () => {
    const { policy } = context();
    const store = memoryStore(policy);
    const writer = await createSupabaseIntegrationOwnership({ policy, store });
    await writer.reserve(authIntent());
    const ownership = await createSupabaseIntegrationOwnership({ policy, store });
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => reply({ outcome: 'absent' }));
    const runner = channel(policy, send);
    const recovery = createSupabaseIntegrationRecovery({ policy, ownership, cleanup: runner.cleanup, adapters: adapters(policy) });
    const result = await recovery.run();
    expect(result).toMatchObject({ attempted: 1, failed: 0, unattempted: 0, absentNow: 1,
      originalAmbiguous: 1, reservationsRetained: 1, remoteSettlement: 'unproven' });
    expect(await recovery.run()).toBe(result);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('private-sentinel');
    expect(JSON.stringify(result)).not.toContain('fixture-1');
    const restarted = await createSupabaseIntegrationOwnership({ policy, store });
    await expect(createSupabaseIntegrationRecovery({ policy, ownership: restarted,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run()).rejects.toThrow('reservation_consumed');
  });

  test('resolves a lost Auth response only by exact lookup then deletes and verifies', /** Returned IDs remain private and bound to the preselected identity. */ async () => {
    const { policy } = context();
    const store = memoryStore(policy);
    const original = await createSupabaseIntegrationOwnership({ policy, store });
    await original.reserve(authIntent());
    const ownership = await createSupabaseIntegrationOwnership({ policy, store });
    const userId = '11111111-1111-4111-8111-111111111111';
    const send = jest.fn()
      .mockResolvedValueOnce(reply({ outcome: 'present', observedId: userId }))
      .mockResolvedValueOnce(reply({ outcome: 'deleted' }))
      .mockResolvedValueOnce(reply({ outcome: 'absent' }));
    const runner = channel(policy, send);
    const result = await createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run();
    expect(result).toMatchObject({ attempted: 1, deleted: 1, absentNow: 1, originalAmbiguous: 1 });
    expect(send.mock.calls.map(/** Project static operation labels to verify exact dependency-safe request order. */ ([r]) => r.operation.id)).toEqual(['auth_identity_lookup', 'auth_identity_remove', 'auth_identity_lookup']);
    expect(JSON.parse(send.mock.calls[0][0].body)).toEqual({ container: 'auth.users', selector: authIntent().selector, observedId: null });
    expect(JSON.parse(send.mock.calls[1][0].body)).toMatchObject({ selector: authIntent().selector, observedId: userId });
    expect(JSON.parse(send.mock.calls[2][0].body)).toEqual({ container: 'auth.users', selector: authIntent().selector, observedId: userId });
    expect(JSON.stringify(result)).not.toContain(userId);
  });

  test.each(['returned', 'rejected'])('continues independent cleanup after %s errors', /** A failing first fixture must not skip eligible later fixtures. */ async (kind) => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    await ownership.reserve(authIntent());
    await ownership.reserve(authIntent(2));
    const send = jest.fn();
    if (kind === 'returned') send.mockResolvedValueOnce(reply({ outcome: 'error' }));
    else send.mockRejectedValueOnce(new Error('private-sentinel'));
    send.mockResolvedValue(reply({ outcome: 'absent' }));
    const runner = channel(policy, send);
    const result = await createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run();
    expect(result).toMatchObject({ attempted: 2, failed: 1, unattempted: 0, absentNow: 1 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain('private-sentinel');
  });

  test('records unattempted work after cleanup exhaustion', /** Independent cleanup has a real limit, not an unlimited finally path. */ async () => {
    const { policy } = context(/** Reduce synthetic capacity to exercise the final allowance without provider traffic. */ (p) => {
      p.budgets.cleanup.requests = p.suites[0].budgets.cleanup.requests = 1;
    });
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    await ownership.reserve(authIntent());
    await ownership.reserve(authIntent(2));
    await ownership.reserve(authIntent(3));
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => reply({ outcome: 'absent' }));
    const runner = channel(policy, send);
    const result = await createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run();
    expect(result).toMatchObject({ attempted: 1, failed: 0, unattempted: 2, absentNow: 1, reservationsRetained: 3 });
    expect(result.failures).toContain('cleanup_bound');
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('ordinary exhaustion cannot consume cleanup capacity', /** A terminal work phase still leaves independent recovery available. */ async () => {
    const { policy } = context(/** Reduce synthetic capacity to exercise the final allowance without provider traffic. */ (p) => {
      p.budgets.work.requests = p.suites[0].budgets.work.requests = 1;
    });
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    await ownership.reserve(authIntent());
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => reply({ outcome: 'absent' }));
    const runner = channel(policy, send);
    const read = { target: policy.target.origin, suiteId: 'suite_a', operationId: 'read', body: '{}' };
    await runner.work.request(read);
    expect((await runner.work.request(read)).code).toBe('resource_bound');
    const result = await createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run();
    expect(result.absentNow).toBe(1);
    expect(runner.summary().cleanup.reserved).toBe(1);
  });

  test('retains Auth parents when child cleanup fails and continues independent fixtures', /** Deletion order cannot remove an unresolved dependent owner. */ async () => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    const permit = await ownership.reserve(authIntent());
    consumeOwnershipPermit(permit, policy, 'suite_a', 'auth_identity_create', 'work');
    const observedId = '11111111-1111-4111-8111-111111111111';
    await ownership.recordOutcome(permit, { state: 'response_completed', observedId });
    await ownership.reserve({ ...authIntent(2), operationId: 'owner_create', resourceId: 'owner',
      parentId: authIntent().id, selector: { type: 'owner', ownerId: observedId } });
    await ownership.reserve(authIntent(3));
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async ({ operation }) => reply({ outcome: operation.resourceId === 'owner' ? 'error' : 'absent' }));
    const runner = channel(policy, send);
    const result = await createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run();
    expect(result).toMatchObject({ attempted: 2, failed: 1, unattempted: 1, absentNow: 1 });
    expect(send.mock.calls.map(/** Project static operation labels to verify exact dependency-safe request order. */ ([r]) => r.operation.id)).toEqual(['auth_identity_lookup', 'owner_lookup']);
    expect(result.failures).toContain('dependency_unresolved');
  });

  test('rejects decoder selector expansion and bare settlement claims', /** Private lookup data cannot widen cleanup or assert a gate pass. */ async () => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    await ownership.reserve(authIntent());
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => reply({ outcome: 'present', observedId: '11111111-1111-4111-8111-111111111111', selector: '*' }));
    const runner = channel(policy, send);
    expect(/** Invoke the boundary lazily so Jest can assert its static refusal. */ () => createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy), settled: true })).toThrow('invalid_recovery');
    const result = await createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run();
    expect(result).toMatchObject({ failed: 1, deleted: 0, originalAmbiguous: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('refuses expired recovery before any dispatch', /** Time and attribution are required even for cleanup. */ async () => {
    const { policy, setNow } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    await ownership.reserve(authIntent());
    const send = jest.fn();
    const runner = channel(policy, send);
    const recovery = createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) });
    setNow(20000);
    await expect(recovery.run()).rejects.toThrow('expired');
    expect(send).not.toHaveBeenCalled();
  });

  test.each(['timer', 'clock'])('per-request cleanup timeout via %s still attempts later independent fixtures', /** One hung lookup cannot consume the whole teardown sequence. */ async (source) => {
    jest.useFakeTimers();
    try {
      const { policy, setNow } = context();
      const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
      await ownership.reserve(authIntent());
      await ownership.reserve(authIntent(2));
      const send = jest.fn().mockImplementationOnce(
        /** Advance only the request clock or leave headers pending until the local timer fires. */
        () => {
          if (source === 'clock') { setNow(1100); return reply({ outcome: 'absent' }); }
          return new Promise(/** Model headers that never arrive without allocating timers or network. */ () => {});
        }
      ).mockResolvedValue(reply({ outcome: 'absent' }));
      const runner = channel(policy, send);
      const pending = createSupabaseIntegrationRecovery({ policy, ownership,
        cleanup: runner.cleanup, adapters: adapters(policy) }).run();
      if (source === 'timer') await jest.advanceTimersByTimeAsync(101);
      expect(await pending).toMatchObject({ attempted: 2, failed: 1, absentNow: 1, unattempted: 0 });
      expect(send).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  test('lookup cannot replace an already recorded Auth owner', /** A changed result must block deletion rather than redirect it. */ async () => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    const permit = await ownership.reserve(authIntent());
    consumeOwnershipPermit(permit, policy, 'suite_a', 'auth_identity_create', 'work');
    await ownership.recordOutcome(permit, { state: 'response_completed', observedId: '11111111-1111-4111-8111-111111111111' });
    const send = jest.fn().mockResolvedValue(reply({ outcome: 'present', observedId: '22222222-2222-4222-8222-222222222222' }));
    const runner = channel(policy, send);
    const result = await createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run();
    expect(result).toMatchObject({ attempted: 1, failed: 1, deleted: 0, reservationsRetained: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('suite expiry stops remaining cleanup without consuming a different allowance', /** A per-suite deadline remains binding below the run deadline. */ async () => {
    const { policy, setNow } = context(/** Give this suite a shorter cleanup window than its run. */ (p) => {
      p.suites[0].deadlineAt = 15000;
    });
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    await ownership.reserve(authIntent());
    await ownership.reserve(authIntent(2));
    setNow(14950);
    const send = jest.fn(/** Expire the suite after headers arrive to exercise the response-time guard. */ async () => {
      setNow(15000);
      return reply({ outcome: 'absent' });
    });
    const runner = channel(policy, send);
    const result = await createSupabaseIntegrationRecovery({ policy, ownership,
      cleanup: runner.cleanup, adapters: adapters(policy) }).run();
    expect(result).toMatchObject({ attempted: 1, failed: 1, unattempted: 1, absentNow: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test.each(['requests', 'requestBytes', 'responseBytes', 'deadline', 'expired_before_dispatch'])('continues another suite after suite-local %s exhaustion',
    /** Dedicated suite allowances cannot close the shared cleanup channel or skip independent reservations. */ async (limit) => {
      const { policy, setNow } = context(/** Restrict only suite A while leaving suite B's allowance available. */ (p) => {
        addSecondSuite(p);
        if (limit === 'requests') p.suites[0].budgets.cleanup.requests = 1;
        if (limit === 'responseBytes') p.suites[0].budgets.cleanup.responseBytes = p.perRequest.responseBytes;
        if (limit === 'requestBytes') {
          p.perRequest.requestBytes = Buffer.byteLength(JSON.stringify({ container: 'auth.users',
            selector: authIntent().selector, observedId: '11111111-1111-4111-8111-111111111111' }));
          p.suites[0].budgets.cleanup.requestBytes = p.perRequest.requestBytes;
        }
        if (['deadline', 'expired_before_dispatch'].includes(limit)) p.suites[0].deadlineAt = 15000;
      });
      const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
      await ownership.reserve({ ...authIntent(3), suiteId: 'suite_b' });
      await ownership.reserve(authIntent());
      await ownership.reserve(authIntent(2));
      if (limit === 'deadline') setNow(14950);
      if (limit === 'expired_before_dispatch') setNow(15000);
      const send = jest.fn(/** Expire only suite A, or consume one request from its restricted quota. */ async ({ suiteId }) => {
        if (limit === 'deadline' && suiteId === 'suite_a') setNow(15000);
        return reply({ outcome: 'absent' });
      });
      const runner = channel(policy, send);
      const result = await createSupabaseIntegrationRecovery({ policy, ownership,
        cleanup: runner.cleanup, adapters: adapters(policy) }).run();
      const alreadyExpired = limit === 'expired_before_dispatch';
      expect(result).toMatchObject({ attempted: alreadyExpired ? 1 : 2, failed: limit === 'deadline' ? 1 : 0,
        unattempted: alreadyExpired ? 2 : 1, absentNow: limit === 'deadline' || alreadyExpired ? 1 : 2 });
      expect(result.failures).toContain('cleanup_bound');
      expect(send.mock.calls.map(/** Identify which approved suites actually reached the provider. */ ([r]) => r.suiteId))
        .toEqual(alreadyExpired ? ['suite_b'] : ['suite_a', 'suite_b']);
      expect(runner.summary().cleanup).toMatchObject({ reserved: alreadyExpired ? 1 : 2, closed: false, active: 0 });
    });

  test.each(['deadline', 'target'])('stops all suites after a run-wide %s failure',
    /** Suite isolation cannot weaken a shared run deadline or pinned target. */ async (kind) => {
      const { policy, setNow } = context(addSecondSuite);
      const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
      await ownership.reserve({ ...authIntent(2), suiteId: 'suite_b' });
      await ownership.reserve(authIntent());
      const transport = { target: policy.target.origin, retries: 0, redirect: 'error',
        send: jest.fn(/** Invalidate the shared run contract after its first provider dispatch. */ async () => {
          if (kind === 'deadline') setNow(20000);
          else transport.target = 'https://other.invalid';
          return reply({ outcome: 'absent' });
        }) };
      const runner = createSupabaseIntegrationTransport({ policy, transport });
      const result = await createSupabaseIntegrationRecovery({ policy, ownership,
        cleanup: runner.cleanup, adapters: adapters(policy) }).run();
      expect(result).toMatchObject({ attempted: 1, failed: 1, unattempted: 1, absentNow: 0 });
      expect(transport.send).toHaveBeenCalledTimes(1);
      expect(runner.summary().cleanup.closed).toBe(true);
    });
});
