import { existsSync, constants, openSync, closeSync, fstatSync, lstatSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { git } from './git.js';
import { gitOutput, GitCommandError } from './git-process.js';
import {
  BASE_DIFF_ARGS,
  capUtf8,
  formatNewFileDiff,
  hiddenDiffReason,
  parseDiffHunks,
  MAX_DIFF_FILE_BYTES,
  MAX_DIFF_PATCH_BYTES,
  type DiffOptions,
  type DiffFile,
  type DiffHunk
} from './structured-diff.js';

export type WorktreeDiffTarget = {
  path?: string | null;
  pruned?: boolean;
  resolveBaseSha: (headSha: string) => Promise<string | null>;
};

const numstat = (out: string) =>
  out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [a, d, ...p] = l.split('\t');
      return {
        path: p.join('\t'),
        additions: a === '-' ? 0 : Number(a),
        deletions: d === '-' ? 0 : Number(d),
        binary: a === '-'
      };
    });

export async function worktreeDiffManifest(target: WorktreeDiffTarget) {
  const empty = {
    baseSha: null as string | null,
    headSha: null as string | null,
    files: [] as DiffFile[],
    untracked: [] as string[],
    ...(target.pruned ? { pruned: true } : {})
  };
  if (!target.path || !existsSync(target.path) || !existsSync(join(target.path, '.git'))) return empty;
  const headSha = await git(target.path, 'rev-parse', 'HEAD').catch(() => null);
  if (!headSha) return empty;
  const baseSha = await target.resolveBaseSha(headSha);
  if (!baseSha) return empty;
  const [stats, names, others] = await Promise.all([
    git(target.path, ...BASE_DIFF_ARGS, '--numstat', '--no-renames', baseSha),
    git(target.path, ...BASE_DIFF_ARGS, '--name-status', '--no-renames', baseSha),
    git(target.path, 'ls-files', '--others', '--exclude-standard', '-z')
  ]);
  const status = new Map(
    names
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [s, ...p] = l.split('\t');
        return [p.join('\t'), s] as [string, string];
      })
  );
  const untracked = others.split('\0').filter(Boolean);
  const trackedFiles: DiffFile[] = numstat(stats).map((f) => {
    const hiddenReason = hiddenDiffReason(f.path);
    return {
      path: f.path,
      status: status.get(f.path) || 'M',
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
      hidden: hiddenReason !== null,
      hiddenReason
    };
  });
  const untrackedFiles: DiffFile[] = untracked.map((p) => {
    const hiddenReason = hiddenDiffReason(p);
    return {
      path: p,
      status: '?',
      additions: 0,
      deletions: 0,
      binary: false,
      hidden: hiddenReason !== null,
      hiddenReason
    };
  });
  return {
    baseSha,
    headSha,
    files: [...trackedFiles, ...untrackedFiles],
    untracked,
    pruned: Boolean(target.pruned)
  };
}

export async function worktreeDiff(target: WorktreeDiffTarget) {
  const { baseSha, headSha, files, untracked, pruned } = await worktreeDiffManifest(target);
  if (!baseSha || !headSha || !target.path) {
    return {
      base: null,
      head: null,
      diff: '',
      files: [],
      untracked: [],
      ...(pruned ? { pruned: true } : {})
    };
  }
  const rawDiff = await git(target.path, ...BASE_DIFF_ARGS, '--no-renames', baseSha);
  const capped = capUtf8(rawDiff, 400_000);
  return {
    base: baseSha,
    head: headSha,
    diff: capped.truncated ? capped.text + '\n… diff truncated …' : capped.text,
    truncated: capped.truncated,
    files: files.filter((f) => f.status !== '?').map(({ hidden: _h, hiddenReason: _hr, ...rest }) => rest),
    untracked,
    pruned: Boolean(pruned)
  };
}

export async function structuredWorktreeDiff(target: WorktreeDiffTarget, options: DiffOptions = {}) {
  const { baseSha, headSha, files, untracked, pruned } = await worktreeDiffManifest(target);
  const hiddenFiles = files.filter((f) => f.hidden).length;
  const visible = options.includeHidden ? files : files.filter((f) => !f.hidden);
  const offset = Math.min(Math.max(0, options.offset || 0), files.length);
  const limit = Math.min(Math.max(1, options.limit || 100), 500);
  const page = visible.slice(offset, offset + limit);
  return {
    baseSha,
    headSha,
    files: page,
    untracked,
    ...(pruned ? { pruned: true } : {}),
    counts: {
      total: files.length,
      hidden: hiddenFiles,
      visible: files.length - hiddenFiles,
      matching: visible.length,
      returned: page.length
    },
    offset,
    limit,
    hasMore: offset + limit < visible.length
  };
}

// Pin every directory before inspecting the final component. Checking realpath and
// subsequently reading by pathname lets a concurrent sandbox process replace a
// checked parent or file with a symlink. Linux /proc is also used by workspace tools.
export function readUntrackedDiffFile(root: string, path: string): { content: Buffer; tooLarge: boolean } {
  const parts = path.split('/');
  if (isAbsolute(path) || parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) {
    throw Error('Invalid diff path');
  }
  let dir = openSync(realpathSync(root), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = openSync(`/proc/self/fd/${dir}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(dir);
      dir = next;
    }
    const name = `/proc/self/fd/${dir}/${parts[parts.length - 1]}`;
    const info = lstatSync(name);
    if (info.isSymbolicLink()) return { content: Buffer.from(readlinkSync(name)), tooLarge: false };
    if (!info.isFile()) throw Error('File is not a regular file');
    const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = fstatSync(fd);
      if (!current.isFile() || current.nlink !== 1) throw Error('File is not a regular non-hardlinked file');
      if (current.size > MAX_DIFF_FILE_BYTES) return { content: Buffer.alloc(0), tooLarge: true };
      const buffer = Buffer.alloc(MAX_DIFF_FILE_BYTES + 1);
      let length = 0;
      let n: number;
      while (length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, null)) > 0) {
        length += n;
      }
      if (length > MAX_DIFF_FILE_BYTES) return { content: Buffer.alloc(0), tooLarge: true };
      return { content: buffer.subarray(0, length), tooLarge: false };
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(dir);
  }
}

export async function structuredWorktreeFileDiff(
  target: WorktreeDiffTarget,
  path: string,
  options: Pick<DiffOptions, 'includeHidden'> = {}
) {
  const { baseSha, headSha, files } = await worktreeDiffManifest(target);
  const file = files.find((f) => f.path === path);
  if (!file) throw Object.assign(Error('File is not in this diff'), { statusCode: 400 });
  const result = { baseSha, headSha, file, hunks: [] as DiffHunk[], patch: '', tooLarge: false };
  if (file.hidden && !options.includeHidden) return { ...result, hidden: true };
  if (file.binary) return { ...result, hidden: false };
  if (file.status === '?') {
    const { content: buf, tooLarge } = readUntrackedDiffFile(target.path!, path);
    if (tooLarge) return { ...result, tooLarge: true, hidden: false };
    if (buf.includes(0)) return { ...result, file: { ...file, binary: true }, hidden: false };
    const patch = formatNewFileDiff(path, buf.toString('utf8'));
    return { ...result, patch, hunks: parseDiffHunks(patch), hidden: false };
  }
  if (file.status !== 'D') {
    const workPath = join(target.path!, path);
    const st = await lstat(workPath).catch(() => null);
    if (st && st.size > MAX_DIFF_FILE_BYTES) return { ...result, tooLarge: true, hidden: false };
  }
  try {
    const patch = await gitOutput(
      target.path!,
      [...BASE_DIFF_ARGS, '--unified=3', '--no-renames', baseSha!, '--', path],
      MAX_DIFF_PATCH_BYTES
    );
    return { ...result, patch, hunks: parseDiffHunks(patch), hidden: false };
  } catch (e) {
    if (e instanceof GitCommandError && e.code === null && e.message === 'Git output exceeds size limit') {
      return { ...result, tooLarge: true, hidden: false };
    }
    throw e;
  }
}
