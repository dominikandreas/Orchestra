import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';
import { ChatWorkspace } from '../src/web/chat-workspace.js';

const baseSession = {
  id: 's1',
  projectId: 'p',
  title: 'Permission chat',
  agentName: 'Ada',
  status: 'idle',
  mode: 'host',
  permissionMode: 'manual',
  scopeId: 'sc1'
};

function makeFixture(session: any, _isAdmin: boolean) {
  const calls: any[] = [];
  const api = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/workspace/projects/p/connections') return [{ id: 'c1', name: 'OpenAI' }];
    if (path.endsWith('/models')) return { models: [{ id: 'gpt-5' }] };
    if (path === '/workspace/projects/p') return { sessions: [session], scopes: [{ id: 'sc1', name: 'App', directory: 'app' }], agents: [], sandbox: { available: false } };
    if (method === 'PATCH' && path === '/workspace/sessions/s1') {
      session = { ...session, ...data };
      return session;
    }
    return { session, turns: [], events: [], next: 0, hasMore: false, approvals: [] };
  };
  return { calls, api };
}

const permsProps = (api: any, isAdmin: boolean) => ({
  api,
  projects: [{ id: 'p', name: 'Perm' }],
  repos: [],
  connections: [{ id: 'c1', name: 'OpenAI', status: 'connected', models: [{ id: 'gpt-5' }] }],
  projectId: 'p',
  sessionId: 's1',
  canEdit: true,
  isAdmin,
  onProject: () => {},
  onSession: () => {}
});

test('enabling YOLO never grants command execution the user has not opted into', async () => {
  const env = createJsdomEnv({ url: 'http://localhost' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const session = { ...baseSession };
  const { calls, api } = makeFixture(session, true);
  const { act } = await import('react');
  try {
    // Fresh profile: both permission toggles start unchecked (opt-in security).
    assert.equal(dom.window.localStorage.getItem('orchestra.workspace.permissions.p'), null);
    await act(async () => { root.render(React.createElement(ChatWorkspace, permsProps(api, true))); });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());

    const checks = () => [...host.querySelectorAll<HTMLInputElement>('.chat-permissions input')];
    assert.deepEqual(checks().map((c) => c.checked), [false, false]);

    const yoloBtn = host.querySelector('.ws-yolo-pill') as HTMLButtonElement;
    assert.ok(yoloBtn, 'admin host-mode session must expose the YOLO toggle');
    await act(async () => { yoloBtn.click(); });

    // The session meta patch still happens (server enforces admin-only YOLO).
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.path === '/workspace/sessions/s1' && c.data?.permissionMode === 'yolo'));
    assert.match((host.querySelector('.ws-yolo-pill') as HTMLElement).textContent!, /YOLO/);

    // Commands must STAY disabled: YOLO changes approval behavior, it is not a
    // permission grant. Stored permissions must not gain allowCommands either.
    // (File edits being forced on is pre-existing YOLO behavior, unchanged here.)
    assert.deepEqual(checks().map((c) => c.checked), [true, false], 'YOLO toggle must not enable command execution the user never opted into');
    const stored = JSON.parse(dom.window.localStorage.getItem('orchestra.workspace.permissions.p') || '{}');
    assert.equal(stored.allowCommands, false);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('YOLO toggle preserves already-granted permissions for admin host sessions', async () => {
  const env = createJsdomEnv({ url: 'http://localhost' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const session = { ...baseSession };
  const { calls, api } = makeFixture(session, true);
  try {
    await act(async () => { root.render(React.createElement(ChatWorkspace, permsProps(api, true))); });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
    const checks = () => [...host.querySelectorAll<HTMLInputElement>('.chat-permissions input')];
    await act(async () => { checks()[0].click(); });
    await act(async () => { checks()[1].click(); });
    assert.deepEqual(checks().map((c) => c.checked), [true, true]);

    await act(async () => { (host.querySelector('.ws-yolo-pill') as HTMLButtonElement).click(); });
    assert.deepEqual(checks().map((c) => c.checked), [true, true], 'explicitly granted permissions must survive the YOLO switch');
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.path === '/workspace/sessions/s1' && c.data?.permissionMode === 'yolo'));
    const stored = JSON.parse(dom.window.localStorage.getItem('orchestra.workspace.permissions.p') || '{}');
    assert.equal(stored.allowEdits, true);
    assert.equal(stored.allowCommands, true);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('non-admin users never see the YOLO toggle (admin-only host YOLO stays enforced in UI)', async () => {
  const env = createJsdomEnv({ url: 'http://localhost' });
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const session = { ...baseSession };
  const { calls, api } = makeFixture(session, false);
  try {
    await act(async () => { root.render(React.createElement(ChatWorkspace, permsProps(api, false))); });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
    assert.equal(host.querySelector('.ws-yolo-pill'), null);
    assert.ok(!calls.some((c) => c.method === 'PATCH' && c.path === '/workspace/sessions/s1'));
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});
