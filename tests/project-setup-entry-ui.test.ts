import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';
import { deriveProjectNameFromRepo, deriveRepoNameFromSource, resolveSetupConnectionAndModel } from '../src/web/project-setup-client.js';
import { consumePendingQuickPrompt } from '../src/web/activity.js';

test('setup names handle HTTPS, SCP SSH and local directories', () => {
  assert.equal(deriveRepoNameFromSource('https://github.com/acme/shop-frontend.git'), 'shop-frontend');
  assert.equal(deriveRepoNameFromSource('git@github.com:acme/api.git'), 'api');
  assert.equal(deriveRepoNameFromSource('/home/dev/my-app/'), 'my-app');
  assert.equal(deriveProjectNameFromRepo('shop-frontend'), 'Shop Frontend');
});

test('selection prefers a dispatchable provider, then stored agy; missing models and failures are optional', async () => {
  const env = createJsdomEnv();
  try {
    localStorage.setItem('orchestra.workspace.model.p', JSON.stringify({ connectionId: 'a', model: 'second', thinkingLevel: 'high' }));
    const connections = [{ id: 'a', provider: 'agy' }, { id: 'b', provider: 'openai' }];
    const api = async (path: string) => path.endsWith('connections') ? connections.map(({ id }) => ({ id })) :
      { models: path.endsWith('/a/models') ? [{ id: 'first' }, { id: 'second' }] : [{ id: 'other' }] };
    assert.deepEqual(await resolveSetupConnectionAndModel(api, 'p', connections), { connectionId: 'b', model: 'other', thinkingLevel: 'high' });
    connections.pop();
    assert.deepEqual(await resolveSetupConnectionAndModel(api, 'p', connections), { connectionId: 'a', model: 'second', thinkingLevel: 'high' });
    assert.deepEqual(await resolveSetupConnectionAndModel(async () => [], 'p'), {});
    assert.deepEqual(await resolveSetupConnectionAndModel(async () => { throw Error('offline'); }, 'p'), {});
  } finally { env.close(); }
});

async function fixture(failRepo = false) {
  const projects: any[] = [], repos: any[] = [], starts: any[] = [], navigation: unknown[][] = [], events: string[] = [];
  const project = { id: 'p', name: 'Existing' };
  const env = createJsdomEnv({ globals: { fetch: async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (url === '/api/projects') { projects.push(body); return Response.json({ ...body, id: 'p' }); }
    if (url === '/api/repos') {
      repos.push(body);
      if (failRepo && repos.length === 2) return Response.json({ error: 'Clone failed' }, { status: 400 });
      return Response.json({ id: 'r' + repos.length });
    }
    if (url === '/api/projects/p/setup/start') {
      starts.push(body);
      return Response.json({ session: { id: 's' }, dispatched: false, kickoffPrompt: 'Draft kickoff' });
    }
    if (url === '/api/projects/p/setup') return Response.json({ setup: { activeSessionId: 's' },
      readiness: { needsSetup: true, totalRepos: 0, configuredRepos: 0, pendingProposalsCount: 2, hasKnowledge: false } });
    return Response.json(url.endsWith('/connections') ? [] : {});
  } } });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { ProjectModal } = await import('../src/web/pages/modals-repo.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');
  const { SearchCommandModal } = await import('../src/web/pages/modals-search.js');
  const { host } = env;
  const root = createRoot(host);
  const record = (...args: unknown[]) => { navigation.push(args); };
  const render = async (page: 'new' | 'existing' | 'hub' | 'palette', isAdmin = true) => {
    const value = {
      project: 'p', me: { id: 'u' }, isAdmin, canEdit: isAdmin, go: record,
      state: { projects: [project], jobs: [], repos: [], changes: [], deployments: [], workflows: [], connections: [] },
      setProject: (id: string) => events.push(id), refresh: async () => { events.push('refresh'); },
      notify: () => {}, modal: () => {}, close: () => {}, catalog: []
    };
    await act(async () => root.render(React.createElement(WorkspaceContext.Provider, { value: value as any },
      page === 'palette' ? React.createElement(SearchCommandModal, {
        onNewProject: () => { events.push('new'); }, onClose: () => { events.push('close'); },
        onNewSession: record, onNewAgent: record, onNewWorkflow: record, onNewDeployment: record, onNewRepo: record
      }) :
      page === 'hub' ? React.createElement(ProjectWorkspace, { onOpenChat: record, onNewRepo: () => {} }) :
        React.createElement(ProjectModal, { key: page, project: page === 'existing' ? project : undefined, onClose: () => events.push('close') })
    )));
  };
  const click = async (label: string, index = 0) => {
    const button = [...host.querySelectorAll('button')].filter(el => el.textContent?.trim() === label || el.ariaLabel === label)[index];
    assert.ok(button, `Missing button ${label}: ${host.textContent}`);
    await act(async () => button.click());
  };
  const field = (label: string, index = 0) => {
    const el = [...host.querySelectorAll('label')].filter(el => el.textContent === label)[index];
    assert.ok(el, label);
    return el.querySelector('input,textarea') as HTMLInputElement;
  };
  const type = async (label: string, text: string, index = 0) => {
    await act(async () => env.setControlValue(field(label, index), text));
  };
  const multi = async () => {
    await render('new');
    await type('Local path or Git URL', 'git@github.com:acme/shop-frontend.git');
    assert.equal(field('Repository name').value, 'shop-frontend');
    assert.equal(field('Project name').value, 'Shop Frontend');
    await click('Add repository');
    await click('Create', 1);
    await type('Repository name', 'Service API', 1);
    assert.equal(field('Local directory').value, '~/dev/service-api');
    await type('Anything specific Orchestra should know?', 'Run tests');
    await click('Create & analyze');
  };
  const close = async () => {
    consumePendingQuickPrompt('s');
    await act(async () => root.unmount());
    env.close();
  };
  return { render, host, click, type, multi, close, projects, repos, starts, events, navigation };
}

test('new project defaults to guided with manual create available', async () => {
  const ui = await fixture();
  try {
    await ui.render('new');
    assert.equal(ui.host.querySelector('[aria-checked=true]')?.textContent, 'Guided setup');
    await ui.click('Quick manual');
    await ui.type('Project name', 'Manual');
    await ui.type('Description', 'Notes');
    await ui.click('Create project');
    assert.deepEqual(ui.projects, [{ name: 'Manual', description: 'Notes' }]);
    assert.deepEqual(ui.navigation, [['home']]);
    assert.equal(ui.starts.length, 0);
  } finally { await ui.close(); }
});

test('guided imports run in order, keep the draft and navigate to setup', async () => {
  const ui = await fixture();
  try {
    await ui.multi();
    assert.deepEqual(ui.projects, [{ name: 'Shop Frontend' }]);
    assert.deepEqual(ui.repos, [
      { projectId: 'p', name: 'shop-frontend', source: 'git@github.com:acme/shop-frontend.git', createLocal: false },
      { projectId: 'p', name: 'Service API', source: '~/dev/service-api', createLocal: true }
    ]);
    assert.deepEqual(ui.starts, [{ goal: 'Run tests' }]);
    assert.equal(consumePendingQuickPrompt('s'), 'Draft kickoff');
    assert.deepEqual(ui.navigation, [['chat', 's', { project: 'p', inspector: 'setup' }]]);
    assert.deepEqual(ui.events, ['refresh', 'p', 'close']);
  } finally { await ui.close(); }
});

for (const action of ['Retry failed', 'Continue to setup assistant', 'Cancel']) {
  test(`partial imports: ${action} never duplicates a project`, async () => {
    const ui = await fixture(true);
    try {
      await ui.multi();
      assert.match(ui.host.textContent!, /Clone failed/);
      assert.equal(ui.starts.length, 0);
      await ui.click('Quick manual');
      await ui.type('Local directory', '~/dev/corrected');
      await ui.click(action);
      assert.equal(ui.projects.length, 1);
      assert.equal(ui.repos.length, action === 'Retry failed' ? 3 : 2);
      if (action === 'Retry failed') assert.deepEqual(ui.repos[2], { ...ui.repos[1], source: '~/dev/corrected' });
      assert.equal(ui.starts.length, action === 'Cancel' ? 0 : 1);
      assert.deepEqual(ui.events, ['refresh', 'p', 'close']);
    } finally { await ui.close(); }
  });
}

test('zero-repo project and existing project settings both launch setup; settings hides action for non-admin', async () => {
  const ui = await fixture();
  try {
    await ui.render('new');
    await ui.type('Project name', 'No code');
    await ui.click('Create & start setup');
    await ui.render('existing');
    await ui.click('Setup assistant');
    assert.equal(ui.projects.length, 1);
    assert.equal(ui.repos.length, 0);
    assert.equal(ui.starts.length, 2);
    assert.deepEqual(ui.navigation[1], ['chat', 's', { project: 'p', inspector: 'setup' }]);
    await ui.render('existing', false);
    assert.doesNotMatch(ui.host.textContent!, /Setup assistant/);
  } finally { await ui.close(); }
});

test('hub setup controls are admin-only and banner dismissal is scoped to project', async () => {
  const ui = await fixture();
  try {
    await ui.render('hub', false);
    assert.doesNotMatch(ui.host.textContent!, /Setup assistant|Setup readiness/);
    await ui.render('hub');
    assert.match(ui.host.querySelector('.pw-setup-banner')!.textContent!, /Resume setupConnect repo/);
    assert.equal(ui.host.querySelector('.pw-editor-actions .setup-chip')?.textContent, '2');
    await ui.click('Setup assistant2');
    assert.deepEqual(ui.navigation, [['s', 'p', { inspector: 'setup' }]]);
    await ui.click('Dismiss setup banner');
    assert.equal(ui.host.querySelector('.pw-setup-banner'), null);
    assert.equal(sessionStorage.getItem('orchestra.setupBannerDismissed.p'), '1');
  } finally { await ui.close(); }
});

test('palette offers both setup commands only to admins', async () => {
  const ui = await fixture();
  try {
    await ui.render('palette', false);
    assert.doesNotMatch(ui.host.textContent!, /Guided setup|Open setup assistant/);
    await ui.render('palette');
    await ui.click('New project (Guided setup)');
    assert.deepEqual(ui.events, ['close', 'new']);
    await ui.click('Open setup assistant');
    assert.deepEqual(ui.navigation, [['chat', 's', { project: 'p', inspector: 'setup' }]]);
  } finally { await ui.close(); }
});
