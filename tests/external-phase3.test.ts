import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React from 'react';
import { ExternalDeployments } from '../src/web/external-deployments.js';
import { elapsedTime, localTimestamp, shortHash, statusText, statusTone, type Item } from '../src/web/lib.js';
import { mountWithJsdom } from './helpers/jsdom-react.js';
import { parseRoute, buildUrl } from '../src/web/routes.js';

const digest = 'a'.repeat(64),
  sha = 'b'.repeat(40),
  created = '2026-01-02T03:04:05.000Z';
const target = (): Item => ({
  id: 'target',
  name: 'Service',
  status: 'linked',
  connection: { id: 'active', digest, content: 'active source' },
  approvedDigest: digest,
  policy: 'manual',
  git: { branch: 'main', head: sha, commitsAhead: 3, commitsBehind: 0, headCommit: { title: 'New version' } },
  lastDeployedRevision: 'c'.repeat(40),
  deployOperations: [],
  readOperations: []
});
async function mount(d: Item, operation?: string, respond?: (path: string) => any) {
  const calls: Item[] = [],
    selections: any[] = [],
    analyses: any[] = [];
  const api = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/external-deployments/target' && method === 'GET') return structuredClone(d);
    return respond?.(path) ?? {};
  };
  const ctx = await mountWithJsdom(() =>
    React.createElement(ExternalDeployments, {
      api,
      deployments: [d],
      repos: [],
      jobs: [],
      admin: true,
      refresh: async () => {},
      openJob: () => {},
      initialDeploymentId: d.id,
      initialOperationId: operation,
      onSelectTarget: (...args) => {
        selections.push(args);
      },
      onAnalyzeInChat: (...args) => {
        analyses.push(args);
      }
    })
  );
  const { host, act } = ctx;
  const button = (label: string, root: Element = host) =>
    [...root.querySelectorAll('button')].find((el) => el.textContent?.startsWith(label))!;
  const click = async (label: string, root?: Element) => {
    const el = button(label, root);
    assert.ok(el, label);
    await act(async () => el.click());
  };
  const change = async (selector: string, value: string) => {
    await act(async () => ctx.setControlValue(host.querySelector(selector)!, value, 'both'));
  };
  const confirm = async (label: string) => click(label, host.querySelector('[role=dialog]')!);
  const invalidate = async () => {
    await act(async () => {
      ctx.dom.window.dispatchEvent(new ctx.dom.window.CustomEvent('orchestra:invalidate'));
    });
  };
  return { ...ctx, calls, selections, analyses, button, click, change, confirm, invalidate };
}
test('external presentation and deep link round trip', () => {
  assert.equal(shortHash('d3d21b34' + 'a'.repeat(26) + '47cb53'), 'd3d21b34…47cb53');
  assert.equal(localTimestamp(created), new Date(created).toLocaleString());
  assert.equal(elapsedTime(90000), '1m 30s');
  assert.equal(elapsedTime(450), '450ms');
  for (const [tone, keys] of Object.entries({
    bad: ['timed_out', 'idle_timed_out', 'exit_error', 'permission_denied', 'checkout_dirty'],
    warn: ['revoked', 'rejected', 'superseded', 'needs_approval'],
    ok: ['linked', 'succeeded'],
    live: ['authoring', 'cancelling']
  }))
    for (const key of keys) {
      assert.equal(statusTone(key), tone);
      assert.doesNotMatch(statusText(key), /_/);
    }
  const query = { category: 'external', deployment: 'target', operation: 'id' };
  const url = new URL(buildUrl('deployments', null, 'all', query), 'https://localhost');
  assert.deepEqual(parseRoute(url.pathname, url.search).query, query);
});
test('pending review waits for the selected version, resets by digest and preserves approved operations; settings and confirmations', async () => {
  const d = target();
  d.pendingConnection = { id: 'draft', digest: 'draft1' };
  d.pendingApprovalCount = 1;
  let resolve!: (v: any) => void;
  const pending = new Promise((r) => (resolve = r));
  const ctx = await mount(d, undefined, (path) =>
    path.endsWith('/versions/draft')
      ? pending
      : path.endsWith('/diff')
        ? { unifiedDiff: '@@ change\n-old\n+new', truncated: true, checkoutPathsAdded: ['/checkout'] }
        : { content: 'second draft' }
  );
  const { host, act, button, click, confirm, calls, change } = ctx;
  try {
    assert.ok(button('Approve exact connection').disabled);
    assert.ok(!button('Status').disabled);
    assert.match(host.textContent!, /active source/);
    assert.match(host.textContent!, /Diff truncated/);
    assert.match(host.textContent!, /checkout/);
    assert.equal(host.querySelector('.terminal .ext-add')?.textContent, '+new\n');
    await act(async () => resolve({ content: 'first draft', digest: 'draft1' }));
    assert.match(host.textContent!, /first draft/);
    const check = async () => act(async () => host.querySelector<HTMLInputElement>('[type=checkbox]')!.click());
    await check();
    assert.ok(!button('Approve exact connection').disabled);
    d.pendingConnection = { id: 'second', digest: 'draft2' };
    await ctx.invalidate();
    assert.ok(button('Approve exact connection').disabled);
    await check();
    await click('Approve exact connection');
    assert.deepEqual(calls.find((c) => c.path.endsWith('/approve'))?.data, { digest: 'draft2' });
    for (const [label, suffix] of [
      ['Discard draft', '/draft/discard'],
      ['Revoke approval', '/revoke']
    ]) {
      await click(label);
      await confirm(label);
      assert.ok(calls.some((c) => c.path.endsWith(suffix) && c.method === 'POST'));
    }
    await click('Settings');
    await change('[name=readTimeoutSeconds]', '45');
    await click('Save settings');
    assert.deepEqual(calls.find((c) => c.path.endsWith('/settings') && c.method === 'PATCH')?.data, {
      readTimeoutSeconds: 45,
      deployTimeoutSeconds: 900,
      idleTimeoutSeconds: 0
    });
    await change('.ext-box select', 'yolo');
    assert.ok(!calls.some((c) => c.path.endsWith('/policy')));
    await confirm('Enable YOLO');
    assert.deepEqual(calls.find((c) => c.path.endsWith('/policy') && c.method === 'PATCH')?.data, { policy: 'yolo' });
  } finally {
    await ctx.unmount();
  }
});
test('operation actions pin revisions and bound chat logs; split diagnostics and deployment history', async () => {
  const d = target();
  const base = { operation: 'deploy', digest, revision: sha, connectionId: 'active', created };
  d.deployOperations = [
    { ...base, id: 'a', status: 'awaiting_approval', stale: true, staleReason: 'branch_advanced' },
    {
      ...base,
      id: 'b',
      status: 'failed',
      errorCode: 'timed_out',
      timeoutMs: 90000,
      durationMs: 90000,
      lastOutputLine: 'last line'
    },
    { ...base, id: 'c', status: 'succeeded' },
    { ...base, id: 'd', status: 'running' }
  ];
  d.readOperations = [{ operation: 'inspect', id: 'read', status: 'succeeded' }];
  const ctx = await mount(d, undefined, () => ({ log: 'x'.repeat(5000) }));
  const { host, click, change, calls, confirm } = ctx;
  try {
    assert.ok(host.textContent!.includes(localTimestamp(created)));
    assert.match(host.textContent!, /1m 30s/);
    assert.match(host.textContent!, /last line/);
    assert.match(host.textContent!, /3 commits ahead/);
    await click('Deploy latest');
    assert.deepEqual(calls.find((c) => c.path.endsWith('/operations'))?.data, { operation: 'deploy', revision: sha });
    await click('Update to latest');
    await click('Reject');
    await change('[role=dialog] input', 'too old');
    await confirm('Reject');
    await click('Cancel');
    await change('[name=target]', 'head');
    await change('article [name=timeoutSeconds]', '88');
    await click('Retry');
    await click('Rollback to this');
    await confirm('Request rollback');
    for (const [path, data] of Object.entries({
      'a/refresh': {},
      'a/reject': { reason: 'too old' },
      'b/retry': { target: 'head', timeoutSeconds: 88 },
      'd/cancel': {}
    }))
      assert.deepEqual(calls.find((c) => c.path === '/external-operations/' + path)?.data, data);
    assert.deepEqual(calls.find((c) => c.path.endsWith('/rollback'))?.data, { revision: sha });
    await click('Analyze in chat');
    assert.equal(ctx.analyses[0][2].length, 4000);
    await click('Diagnostics');
    assert.equal(host.querySelectorAll('article').length, 1);
    await click('All');
    assert.equal(host.querySelectorAll('article').length, 5);
    await click('Delete');
    await confirm('Delete');
    assert.ok(calls.some((c) => c.method === 'DELETE'));
  } finally {
    await ctx.unmount();
  }
});
test('deep-linked live output streams escaped text, highlights, reloads at completion and releases subscription', async () => {
  const d = target();
  d.readOperations = [{ id: 'live', operation: 'inspect', status: 'running', logLength: 0 }];
  const original = globalThis.fetch;
  let stream!: ReadableStreamDefaultController<Uint8Array>, signal!: AbortSignal;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/external-operations/live/stream');
    signal = init.signal!;
    return new Response(
      new ReadableStream({
        start(c) {
          stream = c;
        }
      })
    );
  }) as any;
  const ctx = await mount(d, 'live', () =>
    d.readOperations[0].status === 'running'
      ? { log: '' }
      : { log: '', result: { healthy: false, state: 'stopped', containers: [{ containerName: 'api-1', ports: [80] }] } }
  );
  const { act, host, calls } = ctx;
  const send = async (event: string, data: Item) =>
    act(async () => {
      stream.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      await Promise.resolve();
    });
  try {
    assert.match(host.textContent!, /Waiting for host output/);
    await send('snapshot', { log: 'HELLO', status: 'running' });
    await send('chunk', { chunk: ' <script>hello</script>' });
    await send('progress', { info: 'checking' });
    assert.match(host.textContent!, /checking/);
    assert.equal(host.querySelector('script'), null);
    await ctx.change('input[type=search]', 'hello');
    assert.equal(host.querySelectorAll('mark').length, 2);
    d.readOperations[0].status = 'timed_out';
    await send('status', { status: 'timed_out' });
    assert.ok(signal.aborted);
    assert.equal(calls.filter((c) => c.path.endsWith('/log')).length, 2);
    assert.equal(calls.filter((c) => c.path.endsWith('/target')).length, 2);
    assert.match(host.textContent!, /Time limit reached/);
    assert.match(host.textContent!, /Raw JSON/);
    assert.match(host.querySelector('table')!.textContent!, /api-1/);
    d.readOperations[0].logLength = 5;
    await ctx.invalidate();
    assert.equal(calls.filter((c) => c.path.endsWith('/log')).length, 3);
    await act(async () => {
      host.querySelector<HTMLDetailsElement>('.check-result')!.open = false;
    });
    assert.deepEqual(ctx.selections.at(-1), ['target', undefined]);
  } finally {
    globalThis.fetch = original;
    await ctx.unmount();
  }
});
test('deep link can retrieve an operation outside the summary window', async () => {
  const d = target();
  const ctx = await mount(d, 'older', (path) =>
    path.endsWith('?operationId=older')
      ? { operations: [{ id: 'older', operation: 'logs', status: 'succeeded' }] }
      : { log: 'historic output' }
  );
  try {
    assert.match(ctx.host.textContent!, /historic output/);
    assert.ok(ctx.host.querySelector<HTMLDetailsElement>('.check-result')!.open);
  } finally {
    await ctx.unmount();
  }
});
