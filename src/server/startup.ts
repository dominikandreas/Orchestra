import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { recoverAdminActions } from './admin-control.js';
import { clearDeploymentLastUsed, migratePreviewsToDeployments } from './deployments.js';
import { stopSandbox } from './docker.js';
import { recoverExternalOperations } from './external.js';
import { command } from './git.js';
import { recoverJobs } from './jobs.js';
import { ensureDefaultConnections } from './providers.js';
import { all, allEvents, dataDir, del, deleteEventsForJob, event, get, put, transaction } from './store.js';
import { canonicalConversationId, ensureCanonicalConversationSession } from './workspace-data.js';

export type StartupRecoveryOptions = {
  inspectContainerRunning?: (name: string) => Promise<boolean>;
};

/**
 * One-time idempotent migration from legacy projectThreads/projectRuns/projectMessages
 * onto canonical workspaceSessions/workspaceTurns, cleaning up stale legacy records and files.
 */
export async function migrateLegacyProjectConversations(): Promise<{
  migratedThreads: number;
  migratedRuns: number;
  cleanedThreads: number;
  cleanedRuns: number;
  cleanedMessages: number;
}> {
  const legacyThreads = all('projectThreads');
  const legacyRuns = all('projectRuns');
  const legacyMessages = all('projectMessages');
  const legacyDir = join(dataDir, 'project-agent');
  if (
    legacyThreads.length === 0 &&
    legacyRuns.length === 0 &&
    legacyMessages.length === 0 &&
    !existsSync(legacyDir)
  ) {
    return { migratedThreads: 0, migratedRuns: 0, cleanedThreads: 0, cleanedRuns: 0, cleanedMessages: 0 };
  }

  let migratedThreads = 0;
  let migratedRuns = 0;
  const devicesByUser = new Map<string, string>();
  for (const d of all('devices')) {
    if (d.userId && !devicesByUser.has(d.userId)) devicesByUser.set(d.userId, d.id);
  }

  const threadToSession = new Map<string, string>();
  for (const thread of legacyThreads) {
    if (!thread.projectId || !get('projects', thread.projectId)) continue;
    if (thread.changeId && !get('changes', thread.changeId)) continue;
    const authorId =
      legacyRuns.find((r) => r.threadId === thread.id && r.authorId)?.authorId ||
      legacyMessages.find((m) => m.threadId === thread.id && m.authorId)?.authorId;
    const canonicalId = canonicalConversationId(thread.projectId, thread.changeId);
    threadToSession.set(thread.id, canonicalId);
    const session = ensureCanonicalConversationSession(thread.projectId, thread.changeId, authorId);
    const patch: Record<string, any> = {};
    if (thread.connectionId && !session.connectionId) patch.connectionId = thread.connectionId;
    if (thread.model && !session.model) patch.model = thread.model;
    if (thread.thinkingLevel && !session.thinkingLevel) patch.thinkingLevel = thread.thinkingLevel;
    if (thread.title && (!session.title || session.title === 'New conversation')) patch.title = thread.title;
    if (thread.sessionFile && existsSync(thread.sessionFile) && !session.sessionFile) {
      try {
        const destDir = join(dataDir, 'workspace-sessions', canonicalId);
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        const destFile = join(destDir, basename(thread.sessionFile));
        if (!existsSync(destFile)) copyFileSync(thread.sessionFile, destFile);
        patch.sessionFile = destFile;
      } catch {}
    }
    if (Object.keys(patch).length > 0) {
      put('workspaceSessions', { id: canonicalId, ...patch });
    }
    migratedThreads++;
  }

  const existingEventsBySession = new Map<string, Set<string>>();
  const hasTurnEvent = (sessionId: string, turnId: string) => {
    let set = existingEventsBySession.get(sessionId);
    if (!set) {
      set = new Set(
        allEvents(sessionId)
          .map((e) => e.data?.turnId)
          .filter((v): v is string => typeof v === 'string' && Boolean(v))
      );
      existingEventsBySession.set(sessionId, set);
    }
    return set.has(turnId);
  };

  for (const run of legacyRuns) {
    const canonicalId =
      (run.threadId && threadToSession.get(run.threadId)) ||
      (run.projectId && get('projects', run.projectId) && (!run.changeId || get('changes', run.changeId))
        ? canonicalConversationId(run.projectId, run.changeId)
        : undefined);
    if (!canonicalId) continue;
    if (!get('workspaceSessions', canonicalId)) {
      ensureCanonicalConversationSession(run.projectId, run.changeId, run.authorId);
    }
    const userMsg = run.userMessageId ? get('projectMessages', run.userMessageId) : undefined;
    const assistantMsg = legacyMessages.find((m) => m.runId === run.id && m.role === 'assistant');
    const deviceId = run.authorId ? devicesByUser.get(run.authorId) : undefined;
    if (!get('workspaceTurns', run.id)) {
      put('workspaceTurns', {
        id: run.id,
        sessionId: canonicalId,
        projectId: run.projectId,
        ...(run.changeId ? { changeId: run.changeId } : {}),
        ...(run.authorId ? { authorId: run.authorId } : {}),
        ...(deviceId ? { deviceId } : {}),
        message: String(userMsg?.text || run.title || ''),
        ...(run.connectionId ? { connectionId: run.connectionId } : {}),
        ...(run.model ? { model: run.model } : {}),
        thinkingLevel: run.thinkingLevel || 'off',
        allowEdits: false,
        allowCommands: false,
        status: ['queued', 'running'].includes(run.status) ? 'interrupted' : (run.status || 'completed'),
        ...(run.error !== undefined ? { error: run.error } : {}),
        ...(run.watchId ? { watchId: run.watchId } : {}),
        ...(run.watchDepth !== undefined ? { watchDepth: run.watchDepth } : {}),
        ...(run.promptPersisted ? { promptPersisted: true } : {}),
        ...(run.continuedByRunId ? { continuedByTurnId: run.continuedByRunId } : {}),
        ...(run.resumedFromRunId ? { resumedFromTurnId: run.resumedFromRunId } : {}),
        ...(run.isRestartContinuation ? { isRestartContinuation: true } : {}),
        ...(run.created ? { created: run.created } : {})
      });
      migratedRuns++;
    }
    if (!hasTurnEvent(canonicalId, run.id)) {
      if (userMsg?.text && !run.isRestartContinuation && !run.resumedFromRunId) {
        event(canonicalId, 'user', { turnId: run.id, authorId: run.authorId, text: userMsg.text });
      }
      let sawResult = false;
      for (const ev of allEvents(run.id)) {
        if (ev.type === 'result') sawResult = true;
        const payload =
          ev.data && typeof ev.data === 'object' && !Array.isArray(ev.data)
            ? { ...ev.data, turnId: run.id }
            : { turnId: run.id, agentName: 'Orchestra', text: String(ev.data ?? '') };
        event(canonicalId, ev.type, payload);
      }
      if (!sawResult && assistantMsg?.text) {
        event(canonicalId, 'result', { turnId: run.id, agentName: 'Orchestra', text: assistantMsg.text });
      }
      existingEventsBySession.get(canonicalId)?.add(run.id);
    }
  }

  for (const j of all('jobs')) {
    const target =
      (j.projectThreadId && threadToSession.get(j.projectThreadId)) ||
      (j.parentProjectThreadId && threadToSession.get(j.parentProjectThreadId));
    if (target && !j.workspaceSessionId) {
      put('jobs', { id: j.id, workspaceSessionId: target });
    }
  }
  for (const p of all('changePipelines')) {
    const target = p.parentProjectThreadId && threadToSession.get(p.parentProjectThreadId);
    if (target && !p.workspaceSessionId) {
      put('changePipelines', { id: p.id, workspaceSessionId: target });
    }
  }
  for (const wf of all('workflows')) {
    const target =
      (wf.projectThreadId && threadToSession.get(wf.projectThreadId)) ||
      (wf.parentProjectThreadId && threadToSession.get(wf.parentProjectThreadId));
    if (target && !wf.workspaceSessionId) {
      put('workflows', { id: wf.id, workspaceSessionId: target });
    }
  }
  for (const w of all('agentWatches')) {
    if (w.kind !== 'project') continue;
    const target =
      threadToSession.get(w.threadId) ||
      (w.projectId && get('projects', w.projectId) ? canonicalConversationId(w.projectId, w.changeId) : undefined);
    const deviceId = w.deviceId || (w.authorId ? devicesByUser.get(w.authorId) : undefined);
    if (target && get('workspaceSessions', target)) {
      put('agentWatches', {
        id: w.id,
        kind: 'workspace',
        threadId: target,
        ...(deviceId ? { deviceId } : {}),
        ...(w.status === 'watching' && !deviceId
          ? { status: 'cancelled', error: 'Legacy project watch migrated without device context' }
          : {})
      });
    } else {
      put('agentWatches', {
        id: w.id,
        status: 'cancelled',
        error: 'Legacy project conversation no longer exists'
      });
    }
  }

  transaction(() => {
    for (const r of legacyRuns) {
      deleteEventsForJob(r.id);
      del('projectRuns', r.id);
    }
    for (const m of legacyMessages) {
      del('projectMessages', m.id);
    }
    for (const t of legacyThreads) {
      del('projectThreads', t.id);
    }
  });

  if (existsSync(legacyDir)) {
    await rm(legacyDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    migratedThreads,
    migratedRuns,
    cleanedThreads: legacyThreads.length,
    cleanedRuns: legacyRuns.length,
    cleanedMessages: legacyMessages.length
  };
}

async function defaultInspectContainerRunning(name: string): Promise<boolean> {
  if (!name) return false;
  try {
    const out = await command('docker', ['inspect', '-f', '{{.State.Running}}', name], undefined, 10000);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/** Reconcile persisted runtime state left behind by an abrupt process exit before opening HTTP listeners. */
export async function recoverStartupState(options?: StartupRecoveryOptions): Promise<void> {
  migratePreviewsToDeployments();
  await migrateLegacyProjectConversations();

  const runningJobs = all('jobs').filter((j) => j.status === 'running');
  recoverJobs();
  if (runningJobs.length > 0) {
    await Promise.allSettled(
      runningJobs.flatMap((j) => [
        stopSandbox(`relay-job-${j.id}`).catch(() => {}),
        stopSandbox(`relay-test-${j.id}`).catch(() => {})
      ])
    );
  }

  recoverAdminActions();

  for (const r of all('repos').filter((repo) => repo.status === 'importing')) {
    put('repos', { id: r.id, status: 'error', error: 'Repository import interrupted by restart' });
  }

  const buildingReleases = all('releases').filter((rel) => rel.status === 'building');
  if (buildingReleases.length > 0) {
    await Promise.allSettled(
      buildingReleases.map(async (rel) => {
        await stopSandbox(`relay-release-${rel.id}`).catch(() => {});
        put('releases', { id: rel.id, status: 'failed', error: 'Build interrupted by restart' });
      })
    );
  }

  const startingDeployments = all('deployments').filter((d) => d.status === 'starting');
  if (startingDeployments.length > 0) {
    await Promise.allSettled(
      startingDeployments.map(async (d) => {
        await Promise.allSettled([
          stopSandbox(`relay-preview-${d.id}`).catch(() => {}),
          stopSandbox(`relay-deploy-${d.id}`).catch(() => {}),
          ...(d.name ? [stopSandbox(d.name).catch(() => {})] : [])
        ]);
        put('deployments', { id: d.id, status: 'failed', error: 'Deployment startup interrupted' });
      })
    );
  }

  const runningDeployments = all('deployments').filter((d) => d.status === 'running');
  if (runningDeployments.length > 0) {
    const inspectRunning = options?.inspectContainerRunning || defaultInspectContainerRunning;
    await Promise.allSettled(
      runningDeployments.map(async (d) => {
        const alive = await inspectRunning(d.name || '');
        if (!alive) {
          put('deployments', { id: d.id, status: 'stopped', error: 'Deployment container stopped during restart' });
          clearDeploymentLastUsed(d.id);
        }
      })
    );
  }

  recoverExternalOperations();
  ensureDefaultConnections();
}
