import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

const DashboardStateContext = createContext(null);

/**
 * Share one list read and snapshot the submissions it can reconcile at startup.
 * callback applies rows through useJobsQuery's success/staleness guards; only a
 * successful read for the active list clears its batch from jobsRefresh.pending.
 * @returns {Promise<object>} The query result, including stale/error outcomes.
 */
function readDashboardJobs(jobsRefresh, callback) {
  const submissions = [...jobsRefresh.pending];
  const read = { callback, promise: null };
  jobsRefresh.read = read;
  read.promise = Promise.resolve(callback()).then(result => {
    if (callback === jobsRefresh.callback && !result?.stale && !result?.success) {
      // Stop older recovery runners even after this failed replacement read clears.
      jobsRefresh.failureVersion += 1;
    }
    if (callback === jobsRefresh.callback && result?.success && !result.stale) {
      for (const submission of submissions) {
        jobsRefresh.reconciled.add(submission);
        jobsRefresh.pending.delete(submission);
      }
    }
    return result;
  }).finally(() => {
    if (jobsRefresh.read === read) jobsRefresh.read = null;
  });
  return read.promise;
}

/**
 * Serialize reads for an account's pending Adds until each batch is applied.
 * jobsRefresh holds the active list callback and submission identities. Reads
 * discarded by a concurrent mutation retry; query errors stop automatic reads,
 * and an auth pause leaves pending work for the next verified list owner. A
 * request after failure starts a fresh runner once the superseded runner exits.
 * Explicit retries may replace an invalidated runner; its identity prevents old
 * continuations from launching reads or releasing the replacement runner's lock.
 */
async function refreshPendingAdds(jobsRefresh) {
  jobsRefresh.requestedVersion = jobsRefresh.failureVersion;
  if (jobsRefresh.running) return;
  const failureVersion = jobsRefresh.failureVersion;
  const runner = {};
  jobsRefresh.running = runner;
  try {
    while (jobsRefresh.callback && jobsRefresh.pending.size > 0
      && jobsRefresh.failureVersion === failureVersion) {
      const callback = jobsRefresh.callback;
      const result = await (jobsRefresh.read?.callback === callback
        ? jobsRefresh.read.promise
        : readDashboardJobs(jobsRefresh, callback));
      if (jobsRefresh.running !== runner) return;
      if (callback !== jobsRefresh.callback || result?.stale) continue;
      if (!result?.success) return;
    }
  } finally {
    if (jobsRefresh.running === runner) {
      jobsRefresh.running = false;
      // Hand off only requests made after the latest failure; older requests stop.
      if (failureVersion !== jobsRefresh.failureVersion
        && jobsRefresh.requestedVersion === jobsRefresh.failureVersion) {
        void refreshPendingAdds(jobsRefresh);
      }
    }
  }
}

/**
 * Keep one account's drafts and filters in memory while private UI is unmounted.
 * Home keys this owner by user ID and removes it on sign-out; nothing is persisted
 * to browser storage or shared across accounts. Children may be the paused shell.
 */
export function DashboardStateProvider({ children }) {
  const owner = useRef({
    values: new Map(),
    jobsRefresh: { callback: null, read: null, reconciled: new WeakSet(), pending: new Set(), running: false, failureVersion: 0, requestedVersion: 0 },
  });
  // A pause keeps this owner mounted; leaving the account erases its saved values.
  useEffect(() => {
    const retainedValues = owner.current.values;
    return () => retainedValues.clear();
  }, []);
  return <DashboardStateContext.Provider value={owner.current}>{children}</DashboardStateContext.Provider>;
}

/**
 * Let useJobs' mount read also recover submissions queued during an auth pause.
 * refetch keeps standalone hooks working without a retained account provider;
 * the page registers the active callback before the asynchronous read settles.
 * @returns {Function} Starts a mount read shared with pending-Add recovery.
 */
export function useDashboardJobsMountRead(refetch) {
  const owner = useContext(DashboardStateContext);
  return useCallback(() => owner
    ? readDashboardJobs(owner.jobsRefresh, refetch)
    : refetch(), [owner, refetch]);
}

/**
 * Route late Add completions to this account's currently mounted job list.
 * Register refetch only while private work is mounted; old pages may request a
 * refresh for a submission, but observers share pending reads and reconciliation
 * completes only after a successful read. Sign-out/account changes discard it.
 * @param {Function} refetch - The mounted list's existing fetch callback.
 * @param {Function} isJobsFetchPending - Optional synchronous check for a current, valid list read.
 * @returns {object} Submission queue, GET-only retry, and pending-work indicator.
 */
export function useDashboardJobsRefresh(refetch, isJobsFetchPending) {
  const owner = useContext(DashboardStateContext);
  const localRefresh = useRef({ callback: null, read: null, reconciled: new WeakSet(), pending: new Set(), running: false, failureVersion: 0, requestedVersion: 0 });
  const jobsRefresh = owner?.jobsRefresh ?? localRefresh.current;

  useEffect(() => {
    jobsRefresh.callback = refetch;
    void refreshPendingAdds(jobsRefresh);
    return () => {
      if (jobsRefresh.callback === refetch) jobsRefresh.callback = null;
    };
  }, [jobsRefresh, refetch]);

  /** Queue a committed submission once; successful shared reads retire it. */
  const refreshJobsForSubmission = useCallback((submission) => {
    if (jobsRefresh.reconciled.has(submission)) return;
    jobsRefresh.pending.add(submission);
    void refreshPendingAdds(jobsRefresh);
  }, [jobsRefresh]);

  /** Replace invalidated reads immediately; preserve valid reads and the query's stale-result guard. */
  const retryJobsRefresh = useCallback(() => {
    if (jobsRefresh.callback !== refetch || jobsRefresh.pending.size === 0) return;
    const hasActiveRead = isJobsFetchPending
      ? isJobsFetchPending()
      : jobsRefresh.read?.callback === refetch;
    if (hasActiveRead) return;
    jobsRefresh.running = false;
    jobsRefresh.read = null;
    void refreshPendingAdds(jobsRefresh);
  }, [jobsRefresh, refetch, isJobsFetchPending]);

  return { refreshJobsForSubmission, retryJobsRefresh, hasPendingJobsRefresh: jobsRefresh.pending.size > 0 };
}

/**
 * Retain a named UI value across same-account dashboard pauses, with local-state
 * fallback for standalone components. The setter ignores unmounted consumers so
 * late mutation callbacks cannot erase a draft restored by a newer workspace.
 * @param {string} key - Unique draft/filter name within the account owner.
 * @param {*} initialValue - Default value or lazy initializer, as with useState.
 * @returns {Array} Current value and stable setter.
 */
export function useDashboardState(key, initialValue) {
  const values = useContext(DashboardStateContext)?.values;
  const [value, setValue] = useState(() => values?.has(key)
    ? values.get(key)
    : typeof initialValue === 'function' ? initialValue() : initialValue);
  const current = useRef(value);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** Save synchronous updates for remounts without notifying an unmounted UI. */
  const setRetainedValue = useCallback((update) => {
    if (!mounted.current) return;
    const next = typeof update === 'function' ? update(current.current) : update;
    current.current = next;
    values?.set(key, next);
    setValue(next);
  }, [key, values]);

  return [value, setRetainedValue];
}

/**
 * Forget a closed form's draft so a subsequent explicit open starts fresh.
 * Only live form controllers may clear keys; pause cleanup retains all values.
 * @returns {Function} Removes the supplied draft names from this account's store.
 */
export function useClearDashboardState() {
  const values = useContext(DashboardStateContext)?.values;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback((...keys) => {
    if (mounted.current) keys.forEach(key => values?.delete(key));
  }, [values]);
}
