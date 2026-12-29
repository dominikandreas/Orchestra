import { gitOutput } from './git-process.js';
import { redact, type Row } from './store.js';

const valid = (sha: unknown): sha is string => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha);
async function read(repo: Row | undefined, ...args: string[]) {
  if (!repo?.path) return null;
  try {
    return (await gitOutput(repo.path, args, 512 * 1024, 5000)).trim();
  } catch {
    return null;
  }
}
export async function externalHead(repo?: Row) {
  const sha = await read(repo, 'rev-parse', '--verify', '--end-of-options', `refs/heads/${repo?.base || 'main'}^{commit}`);
  return valid(sha) ? sha : null;
}
async function commits(repo: Row | undefined, target: string, limit: number) {
  const raw = await read(repo, 'log', '--no-show-signature', `-n${limit}`, '--format=%H%x00%aI%x00%an%x00%s', target, '--');
  return raw
    ? raw.split('\n').map((line) => {
        const [sha, date, author, title] = line.split('\0');
        return {
          sha,
          shortSha: sha.slice(0, 8),
          date,
          author: redact(author || '').slice(0, 256),
          title: redact(title || '').slice(0, 512)
        };
      })
    : [];
}
async function commit(repo: Row | undefined, sha: unknown) {
  return valid(sha) ? ((await commits(repo, sha, 1))[0] ?? null) : null;
}
async function comparison(repo: Row | undefined, from: unknown, to: unknown) {
  if (!valid(from) || !valid(to)) return null;
  const counts = await read(repo, 'rev-list', '--left-right', '--count', `${from}...${to}`, '--');
  if (!counts) return null;
  const [behind, count] = counts.split(/\s+/).map(Number);
  const [list, stats] = await Promise.all([
    commits(repo, `${from}..${to}`, 20),
    read(repo, 'diff', '--no-ext-diff', '--no-textconv', '--shortstat', from, to, '--')
  ]);
  return {
    behind,
    count,
    commits: list,
    diffStats:
      stats === null
        ? null
        : {
            filesChanged: Number(stats.match(/^\d+/)?.[0] || 0),
            insertions: Number(stats.match(/(\d+) insertion/)?.[1] || 0),
            deletions: Number(stats.match(/(\d+) deletion/)?.[1] || 0)
          }
  };
}
export async function resolveExternalGitContext(repo: Row | undefined, lastDeployedRevision?: string) {
  const branch = repo?.base || 'main',
    head = await externalHead(repo);
  const [headCommit, lastDeployedCommit, delta] = await Promise.all([
    commit(repo, head),
    commit(repo, lastDeployedRevision),
    comparison(repo, lastDeployedRevision, head)
  ]);
  return {
    branch,
    head,
    headCommit,
    lastDeployedCommit,
    commitsAhead: delta?.count ?? null,
    commitsBehind: delta?.behind ?? null,
    pendingCommits: delta?.commits || [],
    diffStats: delta?.diffStats ?? null
  };
}

// Rows arrive newest first. Only inspect revisions in the bounded histories
// being returned, sharing Git lookups across repeated operations.
export async function enrichOperations(
  repo: Row | undefined,
  d: Row,
  git: Awaited<ReturnType<typeof resolveExternalGitContext>>,
  rows: Row[]
) {
  const revisions = new Map<string, Record<string, unknown>>();
  let newer: Row | undefined;
  const enriched: Row[] = [];
  for (const op of rows) {
    const sha = op.revision;
    if (valid(sha) && !revisions.has(sha)) {
      const atHead = sha === git.head;
      const info = atHead ? git.headCommit : await commit(repo, sha);
      const delta = atHead
        ? { count: git.commitsAhead, commits: git.pendingCommits, diffStats: git.diffStats }
        : await comparison(repo, d.lastDeployedRevision, sha);
      const ahead = atHead ? '0' : git.head ? await read(repo, 'rev-list', '--count', `${sha}..${git.head}`, '--') : null;
      revisions.set(sha, {
        commit: info,
        commitsSinceRequest: ahead === null ? null : Number(ahead),
        commitsSinceLastDeployed:
          delta?.count != null ? { count: delta.count, commits: delta.commits, diffStats: delta.diffStats } : null
      });
    }
    const context = revisions.get(sha) || { commit: null, commitsSinceRequest: null, commitsSinceLastDeployed: null };
    const write = ['deploy', 'rollback'].includes(op.operation);
    const supersededByOperationId = op.supersededByOperationId || (write && newer?.id) || null;
    const connectionDigestChanged = op.digest !== d.approvedDigest || op.connectionId !== d.connectionId;
    const staleReason =
      !write || op.status !== 'awaiting_approval'
        ? null
        : connectionDigestChanged
          ? 'connection_changed'
          : supersededByOperationId
            ? 'superseded'
            : Number(context.commitsSinceRequest) > 0
              ? 'branch_advanced'
              : null;
    enriched.push({
      ...op,
      ...context,
      branch: git.branch,
      supersededByOperationId,
      connectionDigestChanged,
      staleReason,
      stale: !!staleReason
    });
    if (write && !newer && ['awaiting_approval', 'ready', 'running', 'succeeded'].includes(op.status)) newer = op;
  }
  return enriched;
}
export function healthSnapshot(op?: Row) {
  const r = op?.result;
  if (!op || !r || typeof r !== 'object') return null;
  const { healthy, state, status, image, revision, ports, uptime, containerName, containers } = r;
  return {
    healthy: typeof healthy === 'boolean' ? healthy : null,
    state: state ?? null,
    status: status ?? null,
    image: image ?? null,
    revision: revision ?? null,
    ports: ports ?? null,
    uptime: uptime ?? null,
    containerName: containerName ?? null,
    containers: Array.isArray(containers) ? containers : [],
    checkedAt: r.checkedAt || op.finished || op.updated,
    operationId: op.id,
    operation: op.operation,
    finished: op.finished
  };
}
