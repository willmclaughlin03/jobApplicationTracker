const { runIntegrationCleanup } = require('./integrationCleanup.js');

/**
 * Delete Suite H's recorded fixtures in dependency order, attempting every step.
 * The client is the suite's disposable-project service client; userIds contains
 * only users created by that suite. Provider failures are reported by static
 * labels through runIntegrationCleanup, including failures returned as { error }.
 * @param {object|undefined} client initialized Supabase service client
 * @param {Iterable<string>} userIds recorded disposable Auth users
 * @returns {Promise<void>} rejects after all cleanup attempts on any failure
 */
async function cleanupJobsStorageDegradation(client, userIds) {
  if (!client) return;
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return;
  const steps = [];
  for (const table of ['jobs', 'billing_subscriptions', 'billing_customers']) {
    steps.push({
      label: `Suite H ${table} rows`,
      /** Delete only rows belonging to the recorded users; return provider errors. */
      cleanup: () => client.from(table).delete().in('user_id', ids),
    });
  }
  for (const id of ids) {
    steps.push({
      label: 'Suite H auth users',
      /** Attempt this recorded user independently of every other Auth deletion. */
      cleanup: () => client.auth.admin.deleteUser(id),
    });
  }
  await runIntegrationCleanup(steps);
}

module.exports = { cleanupJobsStorageDegradation };
