const { createHash } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { mkdirSync, openSync, closeSync, readSync, readFileSync, writeFileSync, unlinkSync, statSync, lstatSync, fstatSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const {
  WRITER_WORKFLOW, LIMITS, startSchema, stopSchema,
  refuse, parse, parseJson, readPolicy, executionContext, createGitHubReader,
  verifyRun, excludeOtherRuns, findArtifacts, writerArtifactNames, writerIdentity,
  verifyWriterReceipts, inspectRecovery, recoverNamespaces,
} = require('../src/testSupport/sharedRedisRecoveryAdapter');

const ROOT = resolve(__dirname, '..');
const DIRECTORY = join(ROOT, '.tmp', 'shared-redis-recovery');
const CONTRACT_FILES = Object.freeze([
  '.github/workflows/integration.yml', 'scripts/run-trusted-integration.js',
  'scripts/run-shared-redis-recovery.js', 'src/testSupport/sharedRedisRecoveryAdapter.js',
  'src/testSupport/sharedRedisRecovery.js', 'src/testSupport/sharedRedisIntegration.js',
  'src/testSupport/redisTestKey.js',
]);
const WRITER_LIMITS = Object.freeze({ durationMs: 25 * 60 * 1000, stopMs: 5000, outputBytes: 1024 * 1024 });

/** Fingerprint only reviewed source files; no environment, build artifact or credential is read. */
function contractDigest(root = ROOT) {
  const hash = createHash('sha256');
  for (const name of CONTRACT_FILES) hash.update(name).update('\0').update(readFileSync(join(root, name))).update('\0');
  return hash.digest('hex');
}

/** Read a small regular JSON receipt; never accept a symlink, arbitrary file or provider-sized payload. */
function readReceipt(path) {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink()) refuse('receipt_bound');
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > LIMITS.receiptBytes
      || info.ino !== before.ino || info.dev !== before.dev) refuse('receipt_bound');
    const buffer = Buffer.alloc(LIMITS.receiptBytes + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > LIMITS.receiptBytes) refuse('receipt_bound');
    return parseJson(buffer.subarray(0, bytes).toString('utf8'));
  } finally { closeSync(fd); }
}

/** Write a new bounded receipt without replacing any prior attempt or retaining secret inputs. */
function writeReceipt(name, value, directory = DIRECTORY) {
  mkdirSync(directory, { recursive: true });
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > LIMITS.receiptBytes) refuse('receipt_bound');
  writeFileSync(join(directory, name), text, { flag: 'wx', mode: 0o600 });
}

/** Use an atomic OS file claim across Node processes; stale ownership requires operator review. */
function claimProcessLock(directory = DIRECTORY) {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'process.lock');
  let fd;
  try { fd = openSync(path, 'wx', 0o600); } catch { return refuse('process_already_owned'); }
  closeSync(fd);
  let released = false;
  return () => {
    if (!released) { unlinkSync(path); released = true; }
  };
}

/** Retain only numeric Jest aggregate counts; all arbitrary child output is discarded in memory. */
function createSummaryReader() {
  const summary = {};
  const streams = { stdout: { pending: '', dropping: false }, stderr: { pending: '', dropping: false } };
  let bytes = 0;
  return {
    /** Share the byte cap while keeping each pipe's partial lines and oversized-line state separate. */
    push(chunk, stream = 'stdout') {
      bytes += chunk.length;
      if (bytes > WRITER_LIMITS.outputBytes) return false;
      const state = streams[stream];
      for (const character of chunk.toString('utf8')) {
        if (character === '\n') {
          if (!state.dropping) {
            const line = stripVTControlCharacters(state.pending).trim();
            const match = /^(Test Suites|Tests):\s*((?:\d+ (?:passed|failed|skipped|todo), )*\d+ total)$/.exec(line);
            if (match) {
              const counts = { passed: 0, failed: 0, skipped: 0, todo: 0, total: 0 };
              for (const part of match[2].split(', ')) {
                const [count, key] = part.split(' ');
                counts[key] = Number(count);
              }
              if (counts.total <= 100000 && counts.total === counts.passed + counts.failed + counts.skipped + counts.todo) {
                summary[match[1] === 'Tests' ? 'tests' : 'suites'] = counts;
              }
            }
          }
          state.pending = ''; state.dropping = false;
        } else if (!state.dropping) {
          state.pending += character;
          if (state.pending.length > 512) { state.pending = ''; state.dropping = true; }
        }
      }
      return true;
    },
    /** Return counts only, not the discarded output or trailing partial line. */
    result() { return { ...summary }; },
  };
}

/** Launch the serial runner within the remaining job budget and prove its POSIX process group exits. */
async function superviseWriter({ env, policy, signal, spawnProcess = spawn, kill = process.kill.bind(process),
  platform = process.platform, durationMs = WRITER_LIMITS.durationMs, stopMs = WRITER_LIMITS.stopMs,
  deadlineMs = Date.now() + durationMs }) {
  if (platform !== 'linux' || signal?.aborted) refuse('writer_platform_or_cancellation');
  const childEnv = { ...env };
  for (const name of ['SHARED_REDIS_RECOVERY_POLICY', 'GITHUB_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']) {
    delete childEnv[name];
  }
  const summary = createSummaryReader();
  let child;
  let timer;
  let poll;
  let cancellationTimer;
  let exited = false;
  let closed = false;
  let exitCode = null;
  let cancelled = false;
  let completed = false;
  let onAbort;
  try {
    return await new Promise((resolveResult) => {
      /** Resolve once with actual process-group absence, not a terminal workflow status or elapsed delay. */
      function finish(writerStopped) {
        if (completed) return;
        completed = true;
        resolveResult({ writerStopped, cancelled, exitCode, testSummary: summary.result() });
      }
      /** Send only to the validated group created here; never signal the supervisor or a reused arbitrary PID. */
      function signalGroup(name) {
        if (Number.isSafeInteger(child?.pid) && child.pid > 1) {
          try { kill(-child.pid, name); } catch { /* The later absence check owns the stop decision. */ }
        }
      }
      /** Independently observe group absence after the leader closes; permission failures remain unknown. */
      function checkStopped() {
        if (!exited || !Number.isSafeInteger(child?.pid)) return false;
        try { kill(-child.pid, 0); }
        catch (error) {
          if (error?.code === 'ESRCH') {
            if (closed) finish(true);
            return true;
          }
        }
        return false;
      }
      /** Bound cancellation and force termination; failure to observe absence emits no stopped-writer receipt. */
      onAbort = () => {
        if (cancelled || completed) return;
        cancelled = true;
        signalGroup('SIGKILL');
        cancellationTimer = setTimeout(() => finish(false), stopMs);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); finish(false); return; }
      if (Date.now() >= Date.parse(policy.expiresAt)) refuse('policy_expired');
      if (!Number.isFinite(deadlineMs) || Date.now() >= deadlineMs) refuse('writer_deadline_elapsed');
      try {
        child = spawnProcess(process.execPath, [join(ROOT, 'scripts', 'run-trusted-integration.js')], {
          cwd: ROOT, env: childEnv, detached: true, shell: false,
          stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        });
      } catch { finish(false); return; }
      child.once('error', () => { onAbort(); });
      child.once('exit', (code) => {
        exited = true;
        exitCode = Number.isInteger(code) && code >= 0 && code <= 255 ? code : null;
        // A descendant can hold the pipes open after leader exit; do not wait for close to kill it.
        if (!checkStopped()) onAbort();
      });
      child.once('close', (code) => {
        exited = true;
        closed = true;
        exitCode = Number.isInteger(code) && code >= 0 && code <= 255 ? code : null;
        checkStopped();
        // A descendant outliving the serial runner cannot retain namespace ownership.
        if (!completed) onAbort();
      });
      child.stdout.on('data', chunk => { if (!summary.push(chunk, 'stdout')) onAbort(); });
      child.stderr.on('data', chunk => { if (!summary.push(chunk, 'stderr')) onAbort(); });
      child.stdout.on('error', onAbort); child.stderr.on('error', onAbort);
      poll = setInterval(checkStopped, 25);
      timer = setTimeout(onAbort, Math.max(0, Math.min(durationMs, deadlineMs - Date.now())));
    });
  } finally {
    clearTimeout(timer); clearTimeout(cancellationTimer); clearInterval(poll);
    signal?.removeEventListener('abort', onAbort);
    child?.stdout?.destroy(); child?.stderr?.destroy();
    // Dropping local handles allows failure reporting; it does not prove group termination.
    child?.unref();
  }
}

/** Resolve the approved source and live GitHub context without reading any credential file. */
function executionInputs(env, role, signal) {
  const policy = readPolicy(env);
  const localSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 }).trim();
  const context = executionContext(env, role, policy, localSha);
  const github = createGitHubReader(env.GITHUB_TOKEN, { signal });
  return { policy, context, github, signal };
}

/** Prepare a start receipt before the workflow durably uploads it and before any test child exists. */
async function prepareWriter(inputs) {
  const { policy, context, github } = inputs;
  await verifyRun(github, context, policy, false);
  await excludeOtherRuns(github, WRITER_WORKFLOW, policy.approvedAt, context.runId);
  const receipt = { ...writerIdentity(context, policy, contractDigest()), schemaVersion: 1,
    kind: 'writer_start', createdAt: new Date().toISOString(), suites: ['redis', 'rate-limit', 'full-pipeline'] };
  writeReceipt('start.json', parse(startSchema, receipt, 'invalid_start_receipt'));
}

/** Validate the custom-shell command and persisted start identity before supervising the exact runner. */
async function runWriter(inputs, commandFile, env) {
  const { context, policy, github, signal } = inputs;
  const directory = inputs.directory ?? DIRECTORY;
  const supervise = inputs.supervise ?? superviseWriter;
  if (statSync(commandFile).size > 256
    || readFileSync(commandFile, 'utf8').trim() !== 'node scripts/run-trusted-integration.js') refuse('writer_command');
  const start = parse(startSchema, readReceipt(join(directory, 'start.json')), 'invalid_start_receipt');
  const expected = writerIdentity(context, policy, contractDigest());
  for (const [key, value] of Object.entries(expected)) if (start[key] !== value) refuse('receipt_mismatch');
  const run = await verifyRun(github, context, policy, false);
  await excludeOtherRuns(github, WRITER_WORKFLOW, policy.approvedAt, context.runId);
  await findArtifacts(github, context, [writerArtifactNames(context)[0]]);
  if (Date.now() >= Date.parse(policy.expiresAt)) refuse('policy_expired');
  // Setup, receipt uploads and metadata reads consume the same 25-minute job budget.
  const deadlineMs = Date.parse(run.jobStartedAt) + WRITER_LIMITS.durationMs;
  if (Date.now() >= deadlineMs) refuse('writer_deadline_elapsed');
  const release = claimProcessLock(directory);
  let stopped = false;
  try {
    const dispatch = { schemaVersion: 1, runId: context.runId, attempt: context.attempt };
    writeReceipt('writer-dispatched.json', dispatch, directory);
    let result;
    try { result = await supervise({ env, policy, signal, deadlineMs }); }
    catch (error) {
      const reason = ['policy_expired', 'writer_deadline_elapsed']
        .find(code => error?.message === `Shared Redis adapter: ${code}`);
      if (reason) {
        // Preserve the consumed claim and lock, but record that expiry prevented any spawn.
        writeFileSync(join(directory, 'writer-dispatched.json'), JSON.stringify({ ...dispatch, spawnPrevented: reason }));
      }
      throw error;
    }
    stopped = result.writerStopped;
    if (!stopped) refuse('writer_stop_unverified');
    const receipt = { ...expected, schemaVersion: 1, kind: 'writer_stop',
      stoppedAt: new Date().toISOString(), writerStopped: true, remoteOutcome: 'ambiguous',
      cancelled: result.cancelled, exitCode: result.exitCode };
    writeReceipt('stop.json', parse(stopSchema, receipt, 'invalid_stop_receipt'), directory);
    writeReceipt('test-counts.json', { schemaVersion: 1, ...result.testSummary }, directory);
    return result.cancelled ? 1 : (result.exitCode ?? 1);
  } finally { if (stopped) release(); }
}

/** Validate original run inputs and publish only numeric artifact IDs for pinned download actions. */
async function inspectForDownload(inputs, env) {
  const result = await inspectRecovery({ ...inputs,
    original: { runId: env.ORIGINAL_RUN_ID, attempt: env.ORIGINAL_RUN_ATTEMPT } });
  if (!env.GITHUB_OUTPUT) refuse('output_unavailable');
  writeFileSync(env.GITHUB_OUTPUT, `start-id=${result.artifactIds[0]}\nstop-id=${result.artifactIds[1]}\n`, { flag: 'a' });
}

/** Verify downloaded receipts before preparing or using the durable one-attempt claim. */
async function prepareRecovery(inputs, env, execute) {
  const { policy, context, github, signal } = inputs;
  const directory = inputs.directory ?? DIRECTORY;
  const recover = inputs.recover ?? recoverNamespaces;
  const { writer } = await inspectRecovery({ ...inputs,
    original: { runId: env.ORIGINAL_RUN_ID, attempt: env.ORIGINAL_RUN_ATTEMPT } });
  const expected = writerIdentity(writer, policy, contractDigest());
  verifyWriterReceipts(readReceipt(join(directory, 'writer-start', 'start.json')),
    readReceipt(join(directory, 'writer-stop', 'stop.json')), expected);
  const claim = { schemaVersion: 1, scope: 'namespace_cleanup_only', original: expected,
    recoveryRunId: context.runId, recoveryAttempt: context.attempt, recoverySourceSha: context.sourceSha };
  if (!execute) { writeReceipt('claim.json', claim, directory); return 0; }
  if (JSON.stringify(readReceipt(join(directory, 'claim.json'))) !== JSON.stringify(claim)) refuse('claim_mismatch');
  await findArtifacts(github, context, [`shared-redis-recovery-v1-${writer.runId}-${writer.attempt}`]);
  const release = claimProcessLock(directory);
  try {
    writeReceipt('recovery-dispatched.json', { schemaVersion: 1, runId: context.runId, attempt: context.attempt }, directory);
    // Revalidate the private target at the last boundary; do not reread files or credential stores.
    readPolicy(env);
    const report = await recover({ identity: writer, policy, signal });
    writeReceipt('result.json', report, directory);
    // All independent recovery retains remote ambiguity, including verified-absent slots.
    return 1;
  } finally { release(); }
}

/** Execute only named workflow phases; failure emits one static line, never a provider exception. */
async function runCli(argv = process.argv.slice(2), env = process.env) {
  const controller = new AbortController();
  let approvalTimer;
  /** Cancel the supervised child/transport without allowing the signal reason to enter evidence. */
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  try {
    const [mode, commandFile] = argv;
    if (!['prepare-writer', 'supervise', 'inspect', 'prepare-recovery', 'recover'].includes(mode)
      || argv.length !== (mode === 'supervise' ? 2 : 1)) refuse('invalid_command');
    const role = ['prepare-writer', 'supervise'].includes(mode) ? 'writer' : 'recovery';
    const inputs = executionInputs(env, role, controller.signal);
    const remaining = Date.parse(inputs.policy.expiresAt) - Date.now();
    if (remaining <= 0) refuse('policy_expired');
    approvalTimer = setTimeout(cancel, remaining);
    if (mode === 'prepare-writer') { await prepareWriter(inputs); return 0; }
    if (mode === 'supervise') return await runWriter(inputs, commandFile, env);
    if (mode === 'inspect') { await inspectForDownload(inputs, env); return 0; }
    return await prepareRecovery(inputs, env, mode === 'recover');
  } catch {
    process.stderr.write('Shared Redis executor refused or could not verify this operation.\n');
    return 1;
  } finally {
    clearTimeout(approvalTimer);
    process.off('SIGINT', cancel); process.off('SIGTERM', cancel);
  }
}

if (require.main === module) runCli().then(code => { process.exitCode = code; });

module.exports = { CONTRACT_FILES, WRITER_LIMITS, contractDigest, readReceipt, writeReceipt,
  claimProcessLock, createSummaryReader, superviseWriter, prepareWriter, runWriter, prepareRecovery, runCli };
