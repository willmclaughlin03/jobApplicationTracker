const {
  REPOSITORY, WRITER_WORKFLOW, RECOVERY_WORKFLOW, LIMITS, readPolicy, executionContext,
  createGitHubReader, verifyRun, excludeOtherRuns, findArtifacts, writerArtifactNames,
  writerIdentity, verifyWriterReceipts, inspectRecovery, createRecoveryTransport, recoverNamespaces,
} = require('../sharedRedisRecoveryAdapter');

const SENTINEL = 'synthetic-private-value-do-not-retain';
const SOURCE = 'a'.repeat(40);
const CONTRACT = 'b'.repeat(64);
const NOW = Date.parse('2026-12-10T12:00:00Z');

/** Build synthetic private approval input; it is never installed in GitHub or sent to a provider. */
function fixturePolicy() {
  return { schemaVersion: 1, policyId: 'c'.repeat(32), targetRevision: 'd'.repeat(32),
    writerSourceSha: SOURCE, recoverySourceSha: SOURCE, approvedAt: '2026-12-10T10:00:00Z',
    expiresAt: '2026-12-11T10:00:00Z', decisionOwner: 'Will McLaughlin', operator: 'willmclaughlin03',
    cleanupOwner: 'Will McLaughlin', prerequisitesReviewed: true, targetHistoryVerified: true,
    logRetentionDays: 7, expectedRedisUrl: 'https://synthetic.upstash.io', expectedRedisToken: SENTINEL };
}

/** Provide a fully synthetic workflow context for pure validation, never for executing the live CLI. */
function fixtureEnv(policy, role = 'recovery') {
  const workflow = role === 'writer' ? WRITER_WORKFLOW : RECOVERY_WORKFLOW;
  return { SHARED_REDIS_RECOVERY_POLICY: JSON.stringify(policy), UPSTASH_REDIS_REST_URL: policy.expectedRedisUrl,
    UPSTASH_REDIS_REST_TOKEN: SENTINEL, GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_REF: 'refs/heads/staging', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_RUN_ID: '222', GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com',
    GITHUB_WORKFLOW_REF: `${REPOSITORY}/${workflow}@refs/heads/staging`, GITHUB_SHA: SOURCE,
    GITHUB_JOB: role === 'writer' ? 'integration' : 'recovery', GITHUB_ACTOR: 'willmclaughlin03' };
}

/** Return the minimum response stream used by the real bounded decoder, with no networking. */
function jsonResponse(value, options = {}) {
  let consumed = false;
  return { ok: true, redirected: false, ...options, body: { getReader: () => ({
    read: async () => {
      if (consumed) return { done: true };
      consumed = true;
      return { done: false, value: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)) };
    },
    cancel: async () => {}, releaseLock: () => {},
  }) } };
}

/** Model authenticated GitHub metadata for one stopped writer and one active recovery attempt. */
function metadataFixture() {
  const policy = fixturePolicy();
  const context = executionContext(fixtureEnv(policy), 'recovery', policy, SOURCE);
  const writer = { runId: '111', attempt: '1', sourceSha: SOURCE, workflow: WRITER_WORKFLOW };
  const runs = {};
  const jobs = {};
  for (const [identity, terminal] of [[writer, true], [context, false]]) {
    runs[identity.runId] = { id: Number(identity.runId), run_attempt: 1, head_sha: SOURCE,
      repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY }, path: identity.workflow,
      workflow_id: identity === writer ? 10 : 20, event: 'workflow_dispatch', head_branch: 'staging',
      triggering_actor: { login: policy.operator }, created_at: '2026-12-10T11:00:00Z',
      status: terminal ? 'completed' : 'in_progress', conclusion: terminal ? 'cancelled' : null };
    jobs[identity.runId] = { total_count: 2, jobs: [
      { name: 'guard-staging-ref', status: 'completed', conclusion: 'success' },
      { name: identity === writer ? 'integration' : 'recovery', labels: ['ubuntu-24.04'],
        status: terminal ? 'completed' : 'in_progress' },
    ] };
  }
  const artifacts = writerArtifactNames(writer).map((name, index) => ({ id: index + 31, name,
    expired: false, size_in_bytes: 1000, workflow_run: { id: 111, head_sha: SOURCE } }));
  const history = { total_count: 1, workflow_runs: [{ id: 222 }] };
  const github = { get: jest.fn(async path => {
    const runMatch = /^\/actions\/runs\/(\d+)\/attempts\/1(\/jobs\?per_page=100)?$/.exec(path);
    if (runMatch) return runMatch[2] ? jobs[runMatch[1]] : runs[runMatch[1]];
    if (path.endsWith('/artifacts?per_page=100')) return { total_count: artifacts.length, artifacts };
    if (path.includes('/runs?')) return history;
    const writerWorkflow = path.endsWith('integration.yml');
    return { id: writerWorkflow ? 10 : 20, path: writerWorkflow ? WRITER_WORKFLOW : RECOVERY_WORKFLOW, state: 'active' };
  }) };
  return { policy, context, writer, runs, jobs, artifacts, history, github };
}

/** Construct versioned counts/identity-only receipts belonging to the authenticated writer. */
function receiptFixture() {
  const fixture = metadataFixture();
  const identity = writerIdentity(fixture.writer, fixture.policy, CONTRACT);
  return { ...fixture, identity,
    start: { ...identity, schemaVersion: 1, kind: 'writer_start', createdAt: '2026-12-10T11:01:00Z',
      suites: ['redis', 'rate-limit', 'full-pipeline'] },
    stop: { ...identity, schemaVersion: 1, kind: 'writer_stop', stoppedAt: '2026-12-10T11:02:00Z',
      writerStopped: true, remoteOutcome: 'ambiguous', cancelled: true, exitCode: null } };
}

describe('shared Redis recovery authorization and attribution', () => {
  it('requires a private, current approval and independent exact target expectations', () => {
    const policy = fixturePolicy();
    const env = fixtureEnv(policy);
    expect(readPolicy(env, NOW).policyId).toBe(policy.policyId);
    expect(() => readPolicy({}, NOW)).toThrow('invalid_json');
    expect(() => readPolicy({ ...env, UPSTASH_REDIS_REST_TOKEN: 'different' }, NOW)).toThrow('target_mismatch');
    expect(() => readPolicy(env, NOW + 8 * 86400000)).toThrow('policy_expired');
    expect(() => readPolicy(fixtureEnv({ ...policy, extra: SENTINEL }), NOW)).toThrow('invalid_policy');
    expect(() => readPolicy(fixtureEnv({ ...policy, prerequisitesReviewed: false }), NOW)).toThrow('invalid_policy');
  });

  it.each(['http://synthetic.upstash.io', 'https://synthetic.upstash.io/pipeline',
    'https://synthetic.upstash.io?secret=value', 'https://secret@synthetic.upstash.io',
    'https://synthetic.upstash.io:443', 'https://synthetic.upstash.io:443/',
    'https://synthetic.upstash.io.evil.invalid'])('refuses an unapproved target form %s', expectedRedisUrl => {
    expect(() => readPolicy(fixtureEnv({ ...fixturePolicy(), expectedRedisUrl }), NOW)).toThrow('target_mismatch');
  });

  it.each(['https://synthetic.upstash.io', 'https://synthetic.upstash.io/'])(
    'accepts the canonical origin with only an optional trailing slash: %s', expectedRedisUrl => {
      expect(readPolicy(fixtureEnv({ ...fixturePolicy(), expectedRedisUrl }), NOW).expectedRedisUrl).toBe(expectedRedisUrl);
    }
  );

  it.each([
    ['GITHUB_REPOSITORY', 'other/repository'], ['GITHUB_REF', 'refs/heads/main'],
    ['GITHUB_EVENT_NAME', 'pull_request'], ['GITHUB_RUN_ATTEMPT', '2'], ['GITHUB_ACTIONS', 'false'],
    ['GITHUB_WORKFLOW_REF', 'other'], ['GITHUB_ACTOR', 'other'], ['GITHUB_SHA', 'e'.repeat(40)],
    ['GITHUB_JOB', 'other'], ['GITHUB_API_URL', 'https://other.invalid'],
  ])('rejects untrusted %s before metadata/Redis access', (name, value) => {
    const policy = fixturePolicy();
    expect(() => executionContext({ ...fixtureEnv(policy), [name]: value }, 'recovery', policy, SOURCE))
      .toThrow('untrusted_execution');
  });

  it.each(['id', 'run_attempt', 'head_sha', 'path', 'workflow_id', 'event', 'head_branch', 'repository', 'head_repository'])(
    'refuses conflicting authenticated original-run %s', async field => {
      const f = metadataFixture();
      f.runs['111'][field] = field.endsWith('repository') ? { full_name: 'other/repository' } : 'wrong';
      await expect(verifyRun(f.github, f.writer, f.policy, true)).rejects.toThrow('run_mismatch');
    }
  );

  it('refuses active writers even when the enclosing run is marked completed', async () => {
    const f = metadataFixture();
    f.jobs['111'].jobs[1].status = 'in_progress';
    await expect(inspectRecovery({ ...f, original: f.writer })).rejects.toThrow('writers_active');
  });

  it('refuses unknown jobs, a failed guard, self-hosted labels and incomplete pages', async () => {
    for (const change of [
      f => { f.jobs['111'].jobs[0].conclusion = 'failure'; },
      f => { f.jobs['111'].jobs[1].labels.push('self-hosted'); },
      f => { f.jobs['111'].jobs.push({ name: 'unknown', status: 'completed' }); f.jobs['111'].total_count++; },
      f => { f.jobs['111'].total_count++; },
    ]) {
      const f = metadataFixture(); change(f);
      await expect(verifyRun(f.github, f.writer, f.policy, true)).rejects.toThrow();
    }
  });

  it('requires complete recovery history and consumes prior attempts even without receipts', async () => {
    const f = metadataFixture();
    await expect(excludeOtherRuns(f.github, RECOVERY_WORKFLOW, f.policy.approvedAt, '222')).resolves.toBeUndefined();
    f.history.workflow_runs.push({ id: 333 }); f.history.total_count++;
    await expect(excludeOtherRuns(f.github, RECOVERY_WORKFLOW, f.policy.approvedAt, '222'))
      .rejects.toThrow('attempt_already_consumed');
    f.history.total_count++;
    await expect(excludeOtherRuns(f.github, RECOVERY_WORKFLOW, f.policy.approvedAt, '222'))
      .rejects.toThrow('metadata_incomplete');
  });

  it('returns only attributed artifact IDs and rejects missing, expired, oversized or foreign artifacts', async () => {
    const f = metadataFixture();
    await expect(inspectRecovery({ ...f, original: f.writer })).resolves.toMatchObject({ artifactIds: [31, 32] });
    for (const patch of [{ expired: true }, { size_in_bytes: LIMITS.artifactBytes + 1 },
      { workflow_run: { id: 999, head_sha: SOURCE } }]) {
      const bad = metadataFixture(); Object.assign(bad.artifacts[0], patch);
      await expect(findArtifacts(bad.github, bad.writer, writerArtifactNames(bad.writer))).rejects.toThrow('artifact_mismatch');
    }
    f.artifacts.pop();
    await expect(inspectRecovery({ ...f, original: f.writer })).rejects.toThrow('receipt_unavailable');
  });

  it.each(['runId', 'attempt', 'workflow', 'sourceSha', 'namespaceVersion', 'contractSha256', 'targetRevision', 'policyId'])(
    'rejects wrong receipt %s without accepting terminal workflow status as stop proof', field => {
      const f = receiptFixture();
      expect(() => verifyWriterReceipts(f.start, { ...f.stop, [field]: 'wrong' }, f.identity)).toThrow();
      expect(() => verifyWriterReceipts(f.start, undefined, f.identity)).toThrow('invalid_stop_receipt');
    }
  );

  it('retains cancellation ambiguity and rejects invented settlement or unverified writer stop', () => {
    const f = receiptFixture();
    expect(verifyWriterReceipts(f.start, f.stop, f.identity).stop.remoteOutcome).toBe('ambiguous');
    expect(() => verifyWriterReceipts(f.start, { ...f.stop, writerStopped: false }, f.identity)).toThrow();
    expect(() => verifyWriterReceipts(f.start, { ...f.stop, remoteOutcome: 'settled' }, f.identity)).toThrow();
    expect(() => verifyWriterReceipts({ ...f.start, providerPayload: SENTINEL }, f.stop, f.identity)).toThrow();
    expect(JSON.stringify(verifyWriterReceipts(f.start, f.stop, f.identity)).includes(SENTINEL)).toBe(false);
  });
});

describe('bounded decoded transport and independent recovery', () => {
  /** Freeze approval time so transport tests remain independent of the host's wall clock. */
  beforeEach(() => { jest.spyOn(Date, 'now').mockReturnValue(NOW); });
  /** Restore the real clock after each isolated transport scenario. */
  afterEach(() => { jest.restoreAllMocks(); });

  it.each([0, 1])('refuses every send at or after expiry even before its abort timer runs (%i ms)', async elapsed => {
    const policy = fixturePolicy();
    const controller = new AbortController();
    const request = { path: ['pipeline'], body: Array.from({ length: 32 }, () => ['exists', 'synthetic']),
      signal: new AbortController().signal };
    const fetchImpl = jest.fn(async () => jsonResponse(Array.from({ length: 32 }, () => ({ result: 0 }))));
    const transport = createRecoveryTransport(policy, { fetchImpl, signal: controller.signal });
    Date.now.mockReturnValue(Date.parse(policy.expiresAt) - 1);
    await expect(transport.send(request)).resolves.toHaveLength(32);
    Date.now.mockReturnValue(Date.parse(policy.expiresAt) + elapsed);
    await expect(transport.send(request)).rejects.toThrow('policy_expired');
    await expect(transport.send(request)).rejects.toThrow('policy_expired');
    expect(controller.signal.aborted).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('refuses expiry between send validation and fetch dispatch (%i ms)', async elapsed => {
    const policy = fixturePolicy();
    const signal = new AbortController().signal;
    const fetchImpl = jest.fn();
    const transport = createRecoveryTransport(policy, { fetchImpl, signal });
    Date.now.mockReturnValue(Date.parse(policy.expiresAt) - 1);
    const operation = transport.send({ path: ['pipeline'],
      body: Array.from({ length: 32 }, () => ['exists', 'synthetic']), signal });
    Date.now.mockReturnValue(Date.parse(policy.expiresAt) + elapsed);
    await expect(operation).rejects.toThrow('request_unverified');
    expect(signal.aborted).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('limits GitHub calls and suppresses redirect, payload and exception details', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ total_count: 0 }));
    const github = createGitHubReader(SENTINEL, { fetchImpl });
    for (let index = 0; index < LIMITS.metadataRequests; index++) await github.get('/actions/runs/1');
    await expect(github.get('/actions/runs/1')).rejects.toThrow('metadata_bound');
    expect(fetchImpl).toHaveBeenCalledTimes(24);
    expect(fetchImpl.mock.calls.every(([url, options]) => url.startsWith(`https://api.github.com/repos/${REPOSITORY}/`)
      && options.redirect === 'error')).toBe(true);
    const failed = createGitHubReader(SENTINEL, { fetchImpl: async () => { throw new Error(SENTINEL); } });
    await expect(failed.get('/actions/runs/1')).rejects.toThrow('request_unverified');
    await expect(github.get('/actions/../secrets')).rejects.toThrow('metadata_path');
  });

  it('cleans only fixed slots within 24 sends and retains original remote ambiguity after absence verification', async () => {
    const fetchImpl = jest.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      return jsonResponse(body.map(() => ({ result: 0 })));
    });
    const report = await recoverNamespaces({ identity: { runId: '111', attempt: '1' }, policy: fixturePolicy(), fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(24);
    expect(report).toMatchObject({ scope: 'namespace_cleanup_only', originalRunQualified: false, remoteOutcome: 'ambiguous' });
    expect(report.suites.map(suite => [suite.requests, suite.verifiedSlots, suite.failures])).toEqual([
      [8, 128, ['unsettled_remote_outcome']], [8, 128, ['unsettled_remote_outcome']], [8, 128, ['unsettled_remote_outcome']],
    ]);
    expect(fetchImpl.mock.calls.every(([url, options]) => url === 'https://synthetic.upstash.io/pipeline'
      && options.redirect === 'error' && Buffer.byteLength(options.body) <= 8192))
      .toBe(true);
    const expectedBatches = [];
    for (const suite of ['redis', 'rate-limit', 'full-pipeline']) {
      for (let offset = 0; offset < 128; offset += 32) {
        for (const command of ['del', 'exists']) {
          expectedBatches.push(Array.from({ length: 32 }, (_, index) =>
            [command, `integration-test:recovery-v1:github-111-1:${suite}:${offset + index}`]));
        }
      }
    }
    expect(fetchImpl.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual(expectedBatches);
    expect(JSON.stringify(report).includes(SENTINEL)).toBe(false);
    expect(JSON.stringify(report).includes('integration-test:')).toBe(false);
  });

  it.each([0, 1])('records expiry before cleanup without starting a suite (%i ms)', async elapsed => {
    const policy = fixturePolicy();
    const signal = new AbortController().signal;
    Date.now.mockReturnValue(Date.parse(policy.expiresAt) + elapsed);
    const fetchImpl = jest.fn();
    const report = await recoverNamespaces({ identity: { runId: '111', attempt: '1' }, policy, signal, fetchImpl });
    expect(report).toMatchObject({ reason: 'policy_expired', suites: [], cancelled: false,
      originalRunQualified: false, remoteOutcome: 'ambiguous' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('records mid-suite expiry, preserves verified counts and never starts later suites', async () => {
    const policy = fixturePolicy();
    const fetchImpl = jest.fn(async () => {
      if (fetchImpl.mock.calls.length === 3) {
        Date.now.mockReturnValue(Date.parse(policy.expiresAt));
        throw new Error(SENTINEL);
      }
      return jsonResponse(Array.from({ length: 32 }, () => ({ result: 0 })));
    });
    const report = await recoverNamespaces({ identity: { runId: '111', attempt: '1' }, policy, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(report).toMatchObject({ reason: 'policy_expired', originalRunQualified: false, remoteOutcome: 'ambiguous' });
    expect(report.suites).toHaveLength(1);
    expect(report.suites[0]).toMatchObject({ suite: 'redis', verifiedSlots: 32,
      failures: expect.arrayContaining(['cleanup_unverified', 'unsettled_remote_outcome']) });
    expect(JSON.stringify(report).includes(SENTINEL)).toBe(false);
  });

  it('retains a completed suite when approval expires before the next suite starts', async () => {
    const policy = fixturePolicy();
    const fetchImpl = jest.fn(async () => {
      if (fetchImpl.mock.calls.length === 8) Date.now.mockReturnValue(Date.parse(policy.expiresAt));
      return jsonResponse(Array.from({ length: 32 }, () => ({ result: 0 })));
    });
    const report = await recoverNamespaces({ identity: { runId: '111', attempt: '1' }, policy, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(8);
    expect(report).toMatchObject({ reason: 'policy_expired', originalRunQualified: false, remoteOutcome: 'ambiguous' });
    expect(report.suites).toHaveLength(1);
    expect(report.suites[0]).toMatchObject({ suite: 'redis', requests: 8, verifiedSlots: 128,
      failures: ['unsettled_remote_outcome'] });
  });

  it('keeps Redis failures before expiry as unverified cleanup without an expiry reason', async () => {
    const fetchImpl = jest.fn(async () => { throw new Error(SENTINEL); });
    const report = await recoverNamespaces({ identity: { runId: '111', attempt: '1' }, policy: fixturePolicy(), fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(24);
    expect(report).toMatchObject({ reason: null, originalRunQualified: false, remoteOutcome: 'ambiguous' });
    expect(report.suites).toHaveLength(3);
    expect(report.suites.every(suite => suite.verifiedSlots === 0 && suite.failures.includes('cleanup_unverified'))).toBe(true);
    expect(JSON.stringify(report).includes(SENTINEL)).toBe(false);
  });

  it.each([null, { error: false, result: 0 }, { error: '', result: 0 }, { result: 2 }])(
    'does not qualify malformed/error-bearing replies', async reply => {
      const fetchImpl = async () => jsonResponse(Array.from({ length: 32 }, () => reply));
      const report = await recoverNamespaces({ identity: { runId: '111', attempt: '1' }, policy: fixturePolicy(), fetchImpl });
      expect(report.suites.every(suite => suite.verifiedSlots === 0 && suite.failures.includes('cleanup_unverified'))).toBe(true);
    }
  );

  it('refuses non-pipeline commands before fetch and bounds response bytes', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse('x'.repeat(8193)));
    const transport = createRecoveryTransport(fixturePolicy(), { fetchImpl });
    await expect(transport.send({ path: ['scan'], body: [] })).rejects.toThrow('transport_refused');
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(transport.send({ path: ['pipeline'], body: Array.from({ length: 32 }, () => ['exists', 'synthetic']),
      signal: new AbortController().signal })).rejects.toThrow('request_unverified');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('dispatches nothing when cancelled before entry', async () => {
    const controller = new AbortController(); controller.abort();
    const fetchImpl = jest.fn();
    const report = await recoverNamespaces({ identity: { runId: '111', attempt: '1' },
      policy: fixturePolicy(), fetchImpl, signal: controller.signal });
    expect(report).toMatchObject({ cancelled: true, suites: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stops new sends on cancellation and never promotes a late successful reply', async () => {
    const controller = new AbortController();
    let finish;
    const fetchImpl = jest.fn(() => new Promise(resolve => {
      finish = resolve; queueMicrotask(() => controller.abort());
    }));
    const report = await recoverNamespaces({ identity: { runId: '111', attempt: '1' },
      policy: fixturePolicy(), fetchImpl, signal: controller.signal });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(report.suites[0].verifiedSlots).toBe(0);
    finish(jsonResponse(Array.from({ length: 32 }, () => ({ result: 0 }))));
    await Promise.resolve();
    expect(report.suites[0].verifiedSlots).toBe(0);
    expect(report.remoteOutcome).toBe('ambiguous');
  });

  it('times out an abort-ignoring request without retrying it', async () => {
    // Fake timers replace the Date.now spy; keep approval valid independently of the host date.
    jest.useFakeTimers({ now: NOW });
    try {
      const fetchImpl = jest.fn(() => new Promise(() => {}));
      const transport = createRecoveryTransport(fixturePolicy(), { fetchImpl });
      const operation = transport.send({ path: ['pipeline'], body: Array.from({ length: 32 }, () => ['exists', 'synthetic']),
        signal: new AbortController().signal });
      const assertion = expect(operation).rejects.toThrow('request_unverified');
      await jest.advanceTimersByTimeAsync(1499);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await assertion;
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });
});
