import { applyProtectedPageCache } from '../server/lib/protectedPageCache.js';

/**
 * Opt this session-dependent entry page into request-time rendering and prevent CDN storage.
 * The client entry gate and existing API guards retain their authentication duties;
 * no user data or credentials are serialized into props by this cache boundary.
 * @param {import('next').GetServerSidePropsContext} context - Page response.
 * @returns {Promise<{props: object}>} Empty props for the existing client shell.
 */
export async function getServerSideProps({ res }) {
  applyProtectedPageCache(res);
  return { props: {} };
}

import { useAuth } from '../client/contexts/AuthContext';
import { DashboardStateProvider } from '../client/contexts/DashboardStateContext';
import DashboardPage from '../client/components/dashboard/DashboardPage';
import HomePage from '../client/components/public/HomePage';
import PublicPageShell from '../client/components/public/PublicPageShell';

/**
 * Select the public homepage or private workspace from the resolved session.
 * Every server response and initial hydration shows the public homepage because
 * this route does not resolve a server session. Verified visitors then enter the
 * dashboard. An account-keyed owner retains only UI state during unavailable
 * checks while private hooks unmount; sign-out/account changes discard the owner.
 * @returns {React.ReactElement} Homepage, session status, or authenticated dashboard.
 */
export default function Home() {
  const { user, loading, authStatus, canPerformUserWork, retrySession, checkingSession } = useAuth();

  if (loading || authStatus === 'loading') {
    return <HomePage />;
  }

  const isAuthenticated = Boolean(user?.id)
    && (authStatus == null || authStatus === 'authenticated')
    && canPerformUserWork !== false;

  const isPublicSession = !user
    && (authStatus == null || authStatus === 'anonymous' || authStatus === 'signed_out_local');

  if (isPublicSession) {
    return <HomePage />;
  }

  const pausedPage = (
    <PublicPageShell>
      <div role="alert">
        <h1 className="text-2xl font-semibold text-dashboard-text">Your workspace is paused</h1>
        <p className="mt-3 text-base leading-7 text-dashboard-muted">
          We couldn’t confirm access to your workspace. Try checking your session again. Your draft will stay here.
        </p>
        <button type="button" onClick={retrySession} disabled={checkingSession} className="home-primary-action mt-6">
          {checkingSession ? 'Checking session...' : 'Retry session'}
        </button>
      </div>
    </PublicPageShell>
  );

  if (user?.id && (isAuthenticated || authStatus === 'unavailable')) {
    return (
      <DashboardStateProvider key={user.id}>
        {isAuthenticated ? <DashboardPage /> : pausedPage}
      </DashboardStateProvider>
    );
  }

  return pausedPage;
}
