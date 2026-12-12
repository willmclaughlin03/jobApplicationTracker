const { z } = require('zod');

const RESERVED_DAILY_SPEND_DATE = '2099-12-30';
const MAX_AUTH_FIXTURES_PER_SUITE = 128;
const runSchema = z.string().regex(/^github-[1-9]\d{0,19}-[1-9]\d{0,3}$/);
const suiteSchema = z.string().regex(/^[a-z][a-z0-9-]{0,15}$/);
const eventSlotSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/**
 * Reconstruct an exact temporary email from the workflow run, suite, and numeric slot.
 * Bounds keep the local part below 64 bytes; no provider lookup or ownership inference.
 */
function fixtureEmail(runId, suite, slot) {
  if (!runSchema.safeParse(runId).success || !suiteSchema.safeParse(suite).success
    || !Number.isInteger(slot) || slot < 1 || slot > MAX_AUTH_FIXTURES_PER_SUITE) {
    throw new Error('Invalid Supabase fixture run, suite, or slot.');
  }
  return `ci-${runId.slice(7)}-${suite}-${String(slot).padStart(3, '0')}@example.test`;
}

/**
 * Keep only suite-local attempted slots, for exact manual reconstruction after loss.
 * Lazy env validation permits disabled-suite registration. This is not a durable journal
 * or a workflow-wide counter. Event IDs are registered before even a negative mutation.
 */
function createFixtureScope(suite, env = process.env) {
  let nextSlot = 0;
  const eventSlots = new Set();
  return {
    /** Reserve the next source-ordered Auth slot before the create request is sent. */
    nextEmail() {
      return fixtureEmail(env.INTEGRATION_TEST_RUN_ID, suite, ++nextSlot);
    },
    /** Register one exact standalone event identity for teardown before returning it. */
    event(slot, cleanupEventIds) {
      fixtureEmail(env.INTEGRATION_TEST_RUN_ID, suite, 1);
      if (!eventSlotSchema.safeParse(slot).success || eventSlots.has(slot)
        || !(cleanupEventIds instanceof Set) || eventSlots.size >= 128) {
        throw new Error('Invalid or duplicate Supabase event fixture slot.');
      }
      eventSlots.add(slot);
      const id = `evt_ci_${env.INTEGRATION_TEST_RUN_ID.slice(7)}_${suite}_${slot}`;
      cleanupEventIds.add(id);
      return id;
    },
  };
}

/**
 * Create exactly one fresh confirmed identity, without lookup, adoption, or retry.
 * A successful ID is registered immediately when a Set is supplied; prior successful
 * fixtures remain available for partial-setup teardown. Lost outcomes remain unknown.
 */
async function createFreshUser(client, email, cleanupUserIds) {
  if (!z.string().email().max(254).safeParse(email).success) {
    throw new Error('Invalid disposable Supabase fixture email.');
  }
  let result;
  try {
    result = await client.auth.admin.createUser({ email, email_confirm: true });
  } catch {
    throw new Error('Fresh Supabase Auth creation failed; manual review required.');
  }
  if (result?.error || !z.string().uuid().safeParse(result?.data?.user?.id).success) {
    throw new Error('Fresh Supabase Auth creation failed; manual review required.');
  }
  const id = result.data.user.id;
  cleanupUserIds?.add(id);
  return { id, email };
}

/**
 * Check the exact synthetic date before inserting; never delete unexplained data.
 * Return only on a successful empty read. The caller marks its attempt before insert
 * so an uncertain insert can be cleaned on this exclusively reserved CI target.
 */
async function assertReservedDateEmpty(client) {
  const { data, error } = await client.from('daily_spend').select('date')
    .eq('date', RESERVED_DAILY_SPEND_DATE).limit(1);
  if (error || !Array.isArray(data) || data.length !== 0) {
    throw new Error('Reserved daily spend date is not verified empty; manual review required.');
  }
}

module.exports = {
  RESERVED_DAILY_SPEND_DATE, MAX_AUTH_FIXTURES_PER_SUITE,
  fixtureEmail, createFixtureScope, createFreshUser, assertReservedDateEmpty,
};
