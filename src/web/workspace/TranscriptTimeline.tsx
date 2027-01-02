import { ExternalDeployApprovalCard, type ExternalApprovalProps } from './ExternalDeployApprovalCard';
import React, { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, ArrowRight, Bot, GitFork, Mail, Pencil, Sparkles, Terminal, Trash2, X } from 'lucide-react';
import { cx, GLOBAL_WORKSPACE_PROJECT_ID, type Item } from '../lib';
import { MessageAttachments } from '../attachments';
import type { TranscriptItem, WorkspaceCompaction, WorkspaceScope, WorkspaceSession, WorkspaceTurn } from './types';
import { agentTone, formatRelativeTime } from './utils';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import { AdminActionCard } from './AdminActionCard';
interface TranscriptTimelineProps extends ExternalApprovalProps {
  externalOperations?: Item[];
  session: WorkspaceSession;
  scope?: WorkspaceScope;
  sessions: WorkspaceSession[];
  items: TranscriptItem[];
  turns: WorkspaceTurn[];
  compactions?: WorkspaceCompaction[];
  actions?: Item[];
  actionLogs?: Record<string, { loading?: boolean; log?: string; error?: string }>;
  decidingActionId?: string | null;
  active: boolean;
  canEdit: boolean;
  isAdmin?: boolean;
  busy?: boolean;
  dismissedErrorIds?: Set<string>;
  onDismissTurnError?: (turnId: string, itemId?: string) => void;
  onEditTurn?: (turnId: string, message: string) => Promise<void> | void;
  onDeleteTurn?: (turnId: string) => Promise<void> | void;
  onForkFromTurn?: (turnId: string) => Promise<void> | void;
  onDecideAction?: (actionId: string, decision: 'approve' | 'reject') => void;
  onDeleteAction?: (actionId: string) => void;
  onLoadActionLog?: (actionId: string) => void;
  transcriptRef: React.RefObject<HTMLDivElement | null>;
  transcriptEndRef: React.RefObject<HTMLDivElement | null>;
  onTranscriptScroll: () => void;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: (onBeforeApply?: () => void) => Promise<boolean | void> | void;
  onBeforePrepend?: () => void;
  onRestorePrependScroll?: () => void;
  onSelectSession: (id: string) => void;
  onUseStarterPrompt: (prompt: string) => void;
}

export const INITIAL_VISIBLE_TURNS = 30;
const VISIBLE_TURNS_STEP = 30;

import { CopyMiniButton, ThinkingCard, ToolGroupCard, CompactionDivider, TimelineSlot } from './transcript-cards';
export function TranscriptTimeline({
  session,
  scope,
  sessions,
  items,
  turns,
  compactions = [],
  actions = [],
  externalOperations = [],
  decidingExternalId,
  onApproveExternal,
  onRejectExternal,
  onRefreshExternal,
  onOpenExternalDeployment,
  actionLogs = {},
  decidingActionId = null,
  active,
  canEdit,
  isAdmin = false,
  busy = false,
  dismissedErrorIds,
  onDismissTurnError,
  onEditTurn,
  onDeleteTurn,
  onForkFromTurn,
  onDecideAction,
  onDeleteAction,
  onLoadActionLog,
  transcriptRef,
  transcriptEndRef,
  onTranscriptScroll,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  onBeforePrepend,
  onRestorePrependScroll,
  onSelectSession,
  onUseStarterPrompt
}: TranscriptTimelineProps) {
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [confirmDeleteTurnId, setConfirmDeleteTurnId] = useState<string | null>(null);
  const [visibleTurnCount, setVisibleTurnCount] = useState(INITIAL_VISIBLE_TURNS);

  useEffect(() => {
    setEditingTurnId(null);
    setEditDraft('');
    setConfirmDeleteTurnId(null);
    setVisibleTurnCount(INITIAL_VISIBLE_TURNS);
  }, [session.id]);

  const turnMap = useMemo(() => {
    const map = new Map<string, WorkspaceTurn>();
    for (const t of turns) {
      map.set(t.id, t);
    }
    return map;
  }, [turns]);

  const sessionMap = useMemo(() => {
    const map = new Map<string, WorkspaceSession>();
    for (const s of sessions) {
      map.set(s.id, s);
    }
    return map;
  }, [sessions]);

  const turnIdsWithError = useMemo(
    () => new Set(turns.filter((t) => Boolean(t.error)).map((t) => t.id)),
    [turns]
  );

  const turnErrors = useMemo(
    () => turns.filter((t) => Boolean(t.error) && !t.errorDismissed && !dismissedErrorIds?.has(t.id)),
    [turns, dismissedErrorIds]
  );

  // Anchor inline turn-linked adminActions at the last non-user item of each turn (or user item as fallback before output starts)
  const { actionsByAnchorIndex, standaloneActions, externalByIndex, standaloneExternal } = useMemo(() => {
    const anchorByTurn = new Map<string, number>();
    items.forEach((item, idx) => {
      if (item.kind === 'compaction') return;
      const tid = 'turnId' in item ? item.turnId : undefined;
      if (!tid) return;
      if (item.kind !== 'user') {
        anchorByTurn.set(tid, idx);
      } else if (!anchorByTurn.has(tid)) {
        anchorByTurn.set(tid, idx);
      }
    });

    function anchor(rows: Item[]) {
      const byIndex = new Map<number, Item[]>();
      const standalone: Item[] = [];
      for (const row of rows) {
        const idx = anchorByTurn.get(row.workspaceTurnId);
        if (idx === undefined) standalone.push(row);
        else byIndex.set(idx, [...(byIndex.get(idx) || []), row]);
      }
      return { byIndex, standalone };
    }
    const admin = anchor(actions);
    const external = anchor(externalOperations);
    return { actionsByAnchorIndex: admin.byIndex, standaloneActions: admin.standalone,
      externalByIndex: external.byIndex, standaloneExternal: external.standalone };
  }, [items, actions, externalOperations]);

  // Include compaction records from snapshot that are not already present as stream events
  const extraCompactions = useMemo(() => {
    const streamCompactions = items.filter(
      (it): it is Extract<TranscriptItem, { kind: 'compaction' }> => it.kind === 'compaction'
    );
    return compactions.filter((c) => {
      return !streamCompactions.some(
        (sc) =>
          (c.tokensBefore !== undefined && sc.tokensBefore === c.tokensBefore && sc.summary === c.summary) ||
          (c.timestamp && sc.created && c.timestamp === sc.created)
      );
    });
  }, [items, compactions]);

  const timelineSlots = useMemo<TimelineSlot[]>(() => {
    const slots: TimelineSlot[] = [];
    const parseTs = (iso?: string) => {
      const t = iso ? Date.parse(iso) : NaN;
      return Number.isFinite(t) && t > 0 ? t : 0;
    };

    let lastItemMs = 0;
    items.forEach((item, index) => {
      const parsed = parseTs(item.created);
      if (parsed > 0) lastItemMs = parsed;
      slots.push({
        kind: 'item',
        item,
        index,
        createdMs: parsed || lastItemMs,
        order: index
      });
    });
    standaloneActions.forEach((act, idx) => {
      slots.push({
        kind: 'action',
        action: act,
        createdMs: parseTs(act.created),
        order: idx
      });
    });
    standaloneExternal.forEach((operation, order) => {
      slots.push({ kind: 'external', operation, createdMs: parseTs(operation.created), order });
    });
    extraCompactions.forEach((c, idx) => {
      slots.push({
        kind: 'compaction',
        compaction: c,
        key: `snap-cmp-${c.id || c.timestamp || idx}`,
        createdMs: parseTs(c.timestamp),
        order: idx
      });
    });

    // If there are no standalone actions or extra compactions, preserve exact stream sequence order
    if (standaloneActions.length === 0 && standaloneExternal.length === 0 && extraCompactions.length === 0) {
      return slots;
    }

    const kindRank = (slot: TimelineSlot) =>
      slot.kind === 'item' ? 0 : slot.kind === 'compaction' ? 1 : 2;

    return slots.sort((a, b) => {
      if (a.createdMs !== b.createdMs) {
        return a.createdMs - b.createdMs;
      }
      const rankDiff = kindRank(a) - kindRank(b);
      if (rankDiff !== 0) return rankDiff;
      return a.order - b.order;
    });
  }, [items, standaloneActions, standaloneExternal, extraCompactions]);

  const { visibleSlots, hiddenTurnCount } = useMemo(() => {
    const turnKeyForSlot = (slot: TimelineSlot): string | null => {
      if (slot.kind !== 'item') return null;
      const it = slot.item;
      if ('turnId' in it && it.turnId) return it.turnId;
      if (it.kind === 'user') return `user-${it.seq}`;
      return null;
    };

    const allTurnKeys = new Set<string>();
    for (const slot of timelineSlots) {
      const key = turnKeyForSlot(slot);
      if (key) allTurnKeys.add(key);
    }
    if (allTurnKeys.size <= visibleTurnCount) {
      return { visibleSlots: timelineSlots, hiddenTurnCount: 0 };
    }

    const keptTurns = new Set<string>();
    let sliceStart = 0;
    for (let i = timelineSlots.length - 1; i >= 0; i--) {
      const key = turnKeyForSlot(timelineSlots[i]);
      if (key && !keptTurns.has(key)) {
        if (keptTurns.size >= visibleTurnCount) {
          sliceStart = i + 1;
          break;
        }
        keptTurns.add(key);
      }
    }
    return {
      visibleSlots: timelineSlots.slice(sliceStart),
      hiddenTurnCount: Math.max(0, allTurnKeys.size - keptTurns.size)
    };
  }, [timelineSlots, visibleTurnCount]);

  useLayoutEffect(() => {
    onRestorePrependScroll?.();
  }, [visibleSlots.length, onRestorePrependScroll]);

  const isGlobal = session.projectId === GLOBAL_WORKSPACE_PROJECT_ID;
  const starterPrompts = isGlobal
    ? [
        'Inspect workspace_state and summarize active projects, releases, and pending approvals.',
        'Check Orchestra self_status and source checkout alignment.',
        'List available skills and propose any missing operational runbook.'
      ]
    : scope
      ? [
          `Map out the key files and architecture in ${scope.name}.`,
          'Review our curated project memory and suggest missing decisions.',
          'Find potential edge cases or TODOs in this subproject.'
        ]
      : [
          'Summarize our curated project memory and instructions.',
          'Help design an implementation plan for our next milestone.',
          'Draft clean project instructions for future conversations.'
        ];

  const { tone: agentColor, initials: agentInitials } = agentTone(session.agentName);

  const renderExternal = (op: Item) => (
    <ExternalDeployApprovalCard key={op.id} operation={op} isAdmin={isAdmin} busy={busy}
      deciding={decidingExternalId === op.id} onApprove={onApproveExternal} onReject={onRejectExternal}
      onRefresh={onRefreshExternal} onOpenExternalDeployment={onOpenExternalDeployment} />
  );

  const renderInlineActions = (index: number) => {
    const turnActs = actionsByAnchorIndex.get(index);
    const external = externalByIndex.get(index);
    if (!external?.length && !turnActs?.length) return null;
    return (
      <div className="ws-turn-actions-cards">
        {external?.map(renderExternal)}
        {turnActs?.map((act) => (
          <AdminActionCard
            key={act.id}
            action={act}
            variant="inline"
            isAdmin={isAdmin}
            busy={busy}
            deciding={decidingActionId === act.id}
            actionLog={actionLogs[act.id]}
            onDecide={onDecideAction}
            onDelete={onDeleteAction}
            onLoadLog={onLoadActionLog}
          />
        ))}
      </div>
    );
  };

  return (
    <div
      ref={transcriptRef}
      tabIndex={0}
      className="chat-transcript ws-transcript"
      aria-label="Conversation output"
      role="region"
      onScroll={onTranscriptScroll}
    >
      <div className="ws-transcript-inner">
        {!timelineSlots.length && !turnErrors.length && (
          <div className="chat-transcript-empty ws-empty-stage">
            <div className={cx('ws-empty-avatar', `ws-tone-${agentColor}`)}>{agentInitials}</div>
            <strong>Ready when you are.</strong>
            <p>
              Send a message to start this conversation with {session.agentName}.
            </p>
            <div className="ws-empty-meta">
              <span>
                {isGlobal
                  ? 'Global Admin Workspace'
                  : scope
                    ? `${scope.name} (${scope.directory})`
                    : 'Project conversation'}
              </span>
              <span>·</span>
              <span>{session.mode === 'sandbox' ? 'Sandbox isolated' : 'Host mode'}</span>
            </div>
            {canEdit && (
              <div className="ws-starter-grid">
                {starterPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="ws-starter-pill"
                    onClick={() => onUseStarterPrompt(prompt)}
                  >
                    <Sparkles size={13} aria-hidden="true" />
                    <span>{prompt}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {hiddenTurnCount > 0 ? (
          <div className="ws-history-load-bar">
            <button
              type="button"
              className="btn btn-sm ws-history-load-btn"
              onClick={() => {
                onBeforePrepend?.();
                setVisibleTurnCount((n) => n + VISIBLE_TURNS_STEP);
              }}
            >
              Show earlier messages ({hiddenTurnCount} earlier {hiddenTurnCount === 1 ? 'turn' : 'turns'})
            </button>
          </div>
        ) : hasOlder && onLoadOlder ? (
          <div className="ws-history-load-bar">
            <button
              type="button"
              className="btn btn-sm ws-history-load-btn"
              disabled={loadingOlder}
              onClick={() => {
                void onLoadOlder(() => {
                  onBeforePrepend?.();
                  setVisibleTurnCount((n) => n + VISIBLE_TURNS_STEP);
                });
              }}
            >
              {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
            </button>
          </div>
        ) : null}

        {visibleSlots.map((slot) => {
          if (slot.kind === 'compaction') {
            return (
              <CompactionDivider
                key={slot.key}
                tokensBefore={slot.compaction.tokensBefore}
                estimatedTokensAfter={slot.compaction.estimatedTokensAfter}
                summary={slot.compaction.summary}
              />
            );
          }

          if (slot.kind === 'external') {
            return <article key={slot.operation.id} className="chat-event ws-standalone-action">{renderExternal(slot.operation)}</article>;
          }
          if (slot.kind === 'action') {
            return (
              <article key={`act-${slot.action.id}`} className="chat-event ws-standalone-action">
                <AdminActionCard
                  action={slot.action}
                  variant="inline"
                  isAdmin={isAdmin}
                  busy={busy}
                  deciding={decidingActionId === slot.action.id}
                  actionLog={actionLogs[slot.action.id]}
                  onDecide={onDecideAction}
                  onDelete={onDeleteAction}
                  onLoadLog={onLoadActionLog}
                />
              </article>
            );
          }

          const { item, index } = slot;

          if (item.kind === 'compaction') {
            return (
              <CompactionDivider
                key={item.id}
                tokensBefore={item.tokensBefore}
                estimatedTokensAfter={item.estimatedTokensAfter}
                summary={item.summary}
              />
            );
          }

          if (item.kind === 'user') {
            const turn = item.turnId ? turnMap.get(item.turnId) : undefined;
            const isEditing = Boolean(item.turnId && editingTurnId === item.turnId);
            const isConfirmDelete = Boolean(item.turnId && confirmDeleteTurnId === item.turnId);
            const userImages = turn?.images?.length ? turn.images : item.images;
            const userAttachments = turn?.attachments?.length ? turn.attachments : item.attachments;

            return (
              <React.Fragment key={item.id}>
                <article className={cx('chat-event chat-event-user ws-msg-user', isEditing && 'editing')}>
                  <div className="ws-user-bubble">
                    {isEditing ? (
                      <form
                        className="ws-turn-edit-form"
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (!item.turnId || !editDraft.trim() || !onEditTurn) return;
                          await onEditTurn(item.turnId, editDraft.trim());
                          setEditingTurnId(null);
                        }}
                      >
                        <textarea
                          aria-label="Edit turn message"
                          autoFocus
                          rows={3}
                          value={editDraft}
                          onChange={(e) => setEditDraft(e.target.value)}
                          onKeyDown={async (e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingTurnId(null);
                            } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                              e.preventDefault();
                              if (item.turnId && editDraft.trim() && onEditTurn) {
                                await onEditTurn(item.turnId, editDraft.trim());
                                setEditingTurnId(null);
                              }
                            }
                          }}
                        />
                        <div className="ws-turn-edit-actions">
                          <button
                            type="button"
                            className="btn btn-xs"
                            disabled={busy}
                            onClick={() => setEditingTurnId(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            className="btn btn-xs btn-primary"
                            disabled={busy || !editDraft.trim()}
                          >
                            Save edit
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        {item.text && <p className="chat-plain-message">{item.text}</p>}
                        <MessageAttachments images={userImages} attachments={userAttachments} />
                      </>
                    )}

                  </div>
                  {!isEditing && (
                    <div className="ws-turn-action-bar">
                      {turn?.model && <span className="ws-turn-model">{turn.model}</span>}
                      {item.created && <span className="ws-msg-time">{formatRelativeTime(item.created)}</span>}
                      {item.text && <CopyMiniButton text={item.text} label="Copy" />}
                      {canEdit && !active && item.turnId && onEditTurn && (
                        <button
                          type="button"
                          className="ws-turn-btn"
                          title="Edit message"
                          aria-label="Edit turn"
                          disabled={busy}
                          onClick={() => {
                            setEditingTurnId(item.turnId!);
                            setEditDraft(item.text);
                            setConfirmDeleteTurnId(null);
                          }}
                        >
                          <Pencil size={11} aria-hidden="true" />
                          <span>Edit</span>
                        </button>
                      )}
                      {canEdit && !active && item.turnId && onForkFromTurn && (
                        <button
                          type="button"
                          className="ws-turn-btn"
                          title="Fork conversation from this turn"
                          aria-label="Fork from here"
                          disabled={busy}
                          onClick={() => void onForkFromTurn(item.turnId!)}
                        >
                          <GitFork size={11} aria-hidden="true" />
                          <span>Fork from here</span>
                        </button>
                      )}
                      {canEdit && !active && item.turnId && onDeleteTurn && (
                        isConfirmDelete ? (
                          <span className="ws-turn-confirm-del">
                            <button
                              type="button"
                              className="ws-turn-btn danger"
                              disabled={busy}
                              onClick={async () => {
                                await onDeleteTurn(item.turnId!);
                                setConfirmDeleteTurnId(null);
                              }}
                            >
                              Confirm delete
                            </button>
                            <button
                              type="button"
                              className="ws-turn-btn"
                              disabled={busy}
                              onClick={() => setConfirmDeleteTurnId(null)}
                            >
                              Cancel
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="ws-turn-btn danger"
                            title="Delete turn"
                            aria-label="Delete turn"
                            disabled={busy}
                            onClick={() => setConfirmDeleteTurnId(item.turnId!)}
                          >
                            <Trash2 size={11} aria-hidden="true" />
                            <span>Delete</span>
                          </button>
                        )
                      )}
                    </div>
                  )}
                </article>
                {renderInlineActions(index)}
              </React.Fragment>
            );
          }

          if (item.kind === 'thinking') {
            return (
              <React.Fragment key={item.id}>
                <ThinkingCard
                  text={item.text}
                  isLive={active && index === items.length - 1}
                />
                {renderInlineActions(index)}
              </React.Fragment>
            );
          }

          if (item.kind === 'assistant') {
            return (
              <React.Fragment key={item.id}>
                <article className="chat-event chat-event-text ws-msg-assistant" aria-label={item.agentName}>
                  <div className="chat-message-markdown">
                    <WorkspaceMarkdown>{item.text}</WorkspaceMarkdown>
                  </div>
                  <div className="ws-turn-action-bar">
                    {item.created && (
                      <span className="ws-msg-time">{formatRelativeTime(item.created)}</span>
                    )}
                    <CopyMiniButton text={item.text} label="Copy" />
                    {canEdit && !active && item.turnId && onForkFromTurn && (
                      <button
                        type="button"
                        className="ws-turn-btn"
                        title="Fork conversation from this turn"
                        aria-label="Fork from here"
                        disabled={busy}
                        onClick={() => void onForkFromTurn(item.turnId!)}
                      >
                        <GitFork size={11} aria-hidden="true" />
                        <span>Fork</span>
                      </button>
                    )}
                  </div>
                </article>
                {renderInlineActions(index)}
              </React.Fragment>
            );
          }

          if (item.kind === 'tool_group') {
            return (
              <React.Fragment key={item.id}>
                <ToolGroupCard calls={item.items} />
                {renderInlineActions(index)}
              </React.Fragment>
            );
          }

          if (item.kind === 'command_block') {
            return (
              <React.Fragment key={item.id}>
                <article className="chat-event chat-event-command_output ws-terminal-card">
                  <div className="ws-terminal-head">
                    <span className="ws-terminal-title">
                      <Terminal size={13} aria-hidden="true" />
                      Command output
                    </span>
                    <div className="ws-terminal-meta">
                      <span>
                        {item.lineCount} {item.lineCount === 1 ? 'line' : 'lines'}
                      </span>
                      <CopyMiniButton text={item.output} label="Copy" />
                    </div>
                  </div>
                  <pre className="chat-plain-message ws-terminal-pre">{item.output}</pre>
                </article>
                {renderInlineActions(index)}
              </React.Fragment>
            );
          }

          if (item.kind === 'child') {
            const liveChild = item.childSessionId ? sessionMap.get(item.childSessionId) : undefined;
            const childStatus = liveChild?.status || 'queued';
            const { tone, initials } = agentTone(item.agentName);
            return (
              <article key={item.id} className="chat-event chat-event-child ws-child-card">
                <div className="ws-child-left">
                  <span className={cx('ws-msg-avatar', `ws-tone-${tone}`)}>{initials}</span>
                  <div>
                    <div className="ws-child-eyebrow">
                      <Bot size={12} aria-hidden="true" />
                      Spawned child conversation
                    </div>
                    <strong>
                      {item.agentName} · {item.title}
                    </strong>
                    <small className="ws-child-status">Status: {childStatus}</small>
                  </div>
                </div>
                {item.childSessionId && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onSelectSession(item.childSessionId!)}
                  >
                    Open conversation
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                )}
              </article>
            );
          }

          if (item.kind === 'communication' || item.kind === 'child_result') {
            const hasSource = Boolean(item.fromSessionId && sessionMap.has(item.fromSessionId));
            return (
              <article
                key={item.id}
                className={cx(
                  'chat-event ws-dispatch-card',
                  item.kind === 'child_result'
                    ? 'chat-event-child_result ws-dispatch-report'
                    : 'chat-event-communication'
                )}
              >
                <div className="ws-msg-header">
                  <div className="ws-dispatch-route">
                    <Mail size={13} aria-hidden="true" />
                    <strong>
                      {item.kind === 'communication'
                        ? `${item.fromAgent} → ${item.toAgent}`
                        : `Report from ${item.fromAgent}`}
                    </strong>
                    <small>{item.kind === 'communication' ? 'mailbox' : 'child report'}</small>
                  </div>
                  {hasSource && item.fromSessionId && (
                    <button
                      type="button"
                      className="ws-link-btn"
                      onClick={() => onSelectSession(item.fromSessionId!)}
                    >
                      Open source
                    </button>
                  )}
                </div>
                <p className="chat-plain-message">{item.text}</p>
              </article>
            );
          }

          if (
            (item.turnId && turnIdsWithError.has(item.turnId)) ||
            dismissedErrorIds?.has(item.id) ||
            (item.turnId && (dismissedErrorIds?.has(item.turnId) || turnMap.get(item.turnId)?.errorDismissed))
          ) {
            return renderInlineActions(index);
          }

          return (
            <React.Fragment key={item.id}>
              <article className="chat-event chat-event-status ws-status-card">
                <AlertCircle size={14} aria-hidden="true" />
                <div className="ws-status-card-body">
                  <strong>Session status: {item.status}</strong>
                  {item.detail && <p>{item.detail}</p>}
                </div>
                {onDismissTurnError && (
                  <button
                    type="button"
                    className="ws-dismiss-btn"
                    aria-label="Dismiss status notice"
                    title="Dismiss"
                    onClick={() => onDismissTurnError(item.turnId || item.id, item.id)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                )}
              </article>
              {renderInlineActions(index)}
            </React.Fragment>
          );
        })}

        {turnErrors.map((t) => (
          <div key={t.id} role="alert" className="ws-turn-error">
            <AlertTriangle size={15} aria-hidden="true" />
            <span className="ws-turn-error-text">
              <strong>{t.status}:</strong> {t.error}
            </span>
            {onDismissTurnError && (
              <button
                type="button"
                className="ws-dismiss-btn"
                aria-label="Dismiss warning"
                title="Dismiss warning"
                onClick={() => onDismissTurnError(t.id)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>
        ))}

        {active && (
          <div className="ws-streaming-bar" aria-hidden="true">
            <span className="ws-typing-dots">
              <i />
              <i />
              <i />
            </span>
            <span>{session.agentName} is working…</span>
          </div>
        )}

        <div ref={transcriptEndRef} className="chat-transcript-end" aria-hidden="true" />
      </div>
    </div>
  );
}
