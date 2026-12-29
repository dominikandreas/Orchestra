import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { mountWithJsdom } from './helpers/jsdom-react.js';
import { ExternalDeployApprovalCard } from '../src/web/workspace/ExternalDeployApprovalCard.js';
import { shortHash, type Item } from '../src/web/lib.js';
import { describeExternalAttention } from '../src/web/activity.js';

const h = React.createElement;

test('scoped operation list, snapshot, state, refresh and exact approval with real git history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'external-phase4-'));
  process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR = join(dir, 'data');
  const store = await import('../src/server/store.js');
  const git = await import('../src/server/git.js');
  const external = await import('../src/server/external.js');
  const { createApp } = await import('../src/server/app.js');
  const app = await createApp();
  try {
    const project = store.put('projects', { name: 'External' });
    const identity = (role: string, projects: string[] = []) =>
      store.redeemInvite(store.issueInvite(undefined, role, projects).token, role);
    const owner = identity('owner'), viewer = identity('viewer', [project.id]), outsider = identity('viewer');
    const request = (url: string, who = owner, payload?: Item) => app.inject({
      method: payload ? 'POST' : 'GET', url, headers: { authorization: `Bearer ${who.token}` }, payload
    });
    const source = join(dir, 'source');
    await git.command('git', ['init', '-b', 'main', source]);
    await git.git(source, 'config', 'user.name', 'Tests');
    await git.git(source, 'config', 'user.email', 'test@example.com');
    async function commit(title: string) {
      await writeFile(join(source, 'file'), title);
      await git.git(source, 'add', '.');
      await git.git(source, 'commit', '-m', title);
      return git.git(source, 'rev-parse', 'HEAD');
    }
    const base = await commit('initial'), revision = await commit('candidate'), head = await commit('latest');
    const repo = await git.importRepository(source, 'Fixture', project.id);
    const d = store.put('externalDeployments', { projectId: project.id, repoId: repo.id, name: 'API',
      status: 'authoring', policy: 'manual', lastDeployedRevision: base });
    function connect(notes: string) {
      const c = external.saveConnectionDraft(d.id, {
        content: 'export default async input => ({revision:input.revision});', notes, checkoutPaths: []
      }, owner.user);
      external.approveConnection(d.id, c.digest, owner.user);
      return c;
    }
    const { digest } = connect('Initial reviewed fixture');
    const session = await request(`/api/workspace/projects/${project.id}/sessions`, owner, {});
    assert.equal(session.statusCode, 200, session.body);
    const origin = { workspaceSessionId: session.json().id, workspaceTurnId: 'turn1' };
    const create = () => external.requestExternalOperation(d.id, { operation: 'deploy', revision }, owner.user, origin);
    const op = await create();
    store.put('externalOperations', { id: op.id, log: 'hidden', logLength: 6, result: { hidden: true } });
    const url = '/api/external-operations?status=awaiting_approval';
    const list = async () => (await request(url, viewer)).json().operations;
    assert.deepEqual((await request(url, outsider)).json().operations, []);
    assert.equal((await request(url)).headers['cache-control'], 'private, no-cache');
    assert.ok((await request(url + '&limit=201')).statusCode >= 400);
    assert.deepEqual((await request(url + '&workspaceSessionId=another')).json().operations, []);
    const [row] = await list();
    assert.equal(row.deploymentName, 'API');
    assert.equal(row.commit.title, 'candidate');
    assert.equal(row.commitsSinceLastDeployed.count, 1);
    assert.equal(row.staleReason, 'branch_advanced');
    assert.equal(row.commitsSinceRequest, 1);
    assert.equal(row.approved, true);
    assert.equal(row.connectionDigestChanged, false);
    assert.ok(row.hasLog && row.logLength === 6 && !('log' in row) && !('result' in row));
    const snapshot = (await request(`/api/workspace/sessions/${origin.workspaceSessionId}`)).json();
    assert.deepEqual(snapshot.externalOperations, [row]);
    const state = (await request('/api/state?view=summary')).json();
    assert.equal(state.externalPendingCount, 1);
    assert.equal(state.externalDeployments[0].pendingDeployCount, 1);
    assert.equal(state.externalDeployments[0].pendingApprovalCount, 1);
    assert.equal(state.externalDeployments[0].connectionNeedsApproval, false);
    const fresh = (await request(`/api/external-operations/${op.id}/refresh`, owner, {})).json();
    assert.equal(fresh.revision, head);
    assert.equal(fresh.workspaceTurnId, origin.workspaceTurnId);
    assert.equal(store.get('externalOperations', op.id)?.supersededByOperationId, fresh.id);
    const approve = (id: string, sha: string) => request(`/api/external-operations/${id}/approve`, owner, { digest, revision: sha });
    assert.ok((await approve(fresh.id, revision)).statusCode >= 400);
    assert.equal((await approve(fresh.id, head)).statusCode, 200);
    for (let i = 0; i < 200 && ['running', 'ready'].includes(store.get('externalOperations', fresh.id)?.status); i++)
      await Bun.sleep(50);
    assert.equal(store.get('externalOperations', fresh.id)?.status, 'succeeded');
    const next = await create();
    const newer = store.put('externalOperations', { ...next, id: 'later', created: '2099-01-01T00:00:00Z', status: 'succeeded' });
    const [older] = await list();
    assert.equal(older.supersededByOperationId, newer.id);
    assert.equal(older.staleReason, 'superseded');
    connect('Replacement reviewed fixture');
    const [changed] = await list();
    assert.equal(changed.staleReason, 'connection_changed');
    assert.equal(changed.connectionDigestChanged, true);
    assert.ok((await approve(next.id, revision)).statusCode >= 400);
  } finally {
    external.shutdownExternalOperations();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const operation = {
  id: 'op', deploymentName: 'Production', deploymentId: 'd', projectId: 'p', workspaceSessionId: 's', workspaceTurnId: 't',
  status: 'awaiting_approval', operation: 'deploy', revision: 'a'.repeat(40), digest: 'd'.repeat(64), approved: true,
  commit: { title: '<script>bad()</script>' }, branch: 'main', created: '2026-01-01T00:00:00Z',
  staleReason: 'branch_advanced', commitsSinceRequest: 2, lastDeployedRevision: 'b'.repeat(40),
  commitsSinceLastDeployed: { count: 1, commits: [{ sha: 'c'.repeat(40), title: 'Update' }],
    diffStats: { filesChanged: 2, insertions: 7, deletions: 1 } }
};
const button = (root: Element, label: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.startsWith(label))!;

test('approval card escapes git text, gates stale decisions and supports inline rejection and links', async () => {
  const calls: any[] = [];
  const card = (extra: Item = {}, isAdmin = true) => h(ExternalDeployApprovalCard, {
    operation: { ...operation, ...extra }, isAdmin, onReject: (...a) => calls.push(a),
    onOpenExternalDeployment: (...a) => calls.push(a), onRefresh: op => calls.push(op.id)
  });
  const ctx = await mountWithJsdom(() => card());
  const { host, act } = ctx;
  try {
    assert.ok(!host.querySelector('script'));
    for (const text of ['<script>bad()</script>', 'main', '2 files · +7', 'Connection unchanged', 'Branch advanced', shortHash(operation.revision)])
      assert.ok(host.textContent?.includes(text), text);
    assert.equal(host.querySelector('code')?.title, operation.revision);
    assert.ok(!button(host, 'Approve deployment').disabled);
    await act(async () => button(host, 'Update to latest').click());
    await act(async () => button(host, 'Open in External').click());
    await act(async () => button(host, 'Reject').click());
    await act(async () => ctx.setControlValue(host.querySelector('input')!, 'not today'));
    await act(async () => button(host, 'Confirm').click());
    assert.deepEqual(calls, ['op', ['d', 'op'], [operation, 'not today']]);
    await act(async () => button(host, 'Cancel').click());
    for (const extra of [{ approved: false }, { connectionDigestChanged: true }, { staleReason: 'superseded' }, { digest: '' }, { revision: '' }]) {
      await ctx.rerender(card(extra));
      assert.ok(button(host, 'Approve').disabled);
      if ('approved' in extra || 'connectionDigestChanged' in extra) assert.match(host.textContent!, /Connection digest changed/);
    }
    await ctx.rerender(card({ operation: 'rollback' }, false));
    assert.match(host.textContent!, /External rollback.*Awaiting administrator approval/);
    assert.ok(!button(host, 'Approve') && !button(host, 'Reject'));
  } finally { await ctx.unmount(); }
});

test('chat merges global and session approvals, anchors by turn and submits exact decisions from chat and launchpad', async () => {
  const { ChatWorkspace } = await import('../src/web/chat-workspace.js');
  const project = { id: 'p', name: 'Project' };
  const session = { id: 's', projectId: 'p', title: 'Release', status: 'idle', agentName: 'Orchestra', mode: 'host' };
  const calls: any[] = [];
  let rows = [operation];
  const api = async (path: string, method = 'GET', body?: Item) => {
    if (path === '/workspace/projects/p') return { project, scopes: [], sessions: [session], agents: [], skills: [] };
    if (path.endsWith('/connections')) return [];
    if (path.includes('/sessions/s?')) return {
      session, turns: [{ id: 't', status: 'completed', message: 'Ship it' }], externalOperations: rows,
      events: [{ seq: 1, type: 'user', data: { turnId: 't', text: 'Ship it' }, created: operation.created }], next: 1
    };
    if (path.startsWith('/external-operations?')) return { operations: rows };
    if (method === 'POST') {
      calls.push([path, body]);
      if (path.endsWith('/refresh')) rows = [{ ...operation, id: 'new', revision: 'f'.repeat(40) }];
      else rows = [];
      return rows[0] || { id: 'new', status: path.endsWith('/reject') ? 'rejected' : 'ready' };
    }
    return {};
  };
  const chat = (sessionId: string | null, isAdmin = true) => h(ChatWorkspace, {
    api, projects: [project], repos: [], connections: [], projectId: 'p', sessionId, canEdit: isAdmin, isAdmin,
    onProject() {}, onSession: id => calls.push(id), onOpenExternalDeployment: (...a) => calls.push(a)
  });
  const ctx = await mountWithJsdom(() => chat('s'));
  const { host, act } = ctx;
  const dock = () => host.querySelector('[aria-label="Pending admin approvals"]')!;
  const inline = () => host.querySelector('.ws-turn-actions-cards')!;
  const click = async (el: Element, label: string) => act(async () => button(el, label).click());
  try {
    assert.equal(dock().querySelectorAll('.ws-external-approval').length, 1);
    await click(inline(), 'Open in External');
    await click(dock(), 'Update to latest');
    await click(inline(), 'Approve deployment');
    assert.deepEqual(calls, [['d', 'op'], ['/external-operations/op/refresh', {}],
      ['/external-operations/new/approve', { digest: operation.digest, revision: 'f'.repeat(40) }]]);
    assert.ok(!dock());
    rows = [operation];
    await ctx.rerender(chat(null));
    await click(dock(), 'Open chat');
    await click(dock(), 'Open in Deployments');
    await click(dock(), 'Reject');
    await click(dock(), 'Confirm');
    assert.deepEqual(calls.slice(3), ['s', ['d', 'op'], ['/external-operations/op/reject', { reason: undefined }]]);
    rows = [operation];
    await ctx.rerender(chat('s', false));
    assert.ok(!dock());
    assert.match(inline().textContent!, /Awaiting administrator approval/);
  } finally { await ctx.unmount(); }
});

test('external attention follows project scope and preserves sidebar running count', async () => {
  const { HomePage } = await import('../src/web/pages/home-page.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');
  const { UnifiedSidebar } = await import('../src/web/sidebar.js');
  const { DeploymentsPage } = await import('../src/web/pages/deployments-page.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const project = { id: 'p', name: 'Project' };
  const state = { projects: [project], repos: [], changes: [], jobs: [], deployments: [], workspaceSessions: [],
    externalDeployments: [
      { id: 'd', projectId: 'p', name: 'Production', pendingDeployCount: 1, connectionNeedsApproval: true },
      { id: 'other', projectId: 'q', name: 'Another service', revisionStatus: 'needs_approval' }
    ] };
  assert.equal(describeExternalAttention({ pendingApprovalCount: 3 })?.count, 3);
  const calls: any[] = [];
  const props: any = { state, me: { id: 'user', name: 'Admin' }, project: 'p', page: 'home', canEdit: true,
    isAdmin: true, go: (...args: any[]) => calls.push(args), onOpenChat() {}, onOpenProject() {}, setProject() {} };
  const page = (component: React.ComponentType<any>) => h(WorkspaceContext.Provider, { value: props }, h(component, props));
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL) => Response.json({ project, scopes: [], sessions: [], agents: [] })) as typeof fetch;
  const ctx = await mountWithJsdom(() => page(HomePage));
  const { host, act } = ctx;
  try {
    const open = async () => act(async () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Production'))!.click());
    await open();
    await ctx.rerender(page(ProjectWorkspace));
    assert.ok(!host.textContent?.includes('Another service'));
    await open();
    const link = { category: 'external', deployment: 'd' };
    assert.deepEqual(calls, [['deployments', null, link], ['deployments', null, { ...link, project: 'p' }]]);
    await ctx.rerender(page(DeploymentsPage));
    assert.match(host.textContent!, /External Deployments · 2 pending/);
    for (const running of [false, true]) {
      await ctx.rerender(h(UnifiedSidebar, { ...props, state: { ...state, deployments: running ? [{ status: 'running' }] : [] } }));
      const nav = button(host, 'Deployments');
      assert.match(nav.querySelector('.sb-attention-dot')!.getAttribute('aria-label')!, /3/);
      assert.equal(nav.querySelector('.nav-badge')?.textContent, running ? '1' : '3');
      assert.equal(!!nav.querySelector('.nav-badge.tone-warn'), !running);
    }
  } finally { await ctx.unmount(); globalThis.fetch = orig; }
});

test('null git, live settings changes and absent viewer identity', async () => {
  const { Header } = await import('../src/web/external/header.js');
  const { History } = await import('../src/web/external/history.js');
  const target: any = { d: { id: 'd', status: 'linked', git: null, readTimeoutSeconds: 30 }, jobs: [], admin: true };
  const ctx = await mountWithJsdom(() => h(Header, { target }));
  try {
    await ctx.act(async () => button(ctx.host, 'Settings').click());
    const input = () => ctx.host.querySelector<HTMLInputElement>('[name=readTimeoutSeconds]')!;
    input().value = '35';
    await ctx.rerender(h(Header, { target: { ...target, d: { ...target.d, readTimeoutSeconds: 40 } } }));
    assert.equal(input().value, '40');
    target.admin = false;
    target.d.operations = [{ operation: 'inspect', status: 'ready', id: 'read' }];
    await ctx.rerender(h(History, { target, rollback() {} }));
    assert.match(ctx.host.textContent!, /inspect/);
    assert.ok(!button(ctx.host, 'Cancel'));
  } finally { await ctx.unmount(); }
});
