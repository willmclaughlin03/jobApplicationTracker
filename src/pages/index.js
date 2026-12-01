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
import { useRouter } from 'next/router';
import DashboardPage from '../client/components/dashboard/DashboardPage';
import HomePage from '../client/components/public/HomePage';
import PublicPageShell from '../client/components/public/PublicPageShell';
import Spinner from '../client/components/Spinner';

/**
 * Select the public homepage or private workspace from the resolved session.
 * The existing provider uses user/loading; explicit auth states also honor the
 * in-progress auth contract. Private hooks only mount for an authorized user,
 * and the user key clears workspace state when the account changes.
 * @returns {React.ReactElement} Homepage, session status, or authenticated dashboard.
 */
export default function Home() {
  const { user, loading, authStatus, canPerformUserWork } = useAuth();
  const router = useRouter();

  if (loading || authStatus === 'loading') {
    return (
      <PublicPageShell>
        <div role="status" aria-live="polite" className="flex items-center gap-3 text-base text-dashboard-muted">
          <Spinner size="sm" className="text-dashboard-accent" />
          <span>Opening TrackTheApp...</span>
        </div>
      </PublicPageShell>
    );
  }

  const isAuthenticated = Boolean(user?.id)
    && (authStatus == null || authStatus === 'authenticated')
    && canPerformUserWork !== false;

  if (isAuthenticated) {
    return <DashboardPage key={user.id} />;
  }

  const isPublicSession = !user
    && (authStatus == null || authStatus === 'anonymous' || authStatus === 'signed_out_local');

  if (isPublicSession) {
    return <HomePage />;
  }

  return (
    <PublicPageShell>
      <div role="alert">
        <h1 className="text-2xl font-semibold text-dashboard-text">Your workspace is paused</h1>
        <p className="mt-3 text-base leading-7 text-dashboard-muted">
          We couldn’t confirm access to your workspace. Reload to check your session again.
        </p>
        <button type="button" onClick={router.reload} className="home-primary-action mt-6">Reload page</button>
      </div>
    </PublicPageShell>
  );
}
