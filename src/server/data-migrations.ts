import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { all, allEvents, dataDir, del, deleteEventsForJob, event, get, put, transaction } from './store.js';
import { canonicalConversationId, ensureCanonicalConversationSession } from './workspace-data.js';

/**
 * One-time data migrations that run at startup against the key/value records
 * store. These are distinct from the SQL schema migrations in
 * `migrations.ts` (PRAGMA user_version): data migrations move records between
 * kinds and are guarded by their own idempotency checks.
 *
 * Registry notes:
 * - `previews-to-deployments` and `legacy-project-conversations` are the two
 *   startup data migrations, applied in this exact order by
 *   `recoverStartupState` (startup.ts). Both remain individually exported for
 *   callers and tests.
 * - The `workspaceMigrations` marker rows (workspace-data.ts) are intentionally
 *   NOT part of this registry: they are API-visible protocol state
 *   (protocol.ts, routes/core.ts, cleanup.ts) and stay where they are. The
 *   registry documents them so the full migration surface is discoverable in
 *   one place.
 */

/** One-time idempotent migration from legacy projectThreads/projectRuns/projectMessages
 * onto canonical workspaceSessions/workspaceTurns, cleaning up stale legacy records and files. */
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


/**
 * One-time idempotent migration of legacy preview records onto the
 * deployments kind, preserving branch/sha with sensible defaults.
 */
export function migratePreviewsToDeployments() {
  for (const p of all('previews')) {
    const repo = get('repos', p.repoId);
    put('deployments', {
      ...p,
      branch: p.branch || repo?.base || 'main',
      sha: p.sha || undefined
    });
    del('previews', p.id);
  }
}

export interface DataMigration {
  id: string;
  description: string;
  run: () => void | Promise<void>;
}

/**
 * One-time idempotent cleanup of empty canonical change conversations: deletes
 * workspaceSessions rows with conversationScope='change' that have no turns and no
 * events, unless pinned or live (running/queued). Also backfills generic
 * 'Change conversation' titles with the owning change title when known.
 * Safe to re-run; rows with turns, events, pins, or live status are never touched.
 */
export function cleanupEmptyCanonicalChangeConversations(): { removed: number; retitled: number } {
  let removed = 0;
  let retitled = 0;
  // Index turns and live approvals once instead of scanning per session (O(S*T) -> O(S+T)).
  const turnSessionIds = new Set(all('workspaceTurns').map((t) => t.sessionId));
  const now = Date.now();
  const approvalSessionIds = new Set(
    all('workspaceApprovals')
      .filter((a) => a.status === 'pending' && (!a.expires || a.expires > now))
      .map((a) => a.sessionId)
  );
  for (const session of all('workspaceSessions')) {
    if (session.conversationScope !== 'change') continue;
    if (session.pinned) continue;
    if (session.status === 'running' || session.status === 'queued') continue;
    const changeId = session.changeId ? String(session.changeId) : undefined;
    const changeTitle = changeId ? String(get('changes', changeId)?.title || '').trim() : '';
    const hasTurns = turnSessionIds.has(session.id);
    // Approvals imply operator-visible work even without turns: never delete those rows.
    const hasPendingApproval = approvalSessionIds.has(session.id);
    const hasEvents = !hasTurns && !hasPendingApproval ? allEvents(session.id).length > 0 : true;
    if (!hasTurns && !hasEvents && !hasPendingApproval) {
      // No turns and no stream events: an empty eager row. Never delete a session the
      // change view still references through a live pipeline lineage — but lineage stores
      // only the deterministic id, which survives deletion and is recreated lazily on POST.
      deleteEventsForJob(session.id);
      del('workspaceSessions', session.id);
      removed++;
      continue;
    }
    if (changeTitle && (!session.title || session.title === 'Change conversation') && session.title !== changeTitle) {
      put('workspaceSessions', { id: session.id, title: changeTitle });
      retitled++;
    }
  }
  return { removed, retitled };
}

/** Startup data migrations, applied in order by recoverStartupState. */
export const DATA_MIGRATIONS: readonly DataMigration[] = [
  {
    id: 'previews-to-deployments',
    description: 'Move legacy preview records onto the deployments kind',
    run: () => migratePreviewsToDeployments()
  },
  {
    id: 'legacy-project-conversations',
    description: 'Move legacy project threads/runs/messages onto canonical workspace sessions/turns',
    run: () => migrateLegacyProjectConversations()
  },
  {
    id: 'empty-canonical-change-conversations',
    description: "Remove empty canonical change conversations and backfill generic 'Change conversation' titles",
    run: () => cleanupEmptyCanonicalChangeConversations()
  }
];
