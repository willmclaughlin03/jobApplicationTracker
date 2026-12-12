const { z } = require('zod');

const id = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_-]*$/);
const revision = z.string().regex(/^[a-f0-9]{32}$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = integer.min(1);
const quotaSchema = z.object({ requests: positive, requestBytes: positive,
  responseBytes: positive, concurrency: positive }).strict();
const selectorTypes = ['auth_identity', 'owner', 'receipt', 'date', 'catalog'];
const resourceSchema = z.object({ id, selectorType: z.enum(selectorTypes),
  container: z.string().max(96).regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/),
  lookupOperation: id, cleanupOperation: id,
  catalogName: z.string().max(96).regex(/^[a-z][a-z0-9_]*$/).nullable(),
  expectation: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict();
const policySchema = z.object({ version: z.literal(1),
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/), runId: revision, approvalRevision: revision,
  target: z.object({ origin: z.string().max(256), revision }).strict(),
  approvedAt: integer, startedAt: integer, workDeadlineAt: positive,
  deadlineAt: positive, expiresAt: positive,
  perRequest: z.object({ timeoutMs: positive.max(2147483647),
    requestBytes: positive, responseBytes: positive }).strict(),
  budgets: z.object({ total: quotaSchema, work: quotaSchema, cleanup: quotaSchema }).strict(),
  suites: z.array(z.object({ id, workDeadlineAt: positive, deadlineAt: positive,
    operations: z.array(id).min(1).max(128),
    budgets: z.object({ work: quotaSchema, cleanup: quotaSchema }).strict() }).strict()).min(1).max(64),
  operations: z.array(z.object({ id, phase: z.enum(['work', 'cleanup']),
    action: z.enum(['read', 'mutate']), resourceId: id }).strict()).min(1).max(128),
  resources: z.array(resourceSchema).min(1).max(128),
  ownership: z.object({ maxRecords: positive.max(10000), maxBytes: positive,
    selectorTypes: z.array(z.enum(selectorTypes)).min(1).max(5) }).strict(),
}).strict();
const policies = new WeakMap();
const codes = new Set(['invalid_policy', 'invalid_input', 'invalid_clock', 'expired',
  'invalid_operation', 'target_mismatch', 'resource_bound', 'closed', 'cancelled',
  'timeout', 'transport_failed', 'invalid_response', 'response_bound', 'redirect',
  'invalid_ownership', 'ownership_conflict', 'store_failed', 'store_busy',
  'reservation_consumed', 'invalid_recovery']);

/** Produce fixed diagnostics; never retain input, provider exceptions, or Zod issues. */
function boundaryError(code) {
  const safeCode = codes.has(code) ? code : 'invalid_input';
  const error = new Error(`Supabase integration boundary: ${safeCode}`);
  error.code = safeCode;
  return error;
}

/** Parse a strict schema and erase validation details that could include private values. */
function parseBoundary(schema, value, code = 'invalid_input') {
  try {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
  } catch { /* Accessors and malformed objects also fail with static diagnostics. */ }
  throw boundaryError(code);
}

/** Freeze parsed policy/journal copies so callers cannot widen an admitted contract. */
function freezePrivate(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezePrivate(child);
    Object.freeze(value);
  }
  return value;
}

/** Reject repeated identifiers; duplicates would make operation or ownership selection ambiguous. */
function unique(values) { return new Set(values).size === values.length; }

/** Require safe reserve arithmetic without overflowing JavaScript integer counters. */
function fits(total, parts) {
  for (const key of Object.keys(total)) {
    let remaining = total[key];
    for (const part of parts) {
      if (part[key] > remaining) return false;
      remaining -= part[key];
    }
  }
  return true;
}

/**
 * Validate an explicitly approved, PRIVATE policy with an injected epoch-ms clock.
 * No environment, defaults, provider calls or resource-headroom claims are supplied.
 * Payload bytes bound application-observed bodies, not billed egress or DB storage.
 * The returned frozen object is private configuration, never a public receipt.
 */
function validateSupabaseIntegrationPolicy(input, clock) {
  const policy = parseBoundary(policySchema, input, 'invalid_policy');
  let valid = typeof clock === 'function';
  try {
    const url = new URL(policy.target.origin);
    valid &&= url.protocol === 'https:' && !url.username && !url.password
      && !url.port && url.origin === policy.target.origin;
  } catch { valid = false; }
  valid &&= policy.approvedAt <= policy.startedAt && policy.startedAt < policy.workDeadlineAt
    && policy.workDeadlineAt < policy.deadlineAt && policy.deadlineAt <= policy.expiresAt
    && fits(policy.budgets.total, [policy.budgets.work, policy.budgets.cleanup])
    && unique(policy.suites.map(/** Extract static suite identity for duplicate validation. */ (s) => s.id))
    && unique(policy.operations.map(/** Extract operation identity for duplicate validation. */ (o) => o.id))
    && unique(policy.resources.map(/** Extract resource identity for duplicate validation. */ (r) => r.id))
    && unique(policy.ownership.selectorTypes);
  for (const phase of ['work', 'cleanup']) {
    valid &&= fits(policy.budgets[phase], policy.suites.map(
      /** Each suite consumes a dedicated slice of its phase's reservation. */ (s) => s.budgets[phase]
    ));
  }
  for (const suite of policy.suites) {
    valid &&= policy.startedAt < suite.workDeadlineAt && suite.workDeadlineAt <= policy.workDeadlineAt
      && suite.workDeadlineAt < suite.deadlineAt && suite.deadlineAt <= policy.deadlineAt
      && policy.perRequest.timeoutMs <= suite.workDeadlineAt - policy.startedAt
      && policy.perRequest.timeoutMs <= suite.deadlineAt - suite.workDeadlineAt
      && unique(suite.operations);
    for (const phase of ['work', 'cleanup']) {
      valid &&= policy.perRequest.requestBytes <= suite.budgets[phase].requestBytes
        && policy.perRequest.responseBytes <= suite.budgets[phase].responseBytes;
    }
    for (const operationId of suite.operations) {
      valid &&= policy.operations.some(/** Check that every suite entry is approved. */ (o) => o.id === operationId);
      const operation = policy.operations.find(/** Locate this suite entry to check its recovery coverage. */ (o) => o.id === operationId);
      if (operation?.phase === 'work' && operation.action === 'mutate') {
        const resource = policy.resources.find(/** Require cleanup for every resource this suite may mutate. */ (r) => r.id === operation.resourceId);
        valid &&= !!resource && suite.operations.includes(resource.lookupOperation)
          && suite.operations.includes(resource.cleanupOperation);
      }
    }
  }
  for (const resource of policy.resources) {
    valid &&= policy.ownership.selectorTypes.includes(resource.selectorType)
      && (resource.selectorType === 'catalog'
        ? resource.catalogName !== null && resource.expectation !== null
        : resource.catalogName === null && resource.expectation === null);
    for (const [operationId, action] of [[resource.lookupOperation, 'read'], [resource.cleanupOperation, 'mutate']]) {
      valid &&= policy.operations.some(
        /** Bind lookup/deletion to reviewed cleanup operations for this exact resource. */
        (o) => o.id === operationId && o.resourceId === resource.id && o.phase === 'cleanup' && o.action === action
      );
    }
  }
  for (const operation of policy.operations) {
    valid &&= policy.resources.some(/** Require an allowlisted descriptor, never arbitrary SQL. */ (r) => r.id === operation.resourceId);
  }
  if (!valid) throw boundaryError('invalid_policy');
  freezePrivate(policy);
  policies.set(policy, { clock, previous: policy.startedAt });
  policyNow(policy);
  return policy;
}

/** Read the pinned clock; reject rollback, invalid clocks, and expired approval before I/O. */
function policyNow(policy) {
  const state = policies.get(policy);
  if (!state) throw boundaryError('invalid_policy');
  let now;
  try { now = state.clock(); } catch { throw boundaryError('invalid_clock'); }
  if (!Number.isSafeInteger(now) || now < state.previous) throw boundaryError('invalid_clock');
  state.previous = now;
  if (now < policy.startedAt || now >= policy.expiresAt || now >= policy.deadlineAt) throw boundaryError('expired');
  return now;
}

/** Resolve an exact approved suite/operation and its absolute phase deadline. */
function selectOperation(policy, suiteId, operationId, phase) {
  const now = policyNow(policy);
  const suite = policy.suites.find(/** Match only the approved suite identifier. */ (s) => s.id === suiteId);
  const operation = policy.operations.find(/** Match only the approved operation identifier. */ (o) => o.id === operationId);
  if (!suite || !operation || operation.phase !== phase || !suite.operations.includes(operationId)) {
    throw boundaryError('invalid_operation');
  }
  const deadline = phase === 'work' ? suite.workDeadlineAt : suite.deadlineAt;
  if (now >= deadline) throw boundaryError('expired');
  return { suite, operation, deadline, now };
}

module.exports = { validateSupabaseIntegrationPolicy, boundaryError, parseBoundary,
  freezePrivate, policyNow, selectOperation };
