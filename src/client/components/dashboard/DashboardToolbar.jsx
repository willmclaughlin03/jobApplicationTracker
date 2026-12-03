import { useEffect, useRef } from 'react';
import { useDashboardState } from '../../contexts/DashboardStateContext';
import DOMPurify from 'isomorphic-dompurify';
import { Plus, Search, X } from 'lucide-react';
import InfoTooltip from '../InfoTooltip';

/**
 * Render the Applications heading and application-specific workspace controls.
 *
 * Purpose: Keeps heading, company search, tooltip, and Add Application
 * presentation together while Dashboard owns the separate account row, the
 * applied search criterion, and form workflow.
 *
 * @param {object} props - Page-owned toolbar state and callbacks.
 * @param {string} props.searchQuery - Applied company-search criterion.
 * @param {Function} props.onSearchChange - Applies one sanitized company search.
 * @param {number} props.searchResetKey - Changes when Clear All cancels draft search work.
 * @param {boolean} props.searchDisabled - Whether company search is temporarily unavailable.
 * @param {boolean} props.addExpanded - Whether the existing add form is open.
 * @param {boolean} props.addDisabled - Whether an add/update save is in flight.
 * @param {React.RefObject} props.addTriggerRef - Page-owned Add Application focus target.
 * @param {Function} props.onAddToggle - Existing Add Application form toggle.
 * @returns {React.ReactElement} Presentational dashboard workspace toolbar.
 */
export default function DashboardToolbar({
  searchQuery,
  onSearchChange,
  searchResetKey,
  searchDisabled,
  addExpanded,
  addDisabled,
  addTriggerRef,
  onAddToggle,
}) {
  const [localSearch, setLocalSearch] = useDashboardState('searchDraft', searchQuery || '');
  const searchTimerRef = useRef(null);
  const lastResetKeyRef = useRef(searchResetKey);

  /**
   * Clear draft search work only for an explicit page-owned reset.
   *
   * Purpose: applied search updates must not overwrite a newer draft or cancel
   * its debounce; Dashboard signals invalidation by changing searchResetKey.
   *
   * @returns {void}
   */
  useEffect(() => {
    if (lastResetKeyRef.current === searchResetKey) return;
    lastResetKeyRef.current = searchResetKey;
    clearTimeout(searchTimerRef.current);
    setLocalSearch('');
  }, [searchResetKey, setLocalSearch]);

  /** Apply a sanitized draft after typing or same-account recovery; cancel on pause. */
  useEffect(() => {
    const sanitized = DOMPurify.sanitize(localSearch, { ALLOWED_TAGS: [] });
    if (sanitized === searchQuery) return undefined;
    searchTimerRef.current = setTimeout(() => onSearchChange(sanitized), 300);
    return () => clearTimeout(searchTimerRef.current);
  }, [localSearch, searchQuery, onSearchChange]);

  /**
   * Debounce and sanitize one company-search edit before applying it.
   *
   * @param {React.ChangeEvent<HTMLInputElement>} event - Toolbar search edit.
   * @returns {void}
   */
  const handleSearchChange = (event) => {
    const value = event.target.value;
    setLocalSearch(value);
  };

  /**
   * Clear both the visible draft and applied company-search criterion.
   *
   * @returns {void}
   */
  const handleClearSearch = () => {
    clearTimeout(searchTimerRef.current);
    setLocalSearch('');
    onSearchChange('');
  };

  return (
    <section
      aria-labelledby="applications-heading"
      className="dashboard-major-panel rounded-dashboard-panel bg-dashboard-surface/90 px-4 py-4 sm:px-5"
    >
      <div className="flex flex-col gap-4">
        <div>
          <h1
            id="applications-heading"
            className="text-2xl font-semibold tracking-tight text-dashboard-text sm:text-3xl"
          >
            Applications
          </h1>
          <p className="mt-1 text-dashboard-body text-dashboard-muted">
            Track and manage your job applications.
          </p>
        </div>

        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <div className="relative min-w-0 flex-1">
            <label htmlFor="job-search" className="sr-only">
              Search companies
            </label>
            <Search
              aria-hidden="true"
              size={17}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-dashboard-muted"
            />
            <input
              id="job-search"
              type="search"
              value={localSearch}
              onChange={handleSearchChange}
              placeholder="Search companies..."
              disabled={searchDisabled}
              maxLength={100}
              className="dashboard-control dashboard-focus-ring min-h-9 w-full py-2 pl-10 pr-12 text-dashboard-body text-dashboard-text placeholder:text-dashboard-muted/70 disabled:cursor-not-allowed disabled:opacity-50"
            />
            {localSearch && (
              <button
                type="button"
                onClick={handleClearSearch}
                aria-label="Clear company search"
                className="dashboard-focus-ring absolute right-0 top-1/2 inline-flex min-h-9 min-w-9 -translate-y-1/2 items-center justify-center rounded-dashboard-control text-dashboard-muted transition-colors hover:text-dashboard-text"
              >
                <X aria-hidden="true" size={15} />
              </button>
            )}
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap">
            <InfoTooltip />
            <button
              ref={addTriggerRef}
              type="button"
              onClick={onAddToggle}
              aria-expanded={addExpanded}
              disabled={addDisabled}
              className="dashboard-focus-ring inline-flex min-h-9 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-dashboard-control border border-dashboard-accent bg-dashboard-accent px-4 py-2 text-dashboard-body font-semibold text-dashboard-accent-ink shadow-dashboard-panel transition-colors hover:bg-dashboard-accent-hover disabled:cursor-not-allowed disabled:opacity-60 sm:flex-none"
            >
              <Plus aria-hidden="true" size={17} strokeWidth={2.2} />
              {addExpanded ? 'Cancel' : 'Add Application'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
