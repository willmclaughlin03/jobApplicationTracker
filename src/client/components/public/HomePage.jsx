import Head from 'next/head';
import Link from 'next/link';
import { BriefcaseBusiness, ChartNoAxesCombined, ListFilter, Check } from 'lucide-react';
import PublicPageShell from './PublicPageShell';
import HomeDashboardPreview from './HomeDashboardPreview';

const FEATURES = [
  {
    icon: BriefcaseBusiness,
    title: 'Keep applications together',
    description: 'Company, role, salary range, and notes. All the details you need, right where you left them.',
    detail: 'One place for every opportunity',
  },
  {
    icon: ChartNoAxesCombined,
    title: 'See your progress',
    description: 'Follow each application from applied to accepted, with status totals and a calendar of your activity.',
    detail: 'A clearer picture of your search',
  },
  {
    icon: ListFilter,
    title: 'Find what matters',
    description: 'Search companies and filter by status, salary, or activity dates to focus on the applications you need.',
    detail: 'Less searching. More focus.',
  },
];

const STEPS = [
  { title: 'Make yourself at home', description: 'Sign in with Google to open your own application dashboard.' },
  { title: 'Add an opportunity', description: 'Start with a company and role. Add salary details and notes as you go.' },
  { title: 'Keep your search moving', description: 'Update statuses as things change and see your progress take shape.' },
];

/**
 * Introduce the tracker using shared dashboard colors and public-page branding.
 * All actions are links: sign-in stays in /login and the example uses only local
 * fictional data, so this presentation never starts authenticated work.
 * @returns {React.ReactElement} Responsive public homepage and metadata.
 */
export default function HomePage() {
  return (
    <>
      <Head>
        <title>TrackTheApp | Your job search, organized</title>
        <meta name="description" content="Keep your job applications, notes, and progress together. TrackTheApp brings a little clarity to your next career move." />
      </Head>
      <PublicPageShell
        layout="home"
        headerActions={(
          <nav aria-label="Main navigation" className="home-navigation">
            <a href="#features" className="home-text-link">Features</a>
            <a href="#how-it-works" className="home-text-link">How it works</a>
            <Link href="/login" prefetch={false} className="home-sign-in">Sign in</Link>
          </nav>
        )}
      >
        <section className="home-hero" aria-labelledby="home-heading">
          <div className="home-hero-copy">
            <p className="home-eyebrow">A little clarity for your next chapter</p>
            <h1 id="home-heading">Your job search,<br /><span>organized.</span></h1>
            <p className="home-intro">Track applications, follow your progress, and keep every opportunity in one place.</p>
            <div className="home-actions">
              <Link href="/login" prefetch={false} className="home-primary-action">Get started</Link>
              <a href="#dashboard-preview" className="home-secondary-action">Explore the dashboard</a>
            </div>
            <p className="home-sign-in-note"><Check size={16} aria-hidden="true" /> Sign in with Google. Make room for what’s next.</p>
          </div>
          <HomeDashboardPreview />
        </section>

        <section id="features" className="home-section" aria-labelledby="features-heading">
          <div className="home-section-intro">
            <p className="home-eyebrow">Everything in its place</p>
            <h2 id="features-heading">A calmer way to manage your search.</h2>
            <p>From your first application to your next offer, keep the details connected.</p>
          </div>
          <div className="home-features">
            {FEATURES.map(({ icon: Icon, title, description, detail }) => (
              <article key={title} className="home-feature-card">
                <span className="home-feature-icon"><Icon size={22} strokeWidth={1.6} aria-hidden="true" /></span>
                <h3>{title}</h3>
                <p>{description}</p>
                <span className="home-feature-detail">{detail}</span>
              </article>
            ))}
          </div>
        </section>

        <section id="how-it-works" className="home-section home-how" aria-labelledby="how-heading">
          <div className="home-section-intro">
            <p className="home-eyebrow">A simple place to start</p>
            <h2 id="how-heading">Settle in. Add a role. Keep going.</h2>
          </div>
          <ol className="home-steps">
            {STEPS.map(({ title, description }) => (
              <li key={title}>
                <h3>{title}</h3>
                <p>{description}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="home-closing dashboard-major-panel" aria-labelledby="closing-heading">
          <div>
            <p className="home-eyebrow">Your next chapter starts here</p>
            <h2 id="closing-heading">Ready to organize your next opportunity?</h2>
          </div>
          <Link href="/login" prefetch={false} className="home-primary-action">Get started</Link>
        </section>
        <footer className="home-footer">
          <span>TrackTheApp</span>
          <p>A little structure. A clearer next step.</p>
          <a href="#home-heading" className="home-text-link">Back to top</a>
        </footer>
      </PublicPageShell>
    </>
  );
}
