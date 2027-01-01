import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { safeMcpServer } from '../mcp.js';
import { withPipelineSummaries } from '../change-pipeline-summary.js';
import { safeRepository } from '../repository-projection.js';
import {
  isChangeVisibleToUser,
  makeEtag,
  openSseStream,
  sendNotModifiedIfMatch,
  summarizeAdminAction,
  summarizeJob,
  summarizeMcpServer,
  summarizePlugin,
  summarizeResource
} from '../protocol.js';
import { getPublicPreviewOrigin } from '../deployment-preview-settings.js';
import { hasHostConfiguredAuth, isCliProvider, runtime, safeConnection } from '../providers.js';
import {
  admin,
  all,
  canOperate,
  canProject,
  changesSince,
  collectSecrets,
  get,
  onCommittedChange,
  redact,
  redactText,
  redeemInvite,
  searchEvents,
  storeEpoch,
  storeRevision,
  GLOBAL_WORKSPACE_PROJECT_ID,
  type Row
} from '../store.js';
import { enrichWorkspaceSessions, summarizeWorkspaceSession } from '../workspace.js';
import { snippet, str, type AppContext } from './context.js';

export function registerCoreRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/health', () => ({ ok: true, name: 'Orchestra' }));
  app.get('/api/setup', () => ({ initialized: all('users').length > 0 }));

  const attempts = new Map<string, { n: number; until: number }>();
  app.post('/api/redeem', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const key = req.ip;
    const now = Date.now();
    const prev = attempts.get(key);
    if (prev && prev.until <= now) {
      attempts.delete(key);
    } else if (prev && prev.until > now && prev.n >= 20) {
      return reply.code(429).send({ error: 'Too many attempts. Try again in a minute.' });
    }
    if (!attempts.has(key) && attempts.size >= 1024) {
      for (const [k, v] of attempts) {
        if (v.until <= now) attempts.delete(k);
      }
      if (attempts.size >= 1024) {
        const oldest = attempts.keys().next().value;
        if (oldest !== undefined) attempts.delete(oldest);
      }
    }
    const activePrev = attempts.get(key);
    attempts.delete(key);
    attempts.set(key, { n: activePrev && activePrev.until > now ? activePrev.n + 1 : 1, until: now + 60000 });
    const b = ctx.body(req, z.object({ token: str, name: z.string().trim().min(1).max(80) }));
    return redeemInvite(b.token, b.name);
  });

  app.get('/api/me', (req: any) => ({ user: req.user, deviceId: req.device.id }));

  app.get('/api/state', async (req: any, reply) => {
    const u = ctx.user(req);
    const summary = req.query?.view === 'summary';
    const includeProviders = summary ? req.query?.includeProviders === 'true' : true;
    const isAdmin = admin(u);
    const visibleWorkspaceSessions = all('workspaceSessions').filter((s) =>
      s.projectId === GLOBAL_WORKSPACE_PROJECT_ID
        ? isAdmin
        : Boolean(s.projectId && canProject(u, s.projectId))
    );
    const { sessions: enrichedWorkspaceSessions, latestEventTs } = enrichWorkspaceSessions(visibleWorkspaceSessions);
    const previewOrigin = getPublicPreviewOrigin(req.headers.host);
    const etag = makeEtag('state', storeRevision(), latestEventTs, u.id, u.role, u.projects || [], summary ? 'summary' : 'full', includeProviders ? 'p1' : 'p0', previewOrigin);
    if (sendNotModifiedIfMatch(req, reply, etag)) return;
    const visible = (x: Row) => Boolean(x.projectId && canProject(u, x.projectId));
    const r = includeProviders ? await runtime() : undefined;
    const providers = r
      ? await Promise.all(
          r.getProviders().map(async (p) => ({
            id: p.id,
            name: p.name,
            methods: (isAdmin && (await hasHostConfiguredAuth(r, p.id))) || isCliProvider(r, p.id)
              ? []
              : [...(p.auth.apiKey?.login ? ['api_key'] : []), ...(p.auth.oauth ? ['oauth'] : [])],
            models: r.getModels(p.id).map((m) => ({ id: m.id, name: m.name }))
          }))
        )
      : undefined;
    const rawJobs = all('jobs').filter(visible);
    const rawResources = all('resources').filter((r) => visible(r) || (!r.projectId && admin(u)));
    const rawDeployments = all('deployments').filter(visible);
    const awaiting = all('externalOperations').filter(o => visible(o) && o.status === 'awaiting_approval');
    const pendingByTarget = new Map<string, number>();
    for (const o of awaiting) pendingByTarget.set(o.deploymentId, (pendingByTarget.get(o.deploymentId) || 0) + 1);
    const rawConsoles = all('consoles').filter((c) => Boolean(c.projectId && get('projects', c.projectId) && canOperate(u, c.projectId)));
    const rawMcp = all('mcpServers').filter((s) => !s.projectId || canProject(u, s.projectId)).map((s) => safeMcpServer(s, u));
    const rawConnections = all('connections')
      .filter((c) => c.ownerId === u.id || admin(u) || (c.shared && (c.projects || []).some((p: string) => canProject(u, p))))
      .map((c) => safeConnection(c, r));
    return {
      revision: storeRevision(),
      projects: all('projects').filter((p) => canProject(u, p.id)),
      repos: all('repos').filter(visible).map(safeRepository),
      changes: withPipelineSummaries(all('changes').filter(visible)),
      jobs: summary ? rawJobs.map(summarizeJob) : rawJobs,
      workflows: all('workflows').filter(visible).map(({deviceId,watermarkIds,...workflow})=>workflow),
      agents: all('agents').filter((a) => !a.projectId || canProject(u, a.projectId)),
      workspaceSessions: redact(
        enrichedWorkspaceSessions
          .map(summarizeWorkspaceSession)
          .sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')) || a.id.localeCompare(b.id))
      ),
      ...(admin(u)
        ? {
            adminPendingCount: all('adminActions').filter((a) => a.status === 'awaiting_approval').length,
            admin: {
              actions: redact(
                all('adminActions')
                  .sort((a, b) => String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || '')))
                  .slice(0, 200)
                  .map(summarizeAdminAction)
              ),
              plugins: all('adminPlugins').map(summarizePlugin)
            }
          }
        : {}),
      previewOrigin,
      previews: summary ? [] : rawDeployments,
      deployments: rawDeployments,
      consoles: rawConsoles,
      externalPendingCount:
        all('externalDeployments').filter(d => visible(d) && (
          d.status === 'needs_approval' || d.pendingConnectionId || d.revisionStatus === 'authoring' ||
          d.revisionStatus === 'needs_approval' || (d.connectionId && !d.approvedDigest)
        )).length + awaiting.length,
      externalDeployments: all('externalDeployments').filter(visible).map(d => {
        const pendingDeployCount = pendingByTarget.get(d.id) || 0;
        const connectionNeedsApproval = Boolean(
          d.pendingConnectionId || (d.connectionId && get('externalConnections', d.connectionId)?.digest !== d.approvedDigest)
        );
        return { ...d, pendingDeployCount, connectionNeedsApproval,
          pendingApprovalCount: pendingDeployCount + Number(connectionNeedsApproval) };
      }),
      resources: summary ? rawResources.map(summarizeResource) : rawResources,
      mcpServers: summary ? rawMcp.map(summarizeMcpServer) : rawMcp,
      connections: rawConnections,
      ...(providers !== undefined ? { providers } : {})
    };
  });

  app.get('/api/stream', (req: any, reply) => {
    const u = ctx.user(req);
    const deviceId = req.device.id;
    // Keep the visibility context until delivery: membership or an entity's
    // project may change while the batching timer is pending.
    const dirtyChanges = new Map<string, any>();
    let latestRev = storeRevision();
    // Best-effort snapshots of common worker-written kinds, scoped per user.
    // This is not a complete or ordered cross-process change feed: intermediate
    // updates can disappear between polls and revocations are not immediate.
    const polledKinds = ['findings', 'projectSetups', 'jobs', 'resources', 'workflows', 'checks', 'changePipelines', 'adminActions', 'externalDeployments', 'externalOperations', 'externalConnections'] as const;
    const visibleRecords = () => new Map(polledKinds.flatMap((kind) => all(kind)
      .filter((row) => isChangeVisibleToUser({ ...row, kind }, u.id))
      .map((row) => [`${kind}:${row.id}`, { kind, row, value: JSON.stringify(row) }] as const)));
    // Fast-path marker for the heartbeat snapshot diff: storeRevision advances
    // on every committed non-ephemeral change (and on external commits via
    // data_version), so an unchanged revision means the diff below would be
    // identical work. Read before the initial snapshot so a commit landing
    // mid-setup can only cause an extra diff, never a skipped one.
    let lastSnapshotRevision = storeRevision();
    let recordSnapshot = visibleRecords();
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      flushTimer = undefined;
      if (sse.isClosed() || dirtyChanges.size === 0) return;
      const current = get('users', u.id);
      const device = get('devices', deviceId);
      if (!current || current.disabled || !device || device.userId !== u.id) { sse.close(); return; }
      const kinds = new Set<string>();
      const ids = new Set<string>();
      for (const ev of dirtyChanges.values()) {
        // Prefer the current record to avoid publishing a stale project scope
        // after a move. For a deletion retain its last known scope.
        const row = ev.id ? get(ev.kind, ev.id) : undefined;
        const candidate = row ? { ...ev, ...row, kind: ev.kind } : ev;
        if (!isChangeVisibleToUser(candidate, u.id)) continue;
        kinds.add(ev.kind);
        if (ev.id) ids.add(ev.id);
      }
      dirtyChanges.clear();
      if (kinds.size) sse.send({ revision: latestRev, kinds: [...kinds], ids: [...ids].slice(0, 100) }, 'invalidate', latestRev);
    };
    const onChange = (ev: any) => {
      const current = get('users', u.id);
      const device = get('devices', deviceId);
      if (!current || current.disabled || !device || device.userId !== u.id) { sse.close(); return; }
      if (!ev || ev.kind === 'locks' || ev.kind === 'triggers' || ev.kind === 'workspaceLeases' || ev.kind === 'workspaceProcesses' || ev.kind === 'workspaceMigrations') return;
      if (!isChangeVisibleToUser(ev, u.id)) return;
      latestRev = Math.max(latestRev, ev.revision || 0);
      dirtyChanges.set(`${ev.kind}:${ev.id || ''}`, ev);
      if (!flushTimer) {
        flushTimer = setTimeout(flush, 60);
        flushTimer.unref?.();
      }
    };
    const offAuthority = onCommittedChange(onChange);
    const sse = openSseStream(
      reply,
      25000,
      () => {
        if (flushTimer) clearTimeout(flushTimer);
        offAuthority();
      },
      () => {
        const current = get('users', u.id);
        const dev = get('devices', deviceId);
        if (!current || current.disabled || !dev || dev.userId !== current.id) return false;
        // Fast path: all polled kinds are non-ephemeral, so an unchanged store
        // revision since the last full diff means nothing visible to this user
        // can have changed. Pending invalidate batches still flush on their own
        // timer; a moved revision falls through to the replay + diff below.
        const rev = storeRevision();
        if (rev === lastSnapshotRevision) return true;
        lastSnapshotRevision = rev;
        // Ordered replay of anything committed since the last delivered revision.
        // A null result means the cursor is expired (owner restart or retention
        // window passed): fall through to the full authorized snapshot below.
        const missed = changesSince(storeEpoch, latestRev);
        if (missed) {
          for (const entry of missed) onChange(entry);
          // Entries hidden from this user do not advance the cursor in onChange; move
          // it past everything inspected so it cannot fall out of the retained window.
          if (missed.length) latestRev = Math.max(latestRev, missed[missed.length - 1].revision);
        } else {
          // Expired cursor: take a full authorized resync. An invalidate without
          // kinds makes every client refetch all state (which is visibility-scoped
          // server-side); nothing is replayed from an unknown window.
          latestRev = storeRevision();
          dirtyChanges.clear();
          if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
          sse.send({ revision: latestRev, kinds: [], resync: true }, 'invalidate', latestRev);
        }
        const next = visibleRecords();
        for (const [key, entry] of next) {
          if (recordSnapshot.get(key)?.value !== entry.value) onChange({ ...entry.row, kind: entry.kind, revision: storeRevision() });
        }
        for (const [key, entry] of recordSnapshot) {
          if (!next.has(key) && isChangeVisibleToUser({ ...entry.row, kind: entry.kind }, u.id)) {
            onChange({ ...entry.row, kind: entry.kind, revision: storeRevision() });
          }
        }
        recordSnapshot = next;
        return true;
      },
      1000
    );
    sse.send({ revision: latestRev }, 'ready', latestRev);
  });

  app.get('/api/search', (req: any) => {
    const u = ctx.user(req);
    const q = String(req.query?.q || '').trim();
    const limit = Math.min(Math.max(Number(req.query?.limit) || 30, 1), 100);
    if (q.length < 2) return { sessions: [], changes: [], workspaceSessions: [] };
    const needle = q.toLowerCase();
    const secrets = collectSecrets();
    const safeSnippet = (text: unknown) => snippet(redactText(String(text || ''), secrets), needle);
    const visibleJobs = all('jobs').filter((j) => canProject(u, j.projectId)).sort((a, b) => b.updated.localeCompare(a.updated));
    const jobSet = new Set(visibleJobs.map((j) => j.id));
    const eventSnippets = new Map<string, string>();
    for (const ev of searchEvents(q, ['user', 'text', 'result', 'final_text'])) {
      if (!jobSet.has(ev.job) || eventSnippets.has(ev.job)) continue;
      const text = typeof ev.data === 'string' ? ev.data : typeof ev.data?.text === 'string' ? ev.data.text : '';
      const s = safeSnippet(text);
      if (s) eventSnippets.set(ev.job, s);
    }
    const sessions: any[] = [];
    for (const j of visibleJobs) {
      if (sessions.length >= limit) break;
      const titleMatch = safeSnippet(j.title);
      const promptMatch = safeSnippet(j.prompt);
      const evMatch = eventSnippets.get(j.id);
      const matched = promptMatch || evMatch || titleMatch;
      if (matched) sessions.push({ id: j.id, title: redactText(String(j.title || ''), secrets), repoId: j.repoId, projectId: j.projectId, status: j.status, updated: j.updated, snippet: matched });
    }
    const visibleChanges = all('changes').filter((c) => canProject(u, c.projectId)).sort((a, b) => b.updated.localeCompare(a.updated));
    const comments = all('comments');
    const reviews = all('reviews');
    const changes: any[] = [];
    for (const c of visibleChanges) {
      if (changes.length >= limit) break;
      let matched = safeSnippet(c.title) || safeSnippet(c.source) || safeSnippet(c.target);
      if (!matched) {
        for (const cm of comments) {
          if (cm.changeId === c.id) {
            matched = safeSnippet(cm.text);
            if (matched) break;
          }
        }
      }
      if (!matched) {
        for (const rv of reviews) {
          if (rv.changeId === c.id) {
            matched = safeSnippet(rv.body);
            if (matched) break;
          }
        }
      }
      if (matched) changes.push({ id: c.id, title: redactText(String(c.title || ''), secrets), repoId: c.repoId, projectId: c.projectId, status: c.status, updated: c.updated, snippet: matched });
    }
    const visibleWorkspaceSessions = all('workspaceSessions')
      .filter((ws) => canProject(u, ws.projectId))
      .sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
    const visibleWorkspaceIds = visibleWorkspaceSessions.map((ws) => ws.id);
    const workspaceEventSnippets = new Map<string, string>();
    for (const ev of searchEvents(q, ['user', 'result', 'communication', 'child_result', 'text'], 1000, visibleWorkspaceIds)) {
      if (workspaceEventSnippets.has(ev.job)) continue;
      const rawText = typeof ev.data === 'string' ? ev.data : typeof ev.data?.text === 'string' ? ev.data.text : '';
      const safeText = rawText ? redactText(rawText, secrets) : '';
      const s = snippet(safeText, needle);
      if (s) workspaceEventSnippets.set(ev.job, s);
    }
    const workspaceSessions: any[] = [];
    for (const ws of visibleWorkspaceSessions) {
      if (workspaceSessions.length >= limit) break;
      const safeTitle = redactText(String(ws.title || ''), secrets);
      const safeAgentName = redactText(String(ws.agentName || ''), secrets);
      const titleMatch = snippet(safeTitle, needle);
      const agentMatch = snippet(safeAgentName, needle);
      const evMatch = workspaceEventSnippets.get(ws.id);
      const matched = titleMatch || evMatch || agentMatch;
      if (matched) {
        workspaceSessions.push({
          id: ws.id,
          title: safeTitle,
          agentName: safeAgentName,
          projectId: ws.projectId,
          scopeId: ws.scopeId,
          status: ws.status,
          mode: ws.mode,
          pinned: Boolean(ws.pinned),
          archived: Boolean(ws.archived),
          updated: ws.updated,
          created: ws.created,
          snippet: matched
        });
      }
    }
    return { sessions, changes, workspaceSessions };
  });
}
