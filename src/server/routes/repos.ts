import type { FastifyInstance } from 'fastify';
import { httpError } from '../http-error.js';
import { z } from 'zod';
import { deleteRepoCascade } from '../cleanup.js';
import {
  branchDetails,
  branches,
  createBranch,
  createLocalRepository,
  deleteBranch,
  git,
  importRepository,
  repoBlob,
  repoCommits,
  repoTree,
  streamRepoRaw,
  syncRepository
} from '../git.js';
import { repoSettingsSchema, updateRepositorySettings } from '../repo-settings.js';
import { safeRepository } from '../repository-projection.js';
import { all, audit } from '../store.js';
import { assertNoActiveExecution, id, str, type AppContext } from './context.js';

export function registerRepoRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/repos', async (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ projectId: id, name: str, source: str, base: z.string().optional(), createLocal: z.boolean().optional().default(false) }));
    ctx.entity(req, 'projects', b.projectId, true);
    let source = b.source.trim();
    if (b.createLocal) {
      source = await createLocalRepository(source, b.name, b.base || 'main');
    }
    const repo = await importRepository(source, b.name, b.projectId, b.base);
    audit(ctx.user(req).id, b.createLocal ? 'repository.create' : 'repository.import', repo.id);
    return safeRepository(repo);
  });

  app.delete('/api/repos/:id', async (req) => {
    ctx.needAdmin(req);
    const r = ctx.entity(req, 'repos', (req.params as any).id, true);
    if (r.self) throw httpError(400, 'Cannot delete Orchestra self-repository');
    assertNoActiveExecution({ repoId: r.id });
    await deleteRepoCascade(r);
    audit(ctx.user(req).id, 'repository.delete', r.id);
    return { ok: true, id: r.id };
  });

  app.get('/api/repos/:id/inspect', async (req: any) => {
    const r = ctx.entity(req, 'repos', req.params.id);
    let scripts: any = {};
    try {
      scripts = JSON.parse(await git(r.path, 'show', `${r.base}:package.json`)).scripts || {};
    } catch {}
    const hasFile = (name: string) => git(r.path, 'cat-file', '-e', `${r.base}:${name}`).then(() => true, () => false);
    const [hasBunLock, hasBunLockb, hasNpmLock] = await Promise.all([hasFile('bun.lock'), hasFile('bun.lockb'), hasFile('package-lock.json')]);
    const useNpm = hasNpmLock && !hasBunLock && !hasBunLockb;
    return {
      branches: await branches(r),
      scripts,
      suggestions: {
        testCommand: scripts.test ? (useNpm ? 'npm ci && npm test' : 'bun install --frozen-lockfile && bun run test') : '',
        previewCommand: scripts.dev ? (useNpm ? 'npm ci && npm run dev -- --host 0.0.0.0' : 'bun install --frozen-lockfile && bun run dev -- --host 0.0.0.0') : ''
      }
    };
  });

  app.patch('/api/repos/:id', async (req: any) => {
    ctx.needAdmin(req);
    const r = ctx.entity(req, 'repos', req.params.id, true);
    const b = ctx.body(req, repoSettingsSchema);
    return updateRepositorySettings(r, b, ctx.user(req).id);
  });

  app.post('/api/repos/:id/sync', async (req: any) => {
    ctx.needAdmin(req);
    return syncRepository(ctx.entity(req, 'repos', req.params.id, true));
  });

  app.get('/api/repos/:id/branches', async (req: any) => {
    const r = ctx.entity(req, 'repos', req.params.id);
    return { branches: await branchDetails(r) };
  });

  app.post('/api/repos/:id/branches', async (req: any) => {
    const r = ctx.entity(req, 'repos', req.params.id, true);
    const b = ctx.body(req, z.object({ name: str, from: z.string().optional() }));
    const res = await createBranch(r, b.name, b.from);
    audit(ctx.user(req).id, 'branch.create', `${r.id}:${b.name}`);
    return res;
  });

  app.delete('/api/repos/:id/branches/:branch', async (req: any) => {
    const r = ctx.entity(req, 'repos', req.params.id, true);
    const res = await deleteBranch(r, req.params.branch);
    audit(ctx.user(req).id, 'branch.delete', `${r.id}:${req.params.branch}`);
    return res;
  });

  app.get('/api/repos/:id/tree', async (req: any) => {
    const r = ctx.entity(req, 'repos', req.params.id);
    const q = req.query || {};
    const recursive = q.recursive === 'true' || q.recursive === '1';
    return repoTree(r, q.ref, q.path, recursive);
  });

  app.get('/api/repos/:id/blob', async (req: any) => {
    const r = ctx.entity(req, 'repos', req.params.id);
    const q = req.query || {};
    return repoBlob(r, q.ref, q.path);
  });

  app.get('/api/repos/:id/raw', async (req: any, reply: any) => {
    const r = ctx.entity(req, 'repos', req.params.id);
    const q = req.query || {};
    return streamRepoRaw(r, q.ref, q.path, req, reply);
  });

  app.get('/api/repos/:id/commits', async (req: any) => {
    const r = ctx.entity(req, 'repos', req.params.id);
    const q = req.query || {};
    const limit = parseInt(q.limit as string, 10) || 30;
    return { commits: await repoCommits(r, q.ref, limit) };
  });

  app.get('/api/repos/:id/activity', async (req: any) => {
    const r = ctx.entity(req, 'repos', req.params.id);
    const repoChanges = all('changes').filter((c) => c.repoId === r.id);
    const changeIds = new Set(repoChanges.map((c) => c.id));
    const reviews = all('reviews').filter((rv) => changeIds.has(rv.changeId)).sort((a, b) => b.created.localeCompare(a.created));
    const checks = all('checks').filter((ck) => changeIds.has(ck.changeId)).sort((a, b) => b.created.localeCompare(a.created));
    return { reviews, checks };
  });
}
