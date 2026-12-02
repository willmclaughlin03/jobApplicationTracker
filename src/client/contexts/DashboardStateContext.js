import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

const DashboardStateContext = createContext(null);

/**
 * Serialize reads for an account's pending Adds until each batch is applied.
 * jobsRefresh holds the active list callback and submission identities. Reads
 * discarded by a concurrent mutation retry; query errors stop automatic reads,
 * and an auth pause leaves pending work for the next verified list owner.
 */
async function refreshPendingAdds(jobsRefresh) {
  if (jobsRefresh.running) return;
  jobsRefresh.running = true;
  try {
    while (jobsRefresh.callback && jobsRefresh.pending.size > 0) {
      const callback = jobsRefresh.callback;
      const submissions = [...jobsRefresh.pending];
      const result = await callback();
      if (callback !== jobsRefresh.callback || result?.stale) continue;
      if (!result?.success) return;
      for (const submission of submissions) {
        jobsRefresh.reconciled.add(submission);
        jobsRefresh.pending.delete(submission);
      }
    }
  } finally {
    jobsRefresh.running = false;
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
    jobsRefresh: { callback: null, reconciled: new WeakSet(), pending: new Set(), running: false },
  });
  // A pause keeps this owner mounted; leaving the account erases its saved values.
  useEffect(() => {
    const retainedValues = owner.current.values;
    return () => retainedValues.clear();
  }, []);
  return <DashboardStateContext.Provider value={owner.current}>{children}</DashboardStateContext.Provider>;
}

/**
 * Route late Add completions to this account's currently mounted job list.
 * Register refetch only while private work is mounted; old pages may request a
 * refresh for a submission, but observers share pending reads and reconciliation
 * completes only after a successful read. Sign-out/account changes discard it.
 * @param {Function} refetch - The mounted list's existing fetch callback.
 * @returns {Function} Queues reconciliation for the supplied submission.
 */
export function useDashboardJobsRefresh(refetch) {
  const owner = useContext(DashboardStateContext);
  const localRefresh = useRef({ callback: null, reconciled: new WeakSet(), pending: new Set(), running: false });
  const jobsRefresh = owner?.jobsRefresh ?? localRefresh.current;

  useEffect(() => {
    jobsRefresh.callback = refetch;
    void refreshPendingAdds(jobsRefresh);
    return () => {
      if (jobsRefresh.callback === refetch) jobsRefresh.callback = null;
    };
  }, [jobsRefresh, refetch]);

  return useCallback((submission) => {
    if (jobsRefresh.reconciled.has(submission)) return;
    jobsRefresh.pending.add(submission);
    void refreshPendingAdds(jobsRefresh);
  }, [jobsRefresh]);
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
