import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

function setupDom(url = 'http://localhost/') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    sessionStorage: dom.window.sessionStorage,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    ResizeObserver: MockResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true
  });
  return dom;
}

function setInputValue(dom: JSDOM, el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el.tagName === 'TEXTAREA'
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function makeWorkspaceValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'u1', name: 'Operator', role: 'owner' },
    state: {
      projects: [{ id: 'p1', name: 'Core Platform' }],
      repos: [{ id: 'r1', projectId: 'p1', name: 'core-repo', status: 'ready', connectionId: 'conn-1', model: 'm1' }],
      jobs: [],
      changes: [],
      workflows: [],
      connections: [{ id: 'conn-1', name: 'OpenAI', ownerId: 'u1', status: 'connected', shared: true, projects: ['p1'] }],
      agents: [],
      users: [{ id: 'u1', name: 'Operator' }]
    },
    catalog: [{ id: 'm1', name: 'Model 1', connectionId: 'conn-1' }],
    refresh: async () => {},
    project: 'p1',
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

function jsonResponse(body: any, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function ssePendingResponse(signal?: AbortSignal | null) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: ready\ndata: {}\n\n'));
      signal?.addEventListener('abort', () => {
        try {
          controller.close();
        } catch {}
      });
    }
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
  });
}

test('ChangeView deduplicates loadEvidence and loadCheckLog, and surfaces comment and review errors', async () => {
  const dom = setupDom('http://localhost/changes/chg-1');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache, emitInvalidate } = await import('../src/web/lib.js');
  const { ChangeView } = await import('../src/web/change-view.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const origFetch = globalThis.fetch;
  const counts: Record<string, number> = {};
  let resolveEvidence!: (res: Response) => void;
  let resolveCheckLog!: (res: Response) => void;
  let evidenceErrCalls = 0;

  const changeItem = {
    id: 'chg-1',
    repoId: 'r1',
    projectId: 'p1',
    authorId: 'u1',
    title: 'Fix UI bugs',
    status: 'open',
    source: 'feat/ui',
    target: 'main',
    sourceSha: '1111111',
    targetSha: '2222222',
    created: '2026-01-01T00:00:00Z',
    comments: [],
    reviews: [],
    checks: [
      { id: 'chk-1', status: 'failed', hasLog: true, sourceSha: '1111111', targetSha: '2222222', created: '2026-01-01T00:00:00Z' }
    ],
    pipeline: {
      status: 'running',
      stage: 'implement',
      runId: 'run-1',
      repairCycles: 0,
      maxRepairCycles: 2,
      evidence: [
        { jobId: 'job-ev-1', runId: 'run-1', stage: 'implement', status: 'completed', cycle: 1, resultTruncated: true },
        { jobId: 'job-ev-err', runId: 'run-1', stage: 'research', status: 'failed', cycle: 1, resultTruncated: true }
      ]
    }
  };

  clearApiCache();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method || 'GET').toUpperCase();
    const key = `${method} ${url}`;
    counts[key] = (counts[key] || 0) + 1;

    if (url.endsWith('/events')) return ssePendingResponse(init?.signal);
    if (url.startsWith('/api/changes/chg-1/conversation')) return jsonResponse({ thread: { id: 'th-1' }, messages: [], runs: [] });
    if (url.startsWith('/api/changes/chg-1?')) return jsonResponse(structuredClone(changeItem));
    if (url === '/api/changes/chg-1/pipeline/evidence/job-ev-1') {
      return new Promise<Response>(resolve => {
        resolveEvidence = resolve;
      });
    }
    if (url === '/api/changes/chg-1/pipeline/evidence/job-ev-err') {
      evidenceErrCalls++;
      if (evidenceErrCalls === 1) return jsonResponse({ error: 'Evidence unavailable' }, 500);
      return jsonResponse({ result: 'Recovered evidence output' });
    }
    if (url === '/api/checks/chk-1/log') {
      return new Promise<Response>(resolve => {
        resolveCheckLog = resolve;
      });
    }
    if (url === '/api/changes/chg-1/comment' && method === 'POST') {
      return jsonResponse({ error: 'Comment rejected' }, 400);
    }
    if (url === '/api/changes/chg-1/review' && method === 'POST') {
      return jsonResponse({ error: 'Review failed' }, 500);
    }
    return jsonResponse({});
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(ChangeView, {
            id: 'chg-1',
            onStartJob: () => {},
            onTriggerReload: () => {},
            reloading: false
          })
        )
      );
    });

    // 1. loadEvidence deduplication (pending, resolved, and error retry)
    const pipeline = host.querySelector('.change-pipeline')!;
    const evDetails = [...pipeline.querySelectorAll('.change-pipeline-stages details')] as HTMLDetailsElement[];
    assert.equal(evDetails.length, 2);

    const implDetails = evDetails.find(d => d.textContent!.includes('completed'))!;
    const researchDetails = evDetails.find(d => d.textContent!.includes('failed'))!;

    await act(async () => {
      implDetails.open = true;
    });
    assert.equal(counts['GET /api/changes/chg-1/pipeline/evidence/job-ev-1'], 1);
    assert.match(implDetails.textContent!, /Loading artifact…/);

    await act(async () => {
      implDetails.open = false;
      implDetails.open = true;
    });
    assert.equal(counts['GET /api/changes/chg-1/pipeline/evidence/job-ev-1'], 1);

    await act(async () => {
      resolveEvidence(jsonResponse({ result: 'Full evidence text' }));
      await Promise.resolve();
    });
    assert.match(implDetails.textContent!, /Full evidence text/);

    await act(async () => {
      implDetails.open = false;
      implDetails.open = true;
    });
    assert.equal(counts['GET /api/changes/chg-1/pipeline/evidence/job-ev-1'], 1);

    // Failed evidence load can be retried
    await act(async () => {
      researchDetails.open = true;
    });
    assert.equal(counts['GET /api/changes/chg-1/pipeline/evidence/job-ev-err'], 1);
    assert.match(researchDetails.textContent!, /Evidence unavailable/);
    await act(async () => {
      researchDetails.open = false;
      researchDetails.open = true;
    });
    assert.equal(counts['GET /api/changes/chg-1/pipeline/evidence/job-ev-err'], 2);
    assert.match(researchDetails.textContent!, /Recovered evidence output/);

    // 2. Comment submission error is surfaced and draft is preserved
    const commentBox = host.querySelector('textarea[placeholder="Add a comment…"]') as HTMLTextAreaElement;
    await act(async () => {
      setInputValue(dom, commentBox, 'My draft comment');
    });
    const commentForm = commentBox.closest('form')!;
    await act(async () => {
      commentForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const commentAlert = commentForm.querySelector('[role="alert"]');
    assert.ok(commentAlert);
    assert.match(commentAlert.textContent!, /Comment rejected/);
    assert.equal(commentBox.value, 'My draft comment');

    // 3. Review submission error is surfaced and draft is preserved
    const reviewsTab = [...host.querySelectorAll('.tabs button')].find(b => b.textContent?.includes('Reviews')) as HTMLButtonElement;
    await act(async () => {
      reviewsTab.click();
    });
    const reviewBox = host.querySelector('textarea[placeholder="Review notes and findings…"]') as HTMLTextAreaElement;
    await act(async () => {
      setInputValue(dom, reviewBox, 'Needs work');
    });
    const reviewForm = reviewBox.closest('form')!;
    await act(async () => {
      reviewForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const reviewAlert = reviewForm.querySelector('[role="alert"]');
    assert.ok(reviewAlert);
    assert.match(reviewAlert.textContent!, /Review failed/);
    assert.equal(reviewBox.value, 'Needs work');

    // 4. Checks tab deduplicates loadCheckLog across invalidation reloads and toggles
    const checksTab = [...host.querySelectorAll('.tabs button')].find(b => b.textContent?.includes('Checks')) as HTMLButtonElement;
    await act(async () => {
      checksTab.click();
    });
    assert.equal(counts['GET /api/checks/chk-1/log'], 1);
    await act(async () => {
      emitInvalidate({ kinds: ['checks'] });
    });
    assert.equal(counts['GET /api/checks/chk-1/log'], 1);

    const checkDetails = host.querySelector('details.check-card') as HTMLDetailsElement;
    await act(async () => {
      checkDetails.open = false;
      checkDetails.open = true;
    });
    assert.equal(counts['GET /api/checks/chk-1/log'], 1);

    await act(async () => {
      resolveCheckLog(jsonResponse({ log: 'Check failed output' }));
      await Promise.resolve();
    });
    assert.match(checkDetails.textContent!, /Check failed output/);
    await act(async () => {
      emitInvalidate({ kinds: ['checks'] });
    });
    assert.equal(counts['GET /api/checks/chk-1/log'], 1);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = origFetch;
    clearApiCache();
    dom.window.close();
  }
});

test('ProjectConversation pauses SSE when inactive and ChangeView aborts SSE when switching tabs', async () => {
  const dom = setupDom('http://localhost/changes/chg-2');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { ProjectConversation } = await import('../src/web/project-conversation.js');
  const { ChangeView } = await import('../src/web/change-view.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const origFetch = globalThis.fetch;
  const sseSignals: { url: string; signal: AbortSignal }[] = [];
  const convFetchUrls: string[] = [];

  clearApiCache();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/events')) {
      sseSignals.push({ url, signal: init!.signal! });
      return ssePendingResponse(init?.signal);
    }
    if (url.includes('/conversation')) {
      convFetchUrls.push(url);
      return jsonResponse({ thread: { id: 'th-1' }, messages: [], runs: [] });
    }
    if (url.startsWith('/api/changes/chg-2/files')) {
      return jsonResponse({ sourceSha: 'aaa', targetSha: 'bbb', files: [], counts: { total: 0, hidden: 0 }, hasMore: false });
    }
    if (url.startsWith('/api/changes/chg-2?')) {
      return jsonResponse({
        id: 'chg-2',
        repoId: 'r1',
        projectId: 'p1',
        authorId: 'u1',
        title: 'SSE pause test',
        status: 'open',
        source: 'feat/sse',
        target: 'main',
        sourceSha: 'aaa',
        targetSha: 'bbb',
        created: '2026-01-01T00:00:00Z',
        comments: [],
        reviews: [],
        checks: [],
        pipeline: null
      });
    }
    return jsonResponse({});
  }) as typeof fetch;

  try {
    // ProjectConversation with active={false} opens no SSE stream
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(ProjectConversation, { projectId: 'p1', active: false })
        )
      );
    });
    assert.equal(sseSignals.length, 0);
    assert.equal(convFetchUrls.length, 0);

    // ChangeView starts on discussion -> opens SSE stream
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(ChangeView, {
            id: 'chg-2',
            onStartJob: () => {},
            onTriggerReload: () => {},
            reloading: false
          })
        )
      );
    });
    assert.equal(sseSignals.length, 1);
    assert.equal(sseSignals[0].url, '/api/changes/chg-2/conversation/events');
    assert.equal(sseSignals[0].signal.aborted, false);

    // Switching to Changes tab aborts the SSE stream
    const changesTab = [...host.querySelectorAll('.tabs button')].find(b => b.textContent?.includes('Changes')) as HTMLButtonElement;
    await act(async () => {
      changesTab.click();
    });
    assert.equal(sseSignals[0].signal.aborted, true);
    assert.equal(sseSignals.length, 1);

    // Switching back to Conversation opens a fresh non-aborted SSE stream
    const convTab = [...host.querySelectorAll('.tabs button')].find(b => b.textContent?.includes('Conversation')) as HTMLButtonElement;
    await act(async () => {
      convTab.click();
    });
    assert.equal(sseSignals.length, 2);
    assert.equal(sseSignals[1].signal.aborted, false);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = origFetch;
    clearApiCache();
    dom.window.close();
  }
});

test('SessionView renders tools via shared renderer, deduplicates loadCheckLog, and navigates in one step', async () => {
  const dom = setupDom('http://localhost/sessions/job-1');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache, emitInvalidate } = await import('../src/web/lib.js');
  const { SessionView } = await import('../src/web/session-view.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const origFetch = globalThis.fetch;
  const counts: Record<string, number> = {};
  const goCalls: any[] = [];
  const setProjectCalls: any[] = [];

  const jobItem = {
    id: 'job-1',
    repoId: 'r1',
    projectId: 'p1',
    projectThreadId: 'thread-1',
    title: 'Session refactor check',
    kind: 'implement',
    status: 'completed',
    prompt: 'Refactor tool rendering',
    created: '2026-01-01T00:00:00Z',
    maxSeq: 12,
    checks: [
      { id: 'chk-sess-1', status: 'failed', hasLog: true, sourceSha: 'abcdef1', created: '2026-01-01T00:00:00Z' }
    ],
    events: [
      // Turn 1: <= 2 tools (1 regular + 1 subagent)
      { seq: 1, type: 'tool', data: { id: 't1', name: 'read_file', args: { path: 'src/a.ts' } } },
      { seq: 2, type: 'tool_result', data: { id: 't1', name: 'read_file', result: 'file-a-contents', isError: false, durationMs: 200 } },
      { seq: 3, type: 'tool', data: { id: 't2', name: 'invoke_subagent', args: { Role: 'Inspector', TypeName: 'research', Prompt: 'Check files' } } },
      { seq: 4, type: 'tool_result', data: { id: 't2', name: 'invoke_subagent', result: 'Inspector done', isError: false } },
      { seq: 5, type: 'text', data: 'First turn summary.' },
      // Turn 2: > 2 tools (3 tools including subagent + error tool)
      { seq: 6, type: 'user', data: { text: 'Run more checks', mode: 'followup' } },
      { seq: 7, type: 'tool', data: { id: 't3', name: 'read_file', args: { path: 'src/b.ts' } } },
      { seq: 8, type: 'tool_result', data: { id: 't3', name: 'read_file', result: 'file-b-contents', isError: false } },
      { seq: 9, type: 'tool', data: { id: 't4', name: 'run_command', args: { command: 'npm test' } } },
      { seq: 10, type: 'tool_result', data: { id: 't4', name: 'run_command', result: 'test failed', isError: true } },
      { seq: 11, type: 'tool', data: { id: 't5', name: 'invoke_subagent', args: { Role: 'Verifier', TypeName: 'self', Prompt: 'Verify' } } },
      { seq: 12, type: 'tool_result', data: { id: 't5', name: 'invoke_subagent', result: 'Verified', isError: false } }
    ]
  };

  clearApiCache();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const key = `${(init?.method || 'GET').toUpperCase()} ${url}`;
    counts[key] = (counts[key] || 0) + 1;
    if (url.includes('/events')) return ssePendingResponse(init?.signal);
    if (url.startsWith('/api/jobs/job-1?view=summary&coalesce=1')) return jsonResponse(structuredClone(jobItem));
    if (url.startsWith('/api/jobs/job-1?view=summary&includeEvents=false')) {
      const { events: _ev, ...meta } = jobItem;
      return jsonResponse(structuredClone(meta));
    }
    if (url === '/api/checks/chk-sess-1/log') return jsonResponse({ log: 'Session check output' });
    return jsonResponse({});
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              go: (...args: any[]) => goCalls.push(args),
              setProject: (...args: any[]) => setProjectCalls.push(args)
            })
          },
          React.createElement(SessionView, { id: 'job-1' })
        )
      );
    });

    // Turn 1 (2 tools) renders inline .trace-tools-list, Turn 2 (3 tools) renders .assistant-tools-disclosure
    const inlineLists = host.querySelectorAll('.trace-tools-list');
    assert.equal(inlineLists.length, 1);
    assert.equal(inlineLists[0].querySelectorAll('.trace-tool, .subagent-card').length, 2);
    assert.match(inlineLists[0].textContent!, /read_file/);
    assert.match(inlineLists[0].textContent!, /research/);

    const disclosures = host.querySelectorAll('details.assistant-tools-disclosure');
    assert.equal(disclosures.length, 1);
    assert.match(disclosures[0].querySelector('.assistant-tools-summary')!.textContent!, /Used 3 tools \(read_file, run_command, invoke_subagent\)/);
    assert.equal(disclosures[0].querySelectorAll('.assistant-tools-list .trace-tool, .assistant-tools-list .subagent-card').length, 3);
    assert.match(disclosures[0].textContent!, /npm test/);
    assert.match(disclosures[0].textContent!, /test failed/);
    assert.match(disclosures[0].textContent!, /self/);

    // Single-step Project conversation navigation (never calls setProject)
    const projConvBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Project conversation')) as HTMLButtonElement;
    assert.ok(projConvBtn);
    await act(async () => {
      projConvBtn.click();
    });
    assert.deepEqual(setProjectCalls, []);
    assert.deepEqual(goCalls, [['home', null, { project: 'p1' }]]);

    // Checks tab deduplicates loadCheckLog
    const checksTab = [...host.querySelectorAll('.tabs button')].find(b => b.textContent?.includes('Checks')) as HTMLButtonElement;
    await act(async () => {
      checksTab.click();
    });
    assert.equal(counts['GET /api/checks/chk-sess-1/log'], 1);
    assert.match(host.textContent!, /Session check output/);

    await act(async () => {
      emitInvalidate({ kinds: ['checks'] });
    });
    assert.equal(counts['GET /api/checks/chk-sess-1/log'], 1);

    const checkCard = host.querySelector('details.check-card') as HTMLDetailsElement;
    await act(async () => {
      checkCard.open = false;
      checkCard.open = true;
    });
    assert.equal(counts['GET /api/checks/chk-sess-1/log'], 1);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = origFetch;
    clearApiCache();
    dom.window.close();
  }
});

test('SessionView routes Project conversation button to workspace chat when workspaceSessionId is present', async () => {
  const dom = setupDom('http://localhost/sessions/job-ws-1');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { SessionView } = await import('../src/web/session-view.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const origFetch = globalThis.fetch;
  const goCalls: any[] = [];
  const jobItem = {
    id: 'job-ws-1',
    repoId: 'r1',
    projectId: 'p1',
    workspaceSessionId: 'ws-1',
    projectThreadId: 'ws-1',
    title: 'Workspace session nav',
    kind: 'implement',
    status: 'completed',
    prompt: 'Inspect repo',
    created: '2026-01-01T00:00:00Z',
    maxSeq: 1,
    checks: [],
    events: [{ seq: 1, type: 'text', data: 'Done.' }],
  };

  clearApiCache();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/events')) return ssePendingResponse(init?.signal);
    if (url.startsWith('/api/jobs/job-ws-1?view=summary')) return jsonResponse(structuredClone(jobItem));
    return jsonResponse({});
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ go: (...args: any[]) => goCalls.push(args) }) },
          React.createElement(SessionView, { id: 'job-ws-1' })
        )
      );
    });
    const projConvBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Project conversation')) as HTMLButtonElement;
    assert.ok(projConvBtn);
    await act(async () => {
      projConvBtn.click();
    });
    assert.deepEqual(goCalls, [['chat', 'ws-1', { project: 'p1' }]]);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = origFetch;
    clearApiCache();
    dom.window.close();
  }
});
