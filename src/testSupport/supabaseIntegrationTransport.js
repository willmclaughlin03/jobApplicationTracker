const { z } = require('zod');
const { boundaryError, parseBoundary, policyNow, selectOperation } = require('./supabaseIntegrationPolicy');
const { consumeOwnershipPermit } = require('./supabaseIntegrationOwnership');

const requestSchema = z.object({ target: z.string().max(256), suiteId: z.string().max(64),
  operationId: z.string().max(64), body: z.string() }).strict();
const cleanupChannels = new WeakMap();
// Retain counters and closure by approved journal scope for this offline core's lifetime.
const controlledRuns = new Map();
const MAX_EMPTY_READS = 64;

/** Initialize numeric counters only; no private request, response or provider object is retained here. */
function counters() {
  return { reserved: 0, dispatched: 0, completed: 0, failed: 0, ambiguous: 0,
    requestBytes: 0, responseBytesReserved: 0, responseBytesObserved: 0, active: 0 };
}

/** Cancel/release a stream without waiting indefinitely or leaking a late provider rejection. */
function cancelReader(reader) {
  if (!reader) return;
  try { Promise.resolve(reader.cancel()).catch(/** Discard private cancellation failures. */ () => {}); } catch { /* No raw diagnostics. */ }
  try { reader.releaseLock(); } catch { /* A pending read releases its lock in the task's finally block. */ }
}

/**
 * Create one run controller whose work/cleanup channels share explicit finite reservations.
 * transport is REQUIRED: {target, retries:0, redirect:'error', send(request)}. It must make one
 * request only, honor the exact target/operation/intent, disable SDK retries and redirects,
 * and return {status,redirected:false,body:ReadableStream}. No SDK/network fallback exists.
 * Future reviewed adapters must derive mutation paths/selectors from the private intent,
 * not from unchecked body fields; this library cannot police arbitrary injected code.
 * inspect(bytes) is an optional trusted, synchronous PRIVATE decoder; its return value is
 * discarded. Public results contain only fixed labels/counts. Bytes do not prove billed usage.
 * A validated policy admits one controller; revalidated copies share their approved run's counters
 * and phase closure. The same run scope cannot replace its originally admitted policy contract.
 */
function createSupabaseIntegrationTransport({ policy, transport }) {
  policyNow(policy);
  if (typeof transport?.send !== 'function' || transport.target !== policy.target.origin
    || transport.retries !== 0 || transport.redirect !== 'error') throw boundaryError('invalid_input');
  const scopeKey = JSON.stringify([policy.runId, policy.sourceSha, policy.approvalRevision, policy.target.revision]);
  let run = controlledRuns.get(scopeKey);
  if (!run) {
    const phases = { work: { stats: counters(), active: new Set(), closed: false },
      cleanup: { stats: counters(), active: new Set(), closed: false } };
    const suites = new Map();
    for (const suite of policy.suites) suites.set(suite.id, { work: counters(), cleanup: counters() });
    run = { policy, policies: new WeakSet(), phases, suites };
    controlledRuns.set(scopeKey, run);
  }
  if (run.policies.has(policy) || JSON.stringify(run.policy) !== JSON.stringify(policy)) throw boundaryError('invalid_input');
  run.policies.add(policy);
  const selectedSend = transport.send;
  const send = selectedSend.bind(transport);
  const { phases, suites } = run;

  /** Require the originally selected transport contract immediately before every actual dispatch. */
  function targetMatches() {
    return transport.target === policy.target.origin && transport.send === selectedSend
      && transport.retries === 0 && transport.redirect === 'error';
  }

  /** Stop a phase and cancel all its local tasks; cancellation never establishes remote settlement. */
  function closePhase(phase) {
    const state = phases[phase];
    state.closed = true;
    for (const controller of state.active) controller.abort();
  }

  /** Check counts/body reservations before addition to avoid overflow and competing async admissions. */
  function capacity(stats, quota, bodyBytes) {
    return stats.reserved < quota.requests && stats.active < quota.concurrency
      && bodyBytes <= quota.requestBytes - stats.requestBytes
      && policy.perRequest.responseBytes <= quota.responseBytes - stats.responseBytesReserved;
  }

  /** Project counters only; suite IDs, targets, identities and raw errors are deliberately absent. */
  function summary() {
    return { work: { ...phases.work.stats, closed: phases.work.closed },
      cleanup: { ...phases.cleanup.stats, closed: phases.cleanup.closed } };
  }

  /**
   * Admit synchronously, then bound persistence-independent dispatch and streamed consumption.
   * No admitted capacity is refunded, including unused response reservation and pre-send aborts.
   * An HTTP response is distinguished from remote settlement; every dispatched result remains unsettled.
   */
  async function request(phase, input, options = {}) {
    const state = phases[phase];
    let admitted = false;
    let dispatched = false;
    let responseCompleted = false;
    let observedBytes = 0;
    let bodyBytes = 0;
    let failure = 'transport_failed';
    let refusalScope = null;
    let requestDeadline;
    let authorizationDeadline;
    let timer;
    let reader;
    let onExternalAbort;
    let onLocalAbort;
    let suiteStats;
    let externalSignal;
    let finished = false;
    const controller = new AbortController();

    /** Throw only static local failures; the provider's exception never supplies diagnostics. */
    function fail(code, scope = null) { failure = code; refusalScope = scope; throw boundaryError(code); }

    /** Classify the first elapsed bound; only authorization expiry can exhaust a suite's window. */
    function deadlineFailure() {
      const code = requestDeadline < authorizationDeadline ? 'timeout' : 'expired';
      return { code, scope: code === 'expired' ? (authorizationDeadline === policy.deadlineAt ? 'run' : 'suite') : null };
    }

    /** Check time/target/cancellation at each async boundary so late promises cannot revive work. */
    function check(afterDisposal = false) {
      if (externalSignal?.aborted || failure === 'cancelled' || (!afterDisposal && (finished || controller.signal.aborted))) {
        fail(['timeout', 'expired'].includes(failure) ? failure : 'cancelled', refusalScope);
      }
      if (!targetMatches()) fail('target_mismatch', 'run');
      let now;
      try { now = policyNow(policy); } catch (error) {
        fail(error.code === 'expired' ? deadlineFailure().code : 'expired', 'run');
      }
      if (now >= Math.min(requestDeadline, authorizationDeadline)) {
        const { code, scope } = deadlineFailure();
        fail(code, scope);
      }
      return now;
    }

    /** Emit only bounded counters and fixed state labels, never a raw request or response. */
    function result(ok, code) {
      return { ok, code, refusalScope, admitted, dispatched, responseCompleted,
        remoteOutcome: dispatched ? 'unsettled' : 'not_dispatched',
        requestBytes: admitted ? bodyBytes : 0, responseBytes: observedBytes };
    }

    /** Dispose synchronously once before committing success; own aborts stop late tasks without becoming caller cancellation. */
    function dispose() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (onExternalAbort) {
        try { externalSignal?.removeEventListener('abort', onExternalAbort); } catch { /* Continue local cleanup without exposing signal errors. */ }
      }
      if (onLocalAbort) controller.signal.removeEventListener('abort', onLocalAbort);
      controller.abort();
      cancelReader(reader);
      state.active.delete(controller);
      if (admitted) {
        for (const stats of [state.stats, suiteStats]) {
          stats.active--;
          stats.responseBytesObserved += observedBytes;
          if (responseCompleted) stats.completed++;
          if (dispatched && !responseCompleted) stats.ambiguous++;
        }
      }
    }

    try {
      if (state.closed) fail('closed', 'run');
      let parsed;
      let selected;
      try {
        parsed = parseBoundary(requestSchema, input);
        selected = selectOperation(policy, parsed.suiteId, parsed.operationId, phase);
      } catch (error) {
        if (error.code === 'expired') {
          try { policyNow(policy); } catch { fail('expired', 'run'); }
          fail('expired', 'suite');
        }
        fail(error.code || 'invalid_input');
      }
      if (parsed.target !== policy.target.origin || !targetMatches()) fail('target_mismatch', 'run');
      if (!options || Object.keys(options).some(
        /** Reject undocumented options such as retries, redirect overrides or settlement assertions. */
        (key) => !['signal', 'permit', 'inspect'].includes(key)
      )) fail('invalid_input');
      const { signal, permit, inspect } = options;
      if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) fail('invalid_input');
      externalSignal = signal;
      if (inspect !== undefined && typeof inspect !== 'function') fail('invalid_input');
      if (signal?.aborted) fail('cancelled');
      bodyBytes = Buffer.byteLength(parsed.body);
      if (bodyBytes > policy.perRequest.requestBytes) fail('resource_bound', 'suite');
      suiteStats = suites.get(parsed.suiteId)[phase];
      if (!capacity(suiteStats, selected.suite.budgets[phase], bodyBytes)) fail('resource_bound', 'suite');
      if (!capacity(state.stats, policy.budgets[phase], bodyBytes)) fail('resource_bound', 'run');
      for (const stats of [state.stats, suiteStats]) {
        stats.reserved++;
        stats.requestBytes += bodyBytes;
        stats.responseBytesReserved += policy.perRequest.responseBytes;
        stats.active++;
      }
      admitted = true;
      state.active.add(controller);
      authorizationDeadline = selected.deadline;
      requestDeadline = selected.now + policy.perRequest.timeoutMs;
      const deadline = Math.min(authorizationDeadline, requestDeadline);
      const interrupted = new Promise(/** Enforce a local deadline even when the injected send/read ignores abort. */ (_, reject) => {
        /** Abort listeners reject only statically and do not copy an external signal's reason. */
        onLocalAbort = () => reject(boundaryError(['timeout', 'expired'].includes(failure) ? failure : 'cancelled'));
      });
      // Setup may throw before the race is installed; always handle any cancellation rejection.
      interrupted.catch(/** Discard static cancellation after failed setup; no send task exists yet. */ () => {});
      /** Propagate external cancellation without retaining its potentially private reason. */
      onExternalAbort = () => { failure = 'cancelled'; controller.abort(); };
      controller.signal.addEventListener('abort', onLocalAbort, { once: true });
      signal?.addEventListener('abort', onExternalAbort, { once: true });
      const setupNow = check();
      timer = setTimeout(/** Expiry covers headers AND complete response-body consumption. */ () => {
        const { code, scope } = deadlineFailure();
        failure = code; refusalScope = scope; controller.abort();
      }, Math.max(0, deadline - setupNow));
      if (signal?.aborted) onExternalAbort();
      const task = Promise.resolve().then(
        /** One dispatch only; all late results are handled by the race and cannot schedule retries. */
        async () => {
          check();
          let intent = null;
          if (selected.operation.action === 'mutate' || phase === 'cleanup') {
            try { intent = consumeOwnershipPermit(permit, policy, parsed.suiteId, parsed.operationId, phase); }
            catch { fail('invalid_ownership'); }
          }
          check();
          dispatched = true;
          state.stats.dispatched++;
          suiteStats.dispatched++;
          const response = await send({ target: policy.target.origin, operation: selected.operation,
            suiteId: parsed.suiteId, intent, body: parsed.body, signal: controller.signal,
            retries: 0, redirect: 'error' });
          // A late header response must have its body cancelled even after the public call returned.
          if (response?.body?.getReader) reader = response.body.getReader();
          try {
            check();
            if (response?.redirected !== false || (response.status >= 300 && response.status < 400)) fail('redirect');
            if (!Number.isInteger(response?.status) || response.status < 100 || response.status > 599 || !reader) fail('invalid_response');
            const chunks = [];
            let emptyReads = 0;
            while (true) {
              const chunk = await reader.read();
              check();
              if (!chunk || typeof chunk.done !== 'boolean') fail('invalid_response');
              if (chunk.done) break;
              if (!(chunk.value instanceof Uint8Array)) fail('invalid_response');
              if (chunk.value.byteLength === 0) {
                if (++emptyReads >= MAX_EMPTY_READS) fail('response_bound');
                continue;
              }
              emptyReads = 0;
              if (chunk.value.byteLength > policy.perRequest.responseBytes - observedBytes) fail('response_bound');
              observedBytes += chunk.value.byteLength;
              if (inspect) chunks.push(Buffer.from(chunk.value));
            }
            responseCompleted = true;
            if (response.status < 200 || response.status >= 300) fail('transport_failed');
            if (inspect) {
              const decoded = inspect(Buffer.concat(chunks));
              // Async/private decoders must not outlive this deadline or leak late rejections.
              if (decoded && typeof decoded.then === 'function') {
                Promise.resolve(decoded).catch(/** Consume an invalid async decoder's eventual failure. */ () => {});
                fail('invalid_response');
              }
            }
            check();
            return result(true, 'response_completed');
          } finally { cancelReader(reader); }
        }
      );
      const completed = await Promise.race([task, interrupted]);
      check();
      dispose();
      check(true);
      return completed;
    } catch {
      if (phase === 'work' || refusalScope === 'run' || ['cancelled', 'target_mismatch'].includes(failure)) closePhase(phase);
      if (admitted) { state.stats.failed++; suiteStats.failed++; }
      return result(false, failure);
    } finally { dispose(); }
  }

  const work = Object.freeze({
    /** Execute approved ordinary work using only its phase reservation. */
    request(input, options) { return request('work', input, options); },
  });
  const cleanup = Object.freeze({
    /** Execute approved recovery using its independent reservation and claimed ownership permits. */
    request(input, options) { return request('cleanup', input, options); },
  });
  cleanupChannels.set(cleanup, policy);
  return Object.freeze({ work, cleanup, summary });
}

/** Require the cleanup capability from a validated controller, not a caller-supplied lookalike. */
function assertCleanupChannel(channel, policy) {
  if (cleanupChannels.get(channel) !== policy) throw boundaryError('invalid_recovery');
}

module.exports = { createSupabaseIntegrationTransport, assertCleanupChannel };
