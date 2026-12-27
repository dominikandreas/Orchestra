import { postWithWorkerDefault } from './worker-defaults';
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { imagePayload } from '../lib';
import type {
  ThinkingLevel,
  WorkspaceProjectPayload,
  WorkspaceSession,
  WorkspaceSessionSnapshot
} from './types';
import { formatTokenCount, writeDismissedTurnErrors, writeStoredPermissions } from './utils';

export function computeAllowCommands(
  edits: boolean,
  commands: boolean,
  mode: string | undefined,
  scopeId: string | undefined,
  isAdmin: boolean
): boolean {
  const allowHostCmds = mode === 'host' && isAdmin;
  return commands && edits && (Boolean(scopeId) || allowHostCmds) && (mode !== 'host' || isAdmin);
}

type Params = {
  userId?: string;
  api: (path: string, method?: string, data?: any) => Promise<any>;
  project: string;
  sessionId: string | null;
  session: WorkspaceSession | undefined;
  isGlobalProject: boolean;
  isAdmin: boolean;
  canEdit: boolean;
  scope: string;
  agent: string;
  mode: string;
  newTitle: string;
  setNewTitle: (v: string) => void;
  connection: string;
  model: string;
  thinkingLevel: ThinkingLevel;
  validModel: boolean;
  message: string;
  setMessage: (v: string) => void;
  attachmentState: {
    images: any[];
    attachments: any[];
    clear: () => void;
  };
  edits: boolean;
  setEdits: Dispatch<SetStateAction<boolean>>;
  commands: boolean;
  setCommands: Dispatch<SetStateAction<boolean>>;
  compactInstructions: string;
  setCompactInstructions: (v: string) => void;
  setCompactModalOpen: (v: boolean) => void;
  setCompacting: (v: boolean) => void;
  setDeleteConfirmSession: (v: WorkspaceSession | null) => void;
  setWorkspace: Dispatch<SetStateAction<WorkspaceProjectPayload>>;
  setSnapshot: Dispatch<SetStateAction<WorkspaceSessionSnapshot | null>>;
  setBusy: (v: boolean) => void;
  setError: (v: string) => void;
  setSuccessNotice: (v: string) => void;
  setDismissedErrorIds: Dispatch<SetStateAction<Set<string>>>;
  generation: MutableRefObject<number>;
  projectGeneration: MutableRefObject<number>;
  pendingOpeningDraft: MutableRefObject<{ sessionId: string; text: string } | null>;
  pendingSessionError: MutableRefObject<{ sessionId: string; message: string } | null>;
  navigateSession: (id: string, targetProjectId?: string) => void;
  onSession: (id: string, projectId?: string) => void;
  reloadFullSnapshot: () => Promise<void>;
  prepareForSend: () => void;
};

/** Provide workspace session creation, messaging, turn editing, forking, compaction, and deletion actions. */
export function useWorkspaceSessionActions({
  userId,
  api,
  project,
  sessionId,
  session,
  isGlobalProject,
  isAdmin,
  canEdit,
  scope,
  agent,
  mode,
  newTitle,
  setNewTitle,
  connection,
  model,
  thinkingLevel,
  validModel,
  message,
  setMessage,
  attachmentState,
  edits,
  setEdits,
  commands,
  setCommands,
  compactInstructions,
  setCompactInstructions,
  setCompactModalOpen,
  setCompacting,
  setDeleteConfirmSession,
  setWorkspace,
  setSnapshot,
  setBusy,
  setError,
  setSuccessNotice,
  setDismissedErrorIds,
  generation,
  projectGeneration,
  pendingOpeningDraft,
  pendingSessionError,
  navigateSession,
  onSession,
  reloadFullSnapshot,
  prepareForSend
}: Params) {
  const action = useCallback(
    async (fn: () => Promise<void>) => {
      const epoch = generation.current;
      setBusy(true);
      setError('');
      try {
        await fn();
      } catch (e) {
        if (epoch === generation.current) setError((e as Error).message);
      } finally {
        if (epoch === generation.current) setBusy(false);
      }
    },
    [generation, setBusy, setError]
  );

  const create = async (
    parent?: string,
    customTitle?: string,
    opts?: { navigate?: boolean }
  ): Promise<WorkspaceSession | null> => {
    const epoch = projectGeneration.current;
    const sessionEpoch = generation.current;
    const title = parent ? 'Child conversation' : customTitle?.trim() || 'New conversation';
    const created = (await postWithWorkerDefault(parent ? undefined : userId, project, defaults => api(`/workspace/projects/${encodeURIComponent(project)}/sessions`, 'POST', {
      ...defaults,
      title,
      scopeId: parent ? session?.scopeId : scope || undefined,
      agentId: parent ? session?.agentId : agent,
      mode: parent ? session?.mode : isGlobalProject ? 'host' : mode,
      parentSessionId: parent,
      ...(!parent && connection ? { connectionId: connection } : {}),
      ...(!parent && model ? { model } : {}),
      ...(!parent && thinkingLevel !== 'off' ? { thinkingLevel } : {})
    }))) as WorkspaceSession;
    if (epoch !== projectGeneration.current || sessionEpoch !== generation.current) return null;
    setWorkspace((w) => ({
      ...w,
      sessions: w.sessions.some((x) => x.id === created.id) ? w.sessions : [...w.sessions, created]
    }));
    if (!parent) setNewTitle('');
    if (opts?.navigate !== false) {
      navigateSession(created.id);
    }
    return created;
  };

  const handleQuickStart = async (openingPrompt?: string): Promise<boolean> => {
    const epoch = generation.current;
    setBusy(true);
    setError('');
    try {
      const created = await create(undefined, newTitle.trim() || undefined, { navigate: false });
      if (!created) return false;
      if (!openingPrompt) {
        navigateSession(created.id);
        return true;
      }
      if (validModel && connection) {
        const allowHostCmds = computeAllowCommands(
          edits,
          commands,
          created.mode,
          created.scopeId ?? (scope || undefined),
          isAdmin
        );
        try {
          await api(`/workspace/sessions/${encodeURIComponent(created.id)}/messages`, 'POST', {
            message: openingPrompt,
            connectionId: connection,
            model,
            thinkingLevel,
            allowEdits: edits,
            allowCommands: allowHostCmds
          });
        } catch (e) {
          if (epoch !== generation.current) return false;
          pendingOpeningDraft.current = { sessionId: created.id, text: openingPrompt };
          pendingSessionError.current = {
            sessionId: created.id,
            message: (e as Error).message || 'Could not send opening message'
          };
          navigateSession(created.id);
          return false;
        }
        if (epoch !== generation.current) return false;
        navigateSession(created.id);
        return true;
      }
      pendingOpeningDraft.current = { sessionId: created.id, text: openingPrompt };
      navigateSession(created.id);
      return true;
    } catch (e) {
      if (epoch === generation.current) setError((e as Error).message);
      return false;
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  };

  const handleEditsChange = useCallback(
    (checked: boolean) => {
      setEdits(checked);
      setCommands((prev) => {
        const nextCommands = checked ? prev : false;
        writeStoredPermissions(project, { allowEdits: checked, allowCommands: nextCommands });
        return nextCommands;
      });
    },
    [project, setEdits, setCommands]
  );

  const handleCommandsChange = useCallback(
    (checked: boolean) => {
      setCommands(checked);
      writeStoredPermissions(project, { allowEdits: edits, allowCommands: checked });
    },
    [project, edits, setCommands]
  );

  const send = async () => {
    if (!session || !validModel) return;
    const epoch = generation.current;
    prepareForSend();
    const effectiveCommands = computeAllowCommands(edits, commands, session.mode, session.scopeId, isAdmin);
    const imagesPayload = attachmentState.images.length ? imagePayload(attachmentState.images) : undefined;
    const attachmentsPayload = attachmentState.attachments.length ? attachmentState.attachments : undefined;
    await api(`/workspace/sessions/${encodeURIComponent(session.id)}/messages`, 'POST', {
      message,
      connectionId: connection,
      model,
      thinkingLevel,
      allowEdits: edits,
      allowCommands: effectiveCommands,
      ...(imagesPayload ? { images: imagesPayload } : {}),
      ...(attachmentsPayload ? { attachments: attachmentsPayload } : {})
    });
    if (epoch === generation.current) {
      setMessage('');
      attachmentState.clear();
    }
  };

  const patchSessionMeta = async (
    targetId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; permissionMode?: 'manual' | 'yolo' }
  ) => {
    const updated = (await api(`/workspace/sessions/${encodeURIComponent(targetId)}`, 'PATCH', patch)) as WorkspaceSession;
    setWorkspace((w) => ({
      ...w,
      sessions: w.sessions.map((s) => (s.id === targetId ? { ...s, ...updated } : s))
    }));
    setSnapshot((prev) =>
      prev && prev.session.id === targetId ? { ...prev, session: { ...prev.session, ...updated } } : prev
    );
  };

  const handlePermissionModeChange = (nextMode: 'manual' | 'yolo') => {
    if (!session) return;
    void action(async () => {
      await patchSessionMeta(session.id, { permissionMode: nextMode });
      if (nextMode === 'yolo') {
        // Derive command permission through the single canonical gate so switching
        // to YOLO never grants command execution the user has not already opted
        // into (commands toggle, edits, scope/host-mode and admin rules).
        const nextCommands = computeAllowCommands(true, commands, session.mode, session.scopeId, isAdmin);
        setEdits(true);
        setCommands(nextCommands);
        writeStoredPermissions(project, { allowEdits: true, allowCommands: nextCommands });
      }
    });
  };

  const handleDeleteSessionConfirmed = async (target: WorkspaceSession) => {
    await action(async () => {
      await api(`/workspace/sessions/${encodeURIComponent(target.id)}`, 'DELETE');
      setDeleteConfirmSession(null);
      setWorkspace((w) => ({
        ...w,
        sessions: w.sessions
          .filter((s) => s.id !== target.id)
          .map((s) => ({
            ...s,
            ...(s.parentSessionId === target.id ? { parentSessionId: undefined } : {}),
            ...(s.forkedFromSessionId === target.id ? { forkedFromSessionId: undefined } : {})
          }))
      }));
      if (sessionId === target.id) {
        onSession('');
      }
    });
  };

  const handleForkSession = async (upToTurnId?: string) => {
    if (!session) return;
    await action(async () => {
      const forked = (await api(
        `/workspace/sessions/${encodeURIComponent(session.id)}/fork`,
        'POST',
        upToTurnId ? { upToTurnId } : {}
      )) as WorkspaceSession;
      setWorkspace((w) => ({
        ...w,
        sessions: w.sessions.some((x) => x.id === forked.id) ? w.sessions : [...w.sessions, forked]
      }));
      navigateSession(forked.id);
    });
  };

  const handleEditTurn = async (turnId: string, nextText: string) => {
    if (!session) return;
    await action(async () => {
      await api(`/workspace/sessions/${encodeURIComponent(session.id)}/turns/${encodeURIComponent(turnId)}`, 'PATCH', {
        message: nextText
      });
      await reloadFullSnapshot();
    });
  };

  const handleDeleteTurn = async (turnId: string) => {
    if (!session) return;
    await action(async () => {
      await api(`/workspace/sessions/${encodeURIComponent(session.id)}/turns/${encodeURIComponent(turnId)}`, 'DELETE');
      await reloadFullSnapshot();
    });
  };

  const handleCompactSession = async () => {
    if (!session) return;
    setCompacting(true);
    setError('');
    try {
      const res = await api(`/workspace/sessions/${encodeURIComponent(session.id)}/compact`, 'POST', {
        instructions: compactInstructions.trim() || undefined,
        connectionId: connection || undefined,
        model: model || undefined
      });
      setCompactModalOpen(false);
      setCompactInstructions('');
      const beforeStr =
        typeof res?.tokensBefore === 'number'
          ? `${formatTokenCount(res.tokensBefore)} tokens summarized`
          : 'History compacted';
      setSuccessNotice(`Context compacted (${beforeStr}).`);
      await reloadFullSnapshot();
    } catch (e) {
      setError((e as Error).message || 'Failed to compact conversation');
    } finally {
      setCompacting(false);
    }
  };

  const handleDismissTurnError = (turnId: string, itemId?: string) => {
    if (!session) return;
    const idsToAdd = itemId && itemId !== turnId ? [turnId, itemId] : [turnId];
    setDismissedErrorIds((prev) => {
      const next = new Set(prev);
      for (const id of idsToAdd) next.add(id);
      writeDismissedTurnErrors(session.id, [...next]);
      return next;
    });
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            turns: prev.turns.map((t) => (t.id === turnId ? { ...t, errorDismissed: true } : t))
          }
        : prev
    );
    if (canEdit && !itemId) {
      void api(`/workspace/turns/${encodeURIComponent(turnId)}`, 'PATCH', {
        errorDismissed: true
      }).catch(() => {});
    }
  };

  return {
    action,
    create,
    handleQuickStart,
    handleEditsChange,
    handleCommandsChange,
    send,
    patchSessionMeta,
    handlePermissionModeChange,
    handleDeleteSessionConfirmed,
    handleForkSession,
    handleEditTurn,
    handleDeleteTurn,
    handleCompactSession,
    handleDismissTurnError
  };
}
