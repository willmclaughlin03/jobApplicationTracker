const { validateSupabaseIntegrationPolicy } = require('../supabaseIntegrationPolicy');
const { context, policyInput } = require('../supabaseIntegrationTestFixtures');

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
