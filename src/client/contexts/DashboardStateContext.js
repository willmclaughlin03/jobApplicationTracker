import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

const DashboardStateContext = createContext(null);

/**
 * Keep one account's drafts and filters in memory while private UI is unmounted.
 * Home keys this owner by user ID and removes it on sign-out; nothing is persisted
 * to browser storage or shared across accounts. Children may be the paused shell.
 */
export function DashboardStateProvider({ children }) {
  const values = useRef(new Map());
  // A pause keeps this owner mounted; leaving the account erases its saved values.
  useEffect(() => {
    const retainedValues = values.current;
    return () => retainedValues.clear();
  }, []);
  return <DashboardStateContext.Provider value={values.current}>{children}</DashboardStateContext.Provider>;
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
  const values = useContext(DashboardStateContext);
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
  const values = useContext(DashboardStateContext);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback((...keys) => {
    if (mounted.current) keys.forEach(key => values?.delete(key));
  }, [values]);
}
