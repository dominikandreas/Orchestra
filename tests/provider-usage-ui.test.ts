import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';
import { formatResetCountdown, formatUpdatedAgo, pinnedBuckets } from '../src/web/usage/usage-format.js';
import type { ConnectionUsageSnapshot } from '../src/shared/provider-usage.js';

const snapshot: ConnectionUsageSnapshot = {
  connectionId: 'conn', connectionName: 'My account', displayName: 'OpenAI Codex', provider: 'openai-codex',
  status: 'ok', source: 'codex_wham', planType: 'plus', fetchedAt: new Date().toISOString(),
  buckets: [{ label: '5-hour', id: 'five', usedPercent: 80, remainingPercent: 20, resetAfterSeconds: 7000 }],
  credits: { hasCredits: true, unlimited: false, balance: '12' }
};

test('reset countdown, absolute local reset, and relative update', () => {
  const now = new Date(2027, 0, 1, 17, 14).getTime();
  assert.equal(formatResetCountdown(null, (4 * 60 + 52) * 60, now), 'resets in 4h 52m · 22:06');
  assert.match(formatResetCountdown(new Date(now + 167 * 3600000).toISOString(), null, now), /^resets in 6d 23h · Fri, Jan 8,/);
  assert.equal(formatUpdatedAgo(new Date(now).toISOString(), now), 'just now');
});

test('Settings usage for non-admin renders ProviderUsagePanel, pinning, refresh and scoped ContextUsageSheet', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=usage' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SettingsPage } = await import('../src/web/pages/settings-page.js');
  const { ContextUsageSheet } = await import('../src/web/usage/ContextUsageSheet.js');
  const { ProviderUsageCard } = await import('../src/web/usage/ProviderUsageCard.js');
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: any) => {
    requests.push(String(input));
    return Response.json(String(input).includes('/connections/usage') ? [snapshot] : []);
  }) as typeof fetch;
  const { host } = env;
  const root = createRoot(host);
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === label || b.textContent?.includes(label));
    assert.ok(button, label);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(React.createElement(WorkspaceContext.Provider, {
      value: { isAdmin: false, me: { id: 'user' }, state: { projects: [], connections: [] }, catalog: [], refresh: async () => {}, project: 'all', setProject: () => {}, go: () => {}, notify: () => {}, modal: () => {}, close: () => {}, run: async () => true, canEdit: false, theme: 'dark', setTheme: () => {} }
    }, React.createElement(SettingsPage, { onTriggerReload: () => {}, reloading: false }))));
    assert.match(host.textContent!, /Plan usage/);
    assert.match(host.textContent!, /My account.*plus.*80% used.*resets in.*Credits.*12.*Updated just now/);
    assert.equal(host.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow'), '80');
    await click('Pin 5-hour');
    assert.deepEqual(pinnedBuckets('conn'), ['five']);
    await click('Refresh My account');
    assert.ok(requests.includes('/api/connections/usage?connectionId=conn&refresh=1'));
    await click('Refresh all');
    assert.ok(requests.includes('/api/connections/usage?refresh=1'));
    let compact = false;
    await act(async () => root.render(React.createElement(ContextUsageSheet, {
      projectId: 'p', connectionId: 'conn', used: 31000, capacity: 475000, input: 21000, output: 10000,
      cacheRead: 0, cacheWrite: 0, onClose: () => {}, onCompact: () => { compact = true; }
    })));
    assert.ok(requests.includes('/api/connections/usage?projectId=p&connectionId=conn'));
    assert.match(host.textContent!, /Context window.*7% used.*31k \/ 475k tokens.*My account.*View all plan usage/);
    await click('Compact conversation');
    assert.ok(compact);
    let retry = false;
    await act(async () => root.render(React.createElement(ProviderUsageCard, {
      snapshot: { ...snapshot, status: 'error', error: 'Check account', buckets: [] }, onRefresh: () => { retry = true; }
    })));
    await click('Retry');
    assert.ok(retry);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = original;
    env.close();
  }
});
