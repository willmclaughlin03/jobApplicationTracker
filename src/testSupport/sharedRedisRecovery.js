const { performance } = require('node:perf_hooks');
const { z } = require('zod');

const SHARED_REDIS_RECOVERY_SUITES = Object.freeze(['redis', 'rate-limit', 'full-pipeline']);
const SHARED_REDIS_RECOVERY_LIMITS = Object.freeze({
  keys: 128,
  batchCommands: 32,
  requests: 8,
  bodyBytes: 8192,
  durationMs: 30000,
  requestTimeoutMs: 1500,
});
const identitySchema = z.object({
  runId: z.string().max(96).regex(/^github-[1-9]\d*-[1-9]\d*$/),
  suite: z.enum(SHARED_REDIS_RECOVERY_SUITES),
}).strict();
const ownerRegistry = Symbol.for('job-application-tracker.shared-redis-recovery.v1.owners');

/** Create a static failure without retaining supplied identities, keys or provider errors. */
function recoveryError(code) {
  return new Error(`Shared Redis recovery: ${code}`);
}

/** Validate public workflow metadata and derive only this version's finite namespace. */
function recoveryPrefix(runId, suite) {
  if (!identitySchema.safeParse({ runId, suite }).success) throw recoveryError('invalid_identity');
  return `integration-test:recovery-v1:${runId}:${suite}:`;
}

/**
 * Reserve one writer per trusted run/attempt/suite in the current JS realm.
 * The registry survives module resets and is never released within an attempt:
 * reusing slots for a later writer would make delayed recovery unsafe. Separate
 * processes still require the runner's exclusive, serial execution contract.
 * @param {object} identity GitHub-derived runId and one of the three fixed suites
 * @returns {object} private key derivation and prefix byte count; never log either
 */
function claimSharedRedisRecoveryNamespace({ runId, suite }) {
  const prefix = recoveryPrefix(runId, suite);
  if (!Object.hasOwn(globalThis, ownerRegistry)) {
    Object.defineProperty(globalThis, ownerRegistry, { value: new Set() });
  }
  const owners = globalThis[ownerRegistry];
  if (owners.has(prefix)) throw recoveryError('duplicate_owner');
  owners.add(prefix);
  return Object.freeze({
    prefixBytes: Buffer.byteLength(prefix),
    /** Derive a reserved slot, never a user-controlled key or arbitrary suffix. */
    key(slot) {
      if (!Number.isInteger(slot) || slot < 0 || slot >= SHARED_REDIS_RECOVERY_LIMITS.keys) {
        throw recoveryError('invalid_slot');
      }
      return `${prefix}${slot}`;
    },
  });
}

/**
 * Prepare bounded independent cleanup without reading credentials or creating I/O.
 * @param {object} options runId/suite, expected url/token, target-bound transport,
 * writerStopped=true after independently excluding every writer, remoteOutcome
 * ('settled' or 'ambiguous'), and optional lower duration/request timeout limits
 * @returns {object} idempotent cleanup() and counts/static-label-only summary()
 *
 * This is a library seam, not a live executor or proof of caller attestations.
 * A future approved adapter must verify original workflow/version/attempt,
 * terminal writer state and target provenance; bind transport.url/token/send to
 * that target; disable retries; and classify unknown remote writes as ambiguous.
 * send({ path, body, signal }) must return decoded Redis REST pipeline replies.
 * No scan, credential fallback, key journal, timer-driven expiry assertion or
 * original-run qualification is provided. Only the fixed reserved slots are used.
 */
function createSharedRedisRecovery({ runId, suite, url, token, transport,
  writerStopped, remoteOutcome, limits = {} }) {
  const prefix = recoveryPrefix(runId, suite);
  const bounds = { ...SHARED_REDIS_RECOVERY_LIMITS };
  for (const [name, value] of Object.entries(limits)) {
    if (!['durationMs', 'requestTimeoutMs'].includes(name)
      || !Number.isSafeInteger(value) || value <= 0 || value > bounds[name]) {
      throw recoveryError('invalid_bounds');
    }
    bounds[name] = value;
  }
  if (typeof url !== 'string' || !url || typeof token !== 'string' || !token
    || transport?.url !== url || transport?.token !== token || typeof transport?.send !== 'function') {
    throw recoveryError('target_mismatch');
  }
  if (writerStopped !== true) throw recoveryError('writer_not_stopped');
  if (!['settled', 'ambiguous'].includes(remoteOutcome)) throw recoveryError('invalid_outcome');
  // Snapshot the approved callable so later replacement cannot redirect cleanup.
  const selectedSend = transport.send;
  const send = selectedSend.bind(transport);
  const failures = new Set(remoteOutcome === 'ambiguous' ? ['unsettled_remote_outcome'] : []);
  let state = 'ready';
  let requests = 0;
  let verifiedSlots = 0;
  let cleanupPromise;

  /** Detect replacement of the selected target or adapter before each actual dispatch. */
  function targetMatches() {
    try {
      return transport.url === url && transport.token === token && transport.send === selectedSend;
    } catch {
      return false;
    }
  }

  /** Report absence only for checked slots; never imply the original run passed. */
  function summary() {
    return { scope: 'namespace_cleanup_only', state, requests, verifiedSlots,
      failures: [...failures] };
  }

  /**
   * Bound even a transport that ignores abort, without retrying or exposing its error.
   * Late settlement stays handled but cannot convert an ambiguous result to success.
   */
  async function dispatch(body, deadline) {
    const controller = new AbortController();
    let timer;
    let sendReached = false;
    try {
      return await Promise.resolve().then(
        /** Recheck target and absolute deadline after scheduling, immediately before I/O. */
        () => {
          if (!targetMatches()) {
            failures.add('target_mismatch');
            throw recoveryError('target_mismatch');
          }
          const remainingMs = deadline - performance.now();
          if (remainingMs <= 0) {
            failures.add('cleanup_time_bound');
            throw recoveryError('cleanup_time_bound');
          }
          const timeout = new Promise(
            /** Bound this request by the remaining cleanup budget, even without adapter cooperation. */
            (_, reject) => {
              timer = setTimeout(
                /** Abort with a static reason rather than retaining any provider exception. */
                () => {
                  const error = recoveryError('request_timeout');
                  controller.abort(error);
                  reject(error);
                }, Math.min(bounds.requestTimeoutMs, remainingMs)
              );
            }
          );
          sendReached = true;
          return Promise.race([send({ path: ['pipeline'], body, signal: controller.signal }), timeout]);
        }
      );
    } catch (error) {
      // Only an invoked transport can introduce new remote uncertainty; retain prior ambiguity.
      if (sendReached) failures.add('unsettled_remote_outcome');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Delete then verify all 128 reserved slots; an error never skips later batches. */
  async function finishCleanup() {
    state = 'closing';
    const deadline = performance.now() + bounds.durationMs;
    for (let offset = 0; offset < bounds.keys; offset += bounds.batchCommands) {
      for (const command of ['del', 'exists']) {
        if (!targetMatches()) {
          failures.add('target_mismatch');
          continue;
        }
        const remainingMs = Math.floor(deadline - performance.now());
        if (remainingMs <= 0) { failures.add('cleanup_time_bound'); continue; }
        const body = Array.from({ length: bounds.batchCommands },
          /** Enumerate reserved slots directly; no original key registry is required. */
          (_, index) => [command, `${prefix}${offset + index}`]
        );
        if (requests >= bounds.requests || Buffer.byteLength(JSON.stringify(body)) > bounds.bodyBytes) {
          failures.add('resource_bound');
          continue;
        }
        requests++;
        try {
          const replies = await dispatch(body, deadline);
          if (!Array.isArray(replies) || replies.length !== body.length) {
            failures.add('invalid_response');
            continue;
          }
          for (const reply of replies) {
            if (!reply || typeof reply !== 'object' || Array.isArray(reply) || Object.hasOwn(reply, 'error')
              || !Object.hasOwn(reply, 'result')
              || (command === 'exists' ? reply.result !== 0 : ![0, 1].includes(reply.result))) {
              failures.add('cleanup_unverified');
            } else if (command === 'exists') verifiedSlots++;
          }
        } catch {
          failures.add('cleanup_unverified');
        }
      }
    }
    if (performance.now() >= deadline) failures.add('cleanup_time_bound');
    if (verifiedSlots !== bounds.keys) failures.add('cleanup_unverified');
    state = 'closed';
    if (failures.size) throw recoveryError([...failures].join(', '));
    return summary();
  }

  /** Share the active attempt; repeat its static outcome after closure without retrying I/O. */
  function cleanup() {
    if (state === 'closed') {
      return failures.size ? Promise.reject(recoveryError([...failures].join(', '))) : Promise.resolve(summary());
    }
    cleanupPromise ??= finishCleanup();
    return cleanupPromise;
  }

  return { cleanup, summary };
}

module.exports = { claimSharedRedisRecoveryNamespace, createSharedRedisRecovery,
  SHARED_REDIS_RECOVERY_LIMITS, SHARED_REDIS_RECOVERY_SUITES };
