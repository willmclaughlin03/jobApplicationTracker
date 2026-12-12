const {
  fixtureEmail, createFixtureScope, createFreshUser, assertReservedDateEmpty,
  RESERVED_DAILY_SPEND_DATE, MAX_AUTH_FIXTURES_PER_SUITE,
} = require('../supabaseTestFixtures.js');
const { runIntegrationCleanup } = require('../integrationCleanup.js');
const ENV = { INTEGRATION_TEST_RUN_ID: 'github-123456-1' };
const UUID = '11111111-1111-4111-8111-111111111111';

/** Build one synthetic Auth boundary; scanning and retrying are observable mistakes. */
function authClient() {
  return { auth: { admin: { createUser: jest.fn(), listUsers: jest.fn(), deleteUser: jest.fn() } } };
}

test('emails reconstruct exactly across restarts, suites, runs and every allowed slot',
  /** Verify emails reconstruct exactly across restarts, suites, runs and every allowed slot using synthetic inputs only. */
  () => {
  const original = createFixtureScope('billing', ENV);
  const restarted = createFixtureScope('billing', ENV);
  const emails = new Set();
  for (let slot = 1; slot <= MAX_AUTH_FIXTURES_PER_SUITE; slot += 1) {
    const email = original.nextEmail();
    expect(email).toBe(restarted.nextEmail());
    expect(email).toBe(fixtureEmail(ENV.INTEGRATION_TEST_RUN_ID, 'billing', slot));
    emails.add(email);
  }
  expect(emails.size).toBe(MAX_AUTH_FIXTURES_PER_SUITE);
  expect(
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    () => original.nextEmail()).toThrow(/slot/);
  expect(emails.has(fixtureEmail('github-123456-2', 'billing', 1))).toBe(false);
  expect(emails.has(fixtureEmail('github-123456-1', 'atomic', 1))).toBe(false);
  expect(fixtureEmail('github-12345678901234567890-9999', 'sixteenletters-x', 128).split('@')[0].length).toBeLessThan(64);
});

test.each([
  ['', 'billing', 1], ['github-0-1', 'billing', 1], ['github-1-10000', 'billing', 1],
  ['github-1-1', '../billing', 1], ['github-1-1', 'billing', 0], ['github-1-1', 'billing', 1.5],
])('refuses malformed reconstruction inputs',
  /** Supply the offline callback used by the surrounding test; never contact a provider. */
  (run, suite, slot) => {
  expect(
    /** Supply the offline callback used by the surrounding test; never contact a provider. */
    () => fixtureEmail(run, suite, slot)).toThrow();
});

test.each(['conflict', 'missing-id', 'lost-response'])('fails fresh setup on %s without scan or retry',
  /** Supply the offline callback used by the surrounding test; never contact a provider. */
  async (failure) => {
  const client = authClient();
  if (failure === 'lost-response') client.auth.admin.createUser.mockRejectedValue(new Error('private detail'));
  else client.auth.admin.createUser.mockResolvedValue(failure === 'conflict'
    ? { error: { message: 'private conflict' }, data: { user: { id: UUID } } }
    : { error: null, data: { user: {} } });
  const owned = new Set();
  await expect(createFreshUser(client, 'synthetic@example.test', owned)).rejects.toThrow('manual review required');
  expect(client.auth.admin.createUser).toHaveBeenCalledTimes(1);
  expect(client.auth.admin.listUsers).not.toHaveBeenCalled();
  expect(owned.size).toBe(0);
});

test('retains successful fixtures for teardown when later setup fails',
  /** Verify retains successful fixtures for teardown when later setup fails using synthetic inputs only. */
  async () => {
  const client = authClient();
  client.auth.admin.createUser.mockResolvedValueOnce({ error: null, data: { user: { id: UUID } } })
    .mockRejectedValueOnce(new Error('lost'));
  client.auth.admin.deleteUser.mockResolvedValue({ error: null });
  const owned = new Set();
  await createFreshUser(client, 'first@example.test', owned);
  await expect(createFreshUser(client, 'second@example.test', owned)).rejects.toThrow();
  await runIntegrationCleanup([...owned].map(
    /** Select or project the recorded synthetic fixtures for this assertion; no provider lookup. */
    (id) => ({
    label: 'owned auth fixture', cleanup:
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      () => client.auth.admin.deleteUser(id),
  })));
  expect(client.auth.admin.deleteUser).toHaveBeenCalledWith(UUID);
  expect(client.auth.admin.createUser).toHaveBeenCalledTimes(2);
  expect(client.auth.admin.listUsers).not.toHaveBeenCalled();
});

test('registers deterministic negative event attempts before an unexpected insert success',
  /** Verify registers deterministic negative event attempts before an unexpected insert success using synthetic inputs only. */
  async () => {
  const owned = new Set();
  const scope = createFixtureScope('billing', ENV);
  const event = scope.event('auth-insert', owned);
  const insert = jest.fn(
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    async (id) => {
    expect(owned.has(id)).toBe(true);
    return { error: null };
  });
  await insert(event);
  const remove = jest.fn().mockResolvedValue({ error: null });
  await runIntegrationCleanup([...owned].map(
    /** Select or project the recorded synthetic fixtures for this assertion; no provider lookup. */
    (id) => ({ label: 'receipt', cleanup:
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    () => remove(id) })));
  expect(remove).toHaveBeenCalledWith(event);
  expect(createFixtureScope('billing', ENV).event('auth-insert', new Set())).toBe(event);
  expect(
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    () => scope.event('auth-insert', owned)).toThrow(/duplicate/);
  expect(
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    () => scope.event('bad/slot', owned)).toThrow();
});

test.each([{ data: [], error: null }, { data: [{ date: RESERVED_DAILY_SPEND_DATE }], error: null },
  { data: null, error: { message: 'private' } }])('checks only the reserved date and never pre-deletes',
    /** Supply the offline callback used by the surrounding test; never contact a provider. */
    async (result) => {
  const query = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(),
    limit: jest.fn().mockResolvedValue(result), delete: jest.fn() };
  const client = { from: jest.fn().mockReturnValue(query) };
  if (result.data?.length === 0) await expect(assertReservedDateEmpty(client)).resolves.toBeUndefined();
  else await expect(assertReservedDateEmpty(client)).rejects.toThrow(/manual review/);
  expect(query.eq).toHaveBeenCalledWith('date', RESERVED_DAILY_SPEND_DATE);
  expect(query.delete).not.toHaveBeenCalled();
});
