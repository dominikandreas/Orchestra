import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import httpProxy from 'http-proxy';
import { all, get, put, del, token, hash, transaction, type Row } from './store.js';
import { command, createWorktree, revision, locked, branches, git, onBranchUpdated } from './git.js';

export const IMAGE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]+$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LAST_USED_THROTTLE_MS = 60_000;

export type DeploymentOptions = {
  branch?: string;
  lifetimeMinutes?: number;
  customName?: string | null;
};

const lastUsedSeenAt = new Map<string, number>();
const lastUsedPersistedAt = new Map<string, number>();

function recordDeploymentLastUsed(id: string, now = Date.now()) {
  lastUsedSeenAt.set(id, now);
  lastUsedPersistedAt.set(id, now);
}

export function clearDeploymentLastUsed(id: string) {
  lastUsedSeenAt.delete(id);
  lastUsedPersistedAt.delete(id);
}

function touchDeploymentLastUsed(p: Row, now = Date.now()) {
  lastUsedSeenAt.set(p.id, now);
  const lastPersisted = lastUsedPersistedAt.get(p.id) ?? (typeof p.lastUsed === 'number' ? p.lastUsed : 0);
  if (now - lastPersisted >= LAST_USED_THROTTLE_MS) {
    lastUsedPersistedAt.set(p.id, now);
    put('deployments', { id: p.id, lastUsed: now });
  }
}

function getPreviewOriginUrl(): string | undefined {
  const raw = (process.env.RELAY_PREVIEW_URL || process.env.ORCHESTRA_PREVIEW_URL || '').trim();
  return raw ? raw.replace(/\/+$/, '') : undefined;
}

function isSameOriginPreviewAllowed(): boolean {
  const val = process.env.RELAY_ALLOW_SAME_ORIGIN_PREVIEW ?? process.env.ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW;
  return val === '1' || val === 'true';
}

const SAME_ORIGIN_BLOCKED_MESSAGE =
  'Same-origin deployment proxying is disabled to protect the Orchestra origin. Configure RELAY_PREVIEW_URL for an isolated preview origin, or set RELAY_ALLOW_SAME_ORIGIN_PREVIEW=1 to explicitly opt in.';

async function runAndWaitForDeploymentContainer(params: {
  deploymentId: string;
  name: string;
  repoId: string;
  branch: string;
  path: string;
  containerPort: number;
  image: string;
  previewCommand: string;
  timeoutMessage: string;
}): Promise<number> {
  await command('docker', [
    'run', '-d',
    '--name', params.name,
    '--label', 'relay.managed=true',
    '--label', `relay.deployment=${params.deploymentId}`,
    '--label', `relay.repo=${params.repoId}`,
    '--label', `relay.branch=${params.branch}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=256',
    '--memory=2g',
    '--cpus=2',
    '--user', `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
    '-p', `127.0.0.1::${params.containerPort}`,
    '--mount', `type=bind,source=${params.path},target=/workspace`,
    '--mount', `type=bind,source=${params.path}/.git,target=/workspace/.git,readonly`,
    '-w', '/workspace',
    '-e', 'HOME=/tmp',
    params.image,
    'bash', '-lc', params.previewCommand
  ], undefined, 180000);

  const port = Number((await command('docker', ['port', params.name, `${params.containerPort}/tcp`])).split(':').at(-1));
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1000) });
      ready = r.status < 500;
      if (ready) break;
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  if (!ready) throw Error(params.timeoutMessage);
  return port;
}

export async function prepareDeploymentStart(
  repo: Row,
  job: Row | undefined,
  userId: string,
  branchOrOpts?: string | DeploymentOptions,
  existingId?: string
) {
  if (!repo.previewCommand) throw Object.assign(Error('Set a deployment/preview command in repository settings first.'), { statusCode: 400 });
  const image = repo.image || 'node:24-bookworm';
  if (!IMAGE_REGEX.test(image)) throw Object.assign(Error('Invalid container image in repository settings.'), { statusCode: 400 });
  const containerPort = Number(repo.port) || 5173;

  let branch: string | undefined;
  let lifetimeMinutes = 30;
  let customName: string | undefined;

  if (typeof branchOrOpts === 'string') {
    branch = branchOrOpts;
  } else if (branchOrOpts) {
    branch = branchOrOpts.branch;
    if (branchOrOpts.lifetimeMinutes !== undefined) lifetimeMinutes = branchOrOpts.lifetimeMinutes;
    customName = branchOrOpts.customName?.trim() || undefined;
  }

  let targetBranch = branch || (job?.sourceBranch && job.sourceBranch !== 'auto' ? job.sourceBranch : undefined) || repo.base || 'main';
  let targetSha: string | undefined;
  try {
    targetSha = await revision(repo, targetBranch);
  } catch {
    if (!branch) {
      const allB: string[] = await branches(repo).catch(() => []);
      if (allB.length > 0) {
        targetBranch = allB.includes(targetBranch) ? targetBranch : (allB.includes(repo.base) ? repo.base : allB[0]);
        targetSha = await revision(repo, targetBranch).catch(() => undefined);
      }
    }
  }
  if (!targetSha) throw Object.assign(Error(`Branch "${targetBranch}" not found in repository`), { statusCode: 400 });

  const now = Date.now();
  const p = put('deployments', {
    ...(existingId ? { id: existingId } : {}),
    repoId: repo.id,
    projectId: repo.projectId,
    jobId: job?.id,
    branch: targetBranch,
    sha: targetSha,
    userId,
    status: 'starting',
    lifetimeMinutes,
    customName: customName ?? (existingId ? null : undefined),
    error: null,
    lastUsed: now
  });
  recordDeploymentLastUsed(p.id, now);

  return { deployment: p, image, containerPort };
}

export async function launchDeploymentContainer(
  deployment: Row,
  repo: Row,
  job?: Row,
  image = repo.image || 'node:24-bookworm',
  containerPort = Number(repo.port) || 5173
) {
  const name = `relay-deploy-${deployment.id}`;
  try {
    const path = job?.path || await locked(repo.id, () => createWorktree(repo, `deploy-${deployment.id}`, deployment.branch));
    await command('docker', ['rm', '-f', name]).catch(() => {});
    const port = await runAndWaitForDeploymentContainer({
      deploymentId: deployment.id,
      name,
      repoId: repo.id,
      branch: deployment.branch,
      path,
      containerPort,
      image,
      previewCommand: repo.previewCommand,
      timeoutMessage: 'Deployment did not become ready within 60 seconds. Check container logs.'
    });
    return put('deployments', {
      id: deployment.id,
      status: 'running',
      port,
      name,
      path,
      branch: deployment.branch,
      sha: deployment.sha,
      error: null
    });
  } catch (e) {
    put('deployments', { id: deployment.id, status: 'failed', name, error: String(e) });
    throw e;
  }
}

export async function startDeployment(
  repo: Row,
  job: Row | undefined,
  userId: string,
  branchOrOpts?: string | DeploymentOptions
) {
  const prepared = await prepareDeploymentStart(repo, job, userId, branchOrOpts);
  return launchDeploymentContainer(
    prepared.deployment,
    repo,
    job,
    prepared.image,
    prepared.containerPort
  );
}
export const startPreview = startDeployment;

export async function updateDeployment(deploymentId: string, newSha?: string) {
  const d = get('deployments', deploymentId);
  if (!d || !d.path || !d.branch) return;
  if (['stopped'].includes(d.status)) return;
  const repo = get('repos', d.repoId);
  if (!repo) return;

  const currentSha = newSha || await revision(repo, d.branch).catch(() => undefined);
  if (!currentSha || currentSha === d.sha) return;

  put('deployments', { id: d.id, status: 'starting', error: null });
  try {
    if (!repo.previewCommand) throw Object.assign(Error('Set a deployment/preview command in repository settings first.'), { statusCode: 400 });
    const image = repo.image || 'node:24-bookworm';
    if (!IMAGE_REGEX.test(image)) throw Object.assign(Error('Invalid container image in repository settings.'), { statusCode: 400 });
    const containerPort = Number(repo.port) || 5173;

    let wtPath = d.path;
    await locked(repo.id, async () => {
      if (!existsSync(wtPath)) {
        wtPath = await createWorktree(repo, `deploy-${d.id}`, d.branch);
        put('deployments', { id: d.id, path: wtPath });
      }
      await git(wtPath, 'reset', '--hard', currentSha);
      await git(wtPath, 'clean', '-fd');
      put('deployments', { id: d.id, sha: currentSha });
    });

    if (d.name) {
      await command('docker', ['rm', '-f', d.name]).catch(() => {});
    }
    const name = d.name || `relay-deploy-${d.id}`;
    const port = await runAndWaitForDeploymentContainer({
      deploymentId: d.id,
      name,
      repoId: repo.id,
      branch: d.branch,
      path: wtPath,
      containerPort,
      image,
      previewCommand: repo.previewCommand,
      timeoutMessage: 'Deployment did not become ready within 60 seconds after branch update.'
    });
    const now = Date.now();
    recordDeploymentLastUsed(d.id, now);
    return put('deployments', { id: d.id, status: 'running', port, name, path: wtPath, branch: d.branch, sha: currentSha, error: null, lastUsed: now });
  } catch (e) {
    put('deployments', { id: d.id, status: 'failed', error: String(e) });
  }
}

export function notifyBranchUpdated(repoId: string, branchName: string) {
  const repo = get('repos', repoId);
  const matching = all('deployments').filter(d =>
    d.repoId === repoId &&
    (d.branch === branchName || (!d.branch && branchName === repo?.base)) &&
    ['running', 'starting'].includes(d.status)
  );
  for (const d of matching) {
    void updateDeployment(d.id).catch(() => {});
  }
}
onBranchUpdated(notifyBranchUpdated);

export async function syncDeployments() {
  const active = all('deployments').filter(d => d.status === 'running' && d.branch);
  for (const d of active) {
    const repo = get('repos', d.repoId);
    if (!repo) continue;
    try {
      const currentSha = await revision(repo, d.branch);
      if (currentSha && d.sha && currentSha !== d.sha) {
        void updateDeployment(d.id, currentSha).catch(() => {});
      }
    } catch {}
  }
}

export async function stopDeployment(id: string) {
  const p = get('deployments', id);
  if (p?.name) await command('docker', ['rm', '-f', p.name]).catch(() => {});
  clearDeploymentLastUsed(id);
  return put('deployments', { id, status: 'stopped' });
}
export const stopPreview = stopDeployment;

export async function prepareDeploymentRestart(id: string) {
  const p = get('deployments', id);
  if (!p) throw Error('Deployment not found');
  const repo = get('repos', p.repoId);
  if (!repo) throw Error('Repository not found');
  const job = p.jobId ? get('jobs', p.jobId) : undefined;
  if (p.name) await command('docker', ['rm', '-f', p.name]).catch(() => {});
  const prepared = await prepareDeploymentStart(
    repo,
    job,
    p.userId,
    {
      branch: p.branch,
      lifetimeMinutes: p.lifetimeMinutes,
      customName: p.customName ?? undefined
    },
    p.id
  );
  return { ...prepared, repo, job };
}

export async function restartDeployment(id: string) {
  const prepared = await prepareDeploymentRestart(id);
  return launchDeploymentContainer(
    prepared.deployment,
    prepared.repo,
    prepared.job,
    prepared.image,
    prepared.containerPort
  );
}

export async function configureDeployment(id: string, config: { branch?: string; lifetimeMinutes?: number; customName?: string | null }) {
  const d = get('deployments', id);
  if (!d) throw Error('Deployment not found');
  const repo = get('repos', d.repoId);
  if (!repo) throw Error('Repository not found');

  const patch: { id: string } & Record<string, any> = { id: d.id };
  if (config.lifetimeMinutes !== undefined) {
    patch.lifetimeMinutes = config.lifetimeMinutes;
  }
  if (config.customName !== undefined) {
    patch.customName = config.customName ? config.customName.trim() || null : null;
  }

  let branchChanged = false;
  let targetSha: string | undefined;
  if (config.branch && config.branch !== d.branch) {
    targetSha = await revision(repo, config.branch).catch(() => undefined);
    if (!targetSha) throw Error(`Branch "${config.branch}" not found in repository`);
    patch.branch = config.branch;
    branchChanged = true;
    // Do not pre-overwrite d.sha when updateDeployment will run and compare SHAs.
    if (d.status !== 'running' || !d.path) {
      patch.sha = targetSha;
    }
  }

  put('deployments', patch);

  if (branchChanged && d.status === 'running' && d.path) {
    void updateDeployment(d.id, targetSha).catch(() => {});
  }

  return get('deployments', id);
}

export async function removeDeployment(id: string) {
  const p = get('deployments', id);
  if (!p) return { ok: true };
  if (p.name) {
    await command('docker', ['rm', '-f', p.name]).catch(() => {});
  }
  const repo = get('repos', p.repoId);
  const owningJob = p.jobId ? get('jobs', p.jobId) : undefined;
  const isSharedJobWorktree = Boolean(owningJob?.path && p.path && owningJob.path === p.path);
  const worktreePath = !isSharedJobWorktree ? p.path : undefined;
  if (repo?.path && existsSync(repo.path)) {
    await locked(repo.id, async () => {
      if (worktreePath && existsSync(worktreePath)) {
        await git(repo.path, 'worktree', 'remove', '--force', worktreePath).catch(() => {});
        await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
      }
      await git(repo.path, 'worktree', 'prune').catch(() => {});
      await git(repo.path, 'branch', '-D', `relay/deploy-${p.id}`).catch(() => {});
    });
  } else if (worktreePath && existsSync(worktreePath)) {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
  clearDeploymentLastUsed(id);
  del('deployments', id);
  for (const g of all('previewGrants').filter(g => g.deploymentId === id || g.previewId === id)) {
    del('previewGrants', g.id);
  }
  return { ok: true, id };
}

export async function cleanupStoppedDeployments(projectId?: string) {
  const target = all('deployments').filter(d =>
    (!projectId || projectId === 'all' || d.projectId === projectId) &&
    ['stopped', 'failed'].includes(d.status)
  );
  let count = 0;
  for (const d of target) {
    await removeDeployment(d.id).catch(() => {});
    count++;
  }
  return { ok: true, count, removed: count };
}

export function deploymentLink(p: Row, userId: string, baseUrlOrHost: string, prefix = 'deployment') {
  const previewUrl = getPreviewOriginUrl();
  const root = baseUrlOrHost.startsWith('http://') || baseUrlOrHost.startsWith('https://')
    ? baseUrlOrHost
    : `${process.env.RELAY_TLS_CERT ? 'https' : 'http'}://${baseUrlOrHost}`;
  const sameOriginAllowed = isSameOriginPreviewAllowed();

  if (previewUrl) {
    let parsedPreview: URL;
    try {
      parsedPreview = new URL(previewUrl);
    } catch {
      throw Object.assign(Error(`Invalid RELAY_PREVIEW_URL: ${previewUrl}`), { statusCode: 400 });
    }
    if (!sameOriginAllowed) {
      let parsedRoot: URL | undefined;
      try {
        parsedRoot = new URL(root);
      } catch {}
      if (parsedRoot && parsedPreview.origin === parsedRoot.origin) {
        throw Object.assign(
          Error('RELAY_PREVIEW_URL must use a separate origin from the Orchestra dashboard unless RELAY_ALLOW_SAME_ORIGIN_PREVIEW=1 is explicitly enabled.'),
          { statusCode: 400 }
        );
      }
    }
    const raw = token();
    put('previewGrants', { hash: hash(raw), previewId: p.id, deploymentId: p.id, userId, expires: Date.now() + 10 * 60000 });
    return `${previewUrl}/open#${raw}`;
  }

  if (!sameOriginAllowed) {
    throw Object.assign(
      Error('Isolated preview origin is not configured. Set RELAY_PREVIEW_URL to a dedicated preview origin (for example http://localhost:4311), or set RELAY_ALLOW_SAME_ORIGIN_PREVIEW=1 to explicitly allow unsafe same-origin proxying.'),
      { statusCode: 400 }
    );
  }

  const raw = token();
  put('previewGrants', { hash: hash(raw), previewId: p.id, deploymentId: p.id, userId, expires: Date.now() + 10 * 60000 });
  return `${root.replace(/\/+$/, '')}/${prefix}/${p.id}/open#${raw}`;
}
export function previewLink(p: Row, userId: string, baseUrlOrHost: string) {
  return deploymentLink(p, userId, baseUrlOrHost, 'preview');
}

function parseCookies(header?: string): Record<string, string> {
  if (!header) return {};
  const map: Record<string, string> = {};
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) map[k] = v.join('=');
  }
  return map;
}

function stripOrchestraCookies(header?: string): string | undefined {
  if (!header) return undefined;
  const kept = header
    .split(';')
    .map(c => c.trim())
    .filter(c => c && !c.toLowerCase().startsWith('relay_') && !c.toLowerCase().startsWith('orchestra_'));
  return kept.length ? kept.join('; ') : undefined;
}

function isAuthorizedForDeploymentUser(u: Row | undefined, p: Row): boolean {
  return Boolean(u && !u.disabled && (['owner', 'admin'].includes(u.role) || (u.projects || []).includes(p.projectId)));
}

function authorizeDeploymentRequest(req: http.IncomingMessage, deploymentId?: string): Row | null {
  const cookies = parseCookies(req.headers.cookie);

  if (!deploymentId) {
    const secret = cookies['relay_deployment'] || cookies['relay_preview'];
    const grant = secret ? all('previewGrants').find(g => g.hash === hash(secret) && g.expires > Date.now()) : undefined;
    const id = grant ? (grant.deploymentId || grant.previewId) : undefined;
    const p = id ? get('deployments', id) : undefined;
    const u = grant ? get('users', grant.userId) : undefined;
    if (!p || p.status !== 'running' || !isAuthorizedForDeploymentUser(u, p)) return null;
    touchDeploymentLastUsed(p);
    return p;
  }

  const p = get('deployments', deploymentId);
  if (!p || p.status !== 'running') return null;

  const secret = cookies[`relay_deployment_${deploymentId}`] || cookies[`relay_preview_${deploymentId}`] || cookies['relay_preview'];
  if (secret) {
    const g = all('previewGrants').find(g =>
      (g.deploymentId === deploymentId || g.previewId === deploymentId) &&
      g.hash === hash(secret) &&
      g.expires > Date.now()
    );
    const u = g && get('users', g.userId);
    if (isAuthorizedForDeploymentUser(u, p)) {
      touchDeploymentLastUsed(p);
      return p;
    }
  }
  const rawAuth = req.headers.authorization?.replace(/^Bearer /, '');
  if (rawAuth) {
    const d = all('devices').find(d => d.hash === hash(rawAuth));
    const u = d && get('users', d.userId);
    if (isAuthorizedForDeploymentUser(u, p)) {
      touchDeploymentLastUsed(p);
      return p;
    }
  }
  return null;
}

export function authorizeDeployment(req: http.IncomingMessage, deploymentId: string): Row | null {
  return authorizeDeploymentRequest(req, deploymentId);
}
export const authorizePreview = authorizeDeployment;

function claimGrant(deploymentId: string | undefined, rawToken: string, isSecure = false): string[] | null {
  if (!rawToken) return null;
  // The token lookup, authorization check, and consumption must share one
  // SQLite write transaction. Otherwise two server processes can both read an
  // unclaimed grant before either updates it and each issue a valid session.
  const secret = transaction(() => {
    const g = all('previewGrants').find(g =>
      (!deploymentId || g.deploymentId === deploymentId || g.previewId === deploymentId) &&
      g.hash === hash(rawToken) &&
      g.expires > Date.now() &&
      !g.claimed
    );
    if (!g) return null;
    const id = g.deploymentId || g.previewId;
    const p = id && get('deployments', id);
    const u = get('users', g.userId);
    if (!p || p.status !== 'running' || !isAuthorizedForDeploymentUser(u, p)) return null;
    const sessionSecret = token();
    put('previewGrants', { ...g, hash: hash(sessionSecret), claimed: true, expires: Date.now() + 8 * 3600000 });
    return sessionSecret;
  });
  if (!secret) return null;
  const sec = isSecure ? '; Secure' : '';
  if (deploymentId) {
    return [
      `relay_deployment_${deploymentId}=${secret}; Path=/; HttpOnly; SameSite=Lax${sec}`,
      `relay_preview_${deploymentId}=${secret}; Path=/; HttpOnly; SameSite=Lax${sec}`,
      `relay_active_deployment=${deploymentId}; Path=/; SameSite=Lax${sec}`,
      `relay_active_preview=${deploymentId}; Path=/; SameSite=Lax${sec}`
    ];
  }
  return [
    `relay_deployment=${secret}; HttpOnly; SameSite=Strict; Path=/${sec}`,
    `relay_preview=${secret}; HttpOnly; SameSite=Strict; Path=/${sec}`
  ];
}

export function claimGrantToken(deploymentId: string, rawToken: string, isSecure = false): string[] | null {
  return claimGrant(deploymentId, rawToken, isSecure);
}

function renderOpenPage(deploymentId: string | undefined, kind: 'deployment' | 'preview' = 'deployment', nonce: string): string {
  if (deploymentId !== undefined && !UUID_REGEX.test(deploymentId)) {
    throw new Error('Invalid deployment ID');
  }
  const labelName = kind === 'preview' ? 'preview' : 'deployment';
  const capLabel = kind === 'preview' ? 'Preview' : 'Deployment';
  const claimUrl = deploymentId ? `/${labelName}/${deploymentId}/claim` : '/claim';
  const targetUrl = deploymentId ? `/${labelName}/${deploymentId}/` : '/';

  return `<!doctype html>
<html>
<head>
 <meta charset="utf-8">
 <meta name="viewport" content="width=device-width, initial-scale=1">
 <title>Opening ${labelName} · Orchestra</title>
 <style nonce="${nonce}">
  body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f141c; color: #f0f6fc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 32px; max-width: 400px; text-align: center; }
  h1 { font-size: 18px; margin: 0 0 8px; font-weight: 600; }
  p { font-size: 14px; color: #8b949e; margin: 0; line-height: 1.5; }
  .spinner { width: 24px; height: 24px; border: 3px solid #30363d; border-top-color: #58a6ff; border-radius: 50%; animation: spin 0.8s linear infinite; margin: 0 auto 16px; }
  @keyframes spin { to { transform: rotate(360deg); } }
 </style>
</head>
<body>
 <div class="card" id="open-card" data-claim-url="${claimUrl}" data-target-url="${targetUrl}" data-missing-msg="Missing ${labelName} token. Open a fresh link from the Orchestra dashboard." data-expired-msg="${capLabel} link expired or unauthorized. Open a fresh link from Orchestra.">
  <div class="spinner" id="sp"></div>
  <h1>Opening ${labelName}</h1>
  <p id="msg">Connecting to your ${labelName} container…</p>
 </div>
 <script nonce="${nonce}">
  (function () {
   var card = document.getElementById('open-card');
   var sp = document.getElementById('sp');
   var msg = document.getElementById('msg');
   var t = location.hash.slice(1);
   if (location.hash) history.replaceState(null, '', location.pathname + location.search);
   if (!t) {
    sp.style.display = 'none';
    msg.textContent = card.dataset.missingMsg || '';
    return;
   }
   fetch(card.dataset.claimUrl, { method: 'POST', body: t }).then(function (r) {
    if (r.ok) location.replace(card.dataset.targetUrl);
    else {
     sp.style.display = 'none';
     msg.textContent = card.dataset.expiredMsg || '';
    }
   }).catch(function () {
    sp.style.display = 'none';
    msg.textContent = 'Could not reach Orchestra server.';
   });
  })();
 </script>
</body>
</html>`;
}

function sendOpenPageResponse(
  res: http.ServerResponse,
  options: { deploymentId?: string; kind?: 'deployment' | 'preview' }
) {
  const nonce = randomBytes(16).toString('base64');
  const html = renderOpenPage(options.deploymentId, options.kind || 'deployment', nonce);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
  });
  res.end(html);
}

function sendPlainError(res: http.ServerResponse, statusCode: number, message: string) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
  });
  res.end(message);
}

async function handleClaimRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deploymentId: string | undefined,
  isSecure: boolean
) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 512) {
      res.writeHead(400);
      res.end();
      return;
    }
  }
  const cookies = claimGrant(deploymentId, body.trim(), isSecure);
  if (!cookies) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Unauthorized or expired');
    return;
  }
  res.setHeader('Set-Cookie', cookies);
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('ok');
}

function createDeploymentProxy() {
  const proxy = httpProxy.createProxyServer({ ws: true });
  proxy.on('proxyRes', (response) => {
    delete response.headers['set-cookie'];
    delete response.headers['service-worker-allowed'];
    // Deployments share an origin and grant cookies. Until per-deployment origins
    // exist, render responses as inert, opaque-origin documents. An upstream
    // must not be able to relax this policy. This intentionally disables apps.
    response.headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
    response.headers['x-content-type-options'] = 'nosniff';
  });
  proxy.on('error', (_err, _req, res: any) => {
    if (res && res.writeHead && !res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Deployment is not available');
    } else if (res && res.destroy) {
      res.destroy();
    }
  });

  const prepareHeaders = (
    req: http.IncomingMessage,
    options?: { isSecure?: boolean; forwardedPrefix?: string }
  ) => {
    delete req.headers.authorization;
    const cleanCookies = stripOrchestraCookies(req.headers.cookie);
    if (cleanCookies) req.headers.cookie = cleanCookies;
    else delete req.headers.cookie;
    if (req.headers.host) req.headers['x-forwarded-host'] = req.headers.host;
    if (options?.isSecure !== undefined) {
      req.headers['x-forwarded-proto'] = options.isSecure ? 'https' : 'http';
    }
    if (options?.forwardedPrefix) {
      req.headers['x-forwarded-prefix'] = options.forwardedPrefix;
    }
  };

  return {
    web(
      req: http.IncomingMessage,
      res: http.ServerResponse,
      port: number,
      options?: { isSecure?: boolean; forwardedPrefix?: string }
    ) {
      if (String(req.headers['service-worker'] || '').toLowerCase() === 'script') {
        sendPlainError(res, 403, 'Service workers are not allowed');
        return;
      }
      prepareHeaders(req, options);
      proxy.web(req, res, { target: `http://127.0.0.1:${port}` });
    },
    ws(
      req: http.IncomingMessage,
      socket: any,
      head: Buffer,
      port: number,
      options?: { isSecure?: boolean; forwardedPrefix?: string }
    ) {
      prepareHeaders(req, options);
      proxy.ws(req, socket, head, { target: `http://127.0.0.1:${port}` });
    },
    close() {
      proxy.close();
    }
  };
}

const ORCHESTRA_DASHBOARD_PAGES = new Set([
  '',
  '/',
  '/overview',
  '/work',
  '/jobs',
  '/previews',
  '/home',
  '/chat',
  '/project',
  '/projects',
  '/sessions',
  '/changes',
  '/automations',
  '/agents',
  '/deployments',
  '/external-deployments',
  '/repositories',
  '/settings',
  '/onboarding'
]);

function isOrchestraDashboardPath(pathname: string): boolean {
  const clean = pathname.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  if (ORCHESTRA_DASHBOARD_PAGES.has(clean)) return true;
  const segments = clean.split('/').filter(Boolean);
  if (segments.length > 0 && ORCHESTRA_DASHBOARD_PAGES.has('/' + segments[0])) {
    return true;
  }
  return false;
}

function getRefererPath(req: http.IncomingMessage): string {
  try {
    const referer = new URL(req.headers.referer || '');
    if (!validRequestOrigin(req, referer.origin, false)) return '';
    return referer.pathname;
  } catch { return ''; }
}

// Browsers send Origin on WebSocket upgrades. Never use a client-supplied Host
// as the authority for remote installations: it is not an authentication signal.
export function validDeploymentWebSocketOrigin(req: http.IncomingMessage, isolated: boolean): boolean {
  const origin = req.headers.origin;
  if (!origin || Array.isArray(origin)) return false;
  return validRequestOrigin(req, origin, isolated);
}

function validRequestOrigin(req: http.IncomingMessage, origin: string, isolated: boolean): boolean {
  const configured = isolated ? getPreviewOriginUrl() : (process.env.RELAY_BASE_URL || process.env.ORCHESTRA_BASE_URL);
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) return false;
    if (configured) return parsed.origin === new URL(configured).origin;
    // Without a configured public origin, accept only literal loopback hosts.
    const host = req.headers.host || '';
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) return false;
    const scheme = process.env.RELAY_TLS_CERT ? 'https:' : 'http:';
    const expected = new URL(`${scheme}//${host}`);
    return parsed.origin === expected.origin;
  } catch { return false; }
}

export function registerDeploymentIngress(app: any) {
  const proxy = createDeploymentProxy();

  app.addHook('onRequest', async (req: any, reply: any) => {
    const rawReq: http.IncomingMessage = req.raw;
    const rawRes: http.ServerResponse = reply.raw;
    const url = req.url || rawReq.url || '/';
    const isSecure = Boolean(process.env.RELAY_TLS_CERT || req.headers['x-forwarded-proto'] === 'https');

    const match = url.match(/^\/(?:deployment|preview)\/([^/?#]+)(?:([/?#].*)|$)/);
    if (match) {
      const deploymentId = match[1];
      const rest = match[2] || '';
      const prefix = url.startsWith('/deployment') ? '/deployment' : '/preview';

      if (!UUID_REGEX.test(deploymentId)) {
        reply.hijack();
        sendPlainError(rawRes, 400, 'Invalid deployment ID');
        return;
      }

      if (!isSameOriginPreviewAllowed()) {
        reply.hijack();
        sendPlainError(rawRes, 403, SAME_ORIGIN_BLOCKED_MESSAGE);
        return;
      }

      if (rest === '/open' || rest.startsWith('/open?')) {
        reply.hijack();
        sendOpenPageResponse(rawRes, {
          deploymentId,
          kind: prefix === '/preview' ? 'preview' : 'deployment'
        });
        return;
      }

      if (rest === '/claim' && req.method === 'POST') {
        reply.hijack();
        await handleClaimRequest(rawReq, rawRes, deploymentId, isSecure);
        return;
      }

      const qIdx = url.indexOf('?');
      if (qIdx !== -1) {
        const params = new URLSearchParams(url.slice(qIdx + 1));
        const directToken = params.get('token') || params.get('grant');
        if (directToken) {
          const cookies = claimGrant(deploymentId, directToken, isSecure);
          if (cookies) {
            params.delete('token');
            params.delete('grant');
            const rem = params.toString();
            const clean = `${prefix}/${deploymentId}/${rem ? `?${rem}` : ''}`;
            reply.hijack();
            rawRes.setHeader('Set-Cookie', cookies);
            rawRes.writeHead(302, { Location: clean });
            rawRes.end();
            return;
          }
        }
      }

      if (!rest) {
        reply.hijack();
        rawRes.writeHead(302, { Location: `${prefix}/${deploymentId}/` });
        rawRes.end();
        return;
      }

      const p = authorizeDeployment(rawReq, deploymentId);
      if (!p) {
        reply.hijack();
        rawRes.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        rawRes.end('<title>Unauthorized</title><p style="font-family:sans-serif;padding:24px;color:#c9d1d9;background:#0d1117">Access denied. Open this deployment from the Orchestra dashboard.</p>');
        return;
      }

      reply.hijack();
      let targetPath = rest.startsWith('/') ? rest : `/${rest}`;
      if (targetPath.startsWith('?')) targetPath = '/' + targetPath;
      if (!targetPath) targetPath = '/';
      rawReq.url = targetPath;
      proxy.web(rawReq, rawRes, p.port, {
        isSecure,
        forwardedPrefix: `${prefix}/${deploymentId}`
      });
      return;
    }

    if (!url.startsWith('/api/')) {
      const refPath = getRefererPath(rawReq);
      const refMatch = refPath.match(/\/(?:deployment|preview)\/([^/?#]+)/);
      const cookies = parseCookies(rawReq.headers.cookie);

      // Determine deployment ID:
      // 1. Direct referer containing /deployment/:id or /preview/:id
      // 2. Active deployment cookie (relay_active_deployment / relay_active_preview).
      // Do not infer identity from a process-global path cache: unrelated users
      // and deployments commonly request the same asset paths.
      let deploymentId = refMatch ? refMatch[1] : undefined;
      if (!deploymentId) {
        deploymentId = cookies['relay_active_deployment'] || cookies['relay_active_preview'];
      }

      if (deploymentId && UUID_REGEX.test(deploymentId)) {
        const isOrchestraDashboard = isOrchestraDashboardPath(url);
        const refIsOrchestraDashboard = refPath ? isOrchestraDashboardPath(refPath) : false;
        const isOrchestraAsset = url.startsWith('/assets/') && (refIsOrchestraDashboard || !refPath);

        // Only proxy if this is NOT an internal Orchestra dashboard navigation or bundle asset request
        if (!isOrchestraDashboard && !isOrchestraAsset) {
          if (!isSameOriginPreviewAllowed()) {
            if (refMatch || authorizeDeployment(rawReq, deploymentId)) {
              reply.hijack();
              sendPlainError(rawRes, 403, SAME_ORIGIN_BLOCKED_MESSAGE);
              return;
            }
            return;
          }
          const p = authorizeDeployment(rawReq, deploymentId);
          if (p) {
            reply.hijack();
            proxy.web(rawReq, rawRes, p.port, { isSecure });
            return;
          }
        }
      }
    }
  });

  if (app.server) {
    app.server.on('upgrade', (req: http.IncomingMessage, socket: any, head: Buffer) => {
      if (!isSameOriginPreviewAllowed()) {
        socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${SAME_ORIGIN_BLOCKED_MESSAGE}\n`);
        socket.destroy();
        return;
      }
      if (!validDeploymentWebSocketOrigin(req, false)) { socket.destroy(); return; }
      let deploymentId: string | undefined;
      const match = req.url?.match(/^\/(?:deployment|preview)\/([^/?#]+)(?:[/?#]|$)/);
      if (match) {
        deploymentId = match[1];
        const prefix = req.url!.startsWith('/deployment') ? '/deployment' : '/preview';
        req.url = req.url!.slice(`${prefix}/${deploymentId}`.length) || '/';
      } else {
        const refMatch = getRefererPath(req).match(/\/(?:deployment|preview)\/([^/?#]+)/);
        if (refMatch) deploymentId = refMatch[1];
        if (!deploymentId) {
          const cookies = parseCookies(req.headers.cookie);
          deploymentId = cookies['relay_active_deployment'] || cookies['relay_active_preview'];
        }
      }
      if (!deploymentId || !UUID_REGEX.test(deploymentId)) {
        socket.destroy();
        return;
      }
      const p = authorizeDeployment(req, deploymentId);
      if (!p) {
        socket.destroy();
        return;
      }
      const isSecure = Boolean(process.env.RELAY_TLS_CERT || req.headers['x-forwarded-proto'] === 'https');
      proxy.ws(req, socket, head, p.port, { isSecure });
    });
  }

  app.addHook('onClose', async () => {
    proxy.close();
  });
}
export const registerPreviewIngress = registerDeploymentIngress;

export function serveDeployments(host: string) {
  const proxy = createDeploymentProxy();

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    const isSecure = Boolean(process.env.RELAY_TLS_CERT || req.headers['x-forwarded-proto'] === 'https');
    const reqPath = (req.url || '/').split('?')[0];

    if (reqPath === '/open') {
      sendOpenPageResponse(res, { kind: 'deployment' });
      return;
    }
    if (reqPath === '/claim' && req.method === 'POST') {
      await handleClaimRequest(req, res, undefined, isSecure);
      return;
    }
    const p = authorizeDeploymentRequest(req);
    if (!p) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Open this deployment from Orchestra.');
      return;
    }
    proxy.web(req, res, p.port, { isSecure });
  };

  const server = process.env.RELAY_TLS_CERT
    ? https.createServer({ cert: readFileSync(process.env.RELAY_TLS_CERT), key: readFileSync(process.env.RELAY_TLS_KEY!) }, handler)
    : http.createServer(handler);

  server.on('upgrade', (req, socket, head) => {
    if (!validDeploymentWebSocketOrigin(req, true)) { socket.destroy(); return; }
    const p = authorizeDeploymentRequest(req);
    if (!p) {
      socket.destroy();
      return;
    }
    const isSecure = Boolean(process.env.RELAY_TLS_CERT || req.headers['x-forwarded-proto'] === 'https');
    proxy.ws(req, socket, head, p.port, { isSecure });
  });

  server.listen(Number(process.env.RELAY_PREVIEW_PORT || 4311), host);

  const timer = setInterval(() => {
    for (const p of all('deployments')) {
      if (p.status !== 'running') continue;
      const timeout = p.lifetimeMinutes !== undefined ? p.lifetimeMinutes : 30;
      const effectiveLastUsed = lastUsedSeenAt.get(p.id) ?? (typeof p.lastUsed === 'number' ? p.lastUsed : undefined);
      // timeout <= 0 means infinite lifetime / never auto-stop
      if (timeout > 0 && effectiveLastUsed !== undefined && effectiveLastUsed < Date.now() - timeout * 60000) {
        void stopDeployment(p.id);
      }
    }
  }, 60000);
  timer.unref();

  server.on('close', () => {
    clearInterval(timer);
    proxy.close();
  });

  return server;
}
export const servePreviews = serveDeployments;

export function migratePreviewsToDeployments() {
  for (const p of all('previews')) {
    const repo = get('repos', p.repoId);
    put('deployments', {
      ...p,
      branch: p.branch || repo?.base || 'main',
      sha: p.sha || undefined
    });
    del('previews', p.id);
  }
}
