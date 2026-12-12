const { context } = require('../supabaseIntegrationTestFixtures');
const { validateSupabaseIntegrationPolicy } = require('../supabaseIntegrationPolicy');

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

  test.each([1, 2, 3])('keeps ACK validation and publication within the original deadline at clock check %s',
    /** A persisted CAS cannot authorize work when validation or a later continuation consumes its remaining time. */ async (lateCheck) => {
      jest.useFakeTimers();
      const { policy: input } = context();
      let validating = false;
      let checks = 0;
      const policy = validateSupabaseIntegrationPolicy(input,
        /** Advance only after ACK field validation, isolating its original per-request deadline. */
        () => validating && ++checks >= lateCheck ? 1100 : 1000);
      const store = memoryStore(policy);
      const persist = store.compareAndSwap.getMockImplementation();
      const ownership = await createSupabaseIntegrationOwnership({ policy, store });
      store.compareAndSwap.mockImplementation(/** Persist normally, then consume time while validating the provider ACK. */ async (request) => {
        const ack = await persist(request);
        return { revision: ack.revision,
          /** Model synchronous ACK validation work without firing the independent timer. */
          get acknowledged() { validating = true; return true; },
        };
      });
      await expect(ownership.reserve(authIntent())).rejects.toThrow('store_failed');
      expect(ownership.summary()).toMatchObject({ available: false, records: lateCheck === 3 ? 1 : 0 });
      expect(store.snapshot().records).toHaveLength(1);
      const restored = await createSupabaseIntegrationOwnership({ policy, store });
      expect(restored.summary()).toMatchObject({ available: true, records: 1 });
      expect(jest.getTimerCount()).toBe(0);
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
          (p) => { p.runId = policy.runId; p.ownership.maxRecords = 11; });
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

  test.each(['AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])(
    'requires the acknowledged Auth parent regardless of UUID case: %s', /** Different owners and duplicate physical selectors remain forbidden. */ async (observedId) => {
    const { policy } = context();
    const store = memoryStore(policy);
    const ownership = await createSupabaseIntegrationOwnership({ policy, store });
    const permit = await ownership.reserve(authIntent());
    consumeOwnershipPermit(permit, policy, 'suite_a', 'auth_identity_create', 'work');
    await ownership.recordOutcome(permit, { state: 'response_completed', observedId });
    const child = { ...authIntent(2), operationId: 'owner_create', resourceId: 'owner', parentId: authIntent().id,
      selector: { type: 'owner', ownerId: '22222222-2222-4222-8222-222222222222' } };
    await expect(ownership.reserve(child)).rejects.toThrow('ownership_conflict');
    child.selector.ownerId = observedId === observedId.toLowerCase() ? observedId.toUpperCase() : observedId.toLowerCase();
    await expect(ownership.reserve(child)).resolves.toEqual({});
    await expect(ownership.reserve({ ...child, id: authIntent(3).id,
      selector: { ...child.selector, ownerId: observedId } })).rejects.toThrow('ownership_conflict');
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

  test.each(['original', 'restored'])('a claim by the %s controller fences unused permits across the journal scope',
    /** Local coordination spans policy copies and store wrappers but does not prove remote settlement. */ async (claimant) => {
      const { policy } = context();
      const store = memoryStore(policy);
      const original = await createSupabaseIntegrationOwnership({ policy, store });
      const used = await original.reserve(authIntent());
      const unused = await original.reserve(authIntent(2));
      const restoredPolicy = validateSupabaseIntegrationPolicy(policy, /** Reconstruct the same journal under a fresh clock. */ () => 1000);
      const restored = await createSupabaseIntegrationOwnership({ policy: restoredPolicy, store: { ...store } });
      const sent = consumeOwnershipPermit(used, policy, 'suite_a', 'auth_identity_create', 'work');
      expect(sent.state).toBe('may_dispatch');
      const claim = await claimSupabaseIntegrationRecovery(claimant === 'original' ? original : restored,
        claimant === 'original' ? policy : restoredPolicy);
      expect(claim.records[0].state).toBe('may_dispatch');
      const send = jest.fn();
      expect(await channel(policy, send).work.request(mutation(policy), { permit: unused }))
        .toMatchObject({ dispatched: false, code: 'invalid_ownership' });
      expect(send).not.toHaveBeenCalled();
      expect(store.snapshot().records[0].state).toBe('may_dispatch');
    });

  test('a non-writing recovery conflict permits a fresh claim while retaining the work fence',
    /** A stale CAS must not consume cleanup, reopen work, or allow reuse of the failed controller. */ async () => {
      const { policy } = context();
      const store = memoryStore(policy);
      const stale = await createSupabaseIntegrationOwnership({ policy, store });
      const writer = await createSupabaseIntegrationOwnership({ policy, store });
      const used = await writer.reserve(authIntent());
      const unused = await writer.reserve(authIntent(2));
      consumeOwnershipPermit(used, policy, 'suite_a', 'auth_identity_create', 'work');
      const pending = expect(claimSupabaseIntegrationRecovery(stale, policy)).rejects.toThrow('store_failed');
      await expect(claimSupabaseIntegrationRecovery(writer, policy)).rejects.toThrow('reservation_consumed');
      await pending;
      expect(store.snapshot()).toMatchObject({ revision: 2, recoveryClaimed: false });
      expect(stale.summary().available).toBe(false);
      await expect(claimSupabaseIntegrationRecovery(stale, policy)).rejects.toThrow('invalid_recovery');
      expect(/** A rejected recovery CAS must still revoke every unused work permit for the scope. */
        () => consumeOwnershipPermit(unused, policy, 'suite_a', 'auth_identity_create', 'work')).toThrow('invalid_ownership');
      await expect(writer.reserve(authIntent(3))).rejects.toThrow('reservation_consumed');
      await expect(writer.recordOutcome(used, { state: 'ambiguous', observedId: null })).rejects.toThrow('invalid_ownership');
      const restoredPolicy = validateSupabaseIntegrationPolicy(policy, /** Revalidate the same approved journal scope. */ () => 1000);
      const restored = await createSupabaseIntegrationOwnership({ policy: restoredPolicy, store: { ...store } });
      await expect(restored.reserve(authIntent(3))).rejects.toThrow('reservation_consumed');
      const claim = await claimSupabaseIntegrationRecovery(restored, restoredPolicy);
      expect(claim.records).toHaveLength(2);
      expect(store.snapshot()).toMatchObject({ revision: 3, recoveryClaimed: true });
      await expect(claimSupabaseIntegrationRecovery(
        await createSupabaseIntegrationOwnership({ policy: restoredPolicy, store }), restoredPolicy
      )).rejects.toThrow('reservation_consumed');
      expect(store.compareAndSwap).toHaveBeenCalledTimes(4);
    });

  test.each(['rejection', 'malformed', 'late_conflict', 'timeout'])('retains recovery consumption after an ambiguous %s',
    /** Only a validated, timely non-writing rejection can release a claim; uncertainty keeps work fenced too. */ async (kind) => {
      jest.useFakeTimers();
      const { policy, setNow } = context();
      const store = memoryStore(policy);
      const writer = await createSupabaseIntegrationOwnership({ policy, store });
      const permit = await writer.reserve(authIntent());
      const claimant = await createSupabaseIntegrationOwnership({ policy, store });
      let resolve;
      store.compareAndSwap.mockImplementationOnce(/** Model ambiguous store outcomes without changing the saved journal. */ async () => {
        if (kind === 'rejection') throw new Error('private-sentinel');
        if (kind === 'malformed') return { acknowledged: false, revision: 'private-sentinel' };
        if (kind === 'late_conflict') { setNow(1100); return { acknowledged: false, revision: 2 }; }
        return new Promise(/** Hold the result until after the request has timed out locally. */ (yes) => { resolve = yes; });
      });
      const pending = expect(claimSupabaseIntegrationRecovery(claimant, policy)).rejects.toThrow('store_failed');
      if (kind === 'timeout') await jest.advanceTimersByTimeAsync(101);
      await pending;
      if (resolve) { resolve({ acknowledged: false, revision: 2 }); await jest.advanceTimersByTimeAsync(0); }
      const restored = await createSupabaseIntegrationOwnership({ policy, store });
      await expect(claimSupabaseIntegrationRecovery(restored, policy)).rejects.toThrow('reservation_consumed');
      expect(/** Even a newly loaded controller cannot revive outstanding work after an ambiguous recovery. */
        () => consumeOwnershipPermit(permit, policy, 'suite_a', 'auth_identity_create', 'work')).toThrow('invalid_ownership');
      expect(store.compareAndSwap).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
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
