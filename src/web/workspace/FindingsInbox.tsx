import React from 'react';
import { quickStartConversation, writePendingQuickPrompt } from '../activity';
import { api, emitInvalidate, GLOBAL_WORKSPACE_PROJECT_ID, type Item } from '../lib';
import { useWorkspace } from '../ui';
import { FindingsPanel } from './FindingsPanel';

export function FindingsInbox({
  projectId,
  onOpenChat
}: {
  projectId?: string;
  onOpenChat: (sessionId: string, projectId: string, query?: Record<string, string>) => void;
}) {
  const { me, state, go, canEdit, isAdmin } = useWorkspace();
  return (
    <FindingsPanel
      key={projectId}
      inbox
      projectId={projectId}
      api={api}
      canEdit={canEdit}
      isAdmin={isAdmin}
      scopeLabel={(f) =>
        f.projectId === GLOBAL_WORKSPACE_PROJECT_ID
          ? 'Global'
          : (state.projects.find((p: Item) => p.id === f.projectId)?.name ?? f.projectId)
      }
      onOpenChange={(id) => go('changes', id)}
      onOpenJob={(id) => go('sessions', id)}
      onUsePrompt={async (text, f) => {
        const existing = state.workspaceSessions?.find(
          (s: Item) => s.id === f.sessionId && s.projectId === f.projectId
        );
        const session =
          existing ?? (await quickStartConversation({ api, userId: me?.id, projectId: f.projectId })).session;
        writePendingQuickPrompt(session.id, text);
        emitInvalidate({ kinds: ['workspaceSessions'], ids: [session.id] });
        onOpenChat(session.id, f.projectId, { inspector: 'proposals' });
      }}
    />
  );
}
