import { Redis } from '@upstash/redis';
import { logger } from '../../shared/logger.js';
import {
  getTemporarySessionRuntimePair,
  resolveTemporarySessionSecretMode,
  TEMPORARY_SESSION_SECRET_MODES,
} from './temporarySessionSecrets.js';
import { temporarySessionTelemetry } from './temporarySessionTelemetry.js';

const REDIS_REQUEST_TIMEOUT_MS = 1_500;
const REDIS_CLIENT_CACHE_LIMIT = 2;
const REDIS_TOKEN_MAX_LENGTH = 2_048;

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
      const runtimePair = await getTemporarySessionRuntimePair();
      return { credentials: runtimePair.redis, identity: runtimePair.cacheIdentity, requireUpstash: true };
    } catch {
      return null;
    } finally {
      rotateTemporarySessionTelemetrySafely();
    }
  }
  if (mode !== TEMPORARY_SESSION_SECRET_MODES.LOCAL) return null;
  const local = getLocalCredentialSnapshot();
  return local
    ? { credentials: local, identity: local.cacheIdentity, requireUpstash: false }
    : null;
}

/**
 * Validates a caller-supplied immutable runtime pair.
 *
 * @param {unknown} runtimePair candidate HMAC/Redis snapshot
 * @returns {{credentials: object, identity: object}|null} safe Redis view
 */
function readRuntimePairCredentials(runtimePair) {
  if (!runtimePair
    || !runtimePair.redis
    || typeof runtimePair.cacheIdentity !== 'object'
    || runtimePair.cacheIdentity === null) {
    return null;
  }
  return { credentials: runtimePair.redis, identity: runtimePair.cacheIdentity, requireUpstash: true };
}

/**
 * Validate the temporary client's JSON batch before the SDK stringifies errors.
 * A failed HTTP request can also throw UpstashError. Only a well-formed command
 * reply may reach the automatic pipeline's NOSCRIPT wrapper.
 *
 * @param {object} request SDK pipeline request
 * @param {Function} next SDK HTTP transport, invoked once
 * @returns {Promise<Array>} aligned command replies for individual result validation
 */
async function verifyTemporarySessionPipeline(request, next) {
  let replies;
  try {
    replies = await next(request);
  } catch {
    throw new Error('temporary session Redis transport is unavailable');
  }
  if (!Array.isArray(replies) || replies.length !== request.body.length) {
    throw new Error('temporary session Redis pipeline is invalid');
  }
  for (const { error, result } of replies) {
    if (error !== undefined && (typeof error !== 'string' || !error || result !== undefined)) {
      throw new Error('temporary session Redis command reply is invalid');
    }
  }
  return replies;
}

/**
 * Constructs one Upstash client from a validated credential snapshot.
 *
 * @param {object} credentials URL/token pair
 * @param {boolean} requireUpstash whether deployed origin rules apply
 * @param {boolean} temporary whether this client consumes temporary session allowance
 * @returns {Redis|null} configured client
 */
function createRedisClient(credentials, requireUpstash, temporary) {
  const urlValidation = validateRedisUrl(credentials?.url, requireUpstash);
  if (!urlValidation.valid) {
    logger.error({ validationError: urlValidation.error }, 'Invalid Redis URL configuration');
    return null;
  }

  const token = credentials?.token;
  let tokenValidationError = null;
  if (token === undefined || token === null) {
    tokenValidationError = 'token_missing';
  } else if (typeof token !== 'string') {
    tokenValidationError = 'token_not_string';
  } else if (token.length === 0) {
    tokenValidationError = 'token_empty';
  } else if (token.length > REDIS_TOKEN_MAX_LENGTH) {
    tokenValidationError = 'token_too_long';
  }
  if (tokenValidationError) {
    logger.error(
      { validationError: tokenValidationError },
      'Invalid Redis token configuration'
    );
    return null;
  }
  try {
    const client = new Redis({
      url: credentials.url,
      token,
      signal: createRedisRequestSignal,
      // The pinned SDK retries once with retry:false. Its base64 decoder also
      // drops Boolean results, masking conflicts with NOSCRIPT before validation.
      ...(temporary && { retry: { retries: 0 }, automaticDeserialization: false, responseEncoding: false }),
    });
    if (temporary && client.enableAutoPipelining) client.use(verifyTemporarySessionPipeline);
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

  const nextClient = createRedisClient(resolved.credentials, resolved.requireUpstash, temporary);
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
