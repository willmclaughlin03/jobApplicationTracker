/** Verify the real provider's initial server response, including Next Head metadata. */
const React = require('react');
const { renderToString, renderToStaticMarkup } = require('react-dom/server');
const { HeadManagerContext } = require('next/dist/shared/lib/head-manager-context.shared-runtime');

jest.mock('next/router', () => ({ useRouter: () => ({ reload: jest.fn() }) }));
jest.mock('next/font/local', () => ({ __esModule: true, default: () => ({ variable: 'test-font' }) }));
jest.mock('../../client/lib/supabaseBrowser.js', () => ({
  supabaseBrowser: { auth: { signInWithOAuth: jest.fn() } },
}));
jest.mock('../../client/components/dashboard/DashboardPage', () => {
  /** Fail if unresolved server auth attempts to render any private workspace. */
  return function UnexpectedDashboard() {
    throw new Error('Private workspace rendered before session resolution');
  };
});

const { AuthProvider } = require('../../client/contexts/AuthContext');
const { default: Home, getServerSideProps } = require('../../pages/index');

it.each(['', 'session=synthetic-signed-in-cookie'])(
  'serves public content and metadata without resolving cookies (%s)', async (cookie) => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn();
    try {
      const res = { setHeader: jest.fn() };
      const { props } = await getServerSideProps({ req: { headers: { cookie } }, res });
      let head = [];
      const manager = { mountedInstances: new Set(), updateHead: value => { head = value; } };
      const html = renderToString(React.createElement(HeadManagerContext.Provider, { value: manager },
        React.createElement(AuthProvider, null, React.createElement(Home, props))));
      const metadata = renderToStaticMarkup(React.createElement(React.Fragment, null, head));
      expect(html).toContain('id="home-heading"');
      expect(html).toContain('href="/login"');
      expect(html).toContain('Sign in');
      expect(html).not.toContain('Opening TrackTheApp');
      expect(html).not.toContain('id="applications-heading"');
      expect(metadata).toContain('<title>TrackTheApp | Your job search, organized</title>');
      expect(metadata).toContain('name="description"');
      expect(metadata).toContain('Keep your job applications, notes, and progress together.');
      expect(global.fetch).not.toHaveBeenCalled();
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    } finally {
      global.fetch = originalFetch;
    }
  }
);
