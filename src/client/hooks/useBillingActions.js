import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import {
  BILLING_PAGE_ACTIONS,
  createBillingActionError,
  createCheckoutAttemptNonce,
  executeBillingRedirectAction,
} from '../lib/billingPageActions.js';
import { ERROR_MESSAGES } from '../../shared/errors.js';

export const BILLING_ACTION_RESULT_STATUSES = Object.freeze({
  REDIRECTING: 'redirecting',
  ERROR: 'error',
  IGNORED: 'ignored',
});

const ACTION_COPY = Object.freeze({
  [BILLING_PAGE_ACTIONS.CHECKOUT]: Object.freeze({
    requestFailureMessage: ERROR_MESSAGES.CHECKOUT_SESSION_FAILED,
    fallbackApiFailureMessage: ERROR_MESSAGES.CHECKOUT_SESSION_FAILED,
    missingUrlMessage: 'Checkout did not return a redirect URL.',
    navigationFailedMessage: 'Checkout redirect failed. Please try again.',
  }),
  [BILLING_PAGE_ACTIONS.PORTAL]: Object.freeze({
    requestFailureMessage: ERROR_MESSAGES.PORTAL_SESSION_FAILED,
    fallbackApiFailureMessage: ERROR_MESSAGES.PORTAL_SESSION_FAILED,
    missingUrlMessage: 'Billing portal did not return a redirect URL.',
    navigationFailedMessage: 'Billing portal redirect failed. Please try again.',
  }),
});

/**
 * Build the typed result returned by each public billing action.
 *
 * Purpose: consumers can distinguish navigation handoff, a sanitized failure,
 * and a synchronously ignored duplicate without making the hook own routing.
 *
 * @param {string} status - One BILLING_ACTION_RESULT_STATUSES value.
 * @param {object | null} [error] - Structured action error for failed results.
 * @returns {{ status: string, error: object|null }}
 */
function createActionResult(status, error = null) {
  return { status, error };
}

/**
 * Calculate the remaining whole-second cooldown from its wall-clock snapshot.
 *
 * Purpose: elapsed wall-clock time continues to count while a browser tab is
 * suspended, and a live 429 cooldown survives UI error resets.
 *
 * @param {{ startedAtMs: number, initialSeconds: number } | null} cooldown
 * @returns {number} Non-negative remaining whole seconds.
 */
function getRemainingCooldownSeconds(cooldown) {
  if (!cooldown) {
    return 0;
  }

  const elapsedSeconds = Math.floor(Math.max(0, Date.now() - cooldown.startedAtMs) / 1000);
  return Math.max(0, cooldown.initialSeconds - elapsedSeconds);
}

/**
 * Orchestrate mutually exclusive Checkout and portal redirect actions.
 *
 * Purpose: provide the modal and Billing page with one secure nonce, duplicate
 * latch, API request, structured-error, Retry-After, and redirect implementation.
 * The optional navigator exists for deterministic tests; production defaults to
 * the allowlisted window.location.assign handoff in billingPageActions.
 *
 * @param {{ accountId: string|null, navigate?: (url: string) => void }} [options]
 * @returns {object} Billing action state and action methods.
 */
export function useBillingActions({ accountId = null, navigate } = {}) {
  const [actionLoading, setActionLoading] = useState('');
  const [actionError, setActionError] = useState(null);
  const [retryAfterSeconds, setRetryAfterSeconds] = useState(null);
  const [retryCountdownVersion, setRetryCountdownVersion] = useState(0);
  const actionLatchRef = useRef(null);
  const retryCooldownRef = useRef(null);
  const isMountedRef = useRef(true);
  const identityRef = useRef({ accountId, generation: 0 });

  // Invalidate during the identity render, before any old promise can navigate.
  // The guarded state reset also prevents a new account inheriting busy/error UI.
  if (identityRef.current.accountId !== accountId) {
    identityRef.current = { accountId, generation: identityRef.current.generation + 1 };
    actionLatchRef.current = null;
    retryCooldownRef.current = null;
    setActionLoading('');
    setActionError(null);
    setRetryAfterSeconds(null);
    setRetryCountdownVersion((version) => version + 1);
  }
  const generation = identityRef.current.generation;

  /** Check that an async result still owns this mounted account's action slot. */
  const ownsAction = useCallback((claim) => (
    isMountedRef.current
    && identityRef.current.generation === claim.generation
    && actionLatchRef.current === claim
  ), []);

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let intervalId = null;
    const countdownGeneration = identityRef.current.generation;

    /** Update the visible countdown from the preserved cooldown snapshot. */
    function updateRetryCountdown() {
      if (countdownGeneration !== identityRef.current.generation) {
        if (intervalId !== null) clearInterval(intervalId);
        return;
      }
      const remainingSeconds = getRemainingCooldownSeconds(retryCooldownRef.current);

      if (remainingSeconds <= 0) {
        retryCooldownRef.current = null;
        setRetryAfterSeconds(null);
        setActionError((currentError) => (
          currentError?.code === 'RATE_LIMIT_EXCEEDED' ? null : currentError
        ));

        if (intervalId !== null) {
          clearInterval(intervalId);
        }
        return;
      }

      setRetryAfterSeconds(remainingSeconds);
    }

    if (getRemainingCooldownSeconds(retryCooldownRef.current) > 0) {
      updateRetryCountdown();
      intervalId = setInterval(updateRetryCountdown, 1000);
    }

    return () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
      }
    };
  }, [retryCountdownVersion]);

  /**
   * Start a positive server-directed Retry-After countdown.
   *
   * @param {number|null} seconds - Preserved response cooldown.
   * @returns {void}
   */
  const startRetryCooldown = useCallback((seconds) => {
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      return;
    }

    retryCooldownRef.current = {
      startedAtMs: Date.now(),
      initialSeconds: seconds,
    };
    setRetryAfterSeconds(seconds);
    setRetryCountdownVersion((version) => version + 1);
  }, []);

  /**
   * Claim the shared synchronous action latch before any async boundary.
   *
   * @param {'checkout'|'portal'} action - Requested billing action.
   * @returns {object|null} Identity-bound claim, or null when submission is blocked.
   */
  const beginAction = useCallback((action) => {
    if (
      !accountId
      || identityRef.current.generation !== generation
      || actionLatchRef.current !== null
      || getRemainingCooldownSeconds(retryCooldownRef.current) > 0
    ) {
      return null;
    }

    const claim = { action, generation };
    actionLatchRef.current = claim;
    setActionLoading(action);
    setActionError(null);
    return claim;
  }, [accountId, generation]);

  /**
   * Release a failed action while preserving any server-directed cooldown.
   *
   * @param {object} error - Structured failure returned by the executor.
   * @param {object} claim - Account generation and action ownership token.
   * @returns {void}
   */
  const releaseFailedAction = useCallback((error, claim) => {
    if (!ownsAction(claim)) {
      return;
    }
    actionLatchRef.current = null;
    setActionLoading('');
    setActionError(error);
    startRetryCooldown(error?.retryAfterSeconds ?? null);
  }, [ownsAction, startRetryCooldown]);

  /**
   * Run a claimed action through the canonical redirect executor.
   *
   * @param {object} claim - Identity-bound claim for the billing action.
   * @param {() => Promise<object>} request - Relative same-origin API request.
   * @returns {Promise<{status: string, error: object|null}>}
   */
  const runClaimedAction = useCallback(async (claim, request) => {
    const { action } = claim;
    const outcome = await executeBillingRedirectAction({
      action,
      request,
      ...ACTION_COPY[action],
      navigate,
      shouldNavigate: () => ownsAction(claim),
    });

    // Stale errors must not reach callers that sign out on an unauthorized result.
    if (!ownsAction(claim)) {
      return createActionResult(BILLING_ACTION_RESULT_STATUSES.IGNORED);
    }

    if (outcome.error) {
      releaseFailedAction(outcome.error, claim);
      return createActionResult(BILLING_ACTION_RESULT_STATUSES.ERROR, outcome.error);
    }

    // Lifecycle cancellation is neither a redirect handoff nor a user-facing failure.
    if (!outcome.redirected) {
      actionLatchRef.current = null;
      return createActionResult(BILLING_ACTION_RESULT_STATUSES.IGNORED);
    }

    return createActionResult(BILLING_ACTION_RESULT_STATUSES.REDIRECTING);
  }, [navigate, ownsAction, releaseFailedAction]);

  /**
   * Start Premium Checkout with a fresh secure per-attempt nonce.
   *
   * @param {string} planId - Canonical catalog plan identifier.
   * @returns {Promise<{status: string, error: object|null}>}
   */
  const startCheckout = useCallback(async (planId) => {
    const claim = beginAction(BILLING_PAGE_ACTIONS.CHECKOUT);
    if (!claim) {
      return createActionResult(BILLING_ACTION_RESULT_STATUSES.IGNORED);
    }

    let checkoutAttemptNonce;

    try {
      checkoutAttemptNonce = createCheckoutAttemptNonce();
    } catch (error) {
      const nonceError = createBillingActionError({
        code: 'CHECKOUT_NONCE_UNAVAILABLE',
        message: ERROR_MESSAGES.CHECKOUT_SESSION_FAILED,
      });
      releaseFailedAction(nonceError, claim);
      return createActionResult(BILLING_ACTION_RESULT_STATUSES.ERROR, nonceError);
    }

    return runClaimedAction(
      claim,
      () => api.post('/api/billing/checkout', { plan: planId, checkoutAttemptNonce })
    );
  }, [beginAction, releaseFailedAction, runClaimedAction]);

  /**
   * Open the server-created Billing Portal through the shared action latch.
   *
   * @returns {Promise<{status: string, error: object|null}>}
   */
  const openPortal = useCallback(async () => {
    const claim = beginAction(BILLING_PAGE_ACTIONS.PORTAL);
    if (!claim) {
      return createActionResult(BILLING_ACTION_RESULT_STATUSES.IGNORED);
    }

    return runClaimedAction(
      claim,
      () => api.post('/api/billing/portal', {})
    );
  }, [beginAction, runClaimedAction]);

  /**
   * Clear stale UI errors without releasing a request or active 429 cooldown.
   *
   * Purpose: a reopened modal starts visually clean but cannot bypass an active
   * redirect latch or immediately resubmit during the server's retry window.
   *
   * @returns {void}
   */
  const resetActionState = useCallback(() => {
    setActionError(null);

    const remainingSeconds = getRemainingCooldownSeconds(retryCooldownRef.current);

    if (remainingSeconds > 0) {
      setRetryAfterSeconds(remainingSeconds);
      return;
    }

    retryCooldownRef.current = null;
    setRetryAfterSeconds(null);
    setRetryCountdownVersion((version) => version + 1);
  }, []);

  return {
    actionLoading,
    actionError,
    retryAfterSeconds,
    resetActionState,
    startCheckout,
    openPortal,
  };
}
