import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { register } from 'node:module';
import React from 'react';
import { Activity, GitPullRequest, Home, Rocket, Terminal, Zap } from 'lucide-react';
import { mountWithJsdom } from './helpers/jsdom-react.js';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

test('buildPrimaryNav exposes Home, Changes, Task Runs, Deployments, Consoles (when canEdit !== false), and Automations with expected active state', async () => {
  const { buildPrimaryNav, buildSystemNav } = await import('../src/web/main.js');

  const onHome = buildPrimaryNav({ page: 'home', entityId: null, project: 'all' });
  assert.deepEqual(
    onHome.map((i) => i.id),
    ['home', 'changes', 'sessions', 'deployments', 'consoles', 'automations']
  );
  assert.equal(onHome.find((i) => i.id === 'consoles')?.icon, Terminal);
  assert.equal(onHome.find((i) => i.id === 'home')?.icon, Home);
  assert.equal(onHome.find((i) => i.id === 'home')?.active, true);
  assert.equal(onHome.find((i) => i.id === 'changes')?.icon, GitPullRequest);
  assert.equal(onHome.find((i) => i.id === 'sessions')?.icon, Activity);
  assert.equal(onHome.find((i) => i.id === 'deployments')?.icon, Rocket);
  assert.equal(onHome.find((i) => i.id === 'automations')?.icon, Zap);

  const onChangeDetail = buildPrimaryNav({ page: 'changes', entityId: 'chg-1', project: 'all' });
  assert.equal(onChangeDetail.find((i) => i.id === 'changes')?.active, true);
  assert.equal(onChangeDetail.find((i) => i.id === 'home')?.active, false);

  const onConsoles = buildPrimaryNav({ page: 'consoles', entityId: 'con-1', project: 'all' });
  assert.equal(onConsoles.find((i) => i.id === 'consoles')?.active, true);

  const forViewer = buildPrimaryNav({ page: 'home', entityId: null, project: 'all', canEdit: false });
  assert.deepEqual(
    forViewer.map((i) => i.id),
    ['home', 'changes', 'sessions', 'deployments', 'automations']
  );

  const onAutomations = buildPrimaryNav({ page: 'automations', entityId: null, project: 'all' });
  assert.equal(onAutomations.find((i) => i.id === 'automations')?.active, true);

  const sys = buildSystemNav({ page: 'settings', entityId: null });
  assert.deepEqual(
    sys.map((i) => i.id),
    ['repositories', 'agents', 'settings']
  );
  assert.equal(sys.find((i) => i.id === 'settings')?.active, true);
});

test('App renders unified single sidebar (no icon rail, no project dropdown, no double sidebar on /chat), sorts projects by activity, and routes Settings to ?tab=approvals', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/stream')) return new Response('Not found', { status: 404 });
    if (url.endsWith('/api/me')) {
      return new Response(JSON.stringify({ user: { id: 'u1', name: 'Owner', role: 'owner' } }), { status: 200 });
    }
    if (url.includes('/api/state')) {
      return new Response(
        JSON.stringify({
          revision: 2,
          projects: [
            { id: 'p-older', name: 'Older Project', created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z' },
            { id: 'p-active', name: 'Active Project', created: '2026-01-02T00:00:00Z', updated: '2026-01-02T00:00:00Z' }
          ],
          repos: [{ id: 'r1', projectId: 'p-active', name: 'api', status: 'ready' }],
          changes: [
            { id: 'c1', projectId: 'p-active', repoId: 'r1', title: 'Fix auth', status: 'open', conflict: true, updated: '2026-12-07T10:00:00Z' }
          ],
          jobs: [
            { id: 'j1', projectId: 'p-active', repoId: 'r1', title: 'Run tests', status: 'running', updated: '2026-12-08T10:00:00Z' }
          ],
          workflows: [],
          workspaceSessions: [
            {
              id: 'ws-1',
              projectId: 'p-active',
              title: 'Refactor auth middleware',
              agentName: 'Orchestra',
              mode: 'host',
              status: 'idle',
              pinned: true,
              archived: false,
              pendingApprovalCount: 1,
              lastActivity: '2026-12-08T12:00:00Z',
              created: '2026-12-08T11:00:00Z',
              updated: '2026-12-08T12:00:00Z'
            },
            {
              id: 'ws-child',
              projectId: 'p-active',
              parentSessionId: 'ws-1',
              title: 'Subtask check',
              agentName: 'Ada',
              mode: 'host',
              status: 'idle',
              pinned: false,
              archived: false,
              pendingApprovalCount: 0,
              lastActivity: '2026-12-08T11:30:00Z',
              created: '2026-12-08T11:20:00Z',
              updated: '2026-12-08T11:30:00Z'
            }
          ],
          connections: [],
          deployments: [{ id: 'd1', projectId: 'p-active', repoId: 'r1', status: 'running' }],
          consoles: [
            { id: 'c1', projectId: 'p-active', repoId: 'r1', status: 'running' },
            { id: 'c2', projectId: 'p-active', repoId: 'r1', status: 'starting' },
            { id: 'c3', projectId: 'p-active', repoId: 'r1', status: 'stopped' }
          ],
          previews: [],
          resources: [],
          agents: [],
          mcpServers: [],
          adminPendingCount: 3,
          admin: { actions: [], plugins: [] }
        }),
        { status: 200 }
      );
    }
    if (url.endsWith('/connections')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.includes('/api/workspace/projects/')) {
      return new Response(
        JSON.stringify({
          sessions: [
            {
              id: 'ws-1',
              projectId: 'p-active',
              title: 'Refactor auth middleware',
              agentName: 'Orchestra',
              mode: 'host',
              status: 'idle',
              pinned: true,
              archived: false,
              pendingApprovalCount: 1,
              lastActivity: '2026-12-08T12:00:00Z'
            }
          ],
          scopes: [],
          agents: [],
          sandbox: { available: false }
        }),
        { status: 200 }
      );
    }
    if (url.includes('/api/workspace/sessions/ws-1')) {
      return new Response(
        JSON.stringify({
          session: {
            id: 'ws-1',
            projectId: 'p-active',
            title: 'Refactor auth middleware',
            agentName: 'Orchestra',
            mode: 'host',
            status: 'idle'
          },
          turns: [],
          events: [],
          next: 0,
          hasMore: false,
          approvals: []
        }),
        { status: 200 }
      );
    }
    if (url.includes('/api/workspace/actions')) {
      return new Response(JSON.stringify({ actions: [] }), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }) as typeof fetch;

  const { clearApiCache } = await import('../src/web/lib.js');
  clearApiCache();
  const { App } = await import('../src/web/main.js');
  const ctx = await mountWithJsdom(() => React.createElement(App), {
    url: 'http://localhost/',
    rootId: 'app-test-root',
    innerWidth: 1280,
    beforeRender: ({ dom }) => {
      dom.window.localStorage.setItem('relay.device', 'test-token');
    }
  });
  const { dom, host, act } = ctx;

  try {
    await ctx.wait(30);

    // Unified single sidebar: no icon rail, no project <select> dropdown
    assert.equal(host.querySelector('aside.sidebar-rail'), null, 'Old icon rail must be removed');
    const sidebar = host.querySelector('aside.sidebar') as HTMLElement;
    assert.ok(sidebar, 'Expected unified sidebar');
    assert.equal(sidebar.querySelector('select.project-select'), null, 'Sidebar must not render a project <select> dropdown');

    // Home page renders Home Command Center (NOT ChatWorkspace)
    assert.ok(host.querySelector('.home-page'), 'Root / must render HomePage command center');
    assert.equal(host.querySelector('.ws-workbench'), null, 'Root / must not render ChatWorkspace');

    // Primary nav badges & attention dot
    const changesBtn = [...sidebar.querySelectorAll('.nav-item')].find((b) =>
      b.textContent?.includes('Changes')
    ) as HTMLButtonElement;
    assert.ok(changesBtn);
    assert.ok(changesBtn.querySelector('.sb-attention-dot'), 'Changes should show amber attention indicator for conflict');
    assert.equal(changesBtn.querySelector('.nav-badge')?.textContent?.trim(), '1');

    const consolesBtn = [...sidebar.querySelectorAll('.nav-item')].find((b) =>
      b.textContent?.includes('Consoles')
    ) as HTMLButtonElement;
    assert.ok(consolesBtn);
    assert.equal(consolesBtn.querySelector('.nav-badge.tone-live')?.textContent?.trim(), '2');

    // Projects list sorted by real activity: Active Project BEFORE Older Project
    const projectNames = [...sidebar.querySelectorAll('.sb-project-name')].map((el) => el.textContent?.trim());
    assert.deepEqual(projectNames, ['Active Project', 'Older Project', 'Global Admin']);

    // Continue Working shows cross-project conversation and clicking navigates to /chat/:id?project=:projectId
    const convHeaderOnHome = sidebar.querySelector('.sidebar-section-header > span');
    assert.equal(convHeaderOnHome?.textContent?.trim(), 'Continue Working');
    const convBtn = [...sidebar.querySelectorAll('.sb-conv-card')].find((b) =>
      b.textContent?.includes('Refactor auth middleware')
    ) as HTMLButtonElement;
    assert.ok(convBtn, 'Continue Working should list recent workspace session');
    await act(async () => {
      convBtn.click();
    });
    await ctx.wait(20);
    assert.equal(dom.window.location.pathname, '/chat/ws-1');
    assert.equal(dom.window.location.search, '?project=p-active');

    // On /chat, ChatWorkspace hides its internal SessionSidebar (no double sidebar!)
    assert.equal(host.querySelectorAll('aside.sidebar').length, 1, 'Only one unified sidebar should exist on /chat');
    assert.equal(host.querySelector('.ws-sidebar'), null, 'Second SessionSidebar must not render inside App');
    assert.ok(host.querySelector('.ws-workbench.ws-no-sidebar'), 'Workbench should use single-sidebar layout');

    // Inline 2-pill toggle (All | Active Project) in sidebar uses concise "Chats" label and switches to project tree mode
    const convHeaderOnChat = sidebar.querySelector('.sidebar-section-header > span');
    assert.equal(
      convHeaderOnChat?.textContent?.trim(),
      'Chats',
      'Expected concise Chats header label when scope toggle is rendered'
    );
    const projectScopeTab = [...sidebar.querySelectorAll('.sb-scope-pill')].find((b) =>
      b.textContent?.includes('Active Project')
    ) as HTMLButtonElement;
    assert.ok(projectScopeTab, 'Expected inline project conversation scope toggle on /chat');
    await act(async () => {
      projectScopeTab.click();
    });
    assert.ok(sidebar.querySelector('.sb-project-tree'), 'Project tree view should render inside unified sidebar');
    assert.ok(sidebar.querySelector('input[aria-label="Filter project conversations"]'));

    // Settings badge routes directly to ?tab=approvals
    const settingsBtn = [...sidebar.querySelectorAll('.nav-item')].find((b) =>
      b.textContent?.includes('Settings')
    ) as HTMLButtonElement;
    assert.equal(settingsBtn.querySelector('.nav-badge.tone-warn')?.textContent?.trim(), '3');
    await act(async () => {
      settingsBtn.click();
    });
    assert.equal(dom.window.location.pathname, '/settings');
    assert.equal(dom.window.location.search, '?tab=approvals');
  } finally {
    globalThis.fetch = originalFetch;
    await ctx.unmount();
  }
});

function extractCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `Missing CSS rule block for "${selector}"`);
  return match[1];
}

test('style.css enforces unified sidebar height bounds, non-shrinking flex scroll sections, specificity, and mobile drawer padding', () => {
  const css = readFileSync(join(process.cwd(), 'src/web/style.css'), 'utf8');

  // 1. Desktop shell & sidebar bounded to 100dvh viewport row
  const shellRule = extractCssBlock(css, '.shell');
  assert.match(shellRule, /grid-template-rows:\s*minmax\(0,\s*1fr\);/);

  const sidebarRule = extractCssBlock(css, '.sidebar');
  assert.match(sidebarRule, /height:\s*100%;/);
  assert.match(sidebarRule, /min-height:\s*0;/);
  assert.match(sidebarRule, /overflow:\s*hidden;/);
  assert.doesNotMatch(sidebarRule, /overflow:\s*visible;/);

  const workspaceMainRule = extractCssBlock(css, '.workspace-main');
  assert.match(workspaceMainRule, /height:\s*100%;/);
  assert.match(workspaceMainRule, /min-height:\s*0;/);

  const workspaceMainFillRule = extractCssBlock(css, '.workspace-main-assistant,\n.workspace-main-fill');
  assert.match(workspaceMainFillRule, /height:\s*100%;/);
  assert.match(workspaceMainFillRule, /min-height:\s*0;/);

  // 2. Non-shrinking sidebar chrome & scrollable sections inside .sidebar-scroll
  const sidebarScrollRule = extractCssBlock(css, '.sidebar-scroll');
  assert.match(sidebarScrollRule, /overscroll-behavior:\s*contain;/);

  const sidebarScrollChildrenRule = extractCssBlock(css, '.sidebar-scroll > *');
  assert.match(sidebarScrollChildrenRule, /flex-shrink:\s*0;/);

  const sidebarSectionRule = extractCssBlock(css, '.sidebar-section');
  assert.match(sidebarSectionRule, /flex-shrink:\s*0;/);

  const sidebarTopRule = extractCssBlock(css, '.sidebar-top');
  assert.match(sidebarTopRule, /flex-shrink:\s*0;/);

  const sidebarSearchRule = extractCssBlock(css, '.sidebar-search');
  assert.match(sidebarSearchRule, /flex-shrink:\s*0;/);

  const sidebarFooterRule = extractCssBlock(css, '.sidebar-footer');
  assert.match(sidebarFooterRule, /flex-shrink:\s*0;/);
  assert.match(sidebarFooterRule, /gap:\s*8px;/);

  const userAvatarRule = extractCssBlock(css, '.user-avatar');
  assert.match(userAvatarRule, /flex-shrink:\s*0;/);

  // 3. Header & scope toggle single-line protection
  const sectionHeaderRule = extractCssBlock(css, '.sidebar-section-header');
  assert.match(sectionHeaderRule, /gap:\s*6px;/);
  assert.match(sectionHeaderRule, /min-width:\s*0;/);

  const scopeToggleRule = extractCssBlock(css, '.sb-scope-toggle');
  assert.match(scopeToggleRule, /flex-shrink:\s*0;/);

  // 4. .icon-btn.sb-new-chat-btn specificity beats .icon-btn
  const newChatBtnRule = extractCssBlock(css, '.icon-btn.sb-new-chat-btn');
  assert.match(newChatBtnRule, /background:\s*var\(--accent-soft\);/);
  const newChatBtnHoverRule = extractCssBlock(css, '.icon-btn.sb-new-chat-btn:hover:not(:disabled)');
  assert.match(newChatBtnHoverRule, /background:\s*var\(--accent\);/);
  assert.doesNotMatch(css, /(?:^|\n)\.sb-new-chat-btn\s*\{/);

  // 5. Mobile drawer preserves padding while sliding off-screen
  const mobileMediaMatch = css.match(/@media\s*\(max-width:\s*820px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(mobileMediaMatch, 'Missing @media (max-width: 820px) block');
  const mobileCollapsedMatch = mobileMediaMatch[1].match(
    /\.shell\.sidebar-collapsed\s+\.sidebar\s*\{([\s\S]*?)\}/
  );
  assert.ok(mobileCollapsedMatch, 'Missing mobile .shell.sidebar-collapsed .sidebar rule');
  assert.match(mobileCollapsedMatch[1], /padding:\s*10px;/);
});
