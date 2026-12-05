/**
 * Exercise pending Add recovery with real job hooks and controlled API reads.
 * @jest-environment jsdom
 */
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const mockApiGet = jest.fn();
const mockApiPost = jest.fn();

jest.mock('../../lib/api.js', () => ({
  api: {
    get: (...args) => mockApiGet(...args),
    post: (...args) => mockApiPost(...args),
  },
}));

const { DashboardStateProvider, useDashboardJobsRefresh } = require('../DashboardStateContext');
const { useJobs } = require('../../hooks/useJobs');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let container;
let jobs;
let queueSubmission;
let retryJobsRefresh;
const savedJob = { id: 'saved-job', company: 'Saved company', status: 'applied' };

/** Expose real list state and the page's submission callback for race assertions. */
function Workspace() {
  jobs = useJobs('user-123');
  const refresh = useDashboardJobsRefresh(jobs.refetch, jobs.isJobsFetchPending);
  queueSubmission = refresh.refreshJobsForSubmission;
  retryJobsRefresh = refresh.retryJobsRefresh;
  return null;
}

/** Build the nested jobs API envelope for the supplied server rows. */
function jobsResponse(rows) {
  return { data: { data: { data: rows, count: rows.length } }, error: null };
}

/** Control a read's completion so mutations and remounts can supersede it. */
function deferred() {
  let resolve;
  const promise = new Promise(finish => { resolve = finish; });
  return { promise, resolve };
}

/** Toggle the private workspace while preserving its account's pending Adds. */
async function renderWorkspace(active = true) {
  await act(async () => {
    root.render(React.createElement(DashboardStateProvider, null,
      active ? React.createElement(Workspace) : null));
  });
}

beforeEach(() => {
  mockApiGet.mockReset().mockResolvedValue(jobsResponse([]));
  mockApiPost.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it('shares the mount read for every submission already pending when it starts', async () => {
  await renderWorkspace();
  await renderWorkspace(false);
  const submissions = [{}, {}];
  submissions.forEach(queueSubmission);
  const mountRead = deferred();
  mockApiGet.mockReturnValueOnce(mountRead.promise);
  await renderWorkspace();
  expect(mockApiGet).toHaveBeenCalledTimes(2);

  await act(async () => { mountRead.resolve(jobsResponse([savedJob])); });
  expect(jobs.allJobs).toEqual([savedJob]);
  await act(async () => { submissions.forEach(queueSubmission); });
  expect(mockApiGet).toHaveBeenCalledTimes(2);
});

it.each([true, false])('reads again for a submission arriving during mount, with earlier pending work: %s', async (pendingAtMount) => {
  await renderWorkspace();
  await renderWorkspace(false);
  const firstSubmission = {};
  const laterSubmission = {};
  if (pendingAtMount) queueSubmission(firstSubmission);
  const mountRead = deferred();
  const followUpRead = deferred();
  mockApiGet.mockReturnValueOnce(mountRead.promise).mockReturnValueOnce(followUpRead.promise);
  await renderWorkspace();
  await act(async () => { queueSubmission(laterSubmission); });
  expect(mockApiGet).toHaveBeenCalledTimes(2);

  await act(async () => { mountRead.resolve(jobsResponse([savedJob])); });
  expect(mockApiGet).toHaveBeenCalledTimes(3);
  expect(jobs.allJobs).toEqual([savedJob]);
  const laterJob = { ...savedJob, id: 'later-job' };
  await act(async () => { followUpRead.resolve(jobsResponse([laterJob, savedJob])); });
  expect(jobs.allJobs).toEqual([laterJob, savedJob]);
  await act(async () => {
    if (pendingAtMount) queueSubmission(firstSubmission);
    queueSubmission(laterSubmission);
  });
  expect(mockApiGet).toHaveBeenCalledTimes(3);
});

it('retains pending submissions after a failed mount read without applying its rows', async () => {
  await renderWorkspace();
  await renderWorkspace(false);
  const submission = {};
  queueSubmission(submission);
  mockApiGet.mockResolvedValueOnce({ ...jobsResponse([savedJob]), error: { code: 'FETCH_FAILED' } });
  await renderWorkspace();
  expect(mockApiGet).toHaveBeenCalledTimes(2);
  expect(jobs.allJobs).toEqual([]);
  expect(jobs.error).toBeTruthy();

  mockApiGet.mockResolvedValueOnce(jobsResponse([savedJob]));
  await act(async () => { queueSubmission(submission); });
  expect(mockApiGet).toHaveBeenCalledTimes(3);
  expect(jobs.allJobs).toEqual([savedJob]);
});

it('retries pending submissions when a concurrent Add supersedes the mount read', async () => {
  await renderWorkspace();
  await renderWorkspace(false);
  const submission = {};
  queueSubmission(submission);
  const mountRead = deferred();
  const retryRead = deferred();
  mockApiGet.mockReturnValueOnce(mountRead.promise).mockReturnValueOnce(retryRead.promise);
  await renderWorkspace();
  expect(mockApiGet).toHaveBeenCalledTimes(2);

  const newJob = { ...savedJob, id: 'new-job' };
  mockApiPost.mockResolvedValue({ data: { data: [newJob], storageSummary: { activeCount: 2 } }, error: null });
  await act(async () => { await jobs.addJob(newJob); });
  await act(async () => { mountRead.resolve(jobsResponse([savedJob])); });
  expect(jobs.allJobs).toEqual([newJob]);
  expect(mockApiGet).toHaveBeenCalledTimes(3);

  await act(async () => { retryRead.resolve(jobsResponse([newJob, savedJob])); });
  expect(jobs.allJobs).toEqual([newJob, savedJob]);
  await act(async () => { queueSubmission(submission); });
  expect(mockApiGet).toHaveBeenCalledTimes(3);
});

/** A superseded runner must neither unlock a live retry nor restart recovery after its failure. */
it.each(['before', 'after'])('keeps explicit retry ownership when an invalidated read settles %s the retry fails', async (oldTiming) => {
  await renderWorkspace();
  const firstSubmission = {};
  const laterSubmission = {};
  const oldRead = deferred();
  const retryRead = deferred();
  mockApiGet.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(retryRead.promise);
  await act(async () => { queueSubmission(firstSubmission); });
  const newJob = { ...savedJob, id: 'new-job' };
  mockApiPost.mockResolvedValue({ data: { data: [newJob], storageSummary: { activeCount: 2 } }, error: null });
  await act(async () => { await jobs.addJob(newJob); });
  act(() => {
    retryJobsRefresh();
    retryJobsRefresh();
  });
  expect(mockApiGet).toHaveBeenCalledTimes(3);

  if (oldTiming === 'before') {
    await act(async () => { oldRead.resolve(jobsResponse([savedJob])); });
  }
  await act(async () => {
    retryJobsRefresh();
    queueSubmission(laterSubmission);
  });
  expect(mockApiGet).toHaveBeenCalledTimes(3);
  expect(jobs.loading).toBe(true);
  expect(jobs.allJobs).toEqual([newJob]);
  await act(async () => { retryRead.resolve({ error: { code: 'FETCH_FAILED' } }); });
  if (oldTiming === 'after') {
    await act(async () => { oldRead.resolve(jobsResponse([savedJob])); });
  }
  expect(mockApiGet).toHaveBeenCalledTimes(3);
  expect(jobs.error).toBeTruthy();
  expect(jobs.allJobs).toEqual([newJob]);

  mockApiGet.mockResolvedValueOnce(jobsResponse([newJob, savedJob]));
  await act(async () => { retryJobsRefresh(); });
  expect(jobs.allJobs).toEqual([newJob, savedJob]);
  expect(jobs.error).toBeNull();
  await act(async () => {
    queueSubmission(firstSubmission);
    queueSubmission(laterSubmission);
    retryJobsRefresh();
  });
  expect(mockApiGet).toHaveBeenCalledTimes(4);
  expect(mockApiPost).toHaveBeenCalledTimes(1);
});

/** Both settlement orders must stop automatic recovery while allowing an explicit retry. */
it.each(['before', 'after'])('stops recovery when the replacement mount fails %s the old read settles', async (failureTiming) => {
  await renderWorkspace();
  await renderWorkspace(false);
  const submission = {};
  queueSubmission(submission);
  const oldRead = deferred();
  const replacementRead = deferred();
  mockApiGet.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(replacementRead.promise);
  await renderWorkspace();
  await renderWorkspace(false);
  await renderWorkspace();
  expect(mockApiGet).toHaveBeenCalledTimes(3);

  if (failureTiming === 'before') {
    await act(async () => { replacementRead.resolve({ error: { code: 'FETCH_FAILED' } }); });
    expect(mockApiGet).toHaveBeenCalledTimes(3);
  }
  await act(async () => { oldRead.resolve(jobsResponse([savedJob])); });
  expect(jobs.allJobs).toEqual([]);
  if (failureTiming === 'after') {
    await act(async () => { replacementRead.resolve({ error: { code: 'FETCH_FAILED' } }); });
  }
  expect(mockApiGet).toHaveBeenCalledTimes(3);
  expect(jobs.error).toBeTruthy();

  mockApiGet.mockResolvedValueOnce(jobsResponse([savedJob]));
  await act(async () => { queueSubmission(submission); });
  expect(jobs.allJobs).toEqual([savedJob]);
  expect(mockApiGet).toHaveBeenCalledTimes(4);
});

/** A post-failure submission must survive the old runner and share one fresh recovery read. */
it.each([true, false])('hands off submissions queued after replacement failure, with recovery success: %s', async (recoverySucceeds) => {
  await renderWorkspace();
  await renderWorkspace(false);
  const firstSubmission = {};
  queueSubmission(firstSubmission);
  const oldRead = deferred();
  const replacementRead = deferred();
  const recoveryRead = deferred();
  mockApiGet.mockReturnValueOnce(oldRead.promise)
    .mockReturnValueOnce(replacementRead.promise)
    .mockReturnValueOnce(recoveryRead.promise);
  await renderWorkspace();
  await renderWorkspace(false);
  await renderWorkspace();

  await act(async () => { replacementRead.resolve({ error: { code: 'FETCH_FAILED' } }); });
  expect(jobs.error).toBeTruthy();
  const laterSubmission = {};
  await act(async () => {
    queueSubmission(laterSubmission);
    queueSubmission(laterSubmission);
  });
  expect(mockApiGet).toHaveBeenCalledTimes(3);

  await act(async () => { oldRead.resolve(jobsResponse([savedJob])); });
  expect(mockApiGet).toHaveBeenCalledTimes(4);
  expect(jobs.allJobs).toEqual([]);

  const laterJob = { ...savedJob, id: 'later-job' };
  await act(async () => {
    recoveryRead.resolve(recoverySucceeds
      ? jobsResponse([laterJob, savedJob])
      : { error: { code: 'FETCH_FAILED' } });
  });
  if (recoverySucceeds) {
    expect(jobs.allJobs).toEqual([laterJob, savedJob]);
    await act(async () => {
      queueSubmission(firstSubmission);
      queueSubmission(laterSubmission);
    });
  } else {
    expect(jobs.allJobs).toEqual([]);
    expect(jobs.error).toBeTruthy();
  }
  expect(mockApiGet).toHaveBeenCalledTimes(4);
});
