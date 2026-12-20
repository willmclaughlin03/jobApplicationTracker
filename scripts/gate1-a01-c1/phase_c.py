"""One Windows A01 qualification. Only --c1 may launch Node's production build."""
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess as sp
import sys
import threading
import time

BASE = Path(__file__).absolute().parent
# Only the approved ignored working copy runs. Keep public source and local receipts separate.
REPO = BASE.parent.parent
TREE = REPO / '.tmp/worktrees/a01-redirect-qualification'
OLD = TREE.parent / 'a01-dev-dependencies'
MODS = TREE / 'node_modules'
RUN = BASE / 'runtime'
RESULT = BASE / 'result.json'
GUARD = BASE / 'guard.cjs'
NODE = Path(r'C:\Program Files\nodejs\node.exe')
GIT = Path(r'C:\Program Files\Git\cmd\git.exe')
REV = 'cd06ce41cec2268f587ded98a0a793038cfeae4a'
TREE_ID = 'fdb17bd83091feeabf377595b6c66fbb8467d77c'
LOCK = 'fa874ff39004bb3b119f2c7ae2a7f737bf20cb939e6f1252903fa347611001f5'
OLD_ID = 'vOkVyCJcBoW3GaL07J0sW'
START = time.monotonic()
END = START + 1800
EXPECTED = (36523, 555811301)
PIN = '375fad7f93c765169252357f32fb7dcf1dacd65e675ac9fcf786b19e58bb354c'
REPORT = {'commit': REV, 'tree': TREE_ID, 'lock': LOCK, 'attempts': 0,
          'automatedChecksPassed': False, 'ownerReviewRequired': True,
          'datedCorrespondence': {'staging': '036fcba4b2eada79afb6d134b0191e528a7d8814',
                                  'main': '7344121bc4787ee09d2767d8960872c629b9f13b',
                                  'source': '2026-12-20 handoff, no remote refresh'}}


class Stop(Exception):
    """Only fixed internal error classifications are eligible for reporting."""


# Reject drift with a fixed code, without disclosing paths, contents or exceptions.
def require(test, code):
    if not test:
        raise Stop(code)


# Bound preparatory work too, reserving the last 30 seconds for shutdown and reporting.
def remaining(limit=None):
    budget = min(END - 30, limit or END) - time.monotonic()
    require(budget > 0, 'deadline')
    return budget


# Accept only physical entries. Never open a dotenv file, profile, link or alias.
def ordinary(path):
    s = path.lstat()
    name = path.name.lower()
    require(not name.startswith('.env') and name not in {'.npmrc', '.netrc', 'credentials.json'},
            'sensitive_entry')
    require(not s.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT, 'reparse')
    require(stat.S_ISDIR(s.st_mode) or (stat.S_ISREG(s.st_mode) and s.st_nlink == 1), 'file_kind')
    return s


# Hash a regular file only after checking its type, for local integrity comparisons.
def digest(path):
    ordinary(path)
    with path.open('rb') as src:
        return hashlib.file_digest(src, 'sha256').hexdigest()


# Validate the approved roots and release files without trusting inherited Git options.
def anchor():
    require(BASE == REPO / '.tmp/a01-redirect-qualification' and sys.flags.isolated, 'launcher')
    for path in (REPO, REPO / '.tmp', BASE, TREE.parent, OLD, TREE, RUN):
        ordinary(path)
        require(path.resolve(strict=True) == path, 'root')
    require(digest(NODE) == 'c22d1c59a1f767a1ed0178445a027f2257d318c55430fc819d48f269586822b7',
            'node_changed')
    require((OLD / '.next/BUILD_ID').read_text().strip() == OLD_ID, 'retained_id')
    for p in TREE.iterdir():
        require(p.name.lower() not in {'.env', '.env.local', '.env.production', '.env.production.local',
                                       '.npmrc', '.yarnrc', '.yarnrc.yml'}, 'autoload')
    for root in (TREE, OLD):
        require(digest(root / 'package-lock.json') == '7f6c122904a927b2270d22cf920207908689da3d97fd6d772653a523670739d7'
                and digest(root / 'package.json') == '8ef44aa1f82e55cd081fc345877955e2986f4b3e0453c5966cd0539a725249cc',
                'checkout_manifest')


# Recompute the path/size/content fingerprint used during the one-time physical copy.
# Include empty directory names and every file. No creation, repair or copying at execution time.
def inventory(root):
    ordinary(root)
    total = files = 0
    summary = hashlib.sha256()
    pending = [root]
    while pending:
        remaining()
        for src in sorted(pending.pop().iterdir(), key=os.fspath):
            rel = src.relative_to(root)
            info = ordinary(src)
            summary.update(rel.as_posix().encode('utf8') + b'\0')
            if stat.S_ISDIR(info.st_mode):
                pending.append(src)
                summary.update(b'D')
                continue
            files += 1
            total += info.st_size
            require(files <= EXPECTED[0] and total <= EXPECTED[1], 'dependency_overflow')
            with src.open('rb') as stream:
                file_hash = hashlib.file_digest(stream, 'sha256').digest()
            summary.update(b'F' + info.st_size.to_bytes(8, 'little') + file_hash)
    require((files, total) == EXPECTED, 'dependency_totals')
    return summary.hexdigest()


# Compare independently read destination bytes with the retained snapshot. Never repair a partial copy.
def dependencies():
    original = inventory(OLD / 'node_modules')
    require(original == PIN and inventory(MODS) == PIN, 'dependency_mismatch')
    REPORT['dependencies'] = {'files': EXPECTED[0], 'bytes': EXPECTED[1], 'sha256': original}


# Create a new environment, pin OS paths and keep private temporary settings under RUN.
# No parent provider, npm, shell customization, diagnostic or Node startup variables pass through.
def environment():
    system = Path(r'C:\Windows')
    system32 = system / 'System32'
    env = {k: os.environ[k] for k in ('OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS')}
    require(env['OS'] == 'Windows_NT' and env['PROCESSOR_ARCHITECTURE'] == 'AMD64'
            and env['NUMBER_OF_PROCESSORS'].isdigit(), 'windows')
    env.update(SystemRoot=str(system), WINDIR=str(system), SystemDrive='C:',
               ComSpec=str(system32 / 'cmd.exe'), PATHEXT='.COM;.EXE;.BAT;.CMD',
               PATH=os.pathsep.join(map(str, (NODE.parent, system32, system))),
               HOME=str(RUN), USERPROFILE=str(RUN), HOMEDRIVE='C:', HOMEPATH=str(RUN)[2:],
               APPDATA=str(RUN), LOCALAPPDATA=str(RUN), TEMP=str(RUN), TMP=str(RUN),
               NODE_ENV='production', CI='1', NEXT_TELEMETRY_DISABLED='1',
               NEXT_TRACE_UPLOAD_DISABLED='1', NEXT_IGNORE_INCORRECT_LOCKFILE='1',
               NEXT_DISABLE_SWC_WASM='1', BILLING_CHECKOUT_DISABLED='true',
               NEXT_SWC_PATH=str(RUN / 'empty-swc-cache'), npm_config_offline='true',
               npm_config_registry='https://registry.invalid/', npm_config_cache=str(RUN / 'npm'),
               NEXT_PUBLIC_SUPABASE_URL='https://a01-' + secrets.token_hex(12) + '.invalid',
               NEXT_PUBLIC_SUPABASE_ANON_KEY='a01-public-' + secrets.token_hex(20),
               SUPABASE_SERVICE_ROLE_KEY='a01-service-' + secrets.token_hex(20),
               CSRF_SECRET='a01-csrf-' + secrets.token_hex(24))
    return env


# Select the unique synthetic literals in fixed public/public/private/private order.
def markers(env):
    values = [env[k].encode('ascii') for k in ('NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
                                               'SUPABASE_SERVICE_ROLE_KEY', 'CSRF_SECRET')]
    require(len(set(values)) == 4 and len(values[3]) >= 32 and values[0].endswith(b'.invalid'), 'inputs')
    return values


# Read the pinned checkout without lazy fetches, index refresh or user Git configuration.
def source(env, built=False):
    anchor()
    options = dict(env, GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GIT_NO_LAZY_FETCH='1',
                   GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0')

    # Suppress raw Git output. Only a verified local blob or fixed correspondence boolean leaves this check.
    def git(*args):
        p = sp.run([GIT, '-c', 'core.autocrlf=true', '-c', 'core.fsmonitor=false', *args],
                   cwd=TREE, env=options, stdin=sp.DEVNULL, capture_output=True, timeout=min(30, remaining()))
        require(p.returncode == 0, 'git')
        return p.stdout

    require(git('rev-parse', 'HEAD', 'HEAD^{tree}').splitlines() == [REV.encode(), TREE_ID.encode()]
            and git('branch', '--show-current').strip() == b'chore/a01-redirect-qualification', 'target')
    require(hashlib.sha256(git('show', 'HEAD:package-lock.json')).hexdigest() == LOCK, 'git_lock')
    accepted = {b'!! node_modules/'}
    if built:
        accepted.add(b'!! .next/')
    require(set(git('status', '--porcelain=v1', '--ignored', '--untracked-files=normal').splitlines())
            == accepted and os.path.lexists(TREE / '.next') == built, 'worktree')


# Get adapter status locally without probes, addresses or identifiers. A physical disconnect
# and the operator's continuous supervision are mandatory even when these snapshots pass.
def offline(env):
    exe = Path(env['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    script = """$ErrorActionPreference='Stop'
    $loop=$false
    foreach($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()){
      if ($adapter.NetworkInterfaceType -eq 'Loopback') {
        if ($adapter.OperationalStatus -eq 'Up') { $loop=$true }
      } elseif ($adapter.OperationalStatus -notin @('Down','NotPresent','LowerLayerDown')) { exit 2 }
    }
    if (-not $loop) { exit 3 }
    exit 0"""
    proc = sp.run([exe, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], env=env,
                  cwd=RUN, stdin=sp.DEVNULL, capture_output=True, timeout=min(15, remaining()))
    require(proc.returncode == 0 and not proc.stderr, 'external_connectivity_uncertain')
    REPORT['offlineSnapshots'] = REPORT.get('offlineSnapshots', 0) + 1


# Windows x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION and its two fixed layout components.
class Basic(c.Structure):
    _fields_ = [('times', c.c_int64 * 2), ('flags', w.DWORD), ('minimum', c.c_size_t),
                ('maximum', c.c_size_t), ('active', w.DWORD), ('affinity', c.c_size_t),
                ('priority', w.DWORD), ('scheduling', w.DWORD)]


class Limits(c.Structure):
    _fields_ = [('basic', Basic), ('io', c.c_uint64 * 6), ('processMemory', c.c_size_t),
                ('jobMemory', c.c_size_t), ('processPeak', c.c_size_t), ('jobPeak', c.c_size_t)]


# Bind only process accounting and cleanup operations; no firewall or token changes.
def kernel():
    dll = c.WinDLL('kernel32', use_last_error=True)
    for name, result, argtypes in [
        ('CreateJobObjectW', w.HANDLE, [w.LPVOID, w.LPCWSTR]),
        ('SetInformationJobObject', w.BOOL, [w.HANDLE, c.c_int, w.LPVOID, w.DWORD]),
        ('QueryInformationJobObject', w.BOOL, [w.HANDLE, c.c_int, w.LPVOID, w.DWORD, w.LPVOID]),
        ('AssignProcessToJobObject', w.BOOL, [w.HANDLE, w.HANDLE]),
        ('TerminateJobObject', w.BOOL, [w.HANDLE, w.UINT]),
        ('CloseHandle', w.BOOL, [w.HANDLE]),
    ]:
        method = getattr(dll, name)
        method.argtypes, method.restype = argtypes, result
    return dll


# Fail closed if active-process, aggregate committed-memory and kill-on-close limits don't stick.
def set_limits(api, handle):
    require(c.sizeof(Limits) == 144 and c.sizeof(Basic) == 64, 'job_layout')
    limits = Limits()
    limits.basic.flags = 0x8 | 0x200 | 0x2000
    limits.basic.active = 32
    limits.jobMemory = 8 * 1024**3
    require(api.SetInformationJobObject(handle, 9, c.byref(limits), c.sizeof(limits)), 'job_limits')
    current = Limits()
    require(api.QueryInformationJobObject(handle, 9, c.byref(current), c.sizeof(current), None)
            and current.basic.flags & limits.basic.flags == limits.basic.flags
            and current.basic.active == 32 and current.jobMemory == limits.jobMemory, 'job_readback')


# JOBOBJECT_BASIC_ACCOUNTING_INFORMATION has four LARGE_INTEGER and four DWORD fields.
# Read ActiveProcesses to verify that all descendants have gone before proceeding.
def active(api, handle):
    data = (w.DWORD * 12)()
    require(api.QueryInformationJobObject(handle, 1, data, c.sizeof(data), None), 'job_accounting')
    return data[10]


# Drain both streams concurrently and discard unbounded input. No console or file receives raw bytes.
def drain(pipe, output, failed):
    try:
        with pipe:
            while chunk := pipe.read1(65536):
                if len(output) + len(chunk) > 8 * 1024**2:
                    failed.set()
                    return
                output.extend(chunk)
    except Exception:
        failed.set()


# Count literals on the joined chunks of a single output stream; retain only counts.
def counts(data, values):
    return [data.count(value) for value in values]


# Record sanitized output classifications. Unrecognized output remains private, never copied verbatim.
def classify(name, streams, env, result):
    checks = markers(env)
    hits = [sum(pair) for pair in zip(*(counts(buf, checks) for buf in streams))]
    result['markers'] = hits
    result['bytes'] = list(map(len, streams))
    require(not any(hits[2:]), 'server_marker_output')
    text = b'\n'.join(streams).lower()
    result['warningLines'] = sum(b'warn' in line or b'\xe2\x9a\xa0' in line for line in text.splitlines())
    result['react18'] = b'react 18' in text
    result['middlewareDeprecation'] = b'middleware' in text and b'deprecat' in text
    match = re.search(rb'guard_check_(\d{1,5})\b', text)
    if match:
        result['guardLine'] = int(match[1])
    require(not any(token in text for token in (b'downloading swc', b'installing dependencies',
                b'patching...', b'err_require_esm', b'failed to load external module',
                b'cannot find module', b'getaddrinfo', b'enetunreach', b'fetch failed')), 'unexpected_activity')
    if name == 'build' and result['exit'] == 0:
        require(b'turbopack' in text, 'bundler')


# The Python relay blocks on a private byte before it can spawn Node. Assign that relay to a
# non-inheritable job first, so even early Node descendants are covered. Never retry the command.
def node_step(name, args, env):
    api = kernel()
    job = api.CreateJobObjectW(None, None)
    require(job, 'job_create')
    relay = ("import subprocess,sys; sys.exit(subprocess.call(sys.argv[1:], stdin=subprocess.DEVNULL)"
             " if sys.stdin.buffer.read(1)==b'1' else 125)")
    child, assigned = None, False
    step = REPORT.setdefault('steps', {})[name] = {'empty': False}
    start = time.monotonic()
    deadline = start + (600 if name == 'build' else 90)
    streams = [bytearray(), bytearray()]
    failed = threading.Event()
    readers = []
    try:
        set_limits(api, job)
        child = sp.Popen([sys.executable, '-I', '-S', '-B', '-c', relay, NODE, *args],
                         stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, env=env, cwd=TREE,
                         creationflags=sp.CREATE_NO_WINDOW, close_fds=True)
        assigned = bool(api.AssignProcessToJobObject(job, int(child._handle)))
        require(assigned and active(api, job) == 1, 'job_assignment')
        for pipe, buf in zip((child.stdout, child.stderr), streams):
            reader = threading.Thread(target=drain, args=(pipe, buf, failed), daemon=True)
            reader.start()
            readers.append(reader)
        if name == 'build':
            require(REPORT['attempts'] == 0, 'attempt_consumed')
            REPORT['attempts'] = 1
            save()
        remaining(deadline)
        child.stdin.write(b'1')
        child.stdin.close()
        while child.poll() is None:
            require(not failed.is_set(), 'output_limit')
            time.sleep(min(0.1, remaining(deadline)))
        step['exit'] = child.returncode
        settle = min(deadline, time.monotonic() + 5)
        while active(api, job):
            time.sleep(min(0.05, remaining(settle)))
        for reader in readers:
            reader.join(remaining(deadline))
            require(not reader.is_alive() and not failed.is_set(), 'capture')
        classify(name, streams, env, step)
        require(child.returncode == 0, name + '_failed')
        if name == 'native':
            summary = json.loads(streams[0])
            require(summary['native'] is True and summary['installed'] == 788
                    and summary['declared'] == 31 and summary['optionalAbsent'] == 68, 'native_summary')
            step.update(node='22.18.0', npmInvoked=False, next='16.5.2', sharp='0.35.6', vips='8.18.8',
                        swc='16.5.2', declared=31, installed=788, optionalAbsent=68)
        if name == 'artifacts':
            data = json.loads(streams[0])
            require(re.fullmatch(r'[a-zA-Z0-9_-]{8,80}', data['id'])
                    and data['id'] == (TREE / '.next/BUILD_ID').read_text().strip(), 'build_id')
            step.update(id=data['id'], publicPages=10, protectedPages=6, protectedApis=13,
                        publicCookieApis=2, publicOtherApis=2, dataPaths=13, protectedModules=6,
                        framework=3, headers=6, middleware='nodejs', internalSlash=308,
                        matcherPages=16, matcherData=13, matcherExclusions=22, confinedRoots=True)
    finally:
        try:
            if child and not assigned:
                child.kill()
            if assigned and active(api, job):
                require(api.TerminateJobObject(job, 124), 'job_stop')
                cutoff = time.monotonic() + 5
                while active(api, job) and time.monotonic() < cutoff:
                    time.sleep(0.05)
            if child:
                child.wait(timeout=5)
            step['empty'] = active(api, job) == 0
            require(step['empty'], 'job_unresolved')
        finally:
            step['seconds'] = round(time.monotonic() - start, 3)
            require(api.CloseHandle(job), 'job_close')


# Walk only ordinary files, recording Next's generated package junctions separately. Verify each
# exact destination against the private copy before any file or trace is followed through it.
def output_files(root, targets):
    ordinary(root)
    stack = [root]
    while stack:
        remaining()
        for path in stack.pop().iterdir():
            info = path.lstat()
            if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                rel = path.relative_to(root)
                require(root == TREE / '.next' and path.is_junction() and rel.parts[0] == 'node_modules'
                        and len(rel.parts) in (2, 3) and re.search(r'-[0-9a-f]{16}$', path.name), 'output_link')
                expected = TREE / rel.with_name(path.name[:-17])
                require(expected.is_relative_to(MODS) and path.resolve(strict=True) == expected
                        and expected.resolve(strict=True) == expected
                        and stat.S_ISDIR(ordinary(expected).st_mode), 'link_target')
                targets.add(expected)
            elif stat.S_ISDIR(ordinary(path).st_mode):
                stack.append(path)
            else:
                yield path


# Inspect literal bytes in a bounded stream; a retained tail counts matches spanning reads exactly once.
def inspect_bytes(stream, values):
    size = 0
    total = [0] * len(values)
    tails = [b''] * len(values)
    while buf := stream.read(1024 * 1024):
        remaining()
        size += len(buf)
        for index, token in enumerate(values):
            combined = tails[index] + buf
            total[index] += combined.count(token)
            tails[index] = combined[1-len(token):]
    return size, total


# Resolve relative Next trace entries against their declaring file. A directory is valid for
# generated package junctions; the canonical destination must stay in this exact checkout.
def trace_count(path):
    rows = json.loads(path.read_bytes())['files']
    require(isinstance(rows, list), 'trace_shape')
    for rel in rows:
        require(isinstance(rel, str) and rel and not Path(rel).anchor and ':' not in rel, 'trace_path')
        candidate = Path(os.path.abspath(path.parent / rel))
        require(candidate.is_relative_to(TREE) and candidate.resolve(strict=True).is_relative_to(TREE),
                'trace_escape')
    return len(rows)


# Keep public and server-only hit counts, physical byte totals, and separate approved package coverage.
# No raw asset, token, diagnostic or untrusted path is included in the evidence.
def artifacts(env):
    output = TREE / '.next'
    targets = set()
    values = markers(env)
    font = digest(TREE / 'src/client/styles/fonts/InterVariable.woff2')
    report = REPORT['scan'] = {'unreadable': 0, 'css': 0, 'font': 0, 'traces': 0,
                               'traceReferences': 0, 'scope': 'literal_next_and_local_package_targets'}
    for group in ('physical', 'packages'):
        stats = report[group] = {'files': 0, 'bytes': 0, 'markers': [0] * 4}
        for folder in ([output] if group == 'physical' else sorted(targets)):
            for path in output_files(folder, targets):
                try:
                    with path.open('rb') as stream:
                        size, hits = inspect_bytes(stream, values)
                except OSError:
                    report['unreadable'] += 1
                    continue
                stats['files'] += 1
                stats['bytes'] += size
                stats['markers'] = [a + b for a, b in zip(stats['markers'], hits)]
                if group == 'physical' and path.is_relative_to(output / 'static'):
                    if size and path.suffix == '.css':
                        report['css'] += 1
                    if path.suffix == '.woff2' and digest(path) == font:
                        report['font'] += 1
    report['packageTargets'] = len(targets)
    require(report['unreadable'] == 0 and report['font'] and report['css'], 'scan_coverage')
    require(not any(report[g]['markers'][i] for g in ('physical', 'packages') for i in (2, 3)),
            'server_marker_artifact')
    require(all(report['physical']['markers'][:2]), 'public_markers_missing')
    for path in output_files(output, set()):
        if path.name.endswith('.nft.json'):
            report['traceReferences'] += trace_count(path)
            report['traces'] += 1
    require(report['traces'] == 39 and report['traceReferences'] > 0, 'trace_coverage')


# Persist only sanitized fields in the exclusively reserved file. An interrupted receipt still
# consumes authorization. Never re-open an existing result to start another attempt.
def save():
    ordinary(RESULT)
    REPORT['elapsed'] = round(time.monotonic() - START, 3)
    with RESULT.open('r+b') as file:
        file.write(json.dumps(REPORT, indent=2).encode('ascii'))
        file.truncate()
        file.flush()
        os.fsync(file.fileno())


# Require owner attestation and a one-shot reservation. Stop before any server or HTTP lifecycle.
def c1():
    require(sys.stdin.isatty() and not os.path.lexists(RESULT), 'console_or_existing_receipt')
    require(input('External uplinks physically disconnected and offline C1 approved? Type OFFLINE C1: ')
            == 'OFFLINE C1', 'cancelled')
    anchor()
    require(not any(RUN.iterdir()), 'runtime_not_empty')
    RESULT.touch(exist_ok=False)
    REPORT['startedUTC'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    REPORT['ownerOfflineAttestation'] = True
    REPORT['networkEvidence'] = 'operator_disconnect_and_adapter_snapshots_only'
    REPORT['serverStartedByRunner'] = False
    REPORT['appRequestsByRunner'] = 0
    REPORT['helpers'] = [digest(Path(__file__)), digest(GUARD)]
    save()
    try:
        env = environment()
        offline(env)
        source(env)
        dependencies()
        offline(env)
        node_step('native', [GUARD, '--preflight'], env)
        node_step('preflight', ['scripts/validate-build-env.js'], env)
        source(env)
        require(not os.path.lexists(RUN / 'empty-swc-cache'), 'swc_cache')
        offline(env)
        node_step('build', ['node_modules/next/dist/bin/next', 'build'], env)
        offline(env)
        source(env, True)
        require(not os.path.lexists(RUN / 'empty-swc-cache') and inventory(MODS) == PIN, 'installation_drift')
        artifacts(env)
        node_step('protected', ['scripts/check-protected-page-build.js'], env)
        node_step('artifacts', [GUARD, '--artifacts'], env)
        source(env, True)
        offline(env)
        remaining()
        REPORT['checksComplete'] = True
    except BaseException as exc:
        REPORT['stop'] = str(exc) if isinstance(exc, Stop) else type(exc).__name__
    finally:
        try:
            anchor()
            require(all(row['empty'] for row in REPORT.get('steps', {}).values()), 'unresolved_process')
            require(RUN == BASE / 'runtime' and RUN.resolve(strict=True) == RUN, 'cleanup_path')
            for _ in output_files(RUN, set()):
                pass
            shutil.rmtree(RUN)
            REPORT['runtimeRemoved'] = not os.path.lexists(RUN)
            REPORT['automatedChecksPassed'] = bool(REPORT.get('checksComplete') and REPORT['runtimeRemoved']
                                                   and time.monotonic() < END)
        except BaseException as exc:
            REPORT['cleanupStop'] = str(exc) if isinstance(exc, Stop) else type(exc).__name__
        REPORT['endedUTC'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        save()
    print(json.dumps(REPORT))
    require(REPORT['automatedChecksPassed'], 'review_receipt')


# Test scanner boundaries and attribution failures using memory only. No build, network or job creation.
def fixtures():
    import io
    env = environment()
    values = markers(env)
    stream = b'.' * (1024**2-5) + b'.'.join(values) + values[1]
    require(inspect_bytes(io.BytesIO(stream), values) == (len(stream), [1, 2, 1, 1]), 'scan_fixture')
    require(c.sizeof(Limits) == 144 and Limits.jobMemory.offset == 120
            and Basic.active.offset == 40 and c.sizeof(Basic) == 64, 'abi_fixture')
    for streams, reason in [([values[2], b''], 'server_marker_output'),
                            ([b'', b'Downloading swc package'], 'unexpected_activity')]:
        try:
            classify('fixture', streams, env, {})
        except Stop as error:
            require(str(error) == reason, 'bad_fixture_failure')
        else:
            raise Stop('unrejected_fixture')


# Offline validation mode loads only the helper and package metadata. No app imports or worker tests.
def validate():
    fixtures()
    env = environment()
    source(env)
    dependencies()
    for mode in ('syntax', 'fixtures'):
        args = [NODE, '--check', GUARD] if mode == 'syntax' else [NODE, GUARD, '--selftest']
        check = sp.run(args, cwd=TREE, env=env, capture_output=True, stdin=sp.DEVNULL, timeout=90)
        if check.returncode:
            line = re.fullmatch(rb'guard_check_(\d{1,5})', check.stderr)
            raise Stop('guard_' + (line[1].decode() if line else mode))
        if mode == 'fixtures':
            info = json.loads(check.stdout)
            require(info['native'] is False and info['declared'] == 31, 'module_selftest')
    require(not os.path.lexists(RESULT) and not any(RUN.iterdir()), 'preparation_drift')
    source(env)
    print(json.dumps({'offlineValidation': True, 'dependencies': REPORT['dependencies'],
                      'declared': 31, 'installed': 788, 'optionalAbsent': 68, 'attempts': 0}))


if __name__ == '__main__':
    try:
        require(BASE == REPO / '.tmp/a01-redirect-qualification', 'launcher')
        require(sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode, 'python_flags')
        require(len(sys.argv) == 2 and sys.argv[1] in ('--validate', '--c1'), 'mode')
        if sys.argv[1] == '--validate':
            validate()
        else:
            c1()
    except BaseException as exc:
        sys.exit(str(exc) if isinstance(exc, Stop) else type(exc).__name__)
