const path = require('node:path');
const { inside, exact, dataRule, middlewareRule, serverFiles } = require('../guard.cjs');

const matcher = '/((?!_next/static|_next/image|favicon.ico|api(?:/|$)|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)';
const id = 'fixture-build';
const url = '/_next/data/fixture-build/billing/success.json';
const data = { dataRouteRegex: '^/_next/data/fixture-build/billing/success\\.json$' };
const config = {
  runtime: 'nodejs',
  matchers: [{ originalSource: matcher, regexp: '^/(?:billing/success|_next/data/fixture-build/billing/success\\.json)$' }],
};
const positive = ['/billing/success', url];
const negative = ['/api/billing/status', '/_next/image'];

/** Ensure a sibling sharing the worktree prefix cannot satisfy a package boundary. */
test('resolves descendants without accepting siblings or the parent itself', () => {
  const root = path.resolve('qualification');
  expect(inside(root, path.join(root, 'server', 'pages'))).toBe(true);
  expect(inside(root, root + '-other')).toBeFalsy();
  expect(inside(root, root)).toBeFalsy();
});

/** Verify exact-set reconciliation detects a duplicate masking a missing manifest entry. */
test('route order is irrelevant but duplicates and omissions fail', () => {
  exact(['/a', '/b'], ['/b', '/a']);
  expect(() => exact(['/a', '/a'], ['/a', '/b'])).toThrow();
  expect(() => exact(['/a'], ['/a', '/b'])).toThrow();
});

/** Keep static HTML checks independent of traces while requiring each bundle and its trace. */
test('only JavaScript pages and middleware require server traces', () => {
  expect(serverFiles('pages/404.html')).toEqual(['pages/404.html']);
  expect(serverFiles('pages/index.js')).toEqual(['pages/index.js', 'pages/index.js.nft.json']);
  expect(serverFiles('middleware.js')).toEqual(['middleware.js', 'middleware.js.nft.json']);
  expect(() => serverFiles('pages/index.json')).toThrow();
});

/** Verify a valid Next data path and reject regexes that only pass the happy path. */
test('data routes enforce the build ID, literal JSON suffix and path depth', () => {
  dataRule(data, id, url);
  for (const regex of [
    '^/_next/data/other/billing/success\\.json$',
    '^/_next/data/[^/]+/billing/success\\.json$',
    '^/_next/data/fixture-build/billing/success.json$',
    '^/_next/data/fixture-build/billing/success\\.json.*$',
    'billing/success',
  ]) {
    expect(() => dataRule({ dataRouteRegex: regex }, id, url)).toThrow();
  }
});

/** Require a single compiled Node matcher with both document and data coverage. */
test('middleware must cover documents and data while excluding APIs and images', () => {
  middlewareRule(config, positive, negative);
  for (const regexp of ['^/billing/success$', '^/.*$', '^/(?!api).*$', '^/(?!_next/image).*$', '^$']) {
    const row = { ...config.matchers[0], regexp };
    expect(() => middlewareRule({ ...config, matchers: [row] }, positive, negative)).toThrow();
  }
});

/** Catch runtime drift, unreviewed matcher conditions, and duplicate compiled entries. */
test('rejects Edge runtime, extra matcher conditions and duplicate matchers', () => {
  const row = config.matchers[0];
  for (const bad of [
    { ...config, runtime: 'edge' },
    { ...config, matchers: [{ ...row, has: [] }] },
    { ...config, matchers: [{ ...row, originalSource: '/:path*' }] },
    { ...config, matchers: [row, row] },
  ]) {
    expect(() => middlewareRule(bad, positive, negative)).toThrow();
  }
});
