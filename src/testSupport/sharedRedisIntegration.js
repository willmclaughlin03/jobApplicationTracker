const { createHash, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { claimSharedRedisRecoveryNamespace, SHARED_REDIS_RECOVERY_LIMITS } = require('./sharedRedisRecovery.js');

// Reviewed @upstash/ratelimit 2.0.8 single-region fixedWindow.limit script.
// It touches KEYS[1], optionally reads KEYS[2], increments once and sets the
// existing window TTL. All other scripts (including pattern-based reset) refuse.
const FIXED_WINDOW_SHA = '472e55443b62f60d0991028456c57815a387066d';
const SHARED_REDIS_LIMITS = Object.freeze({
  requests: 500,
  commands: 512,
  keys: SHARED_REDIS_RECOVERY_LIMITS.keys,
  keyBytes: 16384,
  ownedKeyBytes: 32768,
  valueBytes: 1024,
  batchCommands: 32,
  bodyBytes: 65536,
  totalBodyBytes: 1048576,
  concurrentRequests: 8,
  durationMs: 120000,
  requestTimeoutMs: 1500,
  cleanupDurationMs: 30000,
});

/** Build a static diagnostic without a provider error, key, URL, or credential. */
function safeError(code) {
  return new Error(`Shared Redis integration: ${code}`);
}

/** Accept a serialized positive integer without coercing arbitrary objects. */
function positiveInteger(value, ceiling) {
  return (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))
    && Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= ceiling;
}

/**
 * Own one suite's Redis namespace across module/client resets. Only SDK request
 * middleware is replaced; the real SDK, limiter algorithms and windows remain.
 * A wrapped constructor must be installed before application modules are loaded.
 * Limits may only be lowered (for offline boundary tests), never raised here.
 * @param {object} options optional runId (local UUID default), suite, selected url/token and lower limits
 * @returns {object} wrapRedis, cleanup and names/counts-only summary methods
 * Side effects: later SDK calls write exclusively namespaced keys; cleanup
 * attempts exact-key DEL/EXISTS. No command is sent by creating this scope.
 * Trusted GitHub runs reserve reconstructable slots instead of sending logical
 * key text. Local runs retain opaque-key transport coverage and random owners.
 * Slot mode preserves key equality and window separation, not provider handling
 * of unusual original key bytes; summary().originalKeyBytes reports this gap so
 * provider byte tests can skip slot mode. Recovery needs a separately approved adapter.
 */
function createSharedRedisIntegration({ runId = randomUUID(), suite, url, token, limits = {} }) {
  const bounds = { ...SHARED_REDIS_LIMITS };
  for (const [name, value] of Object.entries(limits)) {
    if (!Object.hasOwn(bounds, name) || !positiveInteger(value, bounds[name])) {
      throw safeError('invalid_bounds');
    }
    bounds[name] = Number(value);
  }
  const configured = typeof runId === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(runId)
    && typeof suite === 'string' && /^[a-z-]{1,48}$/.test(suite)
    && typeof url === 'string' && url.length > 0 && typeof token === 'string' && token.length > 0;
  const prefix = configured ? `integration-test:${runId}:${suite}:${randomUUID()}:` : '';
  const recovery = configured && runId.startsWith('github-')
    ? claimSharedRedisRecoveryNamespace({ runId, suite }) : null;
  const logicalSlots = new Map();
  let logicalOwnedBytes = 0;
  const owned = new Set();
  const submissions = new Set();
  const pending = new Set();
  const failures = new Set();
  let ownedBytes = 0;
  let requests = 0;
  let commands = 0;
  let bodyBytes = 0;
  let cleanupRequests = 0;
  let startedAt;
  let state = 'open';
  let cleanupTransport;
  let cleanupPromise;

  /** Latch a guard failure so application catch blocks cannot hide it at teardown. */
  function refuse(code) {
    failures.add(code);
    throw safeError(code);
  }

  /** Stage stable trusted slots or opaque local keys; commit ownership only before I/O. */
  function ownKey(key, staged, stagedSlots) {
    if (typeof key !== 'string' || key.length === 0) refuse('invalid_key');
    const bytes = Buffer.byteLength(key) + (recovery?.prefixBytes ?? Buffer.byteLength(prefix));
    if (bytes > bounds.keyBytes) refuse('key_bound');
    let namespaced;
    if (recovery) {
      let slot = logicalSlots.get(key) ?? stagedSlots.keys.get(key);
      if (slot === undefined) {
        slot = logicalSlots.size + stagedSlots.keys.size;
        if (slot >= bounds.keys || logicalOwnedBytes + stagedSlots.bytes + bytes > bounds.ownedKeyBytes) {
          refuse('resource_bound');
        }
        stagedSlots.keys.set(key, slot);
        stagedSlots.bytes += bytes;
      }
      namespaced = recovery.key(slot);
    } else namespaced = prefix + key;
    staged.add(namespaced);
    return namespaced;
  }

  /** Validate each serialized command completely before allowing its whole batch. */
  function rewrite(command, staged, stagedSlots) {
    if (!Array.isArray(command) || typeof command[0] !== 'string') refuse('invalid_command');
    const copy = [...command];
    const name = copy[0].toLowerCase();
    copy[0] = name;
    if (name === 'ping' && copy.length === 1) return copy;
    if (['get', 'del', 'exists'].includes(name)) {
      if (copy.length < 2 || copy.length > bounds.batchCommands + 1
        || (name === 'get' && copy.length !== 2)) refuse('invalid_command');
      for (let index = 1; index < copy.length; index++) copy[index] = ownKey(copy[index], staged, stagedSlots);
      return copy;
    }
    if (name === 'set') {
      if (copy.length !== 5 || copy[3] !== 'ex' || !positiveInteger(copy[4], 60)
        || !['string', 'number', 'boolean'].includes(typeof copy[2])
        || Buffer.byteLength(String(copy[2])) > bounds.valueBytes) refuse('invalid_set');
      copy[1] = ownKey(copy[1], staged, stagedSlots);
      return copy;
    }
    if (name === 'eval' || name === 'evalsha') {
      if (typeof copy[1] !== 'string' || Buffer.byteLength(copy[1]) > bounds.bodyBytes) {
        refuse('unsupported_script');
      }
      const hash = name === 'eval' ? createHash('sha1').update(copy[1]).digest('hex') : copy[1];
      if (hash !== FIXED_WINDOW_SHA) refuse('unsupported_script');
      // The second key MUST remain empty: prefixing it enables dynamic limits.
      if (copy.length !== 8 || Number(copy[2]) !== 2 || copy[4] !== ''
        || !positiveInteger(copy[5], 50000) || ![3600000, 86400000].includes(Number(copy[6]))
        || Number(copy[7]) !== 1 || typeof copy[3] !== 'string'
        || !/^rl:(free|paid|admin):[a-z_]+:(hourly|daily):/.test(copy[3])) {
        refuse('invalid_script_arguments');
      }
      copy[3] = ownKey(copy[3], staged, stagedSlots);
      return copy;
    }
    return refuse('unsupported_command');
  }

  /** Preserve only the SDK's reviewed NOSCRIPT fallback; sanitize all other errors. */
  function sanitizeResponse(response, batch, path) {
    const batched = path.length === 1 && ['pipeline', 'multi-exec'].includes(path[0]);
    if (batched ? !Array.isArray(response)
      : !response || typeof response !== 'object' || Array.isArray(response)) refuse('invalid_response');
    const replies = batched ? response : [response];
    if (replies.length !== batch.length) refuse('invalid_response');
    const safe = replies.map(
      /** Remove provider diagnostics before the SDK can embed them in exceptions. */
      (reply, index) => {
        if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return refuse('invalid_response');
        if (!reply.error) {
          // The SDK's base64 decoder also maps a missing result to undefined.
          if (!Object.hasOwn(reply, 'result') || reply.result === undefined) return refuse('invalid_response');
          if (batch[index][0] === 'set' && reply.result !== 'OK') return refuse('invalid_response');
          return { result: reply.result };
        }
        if (batch[index][0] === 'evalsha' && /^NOSCRIPT(?:\s|$)/.test(String(reply.error))) {
          return { error: 'NOSCRIPT' };
        }
        failures.add('command_failed');
        return { error: 'Shared Redis integration: command_failed' };
      }
    );
    return batched ? safe : safe[0];
  }

  /**
   * Send one bounded SDK request, removing raw transport failures. An ambiguous
   * response is latched even after deletion: client settlement/EXISTS cannot
   * establish that a timed-out server command will never complete later.
   * timeoutMs may be lowered to the remaining cleanup budget for teardown calls.
   */
  async function dispatch(next, req, batch, timeoutMs = bounds.requestTimeoutMs) {
    try {
      return sanitizeResponse(await next({
        ...req,
        /** Use a fresh function-valued signal so the SDK throws on timeout. */
        signal: () => AbortSignal.timeout(timeoutMs),
      }), batch, req.path);
    } catch {
      failures.add('unsettled_remote_outcome');
      throw safeError('request_failed');
    }
  }

  /** Intercept direct, auto-pipelined and explicit batch requests before dispatch. */
  async function middleware(req, next, selectedTarget) {
    if (!configured) refuse('missing_run_configuration');
    if (state !== 'open') refuse('scope_closed');
    if (!selectedTarget) refuse('target_mismatch');
    const path = req.path || [];
    const batched = path.length === 1 && ['pipeline', 'multi-exec'].includes(path[0]);
    if ((!batched && path.length !== 0) || !Array.isArray(req.body)) refuse('unsupported_request');
    const batch = batched ? req.body : [req.body];
    if (batch.length === 0 || batch.length > bounds.batchCommands) refuse('batch_bound');
    const staged = new Set();
    const stagedSlots = { keys: new Map(), bytes: 0 };
    let minimumBytes = batched ? batch.length + 1 : 0; // Batch brackets and commas.
    const rewritten = batch.map(
      /** Validate into a temporary set; a rejected batch never records or sends keys. */
      (command) => {
        const copy = rewrite(command, staged, stagedSlots);
        minimumBytes += copy.length + 1; // Command brackets and commas.
        for (const argument of copy) {
          if (typeof argument === 'string') minimumBytes += Buffer.byteLength(argument) + 2;
        }
        // Reject large batches before allocating their JSON; escaping and non-string
        // arguments can only increase this lower bound, checked exactly below.
        if (minimumBytes > bounds.bodyBytes || bodyBytes + minimumBytes > bounds.totalBodyBytes) {
          refuse('resource_bound');
        }
        return copy;
      }
    );
    const body = batched ? rewritten : rewritten[0];
    const bytes = Buffer.byteLength(JSON.stringify(body));
    let newBytes = 0;
    let newKeys = 0;
    for (const key of staged) {
      if (!owned.has(key)) { newKeys++; newBytes += Buffer.byteLength(key); }
    }
    if (requests + 1 > bounds.requests || commands + batch.length > bounds.commands
      || owned.size + newKeys > bounds.keys || ownedBytes + newBytes > bounds.ownedKeyBytes
      || bytes > bounds.bodyBytes || bodyBytes + bytes > bounds.totalBodyBytes
      || pending.size >= bounds.concurrentRequests) refuse('resource_bound');
    const now = performance.now();
    if (startedAt !== undefined && now - startedAt >= bounds.durationMs) refuse('time_bound');
    startedAt ??= now;
    requests++;
    commands += batch.length;
    bodyBytes += bytes;
    ownedBytes += newBytes;
    for (const key of staged) owned.add(key);
    for (const [key, slot] of stagedSlots.keys) logicalSlots.set(key, slot);
    logicalOwnedBytes += stagedSlots.bytes;
    cleanupTransport ??= next;
    const operation = dispatch(next, { body, path: batched ? path : [] }, rewritten);
    pending.add(operation);
    try { return await operation; } finally { pending.delete(operation); }
  }

  /** Track public SDK promises, including fluent batch clients, before deferred dispatch. */
  function trackSubmissions(client) {
    return new Proxy(client, {
      /** Observe SDK calls while retaining properties and fluent pipeline chaining. */
      get(target, property, receiver) {
        const value = Reflect.get(target, property);
        if (typeof value !== 'function') return value;
        /** Record settlement without replacing command execution or its returned promise. */
        return (...args) => {
          const result = value.apply(target, args);
          if (['pipeline', 'multi', 'autoPipeline', 'createScript'].includes(property)) return trackSubmissions(result);
          if (result === target) return receiver;
          if (result && typeof result.then === 'function') {
            const operation = Promise.resolve(result);
            submissions.add(operation);
            /** Remove settled calls on either outcome before the caller resumes. */
            const settled = () => { submissions.delete(operation); };
            operation.then(settled,
              /** Latch SDK failures before removal, exempting only sanitized NOSCRIPT fallback. */
              (error) => {
                const noScript = error instanceof Error
                  && /^(?:Command failed: |Command \d+ \[ evalsha \] failed: )?NOSCRIPT$/.test(error.message);
                if (!noScript) failures.add('submission_failed');
                settled();
              }
            );
          }
          return result;
        };
      },
    });
  }

  /**
   * Return a real SDK constructor with test-only middleware and no HTTP retries.
   * Zero retries is explicit: SDK retry:false still makes two attempts in 1.36.2.
   * Every replacement client shares this scope, including clients after resets.
   */
  function wrapRedis(Redis) {
    return class SharedIntegrationRedis extends Redis {
      /** Construct without I/O and install the boundary before exposing the client. */
      constructor(config) {
        super({ ...config, retry: { retries: 0 }, enableTelemetry: false });
        const selectedTarget = config?.url === url && config?.token === token;
        this.use(
          /** Route this client's serialized SDK calls through the suite owner. */
          (req, next) => middleware(req, next, selectedTarget)
        );
        return trackSubmissions(this);
      }
    };
  }

  /** Return counts and static state only; never disclose keys or client configuration. */
  function summary() {
    return { state, requests, commands, ownedKeys: owned.size, bodyBytes, cleanupRequests,
      originalKeyBytes: recovery ? 'not_covered' : 'preserved',
      failures: [...failures] };
  }

  /**
   * Callers must await all submitted SDK calls before cleanup; premature cleanup
   * fails, closes dispatch, and settles tracked work before exact-key DEL/EXISTS.
   * Cleanup has a separate reserve: at most 2*ceil(keys/batchCommands) requests
   * (8 by default). Each JSON body is <= 6*ownedKeyBytes + 14*batchCommands + 1
   * bytes (197057 by default): escaping may expand raw key bytes sixfold, with
   * EXISTS command framing costing at most 14 bytes per key plus one outer byte.
   * Failed deletion does not skip verification or later batches. There is no scan,
   * flush, retry, script-cache mutation or claim of remote settlement after abort.
   */
  async function finishCleanup() {
    state = 'closing';
    if (submissions.size > 0 || pending.size > 0) failures.add('unawaited_submission');
    await Promise.allSettled([...submissions, ...pending]);
    const deadline = performance.now() + bounds.cleanupDurationMs;
    const keys = [...owned];
    for (let offset = 0; offset < keys.length; offset += bounds.batchCommands) {
      const chunk = keys.slice(offset, offset + bounds.batchCommands);
      for (const command of ['del', 'exists']) {
        const batch = chunk.map(
          /** Use recorded physical keys directly; do not namespace them a second time. */
          (key) => [command, key]
        );
        const remainingMs = Math.floor(deadline - performance.now());
        if (remainingMs <= 0) { failures.add('cleanup_time_bound'); continue; }
        try {
          cleanupRequests++;
          const replies = await dispatch(cleanupTransport, { path: ['pipeline'], body: batch }, batch,
            Math.min(bounds.requestTimeoutMs, remainingMs));
          for (const reply of replies) {
            if (reply.error || (command === 'exists' ? reply.result !== 0 : ![0, 1].includes(reply.result))) {
              failures.add('cleanup_unverified');
            }
          }
        } catch { failures.add('cleanup_unverified'); }
      }
    }
    if (performance.now() >= deadline) failures.add('cleanup_time_bound');
    state = 'closed';
    if (failures.size > 0) throw safeError([...failures].join(', '));
    return summary();
  }

  /** Make teardown idempotent; repeated callers share one cleanup and its outcome. */
  function cleanup() {
    cleanupPromise ??= finishCleanup();
    return cleanupPromise;
  }

  return { wrapRedis, cleanup, summary };
}

module.exports = { createSharedRedisIntegration, SHARED_REDIS_LIMITS };
