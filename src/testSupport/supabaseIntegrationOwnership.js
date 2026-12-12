const { z } = require('zod');
const { boundaryError, parseBoundary, freezePrivate, policyNow, selectOperation } = require('./supabaseIntegrationPolicy');

const revision = z.string().regex(/^[a-f0-9]{32}$/);
const id = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_-]*$/);
const uuid = z.string().uuid();
const selectorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth_identity'), identity: z.string().email().max(254).regex(/^[^*%\\\s]+$/) }).strict(),
  z.object({ type: z.literal('owner'), ownerId: uuid }).strict(),
  z.object({ type: z.literal('receipt'), receiptId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/) }).strict(),
  z.object({ type: z.literal('date'), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reservationRevision: revision }).strict(),
  z.object({ type: z.literal('catalog'), name: z.string().max(96).regex(/^[a-z][a-z0-9_]*$/),
    expectation: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);
const intentSchema = z.object({ id: revision, suiteId: id, operationId: id, resourceId: id,
  selector: selectorSchema, parentId: revision.nullable() }).strict();
const recordSchema = intentSchema.extend({ state: z.enum(['may_dispatch', 'response_completed', 'ambiguous']),
  observedId: uuid.nullable() }).strict();
const outcomeSchema = z.object({ state: z.enum(['response_completed', 'ambiguous']), observedId: uuid.nullable() }).strict();
const owners = new WeakMap();
const permits = new WeakMap();
// Retain work fences by journal scope even when a proven non-writing conflict releases a recovery claim.
// These fence unused local permits only; they cannot settle dispatched work or exclude live writers.
const workFences = new Set();
const recoveryClaims = new Set();

/** Create the private store scope; attribution is matched exactly on every load and CAS. */
function storeScope(policy) {
  return { runId: policy.runId, sourceSha: policy.sourceSha, approvalRevision: policy.approvalRevision,
    targetRevision: policy.target.revision };
}

/** Validate a complete private snapshot, never treating a truncated journal as empty. */
function validateSnapshot(policy, input) {
  const schema = z.object({ complete: z.literal(true), scope: z.object({
    runId: revision, sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
    approvalRevision: revision, targetRevision: revision }).strict(),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
  recoveryClaimed: z.boolean(), records: z.array(recordSchema).max(policy.ownership.maxRecords) }).strict();
  const snapshot = parseBoundary(schema, input, 'invalid_ownership');
  const outcomeCount = snapshot.records.filter(
    /** Each completed metadata transition consumes exactly one additional journal revision. */
    (record) => record.state !== 'may_dispatch'
  ).length;
  if (JSON.stringify(snapshot.scope) !== JSON.stringify(storeScope(policy))
    || snapshot.revision !== snapshot.records.length + outcomeCount + Number(snapshot.recoveryClaimed)
    || Buffer.byteLength(JSON.stringify(snapshot)) > policy.ownership.maxBytes) throw boundaryError('invalid_ownership');
  const seenIds = new Map();
  const selectors = new Set();
  const dateReservations = new Set();
  const authIds = new Set();
  for (const record of snapshot.records) {
    const resource = policy.resources.find(/** Resolve a reviewed descriptor without executing journal data. */ (r) => r.id === record.resourceId);
    const operation = policy.operations.find(/** Resolve this record's original work operation. */ (o) => o.id === record.operationId);
    const suite = policy.suites.find(/** Require exact suite attribution on restored records too. */ (s) => s.id === record.suiteId);
    if (!resource || resource.selectorType !== record.selector.type || !operation || !suite
      || operation.phase !== 'work' || operation.action !== 'mutate' || operation.resourceId !== resource.id
      || !suite.operations.includes(operation.id) || seenIds.has(record.id)) throw boundaryError('invalid_ownership');
    const parent = record.parentId === null ? null : seenIds.get(record.parentId);
    if (record.parentId !== null && !parent) throw boundaryError('ownership_conflict');
    if (record.selector.type === 'owner' && (!parent || parent.selector.type !== 'auth_identity'
      || parent.observedId?.toLowerCase() !== record.selector.ownerId.toLowerCase())) throw boundaryError('ownership_conflict');
    if (record.selector.type === 'auth_identity' && record.parentId !== null) throw boundaryError('ownership_conflict');
    if (record.selector.type === 'auth_identity'
      && record.selector.identity !== record.selector.identity.toLowerCase()) throw boundaryError('invalid_ownership');
    if (record.observedId !== null && record.selector.type !== 'auth_identity') throw boundaryError('invalid_ownership');
    if (record.observedId !== null) {
      if (authIds.has(record.observedId.toLowerCase())) throw boundaryError('ownership_conflict');
      authIds.add(record.observedId.toLowerCase());
    }
    if (record.state === 'may_dispatch' && record.observedId !== null) throw boundaryError('invalid_ownership');
    if (record.selector.type === 'catalog' && (record.selector.name !== resource.catalogName
      || record.selector.expectation !== resource.expectation)) throw boundaryError('invalid_ownership');
    if (record.selector.type === 'date') {
      const date = new Date(`${record.selector.date}T00:00:00.000Z`);
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== record.selector.date
        || dateReservations.has(record.selector.reservationRevision)) throw boundaryError('ownership_conflict');
      dateReservations.add(record.selector.reservationRevision);
    }
    // Reservation revision is date evidence; UUID spelling cannot create a second physical owner selector.
    const physicalSelector = record.selector.type === 'date' ? record.selector.date
      : record.selector.type === 'owner' ? { ...record.selector, ownerId: record.selector.ownerId.toLowerCase() } : record.selector;
    const key = JSON.stringify([resource.container, resource.selectorType, physicalSelector]);
    if (selectors.has(key)) throw boundaryError('ownership_conflict');
    selectors.add(key);
    seenIds.set(record.id, record);
  }
  return freezePrivate(snapshot);
}

/**
 * Bound injected store I/O and handle late completion without claiming it was cancelled remotely.
 * A timed-out CAS may have committed: the controller is poisoned and restart must reload.
 */
async function storeCall(policy, deadline, action, validate) {
  const now = policyNow(policy);
  const effectiveDeadline = Math.min(deadline, now + policy.perRequest.timeoutMs);
  const remaining = effectiveDeadline - now;
  if (remaining <= 0) throw boundaryError('expired');
  let timer;
  let finished = false;
  try {
    const timeout = new Promise(/** Keep stalled durable acknowledgement bounded locally. */ (_, reject) => {
      timer = setTimeout(/** Reject statically; no provider error is retained. */ () => reject(boundaryError('store_failed')),
        remaining);
    });
    const task = Promise.resolve().then(
      /** Recheck expiry immediately before store dispatch, including time spent queued in microtasks. */
      () => {
        if (finished || policyNow(policy) >= effectiveDeadline) throw boundaryError('expired');
        return action();
      }
    );
    const result = await Promise.race([task, timeout]);
    if (policyNow(policy) >= effectiveDeadline) throw boundaryError('expired');
    if (validate) validate(result);
    if (policyNow(policy) >= effectiveDeadline) throw boundaryError('expired');
    return { value: result, deadline: effectiveDeadline };
  } catch { throw boundaryError('store_failed'); }
  finally { finished = true; clearTimeout(timer); }
}

/**
 * Load an injected durable store with complete scope-bound snapshots and atomic compareAndSwap.
 * load({scope,maxRecords,maxBytes}) returns {complete,scope,revision,recoveryClaimed,records}.
 * compareAndSwap({scope,expectedRevision,snapshot}) MUST atomically persist the entire validated
 * snapshot, enforce exclusive scope ownership, and ACK {acknowledged:true,revision}. No adapter
 * is implemented here; mocks cannot qualify durability, access control, or cross-run exclusivity.
 * Reservations and successful/ambiguous recovery claims are never released. Only a validated,
 * timely ACK {acknowledged:false,revision} proves a non-writing conflict and releases the claim.
 * Work remains fenced after any recovery attempt. A restarted controller cannot mint a
 * dispatch permit for an existing record, including the persisted-before-send crash window.
 */
async function createSupabaseIntegrationOwnership({ policy, store }) {
  policyNow(policy);
  if (typeof store?.load !== 'function' || typeof store?.compareAndSwap !== 'function') throw boundaryError('invalid_ownership');
  const load = store.load.bind(store);
  const compareAndSwap = store.compareAndSwap.bind(store);
  const scope = freezePrivate(storeScope(policy));
  const scopeKey = JSON.stringify(scope);
  let snapshot = validateSnapshot(policy, (await storeCall(policy, policy.deadlineAt,
    /** Request one complete bounded journal; pagination/truncation must fail in the adapter. */
    () => load({ scope, maxRecords: policy.ownership.maxRecords, maxBytes: policy.ownership.maxBytes })
  )).value);
  if (snapshot.recoveryClaimed) { workFences.add(scopeKey); recoveryClaims.add(scopeKey); }
  const state = { poisoned: false, busy: false, scopeKey, policy };

  /** Preserve the original CAS deadline through publication and permit issuance; late persisted writes require reload. */
  function checkAcknowledgement(deadline) {
    try { if (policyNow(policy) >= deadline) throw boundaryError('store_failed'); }
    catch { state.poisoned = true; throw boundaryError('store_failed'); }
  }

  /** Persist a new immutable revision; failed/ambiguous acknowledgements permanently stop this controller. */
  async function commit(next, deadline) {
    if (state.poisoned) throw boundaryError('store_failed');
    if (state.busy) throw boundaryError('store_busy');
    const updated = validateSnapshot(policy, { ...next, revision: snapshot.revision + 1 });
    state.busy = true;
    try {
      let ack;
      const acknowledged = await storeCall(policy, deadline,
        /** CAS prevents competing restored controllers from both acknowledging the same revision. */
        () => compareAndSwap({ scope, expectedRevision: snapshot.revision, snapshot: updated }),
        /** Validate the complete ACK while the original store-call deadline still applies. */
        (value) => { ack = parseBoundary(z.discriminatedUnion('acknowledged', [
          z.object({ acknowledged: z.literal(true), revision: z.literal(updated.revision) }).strict(),
          z.object({ acknowledged: z.literal(false),
            revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1) }).strict(),
        ]), value, 'store_failed'); }
      );
      checkAcknowledgement(acknowledged.deadline);
      if (!ack.acknowledged) {
        // A timely, validated conflict did not persist recovery; keep the work fence and poison this stale controller.
        if (updated.recoveryClaimed && !snapshot.recoveryClaimed) recoveryClaims.delete(scopeKey);
        throw boundaryError('store_failed');
      }
      snapshot = updated;
      return acknowledged.deadline;
    } catch { state.poisoned = true; throw boundaryError('store_failed'); }
    finally { state.busy = false; }
  }

  /** Issue an opaque, single-use permit only after durable acknowledgement, never from restored records. */
  function issue(record, phase, operationId) {
    const canonical = snapshot.records.find(/** Issue permits only for records in this acknowledged snapshot. */ (r) => r === record);
    if (!canonical || state.poisoned || state.busy) throw boundaryError('invalid_ownership');
    const resource = policy.resources.find(/** Bind recovery operations to this record's resource allowlist. */ (r) => r.id === record.resourceId);
    if (phase === 'work') {
      if (workFences.has(scopeKey) || operationId !== record.operationId || record.state !== 'may_dispatch') {
        throw boundaryError('invalid_ownership');
      }
    } else if (phase !== 'cleanup' || !snapshot.recoveryClaimed
      || ![resource.lookupOperation, resource.cleanupOperation].includes(operationId)) {
      throw boundaryError('invalid_ownership');
    }
    const permit = Object.freeze({});
    permits.set(permit, { state, record, phase, operationId, used: false });
    return permit;
  }

  /** Persist exact fixture intent before any mutation; conflicting or consumed selectors cannot be reused. */
  async function reserve(input) {
    if (workFences.has(scopeKey)) throw boundaryError('reservation_consumed');
    const intent = parseBoundary(intentSchema, input, 'invalid_ownership');
    const { deadline, operation } = selectOperation(policy, intent.suiteId, intent.operationId, 'work');
    const resource = policy.resources.find(/** Use the approved operation's exact recovery container. */ (r) => r.id === operation.resourceId);
    // Every Auth UUID has the same serialized size; reserve space for lookup resolution before it is known.
    const observedId = intent.selector.type === 'auth_identity' ? '00000000-0000-4000-8000-000000000000' : null;
    const descriptor = { container: resource.container, selector: intent.selector, observedId };
    if (Buffer.byteLength(JSON.stringify(descriptor)) > policy.perRequest.requestBytes) throw boundaryError('resource_bound');
    const record = { ...intent, state: 'may_dispatch', observedId: null };
    const acknowledgedDeadline = await commit({ ...snapshot, records: [...snapshot.records, record] }, deadline);
    checkAcknowledgement(acknowledgedDeadline);
    return issue(snapshot.records[snapshot.records.length - 1], 'work', intent.operationId);
  }

  /** Persist only constrained outcome metadata; no credentials, bodies, error objects, or settlement flag. */
  async function recordOutcome(permit, input) {
    const entry = permits.get(permit);
    if (!entry || entry.state !== state || !entry.used || entry.phase !== 'work'
      || workFences.has(scopeKey)) throw boundaryError('invalid_ownership');
    const outcome = parseBoundary(outcomeSchema, input, 'invalid_ownership');
    const existing = snapshot.records.find(/** Resolve the exact original reservation. */ (r) => r.id === entry.record.id);
    if (existing.state !== 'may_dispatch') throw boundaryError('reservation_consumed');
    await commit({ ...snapshot, records: snapshot.records.map(
      /** Update metadata only; selectors and ownership never expand after acknowledgement. */
      (r) => r.id === existing.id ? { ...r, ...outcome } : r
    ) }, policy.deadlineAt);
  }

  /** Count retained reservations without exposing private identities or claiming remote settlement. */
  function summary() {
    return { records: snapshot.records.length, reservationsRetained: snapshot.records.length,
      recoveryClaimed: snapshot.recoveryClaimed, available: !state.poisoned && !state.busy };
  }

  /** Atomically consume the one recovery attempt; partial cleanup cannot silently schedule a rerun. */
  async function claimRecovery() {
    if (recoveryClaims.has(scopeKey)) throw boundaryError('reservation_consumed');
    // Fence local work before CAS: even an ambiguous claim may already have persisted.
    workFences.add(scopeKey);
    recoveryClaims.add(scopeKey);
    await commit({ ...snapshot, recoveryClaimed: true }, policy.deadlineAt);
    return { records: snapshot.records, issue };
  }

  const controller = Object.freeze({ reserve, recordOutcome, summary });
  owners.set(controller, { policy, state, claimRecovery });
  return controller;
}

/** Internal dispatch boundary: consume a branded permit and return its private exact intent to the adapter. */
function consumeOwnershipPermit(permit, policy, suiteId, operationId, phase) {
  const entry = permits.get(permit);
  if (!entry || entry.state.policy !== policy || entry.state.poisoned || entry.state.busy
    || (phase === 'work' && workFences.has(entry.state.scopeKey))
    || entry.phase !== phase || entry.operationId !== operationId || entry.record.suiteId !== suiteId) {
    throw boundaryError('invalid_ownership');
  }
  if (entry.used) throw boundaryError('reservation_consumed');
  selectOperation(policy, suiteId, operationId, phase);
  entry.used = true;
  return entry.record;
}

/** Internal recovery entry point; accept only a fully validated restored store controller for this policy. */
async function claimSupabaseIntegrationRecovery(controller, policy) {
  policyNow(policy);
  const entry = owners.get(controller);
  if (!entry || entry.policy !== policy || entry.state.poisoned || entry.state.busy) throw boundaryError('invalid_recovery');
  return entry.claimRecovery();
}

module.exports = { createSupabaseIntegrationOwnership, consumeOwnershipPermit, claimSupabaseIntegrationRecovery };
