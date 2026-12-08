import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Bot,
  CornerDownLeft,
  FolderGit2,
  GitFork,
  Globe,
  Layers,
  Loader2,
  MessageSquarePlus,
  Pin,
  ShieldAlert,
  ShieldCheck,
  Terminal
} from 'lucide-react';
import { cx, GLOBAL_WORKSPACE_PROJECT_ID } from '../lib';
import type { WorkspaceProjectPayload, WorkspaceScope, WorkspaceSession } from './types';
import { agentTone, formatRelativeTime } from './utils';
import { ModelThinkingPickers, type ModelSelectionProps } from './ModelThinkingPickers';

interface WorkspaceLaunchpadProps {
  project: string;
  projectName?: string;
  sessionId: string | null;
  error: string;
  projectState: 'loading' | 'ready' | 'error';
  workspace: WorkspaceProjectPayload;
  canEdit: boolean;
  isAdmin?: boolean;
  busy: boolean;
  scope: string;
  onScopeChange: (id: string) => void;
  agent: string;
  onAgentChange: (id: string) => void;
  mode: string;
  onModeChange: (m: string) => void;
  modelSelection: ModelSelectionProps;
  onProjectChange?: (id: string) => void;
  onSelectSession: (id: string) => void;
  onQuickStart: (openingPrompt?: string) => Promise<boolean> | void;
  onOpenProject?: () => void;
}

export function WorkspaceLaunchpad({
  project,
  projectName,
  sessionId,
  error,
  projectState,
  workspace,
  canEdit,
  isAdmin = false,
  busy,
  scope,
  onScopeChange,
  agent,
  onAgentChange,
  mode,
  onModeChange,
  modelSelection,
  onProjectChange,
  onSelectSession,
  onQuickStart,
  onOpenProject
}: WorkspaceLaunchpadProps) {
  const [openingPrompt, setOpeningPrompt] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isGlobalProject = project === GLOBAL_WORKSPACE_PROJECT_ID;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 72), 260)}px`;
  }, [openingPrompt]);

  const scopeMap = useMemo(() => {
    const m = new Map<string, WorkspaceScope>();
    for (const s of workspace.scopes) m.set(s.id, s);
    return m;
  }, [workspace.scopes]);

  const recentSessions = useMemo(() => {
    return [...(workspace.sessions || [])]
      .filter((s) => !s.archived)
      .sort((a: WorkspaceSession, b: WorkspaceSession) => {
        const appDiff = (b.pendingApprovalCount || 0) - (a.pendingApprovalCount || 0);
        if (appDiff !== 0) return appDiff;
        const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
        if (pinDiff !== 0) return pinDiff;
        const aTime = a.lastActivity || a.updated || a.created || '';
        const bTime = b.lastActivity || b.updated || b.created || '';
        return bTime.localeCompare(aTime);
      })
      .slice(0, 6);
  }, [workspace.sessions]);

  if (sessionId && !error) {
    return (
      <div className="chat-welcome ws-launchpad ws-launchpad-loading">
        <Loader2 size={24} className="spin" aria-hidden="true" />
        <span className="chat-eyebrow">CHAT STUDIO</span>
        <h2>Loading conversation…</h2>
        <p>Retrieving your conversation and its history.</p>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="chat-welcome ws-launchpad">
        <span className="chat-eyebrow">CHAT STUDIO</span>
        <h2>Choose a project to get started</h2>
        <p>
          Select a project in the sidebar to inspect persistent agent conversations, curated file
          memory, and scoped working changes.
        </p>
        {isAdmin && onProjectChange && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={{ marginTop: 10 }}
            onClick={() => onProjectChange(GLOBAL_WORKSPACE_PROJECT_ID)}
          >
            <Globe size={13} aria-hidden="true" />
            <span>Open Global Admin Workspace</span>
          </button>
        )}
      </div>
    );
  }

  const identities = [
    {
      id: 'orchestra',
      name: 'Orchestra',
      description: isGlobalProject
        ? 'Global administrator coordinator for host operations, Pi plugins, releases, and cross-project orchestration.'
        : 'Default workspace coordinator for code, memory, and delegation.'
    },
    ...(workspace.agents || [])
  ];

  const canSendOpening = Boolean(openingPrompt.trim()) && modelSelection.validModel;

  const submitOpening = async () => {
    if (busy || !project || projectState !== 'ready') return;
    const prompt = openingPrompt.trim();
    const ok = await onQuickStart(prompt || undefined);
    if (ok !== false) setOpeningPrompt('');
  };

  return (
    <div className="ws-launchpad-scroll">
      <div className="ws-launchpad-inner ws-studio-inner">
        <div className="chat-welcome ws-launchpad-hero ws-studio-hero">
          <span className="chat-eyebrow">
            {isGlobalProject
              ? 'GLOBAL ADMIN WORKSPACE'
              : projectName
                ? projectName.toUpperCase()
                : 'CHAT STUDIO'}
          </span>
          <h2>
            {canEdit
              ? isGlobalProject
                ? 'Global Admin Console'
                : 'Start a conversation'
              : 'Select a conversation'}
          </h2>
          <p>
            {isGlobalProject
              ? 'Host diagnostics, Pi extensions, self-releases, and cross-project orchestration.'
              : canEdit
                ? 'Type a prompt below, pick your scope or identity if needed, and jump straight in.'
                : 'Choose a conversation below to inspect its history, memory, and scoped files.'}
          </p>
          <div className="ws-launchpad-hero-actions">
            {onOpenProject && !isGlobalProject && (
              <button type="button" className="btn btn-sm" onClick={onOpenProject}>
                <Layers size={13} aria-hidden="true" />
                <span>Project page &amp; knowledge</span>
              </button>
            )}
            {isAdmin && onProjectChange && !isGlobalProject && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onProjectChange(GLOBAL_WORKSPACE_PROJECT_ID)}
              >
                <Globe size={13} aria-hidden="true" />
                <span>Global Admin</span>
              </button>
            )}
          </div>
        </div>

        {canEdit && projectState === 'ready' && (
          <form
            className="ws-studio-composer"
            aria-label="Quick start conversation"
            onSubmit={async (e) => {
              e.preventDefault();
              await submitOpening();
            }}
          >
            <textarea
              ref={textareaRef}
              rows={3}
              className="ws-studio-textarea"
              aria-label="Opening message"
              placeholder={
                modelSelection.validModel
                  ? 'What would you like to work on?'
                  : 'Draft your opening message (select a provider and model below to send)…'
              }
              value={openingPrompt}
              disabled={busy}
              onChange={(e) => setOpeningPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void submitOpening();
                }
              }}
            />

            <div className="ws-studio-controls">
              {/* Identity inline pills */}
              <div className="ws-studio-pill-group" aria-label="Identity">
                <span className="ws-studio-pill-label">Identity</span>
                <div className="ws-studio-pills">
                  {identities.map((item) => {
                    const { tone, initials } = agentTone(item.name);
                    const selected = agent === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-pressed={selected}
                        title={item.description || item.name}
                        className={cx('ws-identity-chip ws-studio-chip', selected && 'selected')}
                        onClick={() => onAgentChange(item.id)}
                      >
                        <span className={cx('ws-mini-avatar', `ws-tone-${tone}`)}>{initials}</span>
                        <span>{item.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Scope & Mode compact row */}
              <div className="ws-studio-inline-row">
                {!isGlobalProject && (
                  <div className="ws-studio-pill-group" aria-label="Subproject scope">
                    <span className="ws-studio-pill-label">Scope</span>
                    <div className="ws-studio-pills">
                      <button
                        type="button"
                        aria-pressed={!scope}
                        className={cx('ws-scope-pill', !scope && 'selected')}
                        onClick={() => onScopeChange('')}
                      >
                        <Bot size={11} aria-hidden="true" />
                        Project only
                      </button>
                      {workspace.scopes.map((sc) => (
                        <button
                          key={sc.id}
                          type="button"
                          aria-pressed={scope === sc.id}
                          className={cx('ws-scope-pill', scope === sc.id && 'selected')}
                          onClick={() => onScopeChange(sc.id)}
                        >
                          <FolderGit2 size={11} aria-hidden="true" />
                          {sc.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="ws-studio-pill-group" aria-label="Execution mode">
                  <span className="ws-studio-pill-label">Mode</span>
                  <div className="ws-mode-toggle">
                    <button
                      type="button"
                      aria-pressed={mode === 'host'}
                      className={cx('ws-mode-btn', mode === 'host' && 'selected')}
                      onClick={() => onModeChange('host')}
                    >
                      <Terminal size={11} aria-hidden="true" />
                      Host
                    </button>
                    <button
                      type="button"
                      aria-pressed={mode === 'sandbox'}
                      className={cx('ws-mode-btn', mode === 'sandbox' && 'selected')}
                      disabled={!workspace.sandbox?.available}
                      title={workspace.sandbox?.reason || 'OS-isolated Docker sandbox'}
                      onClick={() => onModeChange('sandbox')}
                    >
                      <ShieldCheck size={11} aria-hidden="true" />
                      Sandbox
                    </button>
                  </div>
                </div>
              </div>

              {/* Model & Thinking inline strip */}
              <div className="ws-studio-model-row">
                <ModelThinkingPickers variant="launchpad" disabled={busy} {...modelSelection} />
              </div>
            </div>

            <div className="ws-studio-footer">
              <span className="ws-studio-hint">
                <CornerDownLeft size={11} aria-hidden="true" /> Enter to start · Shift+Enter for new line
              </span>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={busy || !project || projectState !== 'ready'}
              >
                <MessageSquarePlus size={14} aria-hidden="true" />
                {canSendOpening ? 'Start & send' : 'Start conversation'}
              </button>
            </div>
          </form>
        )}

        {recentSessions.length > 0 && (
          <section className="ws-recent-section" aria-label="Recent conversations">
            <div className="ws-recent-head">
              <span className="chat-section-label">Recent conversations</span>
            </div>
            <div className="ws-recent-grid">
              {recentSessions.map((s) => {
                const { tone, initials } = agentTone(s.agentName);
                const sc = s.scopeId ? scopeMap.get(s.scopeId) : undefined;
                const isLive = ['running', 'queued'].includes(s.status);
                const rel = formatRelativeTime(s.lastActivity || s.updated || s.created);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className="ws-recent-card"
                    onClick={() => onSelectSession(s.id)}
                  >
                    <div className="ws-recent-card-top">
                      <span className={cx('ws-mini-avatar', `ws-tone-${tone}`, isLive && 'live')}>
                        {initials}
                      </span>
                      <div className="ws-recent-title-wrap">
                        <strong>{s.title}</strong>
                        <small>{s.agentName}</small>
                      </div>
                      {s.forkedFromSessionId && (
                        <GitFork size={12} className="ws-pin-mark" aria-hidden="true" />
                      )}
                      {s.pinned && <Pin size={12} className="ws-pin-mark" aria-hidden="true" />}
                      <ArrowRight size={14} className="ws-recent-arrow" aria-hidden="true" />
                    </div>

                    <div className="ws-recent-card-meta">
                      <span className={cx('ws-status-chip', isLive && 'live')}>{s.status}</span>
                      <span className="ws-meta-chip">{s.mode}</span>
                      {sc && <span className="ws-meta-chip">{sc.name}</span>}
                      {(s.pendingApprovalCount || 0) > 0 && (
                        <span className="ws-meta-chip warn">
                          <ShieldAlert size={11} aria-hidden="true" />
                          Approval
                        </span>
                      )}
                      {rel && <span className="ws-recent-time">{rel}</span>}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
