const { cleanupJobsStorageDegradation } = require('../jobsStorageDegradationCleanup.js');

/** Build a network-free Supabase-shaped client with recorded, injectable failures. */
function fixture(failureAt, rejects) {
  const calls = [];
  /** Record an exact mocked operation and exercise either Supabase failure channel. */
  async function finish(name, ids) {
    calls.push({ name, ids });
    if (name === failureAt) {
      const error = new Error('private-provider-detail user@example.invalid');
      if (rejects) throw error;
      return { error };
    }
    return { error: null };
  }
  const client = {
    /** Model only the exact delete/filter chain used by Suite H cleanup. */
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

/** Verify the real teardown helper with mocks, without registering a live suite. */
describe('Suite H fixture cleanup', () => {
  /** Prove dependency order and exact ownership, including duplicate registrations. */
  it('deletes rows before each recorded Auth user', async () => {
    const { client, calls } = fixture();
    await cleanupJobsStorageDegradation(client, ['user-a', 'user-b', 'user-a']);
    expect(calls).toEqual([
      { name: 'jobs', ids: ['user-a', 'user-b'] },
      { name: 'billing_subscriptions', ids: ['user-a', 'user-b'] },
      { name: 'billing_customers', ids: ['user-a', 'user-b'] },
      { name: 'user-a', ids: ['user-a'] },
      { name: 'user-b', ids: ['user-b'] },
    ]);
  });

  it.each([
    ['jobs', false], ['jobs', true],
    ['billing_subscriptions', false], ['billing_customers', true],
    ['user-a', false], ['user-a', true],
  ])('continues after failure at %s (rejection=%s)',
    /** Exercise both failure channels and verify no provider details escape. */
    async (failureAt, rejects) => {
      const { client, calls } = fixture(failureAt, rejects);
      const error = await cleanupJobsStorageDegradation(client, ['user-a', 'user-b']).catch(
        /** Capture the aggregate for assertions without logging provider details. */
        (caught) => caught
      );
      expect(error).toBeInstanceOf(AggregateError);
      expect(calls.map(
        /** Compare operation names, never real user identifiers. */
        ({ name }) => name
      )).toEqual(['jobs', 'billing_subscriptions', 'billing_customers', 'user-a', 'user-b']);
      expect(error.message).toContain('Suite H');
      expect(error.message).not.toMatch(/private-provider-detail|example.invalid|user-a|user-b/);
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
