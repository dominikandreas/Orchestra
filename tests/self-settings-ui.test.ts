import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act, useState } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';

function makeWorkspaceValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'admin-1', name: 'Admin', role: 'owner' },
    state: {
      projects: [{ id: 'p-self', name: 'Orchestra' }],
      repos: [],
      jobs: [],
      changes: [],
      connections: [
        {
          id: 'conn-1',
          name: 'Anthropic',
          provider: 'anthropic',
          status: 'connected',
          ownerId: 'admin-1',
          shared: true,
          models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true }]
        }
      ]
    },
    catalog: [
      {
        id: 'anthropic',
        name: 'Anthropic',
        models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true }]
      }
    ],
    refresh: async () => {},
    project: 'all',
    setProject: () => {},
    go: () => {},
    notify: () => {},
    modal: () => {},
    close: () => {},
    run: async (fn: () => Promise<any>) => {
      await fn();
      return true;
    },
    isAdmin: true,
    canEdit: true,
    theme: 'dark',
    setTheme: () => {},
    ...overrides
  };
}

test('SystemSettingsPanel shows unregistered setup CTA and registers Orchestra repo', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=system' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SystemSettingsPanel } = await import('../src/web/self-workflow.js');

  const calls: Array<{ path: string; method: string; data: any }> = [];
  let registered = false;
  const apiFn = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/self/register' && method === 'POST') {
      registered = true;
      return { id: 'repo-self', self: true };
    }
    if (path === '/self?view=summary') {
      return {
        repo: registered ? { id: 'repo-self', self: true, base: 'main' } : null,
        deployments: [],
        runningSha: '1111111111111111111111111111111111111111',
        sources: { installation: { path: '/srv/orchestra', sha: '1111111111111111111111111111111111111111', dirty: '' } }
      };
    }
    if (path === '/self/automation') return { settings: { enabled: false }, runs: [] };
    if (path === '/pipeline-stage-defaults') return { stages: {}, order: [] };
    return {};
  };

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(SystemSettingsPanel, { apiFn, onTriggerReload: () => {}, reloading: false })
        )
      );
    });

    assert.match(host.textContent!, /Self-repo not registered/);
    const regBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Register Orchestra repo')
    );
    assert.ok(regBtn);

    await act(async () => {
      regBtn!.click();
    });

    assert.ok(calls.some((c) => c.path === '/self/register' && c.method === 'POST'));
    assert.match(host.textContent!, /Self-repo registered/);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('SystemSettingsPanel renders source topology, release filters, lazy logs, Confirm modals, and automation retry', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=system' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SystemSettingsPanel } = await import('../src/web/self-workflow.js');

  const shaRun = 'aaaaaaa111111111111111111111111111111111';
  const shaSel = 'bbbbbbb222222222222222222222222222222222';
  const shaManaged = 'ccccccc333333333333333333333333333333333';
  const shaPrev = 'ddddddd444444444444444444444444444444444';

  const calls: Array<{ path: string; method: string; data: any }> = [];
  const navigated: Array<{ page: string; id?: string | null }> = [];
  const notices: string[] = [];

  const apiFn = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/self?view=summary') {
      return {
        repo: { id: 'repo-self', self: true, base: 'main' },
        runningSha: shaRun,
        selection: {
          deploymentId: 'rel-sel',
          sha: shaSel,
          previous: '/srv/releases/prev',
          previousSha: shaPrev
        },
        sources: {
          managed: { path: '/data/repos/self', sha: shaManaged, diverged: [] },
          mirror: { path: '/data/self-source', sha: shaManaged, dirty: '' },
          installation: { path: '/srv/orchestra', sha: shaRun, dirty: ' M package.json' }
        },
        deployments: [
          {
            id: 'rel-old-fail',
            sha: 'eeeeeee555555555555555555555555555555555',
            status: 'failed',
            created: '2026-11-20T10:00:00Z',
            error: 'Tests exited 1',
            hasLog: true
          },
          {
            id: 'rel-ready',
            sha: shaSel,
            changeId: 'cr-1',
            status: 'ready',
            health: 'passed',
            artifactDigest: 'digest1234567890abcdef',
            created: '2026-11-20T12:00:00Z',
            verifiedAt: '2026-11-20T12:05:00Z',
            hasLog: true
          }
        ]
      };
    }
    if (path === '/self/automation') {
      return {
        settings: { enabled: false },
        runs: [
          {
            id: 'run-blocked',
            changeId: 'cr-1',
            sha: shaSel,
            status: 'blocked',
            attempt: 1,
            error: 'Dirty installation checkout',
            created: '2026-11-20T12:01:00Z'
          }
        ]
      };
    }
    if (path === '/self/releases/rel-ready/log') {
      return { id: 'rel-ready', log: 'ALL TESTS PASSED IN DOCKER', error: '' };
    }
    if (path === '/pipeline-stage-defaults') return { stages: {}, order: [] };
    return { ok: true };
  };

  function Harness() {
    const [modalNode, setModalNode] = useState<React.ReactNode>(null);
    const val = makeWorkspaceValue({
      go: (page: string, id?: string | null) => navigated.push({ page, id }),
      notify: (msg: string) => notices.push(msg),
      modal: (node: React.ReactNode) => setModalNode(node),
      close: () => setModalNode(null),
      state: {
        ...makeWorkspaceValue().state,
        jobs: [{ id: 'j-1', status: 'running' }],
        changes: [
          {
            id: 'cr-1',
            repoId: 'repo-self',
            title: 'Polish settings UI',
            status: 'merged',
            mergedSha: shaSel,
            created: '2026-11-20T11:50:00Z'
          }
        ]
      }
    });
    return React.createElement(
      WorkspaceContext.Provider,
      { value: val },
      React.createElement(SystemSettingsPanel, { apiFn, onTriggerReload: () => {}, reloading: false }),
      modalNode
    );
  }

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    // Pending restart banner & active jobs banner
    assert.match(host.textContent!, /selected for the next boot, while/);
    assert.match(host.textContent!, /1 active job is running/);
    // Dirty installation indicator
    assert.match(host.textContent!, /Dirty/);
    assert.match(host.textContent!, /View uncommitted local files/);
    // Alignment tags
    assert.match(host.textContent!, /In sync/);
    assert.match(host.textContent!, /Behind managed/);

    // Release order: newest first (rel-ready / Polish settings UI before rel-old-fail)
    const releaseText = host.querySelector('.sys-release-list')!.textContent!;
    assert.ok(releaseText.indexOf('Polish settings UI') < releaseText.indexOf('Tests exited 1'));

    // Filter releases to Failed only
    const failedFilterBtn = [...host.querySelectorAll('[role="radio"]')].find((b) =>
      b.textContent?.includes('Failed')
    ) as HTMLButtonElement;
    await act(async () => {
      failedFilterBtn.click();
    });
    assert.doesNotMatch(host.querySelector('.sys-release-list')!.textContent!, /Polish settings UI/);
    assert.match(host.querySelector('.sys-release-list')!.textContent!, /Tests exited 1/);

    // Switch back to All
    const allFilterBtn = [...host.querySelectorAll('[role="radio"]')].find((b) =>
      b.textContent?.includes('All')
    ) as HTMLButtonElement;
    await act(async () => {
      allFilterBtn.click();
    });

    // Lazy load build log and deduplicate repeated toggles
    const buildOutputBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Build output')
    ) as HTMLButtonElement;
    await act(async () => {
      buildOutputBtn.click();
    });
    assert.match(host.textContent!, /ALL TESTS PASSED IN DOCKER/);
    const hideOutputBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Hide output')
    ) as HTMLButtonElement;
    await act(async () => { hideOutputBtn.click(); });
    await act(async () => {
      ([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Build output')) as HTMLButtonElement).click();
    });
    assert.equal(calls.filter((c) => c.path === '/self/releases/rel-ready/log').length, 1);

    // Build managed main
    const buildManagedBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Build & test managed main')
    ) as HTMLButtonElement;
    await act(async () => {
      buildManagedBtn.click();
    });
    assert.deepEqual(
      calls.find((c) => c.path === '/self/build-revision')?.data,
      { sha: shaManaged }
    );

    // Build from merged CR
    const crSelect = host.querySelector('[aria-label="Merged change request"]') as HTMLSelectElement;
    await act(async () => {
      crSelect.value = 'cr-1';
      crSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    const buildCrBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent === 'Build release'
    ) as HTMLButtonElement;
    await act(async () => {
      buildCrBtn.click();
    });
    assert.deepEqual(
      calls.find((c) => c.path === '/self/build')?.data,
      { changeId: 'cr-1' }
    );

    // Toggle post-merge automation switch
    const autoSwitch = host.querySelector('[role="switch"]') as HTMLButtonElement;
    await act(async () => {
      autoSwitch.click();
    });
    assert.deepEqual(
      calls.find((c) => c.path === '/self/automation' && c.method === 'PUT')?.data,
      { enabled: true }
    );

    // Retry blocked automation run
    const retryBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Retry after resolving blocker')
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    assert.ok(calls.some((c) => c.path === '/self/automation/run-blocked/retry' && c.method === 'POST'));

    // Approve activation opens Confirm modal, then calls /self/activate
    const activateBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Approve activation')
    ) as HTMLButtonElement;
    await act(async () => {
      activateBtn.click();
    });
    const dialog = host.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.match(dialog!.textContent!, /Approve release activation/);
    const confirmActivateBtn = [...dialog!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Activate & restart')
    ) as HTMLButtonElement;
    await act(async () => {
      confirmActivateBtn.click();
    });
    assert.deepEqual(
      calls.find((c) => c.path === '/self/activate')?.data,
      { id: 'rel-ready' }
    );

    // Approve rollback opens Confirm modal, then calls /self/rollback
    const rollbackBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Approve rollback')
    ) as HTMLButtonElement;
    await act(async () => {
      rollbackBtn.click();
    });
    const rbDialog = host.querySelector('[role="dialog"]');
    assert.ok(rbDialog);
    assert.match(rbDialog!.textContent!, /ddddddd/);
    const confirmRbBtn = [...rbDialog!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Roll back & restart')
    ) as HTMLButtonElement;
    await act(async () => {
      confirmRbBtn.click();
    });
    assert.ok(calls.some((c) => c.path === '/self/rollback' && c.method === 'POST'));
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('PipelineDefaults configures model and thinking effort per stage, tracks dirty state, and supports reset', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=system' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { PipelineDefaults } = await import('../src/web/self-workflow.js');

  const savedPayloads: any[] = [];
  const apiFn = async (path: string, method = 'GET', data?: any) => {
    if (path === '/pipeline-stage-defaults' && method === 'GET') {
      return {
        stages: {
          review: { connectionId: 'missing-conn', model: 'legacy-model', thinkingLevel: 'high' }
        },
        order: ['design', 'research', 'implement', 'review', 'test', 'address']
      };
    }
    if (path === '/pipeline-stage-defaults' && method === 'PUT') {
      savedPayloads.push(data);
      return { stages: data.stages };
    }
    return {};
  };

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(PipelineDefaults, { apiFn })
        )
      );
    });

    // Canonical PIPELINE_STAGES order: research, design, implement, test, review, address
    assert.deepEqual(
      [...host.querySelectorAll('[data-stage]')].map((el) => el.getAttribute('data-stage')),
      ['research', 'design', 'implement', 'test', 'review', 'address']
    );

    // Unavailable explicit model is flagged cleanly
    assert.match(host.textContent!, /Unavailable: legacy-model/);
    assert.match(host.textContent!, /1 customized · 5 inheriting/);

    const saveBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Save stage defaults')
    ) as HTMLButtonElement;
    assert.equal(saveBtn.disabled, true);

    // Set Implement stage model and thinking effort
    const implModel = host.querySelector('[aria-label="Implement model"]') as HTMLSelectElement;
    const implEffort = host.querySelector('[aria-label="Implement thinking effort"]') as HTMLSelectElement;
    await act(async () => {
      implModel.value = JSON.stringify(['conn-1', 'claude-sonnet-4']);
      implModel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      implEffort.value = 'xhigh';
      implEffort.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });

    assert.match(host.textContent!, /Unsaved changes/);
    assert.equal(saveBtn.disabled, false);

    await act(async () => {
      saveBtn.click();
    });

    assert.equal(savedPayloads.length, 1);
    assert.deepEqual(savedPayloads[0].stages.implement, {
      connectionId: 'conn-1',
      model: 'claude-sonnet-4',
      thinkingLevel: 'xhigh'
    });

    // Reset all to inherit
    const resetBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Reset all to inherit')
    ) as HTMLButtonElement;
    await act(async () => {
      resetBtn.click();
    });
    assert.match(host.textContent!, /0 customized · 6 inheriting/);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('SettingsPage opens System tab via query param and renders SystemSettingsPanel for admins', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=system' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SettingsPage } = await import('../src/web/pages.js');

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    const json = (data: any) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    if (url.includes('/api/providers')) return json([]);
    if (url.includes('/api/access')) return json({ users: [], devices: [] });
    if (url.includes('/api/self/automation')) return json({ settings: { enabled: false }, runs: [] });
    if (url.includes('/api/self')) return json({ repo: null, deployments: [], sources: {} });
    if (url.includes('/api/pipeline-stage-defaults')) return json({ stages: {}, order: [] });
    return json({});
  }) as typeof fetch;

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(SettingsPage, { onTriggerReload: () => {}, reloading: false })
        )
      );
    });
    assert.match(host.textContent!, /System & Self-Hosting/);
    assert.match(host.textContent!, /Pipeline Stage Models/);

    // Switching tabs back to Connections and back to System works cleanly
    const connTab = [...host.querySelectorAll('nav.tabs button')].find((b) =>
      b.textContent?.includes('Connections')
    ) as HTMLButtonElement;
    await act(async () => {
      connTab.click();
    });
    assert.match(host.textContent!, /Configured Connections/);

    const sysTab = [...host.querySelectorAll('nav.tabs button')].find((b) =>
      b.textContent?.includes('System')
    ) as HTMLButtonElement;
    await act(async () => {
      sysTab.click();
    });
    assert.match(host.textContent!, /System & Self-Hosting/);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});

test('MaintenancePanel renders storage telemetry, policy controls, manual run, and ReleaseCard marks pruned releases', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=system' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { emitInvalidate } = await import('../src/web/lib.js');
  const { MaintenancePanel, SelfReleaseStatus } = await import('../src/web/self-workflow.js');

  const calls: Array<{ path: string; method: string; data: any }> = [];
  let savedPolicy = {
    enabled: true,
    intervalMinutes: 60,
    readOnlyWorktreeHours: 24,
    closedChangeWorktreeDays: 3,
    standaloneWorktreeDays: 14,
    orphanWorktreeHours: 24,
    closedBranchDays: 7,
    keepReadyReleases: 2,
    releaseWorktreeDays: 3,
    stoppedDeploymentHours: 24,
    jobRecordRetentionDays: 30,
    auditRetentionDays: 90,
    eventCompactionGraceHours: 6
  };
  let runCount = 0;

  const apiFn = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/self/maintenance' && method === 'GET') {
      return {
        policy: savedPolicy,
        status: {
          running: false,
          lastReason: 'manual',
          lastFinishedAt: new Date().toISOString(),
          nextRunAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          lastResult: { worktreesPruned: 2, orphanDirsPruned: 1, branchesPruned: 3, releasesWorktreesPruned: 0, releasesRecordsPruned: 0, deploymentsPruned: 1, eventRowsDeleted: 15, vacuumRan: true },
          totals: { runs: 1, bytesReclaimed: 1048576 }
        },
        storage: {
          db: { totalBytes: 262144, recordsCount: 42, eventsCount: 120 },
          directories: { totalDataBytes: 5242880, worktreesBytes: 2097152, worktreesCount: 4, reposBytes: 1048576, reposCount: 1, sessionsBytes: 512000, npmCacheBytes: 102400 }
        }
      };
    }
    if (path === '/self/maintenance' && method === 'PUT') {
      savedPolicy = { ...savedPolicy, ...data };
      return {
        policy: savedPolicy,
        status: { running: false, totals: { runs: 1, bytesReclaimed: 1048576 } },
        storage: { db: { totalBytes: 262144, recordsCount: 42, eventsCount: 120 }, directories: { totalDataBytes: 5242880 } }
      };
    }
    if (path === '/self/maintenance/run' && method === 'POST') {
      runCount++;
      return {
        policy: savedPolicy,
        status: {
          running: false,
          lastReason: 'manual',
          lastFinishedAt: new Date().toISOString(),
          lastResult: { worktreesPruned: 4, vacuumRan: true },
          totals: { runs: 2, bytesReclaimed: 2097152 }
        },
        storage: { db: { totalBytes: 131072, recordsCount: 30, eventsCount: 80 }, directories: { totalDataBytes: 3145728 } }
      };
    }
    return {};
  };

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(
            React.Fragment,
            null,
            React.createElement(MaintenancePanel, { apiFn }),
            React.createElement(SelfReleaseStatus, {
              apiFn,
              onReload: async () => {},
              automation: { settings: { enabled: false }, runs: [] },
              data: {
                repo: { id: 'r1', base: 'main', self: true },
                runningSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                deployments: [
                  {
                    id: 'rel-pruned-1',
                    sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                    status: 'ready',
                    pruned: true,
                    path: null,
                    created: new Date().toISOString()
                  }
                ],
                sources: {
                  managed: {
                    sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                    path: '/tmp/managed',
                    diverged: false
                  }
                }
              }
            })
          )
        )
      );
    });

    assert.match(host.textContent!, /Storage & Database Maintenance/);
    assert.match(host.textContent!, /5\.0 MB/);
    assert.match(host.textContent!, /42 records/);
    assert.match(host.textContent!, /Worktree pruned/);
    assert.match(host.textContent!, /rebuild to activate/);

    // Approve activation button must be omitted for pruned release in both ReleaseCard and SourceNodeCard
    const buttons = [...host.querySelectorAll('button')];
    assert.equal(buttons.some((b) => b.textContent?.includes('Approve activation')), false);
    assert.equal(buttons.some((b) => b.textContent?.includes('Build & test managed main bbbbbbb')), true);

    // Future nextRunAt should render a future offset, never "now"
    assert.match(host.textContent!, /Next scheduled sweep in (1h|59m|60m)/);
    assert.match(host.textContent!, /Enable periodic automated storage & database maintenance/);

    // Edit policy number input & toggle switch -> draft edits must persist across renders and invalidations
    const saveBtn = buttons.find((b) => b.textContent?.includes('Save retention policy')) as HTMLButtonElement;
    assert.ok(saveBtn);
    assert.equal(saveBtn.disabled, true);

    const intervalInput = host.querySelector('.sys-maint-policy-grid input[type="number"]') as HTMLInputElement;
    assert.equal(intervalInput.value, '60');
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLInputElement.prototype,
      'value'
    )!.set!;
    await act(async () => {
      nativeInputValueSetter.call(intervalInput, '45');
      intervalInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      intervalInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(intervalInput.value, '45');
    assert.equal(saveBtn.disabled, false);

    const toggleSwitch = host.querySelector('.sys-maint-toggle-row [role="switch"]') as HTMLButtonElement;
    assert.equal(toggleSwitch.getAttribute('aria-checked'), 'true');
    await act(async () => {
      toggleSwitch.click();
    });
    assert.equal(toggleSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(intervalInput.value, '45');
    assert.equal(saveBtn.disabled, false);

    // Trigger an invalidation refresh -> stats reload, unsaved draft edits stay intact
    const getsBeforeInvalidate = calls.filter((c) => c.path === '/self/maintenance' && c.method === 'GET').length;
    await act(async () => {
      emitInvalidate({ kinds: ['system'] });
    });
    const getsAfterInvalidate = calls.filter((c) => c.path === '/self/maintenance' && c.method === 'GET').length;
    assert.equal(getsAfterInvalidate, getsBeforeInvalidate + 1);
    assert.equal(intervalInput.value, '45');
    assert.equal(toggleSwitch.getAttribute('aria-checked'), 'false');

    // Save retention policy -> PUT /self/maintenance receives edited fields
    await act(async () => {
      saveBtn.click();
    });
    const putCall = calls.find((c) => c.path === '/self/maintenance' && c.method === 'PUT');
    assert.ok(putCall);
    assert.equal(putCall!.data.intervalMinutes, 45);
    assert.equal(putCall!.data.enabled, false);
    assert.equal(saveBtn.disabled, true);

    // Click Run maintenance now
    const runBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Run maintenance now')
    )!;
    await act(async () => {
      runBtn.click();
    });
    assert.equal(runCount, 1);
    assert.match(host.textContent!, /2\.0 MB/);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('Deployment Previews is an admin Settings deep link with fallback, save and reset', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=deployment-previews' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SettingsPage } = await import('../src/web/pages.js');
  const origFetch = globalThis.fetch;
  const writes: unknown[] = [];
  let settingsReads = 0;
  const fallback = { savedBaseOrigin: null, effective: { mode: 'origin', source: 'environment', baseOrigin: 'https://fallback.test' } };
  const fixedOrigin = 'https://orchestra-previews.example.com';
  globalThis.fetch = (async (input, init) => {
    const path = String(input);
    if (path === '/api/settings/deployment-previews') {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        if (body.baseOrigin === 'http://localhost:4310') return Response.json({ error: 'Preview must be separate from the dashboard origin.' }, { status: 400 });
        if (body.baseOrigin !== null) return Response.json({
          savedBaseOrigin: body.baseOrigin,
          ...(body.mode === 'fixed' ? { savedMode: 'fixed' } : {}),
          effective: { mode: body.mode, source: 'settings', baseOrigin: body.baseOrigin }
        });
      } else {
        settingsReads++;
      }
      return Response.json(fallback);
    }
    return Response.json(path === '/api/providers' ? [] : {});
  }) as typeof fetch;
  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const render = (isAdmin: boolean) => act(async () => {
    root.render(React.createElement(WorkspaceContext.Provider, { value: makeWorkspaceValue({ isAdmin }) },
      React.createElement(SettingsPage, { onTriggerReload: () => {}, reloading: false, key: String(isAdmin) })));
  });
  try {
    await render(false);
    assert.doesNotMatch(host.textContent!, /Deployment Previews/);
    assert.equal(settingsReads, 0);
    await render(true);
    assert.equal(settingsReads, 1);
    assert.match(host.textContent!, /https:\/\/fallback\.test \(environment fallback\)/);
    const input = host.querySelector<HTMLInputElement>('input[placeholder="http://localhost:4311"]')!;
    const clear = [...host.querySelectorAll('button')].find(b => b.textContent === 'Clear override')!;
    const setInput = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    const form = input.form!;
    const mode = form.querySelector('select')!;
    assert.equal(mode.value, 'origin');
    assert.equal(input.value, '');
    assert.equal(clear.disabled, true);
    const submit = async (value: string) => {
      await act(async () => {
        setInput.call(input, value);
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
      await act(async () => { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
    };
    await submit('http://localhost:4310');
    assert.match(host.textContent!, /separate from the dashboard origin/);
    await submit('http://localhost:4311');
    assert.match(host.textContent!, /http:\/\/localhost:4311 \(saved setting\)/);
    assert.equal(clear.disabled, false);

    await act(async () => {
      mode.value = 'fixed';
      mode.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    assert.match(host.textContent!, /opaque sandbox with no unsandboxed fallback/);
    assert.match(host.textContent!, /console web previews are unsupported/);
    await submit(fixedOrigin);
    assert.equal(form.querySelector('[role="status"]')?.textContent,
      'Fixed hostname: https://orchestra-previews.example.com (restricted interactive preview).');
    assert.equal(mode.value, 'fixed');
    assert.equal(input.value, fixedOrigin);
    assert.equal(clear.disabled, false);

    await act(async () => { clear.click(); });
    assert.match(host.textContent!, /https:\/\/fallback\.test \(environment fallback\)/);
    assert.equal(mode.value, 'origin');
    assert.equal(input.value, '');
    assert.equal(clear.disabled, true);
    assert.doesNotMatch(host.textContent!, /Restricted compatibility/);
    assert.deepEqual(writes, [
      { baseOrigin: 'http://localhost:4310', mode: 'origin' },
      { baseOrigin: 'http://localhost:4311', mode: 'origin' },
      { baseOrigin: fixedOrigin, mode: 'fixed' },
      { baseOrigin: null, mode: 'fixed' }
    ]);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});
