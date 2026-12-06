import { useState } from 'react';
import { useDashboardState } from '../contexts/DashboardStateContext';
import { JobFormFields, INITIAL_FORM_DATA } from './forms/index.js';
import Spinner from './Spinner.jsx';
import { COMPANY_MAX_LENGTH, POSITION_MAX_LENGTH, NOTES_MAX_LENGTH, SALARY_MAX_VALUE } from '../../shared/validations/jobSchema.js';

export default function JobForm({ onSubmit, onCancel, saving }) {
  const [formData, setFormData] = useDashboardState('addDraft', INITIAL_FORM_DATA);
  const [fieldErrors, setFieldErrors] = useState({});

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
    if (fieldErrors[name]) {
      setFieldErrors(prev => ({ ...prev, [name]: null }));
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    const newErrors = {};
    if (formData.company && formData.company.length > COMPANY_MAX_LENGTH)
      newErrors.company = `Company must be ${COMPANY_MAX_LENGTH} characters or fewer (${formData.company.length}/${COMPANY_MAX_LENGTH})`;
    if (formData.position && formData.position.length > POSITION_MAX_LENGTH)
      newErrors.position = `Position must be ${POSITION_MAX_LENGTH} characters or fewer (${formData.position.length}/${POSITION_MAX_LENGTH})`;
    if (formData.notes && formData.notes.length > NOTES_MAX_LENGTH)
      newErrors.notes = `Notes must be ${NOTES_MAX_LENGTH} characters or fewer (${formData.notes.length}/${NOTES_MAX_LENGTH})`;
    const minVal = formData.salary_min !== '' ? Number(formData.salary_min) : null;
    const maxVal = formData.salary_max !== '' ? Number(formData.salary_max) : null;
    if (minVal != null && (minVal < 0 || minVal > SALARY_MAX_VALUE || !Number.isInteger(minVal)))
      newErrors.salary_min = 'Must be a whole number between 0 and 10,000,000';
    if (maxVal != null && (maxVal < 0 || maxVal > SALARY_MAX_VALUE || !Number.isInteger(maxVal)))
      newErrors.salary_max = 'Must be a whole number between 0 and 10,000,000';
    if (minVal != null && maxVal != null && maxVal < minVal)
      newErrors.salary_max = 'Max salary must be greater than or equal to min salary';
    if (Object.keys(newErrors).length) {
      setFieldErrors(newErrors);
      return;
    }
    const submitData = {
      ...formData,
      salary_min: minVal,
      salary_max: maxVal,
    };
    onSubmit(submitData);
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="dashboard-raised-panel mb-5 p-4 text-dashboard-text sm:p-6"
    >
      <h2 className="mb-5 text-lg font-semibold text-dashboard-text">Add Application</h2>

      <JobFormFields formData={formData} onChange={handleChange} errors={fieldErrors} />

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <button
          type="button"
          onClick={onCancel}
          className="dashboard-control dashboard-focus-ring min-h-9 px-5 py-2 text-sm font-medium text-dashboard-muted transition-colors hover:border-dashboard-accent/60 hover:bg-dashboard-surface-hover hover:text-dashboard-text"
        >
          Cancel
        </button>
        <button
          type="submit"
          className="dashboard-focus-ring min-h-9 rounded-dashboard-control border border-dashboard-accent bg-dashboard-accent px-5 py-2 text-sm font-semibold text-dashboard-accent-ink shadow-dashboard-panel transition-colors hover:bg-dashboard-accent-hover disabled:cursor-not-allowed disabled:opacity-60"
          disabled={saving}
        >
          {saving ? <><Spinner size="sm" className="mr-1.5 inline" />Adding...</> : 'Save Application'}
        </button>
      </div>
    </form>
  );
}
