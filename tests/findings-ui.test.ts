import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { mountWithJsdom } from './helpers/jsdom-react.js';
import { ChatWorkspace } from '../src/web/chat-workspace.js';
import type { ChatWorkspaceProps } from '../src/web/workspace/types.js';

test('Proposals inspector drafts a discussion, edits and starts the reviewed change', async () => {
  const session = { id: 's', projectId: 'p', title: 'Chat', mode: 'host', status: 'idle' };
  const f = {
    id: 'f',
    projectId: 'p',
    title: 'Fix',
    summary: 'Flaky tests',
    category: 'test_health',
    severity: 'high',
    status: 'open',
    updated: 'v1',
    feedback: {},
    execution: {},
    action: { type: 'plan_change' },
    evidence: { jobIds: ['job'], files: ['example.ts'], metrics: { failures: 4 } }
  };
  const calls: string[] = [];
  const props: ChatWorkspaceProps = {
    projectId: 'p',
    sessionId: 's',
    initialInspectorTab: 'proposals',
    projects: [{ id: 'p', name: 'Project' }],
    repos: [],
    connections: [],
    canEdit: true,
    isAdmin: false,
    onProject() {},
    onSession() {},
    onOpenChange: (id) => calls.push(id),
    onOpenJob: (id) => calls.push(id),
    api: async (path, method, body) => {
      if (path.endsWith('/connections') || path.endsWith('/memory')) return [];
      if (path === '/workspace/projects/p')
        return { sessions: [session], scopes: [], agents: [], sandbox: { available: false } };
      if (path.includes('/sessions/s?'))
        return { session, turns: [], events: [], next: 0, hasMore: false, approvals: [] };
      if (path.startsWith('/findings?')) return { items: f.status === 'open' ? [{ ...f }] : [] };
      if (method === 'PATCH' && path === '/findings/f') {
        assert.equal(body.expectedUpdated, 'v1');
        Object.assign(f, body, { updated: 'v2' });
        return f;
      }
      if (method === 'POST' && path === '/findings/f/apply') {
        assert.equal(body.expectedUpdated, 'v2');
        f.status = 'accepted';
        return { ...f, execution: { summary: 'Applied', spawnedChangeId: 'change' } };
      }
      return {};
    }
  };
  const ui = await mountWithJsdom(React.createElement(ChatWorkspace, props), { innerWidth: 1400 });
  const click = async (text: string) => {
    const button = [...ui.host.querySelectorAll('#ws-panel-proposals button')].find((b) => b.textContent === text);
    assert.ok(button, text);
    await act(async () => (button as HTMLButtonElement).click());
  };
  try {
    await click('job: job');
    await click('Discuss');
    assert.match(ui.host.querySelector<HTMLTextAreaElement>('.ws-composer-input')!.value, /Discuss proposal f/);
    await click('Edit');
    await act(async () =>
      ui.setControlValue(ui.host.querySelector<HTMLInputElement>('.findings label input')!, 'New title')
    );
    await click('Save edits');
    assert.equal(f.title, 'New title');
    await click('Start Change');
    await click('Open change');
    assert.deepEqual(calls, ['job', 'change']);
  } finally {
    await ui.unmount();
  }
});
