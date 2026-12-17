import { Redis } from '@upstash/redis';
import { logger } from '../../shared/logger.js';
import {
  getRedisTokenValidationError,
  getTemporarySessionRuntimePair,
  resolveTemporarySessionSecretMode,
  TEMPORARY_SESSION_SECRET_MODES,
} from './temporarySessionSecrets.js';
import { temporarySessionTelemetry } from './temporarySessionTelemetry.js';

const REDIS_REQUEST_TIMEOUT_MS = 1_500;
const REDIS_CLIENT_CACHE_LIMIT = 2;

let redisClient = null;
const redisClientCache = [];
let initializationAttempted = false;
let redisDownLogged = false;
let lastCallSucceeded = null;
let lastCallTime = null;
let localCredentialSnapshot = null;

/**
 * Builds a fresh abort signal for every Upstash REST command.
 *
 * Why: all generic and shared Redis consumers retain the existing 1,500 ms
 * HTTP client timeout rather than relying on a fail-open library default.
 *
 * @returns {AbortSignal} request-scoped timeout signal
 */
function createRedisRequestSignal() {
  return AbortSignal.timeout(REDIS_REQUEST_TIMEOUT_MS);
}

/**
 * Validates an HTTPS Upstash origin without logging URL components.
 *
 * @param {unknown} value candidate Redis URL
 * @param {boolean} requireUpstash whether deployed credentials require Upstash
 * @returns {{valid: boolean, error?: string}} bounded validation result
 */
function validateRedisUrl(value, requireUpstash) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_048) {
    return { valid: false, error: 'Invalid URL format' };
  }
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:') return { valid: false, error: 'Redis URL must be HTTPS' };
    const isUpstash = host.endsWith('.upstash.io') || host.endsWith('.upstash.com');
    if (requireUpstash && (!isUpstash
      || parsed.username !== ''
      || parsed.password !== ''
      || parsed.port !== ''
      || parsed.pathname !== '/'
      || parsed.search !== ''
      || parsed.hash !== '')) {
      return { valid: false, error: 'Redis URL configuration is invalid' };
    }
    if (!requireUpstash && !isUpstash) {
      logger.warn({ hostname: host }, 'Redis URL domain not in allowed list');
    }
    return { valid: true };
  } catch {
    return { valid: false, error: 'Invalid URL format' };
  }
}

/**
 * Validate credentials before creating a local snapshot or looking up a client.
 * Check the URL first to preserve the existing diagnostic when both fields fail.
 *
 * @param {unknown} url candidate Redis origin
 * @param {unknown} token original Redis token
 * @param {boolean} requireUpstash whether deployed origin rules apply
 * @returns {boolean} whether the credentials passed both checks
 */
function validateRedisCredentials(url, token, requireUpstash) {
  const urlValidation = validateRedisUrl(url, requireUpstash);
  if (!urlValidation.valid) {
    logger.error({ validationError: urlValidation.error }, 'Invalid Redis URL configuration');
    return false;
  }
  const validationError = getRedisTokenValidationError(token);
  if (validationError) {
    logger.error({ validationError }, 'Invalid Redis token configuration');
    return false;
  }
  return true;
}

/**
 * Creates a stable local/test credential snapshot from explicit environment values.
 *
 * Why: local generic integrations may retain explicit credentials while the
 * deployed path is forbidden from falling back after Vercel configuration failure.
 *
 * @returns {Readonly<object>|null} local credentials and private cache identity
 */
function getLocalCredentialSnapshot() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (typeof url !== 'string' || url.length === 0 || typeof token !== 'string' || token.length === 0) {
    logger.warn({ hasUrl: Boolean(url), hasToken: Boolean(token) }, 'Upstash Redis not configured - rate limiting unavailable');
    return null;
  }
  if (localCredentialSnapshot?.url === url && localCredentialSnapshot?.token === token) {
    return localCredentialSnapshot;
  }
  if (!validateRedisCredentials(url, token, false)) return null;
  localCredentialSnapshot = Object.freeze({
    url,
    token,
    cacheIdentity: Object.freeze({}),
  });
  return localCredentialSnapshot;
}

/**
 * Gives the shared telemetry accumulator a generic-consumer emission point.
 *
 * Why: configuration loading records one bounded result in Vercel mode, but a
 * function instance that serves only generic rate limits never enters the
 * temporary-session ceiling. Observability failures must not affect denial.
 *
 * @returns {void}
 */
function rotateTemporarySessionTelemetrySafely() {
  try {
    temporarySessionTelemetry.maybeRotate(logger);
  } catch {
    // Telemetry remains observational.
  }
}

/**
 * Resolves credentials for a generic Redis consumer.
 *
 * Why: Vercel mode shares the validated atomic runtime pair; local/test mode may
 * use explicit environment credentials and production never falls back.
 *
 * @returns {Promise<{credentials: object, identity: object}|null>} credential snapshot
 */
async function resolveGenericCredentials() {
  const mode = resolveTemporarySessionSecretMode();
  if (mode === TEMPORARY_SESSION_SECRET_MODES.VERCEL) {
    try {
      return readRuntimePairCredentials(await getTemporarySessionRuntimePair());
    } catch {
      return null;
    } finally {
      rotateTemporarySessionTelemetrySafely();
    }
  }
  if (mode !== TEMPORARY_SESSION_SECRET_MODES.LOCAL) return null;
  const local = getLocalCredentialSnapshot();
  return local ? { credentials: local, identity: local.cacheIdentity } : null;
}

/**
 * Validate the supplied or deployed pair before a cache hit can return a client.
 * Capture the exact URL and token checked here for use on a cache miss.
 *
 * @param {unknown} runtimePair candidate HMAC/Redis snapshot
 * @returns {{credentials: object, identity: object}|null} safe Redis view
 */
function readRuntimePairCredentials(runtimePair) {
  const { redis, cacheIdentity } = runtimePair ?? {};
  if (!redis || typeof cacheIdentity !== 'object' || cacheIdentity === null) return null;
  const { url, token } = redis;
  if (!validateRedisCredentials(url, token, true)) return null;
  return { credentials: { url, token }, identity: cacheIdentity };
}

/**
 * Send the SDK's assembled pipeline once. Calling the SDK middleware's next()
 * would serialize it back to a reusable string. Node Fetch can replay that
 * string on HTTP 421 even with redirects disabled. A stream has no such source.
 *
 * @param {Redis} client pinned SDK client owning auth, telemetry and sync state
 * @param {string} endpoint fixed pipeline URL on the validated Redis origin
 * @param {object} request SDK-serialized commands, in automatic pipeline order
 * @returns {Promise<Array>} raw aligned replies for individual Lua validation
 */
async function sendTemporarySessionPipeline(client, endpoint, request) {
  let signal;
  let status;
  let reason = 'transport_error';
  try {
    const { path, body } = request;
    if (!Array.isArray(path) || path.length !== 1 || path[0] !== 'pipeline'
      || !Array.isArray(body) || !body.length || !body.every(Array.isArray)) {
      throw new Error();
    }
    // Reuse the pinned SDK's prepared authorization, JSON and telemetry headers.
    // Ignore any per-request overrides and restrict dispatch to the fixed endpoint.
    const headers = client.client.headers;
    if (!headers?.authorization) throw new Error();
    signal = createRedisRequestSignal();
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, 'upstash-sync-token': client.readYourWritesSyncToken },
      cache: 'no-store',
      // Reject redirects below so Fetch exposes the status without following the Location.
      redirect: 'manual',
      body: new Blob([JSON.stringify(body)]).stream(),
      duplex: 'half',
      keepalive: false,
      signal,
    });
    status = response.status;
    if (status !== 200 || response.redirected) {
      reason = response.redirected || [301, 302, 303, 307, 308].includes(status) ? 'redirect' : 'http_refused';
      await response.body?.cancel();
      throw new Error();
    }
    // Match the SDK's read-your-writes updates at headers and after JSON decoding.
    const syncToken = response.headers.get('upstash-sync-token') ?? '';
    client.readYourWritesSyncToken = syncToken;
    const replies = await response.json();
    signal.throwIfAborted();
    reason = 'malformed_reply';
    if (!Array.isArray(replies)) throw new Error();
    if (replies.length !== body.length) {
      reason = 'length_mismatch';
      throw new Error();
    }
    // Only unambiguous command errors may reach the SDK's NOSCRIPT wrapper.
    for (const reply of replies) {
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error();
      const hasError = Object.hasOwn(reply, 'error');
      if (hasError === Object.hasOwn(reply, 'result')
        || (hasError && (typeof reply.error !== 'string' || !reply.error))) throw new Error();
    }
    client.readYourWritesSyncToken = syncToken;
    return replies;
  } catch (error) {
    try {
      if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        reason = 'aborted';
      } else if (status === 200 && error?.name === 'SyntaxError') {
        reason = 'invalid_json';
      }
      const fields = Number.isInteger(status) ? { reason, status } : { reason };
      logger.warn(fields, 'Temporary session Redis transport failed');
    } catch {
      // Diagnostics must never change the error observed by the SDK.
    }
    throw new Error('temporary session Redis transport is unavailable');
  }
}

/**
 * Constructs one Upstash client from a validated credential snapshot.
 *
 * @param {object} credentials URL/token pair
 * @param {boolean} temporary whether this client consumes temporary session allowance
 * @returns {Redis|null} configured client
 */
function createRedisClient(credentials, temporary) {
  try {
    const client = new Redis({
      url: credentials.url,
      token: credentials.token,
      signal: createRedisRequestSignal,
      // The pinned SDK retries once with retry:false. Its base64 decoder also
      // drops Boolean results, masking conflicts with NOSCRIPT before validation.
      ...(temporary && { retry: { retries: 0 }, automaticDeserialization: false,
        responseEncoding: false, enableAutoPipelining: true }),
    });
    // Never fall through to direct, replayable HTTP on a non-pipelining SDK client.
    if (temporary && client.enableAutoPipelining === false) throw new Error();
    if (temporary && client.enableAutoPipelining) {
      const endpoint = new URL('/pipeline', credentials.url).href;
      /** Replace only HTTP dispatch, leaving command construction and demultiplexing to the SDK. */
      client.use((request) => sendTemporarySessionPipeline(client, endpoint, request));
    }
    return client;
  } catch {
    logger.error(
      { reason: 'client_initialization_failed' },
      'Failed to initialize Redis client'
    );
    return null;
  }
}

/**
 * Gets or creates a Redis client retained by credential identity and purpose.
 *
 * Purpose: a caller may pin client construction to the exact runtime pair used
 * for HMAC identity. Generic consumers acquire the same pair in deployed mode.
 * Both purposes share one two-entry LRU. Compare immutable identities by
 * reference without serializing credentials or retaining a second index.
 *
 * @param {Readonly<object>|undefined} runtimePair optional validated runtime pair
 * @returns {Promise<Redis|null>} Redis client or null when unavailable
 */
export async function getRedisClient(runtimePair) {
  initializationAttempted = true;
  const temporary = runtimePair !== undefined;
  const resolved = temporary
    ? readRuntimePairCredentials(runtimePair)
    : await resolveGenericCredentials();
  if (!resolved) return null;
  const index = redisClientCache.findIndex(
    (entry) => entry.identity === resolved.identity && entry.temporary === temporary
  );
  if (index !== -1) {
    const [entry] = redisClientCache.splice(index, 1);
    redisClientCache.push(entry);
    redisClient = entry.client;
    return redisClient;
  }

  const nextClient = createRedisClient(resolved.credentials, temporary);
  if (!nextClient) return null;
  redisClientCache.push({ identity: resolved.identity, temporary, client: nextClient });
  if (redisClientCache.length > REDIS_CLIENT_CACHE_LIMIT) redisClientCache.shift();
  redisClient = nextClient;
  logger.debug('Upstash Redis client initialized');
  return redisClient;
}

/**
 * Logs Redis unavailability exactly once per outage window.
 *
 * @param {object} context bounded structured context
 * @returns {void}
 */
export function logRedisDownOnce(context = {}) {
  if (redisDownLogged) return;
  redisDownLogged = true;
  logger.error(context, 'Redis is unavailable — requests will be denied (fail-closed)');
}

/**
 * Records the most recent generic rate-limit call outcome.
 *
 * @param {boolean} success whether Redis produced a trusted limiter result
 * @returns {void}
 */
export function setLastCallStatus(success) {
  lastCallSucceeded = success;
  lastCallTime = new Date().toISOString();
  if (success && redisDownLogged) {
    redisDownLogged = false;
    logger.info('Redis connectivity restored');
  }
}

/**
 * Returns bounded Redis status without credential or provider details.
 *
 * @returns {object} current client and last-call status
 */
export function getRedisStatus() {
  return {
    initialized: initializationAttempted,
    connected: redisClient !== null,
    lastCallSucceeded,
    lastCallTime,
  };
}

/**
 * Clears Redis client and health state for isolated tests.
 *
 * @returns {void}
 */
export function resetRedisClient() {
  redisClient = null;
  redisClientCache.length = 0;
  initializationAttempted = false;
  redisDownLogged = false;
  lastCallSucceeded = null;
  lastCallTime = null;
  localCredentialSnapshot = null;
}
