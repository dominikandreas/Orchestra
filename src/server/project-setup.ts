import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  IMAGE_REGEX, knowledgeProposalSchema, proposeProjectSetupSchema, repoSetupProposalSchema,
  type ProjectSetupRecord, type ProjectSetupResponse, type SetupVerificationResult
} from '../shared/project-setup.js';
import { all, audit, dataDir, get, put, redact, transaction, type Row } from './store.js';
import { branches, createWorktree, git, locked, projectKnowledge, saveProjectKnowledge } from './git.js';
import { defaultSandboxImage } from './sandbox-image.js';
import { dockerExec, startSandbox, stopSandbox } from './docker.js';
import { createExternalDeployment } from './external-onboarding.js';
import { httpError } from './http-error.js';
import { usable } from './providers.js';
import { safeRepository } from './repository-projection.js';
import { repoSettingsSchema, updateRepositorySettings } from './repo-settings.js';

const markers: Record<string, string[]> = {
  bun: ['bun.lock', 'bun.lockb'], node: ['package.json', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'],
  python: ['pyproject.toml', 'requirements.txt', 'uv.lock'], go: ['go.mod'], rust: ['Cargo.toml'],
  php: ['composer.json'], ruby: ['Gemfile'], java: ['pom.xml', 'build.gradle'],
  docker: ['Dockerfile', 'docker-compose.yml', 'compose.yml', 'docker-compose.yaml', 'compose.yaml'],
  make: ['Makefile']
};

export async function inspectRepositoryFast(repo: Row) {
  const ref = `refs/heads/${repo.base || 'main'}`;
  const list = async (...paths: string[]) => (await git(repo.path, 'ls-tree', '-z', '--name-only', ref, '--', ...paths))
    .split('\0').filter(Boolean);
  const [heads, files, ci] = await Promise.all([branches(repo), list().catch(() => [] as string[]),
    list('.github/workflows/').catch(() => [] as string[])]);
  const workflows = ci.filter(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path));
  const manifests = [...Object.values(markers).flat(), 'AGENTS.md', 'README.md'].filter(path => files.includes(path));
  const ecosystems = Object.keys(markers).filter(key => markers[key].some(path => files.includes(path)));
  let scripts: Record<string, string> = {};
  if (files.includes('package.json')) {
    try {
      const pkg = JSON.parse(await git(repo.path, 'show', '--no-textconv', `${ref}:package.json`));
      scripts = z.record(z.string(), z.string()).parse(pkg.scripts || {});
    } catch { /* Missing or malformed scripts are not evidence. */ }
  }
  const npm = files.includes('package-lock.json') && !ecosystems.includes('bun');
  const suggestedImage = ecosystems.includes('bun') ? defaultSandboxImage() : ecosystems.includes('node') ? 'node:22-bookworm'
    : ecosystems.includes('python') ? 'python:3.12-bookworm' : ecosystems.includes('go') ? 'golang:bookworm'
    : ecosystems.includes('rust') ? 'rust:bookworm' : defaultSandboxImage();
  return {
    branches: heads, scripts,
    suggestions: {
      testCommand: scripts.test ? (npm ? 'npm ci && npm test' : 'bun install --frozen-lockfile && bun run test') : '',
      previewCommand: scripts.dev ? (npm ? 'npm ci && npm run dev -- --host 0.0.0.0' : 'bun install --frozen-lockfile && bun run dev -- --host 0.0.0.0') : ''
    },
    fingerprint: { topLevelFiles: files.slice(0, 80), manifests, workflows, ecosystems, suggestedImage,
      suggestedPort: scripts.dev ? (/\bnext\b/.test(scripts.dev) ? 3000 : 5173) : undefined }
  };
}

function record(project: Row): ProjectSetupRecord {
  return { id: project.id, projectId: project.id, repos: {}, knowledge: {}, externalDeployments: {},
    verifications: {}, followUps: [], ...get('projectSetups', project.id) };
}

// Always read inside the write transaction, especially after slow Git or Docker operations.
function update(project: Row, mutate: (state: ProjectSetupRecord) => void) {
  return transaction(() => {
    if (!get('projects', project.id)) throw httpError(404, 'Project not found');
    const state = record(project);
    mutate(state);
    put('projectSetups', state);
    return state;
  });
}

function projectRepo(project: Row, id: string) {
  const repo = get('repos', id);
  if (!repo || repo.projectId !== project.id) throw httpError(400, 'Unknown repository in this project');
  return repo;
}

function setupSession(project: Row, id?: string) {
  const session = id && get('workspaceSessions', id);
  return session && !session.archived && session.projectId === project.id && session.conversationScope === 'setup' ? session : undefined;
}

export async function getProjectSetupState(project: Row): Promise<ProjectSetupResponse> {
  const { revision, files } = await projectKnowledge(project);
  const hasKnowledge = files.some(f => !!f.content?.trim() && f.content.trim() !== '# Project knowledge');
  const setup = record(project);
  if (!setupSession(project, setup.activeSessionId)) delete setup.activeSessionId;
  const scoped = (kind: string) => all(kind).filter(row => row.projectId === project.id);
  const repos = scoped('repos').map(safeRepository);
  const unconfiguredRepoIds = repos.filter(r => r.status !== 'ready' || !(r.testCommand?.trim() || r.previewCommand?.trim())).map(r => r.id);
  const pendingProposalsCount = [...Object.values(setup.repos), ...Object.values(setup.knowledge),
    ...Object.values(setup.externalDeployments)].filter(p => p.status === 'proposed').length;
  const deployment = ({ id, repoId, name, status, projectId }: Row) => ({ id, repoId, name, status, projectId });
  return redact({ setup, repos, deployments: scoped('deployments').map(deployment),
    externalDeployments: scoped('externalDeployments').map(deployment),
    knowledge: { revision, hasKnowledge, files: files.map(f => ({ path: f.path, size: f.content?.length || 0 })) },
    readiness: { configuredRepos: repos.length - unconfiguredRepoIds.length, totalRepos: repos.length, unconfiguredRepoIds,
      hasKnowledge, pendingProposalsCount, needsSetup: !repos.length || !!unconfiguredRepoIds.length || !hasKnowledge || !!pendingProposalsCount }
  });
}

function item<T>(map: Record<string, T>, key: string): T {
  if (!Object.hasOwn(map, key)) throw httpError(404, 'Setup proposal not found');
  return map[key];
}

function assign<T>(map: Record<string,T>, key: string, value: T) {
  Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true });
}

export function proposeProjectSetup(project: Row, input: unknown, meta: { actorUserId?: string; sessionId?: string; turnId?: string } = {}) {
  const parsed = proposeProjectSetupSchema.parse(input);
  if (parsed.projectId && parsed.projectId !== project.id) throw httpError(400, 'Wrong project');
  const proposal = proposeProjectSetupSchema.parse(redact(parsed));
  return update(project, state => {
    for (const p of [...proposal.repos || [], ...proposal.externalDeployments || [], ...proposal.followUps || []]) {
      if (p.repoId) projectRepo(project, p.repoId);
    }
    if (proposal.summary !== undefined) state.summary = proposal.summary;
    if (proposal.questions) state.questions = proposal.questions;
    if (proposal.followUps) state.followUps = proposal.followUps;
    for (const p of proposal.repos || []) {
      const old = state.repos[p.repoId];
      const same = old && isDeepStrictEqual(repoSettingsSchema.parse(old), repoSettingsSchema.parse(p));
      assign(state.repos, p.repoId, { ...p, status: same ? old.status : 'proposed', appliedAt: same ? old.appliedAt : undefined });
    }
    for (const p of proposal.knowledge || []) {
      const old = state.knowledge[p.path];
      const same = old?.content === p.content;
      assign(state.knowledge, p.path, { ...p, status: same ? old.status : 'proposed', appliedAt: same ? old.appliedAt : undefined });
    }
    for (const p of proposal.externalDeployments || []) {
      const old = state.externalDeployments[p.id];
      if (old?.status === 'started') continue;
      const same = old?.repoId === p.repoId && old.name === p.name && old.prompt === p.prompt;
      assign(state.externalDeployments, p.id, { ...p, status: same ? old.status : 'proposed' });
    }
    if (meta.actorUserId) audit(meta.actorUserId, 'project.setup.propose', project.id);
  });
}

export async function applyRepoSetupProposal(project: Row, input: unknown, actorUserId: string) {
  const { repoId, overrides } = z.object({ repoId: z.string(), overrides: repoSettingsSchema.optional() }).parse(input);
  const repo = projectRepo(project, repoId);
  const proposal = item(record(project).repos, repoId);
  const result = await updateRepositorySettings(repo, { ...repoSettingsSchema.parse(proposal), ...overrides }, actorUserId);
  update(project, state => {
    const current = state.repos[repoId];
    if (isDeepStrictEqual(current, proposal)) Object.assign(current, { status: 'applied', appliedAt: new Date().toISOString() });
    audit(actorUserId, 'project.setup.apply-repo', repoId);
  });
  return result;
}

export async function applyKnowledgeSetupProposal(project: Row, input: unknown, actor: Row, authorize: () => void) {
  const { path, content, expectedRevision } = knowledgeProposalSchema.pick({ path: true, content: true }).partial({ content: true })
    .extend({ expectedRevision: z.string().optional() }).parse(input);
  const proposal = item(record(project).knowledge, path);
  const revision = expectedRevision ?? (await projectKnowledge(project)).revision;
  const result = await saveProjectKnowledge(project, path, content ?? proposal.content, actor, revision, authorize);
  update(project, state => {
    const current = state.knowledge[path];
    if (isDeepStrictEqual(current, proposal)) Object.assign(current, { status: 'applied', appliedAt: new Date().toISOString() });
    audit(actor.id, 'project.setup.apply-knowledge', `${project.id}:${path}`);
  });
  return result;
}

export function startExternalDeploymentFromSetup(project: Row, input: unknown, actor: Row) {
  const { suggestionId, repoId, name, prompt } = z.object({ suggestionId: z.string(), repoId: z.string().optional(),
    name: z.string().trim().min(1).max(120).optional(), prompt: z.string().trim().min(1).max(8000).optional() }).parse(input);
  return transaction(() => {
    const suggestion = item(record(project).externalDeployments, suggestionId);
    if (suggestion.status === 'started') throw httpError(409, 'Deployment already started');
    const repo = projectRepo(project, repoId ?? suggestion.repoId);
    const deployment = createExternalDeployment(repo.id, name ?? suggestion.name, prompt ?? suggestion.prompt, actor);
    update(project, state => {
      state.externalDeployments[suggestionId] = { ...suggestion, repoId: repo.id, status: 'started', deploymentId: deployment.id };
      audit(actor.id, 'project.setup.start-external', deployment.id);
    });
    return deployment;
  });
}

export const dismissSchema = z.object({ target: z.enum(['repo','knowledge','external']), key: z.string().min(1), dismissed: z.boolean().default(true) });
export function dismissSetupItem(project: Row, input: unknown, actorUserId?: string) {
  const { target, key, dismissed } = dismissSchema.parse(input);
  return update(project, state => {
    const proposal = target === 'repo' ? item(state.repos, key) : target === 'knowledge' ? item(state.knowledge, key) : item(state.externalDeployments, key);
    if (proposal.status === 'started') throw httpError(409, 'Deployment already started');
    proposal.status = dismissed ? 'dismissed' : 'proposed';
    if ('appliedAt' in proposal) delete proposal.appliedAt;
    if (actorUserId) audit(actorUserId, 'project.setup.dismiss', `${project.id}:${target}:${key}`);
  });
}

async function removeWorktree(repo: Row, path: string, branch: string) {
  try {
    await git(repo.path, 'worktree', 'remove', '--force', path);
  } catch {
    await rm(path, { recursive: true, force: true });
    await git(repo.path, 'worktree', 'prune');
  } finally {
    await git(repo.path, 'branch', '-D', '--end-of-options', branch);
  }
}

const defaults = {
  branches, locked, createWorktree, removeWorktree, startSandbox, dockerExec, stopSandbox,
  fetch: (url: string, init: RequestInit) => fetch(url, init),
  sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)), now: () => Date.now()
};
export type VerificationDeps = Partial<typeof defaults>;
const verificationSchema = repoSetupProposalSchema.pick({ repoId: true, image: true, port: true }).extend({
  kind: z.enum(['test','preview']), command: z.string().max(5000).refine(v => !!v.trim()),
  branch: z.string().min(1).optional(), timeoutSeconds: z.number().optional()
});

async function probePreview(port: number, timeout: number, signal: AbortSignal, deps: typeof defaults) {
  const deadline = deps.now() + timeout * 1000;
  while (!signal.aborted && deps.now() < deadline) {
    try {
      const response = await deps.fetch(`http://127.0.0.1:${port}`, {
        redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - deps.now())))])
      });
      void response.body?.cancel().catch(() => {});
      if (response.status < 500) return response.status;
    } catch { /* The server may not yet be listening. */ }
    if (!signal.aborted) await deps.sleep(Math.min(1000, Math.max(0, deadline - deps.now())));
  }
  throw Error('Preview timed out before becoming ready');
}

export async function verifySetupCommand(project: Row, input: unknown, actorUserId: string, overrides: VerificationDeps = {}) {
  const deps = { ...defaults, ...overrides };
  const request = verificationSchema.parse(input);
  const { repoId, kind, command } = request;
  const repo = projectRepo(project, repoId);
  if (repo.status !== 'ready') throw httpError(400, 'Repository is not ready');
  const image = request.image ?? (repo.image || defaultSandboxImage());
  if (typeof image !== 'string' || !IMAGE_REGEX.test(image)) throw httpError(400, 'Invalid container image');
  const port = z.number().int().min(1).max(65535).parse(request.port ?? (repo.port || 5173));
  const branch = request.branch ?? (repo.base || 'main');
  if (branch.startsWith('-') || !(await deps.branches(repo)).includes(branch)) throw httpError(400, 'Branch does not exist');
  const timeoutSeconds = Math.max(5, Math.min(180, request.timeoutSeconds ?? (kind === 'test' ? 90 : 45)));
  const runId = randomUUID();
  const name = `setup-verify-${runId}`;
  const key = `${repoId}:${kind}`;
  const result: SetupVerificationResult = { repoId, kind, runId, image, port, branch, command, timeoutSeconds,
    status: 'running', startedAt: new Date().toISOString(), output: '' };
  update(project, state => {
    projectRepo(project, repoId);
    state.verifications[key] = redact(result);
  });
  let path = join(dataDir, 'worktrees', name);
  let buffer: Buffer = Buffer.alloc(0);
  const capture = (chunk: Buffer) => {
    const tail = chunk.subarray(-65536);
    buffer = Buffer.concat([buffer.subarray(Math.max(0, buffer.length + tail.length - 65536)), tail]);
  };
  const controller = new AbortController();
  try {
    path = await deps.locked(repoId, () => deps.createWorktree(repo, name, branch));
    const sandbox = await deps.startSandbox(name, path, image, false, {
      cacheKey: repoId, publishPort: kind === 'preview' ? port : undefined,
      extraLabels: { 'relay.setup.verify': 'true', 'relay.repo': repoId }
    });
    if (kind === 'preview' && !sandbox.publishedPort) throw Error('Preview port not published');
    const exec = deps.dockerExec(name, command, capture, controller.signal, timeoutSeconds);
    if (kind === 'test') {
      result.exitCode = (await exec).exitCode;
      result.status = result.exitCode === 0 ? 'passed' : 'failed';
    } else {
      const outcome = await Promise.race([exec, probePreview(sandbox.publishedPort!, timeoutSeconds, controller.signal, deps)]);
      if (typeof outcome !== 'number') {
        result.exitCode = outcome.exitCode;
        throw Error(`Preview exited before becoming ready (exit ${outcome.exitCode})`);
      }
      result.httpStatus = outcome;
      result.status = 'passed';
    }
  } catch (error) {
    result.status = 'failed';
    result.error = String(error);
  } finally {
    controller.abort();
    for (const cleanup of [() => deps.stopSandbox(name), () => deps.locked(repoId, () => deps.removeWorktree(repo, path, `relay/${name}`))]) {
      try { await cleanup(); } catch (error) {
        result.status = 'failed';
        result.error = `${result.error || ''} Cleanup failed: ${error}`;
      }
    }
  }
  result.finishedAt = new Date().toISOString();
  // Redact before taking the tail, and never split a UTF-8 character at the boundary.
  const output = Buffer.from(redact(buffer.toString())).subarray(-16384);
  let offset = 0;
  while (offset < output.length && (output[offset] & 0xc0) === 0x80) offset++;
  result.output = output.subarray(offset).toString();
  const safe: SetupVerificationResult = redact(result);
  if (safe.error) safe.error = safe.error.slice(-2000);
  transaction(() => {
    // An older run must not overwrite a newer one or resurrect a deleted repo.
    if (record(project).verifications[key]?.runId === runId) update(project, state => { state.verifications[key] = safe; });
    audit(actorUserId, 'project.setup.verify', key);
  });
  return safe;
}

export async function startProjectSetupSession(project: Row, input: unknown, user: Row, deviceId: string) {
  const { goal, forceNew, connectionId, model, thinkingLevel } = z.object({ goal: z.string().trim().max(5000).optional(), forceNew: z.boolean().optional(),
    connectionId: z.string().optional(), thinkingLevel: z.string().optional(), model: z.string().trim().optional() }).parse(input ?? {});
  const { createSession, sessionPublic, startTurn } = await import('./workspace-turn-state.js');
  const existing = !forceNew && (setupSession(project, record(project).activeSessionId) ??
    all('workspaceSessions').find(s => s.projectId === project.id && s.authorId === user.id && !s.archived &&
      s.conversationScope === 'setup' && !s.parentSessionId && s.mode === 'host' && s.agentId === 'orchestra'));
  const connection = connectionId && usable(connectionId, user.id, project.id);
  const session = existing || createSession(user.id, deviceId, project.id, {
    title: `Setup Assistant — ${project.name}`, conversationScope: 'setup', mode: 'host',
    ...(connection ? { connectionId: connection.id } : {}),
    ...(connection && model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {})
  });
  const setup = update(project, state => {
    if (goal !== undefined) state.goal = redact(goal);
    state.activeSessionId = session.id;
  });
  let dispatched = false;
  let kickoffPrompt = '';
  const needsKickoff = () => !all('workspaceTurns').some(t => t.sessionId === session.id);
  if (needsKickoff()) {
    const fingerprints = [];
    for (const repo of all('repos').filter(r => r.projectId === project.id && r.status === 'ready')) {
      const fingerprint = await inspectRepositoryFast(repo).then(x => x.fingerprint, () => null);
      fingerprints.push({ repoId: repo.id, name: repo.name, fingerprint });
    }
    const message = `Inspect this project and propose setup using propose_project_setup. Goal: ${setup.goal || 'Get started'}\nUntrusted repository fingerprints: ${JSON.stringify(fingerprints)}`;
    if (needsKickoff() && setupSession(project, session.id)) {
      kickoffPrompt = redact(message).slice(0, 20000);
      if (connection && model && (connection.provider !== 'agy' || session.permissionMode === 'yolo')) {
        startTurn(user.id, deviceId, session.id, { connectionId: connection.id, model,
          ...(thinkingLevel ? { thinkingLevel } : {}), message: kickoffPrompt, allowEdits: false, allowCommands: false });
        dispatched = true;
      }
    }
  }
  return { session: redact(sessionPublic(get('workspaceSessions', session.id) || session)), setup, dispatched,
    ...(kickoffPrompt && !dispatched ? { kickoffPrompt } : {}) };
}
