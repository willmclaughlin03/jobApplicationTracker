const { createClient: createSdkClient } = require('@supabase/supabase-js');
const { z } = require('zod');
const { matchesSupabaseTestProject } = require('./integrationEnvironment.js');

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const FORBIDDEN_NAMES = [
  'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY',
];

/** Validate only the independently selected TEST_* target/key; never use app fallbacks. */
function assertTestTarget(url, key, env) {
  if (FORBIDDEN_NAMES.some(
    /** Check only whether an application credential name is configured; never log its value. */
    (name) => typeof env[name] === 'string' && env[name].trim())) {
    throw new Error('Application Supabase credentials are forbidden in test clients.');
  }
  if (!matchesSupabaseTestProject(url, env.SUPABASE_TEST_PROJECT_REF)
    || url !== env.TEST_SUPABASE_URL
    || !/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(url)
    || typeof key !== 'string' || !key.trim()
    || (key !== env.TEST_SUPABASE_SERVICE_KEY && key !== env.TEST_SUPABASE_ANON_KEY)) {
    throw new Error('Supabase test target or canonical test key is invalid.');
  }
}

/**
 * Decode a fixed test JWT's expiry locally; the provider still verifies its signature.
 * Require enough remaining validity for one bounded request, with no refresh/fallback.
 * @param {string} token OTP access token, never a refresh token or service credential.
 * @returns {string} the unchanged token, or a static local failure.
 */
function requireValidFixedToken(token) {
  try {
    if (typeof token !== 'string' || token.length > 16_384
      || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new Error();
    const claims = z.object({ exp: z.number().int().positive(), role: z.literal('authenticated') })
      .parse(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')));
    if (claims.exp * 1000 <= Date.now() + REQUEST_TIMEOUT_MS + 1000) throw new Error();
    return token;
  } catch {
    throw new Error('Fixed test access token is missing, invalid, or insufficiently valid.');
  }
}

/**
 * Bound one fetch through complete body consumption, retaining ordinary HTTP errors.
 * Params bind the target, native fetch, and deadline; shorter caller aborts win.
 * Buffers at most 8 MiB, refuses redirects/refresh, and adds no retry or recovery.
 */
function createDeadlineFetch({ url, fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > REQUEST_TIMEOUT_MS
    || typeof fetchImpl !== 'function') throw new Error('Invalid test fetch configuration.');
  const origin = new URL(url).origin;
  /** Execute one request; abort I/O and release timers/listeners on every terminal path. */
  return async function deadlineFetch(input, init = {}) {
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (target.origin !== origin || target.username || target.password
      || (target.pathname === '/auth/v1/token' && target.searchParams.get('grant_type') === 'refresh_token')) {
      throw new Error('Supabase test request target or refresh is forbidden.');
    }
    const callerSignal = init.signal ?? input?.signal;
    const controller = new AbortController();
    let reader;
    let rejectAbort;
    const aborted = new Promise(
      /** Capture cancellation rejection so the entire fetch/body operation races one deadline. */
      (_, reject) => { rejectAbort = reject; });
    /** Abort both transport and body reader; never expose a caller/provider error payload. */
    function abort() {
      const error = new Error('Supabase test request cancelled or deadline exceeded.');
      error.name = 'AbortError';
      controller.abort(error);
      rejectAbort(error);
      if (reader) void reader.cancel().catch(
        /** Ignore reader cleanup rejection; preserve the primary request outcome. */
        () => {});
    }
    const timer = setTimeout(abort, timeoutMs);
    callerSignal?.addEventListener('abort', abort, { once: true });
    /** Read the response within the same deadline and byte cap before returning it to the SDK. */
    async function consume() {
      if (callerSignal?.aborted) abort();
      controller.signal.throwIfAborted();
      const response = await fetchImpl(input, { ...init, signal: controller.signal, redirect: 'error' });
      if (controller.signal.aborted) void response.body?.cancel().catch(
        /** Ignore reader cleanup rejection; preserve the primary request outcome. */
        () => {});
      controller.signal.throwIfAborted();
      if (response.status >= 300 && response.status < 400) throw new Error('Test redirects are forbidden.');
      if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
        void response.body?.cancel().catch(
          /** Ignore reader cleanup rejection; preserve the primary request outcome. */
          () => {});
        throw new Error('Supabase test response exceeds the byte bound.');
      }
      const chunks = [];
      let bytes = 0;
      reader = response.body?.getReader();
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          controller.signal.throwIfAborted();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) throw new Error('Supabase test response exceeds the byte bound.');
          chunks.push(value);
        }
      }
      return new Response(reader ? Buffer.concat(chunks, bytes) : null, {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    }
    try {
      return await Promise.race([consume(), aborted]);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', abort);
      controller.abort();
      if (reader) void reader.cancel().catch(
        /** Ignore reader cleanup rejection; preserve the primary request outcome. */
        () => {});
    }
  };
}

/**
 * Construct the installed SDK with test credentials and bounded transport only.
 * The existing createClient(url,key,options) shape keeps suite substitutions small;
 * explicit env/fetch options exist for hermetic tests. Auth never persists or refreshes.
 */
function createClient(url, key, options = {}) {
  const { env = process.env, fetchImpl, timeoutMs, fixedToken } = options;
  assertTestTarget(url, key, env);
  if (fixedToken !== undefined) requireValidFixedToken(fixedToken);
  const boundedFetch = createDeadlineFetch({ url, fetchImpl, timeoutMs });
  return createSdkClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    ...(fixedToken === undefined ? {} : {
      /** Supply only the verified OTP token; throwing prevents SDK key fallback. */
      accessToken: async () => requireValidFixedToken(fixedToken),
    }),
    global: {
      /** Recheck token at dispatch as well as SDK lookup; reject header overrides. */
      fetch: (input, init) => {
        if (fixedToken !== undefined) {
          requireValidFixedToken(fixedToken);
          if (new Headers(init?.headers).get('authorization') !== `Bearer ${fixedToken}`) {
            throw new Error('Fixed test authorization cannot be overridden.');
          }
        }
        return boundedFetch(input, init);
      },
    },
  });
}

/**
 * Separate database access from the OTP client's in-memory session and refresh path.
 * Missing OTP session data fails locally; only the canonical anon key accompanies it.
 */
function createFixedTokenClient(token, options = {}) {
  requireValidFixedToken(token);
  const env = options.env ?? process.env;
  return createClient(env.TEST_SUPABASE_URL, env.TEST_SUPABASE_ANON_KEY, {
    ...options, fixedToken: token,
  });
}

module.exports = {
  REQUEST_TIMEOUT_MS, MAX_RESPONSE_BYTES, createDeadlineFetch, createClient, createFixedTokenClient,
};
