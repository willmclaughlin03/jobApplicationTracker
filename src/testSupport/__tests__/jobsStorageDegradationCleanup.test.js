const { cleanupJobsStorageDegradation } = require('../jobsStorageDegradationCleanup.js');

const BILLING_CALLS = [
  { name: 'jobs', ids: ['user-a', 'user-b'] },
  { name: 'billing_subscriptions', ids: ['user-a', 'user-b'] },
  { name: 'billing_customers', ids: ['user-a', 'user-b'] },
  { name: 'user-a', ids: ['user-a'] },
  { name: 'user-b', ids: ['user-b'] },
];
const JOBS_ONLY_CALLS = [
  { name: 'jobs', ids: ['user-a', 'user-b'] },
  { name: 'user-a', ids: ['user-a'] },
  { name: 'user-b', ids: ['user-b'] },
];
const BILLING_FAILURE_CASES = [
  ['jobs', 'jobs rows'],
  ['billing_subscriptions', 'billing_subscriptions rows'],
  ['billing_customers', 'billing_customers rows'],
  ['user-a', 'auth users'],
  ['user-b', 'auth users'],
];
const JOBS_ONLY_FAILURE_CASES = [
  ['jobs', 'jobs rows'],
  ['user-a', 'auth users'],
  ['user-b', 'auth users'],
];

/** Build a network-free Supabase-shaped client with recorded, injectable failures. */
function fixture(failures = {}) {
  const calls = [];
  /** Record an exact mocked operation and exercise either Supabase failure channel. */
  async function finish(name, ids) {
    calls.push({ name, ids });
    if (failures[name]) {
      const error = new Error('private-provider-detail user@example.invalid user-a user-b');
      if (failures[name] === 'reject') throw error;
      return { error };
    }
    return { error: null };
  }
  const client = {
    /** Model only the exact owner-filtered delete chain used by fixture cleanup. */
    from: (table) => ({
      /** Retain the table selection without performing I/O. */
      delete: () => ({
        /** Check the ownership filter before returning the injected result. */
        in: (column, ids) => {
          expect(column).toBe('user_id');
          return finish(table, ids);
        },
      }),
    }),
    auth: { admin: {
      /** Model independent Auth deletions so a failed user cannot skip the next. */
      deleteUser: (id) => finish(id, [id]),
    } },
  };
  return { client, calls };
}

/** Check the entire reported failure surface against static labels, never provider data. */
function expectSanitizedFailure(error, labels) {
  expect(error).toBeInstanceOf(AggregateError);
  const messages = error.errors.map(
    /** Inspect every nested diagnostic so sanitizing only the outer error cannot pass. */
    (nested) => nested.message
  );
  expect(messages).toEqual(labels);
  expect(error.message).toBe([
    'Integration cleanup failed for steps:',
    ...labels.map(
      /** Match the public static-label format without including fixture values. */
      (label) => `- ${label}`
    ),
  ].join('\n'));
  expect([error.message, ...messages].join('\n'))
    .not.toMatch(/private-provider-detail|example.invalid|user-a|user-b/);
  expect(error.cause).toBeUndefined();
}

/** Verify the real teardown helper with mocks, without registering a live suite. */
describe('Suite H fixture cleanup', () => {
  /** Prove dependency order and exact ownership, including duplicate registrations. */
  it('deletes rows before each recorded Auth user', async () => {
    const { client, calls } = fixture();
    await cleanupJobsStorageDegradation(client, ['user-a', 'user-b', 'user-a']);
    expect(calls).toEqual(BILLING_CALLS);
  });

  it.each(BILLING_FAILURE_CASES)('continues after either failure channel at %s',
    /** Exercise both failure channels and verify no provider details escape. */
    async (failureAt, label) => {
      for (const mode of ['return', 'reject']) {
        const { client, calls } = fixture({ [failureAt]: mode });
        const error = await cleanupJobsStorageDegradation(client, ['user-a', 'user-b']).catch(
          /** Capture the aggregate for assertions without logging provider details. */
          (caught) => caught
        );
        expect(calls).toEqual(BILLING_CALLS);
        expectSanitizedFailure(error, [`Suite H ${label}`]);
      }
    }
  );

  /** A failed setup must not create an unfiltered deletion or another teardown error. */
  it('does nothing without a client or recorded users', async () => {
    const { client, calls } = fixture();
    await cleanupJobsStorageDegradation(undefined, ['user-a']);
    await cleanupJobsStorageDegradation(client, []);
    expect(calls).toEqual([]);
  });
});

describe.each([
  ['Suite E', true, BILLING_CALLS, BILLING_FAILURE_CASES],
  ['Suite F', true, BILLING_CALLS, BILLING_FAILURE_CASES],
  ['Suite L', true, BILLING_CALLS, BILLING_FAILURE_CASES],
  ['Suite I', false, JOBS_ONLY_CALLS, JOBS_ONLY_FAILURE_CASES],
])('%s fixture cleanup',
  /** Exercise each approved caller's fixed scope through the real helper and local mocks. */
  (suiteLabel, includeBilling, expectedCalls, failureCases) => {
    const options = { suiteLabel, includeBilling };

    /** Verify exact ownership, dependency order and deduplication for this suite. */
    it('deletes only its eligible rows and registered Auth users', async () => {
      const { client, calls } = fixture();
      await expect(cleanupJobsStorageDegradation(
        client, ['user-a', 'user-b', 'user-a'], options
      )).resolves.toBeUndefined();
      expect(calls).toEqual(expectedCalls);
    });

    it.each(failureCases)('continues after either failure channel at %s',
      /** Fail each eligible step in both ways, including each individual Auth deletion. */
      async (failureAt, label) => {
        for (const mode of ['return', 'reject']) {
          const { client, calls } = fixture({ [failureAt]: mode });
          const error = await cleanupJobsStorageDegradation(
            client, ['user-a', 'user-b'], options
          ).catch(
            /** Retain only the aggregate for local assertions. */
            (caught) => caught
          );
          expect(calls).toEqual(expectedCalls);
          expectSanitizedFailure(error, [`${suiteLabel} ${label}`]);
        }
      }
    );

    /** Mixed failures must not skip later steps or duplicate the static Auth label. */
    it('rejects with all failed labels after attempting every eligible step', async () => {
      const { client, calls } = fixture({
        jobs: 'return',
        'user-a': 'reject',
        'user-b': 'return',
      });
      const error = await cleanupJobsStorageDegradation(
        client, ['user-a', 'user-b'], options
      ).catch(
        /** Capture the final aggregate after the last registered user was attempted. */
        (caught) => caught
      );
      expect(calls).toEqual(expectedCalls);
      expectSanitizedFailure(error, [`${suiteLabel} jobs rows`, `${suiteLabel} auth users`]);
    });

    /** Incomplete setup must never broaden the owner filter or create cleanup work. */
    it('makes no requests without a client or registered users', async () => {
      const { client, calls } = fixture();
      await cleanupJobsStorageDegradation(undefined, ['user-a'], options);
      await cleanupJobsStorageDegradation(client, new Set(), options);
      expect(calls).toEqual([]);
    });
  }
);

/** Verify each optional field retains its default independently of the other field. */
describe('partial fixture cleanup options', () => {
  /** Supplying only a static label must retain the existing billing cleanup scope. */
  it('includes billing when only a suite label is supplied', async () => {
    const { client, calls } = fixture({ billing_customers: 'return' });
    const error = await cleanupJobsStorageDegradation(
      client, ['user-a', 'user-b'], { suiteLabel: 'Suite E' }
    ).catch(
      /** Capture the aggregate to verify the chosen label as well as the default scope. */
      (caught) => caught
    );
    expect(calls).toEqual(BILLING_CALLS);
    expectSanitizedFailure(error, ['Suite E billing_customers rows']);
  });

  /** Omitting the label must keep Suite H diagnostics even in jobs-only mode. */
  it('uses Suite H when only the billing option is supplied', async () => {
    const { client, calls } = fixture({ jobs: 'reject' });
    const error = await cleanupJobsStorageDegradation(
      client, ['user-a', 'user-b'], { includeBilling: false }
    ).catch(
      /** Capture only the final sanitized aggregate for assertions. */
      (caught) => caught
    );
    expect(calls).toEqual(JOBS_ONLY_CALLS);
    expectSanitizedFailure(error, ['Suite H jobs rows']);
  });
});
