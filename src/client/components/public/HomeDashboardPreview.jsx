import { BriefcaseBusiness, CalendarDays, ListFilter } from 'lucide-react';
import { STATUS_CONFIG } from '../../../shared/constants/statuses';

const SAMPLE_APPLICATIONS = [
  { company: 'Northstar Studio', position: 'Product Designer', status: 'interviewing', salary: '$90k – $120k' },
  { company: 'Fieldwork Labs', position: 'Frontend Developer', status: 'applied', salary: '$100k – $140k' },
  { company: 'Forma Health', position: 'UX Researcher', status: 'offered', salary: '$95k – $125k' },
];

const SAMPLE_WEEK = [
  { day: 'Monday', label: 'M', count: 0 },
  { day: 'Tuesday', label: 'T', count: 1 },
  { day: 'Wednesday', label: 'W', count: 0 },
  { day: 'Thursday', label: 'T', count: 1 },
  { day: 'Friday', label: 'F', count: 1 },
  { day: 'Saturday', label: 'S', count: 0 },
  { day: 'Sunday', label: 'S', count: 0 },
];

/**
 * Show a readable product example without mounting dashboard hooks or controls.
 * Fictional applications share the real status styles; every total and activity
 * cell describes the same three samples. There are no requests or mutations.
 * @returns {React.ReactElement} A labeled, responsive dashboard preview.
 */
export default function HomeDashboardPreview() {
  return (
    <figure id="dashboard-preview" className="home-preview dashboard-major-panel" aria-labelledby="preview-caption">
      <figcaption id="preview-caption" className="home-preview-caption">
        <span><BriefcaseBusiness size={17} aria-hidden="true" /> Your workspace</span>
        <span className="home-sample-label">Sample data</span>
      </figcaption>
      <div className="home-preview-body">
        <div className="home-preview-heading">
          <div>
            <h2>Applications</h2>
            <p>A little progress, all in one place.</p>
          </div>
          <ListFilter size={19} aria-hidden="true" className="text-dashboard-muted" />
        </div>
        <dl className="home-preview-stats">
          <div><dt>Applications</dt><dd>3</dd></div>
          <div><dt>Interviewing</dt><dd>1</dd></div>
          <div><dt>Offered</dt><dd>1</dd></div>
        </dl>
        <div className="home-preview-columns" aria-hidden="true"><span>Opportunity</span><span>Status</span></div>
        <ul className="home-preview-applications" aria-label="Fictional sample applications">
          {SAMPLE_APPLICATIONS.map(({ company, position, status, salary }) => (
            <li key={company}>
              <div className="home-preview-role"><h3>{position}</h3><p>{company}</p><span>{salary}</span></div>
              <span className={['home-status-badge', STATUS_CONFIG[status].dashboardClass].join(' ')}>{STATUS_CONFIG[status].label}</span>
            </li>
          ))}
        </ul>
        <div className="home-preview-activity">
          <div className="home-activity-heading"><CalendarDays size={17} aria-hidden="true" /><span>Application activity</span><span>Sample week</span></div>
          <div className="home-activity-week" role="img" aria-label="Sample week: one application added on Tuesday, Thursday, and Friday; none on the other days.">
            {SAMPLE_WEEK.map(({ day, label, count }) => (
              <div key={day} aria-hidden="true"><span>{label}</span><span className={count ? 'home-activity-day home-activity-day-active' : 'home-activity-day'}>{count}</span></div>
            ))}
          </div>
        </div>
        <p className="home-preview-note">An example workspace with fictional applications.</p>
      </div>
    </figure>
  );
}
