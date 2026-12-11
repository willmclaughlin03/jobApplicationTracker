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

describe('strict offline Supabase policy', /** Exercise public refusal behavior without providers. */ () => {
  test('requires all budgets and freezes the private copy', /** Missing policy fields cannot default open. */ () => {
    const input = policyInput();
    const { policy } = context();
    expect(Object.isFrozen(policy.suites[0].budgets.work)).toBe(true);
    delete input.budgets;
    expect(/** Invoke the boundary lazily so Jest can assert its static refusal. */ () => validateSupabaseIntegrationPolicy(input, /** Return the approved synthetic start time without consulting the environment. */ () => 1000)).toThrow('invalid_policy');
  });

  test.each([
    ['unsafe integer', /** Introduce unsafe integer in synthetic configuration to verify static refusal. */ (p) => { p.budgets.total.requests = Number.MAX_SAFE_INTEGER + 1; }],
    ['infinite bytes', /** Introduce infinite bytes in synthetic configuration to verify static refusal. */ (p) => { p.perRequest.responseBytes = Infinity; }],
    ['negative timeout', /** Introduce negative timeout in synthetic configuration to verify static refusal. */ (p) => { p.perRequest.timeoutMs = -1; }],
    ['unknown field', /** Introduce unknown field in synthetic configuration to verify static refusal. */ (p) => { p.settled = true; }],
    ['reserve overflow', /** Introduce reserve overflow in synthetic configuration to verify static refusal. */ (p) => { p.budgets.total.requests = 31; }],
    ['suite overflow', /** Introduce suite overflow in synthetic configuration to verify static refusal. */ (p) => { p.suites[0].budgets.work.requests = 9; }],
    ['unknown operation', /** Introduce unknown operation in synthetic configuration to verify static refusal. */ (p) => { p.suites[0].operations.push('scan_everything'); }],
    ['wrong operation resource', /** Introduce wrong operation resource in synthetic configuration to verify static refusal. */ (p) => { p.operations[0].resourceId = 'unknown'; }],
    ['duplicate suite', /** Introduce duplicate suite in synthetic configuration to verify static refusal. */ (p) => { p.suites.push(p.suites[0]); }],
    ['expired deadline order', /** Introduce expired deadline order in synthetic configuration to verify static refusal. */ (p) => { p.workDeadlineAt = p.deadlineAt; }],
    ['suite past run', /** Introduce suite past run in synthetic configuration to verify static refusal. */ (p) => { p.suites[0].deadlineAt++; }],
    ['target credentials', /** Introduce target credentials in synthetic configuration to verify static refusal. */ (p) => { p.target.origin = 'https://secret@private-sentinel.invalid'; }],
    ['target path', /** Introduce target path in synthetic configuration to verify static refusal. */ (p) => { p.target.origin += '/'; }],
    ['missing catalog expectation', /** Introduce missing catalog expectation in synthetic configuration to verify static refusal. */ (p) => { p.resources[4].expectation = null; }],
    ['disabled selector', /** Introduce disabled selector in synthetic configuration to verify static refusal. */ (p) => { p.ownership.selectorTypes.pop(); }],
    ['request longer than suite', /** Introduce request longer than suite in synthetic configuration to verify static refusal. */ (p) => { p.perRequest.timeoutMs = 10001; }],
    ['mutation without cleanup', /** Introduce mutation without cleanup in synthetic configuration to verify static refusal. */ (p) => { p.suites[0].operations = p.suites[0].operations.filter(
      /** Remove one necessary cleanup permission to demonstrate incomplete policy refusal. */
      (operation) => operation !== 'auth_identity_remove'); }],
  ])('rejects %s', /** Every malformed contract refuses with fixed diagnostics. */ (_, change) => {
    expect(/** Invoke the boundary lazily so Jest can assert its static refusal. */ () => context(change)).toThrow('invalid_policy');
  });

  test('rejects clock rollback and expiry without reflecting private inputs', /** Clock failures cannot widen deadlines. */ () => {
    const { policy, setNow } = context();
    const { policyNow } = require('../supabaseIntegrationPolicy');
    setNow(999);
    expect(/** Read the injected clock lazily so Jest can assert deadline or rollback refusal. */ () => policyNow(policy)).toThrow('invalid_clock');
    setNow(21000);
    expect(/** Read the injected clock lazily so Jest can assert deadline or rollback refusal. */ () => policyNow(policy)).toThrow('expired');
    const input = policyInput();
    input.target.origin = 'private-sentinel';
    let failure;
    try { validateSupabaseIntegrationPolicy(input, /** Return the approved synthetic start time without consulting the environment. */ () => 1000); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect(failure.code).toBe('invalid_policy');
    expect(failure.message).not.toContain(input.target.origin);
    expect(JSON.stringify(failure)).not.toContain(input.target.origin);
    expect(failure).not.toHaveProperty('cause');
  });
});
