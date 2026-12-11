const { z } = require('zod');
const { runIntegrationCleanup } = require('./integrationCleanup');
const { boundaryError, parseBoundary, freezePrivate, policyNow } = require('./supabaseIntegrationPolicy');
const { claimSupabaseIntegrationRecovery } = require('./supabaseIntegrationOwnership');
const { assertCleanupChannel } = require('./supabaseIntegrationTransport');

const lookupSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('absent') }).strict(),
  z.object({ outcome: z.literal('present'), observedId: z.string().uuid().nullable() }).strict(),
  z.object({ outcome: z.literal('error') }).strict(),
]);
const cleanupSchema = z.object({ outcome: z.enum(['deleted', 'error']) }).strict();

/**
 * Prepare a single claimed recovery, with no live lookup/storage adapter or settlement capability.
 * ownership must be reconstructed from its complete durable store; cleanup is the branded separate
 * transport channel. adapters[resourceId].lookup/cleanup are PRIVATE synchronous response decoders
 * (bytes, exactDescriptor) with constrained outcomes. They must not perform I/O. The injected transport
 * alone implements exact provider lookup/delete from core-generated descriptors; no list/prefix/SQL
 * adapter is supplied. Writer exclusion and real storage/lookup qualification remain prerequisites
 * for any future live adapter. No boolean assertion can prove remote settlement in this core.
 */
function createSupabaseIntegrationRecovery({ policy, ownership, cleanup, adapters, ...unknown }) {
  policyNow(policy);
  assertCleanupChannel(cleanup, policy);
  if (Object.keys(unknown).length || !adapters || typeof adapters !== 'object') throw boundaryError('invalid_recovery');
  const selected = new Map();
  for (const resource of policy.resources) {
    const adapter = adapters[resource.id];
    if (!adapter || Object.keys(adapter).length !== 2 || typeof adapter.lookup !== 'function'
      || typeof adapter.cleanup !== 'function') throw boundaryError('invalid_recovery');
    selected.set(resource.id, { lookup: adapter.lookup, cleanup: adapter.cleanup });
  }
  if (Object.keys(adapters).length !== selected.size) throw boundaryError('invalid_recovery');
  let pending;

  /** Run dependency-safe cleanup once; the persisted claim also prevents reconstruction from rerunning it. */
  async function execute() {
    const { records, issue } = await claimSupabaseIntegrationRecovery(ownership, policy);
    const report = { scope: 'cleanup_observations_only', attempted: 0, failed: 0,
      unattempted: 0, absentNow: 0, deleted: 0, originalAmbiguous: 0,
      reservationsRetained: records.length, remoteSettlement: 'unproven', failures: [] };
    const failures = new Set();
    const outcomes = new Map();
    const exhaustedSuites = new Set();
    const childrenByParent = new Map();
    let exhausted = false;
    for (const record of records) {
      if (record.state !== 'response_completed') report.originalAmbiguous++;
      if (record.parentId !== null) {
        if (!childrenByParent.has(record.parentId)) childrenByParent.set(record.parentId, []);
        childrenByParent.get(record.parentId).push(record);
      }
    }

    /** Bind a single lookup/delete/verification to exact reviewed selectors and a one-use recovery permit. */
    async function dispatch(record, resource, action, observedId, markDispatched) {
      const operationId = action === 'lookup' ? resource.lookupOperation : resource.cleanupOperation;
      const descriptor = freezePrivate({ container: resource.container, selector: record.selector, observedId });
      let decoded;
      const response = await cleanup.request({ target: policy.target.origin, suiteId: record.suiteId,
        operationId, body: JSON.stringify(descriptor) }, { permit: issue(record, 'cleanup', operationId),
        /** Decode only bounded response bytes; strict schemas reject raw payloads and selector expansion. */
        inspect(bytes) {
          const value = selected.get(resource.id)[action](bytes, descriptor);
          if (value && typeof value.then === 'function') {
            Promise.resolve(value).catch(/** Absorb invalid async decoder failures without publishing payloads. */ () => {});
            throw boundaryError('invalid_response');
          }
          decoded = parseBoundary(action === 'lookup' ? lookupSchema : cleanupSchema, value, 'invalid_response');
        },
      });
      if (response.dispatched) markDispatched();
      if (response.refusalScope === 'suite') exhaustedSuites.add(record.suiteId);
      if (response.refusalScope === 'run' || ['closed', 'cancelled', 'target_mismatch'].includes(response.code)) exhausted = true;
      if (!response.ok || !decoded || decoded.outcome === 'error') throw boundaryError('invalid_recovery');
      if (action === 'lookup' && decoded.outcome === 'present') {
        if (record.selector.type === 'auth_identity') {
          if (!decoded.observedId || (observedId && decoded.observedId.toLowerCase() !== observedId.toLowerCase())) throw boundaryError('invalid_recovery');
        } else if (decoded.observedId !== null) throw boundaryError('invalid_recovery');
      }
      return decoded;
    }

    const steps = [...records].reverse().map(
      /** Parents were validated before children in the journal; reverse order deletes dependents first. */
      (record) => ({ label: 'fixture_cleanup',
        /** Continue independent fixtures after failures, but retain any parent whose child remains unresolved. */
        async cleanup() {
          const blocked = (childrenByParent.get(record.id) || []).some(/** A failed/unattempted dependent prevents its parent's deletion. */
            (child) => outcomes.get(child.id) !== true);
          if (exhausted || exhaustedSuites.has(record.suiteId) || blocked) {
            report.unattempted++;
            outcomes.set(record.id, false);
            failures.add(exhausted || exhaustedSuites.has(record.suiteId) ? 'cleanup_bound' : 'dependency_unresolved');
            return;
          }
          let attempted = false;
          /** Count a fixture once even when lookup, deletion and verification each dispatch. */
          function markDispatched() { attempted = true; }
          try {
            const resource = policy.resources.find(/** Use only the journal's already-validated resource descriptor. */ (r) => r.id === record.resourceId);
            const lookup = await dispatch(record, resource, 'lookup', record.observedId, markDispatched);
            if (lookup.outcome === 'present') {
              await dispatch(record, resource, 'cleanup', lookup.observedId, markDispatched);
              report.deleted++;
              const verification = await dispatch(record, resource, 'lookup', lookup.observedId, markDispatched);
              if (verification.outcome !== 'absent') throw boundaryError('invalid_recovery');
            }
            report.absentNow++;
            outcomes.set(record.id, true);
          } catch {
            if (attempted) report.failed++;
            outcomes.set(record.id, false);
            failures.add(exhausted || exhaustedSuites.has(record.suiteId) ? 'cleanup_bound' : 'cleanup_unverified');
            return { error: boundaryError('invalid_recovery') };
          } finally {
            if (attempted) report.attempted++;
            else report.unattempted++;
          }
        },
      })
    );
    try { await runIntegrationCleanup(steps); } catch { /* All eligible steps ran; expose only the fixed aggregate below. */ }
    report.failures = [...failures];
    return freezePrivate(report);
  }

  return Object.freeze({
    /** Repeated calls share the original result; they never retry provider I/O or consume a second claim. */
    run() {
      if (!pending) pending = execute();
      return pending;
    },
  });
}

module.exports = { createSupabaseIntegrationRecovery };
