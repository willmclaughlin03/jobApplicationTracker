import { useCallback } from 'react';
import { useDashboardState, useClearDashboardState } from '../contexts/DashboardStateContext';

/** Retain form selection during auth pauses; explicit open/close discards old drafts. */
export function useJobFormModal() {
  const [showForm, setShowForm] = useDashboardState('showForm', false);
  const [editingJob, setEditingJob] = useDashboardState('editingJob', null);
  const clearDrafts = useClearDashboardState();

  /** Start a fresh Add workflow and dismiss any edit selection. */
  const openAddForm = useCallback(() => {
    clearDrafts('addDraft', 'editDraft');
    setShowForm(true);
    setEditingJob(null);
  }, [clearDrafts, setShowForm, setEditingJob]);

  /** Start an edit for job and discard the previous form's draft. */
  const openEditForm = useCallback((job) => {
    clearDrafts('addDraft', 'editDraft');
    setEditingJob(job);
    setShowForm(false);
  }, [clearDrafts, setEditingJob, setShowForm]);

  /** Explicitly close both workflows and forget their retained drafts. */
  const closeForm = useCallback(() => {
    clearDrafts('addDraft', 'editDraft');
    setShowForm(false);
    setEditingJob(null);
  }, [clearDrafts, setShowForm, setEditingJob]);

  /** Close Add after cancellation or a successful submission. */
  const closeAddForm = useCallback(() => {
    clearDrafts('addDraft');
    setShowForm(false);
  }, [clearDrafts, setShowForm]);

  /** Close Edit after cancellation or a successful save. */
  const closeEditForm = useCallback(() => {
    clearDrafts('editDraft');
    setEditingJob(null);
  }, [clearDrafts, setEditingJob]);

  /** An explicit Add toggle starts or ends a fresh draft. */
  const toggleAddForm = useCallback(() => {
    clearDrafts('addDraft');
    setShowForm(prev => !prev);
  }, [clearDrafts, setShowForm]);

  return {
    showForm,
    editingJob,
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
