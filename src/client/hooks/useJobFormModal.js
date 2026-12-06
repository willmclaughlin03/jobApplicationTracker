import { useCallback, useRef } from 'react';
import { useDashboardState, useClearDashboardState } from '../contexts/DashboardStateContext';

/** Retain form selection during auth pauses; explicit open/close discards old drafts. */
export function useJobFormModal() {
  const [showForm, setShowForm] = useDashboardState('showForm', false);
  const [editingJob, setEditingJob] = useDashboardState('editingJob', null);
  const [addSubmission, setAddSubmission] = useDashboardState('addSubmission', null);
  const addSubmissionRef = useRef(addSubmission);
  const clearDrafts = useClearDashboardState();

  /** Release this draft's submission on failure or an explicit workflow change. */
  const clearAddSubmission = useCallback(() => {
    addSubmissionRef.current = null;
    setAddSubmission(null);
  }, [setAddSubmission]);

  /**
   * Retain one Add promise with its draft, including across auth pauses.
   * addJob/jobData start the request once; repeat submits share its outcome.
   */
  const submitAddJob = useCallback((addJob, jobData) => {
    if (addSubmissionRef.current) return addSubmissionRef.current.promise;
    const submission = { promise: addJob(jobData) };
    addSubmissionRef.current = submission;
    setAddSubmission(submission);
    return submission.promise;
  }, [setAddSubmission]);

  /** Start a fresh Add workflow and dismiss any edit selection. */
  const openAddForm = useCallback(() => {
    clearAddSubmission();
    clearDrafts('addDraft', 'editDraft');
    setShowForm(true);
    setEditingJob(null);
  }, [clearAddSubmission, clearDrafts, setShowForm, setEditingJob]);

  /** Start an edit for job and discard the previous form's draft. */
  const openEditForm = useCallback((job) => {
    clearAddSubmission();
    clearDrafts('addDraft', 'editDraft');
    setEditingJob(job);
    setShowForm(false);
  }, [clearAddSubmission, clearDrafts, setEditingJob, setShowForm]);

  /** Explicitly close both workflows and forget their retained drafts. */
  const closeForm = useCallback(() => {
    clearAddSubmission();
    clearDrafts('addDraft', 'editDraft');
    setShowForm(false);
    setEditingJob(null);
  }, [clearAddSubmission, clearDrafts, setShowForm, setEditingJob]);

  /** Close Add after cancellation or a successful submission. */
  const closeAddForm = useCallback(() => {
    clearAddSubmission();
    clearDrafts('addDraft');
    setShowForm(false);
  }, [clearAddSubmission, clearDrafts, setShowForm]);

  /** Close Edit after cancellation or a successful save. */
  const closeEditForm = useCallback(() => {
    clearDrafts('editDraft');
    setEditingJob(null);
  }, [clearDrafts, setEditingJob]);

  /** An explicit Add toggle starts or ends a fresh draft. */
  const toggleAddForm = useCallback(() => {
    clearAddSubmission();
    clearDrafts('addDraft');
    setShowForm(prev => !prev);
  }, [clearAddSubmission, clearDrafts, setShowForm]);

  return {
    showForm,
    editingJob,
    addSubmission,
    submitAddJob,
    clearAddSubmission,
    openAddForm,
    openEditForm,
    closeForm,
    closeAddForm,
    closeEditForm,
    toggleAddForm,
    setShowForm,
    setEditingJob,
  };
}
