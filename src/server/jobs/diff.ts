import { get, type Row } from '../store.js';
import { git } from '../git.js';
import type { DiffOptions } from '../structured-diff.js';
import {
  readUntrackedDiffFile,
  structuredWorktreeDiff,
  structuredWorktreeFileDiff,
  worktreeDiff,
  type WorktreeDiffTarget
} from '../worktree-diff.js';

export { readUntrackedDiffFile };

function jobDiffTarget(job: Row): WorktreeDiffTarget {
  return {
    path: job.path,
    pruned: Boolean(job.worktreePruned),
    resolveBaseSha: async (headSha) => {
      const repo = get('repos', job.repoId);
      if (!repo) return null;
      const target = job.targetBranch && job.targetBranch !== 'auto' ? job.targetBranch : repo.base;
      return job.baseSha || (await git(job.path, 'merge-base', 'HEAD', `refs/heads/${target}`).catch(() => headSha));
    }
  };
}

export async function jobDiff(job: Row) {
  return worktreeDiff(jobDiffTarget(job));
}

export async function structuredJobDiff(job: Row, options: DiffOptions = {}) {
  return structuredWorktreeDiff(jobDiffTarget(job), options);
}

export async function structuredJobFileDiff(job: Row, path: string, options: Pick<DiffOptions, 'includeHidden'> = {}) {
  return structuredWorktreeFileDiff(jobDiffTarget(job), path, options);
}
