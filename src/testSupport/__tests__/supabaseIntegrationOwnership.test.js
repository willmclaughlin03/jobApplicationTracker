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

const { consumeOwnershipPermit, claimSupabaseIntegrationRecovery } = require('../supabaseIntegrationOwnership');

/** Build a transport mutation whose operation matches the selected durable intent. */
function mutation(policy, operationId = 'auth_identity_create') {
  return { target: policy.target.origin, suiteId: 'suite_a', operationId, body: '{}' };
}

describe('durable intent contract', /** Test persistence and reconstruction without a live store. */ () => {
  afterEach(/** Return timers to Jest's default lifecycle after stalled-store tests. */ () => { jest.useRealTimers(); });

  test('failed durable acknowledgement permits zero mutation dispatches', /** A store error cannot manufacture ownership. */ async () => {
    const { policy } = context();
    const store = memoryStore(policy);
    const ownership = await createSupabaseIntegrationOwnership({ policy, store });
    store.compareAndSwap.mockRejectedValue(new Error('private-sentinel'));
    await expect(ownership.reserve(authIntent())).rejects.toThrow('store_failed');
    const send = jest.fn(/** Return a synthetic streamed provider reply without network or SDK calls. */ async () => response());
    const result = await channel(policy, send).work.request(mutation(policy), { permit: {} });
    expect(result.dispatched).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(ownership.summary().available).toBe(false);
  });

  test('expiry during persistence prevents dispatch even when CAS committed', /** A durable may-dispatch record survives the expiry window. */ async () => {
    const { policy, setNow } = context();
    const store = memoryStore(policy);
    const original = store.compareAndSwap.getMockImplementation();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store });
    store.compareAndSwap.mockImplementation(/** Commit to the fake store then expire approval before acknowledgement reaches the writer. */ async (request) => {
      const ack = await original(request);
      setNow(10000);
      return ack;
    });
    await expect(ownership.reserve(authIntent())).rejects.toThrow('store_failed');
    expect(store.snapshot().records[0].state).toBe('may_dispatch');
    const send = jest.fn();
    expect((await channel(policy, send).work.request(mutation(policy))).dispatched).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  test('stalled persistence is bounded and late rejection is handled', /** Store cooperation is not required for local timeout. */ async () => {
    jest.useFakeTimers();
    const { policy } = context();
    const store = memoryStore(policy);
    const ownership = await createSupabaseIntegrationOwnership({ policy, store });
    let reject;
    store.compareAndSwap.mockImplementation(/** Retain deferred completion handles to exercise cancellation and late settlement safely. */ () => new Promise(/** Retain deferred completion handles to exercise cancellation and late settlement safely. */ (_, no) => { reject = no; }));
    const pending = expect(ownership.reserve(authIntent())).rejects.toThrow('store_failed');
    await jest.advanceTimersByTimeAsync(101);
    await pending;
    reject(new Error('private-sentinel'));
    await jest.advanceTimersByTimeAsync(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each(['queued', 'committed'])('enforces the store request deadline while %s without timer delivery',
    /** A delayed timer cannot authorize late CAS work or revive a possibly committed controller. */ async (stage) => {
      jest.useFakeTimers();
      const { policy, setNow } = context();
      const store = memoryStore(policy);
      const original = store.compareAndSwap.getMockImplementation();
      const ownership = await createSupabaseIntegrationOwnership({ policy, store });
      if (stage === 'committed') store.compareAndSwap.mockImplementation(
        /** Persist the record, then advance only the injected clock before returning its ACK. */
        async (request) => { const ack = await original(request); setNow(1100); return ack; });
      const pending = ownership.reserve(authIntent());
      if (stage === 'queued') setNow(1100);
      await expect(pending).rejects.toThrow('store_failed');
      expect(store.compareAndSwap).toHaveBeenCalledTimes(stage === 'queued' ? 0 : 1);
      expect(ownership.summary().available).toBe(false);
      await expect(ownership.reserve(authIntent(2))).rejects.toThrow('store_failed');
      const restored = await createSupabaseIntegrationOwnership({ policy, store });
      expect(restored.summary().records).toBe(stage === 'queued' ? 0 : 1);
      expect(jest.getTimerCount()).toBe(0);
    });

  test.each([
    ['auth_identity', -1], ['auth_identity', 0], ['receipt', -1], ['receipt', 0],
  ])('checks the exact %s recovery descriptor at cap offset %s before CAS',
    /** Recovery must fit with any resolved Auth UUID; an exact byte fit remains usable. */ async (type, offset) => {
      const intent = type === 'auth_identity' ? authIntent() : { ...authIntent(),
        operationId: 'receipt_create', resourceId: 'receipt', selector: { type: 'receipt', receiptId: 'fixture' } };
      const observedId = type === 'auth_identity' ? '11111111-1111-4111-8111-111111111111' : null;
      const descriptor = { container: type === 'auth_identity' ? 'auth.users' : 'receipt', selector: intent.selector, observedId };
      const { policy } = context(/** Set the cap at the serialized recovery boundary, including its JSON envelope. */
        (p) => { p.perRequest.requestBytes = Buffer.byteLength(JSON.stringify(descriptor)) + offset; });
      const store = memoryStore(policy);
      const ownership = await createSupabaseIntegrationOwnership({ policy, store });
      if (offset < 0) {
        if (observedId) expect(Buffer.byteLength(JSON.stringify({ ...descriptor, observedId: null })))
          .toBeLessThan(policy.perRequest.requestBytes);
        await expect(ownership.reserve(intent)).rejects.toThrow('resource_bound');
        expect(store.compareAndSwap).not.toHaveBeenCalled();
        expect(ownership.summary()).toMatchObject({ records: 0, available: true });
      } else {
        await expect(ownership.reserve(intent)).resolves.toEqual({});
        expect(store.compareAndSwap).toHaveBeenCalledTimes(1);
      }
    });

  test('reconstructs a lost response from a new store-backed controller', /** No returned ID or afterAll registry is needed to retain exact intent. */ async () => {
    const { policy } = context();
    const store = memoryStore(policy);
    const original = await createSupabaseIntegrationOwnership({ policy, store });
    const permit = await original.reserve(authIntent());
    const result = await channel(policy, /** Simulate a private provider failure to verify static diagnostics and preserved ambiguity. */ async () => { throw new Error('lost'); }).work.request(mutation(policy), { permit });
    expect(result.dispatched).toBe(true);
    const restarted = await createSupabaseIntegrationOwnership({ policy, store });
    expect(restarted.summary()).toMatchObject({ records: 1, reservationsRetained: 1 });
    await expect(restarted.reserve(authIntent())).rejects.toThrow('invalid_ownership');
    expect(store.snapshot().records[0]).toMatchObject({ state: 'may_dispatch', observedId: null });
    expect(store.load).toHaveBeenCalledTimes(2);
  });

  test('also retains the persisted-before-send crash window', /** Persistence cannot prove that a provider request actually started. */ async () => {
    const { policy } = context();
    const store = memoryStore(policy);
    await (await createSupabaseIntegrationOwnership({ policy, store })).reserve(authIntent());
    const restarted = await createSupabaseIntegrationOwnership({ policy, store });
    const claim = await claimSupabaseIntegrationRecovery(restarted, policy);
    expect(claim.records[0].state).toBe('may_dispatch');
    await expect(claimSupabaseIntegrationRecovery(
      await createSupabaseIntegrationOwnership({ policy, store }), policy
    )).rejects.toThrow('reservation_consumed');
  });

  test('CAS admits only one competing controller reservation', /** Cross-controller conflicts must fail rather than overwrite a journal. */ async () => {
    const { policy } = context();
    const store = memoryStore(policy);
    const first = await createSupabaseIntegrationOwnership({ policy, store });
    const second = await createSupabaseIntegrationOwnership({ policy, store });
    const results = await Promise.allSettled([first.reserve(authIntent()), second.reserve(authIntent(2))]);
    expect(results.filter(/** Count successful CAS acknowledgements to detect competing writers. */ (r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(store.snapshot().records).toHaveLength(1);
  });

  test.each(['incomplete', 'attribution', 'unknown_data', 'oversized'])('rejects %s restored journals',
    /** Untrusted or truncated persisted input cannot qualify cleanup ownership. */ async (kind) => {
      const { policy } = context();
      const store = memoryStore(policy);
      const snapshot = store.snapshot();
      if (kind === 'incomplete') snapshot.complete = false;
      if (kind === 'attribution') snapshot.scope.runId = 'f'.repeat(32);
      if (kind === 'unknown_data') snapshot.password = 'private-sentinel';
      if (kind === 'oversized') {
        snapshot.records = Array.from({ length: 11 },
          /** Isolate the record cap with otherwise valid, distinct reservations. */
          (_, index) => ({ ...authIntent(index + 1), state: 'may_dispatch', observedId: null }));
        snapshot.revision = 11;
        expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(policy.ownership.maxBytes);
      }
      store.load.mockResolvedValue(snapshot);
      await expect(createSupabaseIntegrationOwnership({ policy, store })).rejects.toThrow('invalid_ownership');
      if (kind === 'oversized') {
        const { policy: largerPolicy } = context(/** Change only the record cap to prove the fixture is otherwise valid. */
          (p) => { p.ownership.maxRecords = 11; });
        const restored = await createSupabaseIntegrationOwnership({ policy: largerPolicy, store });
        expect(restored.summary().records).toBe(11);
      }
    });

  test.each(['wildcard', 'payload', 'conflict'])('rejects %s selectors',
    /** Selectors cannot expand from the exact acknowledged fixture. */ async (kind) => {
      const { policy } = context();
      const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
      const input = authIntent();
      if (kind === 'wildcard') input.selector.identity = '*@example.invalid';
      if (kind === 'payload') input.selector.password = 'private-sentinel';
      if (kind === 'conflict') {
        await ownership.reserve(input);
        input.id = '2'.padStart(32, '0');
      }
      await expect(ownership.reserve(input)).rejects.toThrow(kind === 'conflict' ? 'ownership_conflict' : 'invalid_ownership');
    });

  test('requires an exact acknowledged Auth parent for owner-filtered rows', /** Unrelated owners cannot be deleted via a child intent. */ async () => {
    const { policy } = context();
    const store = memoryStore(policy);
    const ownership = await createSupabaseIntegrationOwnership({ policy, store });
    const permit = await ownership.reserve(authIntent());
    consumeOwnershipPermit(permit, policy, 'suite_a', 'auth_identity_create', 'work');
    await ownership.recordOutcome(permit, { state: 'response_completed', observedId: '11111111-1111-4111-8111-111111111111' });
    const child = { ...authIntent(2), operationId: 'owner_create', resourceId: 'owner', parentId: authIntent().id,
      selector: { type: 'owner', ownerId: '22222222-2222-4222-8222-222222222222' } };
    await expect(ownership.reserve(child)).rejects.toThrow('ownership_conflict');
    child.selector.ownerId = '11111111-1111-4111-8111-111111111111';
    await expect(ownership.reserve(child)).resolves.toEqual({});
  });

  test('requires exact catalog expectations and consumes date reservations', /** Arbitrary SQL and widened dates never enter the journal. */ async () => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    const catalog = { ...authIntent(), operationId: 'catalog_create', resourceId: 'catalog',
      selector: { type: 'catalog', name: 'other_probe', expectation: 'd'.repeat(64) } };
    await expect(ownership.reserve(catalog)).rejects.toThrow('invalid_ownership');
    catalog.selector.name = 'temporary_probe';
    await ownership.reserve(catalog);
    const date = { ...authIntent(2), operationId: 'date_create', resourceId: 'date',
      selector: { type: 'date', date: '2026-12-10', reservationRevision: 'f'.repeat(32) } };
    await ownership.reserve(date);
    await expect(ownership.reserve({ ...date, id: authIntent(3).id,
      selector: { ...date.selector, date: '2026-12-11' } })).rejects.toThrow('ownership_conflict');
  });

  test('invalidates outstanding local writer permits after the recovery claim', /** Cleanup cannot race a later send through the same owner. */ async () => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    const permit = await ownership.reserve(authIntent());
    await claimSupabaseIntegrationRecovery(ownership, policy);
    const send = jest.fn();
    const result = await channel(policy, send).work.request(mutation(policy), { permit });
    expect(result.dispatched).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  test('cannot bind two Auth identities to the same observed owner', /** Conflicting returned IDs must retain uncertainty instead of enabling broad owner cleanup. */ async () => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    const first = await ownership.reserve(authIntent());
    const second = await ownership.reserve(authIntent(2));
    consumeOwnershipPermit(first, policy, 'suite_a', 'auth_identity_create', 'work');
    consumeOwnershipPermit(second, policy, 'suite_a', 'auth_identity_create', 'work');
    const outcome = { state: 'response_completed', observedId: '11111111-1111-4111-8111-111111111111' };
    await ownership.recordOutcome(first, outcome);
    await expect(ownership.recordOutcome(second, outcome)).rejects.toThrow('ownership_conflict');
  });

  test('recovery permit issuance rejects copied records and different operations', /** Internal capabilities cannot widen acknowledged ownership or re-arm original work. */ async () => {
    const { policy } = context();
    const ownership = await createSupabaseIntegrationOwnership({ policy, store: memoryStore(policy) });
    await ownership.reserve(authIntent());
    const { records, issue } = await claimSupabaseIntegrationRecovery(ownership, policy);
    expect(/** Attempt to substitute copied ownership data, even with the original reservation ID. */
      () => issue({ ...records[0] }, 'cleanup', 'auth_identity_remove')).toThrow('invalid_ownership');
    expect(/** Attempt to redirect an Auth reservation to another resource's cleanup operation. */
      () => issue(records[0], 'cleanup', 'owner_remove')).toThrow('invalid_ownership');
    expect(/** Attempt to re-arm the writer using a consumed recovery capability. */
      () => issue(records[0], 'work', 'auth_identity_create')).toThrow('invalid_ownership');
    expect(/** Permit the exact acknowledged record and its reviewed cleanup operation. */
      () => issue(records[0], 'cleanup', 'auth_identity_remove')).not.toThrow();
  });
});
