/**
 * Suite K - Complete jobs list pagination integration tests.
 *
 * Purpose: prove service-role dashboard reads assemble the full 1000-row
 * product limit through bounded keyset pages and fail closed for a 1001st row,
 * while CSV export preserves over-limit data portability.
 */

import { STORAGE_STATUSES } from '../../../shared/constants/billing.js';
import {
  ABSOLUTE_RETAINED_JOB_LIMIT,
  JOB_STORAGE_STATES,
} from '../../../shared/constants/storage.js';

const { createFixtureScope, createFreshUser } = require('../../../testSupport/supabaseTestFixtures.js');
const fixtures = createFixtureScope('pagination');
const { runIntegrationCleanup } = require('../../../testSupport/integrationCleanup.js');

const {
  TEST_SUPABASE_ENV_NAMES,
  resolveDescribeOrSkip,
} = require('../../../testSupport/integrationEnvironment.js');

const TEST_URL = process.env[TEST_SUPABASE_ENV_NAMES.url];
const TEST_SERVICE_KEY = process.env[TEST_SUPABASE_ENV_NAMES.serviceKey];
const { describeOrSkip } = resolveDescribeOrSkip(process.env, {
  suiteName: 'Suite K',
  requiredNames: [
    TEST_SUPABASE_ENV_NAMES.url,
    TEST_SUPABASE_ENV_NAMES.serviceKey,
  ],
}, describe);

jest.setTimeout(120_000);

describeOrSkip('Suite K - Complete jobs list pagination', () => {
  let createClient;
  let getJobsByUserId;
  let getJobsCsvExportForUser;
  let serviceClient;
  const cleanupUserIds = new Set();
  const log = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };

  /**
   * Creates one isolated confirmed auth user for owner-scoped list evidence.
   *
   * Reserves a deterministic run/suite/slot email, then requires the
   * returned `userId`. Side effect: registers that id in `cleanupUserIds` so
   * `afterAll` removes the user's job rows and auth account.
   *
   * @returns {Promise<{id: string, email: string}>} Created user identity.
   */
  async function createTempUser() {
    const user = await createFreshUser(serviceClient, fixtures.nextEmail(), cleanupUserIds);
    return user;
  }

  /**
   * Inserts deterministic active jobs in bounded service-role batches.
   *
   * Purpose: exercise real PostgREST list paging without invoking the
   * application create quota for every fixture row.
   *
   * @param {string} userId - Temporary owner id.
   * @param {number} count - Number of jobs to insert.
   * @param {number} offset - Global ordering offset.
   * @returns {Promise<void>}
   */
  async function seedJobs(userId, count, offset = 0) {
    const batchSize = 100;

    for (let start = 0; start < count; start += batchSize) {
      const batchCount = Math.min(batchSize, count - start);
      const rows = Array.from({ length: batchCount }, (_, index) => {
        const rowNumber = offset + start + index + 1;
        const createdAt = new Date(
          Date.UTC(2026, 6, 11) - rowNumber * 1000
        ).toISOString();

        return {
          user_id: userId,
          company: 'Complete List ' + rowNumber,
          position: 'Pagination Engineer',
          status: 'applied',
          notes: '',
          salary_min: null,
          salary_max: null,
          status_date: createdAt,
          created_at: createdAt,
          storage_state: JOB_STORAGE_STATES.ACTIVE,
        };
      });
      const { error } = await serviceClient.from('jobs').insert(rows);

      if (error) throw error;
    }
  }

  /**
   * Loads the services under test and creates the non-persistent admin client.
   *
   * Depends on the validated test URL and service key. This initializes shared
   * references only; it does not create auth users or database rows.
   */
  beforeAll(async () => {
    ({ createClient } = await import('../../../testSupport/supabaseTestClient.js'));
    serviceClient = createClient(TEST_URL, TEST_SERVICE_KEY, {
      auth: { persistSession: false },
    });
    // Bind before importing the real services; no application credential aliases.
    jest.doMock('../../lib/supabaseServer.js',
      /** Supply the validated test admin to the real service modules at import time. */
      () => ({ supabaseAdmin: serviceClient }));
    ({ getJobsByUserId } = await import('../../services/jobService.js'));
    ({ getJobsCsvExportForUser } = await import('../../services/jobExportService.js'));
  });

  /**
   * Deletes every registered fixture owner's jobs, then its auth account.
   *
   * Depends on `serviceClient` and `cleanupUserIds`; it is a no-op when client
   * setup did not complete. Each cleanup attempt is isolated, and collected
   * database or auth errors are reported after all registered users are tried.
   */
  afterAll(async () => {
    if (!serviceClient) return;

    await runIntegrationCleanup([...cleanupUserIds].flatMap(
      /** Keep owner-linked jobs before Auth deletion and report static labels only. */
      (userId) => [
      {
        label: 'pagination jobs',
        /** Delete only this successfully created owner's jobs through bounded fetch. */
        cleanup: () => serviceClient.from('jobs').delete().eq('user_id', userId),
      },
      {
        label: 'pagination auth user',
        /** Attempt Auth cleanup even when this owner's job deletion failed. */
        cleanup: () => serviceClient.auth.admin.deleteUser(userId),
      },
    ]));
  });

  /**
   * Proves dashboard limit handling and over-limit CSV data portability.
   *
   * Creates a confirmed auth fixture and writes retained-limit plus overflow
   * job rows; `createTempUser` registers the owner for `afterAll` teardown.
   */
  test('K1: dashboard returns exactly 1000 rows, then fails closed while export retains row 1001', async () => {
    const user = await createTempUser();
    await seedJobs(user.id, ABSOLUTE_RETAINED_JOB_LIMIT);

    const listResult = await getJobsByUserId(
      user.id,
      {},
      undefined,
      log,
      { status: STORAGE_STATUSES.PREMIUM_ACTIVE }
    );

    expect(listResult.error).toBeNull();
    expect(listResult.data).toHaveLength(ABSOLUTE_RETAINED_JOB_LIMIT);
    expect(listResult.count).toBe(ABSOLUTE_RETAINED_JOB_LIMIT);
    expect(new Set(listResult.data.map((job) => job.id)).size).toBe(
      ABSOLUTE_RETAINED_JOB_LIMIT
    );

    await seedJobs(user.id, 1, ABSOLUTE_RETAINED_JOB_LIMIT);

    const overLimitResult = await getJobsByUserId(
      user.id,
      {},
      undefined,
      log,
      { status: STORAGE_STATUSES.PREMIUM_ACTIVE }
    );

    expect(overLimitResult.data).toBeNull();
    expect(overLimitResult.count).toBe(0);
    expect(overLimitResult.error).toMatchObject({
      code: 'JOB_LIST_RETAINED_LIMIT_INVARIANT',
      statusCode: 503,
    });

    const exportResult = await getJobsCsvExportForUser(user.id, log);
    const expectedExportCount = ABSOLUTE_RETAINED_JOB_LIMIT + 1;
    const expectedCompanies = Array.from(
      { length: expectedExportCount },
      (_, index) => 'Complete List ' + (index + 1)
    );

    expect(exportResult.error).toBeNull();
    expect(exportResult.data).toEqual(
      expect.objectContaining({ csv: expect.any(String) })
    );

    const exportedCompanies = exportResult.data.csv
      .split(String.fromCharCode(10))
      .slice(1, -1)
      .map((row) => row.split(',')[0].slice(1, -1));

    expect(exportResult.data.rowCount).toBe(expectedExportCount);
    expect(exportedCompanies).toHaveLength(expectedExportCount);
    expect(new Set(exportedCompanies).size).toBe(expectedExportCount);
    expect(new Set(exportedCompanies)).toEqual(new Set(expectedCompanies));
    expect(exportedCompanies).toContain('Complete List ' + expectedExportCount);
  });
});
