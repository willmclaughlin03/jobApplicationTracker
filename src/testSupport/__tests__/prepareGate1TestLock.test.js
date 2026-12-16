/** Exercise fixture creation and refusal paths without depending on a local copy of historical Git data. */
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const runner = require('../../../scripts/gate1-ci-tools/main-8c68fd9e-static-attempt-1/qualify-static.cjs');
const { prepareGate1TestLock } = require('../../../scripts/prepare-gate1-test-lock.cjs');

const LOCK = Buffer.from('{"lockfileVersion":3}\n');
const scratch = path.resolve(__dirname, '../../../.tmp');
let root;
let file;
let git;

/** Use an isolated root and a deterministic Git response so tests also work in shallow clones. */
beforeEach(() => {
  fs.mkdirSync(scratch, { recursive: true });
  root = fs.mkdtempSync(path.join(scratch, 'gate1-lock-test-'));
  file = path.join(root, '.tmp/worktrees/gate1-main-8c68fd9e-compiled/package-lock.json');
  jest.replaceProperty(runner, 'LOCK', runner.sha(LOCK));
  git = jest.spyOn(childProcess, 'execFileSync').mockReturnValue(LOCK);
});

/** Release the mocks before removing only this test's generated directory below the scratch root. */
afterEach(() => {
  jest.restoreAllMocks();
  if (path.dirname(root) !== scratch || !path.basename(root).startsWith('gate1-lock-test-')
    || fs.lstatSync(root).isSymbolicLink()) throw new Error('Invalid fixture directory');
  fs.rmSync(root, { recursive: true });
});

/** Create a missing fixture once, then reuse the exact bytes even if Git becomes unavailable. */
it('reads only the frozen lockfile and verifies a second run without Git', () => {
  expect(prepareGate1TestLock(root)).toBe('created');
  const [command, args, options] = git.mock.calls[0];
  expect(command).toBe('git');
  expect(args).toEqual(['cat-file', 'blob', runner.SOURCE + ':package-lock.json']);
  expect(options.cwd).toBe(root);
  expect(fs.readFileSync(file)).toEqual(LOCK);
  expect(prepareGate1TestLock(root)).toBe('verified');
  expect(git).toHaveBeenCalledTimes(1);
});

/** Historical Windows worktrees may have CRLF. Verify using the suite's normalization without rewriting. */
it('preserves an existing CRLF checkout byte for byte', () => {
  const crlf = LOCK.toString().replace(/\n/g, '\r\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, crlf);
  expect(prepareGate1TestLock(root)).toBe('verified');
  expect(fs.readFileSync(file, 'utf8')).toBe(crlf);
  expect(git).not.toHaveBeenCalled();
});

/** A stale checkout must remain intact even if Git could supply the matching blob. */
it('refuses to overwrite an existing mismatched fixture', () => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'different');
  expect(() => prepareGate1TestLock(root)).toThrow('mismatch');
  expect(fs.readFileSync(file, 'utf8')).toBe('different');
  expect(git).not.toHaveBeenCalled();
});

/** A directory at the lockfile path must never be replaced or used as a source. */
it('rejects a non-file at the fixture path', () => {
  fs.mkdirSync(file, { recursive: true });
  expect(() => prepareGate1TestLock(root)).toThrow('report_schema');
  expect(fs.statSync(file).isDirectory()).toBe(true);
  expect(git).not.toHaveBeenCalled();
});

/** Reject unexpected bytes before the first write. */
it('does not create a fixture when Git returns a different lockfile', () => {
  git.mockReturnValue(Buffer.from('unexpected'));
  expect(() => prepareGate1TestLock(root)).toThrow('failed verification');
  expect(fs.existsSync(file)).toBe(false);
});

/** Keep Git diagnostics private while pointing shallow clones to the documented preparation step. */
it('reports missing history without exposing the Git error', () => {
  git.mockImplementation(() => { throw new Error('private Git output'); });
  expect(() => prepareGate1TestLock(root)).toThrow(/^Cannot read the historical lockfile\. Check Git and see README\.md for shallow clones\.$/);
  expect(fs.existsSync(file)).toBe(false);
});

/** Model a competing writer between the initial lookup and exclusive create. */
it('preserves a file created concurrently', () => {
  git.mockImplementation(() => {
    fs.writeFileSync(file, 'concurrent');
    return LOCK;
  });
  expect(() => prepareGate1TestLock(root)).toThrow(/EEXIST/);
  expect(fs.readFileSync(file, 'utf8')).toBe('concurrent');
});

/** A directory junction must never redirect a write outside the fixture root. */
it('rejects a linked ancestor before reading Git', () => {
  const dest = path.join(root, 'other');
  fs.mkdirSync(dest);
  fs.symlinkSync(dest, path.join(root, '.tmp'), 'junction');
  expect(() => prepareGate1TestLock(root)).toThrow('Unsafe fixture directory');
  expect(fs.readdirSync(dest)).toEqual([]);
  expect(git).not.toHaveBeenCalled();
});
