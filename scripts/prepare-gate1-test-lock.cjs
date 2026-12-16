'use strict';
/* global __dirname, process */

/** Prepare the frozen static runner's test data without checking out or installing historical code. */
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const runner = require('./gate1-ci-tools/main-8c68fd9e-static-attempt-1/qualify-static.cjs');

const ROOT = path.resolve(__dirname, '..');
const LIMIT = 1024 * 1024;
const FOLDERS = ['.tmp', 'worktrees', 'gate1-main-8c68fd9e-compiled'];

/** Resolve the fixture under the repository root, refusing links and creating only missing directories. */
function fixturePath(root) {
  let directory = root;
  for (const name of FOLDERS) {
    directory = path.join(directory, name);
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) fs.mkdirSync(directory);
    else if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe fixture directory.');
  }
  return path.join(directory, 'package-lock.json');
}

/** Read only the pinned Git blob locally. A shallow clone may need the historical commit first. */
function committedLock(root) {
  try {
    return childProcess.execFileSync('git', ['cat-file', 'blob', runner.SOURCE + ':package-lock.json'], {
      cwd: root, windowsHide: true, timeout: 10000, maxBuffer: LIMIT,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    throw new Error('Cannot read the historical lockfile. Check Git and see README.md for shallow clones.');
  }
}

/**
 * Verify a Windows or LF checkout using the static test's normalization. For a missing fixture,
 * verify the exact Git bytes first, then create exclusively so no concurrent file is overwritten.
 * The CLI uses the repository root. Tests supply an isolated root and mock the Git read.
 */
function prepareGate1TestLock(root = ROOT) {
  const file = fixturePath(root);
  if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    const existing = runner.readBounded(file, LIMIT).toString('utf8').replace(/\r\n/g, '\n');
    if (runner.sha(existing) !== runner.LOCK) {
      throw new Error('Historical lockfile mismatch. Existing fixture left untouched.');
    }
    return 'verified';
  }
  const bytes = committedLock(root);
  if (runner.sha(bytes) !== runner.LOCK) throw new Error('Historical Git blob failed verification.');
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  return 'created';
}

if (require.main === module) {
  try {
    process.stdout.write('Gate 1 test lockfile ' + prepareGate1TestLock() + '.\n');
  } catch (error) {
    const message = error.code ? 'Check the fixture path and permissions. No overwrite attempted.' : error.message;
    process.stderr.write('Gate 1 test setup failed. ' + message + '\n');
    process.exitCode = 1;
  }
}

module.exports = { prepareGate1TestLock };
