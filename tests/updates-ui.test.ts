import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';

function makeWorkspaceValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'admin-1', name: 'Admin', role: 'owner' },
    state: { projects: [], repos: [], jobs: [], changes: [], connections: [] },
    catalog: [],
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

test('UpdateBanner renders only for admins with an undismissed update and dismisses per tag', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/' });
  const { createRoot } = await import('react-dom/client');
  const { UpdateBanner } = await import('../src/web/self/update-banner.js');

  const calls: Array<{ path: string; method: string; data: any }> = [];
  let openedSettings = false;
  const apiFn = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/updates/status') {
      return {
        updateAvailable: true,
        dismissed: false,
        latest: {
          tag: 'v0.1.9',
          htmlUrl: 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.9'
        }
      };
    }
    if (path === '/updates/dismiss' && method === 'POST') {
      return { ok: true, dismissedTags: ['v0.1.9'] };
    }
    return {};
  };

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  try {
    // Non-admin sees nothing
    await act(async () => {
      root.render(
        React.createElement(UpdateBanner, {
          isAdmin: false,
          onOpenSystemSettings: () => { openedSettings = true; },
          apiFn
        })
      );
    });
    assert.equal(host.querySelector('[data-testid="upstream-update-banner"]'), null);
    assert.equal(calls.length, 0);

    // Admin sees banner
    await act(async () => {
      root.render(
        React.createElement(UpdateBanner, {
          isAdmin: true,
          onOpenSystemSettings: () => { openedSettings = true; },
          apiFn
        })
      );
    });
    const banner = host.querySelector('[data-testid="upstream-update-banner"]');
    assert.ok(banner);
    assert.match(banner!.textContent || '', /Orchestra v0\.1\.9/);

    const settingsBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Settings → System')
    );
    assert.ok(settingsBtn);
    await act(async () => {
      settingsBtn!.click();
    });
    assert.equal(openedSettings, true);

    const dismissBtn = host.querySelector('button[aria-label="Dismiss update v0.1.9"]') as HTMLButtonElement | null;
    assert.ok(dismissBtn);
    await act(async () => {
      dismissBtn!.click();
    });
    assert.ok(calls.some((c) => c.path === '/updates/dismiss' && c.method === 'POST' && c.data?.tag === 'v0.1.9'));
    assert.equal(host.querySelector('[data-testid="upstream-update-banner"]'), null);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('UpstreamUpdatesPanel displays current and latest versions, checks, prepares, saves settings, and shows manual commands', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=system' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { UpstreamUpdatesPanel } = await import('../src/web/self/upstream-updates.js');

  const calls: Array<{ path: string; method: string; data: any }> = [];
  let preparedCalled = false;

  const makeStatus = (overrides: Record<string, any> = {}) => ({
    current: { version: '0.1.4', tag: 'v0.1.4', sha: 'a'.repeat(40), installType: 'tarball' },
    latest: {
      tag: 'v0.1.9',
      version: '0.1.9',
      sha: 'b'.repeat(40),
      publishedAt: '2026-06-01T10:00:00.000Z',
      htmlUrl: 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.9',
      body: 'Improved release pipeline',
      tarballUrl: 'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.9/orchestra-v0.1.9.tar.gz',
      sumsUrl: 'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.9/SHA256SUMS'
    },
    comparison: { status: 'behind', updateAvailable: true, reason: 'Behind' },
    updateAvailable: true,
    dismissed: false,
    dismissedTags: [],
    checkedAt: '2026-06-01T12:00:00.000Z',
    settings: {
      enabled: true,
      repo: 'dominikandreas/Orchestra',
      intervalHours: 6,
      hasToken: false,
      envOverrides: { enabled: false, repo: false, token: false }
    },
    preparedRelease: null,
    ...overrides
  });

  const apiFn = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/updates/status') return makeStatus();
    if (path === '/updates/check' && method === 'POST') return makeStatus();
    if (path === '/updates/prepare' && method === 'POST') return { release: { id: 'rel-1', status: 'ready', tag: 'v0.1.9' } };
    if (path === '/updates/settings' && method === 'PUT') {
      return makeStatus({
        settings: {
          enabled: data.enabled,
          repo: data.repo,
          intervalHours: data.intervalHours,
          hasToken: Boolean(data.token),
          envOverrides: { enabled: false, repo: false, token: false }
        }
      });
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
          React.createElement(UpstreamUpdatesPanel, {
            apiFn,
            onPrepared: () => { preparedCalled = true; }
          })
        )
      );
    });

    const text = host.textContent || '';
    assert.match(text, /Upstream Updates/);
    assert.match(text, /v0\.1\.4/);
    assert.match(text, /v0\.1\.9/);
    assert.match(text, /Improved release pipeline/);
    assert.match(text, /git pull --ff-only && bun install --frozen-lockfile && bun run build/);
    assert.match(text, /sha256sum -c SHA256SUMS/);

    // Check now
    const checkBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Check now'));
    assert.ok(checkBtn);
    await act(async () => { checkBtn!.click(); });
    assert.ok(calls.some((c) => c.path === '/updates/check' && c.method === 'POST'));

    // Download & Prepare Update
    const prepareBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Download & Prepare Update'));
    assert.ok(prepareBtn);
    await act(async () => { prepareBtn!.click(); });
    assert.ok(calls.some((c) => c.path === '/updates/prepare' && c.method === 'POST' && c.data?.tag === 'v0.1.9'));
    assert.equal(preparedCalled, true);

    // Save settings
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Save settings'));
    assert.ok(saveBtn);
    await act(async () => { saveBtn!.click(); });
    assert.ok(calls.some((c) => c.path === '/updates/settings' && c.method === 'PUT'));
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('UpdateBanner stays hidden when dismissed or up-to-date and omits untrusted htmlUrl', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/' });
  const { createRoot } = await import('react-dom/client');
  const { UpdateBanner } = await import('../src/web/self/update-banner.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  try {
    // Dismissed -> hidden
    await act(async () => {
      root.render(
        React.createElement(UpdateBanner, {
          isAdmin: true,
          onOpenSystemSettings: () => {},
          apiFn: async () => ({
            updateAvailable: true,
            dismissed: true,
            latest: { tag: 'v0.1.9', htmlUrl: 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.9' }
          })
        })
      );
    });
    assert.equal(host.querySelector('[data-testid="upstream-update-banner"]'), null);

    // Up to date -> hidden
    await act(async () => {
      root.render(
        React.createElement(UpdateBanner, {
          isAdmin: true,
          onOpenSystemSettings: () => {},
          apiFn: async () => ({
            updateAvailable: false,
            dismissed: false,
            latest: { tag: 'v0.1.9', htmlUrl: 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.9' }
          })
        })
      );
    });
    assert.equal(host.querySelector('[data-testid="upstream-update-banner"]'), null);

    // Untrusted htmlUrl -> banner renders without Release notes link
    await act(async () => {
      root.render(
        React.createElement(UpdateBanner, {
          isAdmin: true,
          onOpenSystemSettings: () => {},
          apiFn: async () => ({
            updateAvailable: true,
            dismissed: false,
            latest: { tag: 'v0.1.10', htmlUrl: 'javascript:alert(1)' }
          })
        })
      );
    });
    assert.ok(host.querySelector('[data-testid="upstream-update-banner"]'));
    assert.equal(host.querySelector('a'), null);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('UpstreamUpdatesPanel shows envOverrides, status.error, preparedRelease, shell-quoted commands, and omits env-overridden fields on save', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=system' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { UpstreamUpdatesPanel } = await import('../src/web/self/upstream-updates.js');

  const savedPayloads: any[] = [];
  const statusFixture = {
    current: { version: '0.1.4', tag: 'v0.1.4', sha: 'a'.repeat(40), installType: 'tarball' },
    latest: {
      tag: 'v0.1.9',
      version: '0.1.9',
      sha: 'b'.repeat(40),
      htmlUrl: 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.9',
      body: 'Notes',
      tarballUrl: 'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.9/orchestra-v0.1.9.tar.gz',
      sumsUrl: 'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.9/SHA256SUMS'
    },
    comparison: { status: 'behind', updateAvailable: true, reason: 'Behind' },
    updateAvailable: true,
    dismissed: false,
    dismissedTags: [],
    error: 'GitHub API rate limit reached',
    settings: {
      enabled: true,
      repo: 'custom/env-repo',
      intervalHours: 6,
      hasToken: true,
      envOverrides: { enabled: true, repo: true, token: true }
    },
    preparedRelease: {
      id: 'rel-ready-1',
      tag: 'v0.1.9',
      sha: 'b'.repeat(40),
      status: 'ready'
    }
  };

  const apiFn = async (path: string, method = 'GET', data?: any) => {
    if (path === '/updates/settings' && method === 'PUT') {
      savedPayloads.push(data);
      return statusFixture;
    }
    return statusFixture;
  };

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(UpstreamUpdatesPanel, { apiFn })
        )
      );
    });

    const text = host.textContent || '';
    assert.match(text, /GitHub API rate limit reached/);
    assert.match(text, /Set by ORCHESTRA_UPDATE_REPO/);
    assert.match(text, /Set by ORCHESTRA_UPDATE_TOKEN/);
    assert.match(text, /ORCHESTRA_UPDATE_ENABLED/);
    assert.match(text, /verified and ready/);
    // Single-quoted shell command
    assert.ok(text.includes("curl -fsSLO 'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.9/orchestra-v0.1.9.tar.gz'"));
    // Already prepared -> Download & Prepare button is hidden
    const prepareBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Download & Prepare Update'));
    assert.equal(prepareBtn, undefined);

    // Saving settings omits env-overridden fields (repo, enabled, token)
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Save settings'));
    assert.ok(saveBtn);
    await act(async () => { saveBtn!.click(); });
    assert.equal(savedPayloads.length, 1);
    assert.deepEqual(savedPayloads[0], { intervalHours: 6 });
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});
