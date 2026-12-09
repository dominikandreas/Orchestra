// Jobs barrel (Phase 3B M3b). Implementation split by concern into ./jobs/
// submodules; this file re-exports every public name so all existing
// `./jobs.js` import paths (routes, pipelines, tools, startup, tests) stay
// valid. No module-level side effects existed in the original file, so
// evaluation order is not load-bearing here (cycles between submodules are
// function-body-only references).
export { ensureOwnerIpc } from './jobs/runtime.js';
export { visibleAgent, enqueue, signalJob, updateJobSettings, withJobSignalLock, signalJobAuthorized, deliverJobSettingsAuthorized, deliverJobSettingsIfRunning } from './jobs/enqueue.js';
export { runTests, runJob, stageJobChanges, publishJobBranch, submitChangeForJob, forkJob } from './jobs/execute.js';
export { jobDiff, structuredJobDiff, readUntrackedDiffFile, structuredJobFileDiff } from './jobs/diff.js';
export { recoverJobs, resumeInterruptedJobs, isReadOnlyJob, shouldRunPostJobTests, selectQueuedJobsToStart, maxMutatingPerRepo, maxConcurrentTests, startQueue, shutdownJobs } from './jobs/scheduler.js';
export { scanAutomation, emitAutomation, queueRequestedReview, maybeAutoMerge } from './jobs/automation.js';
