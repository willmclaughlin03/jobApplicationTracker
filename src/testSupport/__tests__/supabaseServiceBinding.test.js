const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parse } = require('@babel/parser');
const generate = require('@babel/generator').default;

const UUID = '11111111-1111-4111-8111-111111111111';
const ENV = Object.freeze({
  NODE_ENV: 'test',
  TEST_SUPABASE_URL: 'https://offline-test.supabase.co',
  TEST_SUPABASE_SERVICE_KEY: 'synthetic-service-key',
  TEST_SUPABASE_ANON_KEY: 'synthetic-anon-key',
  SUPABASE_TEST_PROJECT_REF: 'offline-test',
  SUPABASE_TEST_USER_A_EMAIL: 'synthetic-a@example.test',
  SUPABASE_TEST_USER_B_EMAIL: 'synthetic-b@example.test',
  RUN_DESTRUCTIVE_DB_INTEGRATION: 'true',
  INTEGRATION_TEST_RUN_ID: 'github-123456-1',
});
const originalEnv = process.env;

/**
 * Register an actual integration module's callbacks without executing its live tests.
 * Only explicitly invoked hooks run later, under synthetic env and mocked global fetch.
 * Parameterized registrations are ignored because these checks exercise suite setup.
 */
function captureSuite(filename, directory = 'db') {
  const hooks = { before: [], after: [] };
  const originals = Object.fromEntries(['describe', 'test', 'it', 'beforeAll', 'afterAll', 'beforeEach', 'afterEach']
    .map(
      /** Select or project the recorded synthetic fixtures for this assertion; no provider lookup. */
      (name) => [name, globalThis[name]]));
  /** Traverse describe bodies solely to collect their hooks. */
  const describe =
    /** Supply the offline callback used by the surrounding test; never contact a provider. */
    (_label, callback) => callback();
  describe.skip =
    /** Supply the offline callback used by the surrounding test; never contact a provider. */
    () => {};
  /** Refuse registration/execution of nested integration cases in this offline test. */
  const test =
    /** Supply the offline callback used by the surrounding test; never contact a provider. */
    () => {};
  test.skip = test;
  test.each =
    /** Supply the offline callback used by the surrounding test; never contact a provider. */
    () => test;
  Object.assign(globalThis, {
    describe, test, it: test,
    beforeAll:
      /** Supply the offline callback used by the surrounding test; never contact a provider. */
      (callback) => hooks.before.push(callback),
    afterAll:
      /** Supply the offline callback used by the surrounding test; never contact a provider. */
      (callback) => hooks.after.push(callback),
    beforeEach:
      /** Supply the offline callback used by the surrounding test; never contact a provider. */
      () => {}, afterEach:
      /** Supply the offline callback used by the surrounding test; never contact a provider. */
      () => {},
  });
  try {
    require(`../../server/${directory}/__tests__/${filename}.integration.test.js`);
  } finally {
    Object.assign(globalThis, originals);
  }
  return hooks;
}

/** Replace the entire environment; ambient credentials cannot enable a real operation. */
beforeEach(
  /** Supply the offline callback used by the surrounding test; never contact a provider. */
  () => {
  jest.resetModules();
  process.env = { ...ENV };
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Offline network guard'));
});
/** Restore environment and Jest bindings after each isolated module import. */
afterEach(
  /** Supply the offline callback used by the surrounding test; never contact a provider. */
  () => {
  process.env = originalEnv;
  jest.dontMock('../../server/lib/supabaseServer.js');
  jest.dontMock('../../server/lib/supabaseApiRoute.js');
  jest.dontMock('../../shared/logger.js');
  jest.dontMock('@upstash/redis');
  jest.restoreAllMocks();
});

/** Prove the mixed suite removes synthetic import aliases before real test-client setup. */
test('full-pipeline setup restores import-only aliases before its bounded Auth creation', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://synthetic.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'synthetic-token';
  globalThis.fetch.mockImplementation(
    /** Accept only the synthetic Auth creation; Redis must not be contacted during setup. */
    async (input, init) => {
      expect(new URL(input).pathname).toBe('/auth/v1/admin/users');
      expect(init.method).toBe('POST');
      expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBeUndefined();
      expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
      return new Response(JSON.stringify({ id: UUID }));
    });
  const hooks = captureSuite('withRateLimit.fullPipeline', 'middleware');
  for (const callback of hooks.before) await callback();
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBeUndefined();
  expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
});

test.each(['jobsCompleteListPagination', 'jobsStorageDegradationFinal'])(
  '%s binds actual services before import with application credentials absent',
    /** Supply the offline callback used by the surrounding test; never contact a provider. */
    async (filename) => {
    globalThis.fetch.mockImplementation(
      /** Supply the offline callback used by the surrounding test; never contact a provider. */
      async (_input, init) => {
      const query = init.body ? JSON.parse(init.body).query : '';
      const body = query?.includes("to_regclass('public.jobs')")
        ? [{ jobs_table: 'jobs', billing_customers_table: 'billing_customers', billing_subscriptions_table: 'billing_subscriptions' }]
        : [];
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
    const hooks = captureSuite(filename);
    for (const callback of hooks.before) await callback();
    const bound = require('../../server/lib/supabaseServer.js').supabaseAdmin;
    expect(bound).toBeDefined();
    expect(bound.supabaseKey).toBe(ENV.TEST_SUPABASE_SERVICE_KEY);
    expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBeUndefined();
    expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    const { getJobsByUserId } = require('../../server/services/jobService.js');
    const { getJobsCsvExportForUser } = require('../../server/services/jobExportService.js');
    const { STORAGE_STATUSES } = require('../../shared/constants/billing.js');
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    globalThis.fetch.mockClear();
    const listed = await getJobsByUserId(UUID, {}, undefined, log, { status: STORAGE_STATUSES.PREMIUM_ACTIVE });
    const exported = await getJobsCsvExportForUser(UUID, log);
    expect(listed.error).toBeNull();
    expect(exported.error).toBeNull();
    expect(globalThis.fetch.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [url, init] of globalThis.fetch.mock.calls) {
      expect(new URL(url).pathname).toBe('/rest/v1/jobs');
      expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${ENV.TEST_SUPABASE_SERVICE_KEY}`);
      expect(init.redirect).toBe('error');
    }
    for (const callback of hooks.after) await callback();
  }
);

test.each(['migrations', 'billingMigrations'])(
  '%s cleans successful A after B conflicts, without Auth scanning or creation retry',
    /** Supply the offline callback used by the surrounding test; never contact a provider. */
    async (filename) => {
    const operations = [];
    let creates = 0;
    globalThis.fetch.mockImplementation(
      /** Supply the offline callback used by the surrounding test; never contact a provider. */
      async (input, init) => {
      const path = new URL(input).pathname;
      operations.push(`${init.method} ${path}`);
      if (path === '/auth/v1/admin/users' && init.method === 'POST') {
        creates += 1;
        return creates === 1
          ? new Response(JSON.stringify({ id: UUID, email: ENV.SUPABASE_TEST_USER_A_EMAIL }))
          : new Response(JSON.stringify({ message: 'synthetic conflict' }), { status: 422 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });
    const hooks = captureSuite(filename);
    await expect(hooks.before[0]()).rejects.toThrow(/manual review required/);
    for (const callback of hooks.after) await callback();
    expect(creates).toBe(2);
    expect(operations).not.toContain('GET /auth/v1/admin/users');
    expect(operations.at(-1)).toBe(`DELETE /auth/v1/admin/users/${UUID}`);
    if (filename === 'billingMigrations') {
      // Billing setup starts only after both fresh identities succeed.
      expect(operations.filter(
        /** Select or project the recorded synthetic fixtures for this assertion; no provider lookup. */
        (operation) => operation.startsWith('DELETE /rest/v1/'))).toEqual([]);
    } else {
      expect(operations).not.toContain('DELETE /rest/v1/daily_spend');
    }
  }
);

test('billing teardown retains dependency order and attempts both owners after settled failures',
  /** Verify billing teardown retains dependency order and attempts both owners after settled failures using synthetic inputs only. */
  async () => {
  const operations = [];
  let creates = 0;
  const secondId = '22222222-2222-4222-8222-222222222222';
  globalThis.fetch.mockImplementation(
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    async (input, init) => {
    const path = new URL(input).pathname;
    if (path === '/auth/v1/admin/users' && init.method === 'POST') {
      creates += 1;
      return new Response(JSON.stringify({ id: creates === 1 ? UUID : secondId }));
    }
    if (path.startsWith('/rest/v1/rpc/')) {
      return new Response(JSON.stringify({ code: 'synthetic', message: 'stop setup' }), { status: 400 });
    }
    operations.push(`${init.method} ${path}`);
    return path.endsWith('/billing_checkout_sessions')
      ? new Response(JSON.stringify({ code: 'synthetic', message: 'private detail' }), { status: 500 })
      : new Response(JSON.stringify([]));
  });
  const hooks = captureSuite('billingMigrations');
  await expect(hooks.before[0]()).rejects.toBeDefined();
  await expect(hooks.after[0]()).rejects.toThrow('Integration cleanup failed');
  expect(operations).toEqual([
    ...[1, 2].flatMap(
      /** Select or project the recorded synthetic fixtures for this assertion; no provider lookup. */
      () => [
      'DELETE /rest/v1/billing_checkout_sessions',
      'DELETE /rest/v1/billing_subscriptions',
      'DELETE /rest/v1/billing_customers',
    ]),
    `DELETE /auth/v1/admin/users/${UUID}`,
    `DELETE /auth/v1/admin/users/${secondId}`,
  ]);
});

/**
 * Extract one existing billing callback from the parsed source for synthetic execution.
 * This avoids executing unrelated migration setup while testing the actual negative case
 * and teardown registration. Params supply only explicit mocked lexical dependencies.
 */
function billingCallback(kind, label, dependencies) {
  const source = readFileSync(join(__dirname, '../../server/db/__tests__/billingMigrations.integration.test.js'), 'utf8');
  const ast = parse(source, { sourceType: 'module' });
  let callback;
  /** Visit syntax nodes, selecting a unique top-level call or the named test case. */
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression' && node.callee.name === kind
      && (label === undefined || node.arguments[0]?.value?.startsWith(label))) {
      callback = node.arguments[kind === 'test' ? 1 : 0];
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(ast);
  expect(callback).toBeDefined();
  return new Function(...Object.keys(dependencies), `return (${generate(callback).code});`)(...Object.values(dependencies));
}

test('the real B14 callback retains an unexpectedly inserted receipt for all-attempted teardown',
  /** Verify the real B14 callback retains an unexpectedly inserted receipt for all-attempted teardown using synthetic inputs only. */
  async () => {
  const { createFixtureScope } = require('../supabaseTestFixtures.js');
  const { runIntegrationCleanup } = require('../integrationCleanup.js');
  const cleanupEventIds = new Set();
  const operations = [];
  const clientA = { from: jest.fn(
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    () => ({
    /** Simulate a broken ACL accepting the supposedly forbidden write. */
    insert: jest.fn(
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      async ({ event_id }) => {
      expect(cleanupEventIds.has(event_id)).toBe(true);
      operations.push('insert');
      return { error: null, data: null };
    }),
  })) };
  const serviceClient = { from:
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    () => ({
    /** Teardown must delete the exact attempted event even after the assertion failed. */
    delete: () => ({ eq:
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      async (_column, id) => {
      expect(cleanupEventIds.has(id)).toBe(true);
      operations.push('receipt-delete');
      return { error: null };
    } }),
  }) };
  const testCallback = billingCallback('test', 'B14:', {
    fixtures: createFixtureScope('billing', ENV), cleanupEventIds, clientA, serviceClient,
    /** Fail at the permission assertion, before any happy-path cleanup can run. */
    expectPermissionOrNullData: () => { throw new Error('unexpected ACL success'); },
  });
  await expect(testCallback()).rejects.toThrow('unexpected ACL success');
  const cleanup = billingCallback('afterAll', undefined, {
    serviceClient, cleanupEventIds, cleanupUserIds: new Set(), userAId: null, userBId: null,
    runIntegrationCleanup,
    /** An independent cleanup failure must not skip the receipt or later baseline cleanup. */
    execSql: async () => { throw new Error('private provider detail'); },
    clearBaselineRows:
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      async () => { operations.push('baseline'); },
  });
  await expect(cleanup()).rejects.toThrow('billing SQL timeout probe');
  expect(operations).toEqual(['insert', 'receipt-delete', 'baseline']);
});

test.each([true, false])('the real malformed-ID case preserves unknown rows and tracks attempted inserts (%s)',
  /** Supply the offline callback used by the surrounding test; never contact a provider. */
  async (occupied) => {
  const cleanupEventIds = new Set();
  const insert = jest.fn().mockResolvedValue({ error: null });
  const query = {
    select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), insert,
    limit: jest.fn().mockResolvedValue({ data: occupied ? [{ event_id: 'evt_' }] : [], error: null }),
  };
  const callback = billingCallback('test', 'B21:', {
    serviceClient: { from: jest.fn().mockReturnValue(query) }, cleanupEventIds, expect,
  });
  // Empty state simulates the constraint breaking; occupied state must stop before mutation.
  await expect(callback()).rejects.toThrow();
  expect(query.eq).toHaveBeenCalledWith('event_id', 'evt_');
  expect(insert).toHaveBeenCalledTimes(occupied ? 0 : 1);
  expect(cleanupEventIds.has('evt_')).toBe(!occupied);
});
