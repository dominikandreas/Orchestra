import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { parseRoute, buildUrl } from '../src/web/routes.js';

const { root: dir } = await createTempRoot('relay-routing-test-');

const store = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');

let app: any, token: string;

beforeAll(async () => {
  await mkdir(join(dir, 'dist'));
  await writeFile(join(dir, 'dist', 'index.html'), '<!doctype html><html><body>SPA fixture</body></html>');
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    app = await createApp();
  } finally {
    process.chdir(cwd);
  }
  const inv = store.issueInvite(undefined, 'owner');
  const r = store.redeemInvite(inv.token, 'Owner');
  token = r.token;
});

afterAll(async () => {
  await app.close();
  await cleanupTempRoot(dir, store.db);
});

test('SPA catch-all serves index.html for UI routes and 404 for missing API routes', async () => {
  for (const path of [
    '/',
    '/overview',
    '/project',
    '/projects',
    '/project/proj-1',
    '/repositories',
    '/repositories/repo-1',
    '/changes',
    '/changes/cr-123',
    '/work',
    '/work/job-456',
    '/jobs/job-456',
    '/sessions/job-456',
    '/agents',
    '/automations',
    '/consoles',
    '/consoles/con-123',
    '/deployments',
    '/previews',
    '/settings'
  ]) {
    const res = await app.inject({ method: 'GET', url: path });
    assert.equal(res.statusCode, 200, `Failed for path: ${path}`);
    assert.ok(res.headers['content-type']?.includes('text/html'), `Expected HTML header for ${path}`);
    assert.ok(res.body.includes('<!doctype html>'), `Expected HTML body for ${path}`);
  }

  const apiRes = await app.inject({
    method: 'GET',
    url: '/api/unknown-endpoint',
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(apiRes.statusCode, 404);
});

test('src/web/routes.ts parseRoute and buildUrl handle all routes, aliases, query params, and invalid paths', () => {
  // Root and overview alias
  assert.deepEqual(parseRoute('/'), { page: 'home', id: null, project: 'all', query: {} });
  assert.deepEqual(parseRoute('/overview'), { page: 'home', id: null, project: 'all', query: {} });
  assert.equal(buildUrl('home', null, 'all'), '/');

  // Changes list and detail
  assert.deepEqual(parseRoute('/changes'), { page: 'changes', id: null, project: 'all', query: {} });
  assert.deepEqual(parseRoute('/changes', '?project=proj-1'), {
    page: 'changes',
    id: null,
    project: 'proj-1',
    query: {}
  });
  assert.equal(buildUrl('changes', null, 'proj-1'), '/changes?project=proj-1');
  assert.deepEqual(parseRoute('/changes/cr-abc'), { page: 'changes', id: 'cr-abc', project: 'all', query: {} });
  assert.equal(buildUrl('changes', 'cr-abc', 'all'), '/changes/cr-abc');
  assert.equal(buildUrl('changes', 'cr-abc', 'proj-9'), '/changes/cr-abc?project=proj-9');

  // Jobs / work / sessions aliases and detail
  assert.deepEqual(parseRoute('/jobs/job-xyz'), { page: 'sessions', id: 'job-xyz', project: 'all', query: {} });
  assert.deepEqual(parseRoute('/work/job-xyz'), { page: 'sessions', id: 'job-xyz', project: 'all', query: {} });
  assert.deepEqual(parseRoute('/sessions/job-xyz', '?project=p1'), {
    page: 'sessions',
    id: 'job-xyz',
    project: 'p1',
    query: {}
  });
  assert.equal(buildUrl('sessions', 'job-xyz', 'p1'), '/sessions/job-xyz?project=p1');

  // Project and projects alias
  assert.deepEqual(parseRoute('/project'), { page: 'project', id: null, project: 'all', query: {} });
  assert.deepEqual(parseRoute('/projects', '?project=p1'), { page: 'project', id: null, project: 'p1', query: {} });
  assert.deepEqual(parseRoute('/project/proj-1'), { page: 'project', id: 'proj-1', project: 'all', query: {} });
  assert.equal(buildUrl('project', null, 'p1'), '/project?project=p1');
  assert.equal(buildUrl('project', 'proj-1', 'all'), '/project/proj-1');

  // Repositories detail
  assert.deepEqual(parseRoute('/repositories/repo-1'), {
    page: 'repositories',
    id: 'repo-1',
    project: 'all',
    query: {}
  });
  assert.equal(buildUrl('repositories', 'repo-1', 'p1'), '/repositories/repo-1?project=p1');

  // Consoles list and detail (and /console singular must NOT alias to /consoles)
  assert.deepEqual(parseRoute('/consoles'), { page: 'consoles', id: null, project: 'all', query: {} });
  assert.deepEqual(parseRoute('/consoles/con-1', '?project=p1'), {
    page: 'consoles',
    id: 'con-1',
    project: 'p1',
    query: {}
  });
  assert.equal(buildUrl('consoles', 'con-1', 'p1'), '/consoles/con-1?project=p1');
  assert.deepEqual(parseRoute('/console/con-1'), { page: 'home', id: null, project: 'all', query: {} });

  // Deployments and previews / external-deployments aliases
  assert.deepEqual(parseRoute('/deployments'), { page: 'deployments', id: null, project: 'all', query: {} });
  assert.deepEqual(parseRoute('/previews'), { page: 'deployments', id: null, project: 'all', query: {} });
  assert.deepEqual(parseRoute('/external-deployments'), {
    page: 'deployments',
    id: null,
    project: 'all',
    query: { category: 'external' }
  });
  assert.equal(buildUrl('deployments', null, 'all'), '/deployments');

  // Agents, automations, settings, and chat
  assert.deepEqual(parseRoute('/agents'), { page: 'agents', id: null, project: 'all', query: {} });
  assert.equal(buildUrl('agents', null, 'all'), '/agents');
  assert.deepEqual(parseRoute('/automations'), { page: 'automations', id: null, project: 'all', query: {} });
  assert.equal(buildUrl('automations', null, 'all'), '/automations');
  assert.deepEqual(parseRoute('/settings', '?tab=approvals'), {
    page: 'settings',
    id: null,
    project: 'all',
    query: { tab: 'approvals' }
  });
  assert.equal(buildUrl('settings', null, 'all', { tab: 'approvals' }), '/settings?tab=approvals');
  assert.deepEqual(parseRoute('/chat/sess%2F1', '?project=p1'), {
    page: 'chat',
    id: 'sess/1',
    project: 'p1',
    query: {}
  });
  assert.equal(buildUrl('chat', 'sess/1', 'p1'), '/chat/sess%2F1?project=p1');

  // Trailing slashes and non-ID pages ignore trailing second segments
  assert.deepEqual(parseRoute('/deployments/ignored'), {
    page: 'deployments',
    id: null,
    project: 'all',
    query: {}
  });
  assert.deepEqual(parseRoute('/changes/'), { page: 'changes', id: null, project: 'all', query: {} });

  // Invalid route falls back to home while preserving project/query
  assert.deepEqual(parseRoute('/non-existent', '?project=p2&foo=bar'), {
    page: 'home',
    id: null,
    project: 'p2',
    query: { foo: 'bar' }
  });
});
