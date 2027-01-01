import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { mountWithJsdom } from './helpers/jsdom-react.js';
import { AutomationsPage } from '../src/web/pages/automations-page.js';
import { WorkspaceContext, type Workspace } from '../src/web/ui.js';

test('Create Observer selects a network model, stages proposals and opens the persistent chat inspector', async () => {
  const original = globalThis.fetch;
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const navigation: unknown[][] = [];
  const value = {
    project: 'p',
    canEdit: true,
    isAdmin: false,
    state: {
      projects: [{ id: 'p', name: 'Project' }],
      connections: [{ id: 'conn', provider: 'openai' }],
      repos: [],
      agents: [],
      workflows: [
        {
          id: 'w',
          projectId: 'p',
          targetType: 'workspace_session',
          name: 'Scout',
          autonomyTier: 'propose',
          trigger: 'manual'
        }
      ]
    },
    run: async (fn: () => Promise<unknown>) => {
      await fn();
      return true;
    },
    notify: () => {},
    go: (...args: unknown[]) => navigation.push(args)
  } as unknown as Workspace;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path.endsWith('/connections')) return Response.json(value.state.connections);
    if (path.endsWith('/models')) return Response.json({ models: [{ id: 'model' }] });
    return Response.json({ workspaceSessionId: 'session', projectId: 'p' });
  }) as typeof fetch;
  try {
    const ui = await mountWithJsdom(
      React.createElement(WorkspaceContext.Provider, { value }, React.createElement(AutomationsPage))
    );
    const click = async (text: string) => {
      const button = [...ui.host.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
      assert.ok(button, text);
      await act(async () => button.click());
    };
    try {
      await click('Create Observer');
      const preset = calls.find((c) => c.path === '/api/workflows')?.body;
      assert.ok(preset);
      assert.equal(preset.projectId, 'p');
      assert.equal(preset.targetType, 'workspace_session');
      assert.equal(preset.autonomyTier, 'propose');
      assert.equal(preset.onlyWhenActive, true);
      assert.equal(preset.intervalMinutes, 360);
      assert.equal(preset.model, 'model');
      await click('Run Now');
      assert.equal(calls.at(-1)?.path, '/api/workflows/w/run');
      await click('Open Observer Chat');
      assert.deepEqual(navigation, [['chat', 'session', { project: 'p', inspector: 'proposals' }]]);
    } finally {
      await ui.unmount();
    }
  } finally {
    globalThis.fetch = original;
  }
});
