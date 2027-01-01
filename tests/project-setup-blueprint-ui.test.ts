import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { mountWithJsdom, installFakeIntervals } from './helpers/jsdom-react.js';
import { ChatWorkspace } from '../src/web/chat-workspace.js';
import { SetupBlueprintPanel } from '../src/web/workspace/SetupBlueprintPanel.js';
import { emitInvalidate, GLOBAL_WORKSPACE_PROJECT_ID } from '../src/web/lib.js';
import type { ChatWorkspaceProps } from '../src/web/workspace/types.js';
import type { ProjectSetupResponse, SetupVerificationResult } from '../src/shared/project-setup.js';
import {
  buildFollowUpPrompt, buildVerificationFixPrompt, countApplicablePending, mergeRepoDraft, normalizeEvidence
} from '../src/web/workspace/setup-blueprint-helpers.js';

const failure: SetupVerificationResult = {
  runId: 'v', repoId: 'app', kind: 'test', status: 'failed', command: 'bun check', image: 'bun:1',
  branch: 'main', port: 4000, timeoutSeconds: 30, startedAt: '', output: 'Missing module', exitCode: 1
};
function fixture(): ProjectSetupResponse {
  return {
    setup: {
      id: 'p', projectId: 'p', verifications: {},
      repos: { app: { repoId: 'app', status: 'proposed', image: 'bun:1', testCommand: 'bun test',
        evidence: { testCommand: [{ path: 'package.json', line: 2, endLine: 4, note: 'scripts' }] } } },
      knowledge: Object.fromEntries(['a.md', 'b.md', 'c.md'].map(path => [path, { path, status: 'proposed',
        content: '**Guidelines**', evidence: [{ path: 'README.md', line: 5 }] }])),
      externalDeployments: { site: { id: 'site', repoId: 'app', status: 'proposed', name: 'Site', prompt: 'Deploy', reason: 'Public' } },
      followUps: [{ id: 'next', repoId: 'app', title: 'Improve tests', description: 'Add coverage' }]
    },
    repos: [{ id: 'app', name: 'Web', status: 'ready', port: 4000 }, { id: 'lib', name: 'Lib', status: 'ready' }],
    externalDeployments: [], deployments: [], knowledge: { files: [], revision: 'r0', hasKnowledge: false },
    readiness: { configuredRepos: 0, totalRepos: 2, pendingProposalsCount: 5, hasKnowledge: false,
      needsSetup: true, unconfiguredRepoIds: ['app','lib'] }
  };
}

test('setup helpers merge active proposals, normalize evidence and bound fix prompts', () => {
  const { setup, repos } = fixture();
  assert.equal(normalizeEvidence(setup.repos.app.evidence)[0].label, 'package.json:2-4');
  assert.equal(normalizeEvidence(setup.knowledge['a.md'].evidence)[0].label, 'README.md:5');
  assert.equal(mergeRepoDraft(repos[0], setup.repos.app).testCommand, 'bun test');
  assert.equal(mergeRepoDraft(repos[0], { ...setup.repos.app, status: 'dismissed' }).testCommand, '');
  assert.equal(countApplicablePending(setup, { isAdmin: true, canEdit: true }), 4);
  assert.equal(countApplicablePending(setup, { isAdmin: false, canEdit: true }), 3);
  const prompt = buildVerificationFixPrompt('Web', { ...failure, output: 'omit' + 'x'.repeat(4000) + 'tail' });
  assert.ok(!prompt.includes('omit') && prompt.endsWith('tail') && prompt.includes('propose_project_setup'));
  assert.match(buildFollowUpPrompt(setup.followUps[0], 'Web'), /Web.*Improve tests/);
});

async function mount(overrides: Partial<ChatWorkspaceProps> = {}, scope = 'project', width = 1400) {
  const data = fixture();
  const calls: { path: string; method: string; body: any }[] = [];
  const opened: string[] = [];
  const projectId = overrides.projectId || 'p';
  const session = { id: 's', projectId, title: 'Chat', mode: 'host', agentName: 'Ada', status: 'idle', conversationScope: scope };
  let revision = 0;
  const api = async (path: string, method = 'GET', body?: any) => {
    calls.push({ path, method, body });
    if (path.endsWith('/connections') || path.endsWith('/memory')) return [];
    if (path === `/workspace/projects/${projectId}`) return { sessions: [session], scopes: [], agents: [], sandbox: { available: false } };
    if (path.includes('/sessions/s?')) return { session, turns: [], events: [], next: 0, hasMore: false, approvals: [] };
    if (path === '/projects/p/setup') return structuredClone(data);
    if (path.endsWith('/dismiss')) data.setup.repos[body.key].status = body.dismissed ? 'dismissed' : 'proposed';
    if (path.endsWith('/apply-repo')) data.setup.repos.app.status = 'applied';
    if (path.endsWith('/verify')) {
      const result = body.kind === 'test' ? { ...failure, ...body } :
        { ...failure, ...body, status: 'passed', httpStatus: 200, exitCode: undefined, output: 'Ready' };
      return data.setup.verifications['app:' + body.kind] = result;
    }
    if (path.endsWith('/apply-knowledge')) {
      data.setup.knowledge[body.path].status = 'applied';
      data.knowledge.revision = `r${++revision}`;
      return { revision: data.knowledge.revision };
    }
    if (path.endsWith('/start-external')) Object.assign(data.setup.externalDeployments.site, { status: 'started', deploymentId: 'd' });
    return {};
  };
  const props: ChatWorkspaceProps = {
    api, projectId, sessionId: 's', initialInspectorTab: 'setup', projects: [{ id: projectId, name: 'Project' }],
    repos: [], connections: [{ id: 'c', name: 'Provider', status: 'connected', models: [{ id: 'model' }] }],
    canEdit: true, isAdmin: true, onProject() {}, onSession() {}, onOpenExternalDeployment: id => opened.push(id), ...overrides
  };
  const ctx = await mountWithJsdom(React.createElement(ChatWorkspace, props), { innerWidth: width });
  const find = (text: string) => [...ctx.host.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
  const click = async (text: string) => {
    const button = find(text);
    assert.ok(button, `missing ${text}`);
    await act(async () => button.click());
  };
  const edit = async (selector: string, value: string) => {
    const control = ctx.host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    assert.ok(control, selector);
    await act(async () => ctx.setControlValue(control, value));
  };
  const composer = () => ctx.host.querySelector<HTMLTextAreaElement>('.ws-composer-input')?.value;
  return { ...ctx, click, edit, composer, find, data, opened, calls, props };
}

test('inspector opens once from route or desktop setup scope; normal/mobile sessions stay closed and global hides Setup', async () => {
  for (const scope of ['route', 'setup', 'project', 'global', 'mobile']) {
    const ui = await mount({ initialInspectorTab: scope === 'route' || scope === 'global' ? 'setup' : undefined,
      projectId: scope === 'global' ? GLOBAL_WORKSPACE_PROJECT_ID : 'p' }, scope === 'mobile' ? 'setup' : scope, scope === 'mobile' ? 390 : 1400);
    try {
      if (scope === 'route' || scope === 'setup') {
        assert.ok(ui.host.querySelector('.ws-inspector-setup #ws-panel-setup'));
        await act(async () => ui.host.querySelector<HTMLButtonElement>('[aria-label="Close inspector"]')!.click());
        await ui.rerender(React.createElement(ChatWorkspace, ui.props));
        assert.ok(!ui.host.querySelector('#ws-panel-setup'));
      } else {
        assert.ok(!ui.host.querySelector('.ws-inspector'));
        const toggle = ui.host.querySelector<HTMLButtonElement>('[aria-label="Show inspector"]');
        assert.ok(toggle, 'missing Show inspector toggle');
        await act(async () => toggle.click());
        assert.ok(ui.host.querySelector('#ws-panel-memory'));
        assert.equal(!!ui.host.querySelector('#ws-tab-setup'), scope !== 'global');
        assert.ok(!ui.calls.some(c => c.path.endsWith('/setup')));
      }
    } finally { await ui.unmount(); }
  }
});

test('field and knowledge evidence toggle; dismiss, restore, apply draft overrides and patch unproposed repo', async () => {
  const ui = await mount();
  try {
    const why = [...ui.host.querySelectorAll<HTMLButtonElement>('.ws-setup-evidence button')];
    for (const [i, label] of ['package.json:2-4', 'README.md:5'].entries()) {
      await act(async () => why[i].click());
      assert.equal(why[i].getAttribute('aria-expanded'), 'true');
      assert.ok(ui.host.textContent?.includes(label));
      await act(async () => why[i].click());
      assert.ok(!ui.host.textContent?.includes(label));
    }
    await ui.click('Dismiss');
    await ui.click('Restore proposal');
    assert.deepEqual(ui.calls.filter(c => c.path.endsWith('/dismiss')).map(c => c.body.dismissed), [true, false]);
    await ui.edit('.ws-setup-card input[value="bun test"]', 'bun check');
    await ui.click('Refresh');
    await ui.click('Apply settings');
    assert.equal(ui.calls.find(c => c.path.endsWith('/apply-repo'))?.body.overrides.testCommand, 'bun check');
    await ui.edit('.ws-setup-card:nth-of-type(2) input', 'develop');
    await ui.click('Save settings');
    assert.equal(ui.calls.find(c => c.path === '/repos/lib' && c.method === 'PATCH')?.body.base, 'develop');
  } finally { await ui.unmount(); }
});

test('verify current draft and draft a fix in mobile chat without sending', async () => {
  const ui = await mount({}, 'project', 390);
  try {
    await ui.edit('.ws-setup-card input[value="bun test"]', 'bun check');
    await ui.click('Test in container');
    assert.deepEqual(ui.calls.find(c => c.path === '/projects/p/setup/verify')?.body,
      { repoId: 'app', kind: 'test', image: 'bun:1', branch: 'main', command: 'bun check', port: 4000 });
    assert.equal(ui.host.querySelector('.ws-setup-result pre')?.textContent, 'Missing module');
    await ui.click('Ask assistant to fix');
    assert.equal(ui.composer(), buildVerificationFixPrompt('Web', failure));
    assert.ok(!ui.host.querySelector('#ws-panel-setup'));
  } finally { await ui.unmount(); }
});

test('knowledge edit, preview, save and bulk apply chain revisions without onboarding', async () => {
  const ui = await mount();
  try {
    await ui.click('Edit');
    await ui.edit('textarea[aria-label="a.md"]', '**Edited**');
    await ui.click('Preview');
    assert.ok(ui.host.textContent?.includes('Edited'));
    await ui.click('Save to project knowledge');
    await ui.click('Apply all (3)');
    const writes = ui.calls.filter(c => c.path.endsWith('/apply-knowledge'));
    assert.equal(writes[0].body.content, '**Edited**');
    assert.deepEqual(writes.map(c => c.body.expectedRevision), ['r0', 'r1', 'r2']);
    assert.ok(!ui.calls.some(c => c.path.endsWith('/start-external')));
  } finally { await ui.unmount(); }
});

test('external onboarding, opening deployment and drafting a follow-up', async () => {
  const ui = await mount();
  try {
    await ui.edit('.ws-setup-card textarea', 'Deploy site');
    await ui.click('Start onboarding');
    assert.deepEqual(ui.calls.find(c => c.path.endsWith('/start-external'))?.body,
      { suggestionId: 'site', name: 'Site', prompt: 'Deploy site' });
    await ui.click('Open external deployment');
    assert.deepEqual(ui.opened, ['d']);
    await ui.click('Create change request');
    assert.match(ui.composer()!, /Web.*Improve tests/);
  } finally { await ui.unmount(); }
});

test('writer can only apply knowledge; viewer cannot mutate or draft', async () => {
  for (const canEdit of [true, false]) {
    const ui = await mount({ isAdmin: false, canEdit });
    try {
      assert.ok(ui.find('Test in container')?.disabled && ui.find('Test preview')?.disabled);
      assert.ok(!ui.find('Apply settings') && !ui.find('Start onboarding'));
      assert.equal(!!ui.find('Save to project knowledge'), canEdit);
      assert.equal(!!ui.find('Create change request'), canEdit);
      if (canEdit) await ui.click('Apply all (3)');
      assert.equal(ui.calls.filter(c => c.method === 'POST').length, canEdit ? 3 : 0);
    } finally { await ui.unmount(); }
  }
});

test('invalidation starts verification polling and a settled result stops it', async () => {
  const intervals = installFakeIntervals();
  const ui = await mount();
  try {
    const reads = () => ui.calls.filter(c => c.path.endsWith('/setup')).length;
    ui.data.setup.verifications['app:test'] = { ...failure, status: 'running' };
    await act(async () => emitInvalidate({ kinds: ['projectSetups'] }));
    const before = reads();
    ui.data.setup.verifications['app:test'] = { ...failure, status: 'passed', exitCode: 0 };
    await act(async () => intervals.tick(3000));
    assert.equal(reads(), before + 1);
    assert.ok(ui.find('Show output'));
    await act(async () => intervals.tick(3000));
    assert.equal(reads(), before + 1);
  } finally { await ui.unmount(); intervals.restore(); }
});

test('preview checks the draft but launch uses only a saved preview command', async () => {
  const ui = await mount();
  try {
    ui.data.repos[0].previewCommand = 'bun dev';
    await ui.click('Refresh');
    await ui.edit('input[value="bun dev"]', 'bun preview');
    await ui.edit('input[type="number"]', '3000');
    await ui.click('Test preview');
    assert.deepEqual(ui.calls.find(c => c.path.endsWith('/verify'))?.body,
      { repoId: 'app', kind: 'preview', command: 'bun preview', branch: 'main', image: 'bun:1', port: 3000 });
    assert.match(ui.host.textContent!, /Passed · HTTP 200/);
    await ui.click('Show output');
    assert.equal(ui.host.querySelector('.ws-setup-result pre')?.textContent, 'Ready');
    await ui.click('Launch preview');
    assert.deepEqual(ui.calls.find(c => c.path === '/deployments')?.body, { repoId: 'app' });
  } finally { await ui.unmount(); }
});

test('a settling turn reloads setup and rejects a slower stale snapshot', async () => {
  const requests: ((data: ProjectSetupResponse) => void)[] = [];
  const api = () => new Promise<ProjectSetupResponse>(resolve => requests.push(resolve));
  const counts: number[] = [];
  const onPendingCountChange = (count: number) => counts.push(count);
  const render = (status: string) => React.createElement(SetupBlueprintPanel, {
    projectId: 'p', api, canEdit: false, onPendingCountChange, turns: [{ id: 't', status }]
  });
  const ui = await mountWithJsdom(render('running'));
  try {
    await ui.rerender(render('completed'));
    assert.equal(requests.length, 2);
    const latest = fixture();
    latest.setup.summary = 'New recommendations';
    await act(async () => requests[1](latest));
    await act(async () => requests[0](fixture()));
    assert.ok(ui.host.textContent?.includes('New recommendations'));
    assert.deepEqual(counts, [5]);
  } finally { await ui.unmount(); }
});
