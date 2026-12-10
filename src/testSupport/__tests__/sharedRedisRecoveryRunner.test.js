const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn, spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } = require('node:fs');
const { join, resolve, relative, isAbsolute } = require('node:path');
const yaml = require('js-yaml');
const {
  WRITER_LIMITS, contractDigest, readReceipt, writeReceipt, claimProcessLock, createSummaryReader,
  superviseWriter, runWriter, prepareRecovery,
} = require('../../../scripts/run-shared-redis-recovery');
const { REPOSITORY, WRITER_WORKFLOW, RECOVERY_WORKFLOW, writerIdentity } = require('../sharedRedisRecoveryAdapter');

const ROOT = resolve(__dirname, '../../..');
const SCRIPT = join(ROOT, 'scripts/run-shared-redis-recovery.js');
const TMP = join(ROOT, '.tmp', 'shared-redis-offline-tests');
const SENTINEL = 'synthetic-secret-that-must-not-enter-evidence';
let directory;

/** Allocate only repo-local disposable fixture files, independent of all retained evidence/worktrees. */
beforeEach(() => {
  mkdirSync(TMP, { recursive: true });
  directory = mkdtempSync(join(TMP, 'runner-'));
});

/** Delete only this test's verified descendant; never clean a worktree or a shared evidence root. */
afterEach(() => {
  jest.restoreAllMocks();
  const child = relative(TMP, directory);
  if (!child || child.startsWith('..') || isAbsolute(child)) throw new Error('unsafe test cleanup');
  rmSync(directory, { recursive: true, force: true });
});

/** Model one owned process group so lifecycle tests never start a credentialed runner. */
function childFixture() {
  const child = new EventEmitter();
  child.pid = 4321;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.unref = jest.fn(() => {
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
  });
  return child;
}

/** Give synthetic supervisor calls a live deadline without reading real approval or credential inputs. */
function writerPolicy() {
  return { expiresAt: new Date(Date.now() + 60000).toISOString() };
}

/** Represent kernel-confirmed process-group absence, not a guessed elapsed-time settlement. */
function absentGroup() {
  const error = new Error('synthetic process absent'); error.code = 'ESRCH'; throw error;
}

/** Kill a recorded fixture PID or owned process group during cleanup, tolerating already-absent processes. */
function killFixtureProcess(pid) {
  if (!Number.isSafeInteger(pid) || Math.abs(pid) <= 1) return;
  try { process.kill(pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

/** Build private synthetic approval, authentic-looking mock metadata and safe versioned receipts. */
function recoveryFixture() {
  const sourceSha = 'a'.repeat(40);
  const now = Date.now();
  const createdAt = new Date(now - 1000).toISOString();
  const policy = { schemaVersion: 1, policyId: 'c'.repeat(32), targetRevision: 'd'.repeat(32),
    writerSourceSha: sourceSha, recoverySourceSha: sourceSha,
    approvedAt: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 60000).toISOString(),
    decisionOwner: 'Will McLaughlin', operator: 'willmclaughlin03', cleanupOwner: 'Will McLaughlin',
    prerequisitesReviewed: true, targetHistoryVerified: true, logRetentionDays: 7,
    expectedRedisUrl: 'https://synthetic.upstash.io', expectedRedisToken: SENTINEL };
  const context = { runId: '222', attempt: '1', sourceSha, workflow: RECOVERY_WORKFLOW };
  const writer = { runId: '111', attempt: '1', sourceSha, workflow: WRITER_WORKFLOW };
  const expected = writerIdentity(writer, policy, contractDigest());
  const start = { ...expected, schemaVersion: 1, kind: 'writer_start', createdAt,
    suites: ['redis', 'rate-limit', 'full-pipeline'] };
  const stop = { ...expected, schemaVersion: 1, kind: 'writer_stop', stoppedAt: new Date(now).toISOString(),
    writerStopped: true, remoteOutcome: 'ambiguous', cancelled: true, exitCode: null };
  const recovery = yaml.load(readFileSync(join(ROOT, RECOVERY_WORKFLOW), 'utf8')).jobs.recovery;
  for (const [kind, receipt] of [['start', start], ['stop', stop]]) {
    const download = recovery.steps.find(step => step.with?.['artifact-ids'] === '${{ steps.inspect.outputs.' + kind + '-id }}');
    const destination = join(directory, relative('.tmp/shared-redis-recovery', download.with.path));
    // The pinned action adds the artifact name for ID downloads unless merge-multiple is true.
    const extraction = download.with.name || download.with['merge-multiple'] === true
      ? destination : join(destination, `shared-redis-writer-v1-111-1-${kind}`);
    writeReceipt(`${kind}.json`, receipt, extraction);
  }
  const github = { get: jest.fn(async path => {
    const isWriter = path.includes('/111/') || path.endsWith('integration.yml');
    const workflow = isWriter ? WRITER_WORKFLOW : RECOVERY_WORKFLOW;
    if (path.includes('/jobs?')) return { total_count: 2, jobs: [
      { name: 'guard-staging-ref', status: 'completed', conclusion: 'success' },
      { name: isWriter ? 'integration' : 'recovery', labels: ['ubuntu-24.04'], status: isWriter ? 'completed' : 'in_progress' },
    ] };
    if (path.includes('/artifacts?')) {
      const names = isWriter ? ['shared-redis-writer-v1-111-1-start', 'shared-redis-writer-v1-111-1-stop']
        : ['shared-redis-recovery-v1-111-1'];
      return { total_count: names.length, artifacts: names.map((name, index) => ({ name, id: index + 1,
        size_in_bytes: 1000, expired: false, workflow_run: { id: isWriter ? 111 : 222, head_sha: sourceSha } })) };
    }
    if (path.includes('/attempts/')) return { id: isWriter ? 111 : 222, run_attempt: 1, head_sha: sourceSha,
      repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY },
      path: workflow, workflow_id: isWriter ? 10 : 20, event: 'workflow_dispatch', head_branch: 'staging',
      triggering_actor: { login: policy.operator }, created_at: createdAt, status: isWriter ? 'completed' : 'in_progress' };
    if (path.includes('/runs?')) return { total_count: 1, workflow_runs: [{ id: 222 }] };
    return { id: isWriter ? 10 : 20, path: workflow, state: 'active' };
  }) };
  const recover = jest.fn(async () => ({ schemaVersion: 1, scope: 'namespace_cleanup_only',
    originalRunQualified: false, remoteOutcome: 'ambiguous', cancelled: false, suites: [] }));
  return { policy, context, github, recover, directory, env: {
    SHARED_REDIS_RECOVERY_POLICY: JSON.stringify(policy), UPSTASH_REDIS_REST_URL: policy.expectedRedisUrl,
    UPSTASH_REDIS_REST_TOKEN: SENTINEL, ORIGINAL_RUN_ID: '111', ORIGINAL_RUN_ATTEMPT: '1',
  } };
}

/** Reuse synthetic receipts/metadata for the active writer; all filesystem effects stay in its test directory. */
function writerFixture() {
  const fixture = recoveryFixture();
  fixture.context = { ...fixture.context, runId: '111', workflow: WRITER_WORKFLOW };
  writeReceipt('start.json', readReceipt(join(directory, 'writer-start', 'start.json')), directory);
  const commandFile = join(directory, 'command.sh');
  writeFileSync(commandFile, 'node scripts/run-trusted-integration.js');
  const get = fixture.github.get;
  fixture.github.get = jest.fn(async path => {
    const result = await get(path);
    if (path.includes('/runs?')) return { total_count: 1, workflow_runs: [{ id: 111 }] };
    if (path.includes('/jobs?')) return { ...result, jobs: result.jobs.map(job =>
      job.name === 'integration' ? { ...job, status: 'in_progress', started_at: fixture.startedAt } : job) };
    if (path.includes('/attempts/')) return { ...result, status: 'in_progress' };
    return result;
  });
  fixture.startedAt = new Date(Date.now() - 1000).toISOString();
  return { ...fixture, commandFile };
}

describe('shared Redis writer supervisor and local exclusion', () => {
  it('excludes a second OS process and permits a later owner only after explicit release', () => {
    const release = claimProcessLock(directory);
    const code = 'try { require(process.argv[1]).claimProcessLock(process.argv[2])(); process.exitCode=0; } catch { process.exitCode=2; }';
    const options = { cwd: ROOT, env: { NODE_PATH: process.env.NODE_PATH, PATH: process.env.PATH },
      encoding: 'utf8', shell: false, windowsHide: true, timeout: 5000 };
    const blocked = spawnSync(process.execPath, ['-e', code, SCRIPT, directory], options);
    expect(blocked.status).toBe(2);
    expect(blocked.stdout).toBe(''); expect(blocked.stderr).toBe('');
    release(); release();
    const allowed = spawnSync(process.execPath, ['-e', code, SCRIPT, directory], options);
    expect(allowed.status).toBe(0);
    expect(allowed.stderr).toBe('');
  });

  it('refuses CLI misuse before reading policy or making metadata/provider requests', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--not-a-mode'], {
      cwd: ROOT, env: { NODE_PATH: process.env.NODE_PATH, PATH: process.env.PATH,
        SHARED_REDIS_RECOVERY_POLICY: SENTINEL }, encoding: 'utf8', shell: false, windowsHide: true, timeout: 5000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('Shared Redis executor refused or could not verify this operation.\n');
  });

  it('captures only valid numeric totals and discards raw provider/error text and oversized lines', () => {
    const reader = createSummaryReader();
    reader.push(Buffer.from(`${SENTINEL}\n${'x'.repeat(600)}\nTest Suites: 20 passed, 20 total\nTests: 3 skipped, `));
    reader.push(Buffer.from('100 passed, 103 total\nTests: 7 passed, 8 total\n'));
    expect(reader.result()).toEqual({
      suites: { passed: 20, failed: 0, skipped: 0, todo: 0, total: 20 },
      tests: { passed: 100, failed: 0, skipped: 3, todo: 0, total: 103 },
    });
    expect(JSON.stringify(reader.result()).includes(SENTINEL)).toBe(false);
  });

  it('requires leader exit and independent group absence, while withholding control credentials from tests', async () => {
    const child = childFixture();
    const spawnProcess = jest.fn(() => {
      queueMicrotask(() => child.emit('close', 7)); return child;
    });
    const result = await superviseWriter({ policy: writerPolicy(), platform: 'linux', spawnProcess, kill: absentGroup,
      env: { SHARED_REDIS_RECOVERY_POLICY: SENTINEL, GITHUB_TOKEN: SENTINEL, TEST_SUPABASE_URL: 'synthetic' } });
    expect(result).toMatchObject({ writerStopped: true, cancelled: false, exitCode: 7 });
    const options = spawnProcess.mock.calls[0][2];
    expect(options).toMatchObject({ detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(Object.keys(options.env)).toEqual(['TEST_SUPABASE_URL']);
  });

  it('cancels a running group and records ambiguity rather than treating termination as settled writes', async () => {
    const controller = new AbortController();
    const child = childFixture();
    const kill = jest.fn((_pid, signal) => {
      if (signal === 0) absentGroup();
      queueMicrotask(() => child.emit('close', null));
    });
    const spawnProcess = () => { queueMicrotask(() => controller.abort()); return child; };
    const result = await superviseWriter({ policy: writerPolicy(), env: {}, platform: 'linux', spawnProcess, kill, signal: controller.signal });
    expect(result).toMatchObject({ writerStopped: true, cancelled: true, exitCode: null });
    expect(kill.mock.calls.some(([, signal]) => signal === 'SIGKILL')).toBe(true);
  });

  it('does not produce stop proof when group inspection or termination is unavailable', async () => {
    const child = childFixture();
    const spawnProcess = () => { queueMicrotask(() => child.emit('close', 0)); return child; };
    const kill = () => { const error = new Error(SENTINEL); error.code = 'EPERM'; throw error; };
    const result = await superviseWriter({ policy: writerPolicy(), env: {}, platform: 'linux', spawnProcess, kill, stopMs: 5 });
    expect(result.writerStopped).toBe(false);
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result).includes(SENTINEL)).toBe(false);
  });

  it('kills an outliving descendant on leader exit even while that descendant holds the pipes open', async () => {
    const child = childFixture();
    let groupPresent = true;
    const kill = jest.fn((_pid, signal) => {
      if (signal === 0 && !groupPresent) absentGroup();
      if (signal === 'SIGKILL') {
        groupPresent = false;
        queueMicrotask(() => child.emit('close', 0));
      }
    });
    const spawnProcess = () => { queueMicrotask(() => child.emit('exit', 0)); return child; };
    const result = await superviseWriter({ policy: writerPolicy(), env: {}, platform: 'linux', spawnProcess, kill });
    expect(result).toMatchObject({ cancelled: true, writerStopped: true });
    expect(kill.mock.calls.some(([, signal]) => signal === 'SIGKILL')).toBe(true);
  });

  it('handles cancellation before launch and a child that never acknowledges termination', async () => {
    const controller = new AbortController(); controller.abort();
    const spawnProcess = jest.fn();
    await expect(superviseWriter({ policy: writerPolicy(), env: {}, platform: 'linux', spawnProcess, signal: controller.signal }))
      .rejects.toThrow('writer_platform_or_cancellation');
    expect(spawnProcess).not.toHaveBeenCalled();
    const child = childFixture();
    const result = await superviseWriter({ policy: writerPolicy(), env: {}, platform: 'linux', spawnProcess: () => child,
      kill: () => {}, durationMs: 5, stopMs: 5 });
    expect(result).toMatchObject({ cancelled: true, writerStopped: false });
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it('keeps interleaved pipe fragments and oversized-line state separate', async () => {
    const child = childFixture();
    const spawnProcess = () => {
      queueMicrotask(() => {
        child.stdout.write('Tests: 1 passed, ');
        child.stderr.write('1 total\n');
        child.stdout.write('\n');
        child.stdout.write('x'.repeat(600));
        child.stderr.write('Test Suites: 2 passed, 2 total\n');
        child.stdout.write('\n');
        child.stderr.write('Tests: 3 passed, ');
        child.stdout.write(`${SENTINEL}\n`);
        child.stderr.write('3 total\n');
        child.emit('close', 0);
      });
      return child;
    };
    const result = await superviseWriter({ policy: writerPolicy(), env: {}, platform: 'linux', spawnProcess, kill: absentGroup });
    expect(result.testSummary).toEqual({
      suites: { passed: 2, failed: 0, skipped: 0, todo: 0, total: 2 },
      tests: { passed: 3, failed: 0, skipped: 0, todo: 0, total: 3 },
    });
    const reader = createSummaryReader();
    reader.push(Buffer.from('Tests: 1 passed, '), 'stdout');
    reader.push(Buffer.from('1 total\n'), 'stderr');
    expect(reader.result()).toEqual({});
  });

  it('cancels when the combined streams exceed the shared 1 MiB cap', async () => {
    const child = childFixture();
    const kill = jest.fn((_pid, signal) => {
      if (signal === 0) absentGroup();
      queueMicrotask(() => child.emit('close', null));
    });
    const spawnProcess = () => {
      queueMicrotask(() => {
        child.stdout.write(Buffer.alloc(WRITER_LIMITS.outputBytes / 2, 'x'));
        child.stderr.write(Buffer.alloc(WRITER_LIMITS.outputBytes / 2, 'x'));
        expect(kill).not.toHaveBeenCalled();
        child.stderr.write('x');
      });
      return child;
    };
    const result = await superviseWriter({ policy: writerPolicy(), env: {}, platform: 'linux', spawnProcess, kill });
    expect(result).toMatchObject({ cancelled: true, writerStopped: true, testSummary: {} });
    expect(kill).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
  });

  it.each([0, 1])('refuses spawning at or after approval expiry without waiting for cancellation (%i ms)', async elapsed => {
    const policy = writerPolicy();
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(policy.expiresAt) + elapsed);
    const controller = new AbortController();
    const spawnProcess = jest.fn();
    await expect(superviseWriter({ policy, env: {}, platform: 'linux', spawnProcess, signal: controller.signal }))
      .rejects.toThrow('policy_expired');
    expect(controller.signal.aborted).toBe(false);
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  (process.platform === 'linux' ? it : it.skip)('observes native POSIX process-group exit with a synthetic child', async () => {
    const result = await superviseWriter({ policy: writerPolicy(), env: {},
      spawnProcess: (_command, _args, options) => spawn(process.execPath, ['-e', 'process.exit(0)'], options),
    });
    expect(result).toMatchObject({ writerStopped: true, cancelled: false, exitCode: 0 });
  });

  (process.platform === 'linux' ? it : it.skip).each(['leader-exit', 'timeout'])(
    'removes a native long-lived descendant after %s', async mode => {
      const pidFile = join(directory, 'descendant.pid');
      const descendantCode = `
        require('node:fs').writeFileSync(process.argv[1], String(process.pid), { flag: 'wx' });
        /** Keep this synthetic writer alive until the supervisor terminates its inherited group. */
        setInterval(() => {}, 1000);
        process.send('ready');
      `;
      const leaderCode = `
        const { spawn } = require('node:child_process');
        const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(descendantCode)}, process.argv[1]], {
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        /** Exit only after the descendant records its PID; timeout mode keeps both processes alive. */
        descendant.once('message', () => {
          if (process.argv[2] === 'leader-exit') process.exit(0);
        });
      `;
      let leader;
      try {
        const result = await superviseWriter({ policy: writerPolicy(), env: {}, durationMs: 2000,
          /** Substitute synthetic code while preserving the supervisor's real detached group and pipes. */
          spawnProcess: (_command, _args, options) => {
            leader = spawn(process.execPath, ['-e', leaderCode, pidFile, mode], options);
            return leader;
          },
        });
        const descendantPid = Number(readFileSync(pidFile, 'utf8'));
        expect(Number.isSafeInteger(descendantPid)).toBe(true);
        expect(descendantPid).toBeGreaterThan(1);
        expect(result).toMatchObject({ writerStopped: true, cancelled: true,
          exitCode: mode === 'leader-exit' ? 0 : null });
        expect(() => process.kill(descendantPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      } finally {
        // Read the recorded PID even when supervision/assertions fail, and clean only this fixture's processes.
        const descendantPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : null;
        try { killFixtureProcess(-leader?.pid); }
        finally { killFixtureProcess(descendantPid); }
      }
    }, 15000
  );
});

describe('durable claims and refusal before Redis I/O', () => {
  it('subtracts setup and metadata time from the job deadline and still writes verified stop evidence', async () => {
    jest.useFakeTimers();
    try {
      const now = Date.now();
      const f = writerFixture();
      f.policy.expiresAt = new Date(now + 3600000).toISOString();
      const deadlineMs = Date.parse(f.startedAt) + WRITER_LIMITS.durationMs;
      jest.setSystemTime(now + 20 * 60000);
      const get = f.github.get;
      f.github.get = async path => {
        const result = await get(path);
        if (path.includes('/artifacts?')) jest.setSystemTime(now + 23 * 60000);
        return result;
      };
      const child = childFixture();
      const spawnProcess = jest.fn(() => child);
      const kill = jest.fn((_pid, signal) => {
        if (signal === 0) absentGroup();
        queueMicrotask(() => child.emit('close', null));
      });
      f.supervise = jest.fn(options => superviseWriter({ ...options, platform: 'linux', spawnProcess, kill }));
      const operation = runWriter(f, f.commandFile, {});
      await jest.advanceTimersByTimeAsync(0);
      expect(spawnProcess).toHaveBeenCalledTimes(1);
      expect(f.supervise).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs }));
      await jest.advanceTimersByTimeAsync(deadlineMs - Date.now() - 1);
      expect(kill).not.toHaveBeenCalledWith(-child.pid, 'SIGKILL');
      await jest.advanceTimersByTimeAsync(1);
      await expect(operation).resolves.toBe(1);
      expect(kill).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
      expect(readReceipt(join(directory, 'stop.json'))).toMatchObject({ writerStopped: true, cancelled: true });
    } finally { jest.useRealTimers(); }
  });

  it.each([undefined, 'invalid', '2099-01-01T00:00:00Z'])(
    'refuses missing, malformed or future authenticated job-start metadata (%s)', async startedAt => {
      const f = writerFixture();
      const get = f.github.get;
      f.github.get = async path => {
        const result = await get(path);
        if (path.includes('/jobs?')) result.jobs[1].started_at = startedAt;
        return result;
      };
      f.supervise = jest.fn();
      await expect(runWriter(f, f.commandFile, {})).rejects.toThrow('writer_job_start_unverified');
      expect(f.supervise).not.toHaveBeenCalled();
      expect(existsSync(join(directory, 'writer-dispatched.json'))).toBe(false);
    }
  );

  it.each([0, 1])('does not claim a writer after setup consumes its budget (%i ms)', async elapsed => {
    const f = writerFixture();
    const deadlineMs = Date.parse(f.startedAt) + WRITER_LIMITS.durationMs;
    f.policy.expiresAt = new Date(deadlineMs + 60000).toISOString();
    jest.spyOn(Date, 'now').mockReturnValue(deadlineMs + elapsed);
    f.supervise = jest.fn();
    await expect(runWriter(f, f.commandFile, {})).rejects.toThrow('writer_deadline_elapsed');
    expect(f.supervise).not.toHaveBeenCalled();
    expect(existsSync(join(directory, 'writer-dispatched.json'))).toBe(false);
    expect(existsSync(join(directory, 'process.lock'))).toBe(false);
  });

  it('records budget exhaustion between the dispatch claim and spawn without releasing ownership', async () => {
    const f = writerFixture();
    const deadlineMs = Date.parse(f.startedAt) + WRITER_LIMITS.durationMs;
    f.policy.expiresAt = new Date(deadlineMs + 60000).toISOString();
    const spawnProcess = jest.fn();
    f.supervise = options => {
      jest.spyOn(Date, 'now').mockReturnValue(deadlineMs);
      return superviseWriter({ ...options, platform: 'linux', spawnProcess });
    };
    await expect(runWriter(f, f.commandFile, {})).rejects.toThrow('writer_deadline_elapsed');
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(readReceipt(join(directory, 'writer-dispatched.json')).spawnPrevented).toBe('writer_deadline_elapsed');
    expect(existsSync(join(directory, 'process.lock'))).toBe(true);
    expect(existsSync(join(directory, 'stop.json'))).toBe(false);
  });

  it('retains the writer lock and withholds stop evidence after unreferencing an unverified child', async () => {
    const f = writerFixture();
    const child = childFixture();
    f.supervise = options => superviseWriter({ ...options, platform: 'linux', spawnProcess: () => child,
      kill: () => {}, durationMs: 5, stopMs: 5 });
    await expect(runWriter(f, f.commandFile, {})).rejects.toThrow('writer_stop_unverified');
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(existsSync(join(directory, 'process.lock'))).toBe(true);
    expect(existsSync(join(directory, 'stop.json'))).toBe(false);
    expect(existsSync(join(directory, 'test-counts.json'))).toBe(false);
  });

  it('does not mark dispatch when approval has already expired after metadata checks', async () => {
    const f = writerFixture();
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(f.policy.expiresAt));
    f.supervise = jest.fn();
    await expect(runWriter(f, f.commandFile, {})).rejects.toThrow('policy_expired');
    expect(f.supervise).not.toHaveBeenCalled();
    expect(existsSync(join(directory, 'writer-dispatched.json'))).toBe(false);
    expect(existsSync(join(directory, 'stop.json'))).toBe(false);
  });

  it('records expiry between the permanent dispatch claim and spawn without releasing ownership', async () => {
    const f = writerFixture();
    const spawnProcess = jest.fn();
    f.supervise = options => {
      expect(readReceipt(join(directory, 'writer-dispatched.json'))).toMatchObject({ runId: '111' });
      jest.spyOn(Date, 'now').mockReturnValue(Date.parse(f.policy.expiresAt));
      return superviseWriter({ ...options, platform: 'linux', spawnProcess });
    };
    await expect(runWriter(f, f.commandFile, {})).rejects.toThrow('policy_expired');
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(readReceipt(join(directory, 'writer-dispatched.json'))).toEqual({
      schemaVersion: 1, runId: '111', attempt: '1', spawnPrevented: 'policy_expired',
    });
    expect(existsSync(join(directory, 'process.lock'))).toBe(true);
    expect(existsSync(join(directory, 'stop.json'))).toBe(false);
  });

  it('prepares a bounded claim, requires its upload, then executes only once without upgrading the result', async () => {
    const f = recoveryFixture();
    await expect(prepareRecovery(f, f.env, false)).resolves.toBe(0);
    expect(f.recover).not.toHaveBeenCalled();
    await expect(prepareRecovery(f, f.env, true)).resolves.toBe(1);
    expect(f.recover).toHaveBeenCalledTimes(1);
    expect(readReceipt(join(directory, 'result.json')).originalRunQualified).toBe(false);
    await expect(prepareRecovery(f, f.env, true)).rejects.toThrow();
    expect(f.recover).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(directory, 'claim.json'), 'utf8').includes(SENTINEL)).toBe(false);
  });

  it('refuses absent writer-stop proof even when GitHub reports every original job completed', async () => {
    const f = recoveryFixture();
    rmSync(join(directory, 'writer-stop', 'stop.json'));
    await expect(prepareRecovery(f, f.env, false)).rejects.toThrow();
    expect(f.recover).not.toHaveBeenCalled();
    expect(existsSync(join(directory, 'claim.json'))).toBe(false);
  });

  it('refuses a claim that was never durably uploaded', async () => {
    const f = recoveryFixture();
    await prepareRecovery(f, f.env, false);
    const get = f.github.get;
    f.github.get = async path => path === '/actions/runs/222/artifacts?per_page=100'
      ? { total_count: 0, artifacts: [] } : get(path);
    await expect(prepareRecovery(f, f.env, true)).rejects.toThrow('receipt_unavailable');
    expect(f.recover).not.toHaveBeenCalled();
  });

  it('rechecks target provenance immediately before provider dispatch', async () => {
    const f = recoveryFixture();
    await prepareRecovery(f, f.env, false);
    f.env.UPSTASH_REDIS_REST_TOKEN = 'changed';
    await expect(prepareRecovery(f, f.env, true)).rejects.toThrow('target_mismatch');
    expect(f.recover).not.toHaveBeenCalled();
  });

  it('rejects oversized receipts and never overwrites retained evidence', () => {
    writeFileSync(join(directory, 'large.json'), 'x'.repeat(4097));
    expect(() => readReceipt(join(directory, 'large.json'))).toThrow('receipt_bound');
    writeReceipt('once.json', { version: 1 }, directory);
    expect(() => writeReceipt('once.json', { version: 2 }, directory)).toThrow();
    expect(readReceipt(join(directory, 'once.json'))).toEqual({ version: 1 });
  });
});

describe('manual workflow safety contracts', () => {
  it('extracts each verified artifact ID directly where recovery reads its receipt', async () => {
    const recovery = yaml.load(readFileSync(join(ROOT, RECOVERY_WORKFLOW), 'utf8')).jobs.recovery;
    const downloads = recovery.steps.filter(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(downloads).toHaveLength(2);
    for (const [index, kind] of ['start', 'stop'].entries()) {
      expect(downloads[index].with).toEqual({
        'github-token': '${{ github.token }}', repository: REPOSITORY,
        'run-id': '${{ inputs.original_run_id }}',
        'artifact-ids': '${{ steps.inspect.outputs.' + kind + '-id }}',
        'merge-multiple': true, path: `.tmp/shared-redis-recovery/writer-${kind}`,
      });
    }
    const f = recoveryFixture();
    for (const kind of ['start', 'stop']) {
      expect(readReceipt(join(directory, `writer-${kind}`, `${kind}.json`)).kind).toBe(`writer_${kind}`);
    }
    await expect(prepareRecovery(f, f.env, false)).resolves.toBe(0);
    expect(f.recover).not.toHaveBeenCalled();
  });

  it('keeps both workflows in the same non-cancelling infrastructure group with staging guards', () => {
    for (const name of ['integration', 'redis-recovery']) {
      const workflow = yaml.load(readFileSync(join(ROOT, `.github/workflows/${name}.yml`), 'utf8'));
      expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
      expect(workflow.permissions).toEqual({});
      const guard = workflow.jobs['guard-staging-ref'];
      expect(JSON.stringify(guard).includes('secrets.')).toBe(false);
      expect(guard.steps[0].run.includes('refs/heads/staging')).toBe(true);
      const job = workflow.jobs[name === 'integration' ? 'integration' : 'recovery'];
      expect(job.needs).toBe('guard-staging-ref');
      expect(job.concurrency).toEqual({ group: 'integration-test-infrastructure', 'cancel-in-progress': false });
      expect(job.environment).toEqual({ name: 'integration-test', deployment: false });
      expect(job.permissions).toEqual({ contents: 'read', actions: 'read' });
      for (const step of job.steps.filter(step => step.uses)) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
      for (const step of job.steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'))) {
        expect(step.with['retention-days']).toBe(7);
        expect(step.with.overwrite).toBe(false);
        expect(step.with.path).toMatch(/^\.tmp\/shared-redis-recovery\/[a-z-]+\.json$/);
      }
    }
  });

  it('persists writer identity and recovery claims before the respective possible sends', () => {
    const writer = yaml.load(readFileSync(join(ROOT, '.github/workflows/integration.yml'), 'utf8')).jobs.integration;
    expect(writer['timeout-minutes']).toBe(30);
    const commands = writer.steps.map(step => step.run ?? '');
    expect(commands.indexOf('node scripts/run-trusted-integration.js --prove-project-ref-refusal'))
      .toBeLessThan(commands.indexOf('node scripts/run-trusted-integration.js --preflight-only'));
    expect(commands.indexOf('node scripts/run-trusted-integration.js --preflight-only')).toBeLessThan(commands.indexOf('npm ci'));
    const childIndex = commands.indexOf('node scripts/run-trusted-integration.js');
    expect(writer.steps[childIndex].shell).toBe('node scripts/run-shared-redis-recovery.js supervise {0}');
    expect(writer.steps[childIndex - 1].uses.startsWith('actions/upload-artifact@')).toBe(true);
    const uploadBudgetMs = writer.steps.slice(childIndex + 1)
      .reduce((total, step) => total + step['timeout-minutes'] * 60000, 0);
    expect(WRITER_LIMITS.durationMs + WRITER_LIMITS.stopMs + uploadBudgetMs)
      .toBeLessThan(writer['timeout-minutes'] * 60000);
    const recovery = yaml.load(readFileSync(join(ROOT, '.github/workflows/redis-recovery.yml'), 'utf8')).jobs.recovery;
    expect(recovery['timeout-minutes']).toBe(10);
    const execute = recovery.steps.findIndex(step => step.run === 'node scripts/run-shared-redis-recovery.js recover');
    expect(recovery.steps[execute - 1].with.name.startsWith('shared-redis-recovery-v1-')).toBe(true);
    expect(recovery.steps[execute]['continue-on-error']).toBeUndefined();
    expect(recovery.steps.filter(step => step.run).every(step => !step.run.includes('${{ inputs.'))).toBe(true);
  });
});
