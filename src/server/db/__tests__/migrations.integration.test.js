/**
 * Suite A - Canonical migration catalog + RLS integration tests
 *
 * Verifies the canonical Supabase baseline is recorded in the dedicated test
 * project, then exercises the Phase 0 tables and RLS policies without replaying
 * deployable migrations through the test-only exec_sql helper.
 *
 * Prerequisites (ALL required before this suite can run):
 *   1. Dedicated Supabase integration-test project
 *   2. Env vars: TEST_SUPABASE_URL, TEST_SUPABASE_SERVICE_KEY,
 *                TEST_SUPABASE_ANON_KEY
 *   3. Canonical migrations under supabase/migrations already applied in order
 *   4. Restricted service-role-only public.exec_sql(query text) installed only
 *      after the canonical chain and authoritative baseline checks pass
 *   5. Two test user emails (SUPABASE_TEST_USER_A_EMAIL,
 *      SUPABASE_TEST_USER_B_EMAIL). The suite creates the auth users via the
 *      admin API and signs them in via admin-generated magic links - no
 *      passwords required (the project uses OAuth in normal use).
 *
 * Test structure:
 *   A1  - Canonical local files and remote migration catalog agree
 *   A2-A7  - user_profiles shape, trigger, and owner isolation
 *   A8-A9  - tailor_cache canonical shape and owner isolation
 *   A10-A11 - service-role-only table boundaries
 *   A12 - daily_spend canonical global-date shape and exact-date cleanup
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const SUPABASE_MIGRATIONS_DIR = join(process.cwd(), 'supabase', 'migrations');
// Compare the target catalog with this checkout's complete deployable chain.
// Discovering filenames also accounts for independently prepared migrations
// (including ACL hardening) without replaying or modifying them in this suite.
const CANONICAL_MIGRATIONS = Object.freeze(
  readdirSync(SUPABASE_MIGRATIONS_DIR)
    .filter((filename) => /^\d{14}_.+\.sql$/.test(filename))
    .sort()
    .map((filename) => ({ filename, version: filename.slice(0, 14) }))
);

const {
  TEST_SUPABASE_ENV_NAMES,
  resolveDestructiveIntegrationEnvironment,
} = require('../../../testSupport/integrationEnvironment.js');
const {
  runIntegrationCleanup,
} = require('../../../testSupport/integrationCleanup.js');

const TEST_URL = process.env[TEST_SUPABASE_ENV_NAMES.url];
const TEST_SERVICE_KEY = process.env[TEST_SUPABASE_ENV_NAMES.serviceKey];
const TEST_ANON_KEY = process.env[TEST_SUPABASE_ENV_NAMES.anonKey];

const USER_A_EMAIL = process.env.SUPABASE_TEST_USER_A_EMAIL;
const USER_B_EMAIL = process.env.SUPABASE_TEST_USER_B_EMAIL;

/**
 * Normalize only transport line endings and outer whitespace in a function body.
 * The catalog comparison must still catch changes to SQL logic inside the body.
 * @param {string} body reviewed file or pg_proc.prosrc text.
 * @returns {string} comparable source without CRLF differences.
 */
function normalizeBillingFunctionBody(body) {
  return body.replace(/\r\n/g, '\n').trim();
}

/**
 * Load the four reviewed November bodies independently of the forward repair.
 * This bounded extractor supports these two $$-quoted files, not arbitrary SQL;
 * a missing or extra definition fails the test instead of weakening comparison.
 * @returns {Map<string, string>} function names mapped to normalized bodies.
 * Side effects: reads committed migration files only; never executes their SQL.
 */
function readReviewedBillingBodies() {
  const bodies = new Map();
  for (const filename of [
    '20261127000000_fix_abandoned_checkout_free_access.sql',
    '20261129000000_guard_checkout_claim_reconciliation.sql',
  ]) {
    const sql = readFileSync(join(SUPABASE_MIGRATIONS_DIR, filename), 'utf8');
    const definitions = sql.matchAll(
      /CREATE OR REPLACE FUNCTION\s+"?public"?\."?(\w+)"?[\s\S]*?\bAS\s+\$\$([\s\S]*?)\$\$/gi
    );
    for (const [, name, body] of definitions) {
      expect(bodies.has(name)).toBe(false);
      bodies.set(name, normalizeBillingFunctionBody(body));
    }
  }
  expect(bodies.size).toBe(4);
  return bodies;
}

const hasInfra = resolveDestructiveIntegrationEnvironment(process.env, {
  suiteName: 'Suite A',
  requiredNames: [
    TEST_SUPABASE_ENV_NAMES.url,
    TEST_SUPABASE_ENV_NAMES.serviceKey,
    TEST_SUPABASE_ENV_NAMES.anonKey,
    'SUPABASE_TEST_USER_A_EMAIL',
    'SUPABASE_TEST_USER_B_EMAIL',
  ],
});

/**
 * Sign a user in without a password by minting a magic link via the admin API
 * and exchanging the hashed token for a session via verifyOtp. Used because the
 * app authenticates real users via OAuth — there are no passwords to log in with.
 */
async function signInAsUser(createClient, adminClient, email) {
  const { data: linkData, error: linkError } = await adminClient.auth.admin.generateLink({
    type: 'magiclink',
    email,
  });
  if (linkError) throw linkError;

  const tokenHash = linkData?.properties?.hashed_token;
  if (!tokenHash) throw new Error(`generateLink returned no hashed_token for ${email}`);

  const userClient = createClient(TEST_URL, TEST_ANON_KEY, {
    auth: { persistSession: false },
  });
  const { error: verifyError } = await userClient.auth.verifyOtp({
    type: 'magiclink',
    token_hash: tokenHash,
  });
  if (verifyError) throw verifyError;

  return userClient;
}

const describeOrSkip = hasInfra ? describe : describe.skip;

describeOrSkip('Suite A — Migration + RLS integration', () => {
  let serviceClient;   // service-role client, bypasses RLS
  let clientA;         // authenticated as userA
  let clientB;         // authenticated as userB
  let userAId;
  let userBId;

  const dailySpendTestDate = new Date().toISOString().split('T')[0];

  beforeAll(async () => {
    const { createClient } = await import('@supabase/supabase-js');

    serviceClient = createClient(TEST_URL, TEST_SERVICE_KEY, {
      auth: { persistSession: false },
    });

    // Create or retrieve test users via the admin API
    const adminAuth = serviceClient.auth.admin;

    // Create test users without passwords (project uses OAuth in normal use).
    // createUser is idempotent-ish: returns an error on conflict, in which case
    // we look the user up via listUsers below.
    const { data: uaData } = await adminAuth.createUser({
      email: USER_A_EMAIL,
      email_confirm: true,
    });
    userAId = uaData?.user?.id;

    const { data: ubData } = await adminAuth.createUser({
      email: USER_B_EMAIL,
      email_confirm: true,
    });
    userBId = ubData?.user?.id;

    // If users already exist (re-run), look them up
    if (!userAId || !userBId) {
      const { data } = await adminAuth.listUsers();
      userAId = userAId || data?.users?.find((u) => u.email === USER_A_EMAIL)?.id;
      userBId = userBId || data?.users?.find((u) => u.email === USER_B_EMAIL)?.id;
    }

    // Sign in as each user via admin-generated magic links (no passwords).
    clientA = await signInAsUser(createClient, serviceClient, USER_A_EMAIL);
    clientB = await signInAsUser(createClient, serviceClient, USER_B_EMAIL);
  });

  afterAll(async () => {
    if (!serviceClient) return;

    const userIds = [userAId, userBId].filter(Boolean);
    await runIntegrationCleanup([
      {
        label: 'daily spend test date',
        cleanup: () => serviceClient
          .from('daily_spend')
          .delete()
          .eq('date', dailySpendTestDate),
      },
      ...(userIds.length > 0
        ? [
            {
              label: 'tailor cache rows',
              cleanup: () => serviceClient
                .from('tailor_cache')
                .delete()
                .in('user_id', userIds),
            },
            {
              label: 'profile rows',
              cleanup: () => serviceClient
                .from('user_profiles')
                .delete()
                .in('user_id', userIds),
            },
          ]
        : []),
      ...userIds.map((userId) => ({
        label: `migration-suite auth user ${userId === userAId ? 'A' : 'B'}`,
        cleanup: () => serviceClient.auth.admin.deleteUser(userId),
      })),
    ]);
  });

  // -------------------------------------------------------------------------
  // A1 - Verify the canonical local chain against the applied remote catalog.
  // -------------------------------------------------------------------------

  test('A1: canonical Supabase migration files match the remote catalog', async () => {
    for (const migration of CANONICAL_MIGRATIONS) {
      expect(existsSync(join(SUPABASE_MIGRATIONS_DIR, migration.filename))).toBe(true);
    }

    const { data, error } = await serviceClient.rpc('exec_sql', {
      query: `
        SELECT version::text AS version
        FROM supabase_migrations.schema_migrations
        ORDER BY version
      `,
    });

    expect(error).toBeNull();
    expect(data).toEqual(CANONICAL_MIGRATIONS.map(({ version }) => ({ version })));
  });

  // -------------------------------------------------------------------------
  // A1b-A1c verify installed definitions and metadata, beyond ledger presence.
  // These are catalog reads through the disposable project's restricted helper.
  // -------------------------------------------------------------------------

  /**
   * Detect a ledger-complete target with stale bodies or weakened RPC permissions.
   * Reads the four exact signatures; absent routines fail the row-count assertion.
   */
  test('A1b: installed billing bodies and effective security match the reviewed contract', async () => {
    const reviewedBodies = readReviewedBillingBodies();
    const { data, error } = await serviceClient.rpc('exec_sql', {
      query: `
        SELECT expected.signature, p.proname AS name, p.prosrc AS body,
          pg_catalog.pg_get_userbyid(p.proowner) AS owner,
          p.prosecdef AS security_definer, p.proconfig AS settings,
          pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
          pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
          pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute,
          EXISTS (
            SELECT 1 FROM pg_catalog.aclexplode(
              COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
            ) AS acl WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
          ) AS public_execute
        FROM (VALUES
          ('public.claim_billing_checkout_session(uuid,text)'),
          ('public.create_job_with_storage_quota(uuid,jsonb,text,integer,integer)'),
          ('public.resolve_billing_checkout_session(uuid,text,text,text,boolean)'),
          ('public.resolve_canonical_storage_status_for_user(uuid)')
        ) AS expected(signature)
        JOIN pg_catalog.pg_proc AS p ON p.oid = pg_catalog.to_regprocedure(expected.signature)
        ORDER BY expected.signature
      `,
    });
    expect(error).toBeNull();
    expect(data).toHaveLength(4);
    for (const row of data) {
      expect(reviewedBodies.has(row.name)).toBe(true);
      expect(normalizeBillingFunctionBody(row.body)).toBe(reviewedBodies.get(row.name));
      expect(row).toEqual(expect.objectContaining({
        owner: 'postgres',
        security_definer: false,
        settings: ['search_path=pg_catalog, public'],
        anon_execute: false,
        authenticated_execute: false,
        service_execute: true,
        public_execute: false,
      }));
    }
  });

  /**
   * Reject a missing/wrong resolution column or a name-only index match.
   * The final index must cover the reviewed keys, order and unresolved predicate.
   */
  test('A1c: checkout resolution column and partial index match the final contract', async () => {
    const column = await serviceClient.rpc('exec_sql', {
      query: `
        SELECT pg_catalog.format_type(atttypid, atttypmod) AS type,
          NOT attnotnull AS nullable, atthasdef AS has_default,
          attgenerated AS generated, attidentity AS identity
        FROM pg_catalog.pg_attribute
        WHERE attrelid = pg_catalog.to_regclass('public.billing_checkout_sessions')
          AND attname = 'resolved_at' AND NOT attisdropped
      `,
    });
    expect(column.error).toBeNull();
    expect(column.data).toEqual([{
      type: 'timestamp with time zone', nullable: true,
      has_default: false, generated: '', identity: '',
    }]);

    const index = await serviceClient.rpc('exec_sql', {
      query: `
        SELECT i.indrelid = pg_catalog.to_regclass('public.billing_checkout_sessions') AS correct_table,
          am.amname AS method, i.indisunique AS is_unique, i.indisprimary AS is_primary,
          i.indisvalid AS valid, i.indisready AS ready, i.indislive AS live,
          i.indnkeyatts AS key_count, i.indnatts AS attribute_count,
          i.indexprs IS NULL AS plain_columns, i.indoption::text AS sort_options,
          ARRAY(
            SELECT a.attname::text
            FROM pg_catalog.unnest(i.indkey) WITH ORDINALITY AS key(attnum, position)
            JOIN pg_catalog.pg_attribute AS a
              ON a.attrelid = i.indrelid AND a.attnum = key.attnum
            ORDER BY key.position
          ) AS columns,
          pg_catalog.pg_get_expr(i.indpred, i.indrelid) AS predicate
        FROM pg_catalog.pg_index AS i
        JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
        JOIN pg_catalog.pg_am AS am ON am.oid = c.relam
        WHERE i.indexrelid = pg_catalog.to_regclass('public.billing_checkout_sessions_unresolved_user_plan_idx')
      `,
    });
    expect(index.error).toBeNull();
    expect(index.data).toEqual([{
      correct_table: true, method: 'btree', is_unique: false, is_primary: false,
      valid: true, ready: true, live: true, key_count: 4, attribute_count: 4,
      plain_columns: true, sort_options: '0 0 3 3',
      columns: ['user_id', 'plan', 'created_at', 'id'],
      predicate: "((status = ANY (ARRAY['complete'::text, 'expired'::text])) AND (resolved_at IS NULL))",
    }]);
  });

  // -------------------------------------------------------------------------
  // A2 – user_profiles schema
  // -------------------------------------------------------------------------

  test('A2: user_profiles upsert succeeds and returns expected column types', async () => {
    const { error } = await serviceClient.from('user_profiles').upsert({
      user_id: userAId,
      summary: 'Test summary',
      experience: [],
      skills_technical: [],
      skills_soft: [],
      education: [],
      certifications: [],
    });

    expect(error).toBeNull();

    const { data, error: selectError } = await serviceClient
      .from('user_profiles')
      .select('user_id, summary, experience, updated_at')
      .eq('user_id', userAId)
      .single();

    expect(selectError).toBeNull();
    expect(data.user_id).toBe(userAId);
    expect(typeof data.summary).toBe('string');
    expect(Array.isArray(data.experience)).toBe(true);
    expect(data.updated_at).toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // A3 – updated_at trigger
  // -------------------------------------------------------------------------

  test('A3: updated_at is monotonically increasing after an update', async () => {
    // Ensure row exists
    await serviceClient.from('user_profiles').upsert({ user_id: userAId, summary: 'Initial' });
    const { data: d1 } = await serviceClient.from('user_profiles')
      .select('updated_at').eq('user_id', userAId).single();
    const t1 = new Date(d1.updated_at).getTime();

    await new Promise((r) => setTimeout(r, 20));

    await serviceClient.from('user_profiles').update({ summary: 'Updated' }).eq('user_id', userAId);
    const { data: d2 } = await serviceClient.from('user_profiles')
      .select('updated_at').eq('user_id', userAId).single();
    const t2 = new Date(d2.updated_at).getTime();

    expect(t2).toBeGreaterThan(t1);
  });

  // -------------------------------------------------------------------------
  // A4–A7 – user_profiles RLS
  // -------------------------------------------------------------------------

  test('A4: userA can select their own profile row', async () => {
    const { data, error } = await clientA.from('user_profiles')
      .select('user_id').eq('user_id', userAId).single();
    expect(error).toBeNull();
    expect(data.user_id).toBe(userAId);
  });

  test('A5: userA can update their own profile row', async () => {
    const { error } = await clientA.from('user_profiles')
      .update({ summary: 'UserA updated summary' }).eq('user_id', userAId);
    expect(error).toBeNull();
  });

  test('A6: userA cannot read userB profile row (empty result, not error)', async () => {
    // Ensure userB row exists
    await serviceClient.from('user_profiles').upsert({ user_id: userBId, summary: 'UserB row' });

    const { data, error } = await clientA.from('user_profiles')
      .select('user_id').eq('user_id', userBId);
    expect(error).toBeNull();
    // RLS returns empty array, not a 403
    expect(data).toHaveLength(0);
  });

  test('A7: userA cannot update userB profile row', async () => {
    const { error } = await clientA.from('user_profiles')
      .update({ summary: 'Hijacked by userA' }).eq('user_id', userBId);
    // RLS silently no-ops the update (0 rows affected) rather than throwing,
    // so we verify no data was changed
    expect(error).toBeNull();

    // Confirm userB's summary is unchanged
    const { data } = await serviceClient.from('user_profiles')
      .select('summary').eq('user_id', userBId).single();
    expect(data.summary).not.toBe('Hijacked by userA');
  });

  // -------------------------------------------------------------------------
  // A8–A9 – tailor_cache RLS
  // -------------------------------------------------------------------------

  test('A8: userA can insert and select their own tailor_cache row', async () => {
    const testHash = 'test-hash-' + userAId;
    const createdAt = new Date().toISOString();

    const { error: insertError } = await clientA.from('tailor_cache').insert({
      hash: testHash,
      user_id: userAId,
      response: { summary: 'cached response' },
      created_at: createdAt,
    });
    expect(insertError).toBeNull();

    const { data, error: selectError } = await clientA.from('tailor_cache')
      .select('hash, user_id, response, created_at')
      .eq('user_id', userAId)
      .eq('hash', testHash);
    expect(selectError).toBeNull();
    expect(data).toHaveLength(1);
    expect(data[0]).toEqual(expect.objectContaining({
      hash: testHash,
      user_id: userAId,
      response: { summary: 'cached response' },
    }));
    expect(new Date(data[0].created_at).toISOString()).toBe(createdAt);
  });

  test('A9: userB cannot read userA tailor_cache row', async () => {
    const testHash = 'test-hash-' + userAId;

    const { data, error } = await clientB.from('tailor_cache')
      .select('hash').eq('user_id', userAId).eq('hash', testHash);
    expect(error).toBeNull();
    expect(data).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // A10 – abuse_counters RLS (service-role only)
  // -------------------------------------------------------------------------

  test('A10: authenticated user sees zero abuse_counters rows (service-role only table)', async () => {
    const { data, error } = await clientA.from('abuse_counters').select('*');
    expect(error).toBeNull();
    expect(data).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // A11 – daily_spend RLS (service-role only)
  // -------------------------------------------------------------------------

  test('A11: authenticated user sees zero daily_spend rows (service-role only table)', async () => {
    const { data, error } = await clientA.from('daily_spend').select('*');
    expect(error).toBeNull();
    expect(data).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // A12 – daily_spend UTC date
  // -------------------------------------------------------------------------

  test('A12: daily_spend date column stores UTC date regardless of client timezone', async () => {
    await runIntegrationCleanup([
      {
        label: 'daily spend test date',
        cleanup: () => serviceClient
          .from('daily_spend')
          .delete()
          .eq('date', dailySpendTestDate),
      },
    ]);

    const { error } = await serviceClient.from('daily_spend').insert({
      date: dailySpendTestDate,
      total_cost_cents: 1,
    });
    expect(error).toBeNull();

    const { data, error: selectError } = await serviceClient
      .from('daily_spend')
      .select('date, total_cost_cents')
      .eq('date', dailySpendTestDate)
      .single();

    expect(selectError).toBeNull();
    expect(data).toEqual({
      date: dailySpendTestDate,
      total_cost_cents: 1,
    });
  });
});
