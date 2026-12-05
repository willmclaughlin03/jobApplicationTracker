import { useEffect, useCallback, useMemo, useRef } from 'react';
import { usePagination } from './usePagination.js';
import { useJobsQuery, useAddJob, useUpdateJob, useDeleteJob } from './jobs/index.js';
import { filterJobs } from '../lib/filterJobs.js';
import { useDashboardJobsMountRead } from '../contexts/DashboardStateContext.js';

const PAGE_SIZE = 10;
const EMPTY_COUNTS = { applied: 0, interviewing: 0, offered: 0, rejected: 0, accepted: 0 };

/**
 * Composes all job state and operations for the job list UI.
 *
 * Purpose: Loads all jobs once on mount, then filters and paginates
 * client-side so that status/search changes cost zero extra API calls.
 *
 * Connects to:
 * - useJobsQuery — fetches + caches the full job list in memory
 * - useAddJob / useUpdateJob / useDeleteJob — CRUD mutations
 * - usePagination — tracks currentPage / totalCount / goToPage
 * - filterJobs — pure client-side filter (status + company name search)
 *
 * @param {string} userId - Authenticated user ID; triggers initial fetch on mount
 * @param {string|null} statusFilter - Filters jobs by status (client-side, no API call)
 * @param {string} searchQuery - Case-insensitive company name search (client-side, no API call)
 * @param {number|null} salaryMin - Minimum salary filter (client-side, no API call)
 * @param {number|null} salaryMax - Maximum salary filter (client-side, no API call)
 * @param {Set<string>|null} selectedDates - Set of "YYYY-MM-DD" strings to filter by applied date
 *
 * Note: allJobs (unfiltered) is intentionally returned for the activity calendar so its heatmap
 * always reflects the user's full history, regardless of any active status/search/salary filters.
 */
export function useJobs(userId, statusFilter = null, searchQuery = '', salaryMin = null, salaryMax = null, selectedDates = null) {
  const { currentPage, setCurrentPage, setTotalCount, goToPage } = usePagination(PAGE_SIZE);

  const {
    jobs: allJobs,
    storageSummary,
    loading,
    error: queryError,
    clearError: clearQueryError,
    fetchJobs,
    isJobsFetchPending,
    refreshStorageSummary,
    invalidateJobsFetches,
    applyStorageSummary,
    prependJob,
    updateJobInList,
    removeJobFromList,
  } = useJobsQuery();
  const mutationSequenceRef = useRef(0);
  const addMutationInFlightRef = useRef(false);
  const deleteMutationInFlightRef = useRef(false);
  const activeRef = useRef(Boolean(userId));
  const generationRef = useRef(0);
  const fetchJobsOnMount = useDashboardJobsMountRead(fetchJobs);

  // Home unmounts private work on an auth pause. Invalidate its continuations so
  // an old mutation cannot refresh storage or close a restored same-account draft.
  useEffect(() => {
    activeRef.current = Boolean(userId);
    if (userId) void fetchJobsOnMount();
    return () => {
      activeRef.current = false;
      generationRef.current += 1;
    };
  }, [userId, fetchJobsOnMount]);

  // Full filter including selected dates: drives the job table and pagination
  const filteredJobs = useMemo(
    () => filterJobs(allJobs, statusFilter, searchQuery, salaryMin, salaryMax, selectedDates),
    [allJobs, statusFilter, searchQuery, salaryMin, salaryMax, selectedDates]
  );

  // Keep pagination totals and the active page valid as filtered results change.
  useEffect(() => {
    const totalCount = filteredJobs.length;
    const lastPage = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

    setTotalCount(totalCount);
    setCurrentPage(page => Math.min(page, lastPage));
  }, [filteredJobs.length, setCurrentPage, setTotalCount]);

  // Reset to page 1 when filters change. Uses setCurrentPage (stable useState setter)
  // rather than goToPage to avoid a double-run caused by goToPage changing reference
  // whenever totalPages updates after setTotalCount.
  useEffect(() => {
    setCurrentPage(1);
  }, [statusFilter, searchQuery, salaryMin, salaryMax, selectedDates, setCurrentPage]);

  // Slice the filtered list for the current page
  const pageStart = (currentPage - 1) * PAGE_SIZE;
  const jobs = filteredJobs.slice(pageStart, pageStart + PAGE_SIZE);

  /**
   * Marks the beginning of a count-changing job mutation.
   *
   * Purpose: response-carried storage summaries should only apply directly
   * when no newer add/delete mutation has started since that request began.
   *
   * @returns {number} Monotonic mutation sequence id.
   */
  const beginStorageMutation = useCallback(() => {
    mutationSequenceRef.current += 1;
    return mutationSequenceRef.current;
  }, []);

  /**
   * Applies mutation-returned storage metadata or falls back to status refresh.
   *
   * Purpose: latest mutation summaries can skip the extra read, while stale or
   * missing summaries keep using the existing count-only refresh path.
   *
   * @param {object|null|undefined} nextStorageSummary - Optional mutation summary metadata.
   * @param {number} mutationSequence - Sequence id captured before the mutation request.
   * @returns {void}
   */
  const syncStorageSummaryAfterMutation = useCallback((nextStorageSummary, mutationSequence) => {
    if (
      nextStorageSummary
      && mutationSequence === mutationSequenceRef.current
      && applyStorageSummary(nextStorageSummary)
    ) {
      return;
    }

    void refreshStorageSummary();
  }, [applyStorageSummary, refreshStorageSummary]);

  /**
   * Applies a created job locally and syncs count-only storage metadata.
   *
   * Purpose: the POST response may now carry the server-built summary; when it
   * does not, the existing storage-status refresh remains the compatibility
   * fallback.
   *
   * @param {object} newJob - Created job row returned by the jobs API.
   * @param {object|null} nextStorageSummary - Optional storage summary returned by POST.
   * @param {number} mutationSequence - Sequence id captured before the add request.
   * @returns {void}
   */
  const handleAddJobSuccess = useCallback((newJob, nextStorageSummary, mutationSequence) => {
    invalidateJobsFetches();
    prependJob(newJob);
    syncStorageSummaryAfterMutation(nextStorageSummary, mutationSequence);
  }, [invalidateJobsFetches, prependJob, syncStorageSummaryAfterMutation]);

  /**
   * Removes a deleted job locally and refreshes count-only storage metadata.
   *
   * Purpose: active counts and projected overflow can change after deletes even
   * though the table can update immediately from the deleted row id.
   *
   * @param {string} id - Deleted job id returned by the delete flow.
   * @param {object|null} nextStorageSummary - Optional storage summary returned by DELETE.
   * @param {number} mutationSequence - Sequence id captured before the delete request.
   * @returns {void}
   */
  const handleDeleteJobSuccess = useCallback((id, nextStorageSummary, mutationSequence) => {
    invalidateJobsFetches();
    removeJobFromList(id);
    syncStorageSummaryAfterMutation(nextStorageSummary, mutationSequence);
  }, [invalidateJobsFetches, removeJobFromList, syncStorageSummaryAfterMutation]);

  /**
   * Applies an updated job locally after invalidating older full-list reads.
   *
   * Purpose: a delayed `/api` list response can reflect pre-update data, so
   * successful PUT mutations bump the list request id before local state merge.
   *
   * @param {string} id - Updated job id.
   * @param {object} updates - Validated update payload sent to the API.
   * @returns {void}
   */
  const handleUpdateJobSuccess = useCallback((id, updates) => {
    invalidateJobsFetches();
    updateJobInList(id, updates);
  }, [invalidateJobsFetches, updateJobInList]);

  const {
    addJob: executeAddJob,
    saving: addSaving,
    error: addError,
    clearError: clearAddError,
  } = useAddJob();
  const {
    updateJob: executeUpdateJob,
    saving: updateSaving,
    error: updateError,
    clearError: clearUpdateError,
  } = useUpdateJob();
  const {
    deleteJob: executeDeleteJob,
    deleting,
    error: deleteError,
    clearError: clearDeleteError,
  } = useDeleteJob();

  const error = useMemo(
    () => queryError || addError || updateError || deleteError,
    [queryError, addError, updateError, deleteError]
  );

  const clearError = useCallback(() => {
    clearQueryError();
    clearAddError();
    clearUpdateError();
    clearDeleteError();
  }, [clearQueryError, clearAddError, clearUpdateError, clearDeleteError]);

  // Derive status counts from the in-memory job list (no extra API call)
  const statusCounts = useMemo(() => {
    const counts = { ...EMPTY_COUNTS };
    for (const job of allJobs) {
      if (Object.prototype.hasOwnProperty.call(counts, job.status)) {
        counts[job.status]++;
      }
    }
    return counts;
  }, [allJobs]);

  /**
   * Adds a job and applies local list/storage updates on success.
   *
   * Purpose: capture mutation ordering before the network request so delayed
   * POST summaries cannot overwrite newer add/delete outcomes.
   *
   * @param {object} jobData - Validated by the server-side job create route.
   * @returns {Promise<object>} The useAddJob mutation result.
   */
  const addJob = useCallback(async (jobData) => {
    if (!activeRef.current || addMutationInFlightRef.current) {
      return { success: false, data: null, storageSummary: null, error: null, skipped: true };
    }

    addMutationInFlightRef.current = true;
    const mutationSequence = beginStorageMutation();
    const generation = generationRef.current;

    try {
      const result = await executeAddJob(jobData);
      if (!activeRef.current || generation !== generationRef.current) {
        // A committed Add belongs to its retained draft even after a pause.
        // Keep ordinary success callbacks suppressed; only its live form owner
        // may reconcile this row without issuing another POST.
        return { success: false, stale: true, data: result.success ? result.data : null };
      }

      if (result.success && result.data) {
        handleAddJobSuccess(result.data, result.storageSummary, mutationSequence);
      }

      return result;
    } finally {
      addMutationInFlightRef.current = false;
    }
  }, [executeAddJob, beginStorageMutation, handleAddJobSuccess]);

  /**
   * Save an edit only from a live workspace and ignore pre-pause completions.
   * id/updates identify the edit; stale saves never close a retained draft.
   */
  const updateJob = useCallback(async (id, updates) => {
    if (!activeRef.current) return { success: false, skipped: true };
    const generation = generationRef.current;
    const result = await executeUpdateJob(id, updates);
    if (!activeRef.current || generation !== generationRef.current) {
      return { success: false, stale: true };
    }
    if (result.success) handleUpdateJobSuccess(id, updates);
    return result;
  }, [executeUpdateJob, handleUpdateJobSuccess]);

  /**
   * Deletes a job and applies local list/storage updates on success.
   *
   * Purpose: use a fresh DELETE response summary when present, while
   * keeping the storage-status refresh fallback for older or summary-less responses.
   *
   * @param {string} id - Job id selected for deletion.
   * @returns {Promise<object>} The useDeleteJob mutation result.
   */
  const deleteJob = useCallback(async (id) => {
    if (!activeRef.current || deleteMutationInFlightRef.current) {
      return { success: false, storageSummary: null, error: null, skipped: true };
    }

    deleteMutationInFlightRef.current = true;
    const mutationSequence = beginStorageMutation();
    const generation = generationRef.current;

    try {
      const result = await executeDeleteJob(id);
      if (!activeRef.current || generation !== generationRef.current) {
        return { success: false, stale: true };
      }

      if (result.success) {
        handleDeleteJobSuccess(id, result.storageSummary, mutationSequence);
      }

      return result;
    } finally {
      deleteMutationInFlightRef.current = false;
    }
  }, [beginStorageMutation, executeDeleteJob, handleDeleteJobSuccess]);

  return {
    jobs,
    allJobs,
    filteredJobs,
    storageSummary,
    loading,
    saving: addSaving || updateSaving,
    deleting,
    error,
    clearError,
    addJob,
    updateJob,
    deleteJob,
    refreshStorageSummary,
    refetch: fetchJobs,
    isJobsFetchPending,
    currentPage,
    totalCount: filteredJobs.length,
    totalJobs: allJobs.length,
    statusCounts,
    pageSize: PAGE_SIZE,
    goToPage,
  };
}
