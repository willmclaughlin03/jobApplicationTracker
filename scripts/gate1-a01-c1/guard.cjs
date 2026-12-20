'use strict';
/* global __dirname, process */
// Offline, names-only checks for one pinned worktree. Never start a server or run a build.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../worktrees/a01-redirect-qualification');
const mods = path.join(root, 'node_modules');
const local = createRequire(path.join(root, 'package.json'));
const read = fs.readFileSync;
const output = path.join(root, '.next');
const matcher = '/((?!_next/static|_next/image|favicon.ico|api(?:/|$)|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)';
const framework = ['/_app', '/_document', '/_error'];
const policies = {
  'public-page': 10, 'protected-page': 6, 'protected-api': 13,
  'public-cookie-api': 2, 'public-non-cookie-api': 2,
};

/** Check a resolved candidate against its parent, rejecting absolute or relative escapes. */
function inside(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

/** Read only known JSON metadata relative to its assigned base, never return it to the console. */
function metadata(base, name) {
  const file = path.resolve(base, name);
  assert(inside(base, file) && inside(base, fs.realpathSync.native(file)));
  return JSON.parse(read(file, 'utf8'));
}

/** Check actual package resolution and lock correspondence. Only offline C1 loads native code. */
function modules(native) {
  assert.equal(process.platform, 'win32');
  assert.equal(process.arch, 'x64');
  assert.equal(process.versions.node, '22.18.0');
  assert.equal(process.execPath.toLowerCase(), 'c:\\program files\\nodejs\\node.exe');
  assert.equal(process.cwd(), root);
  const app = metadata(root, 'package.json');
  const locked = metadata(root, 'package-lock.json').packages;
  const installed = metadata(mods, '.package-lock.json').packages;
  assert.equal(Object.keys(installed).length, 788);
  let absent = 0;
  for (const [name, spec] of Object.entries(locked)) {
    if (!name) continue;
    if (!Object.hasOwn(installed, name)) {
      assert.equal(spec.optional, true);
      absent++;
      continue;
    }
    assert.equal(installed[name].version, spec.version);
    assert(spec.integrity && installed[name].integrity === spec.integrity);
    const pkg = metadata(root, name + '/package.json');
    const actual = name.includes('node_modules/@upstash/') ? pkg.version.replace(/^v/, '') : pkg.version;
    assert.equal(actual, spec.version);
  }
  assert.equal(absent, 68);
  const names = Object.keys({ ...app.dependencies, ...app.devDependencies });
  assert.equal(names.length, 31);
  for (const name of names) {
    const expected = path.join(mods, name);
    // @babel/runtime exports individual helper paths and has no bare entry point.
    const file = fs.realpathSync.native(local.resolve(name === '@babel/runtime' ? name + '/helpers/extends' : name));
    assert(inside(expected, file));
  }
  const versions = { next: '16.5.2', 'eslint-config-next': '16.5.2', react: '18.3.1',
    'react-dom': '18.3.1', sharp: '0.35.6', postcss: '8.5.23', eslint: '9.39.5',
    jest: '29.7.0', zod: '4.6.7', '@next/swc-win32-x64-msvc': '16.5.2',
    '@img/sharp-win32-x64': '0.35.6' };
  for (const [name, version] of Object.entries(versions)) {
    assert.equal(installed['node_modules/' + name].version, version);
  }
  assert.equal(local.resolve('next/dist/bin/next'), path.join(mods, 'next/dist/bin/next'));
  assert(inside(mods, local.resolve('@next/swc-win32-x64-msvc')));
  assert(!fs.existsSync(path.join(mods, 'next/next-swc-fallback')));
  if (native) {
    assert.equal(typeof local('@next/swc-win32-x64-msvc').transformSync, 'function');
    const sharp = local('sharp');
    assert.equal(sharp.versions.sharp, '0.35.6');
    assert.equal(sharp.versions.vips, '8.18.8');
    assert(inside(mods, local.resolve('@next/safe-image-optimization-win32-x64-msvc')));
  }
  return { declared: names.length, installed: 788, optionalAbsent: absent, native, versions };
}

/** Compare two route sets exactly, including cardinality, so duplicates cannot mask omissions. */
function exact(actual, expected) {
  assert.deepEqual([...actual].sort(), [...expected].sort());
}

/** Match one independently derived Next data URL and reject wrong build IDs or suffixes. */
function dataRule(entry, id, url) {
  assert(entry.dataRouteRegex.startsWith('^') && entry.dataRouteRegex.endsWith('$'));
  const expression = new RegExp(entry.dataRouteRegex);
  assert(expression.test(url));
  assert(!expression.test(url.replace('/' + id + '/', '/' + id + '-wrong/')));
  assert(!expression.test(url.slice(0, -5) + 'xjson'));
  assert(!expression.test(url + '/extra'));
}

/** Validate the compiled matcher on concrete page/data samples and route exclusions. */
function middlewareRule(config, positive, negative) {
  assert.equal(config.runtime, 'nodejs');
  assert.equal(config.matchers.length, 1);
  const row = config.matchers[0];
  exact(Object.keys(row), ['regexp', 'originalSource']);
  assert.equal(row.originalSource, matcher);
  const rx = new RegExp(row.regexp);
  for (const route of positive) assert(rx.test(route));
  for (const route of negative) assert(!rx.test(route));
}

/** Check configured headers and the one automatic trailing-slash rule against built metadata. */
async function rules(routes) {
  const expected = await local('./next.config.js').headers();
  assert.equal(expected.length, 1);
  assert.equal(expected[0].headers.length, 6);
  assert.equal(routes.headers.length, 1);
  assert.equal(routes.headers[0].source, '/(.*)');
  assert.deepEqual(routes.headers[0].headers, expected[0].headers);
  assert.equal(routes.redirects.length, 1);
  const item = routes.redirects[0];
  assert.equal(item.source, '/:path+/');
  assert.equal(item.destination, '/:path+');
  assert.equal(item.statusCode, 308);
  assert.equal(item.internal, true);
}

/** List the files required for a server entry. Only JavaScript bundles need a trace. */
function serverFiles(file) {
  if (file.endsWith('.html')) return [file];
  assert(file.endsWith('.js'));
  return [file, file + '.nft.json'];
}

/** Compare all inventoried routes with emitted files. Include seven SSR pages outside the checker. */
async function artifacts() {
  const inventory = metadata(root, 'src/testSupport/authRouteInventory.json');
  const { getExpectedDataUrls } = local('./scripts/check-protected-page-build.js');
  const id = read(path.join(output, 'BUILD_ID'), 'utf8').trim();
  assert(/^[\w-]{8,80}$/.test(id) && id !== 'vOkVyCJcBoW3GaL07J0sW');
  const files = metadata(output, 'required-server-files.json');
  assert.equal(files.appDir, root);
  assert.equal(files.config.outputFileTracingRoot, root);
  assert.equal(files.config.turbopack.root, root);
  const pages = metadata(output, 'server/pages-manifest.json');
  const routes = metadata(output, 'routes-manifest.json');
  const functions = metadata(output, 'server/functions-config-manifest.json');
  const edge = metadata(output, 'server/middleware-manifest.json');
  assert.deepEqual(edge.middleware, {});
  const counts = {};
  const all = [], documents = [], excluded = [], ssr = [], data = [];
  for (const { route, policy } of inventory) {
    all.push(route);
    counts[policy] = (counts[policy] || 0) + 1;
    const sample = route.replace('[id]', 'sample');
    if (policy.endsWith('-api')) {
      excluded.push(sample);
      continue;
    }
    documents.push(sample);
    if (['/login', '/404', '/500'].includes(route)) continue;
    ssr.push(route);
    assert(pages[route].endsWith('.js'));
    const entry = routes.dataRoutes.find((row) => row.page === route);
    const url = getExpectedDataUrls(route, id)[0];
    dataRule(entry, id, url);
    data.push(url);
  }
  assert.deepEqual(counts, policies);
  exact(Object.keys(pages), [...all, ...framework]);
  exact(routes.dataRoutes.map((row) => row.page), ssr);
  assert.equal(data.length, 13);
  for (const file of [...Object.values(pages), 'middleware.js'].flatMap(serverFiles)) {
    const candidate = path.join(output, 'server', file);
    assert(inside(output, fs.realpathSync.native(candidate)) && fs.statSync(candidate).isFile());
  }
  excluded.push('/_next/static/test.js', '/_next/image', '/favicon.ico', '/test.png', '/test.svg');
  middlewareRule(functions.functions['/_middleware'], [...documents, ...data], excluded);
  await rules(routes);
  return { id, counts, framework: 3, protectedServer: 6, ssr: 13, matcherPages: 16,
    matcherData: 13, exclusions: excluded.length, runtime: 'nodejs', headers: 6,
    internalSlash: 308, roots: true };
}

/** Exercise positive and negative fixture-only assertions without building or importing app code. */
function selftest() {
  const entry = { dataRouteRegex: '^/_next/data/fixture/index\\.json$' };
  const url = '/_next/data/fixture/index.json';
  dataRule(entry, 'fixture', url);
  assert.throws(dataRule.bind(null, { dataRouteRegex: '^.*$' }, 'fixture', url));
  assert.throws(exact.bind(null, ['a', 'a'], ['a', 'b']));
  assert(!inside(root, root + '-sibling'));
  const config = { runtime: 'nodejs', matchers: [{ originalSource: matcher, regexp: '^/login$' }] };
  middlewareRule(config, ['/login'], ['/api']);
  assert.throws(middlewareRule.bind(null, config, ['/login'], ['/login']));
  return modules(false);
}

/** Emit a bounded fixed-shape summary only. The supervisor discards all third-party diagnostics. */
async function main() {
  assert.equal(path.basename(__dirname), 'a01-redirect-qualification');
  assert.equal(path.basename(path.dirname(__dirname)), '.tmp');
  assert.equal(process.argv.length, 3);
  const mode = process.argv[2];
  let report;
  if (mode === '--selftest') report = selftest();
  else if (mode === '--preflight') report = modules(true);
  else if (mode === '--artifacts') report = await artifacts();
  else throw new Error('invalid mode');
  process.stdout.write(JSON.stringify(report));
}

/** Discard unexpected values and stack traces; expose only the local assertion line. */
function failed(error) {
  const match = /guard\.cjs:(\d+):\d+/.exec(String(error.stack));
  process.stderr.write('guard_check_' + (match?.[1] || 'unknown'));
  process.exitCode = 1;
}

if (require.main === module) main().catch(failed);

// Pure checks are safe to import in the offline Jest suite without touching the application.
module.exports = { inside, exact, dataRule, middlewareRule, serverFiles };
