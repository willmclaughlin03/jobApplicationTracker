const {
  createClient, createDeadlineFetch, createFixedTokenClient, MAX_RESPONSE_BYTES,
} = require('../supabaseTestClient.js');

const ENV = Object.freeze({
  TEST_SUPABASE_URL: 'https://offline-test.supabase.co',
  TEST_SUPABASE_SERVICE_KEY: 'synthetic-service-key',
  TEST_SUPABASE_ANON_KEY: 'synthetic-anon-key',
  SUPABASE_TEST_PROJECT_REF: 'offline-test',
});
const UUID = '11111111-1111-4111-8111-111111111111';

/** Build a synthetic JWT for local expiry checks; it is never accepted by a provider. */
function token(exp = Math.floor(Date.now() / 1000) + 3600, role = 'authenticated') {
  return `e30.${Buffer.from(JSON.stringify({ exp, role, sub: UUID })).toString('base64url')}.fake`;
}

/** Supply real Response semantics without a socket, including PostgREST error bodies. */
function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Refuse all ambient networking; every exercised SDK boundary must supply its own mock. */
beforeEach(
  /** Supply the offline callback used by the surrounding test; never contact a provider. */
  () => { jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Offline network guard')); });
/** Release timer mocks and the network guard after each independent case. */
afterEach(
  /** Supply the offline callback used by the surrounding test; never contact a provider. */
  () => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('bounded test SDK client',
  /** Verify bounded test SDK client using synthetic inputs only. */
  () => {
  test.each([
    { SUPABASE_TEST_PROJECT_REF: 'wrong' },
    { NEXT_PUBLIC_SUPABASE_URL: ENV.TEST_SUPABASE_URL },
    { NEXT_PUBLIC_SUPABASE_ANON_KEY: 'forbidden' },
    { SUPABASE_SERVICE_ROLE_KEY: 'forbidden' },
    { TEST_SUPABASE_URL: ENV.TEST_SUPABASE_URL + '/extra' },
  ])('rejects a mismatched target or application fallback before dispatch',
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    (override) => {
    const env = { ...ENV, ...override };
    expect(
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      () => createClient(env.TEST_SUPABASE_URL, env.TEST_SUPABASE_SERVICE_KEY, { env })).toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('rejects an arbitrary key even when the target matches',
    /** Verify rejects an arbitrary key even when the target matches using synthetic inputs only. */
    () => {
    expect(
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      () => createClient(ENV.TEST_SUPABASE_URL, 'other-key', { env: ENV })).toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('uses installed SDK auth settings and preserves a SQL non-2xx response without retry',
    /** Verify uses installed SDK auth settings and preserves a SQL non-2xx response without retry using synthetic inputs only. */
    async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response({ code: '57014', message: 'synthetic timeout' }, 500));
    const client = createClient(ENV.TEST_SUPABASE_URL, ENV.TEST_SUPABASE_SERVICE_KEY, { env: ENV, fetchImpl });
    expect(client.auth.persistSession).toBe(false);
    expect(client.auth.autoRefreshToken).toBe(false);
    expect(client.auth.detectSessionInUrl).toBe(false);
    const result = await client.rpc('synthetic_probe');
    expect(result).toMatchObject({ status: 500, error: { code: '57014' } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1].redirect).toBe('error');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('uses the real OTP exchange then a separate fixed-token database client',
    /** Verify uses the real OTP exchange then a separate fixed-token database client using synthetic inputs only. */
    async () => {
    const accessToken = token();
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(response({ access_token: accessToken, refresh_token: 'synthetic-refresh',
        expires_in: 3600, token_type: 'bearer', user: { id: UUID } }))
      .mockResolvedValueOnce(response([{ id: 1 }]));
    const otp = createClient(ENV.TEST_SUPABASE_URL, ENV.TEST_SUPABASE_ANON_KEY, { env: ENV, fetchImpl });
    const verified = await otp.auth.verifyOtp({ token_hash: 'synthetic-hash', type: 'magiclink' });
    expect(verified.error).toBeNull();
    const db = createFixedTokenClient(verified.data.session.access_token, { env: ENV, fetchImpl });
    const result = await db.from('synthetic_rows').select('id');
    expect(result.data).toEqual([{ id: 1 }]);
    expect(
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      () => db.auth.getSession()).toThrow(/accessToken/);
    const headers = new Headers(fetchImpl.mock.calls[1][1].headers);
    expect(headers.get('authorization')).toBe(`Bearer ${accessToken}`);
    expect(headers.get('apikey')).toBe(ENV.TEST_SUPABASE_ANON_KEY);
    expect(fetchImpl.mock.calls.map(
      /** Select or project the recorded synthetic fixtures for this assertion; no provider lookup. */
      ([url]) => new URL(url).pathname))
      .toEqual(['/auth/v1/verify', '/rest/v1/synthetic_rows']);
  });

  test.each([undefined, '', 'bad', token(1), token(Math.floor(Date.now() / 1000) + 10), token(undefined, 'service_role')])(
    'rejects missing, malformed, expired, short-lived, or privileged fixed tokens',
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      (value) => {
      expect(
        /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
        () => createFixedTokenClient(value, { env: ENV })).toThrow(/Fixed test/);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    }
  );

  test('expiry after construction cannot refresh or fall back to another authorization',
    /** Verify expiry after construction cannot refresh or fall back to another authorization using synthetic inputs only. */
    async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn().mockResolvedValue(response([]));
    const db = createFixedTokenClient(token(), { env: ENV, fetchImpl });
    await db.from('synthetic_rows').select();
    jest.setSystemTime(Date.now() + 3600_000);
    const result = await db.from('synthetic_rows').select();
    expect(result.error.message).toContain('Fixed test');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('rejects an explicit authorization override on the fixed-token SDK client',
    /** Verify rejects an explicit authorization override on the fixed-token SDK client using synthetic inputs only. */
    async () => {
    const fetchImpl = jest.fn();
    const db = createFixedTokenClient(token(), { env: ENV, fetchImpl });
    const result = await db.from('synthetic_rows').select().setHeader('Authorization', 'Bearer alternate');
    expect(result.error.message).toContain('cannot be overridden');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('real SDK Auth creation conflict is attempted once, never scanned or adopted',
    /** Verify real SDK Auth creation conflict is attempted once, never scanned or adopted using synthetic inputs only. */
    async () => {
    const { createFreshUser } = require('../supabaseTestFixtures.js');
    const fetchImpl = jest.fn().mockResolvedValue(response({ message: 'synthetic conflict' }, 422));
    const client = createClient(ENV.TEST_SUPABASE_URL, ENV.TEST_SUPABASE_SERVICE_KEY, { env: ENV, fetchImpl });
    await expect(createFreshUser(client, 'fixture@example.test')).rejects.toThrow('manual review required');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(new URL(fetchImpl.mock.calls[0][0]).pathname).toBe('/auth/v1/admin/users');
    expect(fetchImpl.mock.calls[0][1].method).toBe('POST');
  });
});

describe('deadline fetch through body consumption',
  /** Verify deadline fetch through body consumption using synthetic inputs only. */
  () => {
  test('aborts before headers even if the underlying fetch ignores its signal',
    /** Verify aborts before headers even if the underlying fetch ignores its signal using synthetic inputs only. */
    async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn(
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      () => new Promise(
      /** Capture synthetic promise settlement for the deadline test without network I/O. */
      () => {}));
    const fetch = createDeadlineFetch({ url: ENV.TEST_SUPABASE_URL, fetchImpl, timeoutMs: 50 });
    const result = expect(fetch(ENV.TEST_SUPABASE_URL)).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(50);
    await result;
    expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('aborts an endless body after headers and releases its reader',
    /** Verify aborts an endless body after headers and releases its reader using synthetic inputs only. */
    async () => {
    jest.useFakeTimers();
    const cancel = jest.fn();
    const fetchImpl = jest.fn().mockResolvedValue(new Response(new ReadableStream({
      /** Supply partial JSON then stall, exposing the headers-only deadline bug. */
      start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
      cancel,
    })));
    const fetch = createDeadlineFetch({ url: ENV.TEST_SUPABASE_URL, fetchImpl, timeoutMs: 50 });
    const result = expect(fetch(ENV.TEST_SUPABASE_URL)).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(50);
    await result;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('discards a late response after an ignored abort without upgrading the failed request',
    /** Verify discards a late response after an ignored abort without upgrading the failed request using synthetic inputs only. */
    async () => {
    jest.useFakeTimers();
    let deliver;
    const cancel = jest.fn();
    const fetchImpl = jest.fn(
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      () => new Promise(
      /** Capture synthetic promise settlement for the deadline test without network I/O. */
      (resolve) => { deliver = resolve; }));
    const fetch = createDeadlineFetch({ url: ENV.TEST_SUPABASE_URL, fetchImpl, timeoutMs: 50 });
    const pending = fetch(ENV.TEST_SUPABASE_URL);
    const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(50);
    await result;
    deliver(new Response(new ReadableStream({ cancel })));
    await jest.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('honors a shorter SQL caller abort during the response body',
    /** Verify honors a shorter SQL caller abort during the response body using synthetic inputs only. */
    async () => {
    jest.useFakeTimers();
    const caller = new AbortController();
    const remove = jest.spyOn(caller.signal, 'removeEventListener');
    const fetchImpl = jest.fn().mockResolvedValue(new Response(new ReadableStream()));
    const client = createClient(ENV.TEST_SUPABASE_URL, ENV.TEST_SUPABASE_SERVICE_KEY, { env: ENV, fetchImpl });
    const pending = Promise.resolve(client.rpc('probe').abortSignal(caller.signal));
    await jest.advanceTimersByTimeAsync(5);
    caller.abort(new Error('private caller detail'));
    const result = await pending;
    expect(result.error.message).toContain('cancelled or deadline exceeded');
    expect(result.error.message).not.toContain('private');
    expect(remove).toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('never dispatches with an already-aborted caller signal',
    /** Verify never dispatches with an already-aborted caller signal using synthetic inputs only. */
    async () => {
    const caller = new AbortController();
    caller.abort();
    const fetchImpl = jest.fn();
    const fetch = createDeadlineFetch({ url: ENV.TEST_SUPABASE_URL, fetchImpl });
    await expect(fetch(ENV.TEST_SUPABASE_URL, { signal: caller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('allows the intentional 8.1-second success within the ten-second deadline',
    /** Verify allows the intentional 8.1-second success within the ten-second deadline using synthetic inputs only. */
    async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn(
      /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
      () => new Promise(
      /** Capture synthetic promise settlement for the deadline test without network I/O. */
      (resolve) => {
      setTimeout(
        /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
        () => resolve(response([])), 8100);
    }));
    const client = createClient(ENV.TEST_SUPABASE_URL, ENV.TEST_SUPABASE_SERVICE_KEY, { env: ENV, fetchImpl });
    const pending = Promise.resolve(client.rpc('probe'));
    await jest.advanceTimersByTimeAsync(8100);
    expect((await pending).error).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each([301, 302, 307, 308])('refuses redirect status %s without following it',
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    async (status) => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response(null, { status }));
    const fetch = createDeadlineFetch({ url: ENV.TEST_SUPABASE_URL, fetchImpl });
    await expect(fetch(ENV.TEST_SUPABASE_URL)).rejects.toThrow(/redirects/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('refuses cross-target dispatch and Auth refresh',
    /** Verify refuses cross-target dispatch and Auth refresh using synthetic inputs only. */
    async () => {
    const fetchImpl = jest.fn();
    const fetch = createDeadlineFetch({ url: ENV.TEST_SUPABASE_URL, fetchImpl });
    await expect(fetch('https://other.supabase.co')).rejects.toThrow(/forbidden/);
    await expect(fetch(`${ENV.TEST_SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`)).rejects.toThrow(/forbidden/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([true, false])('caps decoded bytes with or without a declared length (%s)',
    /** Supply the mocked boundary for this case; inputs and results remain synthetic. */
    async (declared) => {
    const cancel = jest.fn();
    const body = new ReadableStream({
      /** Oversized synthetic chunk tests the streaming cap without contacting a provider. */
      start(controller) { controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1)); },
      cancel,
    });
    const fetchImpl = jest.fn().mockResolvedValue(new Response(body, {
      headers: declared ? { 'content-length': String(MAX_RESPONSE_BYTES + 1) } : {},
    }));
    const fetch = createDeadlineFetch({ url: ENV.TEST_SUPABASE_URL, fetchImpl });
    await expect(fetch(ENV.TEST_SUPABASE_URL)).rejects.toThrow(/byte bound/);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
