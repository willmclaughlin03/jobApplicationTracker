const { performance } = require('node:perf_hooks');
const { z } = require('zod');
const { createSharedRedisRecovery, SHARED_REDIS_RECOVERY_SUITES } = require('./sharedRedisRecovery');

const REPOSITORY = 'willmclaughlin03/jobApplicationTracker';
const WRITER_WORKFLOW = '.github/workflows/integration.yml';
const RECOVERY_WORKFLOW = '.github/workflows/redis-recovery.yml';
const NAMESPACE_VERSION = 'recovery-v1';
const LIMITS = Object.freeze({ metadataRequests: 24, metadataBytes: 524288,
  metadataTimeoutMs: 5000, metadataDurationMs: 120000, artifactBytes: 16384,
  receiptBytes: 4096, redisResponseBytes: 8192, retentionDays: 7 });
const decimal = z.string().max(20).regex(/^[1-9]\d*$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{32}$/);
const timestamp = z.string().datetime();
const policySchema = z.object({
  schemaVersion: z.literal(1), policyId: revision, targetRevision: revision,
  writerSourceSha: sha, recoverySourceSha: sha,
  approvedAt: timestamp, expiresAt: timestamp,
  decisionOwner: z.literal('Will McLaughlin'), operator: z.literal('willmclaughlin03'),
  cleanupOwner: z.literal('Will McLaughlin'), prerequisitesReviewed: z.literal(true),
  targetHistoryVerified: z.literal(true), logRetentionDays: z.number().int().min(1).max(90),
  expectedRedisUrl: z.string().max(512), expectedRedisToken: z.string().min(1).max(4096),
}).strict();
const identitySchema = z.object({ repository: z.literal(REPOSITORY), workflow: z.literal(WRITER_WORKFLOW),
  sourceSha: sha, runId: decimal, attempt: decimal, namespaceVersion: z.literal(NAMESPACE_VERSION),
  contractSha256: digest, policyId: revision, targetRevision: revision }).strict();
const startSchema = identitySchema.extend({ schemaVersion: z.literal(1), kind: z.literal('writer_start'),
  createdAt: timestamp, suites: z.tuple([z.literal('redis'), z.literal('rate-limit'), z.literal('full-pipeline')]) }).strict();
const stopSchema = identitySchema.extend({ schemaVersion: z.literal(1), kind: z.literal('writer_stop'),
  stoppedAt: timestamp, writerStopped: z.literal(true), remoteOutcome: z.literal('ambiguous'),
  cancelled: z.boolean(), exitCode: z.number().int().min(0).max(255).nullable() }).strict();

/** Return only a fixed failure code; caller/provider details must never become diagnostics. */
function refuse(code) { throw new Error(`Shared Redis adapter: ${code}`); }

/** Validate an input boundary without allowing Zod issues to echo secret-bearing inputs. */
function parse(schema, value, code) {
  const result = schema.safeParse(value);
  if (!result.success) refuse(code);
  return result.data;
}

/** Parse bounded JSON without surfacing source text or parser exceptions. */
function parseJson(value, bytes = LIMITS.receiptBytes) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > bytes) refuse('invalid_json');
  try { return JSON.parse(value); } catch { return refuse('invalid_json'); }
}

/** Require a direct Upstash HTTPS origin, excluding redirect, URL-auth and query ambiguity. */
function targetOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
      || url.pathname !== '/' || !url.hostname.endsWith('.upstash.io')
      || ![url.origin, `${url.origin}/`].includes(value)) refuse('target_mismatch');
    return url.origin;
  } catch { return refuse('target_mismatch'); }
}

/** Consume a separately approved private provenance record; no record means no live execution. */
function readPolicy(env, now = Date.now()) {
  const policy = parse(policySchema, parseJson(env.SHARED_REDIS_RECOVERY_POLICY, 8192), 'invalid_policy');
  const from = Date.parse(policy.approvedAt);
  const until = Date.parse(policy.expiresAt);
  if (now < from || now >= until || until - from > LIMITS.retentionDays * 86400000) refuse('policy_expired');
  targetOrigin(policy.expectedRedisUrl);
  if (env.UPSTASH_REDIS_REST_URL !== policy.expectedRedisUrl
    || env.UPSTASH_REDIS_REST_TOKEN !== policy.expectedRedisToken) refuse('target_mismatch');
  return policy;
}

/** Reject local/fabricated CLI contexts and reruns before any provider I/O; GitHub corroborates next. */
function executionContext(env, role, policy, localSha) {
  const workflow = role === 'writer' ? WRITER_WORKFLOW : RECOVERY_WORKFLOW;
  const sourceSha = role === 'writer' ? policy.writerSourceSha : policy.recoverySourceSha;
  if (!['writer', 'recovery'].includes(role) || env.GITHUB_ACTIONS !== 'true'
    || env.GITHUB_REPOSITORY !== REPOSITORY || env.GITHUB_REF !== 'refs/heads/staging'
    || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_RUN_ATTEMPT !== '1'
    || env.GITHUB_SERVER_URL !== 'https://github.com' || env.GITHUB_API_URL !== 'https://api.github.com'
    || env.GITHUB_WORKFLOW_REF !== `${REPOSITORY}/${workflow}@refs/heads/staging`
    || env.GITHUB_JOB !== (role === 'writer' ? 'integration' : 'recovery')
    || env.GITHUB_ACTOR !== policy.operator || env.GITHUB_SHA !== sourceSha || localSha !== sourceSha) {
    refuse('untrusted_execution');
  }
  return { runId: parse(decimal, env.GITHUB_RUN_ID, 'invalid_run'), attempt: '1', sourceSha, workflow };
}

/** Read a bounded response stream; do not buffer an arbitrary provider error or full payload. */
async function readJsonResponse(response, maximum) {
  if (!response.body || !response.ok || response.redirected) refuse('invalid_response');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximum) refuse('response_bound');
      chunks.push(Buffer.from(value));
    }
    return parseJson(Buffer.concat(chunks).toString('utf8'), maximum);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Bound fetch/decode and recheck the optional approval deadline at dispatch, even with a custom transport. */
async function boundedJsonRequest(url, options, maximum, timeoutMs, fetchImpl, externalSignal, expiresAt = Infinity) {
  const controller = new AbortController();
  let timer;
  let onAbort;
  try {
    if (externalSignal?.aborted) refuse('cancelled');
    const interrupted = new Promise((_, reject) => {
      /** Cancellation stops future sends and aborts the active transport without retaining its error. */
      onAbort = () => { controller.abort(); reject(new Error('request_interrupted')); };
      externalSignal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(onAbort, timeoutMs);
    });
    const request = Promise.resolve().then(async () => {
      if (controller.signal.aborted) refuse('cancelled');
      if (Date.now() >= expiresAt) refuse('policy_expired');
      const response = await fetchImpl(url, { ...options, redirect: 'error', signal: controller.signal });
      return readJsonResponse(response, maximum);
    });
    return await Promise.race([request, interrupted]);
  } catch { return refuse('request_unverified'); }
  finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
    controller.abort();
  }
}

/** Create a read-only, retry-free GitHub metadata client restricted to this repository. */
function createGitHubReader(token, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (typeof token !== 'string' || !token || typeof fetchImpl !== 'function') refuse('github_unavailable');
  const deadline = performance.now() + LIMITS.metadataDurationMs;
  let requests = 0;
  return {
    /** Fetch a repository-relative endpoint with finite requests, bytes and wall-clock budget. */
    async get(path) {
      if (!/^\/(?:actions\/|contents\/)/.test(path) || path.includes('..') || path.includes('#')
        || /[\r\n\\]/.test(path)) refuse('metadata_path');
      const remaining = deadline - performance.now();
      if (signal?.aborted || remaining <= 0 || ++requests > LIMITS.metadataRequests) refuse('metadata_bound');
      return boundedJsonRequest(`https://api.github.com/repos/${REPOSITORY}${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28' },
      }, LIMITS.metadataBytes, Math.min(LIMITS.metadataTimeoutMs, remaining), fetchImpl, signal);
    },
  };
}

/** Extract a complete single bounded page; omitted or truncated metadata must never imply absence. */
function completeList(data, name) {
  if (!Number.isSafeInteger(data?.total_count) || !Array.isArray(data[name])
    || data.total_count !== data[name].length || data.total_count >= 100) refuse('metadata_incomplete');
  return data[name];
}

/** Corroborate immutable attempt identity and workflow identity using authenticated control-plane reads. */
async function verifyRun(github, identity, policy, terminal) {
  const runId = parse(decimal, identity.runId, 'invalid_run');
  const attempt = parse(decimal, identity.attempt, 'invalid_attempt');
  const run = await github.get(`/actions/runs/${runId}/attempts/${attempt}`);
  const workflow = await github.get(`/actions/workflows/${identity.workflow.split('/').pop()}`);
  if (!Number.isSafeInteger(run.id) || run.id <= 0 || !Number.isSafeInteger(run.workflow_id)
    || run.workflow_id <= 0 || !Number.isSafeInteger(workflow.id) || workflow.id <= 0
    || String(run.id) !== runId || String(run.run_attempt) !== attempt || run.head_sha !== identity.sourceSha
    || run.repository?.full_name !== REPOSITORY || run.head_repository?.full_name !== REPOSITORY
    || run.path !== identity.workflow || run.workflow_id !== workflow.id || workflow.path !== identity.workflow
    || workflow.state !== 'active' || run.event !== 'workflow_dispatch' || run.head_branch !== 'staging'
    || run.triggering_actor?.login !== policy.operator || !timestamp.safeParse(run.created_at).success
    || Date.parse(run.created_at) < Date.parse(policy.approvedAt)
    || Date.parse(run.created_at) >= Date.parse(policy.expiresAt)
    || run.status !== (terminal ? 'completed' : 'in_progress')) refuse('run_mismatch');
  const jobs = completeList(await github.get(`/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`), 'jobs');
  const jobName = identity.workflow === WRITER_WORKFLOW ? 'integration' : 'recovery';
  const writers = jobs.filter(job => job.name === jobName);
  const guards = jobs.filter(job => job.name === 'guard-staging-ref');
  if (jobs.length !== 2 || guards.length !== 1 || guards[0].conclusion !== 'success'
    || guards[0].status !== 'completed' || writers.length !== 1 || !Array.isArray(writers[0].labels)
    || !writers[0].labels.includes('ubuntu-24.04')
    || writers[0].labels.includes('self-hosted')
    || (terminal && jobs.some(job => job.status !== 'completed'))
    || writers[0].status !== (terminal ? 'completed' : 'in_progress')) refuse('writers_active');
  if (!terminal && jobName === 'integration') {
    if (!timestamp.safeParse(writers[0].started_at).success
      || Date.parse(writers[0].started_at) > Date.now()) refuse('writer_job_start_unverified');
    return { ...run, jobStartedAt: writers[0].started_at };
  }
  return run;
}

/** Treat any other recovery since the original started as consumed/unknown, even without an artifact. */
async function excludeOtherRuns(github, workflow, since, currentRunId) {
  const query = `event=workflow_dispatch&created=${encodeURIComponent(`>=${since}`)}&per_page=100`;
  const runs = completeList(await github.get(`/actions/workflows/${workflow.split('/').pop()}/runs?${query}`), 'workflow_runs');
  if (!runs.some(run => String(run.id) === currentRunId)
    || runs.some(run => String(run.id) !== currentRunId)) refuse('attempt_already_consumed');
}

/** Validate the exact artifact owner/name/age/size before a pinned action downloads any bytes. */
async function findArtifacts(github, identity, names) {
  const artifacts = completeList(await github.get(`/actions/runs/${identity.runId}/artifacts?per_page=100`), 'artifacts');
  return names.map(name => {
    const matches = artifacts.filter(artifact => artifact.name === name);
    if (matches.length !== 1) refuse('receipt_unavailable');
    const artifact = matches[0];
    if (!Number.isSafeInteger(artifact.id) || artifact.id <= 0 || artifact.expired !== false
      || !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0
      || artifact.size_in_bytes > LIMITS.artifactBytes || artifact.workflow_run?.head_sha !== identity.sourceSha
      || String(artifact.workflow_run?.id) !== identity.runId) refuse('artifact_mismatch');
    return artifact.id;
  });
}

/** Derive artifact labels solely from validated public run/attempt identifiers. */
function writerArtifactNames(identity) {
  parse(decimal, identity.runId, 'invalid_run');
  parse(decimal, identity.attempt, 'invalid_attempt');
  return ['start', 'stop'].map(kind => `shared-redis-writer-v1-${identity.runId}-${identity.attempt}-${kind}`);
}

/** Build an allowlisted receipt identity, excluding target values and backend identifiers. */
function writerIdentity(context, policy, contractSha256) {
  return parse(identitySchema, { repository: REPOSITORY, workflow: WRITER_WORKFLOW,
    sourceSha: context.sourceSha, runId: context.runId, attempt: context.attempt,
    namespaceVersion: NAMESPACE_VERSION, contractSha256,
    policyId: policy.policyId, targetRevision: policy.targetRevision }, 'identity_mismatch');
}

/** Require both versioned receipts to match authenticated metadata and the reviewed contract. */
function verifyWriterReceipts(startValue, stopValue, expected) {
  const start = parse(startSchema, startValue, 'invalid_start_receipt');
  const stop = parse(stopSchema, stopValue, 'invalid_stop_receipt');
  for (const [key, value] of Object.entries(parse(identitySchema, expected, 'identity_mismatch'))) {
    if (start[key] !== value || stop[key] !== value) refuse('receipt_mismatch');
  }
  if (Date.parse(stop.stoppedAt) < Date.parse(start.createdAt)) refuse('receipt_mismatch');
  return { start, stop };
}

/** Inspect original and current attempts and exclude prior recovery before consuming a claim. */
async function inspectRecovery({ github, context, policy, original }) {
  const writer = { runId: parse(decimal, original.runId, 'invalid_run'),
    attempt: parse(decimal, original.attempt, 'invalid_attempt'), sourceSha: policy.writerSourceSha,
    workflow: WRITER_WORKFLOW };
  await verifyRun(github, context, policy, false);
  const run = await verifyRun(github, writer, policy, true);
  await excludeOtherRuns(github, RECOVERY_WORKFLOW, run.created_at, context.runId);
  const artifactIds = await findArtifacts(github, writer, writerArtifactNames(writer));
  return { writer, artifactIds };
}

/** Bind a retry-free Redis pipeline transport to a frozen approved target and cancellation signal. */
function createRecoveryTransport(policy, { fetchImpl = globalThis.fetch, signal } = {}) {
  const url = policy.expectedRedisUrl;
  const token = policy.expectedRedisToken;
  const origin = targetOrigin(url);
  return Object.freeze({ url, token,
    /** Send only DEL/EXISTS batches produced by the existing library; never follow redirects or retry. */
    async send({ path, body, signal: requestSignal }) {
      if (Date.now() >= Date.parse(policy.expiresAt)) refuse('policy_expired');
      if (signal?.aborted || path?.length !== 1 || path[0] !== 'pipeline'
        || !Array.isArray(body) || body.length !== 32
        || body.some(command => !Array.isArray(command) || command.length !== 2
          || !['del', 'exists'].includes(command[0]) || typeof command[1] !== 'string')
        || Buffer.byteLength(JSON.stringify(body)) > 8192) refuse('transport_refused');
      const combined = signal ? AbortSignal.any([signal, requestSignal]) : requestSignal;
      return boundedJsonRequest(`${origin}/pipeline`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body) }, LIMITS.redisResponseBytes, 1500, fetchImpl, combined, Date.parse(policy.expiresAt));
    },
  });
}

/** Recover the three fixed suites once; absent slots never upgrade uncertain original writes to settled. */
async function recoverNamespaces({ identity, policy, signal, fetchImpl }) {
  const transport = createRecoveryTransport(policy, { signal, fetchImpl });
  const suites = [];
  const expiresAt = Date.parse(policy.expiresAt);
  let reason = null;
  for (const suite of SHARED_REDIS_RECOVERY_SUITES) {
    if (Date.now() >= expiresAt) { reason = 'policy_expired'; break; }
    if (signal?.aborted) break;
    const recovery = createSharedRedisRecovery({ runId: `github-${identity.runId}-${identity.attempt}`,
      suite, url: transport.url, token: transport.token, transport,
      writerStopped: true, remoteOutcome: 'ambiguous' });
    try { await recovery.cleanup(); } catch { /* Only the library's sanitized summary is retained. */ }
    suites.push({ suite, ...recovery.summary() });
    if (Date.now() >= expiresAt) { reason = 'policy_expired'; break; }
  }
  return { schemaVersion: 1, scope: 'namespace_cleanup_only', originalRunQualified: false,
    remoteOutcome: 'ambiguous', cancelled: Boolean(signal?.aborted), reason, suites };
}

module.exports = { REPOSITORY, WRITER_WORKFLOW, RECOVERY_WORKFLOW, NAMESPACE_VERSION, LIMITS,
  startSchema, stopSchema, refuse, parse, parseJson, readPolicy, executionContext, createGitHubReader,
  completeList, verifyRun, excludeOtherRuns, findArtifacts, writerArtifactNames, writerIdentity,
  verifyWriterReceipts, inspectRecovery, createRecoveryTransport, recoverNamespaces };
