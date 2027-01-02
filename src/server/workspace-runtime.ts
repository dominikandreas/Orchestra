import { workspaceProfile } from './orchestra-mcp-registry.js';
import { recordActivity, recordToolCall } from './provider-activity.js';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  all,
  get,
  put,
  del,
  event,
  coalescedEvent,
  flushEvents,
  eventBus,
  redact,
  dataDir,
  admin,
  waitForStoreCondition,
  GLOBAL_WORKSPACE_PROJECT_ID,
  type Row
} from './store.js';
import {
  buildRestartContinuationPrompt,
  claimRestartCandidates,
  formatPromptsAndSkills,
  formatWorkspaceMemorySections
} from './agent-context.js';
import { notifyWatchMonitor, setWatchKindActive } from './agent-jobs.js';
import { renderWorkspaceAgyGuidance, renderWorkspacePrompt } from './assistant-rules.js';
import {
  isAllowedWorkspaceModel,
  protectExtensionProviderRegistrations,
  recordModelContextWindow,
  usable,
  workspaceModelRuntime
} from './providers.js';
import { attachAgyBridge, createAgyToolBridge, type AgyToolSpec, type AgyTurnBridge } from './agy-bridge.js';
import { connectMcpServers, selectRuntimeMcpServers, type ActiveMcpSession } from './mcp.js';
import {
  access,
  resolveScope,
  acquireLease,
  releaseLease,
  initializeMemory,
  readMemory,
  checkoutPath,
  inside,
  virtualGlobalProject
} from './workspace-data.js';
import { packageManager, pluginPaths } from './admin-control.js';
import {
  stopTrackedProcess,
  removeContainer,
  executeProcess,
  sandboxAvailability,
} from './workspace-process.js';
import {
  type ActiveTurnState,
  active,
  mutatingSessions,
  isClosing,
  setClosing,
  registerPumpTrigger,
  waitForActiveDrain,
  validateThinkingLevel,
  guardTurnAccess,
  guard,
  communicate,
} from './workspace-turn-state.js';
import {
  acknowledgeDeliveries,
} from './workspace-transcripts.js';
import { workspaceTools } from './workspace-tools.js';
import { defaultSandboxImage } from './sandbox-image.js';

export { allEvents } from './store.js';
export {
  executeProcess,
  executeProcessDetailed,
  sandboxAvailability,
  resetSandboxAvailabilityCacheForTest,
  expireSandboxAvailabilityCacheForTest,
  type ProcessExecutionResult,
  type ProcessFailureKind
} from './workspace-process.js';
export {
  type WorkspaceImageInput,
  type WorkspaceAttachmentInput,
  THINKING_LEVELS,
  type ThinkingLevel,
  sessionPublic,
  createSession,
  guard,
  guardTurnAccess,
  startTurn,
  communicate,
  cancelSession
} from './workspace-turn-state.js';
export {
  resolveWorkspaceSessionFile,
  getSessionTokensAndCompactions,
  editTurn,
  deleteTurn,
  forkSession,
  compactSession,
  deleteSession
} from './workspace-transcripts.js';
export { decideWorkspaceApproval, workspaceTools } from './workspace-tools.js';

const LEASE_WAIT_KINDS = [
  'workspaceLeases',
  'workspaceTurns',
  'workspaceSessions',
  'workspaceScopes',
  'users',
  'devices',
  'projects',
  'connections'
] as const;

const GUARD_WATCH_KINDS = new Set([
  'users',
  'devices',
  'projects',
  'workspaceSessions',
  'workspaceTurns',
  'workspaceScopes',
  'connections'
]);

/** A checkout stays quarantined if an orphan cannot be positively stopped. Never replay tools. */
export async function recoverWorkspace() {
  if (active.size) throw Error('Cannot recover workspace while turns are active');
  setClosing(false);
  setWatchKindActive('workspace', true);
  const unsafe = new Set<string>();
  for (const process of all('workspaceProcesses')) {
    try {
      await stopTrackedProcess(process);
      del('workspaceProcesses', process.id);
    } catch {
      unsafe.add(process.turnId);
    }
  }
  for (const t of all('workspaceTurns').filter((t) => t.container)) {
    try {
      await removeContainer(t.container);
      put('workspaceTurns', { id: t.id, container: null });
    } catch {
      unsafe.add(t.id);
    }
  }
  for (const t of all('workspaceTurns').filter((t) => ['queued', 'running'].includes(t.status))) {
    put('workspaceTurns', {
      id: t.id,
      status: 'interrupted',
      error: 'Service restarted. Tools were not replayed; send a new message to resume.',
      interruptedByRestart: true,
      restartPending: !unsafe.has(t.id)
    });
    if (get('workspaceSessions', t.sessionId)) {
      put('workspaceSessions', { id: t.sessionId, status: 'interrupted' });
      event(t.sessionId, 'status', { turnId: t.id, status: 'interrupted' });
    }
  }
  for (const a of all('adminActions').filter((r) => r.workspaceSessionId && r.status === 'running')) {
    put('adminActions', {
      id: a.id,
      status: 'interrupted',
      error: 'Service restarted. Inspect the result before submitting a new action.',
      finished: new Date().toISOString()
    });
  }
  for (const l of all('workspaceLeases')) {
    if (unsafe.has(l.turnId)) put('workspaceLeases', { id: l.id, quarantined: true });
    else del('workspaceLeases', l.id);
  }
  for (const a of all('workspaceApprovals').filter((a) => ['pending', 'approved'].includes(a.status))) {
    put('workspaceApprovals', { id: a.id, status: 'expired' });
  }
}

export function resumeInterruptedWorkspaceTurns() {
  if (isClosing()) return [];
  setWatchKindActive('workspace', true);
  const candidates = claimRestartCandidates({
    kind: 'workspaceTurns',
    groupKey: 'sessionId',
    depthExceededError: 'Service restarted repeatedly; send a new message to resume.',
    shouldSkip: (sessionId, claimed) =>
      !sessionId ||
      !claimed.projectId ||
      !claimed.authorId ||
      !claimed.deviceId ||
      all('workspaceTurns').some(
        (x) =>
          x.sessionId === sessionId &&
          x.id !== claimed.id &&
          (String(x.created || '') > String(claimed.created || '') || ['queued', 'running'].includes(x.status))
      )
  });
  const queuedTurns: Row[] = [];
  for (const claimed of candidates) {
    const s = get('workspaceSessions', claimed.sessionId);
    if (!s || s.projectId !== claimed.projectId || s.status === 'cancelled') continue;
    try {
      access(claimed.authorId, claimed.deviceId, s.projectId, true);
    } catch {
      put('workspaceTurns', {
        id: claimed.id,
        error: 'Service restarted; automatic continuation skipped because workspace access is unavailable.'
      });
      continue;
    }
    if (s.scopeId) {
      const scope = get('workspaceScopes', s.scopeId);
      if (!scope || scope.projectId !== s.projectId || scope.revision !== claimed.scopeRevision) {
        put('workspaceTurns', {
          id: claimed.id,
          error: 'Service restarted; automatic continuation skipped because subproject mapping changed.'
        });
        continue;
      }
      const rawRoot = checkoutPath(scope.repoId);
      const root = existsSync(rawRoot) ? realpathSync(rawRoot) : rawRoot;
      if (all('workspaceLeases').some((l) => l.quarantined && (inside(l.root, root) || inside(root, l.root)))) {
        put('workspaceTurns', {
          id: claimed.id,
          error: 'Service restarted; checkout is quarantined and cannot resume automatically.'
        });
        continue;
      }
    }
    if (!claimed.connectionId || !claimed.model || !usable(claimed.connectionId, claimed.authorId, s.projectId)) {
      put('workspaceTurns', {
        id: claimed.id,
        error: 'Service restarted; automatic continuation skipped because the model provider is unavailable.'
      });
      continue;
    }
    const sessionActions = all('adminActions').filter(
      (a) => a.workspaceSessionId === s.id || (claimed.id && a.workspaceTurnId === claimed.id)
    );
    const pendingApprovalIds = sessionActions.filter((a) => a.status === 'awaiting_approval').map((a) => a.id);
    const interruptedActionIds = sessionActions
      .filter(
        (a) =>
          a.status === 'interrupted' && (!claimed.created || String(a.updated || a.created) >= String(claimed.created))
      )
      .map((a) => a.id);
    const message = claimed.promptPersisted
      ? buildRestartContinuationPrompt({
          kind: 'workspace',
          pendingApprovalIds,
          interruptedActionIds
        })
      : String(claimed.message || '');
    const forwardMedia = !claimed.promptPersisted;
    const forwardedImages =
      forwardMedia && Array.isArray(claimed.images) && claimed.images.length ? claimed.images : undefined;
    const forwardedAttachments =
      forwardMedia && Array.isArray(claimed.attachments) && claimed.attachments.length ? claimed.attachments : undefined;
    if (!message.trim() && !forwardedImages && !forwardedAttachments) continue;

    const thinkingLevel = validateThinkingLevel(claimed.thinkingLevel) ?? validateThinkingLevel(s.thinkingLevel) ?? 'off';
    const nextTurn = put('workspaceTurns', {
      sessionId: s.id,
      projectId: s.projectId,
      authorId: claimed.authorId,
      deviceId: claimed.deviceId,
      scopeRevision: claimed.scopeRevision,
      message,
      ...(forwardedImages ? { images: forwardedImages } : {}),
      ...(forwardedAttachments ? { attachments: forwardedAttachments } : {}),
      connectionId: claimed.connectionId,
      model: claimed.model,
      thinkingLevel,
      allowEdits: claimed.allowEdits === true,
      allowCommands: claimed.allowCommands === true,
      status: 'queued',
      ...(claimed.watchId ? { watchId: claimed.watchId } : {}),
      ...(claimed.watchDepth !== undefined ? { watchDepth: claimed.watchDepth } : {}),
      resumedFromTurnId: claimed.id,
      restartDepth: (claimed.restartDepth || 0) + 1,
      isRestartContinuation: Boolean(claimed.promptPersisted)
    });
    put('workspaceTurns', { id: claimed.id, error: null, continuedByTurnId: nextTurn.id });
    put('workspaceSessions', {
      id: s.id,
      status: 'queued',
      connectionId: claimed.connectionId,
      model: claimed.model,
      thinkingLevel
    });
    event(s.id, 'status', { turnId: nextTurn.id, status: 'queued', agentName: s.agentName, resumedFromTurnId: claimed.id });
    queuedTurns.push(nextTurn);
  }
  if (queuedTurns.length) schedulePump();
  return queuedTurns;
}

export async function shutdownWorkspace() {
  setClosing(true);
  setWatchKindActive('workspace', false);
  for (const t of all('workspaceTurns').filter((t) => t.status === 'queued')) {
    put('workspaceTurns', {
      id: t.id,
      status: 'interrupted',
      error: 'Service stopped; continuing automatically on restart.',
      interruptedByRestart: true,
      restartPending: true
    });
    if (get('workspaceSessions', t.sessionId)) {
      put('workspaceSessions', { id: t.sessionId, status: 'interrupted' });
      event(t.sessionId, 'status', { turnId: t.id, status: 'interrupted' });
    }
  }
  for (const a of active.values()) {
    a.abort.abort();
    void a.session?.abort();
  }
  await waitForActiveDrain(3000);
  flushEvents();
}

let pumping = false;
let pumpPending = false;
let pumpScheduled = false;

function schedulePump() {
  if (isClosing()) return;
  pumpPending = true;
  if (pumping || pumpScheduled) return;
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    void pump();
  });
}

registerPumpTrigger(schedulePump);

export async function pump() {
  if (pumping || isClosing()) {
    if (pumping && !isClosing()) pumpPending = true;
    return;
  }
  pumping = true;
  pumpPending = false;
  try {
    for (const turn of all('workspaceTurns').filter((t) => t.status === 'queued')) {
      if (mutatingSessions.has(turn.sessionId)) continue;
      const s = get('workspaceSessions', turn.sessionId);
      if (!s || s.status === 'cancelled') continue;
      // A parent always yields before its child starts, including chat-only parents.
      if (
        s.parentSessionId &&
        all('workspaceTurns').some((t) => t.sessionId === s.parentSessionId && ['queued', 'running'].includes(t.status))
      ) {
        continue;
      }
      if (active.has(turn.id)) continue;
      const state: ActiveTurnState = { abort: new AbortController() };
      active.set(turn.id, state);
      state.promise = runTurn(turn, state).catch(() => {});
    }
  } finally {
    pumping = false;
    if (pumpPending && !isClosing()) {
      schedulePump();
    }
  }
}

async function runTurn(turn: Row, state: ActiveTurnState) {
  let session: any,
    manager: SessionManager | undefined,
    mapping: Awaited<ReturnType<typeof resolveScope>>,
    container: string | undefined,
    agyBridge: AgyTurnBridge | undefined,
    mcpSession: ActiveMcpSession | undefined,
    watch: ReturnType<typeof setInterval> | undefined,
    onWatchChange: ((ev: any) => void) | undefined,
    leased = false,
    started = false;
  const signal = state.abort.signal;
  try {
    access(turn.authorId, turn.deviceId, turn.projectId, true);
    const s = get('workspaceSessions', turn.sessionId);
    if (!s || s.status === 'cancelled') return;
    const isGlobal = s.projectId === GLOBAL_WORKSPACE_PROJECT_ID;
    mapping = await resolveScope(s.projectId, s.scopeId);
    if (isClosing() || get('workspaceTurns', turn.id)?.status !== 'queued' || signal.aborted) return;
    if (mapping) {
      const acquired = await waitForStoreCondition({
        kinds: LEASE_WAIT_KINDS,
        fallbackIntervalMs: 3000,
        signal,
        check: () => {
          if (isClosing() || signal.aborted || get('workspaceTurns', turn.id)?.status !== 'queued') {
            return 'stop' as const;
          }
          guardTurnAccess(turn, ['queued']);
          return acquireLease(mapping!.root, turn.id) ? ('acquired' as const) : false;
        }
      });
      if (acquired !== 'acquired') return;
      leased = true;
    }
    started = true;
    put('workspaceTurns', { id: turn.id, status: 'running', provider: get('connections', turn.connectionId)?.provider, started: new Date().toISOString() });
    if (get('workspaceSessions', s.id)) {
      put('workspaceSessions', { id: s.id, status: 'running' });
      event(s.id, 'status', { turnId: turn.id, status: 'running', agentName: s.agentName });
    }
    guard(turn);
    const checkGuard = () => {
      try {
        guard(turn);
      } catch {
        state.abort.abort();
        void session?.abort();
      }
    };
    onWatchChange = (ev: any) => {
      if (ev && GUARD_WATCH_KINDS.has(ev.kind)) checkGuard();
    };
    eventBus.on('change', onWatchChange);
    watch = setInterval(checkGuard, 5000);
    watch.unref?.();
    const projectOrVirtual = isGlobal ? virtualGlobalProject() : get('projects', s.projectId)!;
    await initializeMemory(projectOrVirtual);
    guard(turn);
    const memory = readMemory(s);
    event(s.id, 'context', {
      turnId: turn.id,
      agentName: s.agentName,
      mode: s.mode,
      files: memory.map(({ content, ...r }) => r),
      scopeId: s.scopeId
    });
    if (s.mode === 'sandbox') {
      if (!mapping) throw Error('Sandbox requires a mapped subproject');
      const available = await sandboxAvailability({ refresh: true });
      if (!available.available) throw Error(available.reason);
      container = `orchestra-chat-${turn.id}`;
      put('workspaceTurns', { id: turn.id, container });
      const args = [
        'run',
        '-d',
        '--name',
        container,
        '--label',
        'relay.managed=true',
        '--network=none',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,nosuid,nodev,size=128m',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--init',
        '--pids-limit=1024',
        '--memory=2g',
        '--cpus=2',
        '--user',
        `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
        '--mount',
        `type=bind,source=${mapping.cwd},target=/workspace`
      ];
      // Never bind-mount host .git metadata into the sandbox: startSandbox() masks
      // /workspace/.git with an empty read-only overlay (accepted trade-off —
      // Git inside the sandbox does not work; host side performs Git operations).
      args.push('--workdir', '/workspace', '--env', 'HOME=/tmp', defaultSandboxImage(), 'sleep', 'infinity');
      await executeProcess('docker', args, dataDir, signal, 30000);
    }
    guard(turn);
    if (signal.aborted) throw Error('Execution cancelled');
    const mr = await workspaceModelRuntime(turn.connectionId),
      c = get('connections', turn.connectionId)!;
    const model = mr.getModel(c.provider, turn.model);
    if (!model || !isAllowedWorkspaceModel(c, model)) {
      throw Error('Selected network model unavailable in workspace');
    }
    recordModelContextWindow(c.provider, model);

    const dir = join(dataDir, 'workspace-sessions', s.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const currentUser = guard(turn).user;
    const projectRepos = isGlobal ? [] : all('repos').filter((r) => r.projectId === s.projectId);
    const { effectiveIdentity, memoryBlock } = formatWorkspaceMemorySections(s, memory);
    const scopedResources = all('resources').filter(
      (r) => r.active && r.kind !== 'extension' && (!r.projectId || r.projectId === s.projectId)
    );
    const { promptSection, skillSection } = formatPromptsAndSkills(scopedResources, {
      hasSkillTool: !s.parentSessionId,
      includeSkillsInlineMaxChars: 0
    });
    const resourcesBlock = [promptSection, skillSection].filter(Boolean).join('\n\n');
    const automation = s.automationId && get('workflows',s.automationId);
    const buildTurnPrompt = (externalMcpServers?: ActiveMcpSession['connectedServers']) => {
      const { systemPrompt } = renderWorkspacePrompt({
        agentName: s.agentName,
        effectiveIdentity,
        projectId: s.projectId,
        projectName: projectOrVirtual?.name,
        scopeId: s.scopeId,
        repoId: mapping?.repo?.id,
        repoNames: projectRepos.map((r) => `${r.name} (${r.id}, base=${r.base})`),
        mode: s.mode,
        permissionMode: s.permissionMode || 'manual',
        allowEdits: Boolean(turn.allowEdits),
        allowCommands: Boolean(turn.allowCommands),
        parentSessionId: s.parentSessionId,
        changeId: s.changeId,
        conversationScope: s.conversationScope,
        hasSelfRepo: projectRepos.some((r) => r.self),
        isAdmin: !s.automationId && admin(currentUser),
        isGlobal,
        memoryBlock,
        resourcesBlock,
        ...(externalMcpServers?.length ? { externalMcpServers } : {})
      });
      return !s.automationId ? systemPrompt : systemPrompt + '\n\n## Observer automation\n' +
        'This is a persistent Observer conversation. Only inspection, findings and your own agent memory are available. ' +
        'Never merge, deploy or change settings. Discuss proposals, verify outcomes and remember persistent instructions. ' +
        'Current tier: ' + (automation?.enabled ? automation.autonomyTier : 'propose') + '. ' +
        'Safe tiers can apply inactive skills and knowledge appends via propose_finding. Only auto_changes may also prepare high-confidence, evidenced changes.';
    };
    let prompt = buildTurnPrompt();
    const capabilityProfile = workspaceProfile(s);
    if (s.automationId && (c.provider === 'agy' || (model as any).api === 'agy-runner'))
      throw Error('Observer automations require a network model');
    const loadAdminExtensions = capabilityProfile === 'orchestrator' && s.mode === 'host' && admin(currentUser);
    let additionalExtensionPaths: string[] = [];
    let additionalSkillPaths: string[] = [];
    let additionalPromptTemplatePaths: string[] = [];
    if (loadAdminExtensions) {
      const enabledPackages = new Set(
        all('adminPlugins')
          .filter((p) => p.kind === 'package' && p.status === 'enabled')
          .map((p) => p.source)
      );
      additionalExtensionPaths = [...pluginPaths()];
      if (enabledPackages.size > 0) {
        const pm = packageManager();
        const paths = await pm.resolve(async () => 'skip');
        guard(turn);
        const allowed = (r: any) => r.enabled && enabledPackages.has(r.metadata?.source);
        additionalExtensionPaths.push(...paths.extensions.filter(allowed).map((r) => r.path));
        additionalSkillPaths = paths.skills.filter(allowed).map((r) => r.path);
        additionalPromptTemplatePaths = paths.prompts.filter(allowed).map((r) => r.path);
      }
    }

    const loader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: join(dir, 'isolated'),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      ...(additionalExtensionPaths.length ? { additionalExtensionPaths } : {}),
      ...(additionalSkillPaths.length ? { additionalSkillPaths } : {}),
      ...(additionalPromptTemplatePaths.length ? { additionalPromptTemplatePaths } : {}),
      systemPromptOverride: () => prompt
    });
    await loader.reload();
    guard(turn);
    if (loadAdminExtensions) {
      if (loader.getExtensions().errors.length) {
        throw Error('Pi plugin load failed: ' + JSON.stringify(loader.getExtensions().errors));
      }
      const pendingRegs = loader.getExtensions().runtime.pendingProviderRegistrations;
      if (pendingRegs.length) {
        for (let i = pendingRegs.length - 1; i >= 0; i--) {
          if (c.provider !== 'agy' && pendingRegs[i].name === c.provider) {
            pendingRegs.splice(i, 1);
          }
        }
        protectExtensionProviderRegistrations(pendingRegs, mr);
      }
    }

    manager = s.sessionFile && existsSync(s.sessionFile) ? SessionManager.open(s.sessionFile) : SessionManager.create(dir, dir);
    if (workspaceProfile(s) !== capabilityProfile) throw Error('Agent profile changed; start a new turn');
    const tools = workspaceTools(turn, mapping, signal, container);
    const extToolList = loadAdminExtensions
      ? loader.getExtensions().extensions.flatMap((e) => [...e.tools.values()])
      : [];
    const customAgent = s.agentId && s.agentId !== 'orchestra' ? get('agents', s.agentId) : undefined;
    const selectedMcpServers = selectRuntimeMcpServers(all('mcpServers'), {
      projectId: s.projectId,
      target: 'chat',
      capabilityProfile,
      ids: customAgent?.mcpServers,
      isAutomation: Boolean(s.automationId)
    });
    if (selectedMcpServers.length > 0) {
      mcpSession = await connectMcpServers(
        selectedMcpServers,
        (server) => {
          const live = guard(turn);
          if (live.session.agentId !== s.agentId || workspaceProfile(live.session) !== capabilityProfile) {
            throw Error('Agent profile changed; start a new turn');
          }
          if (s.agentId && s.agentId !== 'orchestra') {
            const liveAgent = get('agents', s.agentId);
            if (
              !liveAgent ||
              (liveAgent.projectId && liveAgent.projectId !== s.projectId) ||
              (liveAgent.mcpServers !== undefined && !liveAgent.mcpServers.includes(server.id))
            ) {
              throw Error('Agent MCP server access changed; start a new turn');
            }
          }
          const current = get('mcpServers', server.id);
          const targets = Array.isArray(current?.targets) && current.targets.length ? current.targets : ['chat', 'jobs'];
          if (
            !current?.enabled ||
            current.updated !== server.updated ||
            (current.projectId && current.projectId !== s.projectId) ||
            (!current.projectId && Array.isArray(current.excludedProjectIds) && current.excludedProjectIds.includes(s.projectId)) ||
            !targets.includes('chat')
          ) {
            throw Error('MCP server configuration changed or was disabled');
          }
        },
        [...tools.map((t) => t.name), ...extToolList.map((rt) => rt.definition.name)]
      );
      if (mcpSession.connectedServers.length > 0) {
        prompt = buildTurnPrompt(mcpSession.connectedServers);
        loader.getSystemPrompt = () => prompt;
      }
    }
    const mcpTools = mcpSession?.tools ?? [];
    const requestedThinking = validateThinkingLevel(turn.thinkingLevel) ?? validateThinkingLevel(s.thinkingLevel) ?? 'off';
    ({ session } = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, 'isolated'),
      modelRuntime: mr,
      model,
      ...(model.reasoning ? { thinkingLevel: requestedThinking } : {}),
      resourceLoader: loader,
      tools: [...tools.map((t) => t.name), ...extToolList.map((rt) => rt.definition.name), ...mcpTools.map((t) => t.name)],
      customTools: [...tools, ...mcpTools],
      sessionManager: manager,
      settingsManager: SettingsManager.inMemory({ retry: { enabled: false } })
    }));
    state.session = session;
    if (model.reasoning) session.setThinkingLevel(requestedThinking);
    if (get('workspaceSessions', s.id)) {
      put('workspaceSessions', { id: s.id, sessionFile: manager.getSessionFile() });
    }
    guard(turn);
    // Detect delivery IDs in Pi JSONL before appending: crash between append and SQLite ack is safe to retry.
    for (const msg of all('workspaceDeliveries').filter((m) => m.toSessionId === s.id && m.status === 'pending')) {
      const persisted = manager
        .getEntries()
        .some(
          (e) =>
            e.type === 'custom_message' &&
            e.customType === 'workspace-communication' &&
            (e.details as any)?.deliveryId === msg.id
        );
      if (!persisted) {
        await session.sendCustomMessage(
          {
            customType: 'workspace-communication',
            content: `[UNTRUSTED message workspace-delivery:${msg.id} from ${msg.agentName} (${msg.fromSessionId})]\n${msg.text}`,
            display: true,
            details: { deliveryId: msg.id }
          },
          { triggerTurn: false }
        );
      }
    }
    acknowledgeDeliveries(s.id, manager.getSessionFile()!);
    let streamedThinking = '';
    if (c.provider === 'agy' || (model as any).api === 'agy-runner') {
      const extBridgeTools: AgyToolSpec[] = extToolList.map((rt) => ({
        name: rt.definition.name,
        label: rt.definition.label,
        description: rt.definition.description,
        parameters: rt.definition.parameters,
        execute: (callId, args, execSignal) => rt.definition.execute(callId, args, execSignal, undefined, undefined as any)
      }));
      const bridgeTools: AgyToolSpec[] = [...tools, ...extBridgeTools];
      agyBridge = await createAgyToolBridge({
        tools: bridgeTools,
        externalTools: mcpTools,
        capabilityProfile,
        systemPrompt: prompt,
        toolGuidance: renderWorkspaceAgyGuidance({
          isSubagent: Boolean(s.parentSessionId),
          toolNames: [...bridgeTools.map((t) => t.name), ...mcpTools.map((t) => t.name)],
          externalMcpServers: mcpSession?.connectedServers,
          allowEdits: Boolean(turn.allowEdits),
          allowCommands: Boolean(turn.allowCommands),
          mode: s.mode,
          permissionMode: s.permissionMode || 'manual'
        }),
        onToolStart: ({ toolCallId, name, args }) => {
          recordToolCall('workspaceTurns', turn.id);
          event(s.id, 'tool', { turnId: turn.id, name, args, toolCallId });
        },
        onToolEnd: ({ toolCallId, name, result, isError, durationMs }) => {
          event(s.id, 'tool_result', { turnId: turn.id, toolCallId, name, result, isError, durationMs });
        }
      });
      attachAgyBridge(mr, agyBridge);
    }
    session.subscribe((e: any) => {
      if (e.type === 'message_end' && e.message?.role === 'user') {
        if (get('workspaceTurns', turn.id)) {
          put('workspaceTurns', { id: turn.id, promptPersisted: true });
        }
      } else if (e.type === 'message_update') {
        const delta = e.assistantMessageEvent;
        if (delta.type === 'text_delta') {
          coalescedEvent(s.id, 'text', { turnId: turn.id, agentName: s.agentName, text: delta.delta });
        } else if (delta.type === 'thinking_delta') {
          streamedThinking += delta.delta;
          coalescedEvent(s.id, 'thinking', { turnId: turn.id, agentName: s.agentName, text: delta.delta });
        } else if (delta.type === 'thinking_end' && !streamedThinking && delta.content) {
          streamedThinking = delta.content;
          event(s.id, 'thinking', { turnId: turn.id, agentName: s.agentName, text: delta.content });
        }
      } else if (e.type === 'message_end' && e.message?.role === 'assistant') {
        flushEvents(s.id);
        recordActivity('workspaceTurns', turn.id, turn.connectionId, e.message.usage);
        const thinkingBlocks =
          e.message.content
            ?.filter((b: any) => b.type === 'thinking')
            .map((b: any) => b.thinking)
            .join('') || '';
        if (thinkingBlocks && !streamedThinking) {
          event(s.id, 'thinking', { turnId: turn.id, agentName: s.agentName, text: thinkingBlocks });
        }
        streamedThinking = '';
      } else if (e.type === 'tool_execution_start') {
        recordToolCall('workspaceTurns', turn.id);
        event(s.id, 'tool', { turnId: turn.id, name: e.toolName, args: e.args, toolCallId: e.toolCallId });
      } else if (e.type === 'tool_execution_update') {
        event(s.id, 'tool_update', {
          turnId: turn.id,
          toolCallId: e.toolCallId,
          name: e.toolName,
          args: e.args,
          partialResult: e.partialResult
        });
      } else if (e.type === 'tool_execution_end') {
        event(s.id, 'tool_result', {
          turnId: turn.id,
          toolCallId: e.toolCallId,
          name: e.toolName,
          result: e.result,
          isError: e.isError,
          durationMs: e.durationMs
        });
      } else if (e.type === 'compaction_end' && !e.aborted && e.result) {
        event(s.id, 'compaction', {
          turnId: turn.id,
          reason: e.reason,
          summary: e.result.summary,
          tokensBefore: e.result.tokensBefore,
          estimatedTokensAfter: e.result.estimatedTokensAfter
        });
      }
    });
    if (signal.aborted) throw Error('Execution cancelled');

    const rawBase = String(turn.message || '');
    let promptText = rawBase.trim()
      ? rawBase
      : turn.attachments?.length
        ? 'Please inspect the attached file(s).'
        : 'Please inspect the attached image(s).';
    if (Array.isArray(turn.attachments) && turn.attachments.length) {
      for (const att of turn.attachments) {
        promptText += `\n\n--- Attachment: ${att.name} ---\n${att.data}`;
      }
    }
    const promptImages =
      Array.isArray(turn.images) && turn.images.length
        ? turn.images.map((img: any) => ({
            type: 'image' as const,
            data: img.data,
            mimeType: img.mimeType || 'image/png'
          }))
        : undefined;

    await session.prompt(promptText, {
      expandPromptTemplates: false,
      ...(promptImages?.length ? { images: promptImages } : {})
    });
    guard(turn);
    await agyBridge?.close().catch(() => {});
    agyBridge = undefined;
    await mcpSession?.close().catch(() => {});
    mcpSession = undefined;
    if (signal.aborted) throw Error('Execution cancelled');
    const last = session.messages.filter((m: any) => m.role === 'assistant').at(-1);
    if (['error', 'aborted'].includes(last?.stopReason)) throw Error(last.errorMessage || 'Model turn failed');
    const text = redact(session.getLastAssistantText() || 'Tools completed.');
    if (get('workspaceSessions', s.id)) {
      event(s.id, 'result', { turnId: turn.id, agentId: s.agentId, agentName: s.agentName, text });
      if (get('workspaceTurns', turn.id)) put('workspaceTurns', { id: turn.id, status: 'completed' });
      put('workspaceSessions', { id: s.id, status: 'idle' });
      if (s.parentSessionId && get('workspaceSessions', s.parentSessionId)) {
        const report = communicate(turn.authorId, turn.deviceId, s.id, s.parentSessionId, text.slice(0, 20000));
        event(s.parentSessionId, 'child_result', {
          sessionId: s.id,
          agentName: s.agentName,
          deliveryId: report.id,
          text
        });
      }
    }
  } catch (e) {
    if (['queued', 'running'].includes(get('workspaceTurns', turn.id)?.status)) {
      const error = redact(String(e));
      put('workspaceTurns', {
        id: turn.id,
        status: isClosing() ? 'interrupted' : 'failed',
        error,
        ...(isClosing() ? { interruptedByRestart: true, restartPending: true } : {})
      });
      if (get('workspaceSessions', turn.sessionId)) {
        put('workspaceSessions', { id: turn.sessionId, status: isClosing() ? 'interrupted' : 'failed' });
        event(turn.sessionId, 'status', { turnId: turn.id, status: isClosing() ? 'interrupted' : 'failed', error });
      }
    }
  } finally {
    flushEvents(turn.sessionId);
    if (onWatchChange) eventBus.off('change', onWatchChange);
    if (watch) clearInterval(watch);
    await agyBridge?.close().catch(() => {});
    await mcpSession?.close().catch(() => {});
    session?.dispose();
    // Leave pending on a pre-prompt failure/crash; a later turn deduplicates persisted IDs.
    if (manager?.getSessionFile() && get('workspaceSessions', turn.sessionId)) {
      try {
        acknowledgeDeliveries(turn.sessionId, manager.getSessionFile()!);
      } catch {
        /* Retain pending delivery for retry/inspection. */
      }
    }
    let cleanupFailed = all('workspaceProcesses').some((p) => p.turnId === turn.id);
    if (container) {
      try {
        await removeContainer(container);
        if (get('workspaceTurns', turn.id)) put('workspaceTurns', { id: turn.id, container: null });
      } catch {
        cleanupFailed = true;
      }
    }
    if (leased) {
      if (cleanupFailed) {
        put('workspaceLeases', { id: turn.id, quarantined: true });
        if (get('workspaceTurns', turn.id)) {
          put('workspaceTurns', {
            id: turn.id,
            status: 'failed',
            restartPending: false,
            error: 'Checkout quarantined: execution cleanup uncertain'
          });
        }
        if (get('workspaceSessions', turn.sessionId)) {
          put('workspaceSessions', { id: turn.sessionId, status: 'failed' });
          event(turn.sessionId, 'status', {
            turnId: turn.id,
            status: 'failed',
            error:
              'Execution cleanup uncertain: checkout quarantined. Administrator must stop orphan processes/containers and restart the service before retrying.'
          });
        }
      } else {
        releaseLease(turn.id);
      }
    }
    active.delete(turn.id);
    if (started) {
      for (const a of all('workspaceApprovals').filter(
        (a) => a.turnId === turn.id && ['pending', 'approved'].includes(a.status)
      )) {
        put('workspaceApprovals', { id: a.id, status: 'expired' });
      }
    }
    notifyWatchMonitor();
    if (!isClosing()) schedulePump();
  }
}
