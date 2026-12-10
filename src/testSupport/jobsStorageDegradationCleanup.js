const { runIntegrationCleanup } = require('./integrationCleanup.js');

/**
 * Delete recorded fixtures in dependency order without skipping later cleanup
 * after settled failures. The disposable-project client deletes rows only for
 * registered userIds, then attempts each registered Auth user independently.
 * Two-argument calls retain Suite H's billing cleanup. Options select a static
 * suite label and whether the fixed billing tables belong to the cleanup scope.
 * runIntegrationCleanup aggregates returned errors and rejections using only
 * static labels; it does not cancel pending requests or add request deadlines.
 * @param {object|undefined} client initialized Supabase service client
 * @param {Iterable<string>} userIds recorded disposable Auth users
 * @param {object} [options] suite-specific cleanup scope
 * @param {string} [options.suiteLabel='Suite H'] hard-coded label, never private data
 * @param {boolean} [options.includeBilling=true] include subscriptions and customers
 * @returns {Promise<void>} rejects after all cleanup attempts on any failure
 */
async function cleanupJobsStorageDegradation(
  client,
  userIds,
  { suiteLabel = 'Suite H', includeBilling = true } = {}
) {
  if (!client) return;
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return;
  const steps = [];
  const tables = includeBilling
    ? ['jobs', 'billing_subscriptions', 'billing_customers']
    : ['jobs'];
  for (const table of tables) {
    steps.push({
      label: `${suiteLabel} ${table} rows`,
      /** Delete only rows belonging to the recorded users; return provider errors. */
      cleanup: () => client.from(table).delete().in('user_id', ids),
    });
  }
  for (const id of ids) {
    steps.push({
      label: `${suiteLabel} auth users`,
      /** Attempt this recorded user independently of every other Auth deletion. */
      cleanup: () => client.auth.admin.deleteUser(id),
    });
  }
  await runIntegrationCleanup(steps);
}

module.exports = { cleanupJobsStorageDegradation };
