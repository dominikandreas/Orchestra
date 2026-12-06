import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  FileEdit,
  FileText,
  FolderOpen,
  GitBranch,
  GitFork,
  Loader2,
  Mail,
  Minimize2,
  Pencil,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle
} from 'lucide-react';
import { cx, GLOBAL_WORKSPACE_PROJECT_ID, thinkingLabel, type Item } from '../lib';
import { MessageAttachments } from '../attachments';
import type {
  PairedToolCall,
  TranscriptItem,
  WorkspaceCompaction,
  WorkspaceScope,
  WorkspaceSession,
  WorkspaceTurn
} from './types';
import {
  agentTone,
  formatRelativeTime,
  formatTokenCount,
  formatToolPayload
} from './utils';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import { AdminActionCard } from './AdminActionCard';

interface TranscriptTimelineProps {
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
  onSelectSession: (id: string) => void;
  onUseStarterPrompt: (prompt: string) => void;
}

function ToolIconBase({ name }: { name: string }) {
  const lower = name.toLowerCase();
  if (lower.includes('read_file')) return <FileText size={13} aria-hidden="true" />;
  if (lower.includes('write_file') || lower.includes('edit_file')) {
    return <FileEdit size={13} aria-hidden="true" />;
  }
  if (lower.includes('list_files')) return <FolderOpen size={13} aria-hidden="true" />;
  if (lower.includes('bash') || lower.includes('command')) {
    return <Terminal size={13} aria-hidden="true" />;
  }
  if (lower.includes('memory')) return <BookOpen size={13} aria-hidden="true" />;
  if (
    lower.includes('spawn') ||
    lower.includes('change') ||
    lower.includes('merge') ||
    lower.includes('pipeline')
  ) {
    return <GitBranch size={13} aria-hidden="true" />;
  }
  if (lower.includes('deploy') || lower.includes('release')) {
    return <Sparkles size={13} aria-hidden="true" />;
  }
  if (lower.includes('message') || lower.includes('communicate')) {
    return <Mail size={13} aria-hidden="true" />;
  }
  return <Wrench size={13} aria-hidden="true" />;
}

function CopyMiniButtonBase({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <button type="button" className="ws-copy-mini" onClick={() => void onCopy()} title={label}>
      {copied ? <Check size={12} /> : <Copy size={12} />}
      <span>{copied ? 'Copied' : label}</span>
    </button>
  );
}

function ToolCallRowBase({ call }: { call: PairedToolCall }) {
  const statusLabel =
    call.status === 'running'
      ? `Tool started: ${call.name}`
      : call.status === 'failed'
        ? `Tool failed: ${call.name}`
        : `Tool completed: ${call.name}`;

  const formattedArgs = call.args ? formatToolPayload(call.args) : '';
  const formattedResult = call.result !== undefined ? formatToolPayload(call.result) : '';

  return (
    <details className={cx('ws-tool-call', `ws-tool-${call.status}`)}>
      <summary className="ws-tool-call-summary">
        <ChevronRight size={13} className="ws-tool-chevron" aria-hidden="true" />
        <span className="ws-tool-icon">
          <ToolIcon name={call.name} />
        </span>
        <span className="ws-tool-label">{statusLabel}</span>
        {call.target && <code className="ws-tool-target">{call.target}</code>}
        <span className={cx('ws-tool-pill', `ws-tool-pill-${call.status}`)}>
          {call.status === 'running' ? (
            <>
              <Loader2 size={11} className="spin" aria-hidden="true" />
              Running
            </>
          ) : call.status === 'failed' ? (
            <>
              <XCircle size={11} aria-hidden="true" />
              Failed
            </>
          ) : (
            <>
              <CheckCircle2 size={11} aria-hidden="true" />
              Done
            </>
          )}
        </span>
      </summary>

      <div className="ws-tool-call-body">
        <div className="ws-tool-pane">
          <div className="ws-tool-pane-head">
            <span>Tool started: {call.name}</span>
            {formattedArgs && <CopyMiniButton text={formattedArgs} label="Copy args" />}
          </div>
          <pre>{formattedArgs || '{}'}</pre>
        </div>

        {call.status !== 'running' && (
          <div className={cx('ws-tool-pane', call.status === 'failed' && 'ws-tool-pane-error')}>
            <div className="ws-tool-pane-head">
              <span>
                {call.status === 'failed' ? 'Tool failed' : 'Tool completed'}: {call.name}
              </span>
              {formattedResult && <CopyMiniButton text={formattedResult} label="Copy output" />}
            </div>
            <pre>{formattedResult || '(no output)'}</pre>
          </div>
        )}
      </div>
    </details>
  );
}

function ThinkingCardBase({ text, isLive }: { text: string; isLive: boolean }) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const isOpen = userOpen !== null ? userOpen : isLive;

  useEffect(() => {
    if (isLive && isOpen && bodyRef.current && atBottomRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [text, isLive, isOpen]);

  return (
    <article className={cx('chat-event chat-event-thinking ws-thinking-card', isLive && 'is-live')}>
      <details
        open={isOpen}
        onToggle={(e) => {
          const next = (e.currentTarget as HTMLDetailsElement).open;
          setUserOpen(next);
          if (next) {
            atBottomRef.current = true;
            if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
          }
        }}
      >
        <summary className="ws-thinking-summary">
          <ChevronRight size={13} className="ws-thinking-chevron" aria-hidden="true" />
          <Brain size={13} className={cx('ws-thinking-icon', isLive && 'pulse-icon')} aria-hidden="true" />
          <span className="ws-thinking-title">{isLive ? 'Reasoning…' : 'Reasoning'}</span>
          <span className="ws-thinking-meta">
            {isLive && <span className="ws-live-dot" aria-hidden="true" />}
            <span>{text.length.toLocaleString()} chars</span>
          </span>
        </summary>
        <div
          ref={bodyRef}
          className="ws-thinking-body"
          onScroll={() => {
            if (!bodyRef.current) return;
            const { scrollTop, scrollHeight, clientHeight } = bodyRef.current;
            atBottomRef.current = scrollHeight - scrollTop - clientHeight <= 30;
          }}
        >
          <div className="ws-thinking-actions">
            <CopyMiniButton text={text} label="Copy reasoning" />
          </div>
          <pre className="ws-thinking-pre">{text}</pre>
        </div>
      </details>
    </article>
  );
}

function ToolGroupCardBase({ calls }: { calls: PairedToolCall[] }) {
  const hasRunning = calls.some((c) => c.status === 'running');
  const hasFailed = calls.some((c) => c.status === 'failed');
  const [expanded, setExpanded] = useState(() => hasRunning || hasFailed || calls.length <= 4);
  const uniqueNames = [...new Set(calls.map((c) => c.name))];
  const summaryNames =
    uniqueNames.length <= 3
      ? uniqueNames.join(', ')
      : `${uniqueNames.slice(0, 3).join(', ')} +${uniqueNames.length - 3}`;

  return (
    <article
      className={cx(
        'chat-event chat-event-tool ws-tool-group',
        hasRunning && 'is-running',
        hasFailed && 'has-failed'
      )}
    >
      <details
        open={expanded}
        onToggle={(e) => setExpanded((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary className="ws-tool-group-summary">
          <span className="ws-tool-group-icon">
            {hasRunning ? (
              <Loader2 size={14} className="spin" aria-hidden="true" />
            ) : hasFailed ? (
              <AlertTriangle size={14} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={14} aria-hidden="true" />
            )}
          </span>
          <span className="ws-tool-group-title">
            {hasRunning
              ? `Running ${calls.find((c) => c.status === 'running')?.name || 'tool'}…`
              : `${calls.length} ${calls.length === 1 ? 'tool call' : 'tool calls'}`}
          </span>
          <span className="ws-tool-group-names">{summaryNames}</span>
          <ChevronRight size={14} className="ws-group-chevron" aria-hidden="true" />
        </summary>
        <div className="ws-tool-group-list">
          {calls.map((call) => (
            <ToolCallRow key={call.id} call={call} />
          ))}
        </div>
      </details>
    </article>
  );
}

function CompactionDividerBase({
  tokensBefore,
  estimatedTokensAfter,
  summary
}: {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  summary?: string;
}) {
  return (
    <div className="ws-compaction-divider" role="separator" aria-label="Context compacted">
      <div className="ws-compaction-line" />
      <div
        className="ws-compaction-badge"
        title={summary || 'Session history summarized to conserve context'}
      >
        <Minimize2 size={11} aria-hidden="true" />
        <span>
          Context compacted (
          {tokensBefore
            ? `${formatTokenCount(tokensBefore)} tokens summarized${
                estimatedTokensAfter ? ` → ~${formatTokenCount(estimatedTokensAfter)}` : ''
              }`
            : 'History summarized'}
          )
        </span>
      </div>
      <div className="ws-compaction-line" />
    </div>
  );
}

type TimelineSlot =
  | { kind: 'item'; item: TranscriptItem; index: number; createdMs: number; order: number }
  | { kind: 'action'; action: Item; createdMs: number; order: number }
  | { kind: 'compaction'; compaction: WorkspaceCompaction; key: string; createdMs: number; order: number };

// Memoized row/card components for the transcript list: props are primitives or
// arrays owned by the caller's memoized state, so shallow compare avoids
// re-rendering large trees when the timeline re-renders for unrelated reasons.
const ToolIcon = React.memo(ToolIconBase);
const CopyMiniButton = React.memo(CopyMiniButtonBase);
const ToolCallRow = React.memo(ToolCallRowBase);
const ThinkingCard = React.memo(ThinkingCardBase);
const ToolGroupCard = React.memo(ToolGroupCardBase);
const CompactionDivider = React.memo(CompactionDividerBase);

export function TranscriptTimeline({
  session,
  scope,
  sessions,
  items,
  turns,
  compactions = [],
  actions = [],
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
  onSelectSession,
  onUseStarterPrompt
}: TranscriptTimelineProps) {
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [confirmDeleteTurnId, setConfirmDeleteTurnId] = useState<string | null>(null);

  useEffect(() => {
    setEditingTurnId(null);
    setEditDraft('');
    setConfirmDeleteTurnId(null);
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
  const { actionsByAnchorIndex, standaloneActions } = useMemo(() => {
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

    const byIndex = new Map<number, Item[]>();
    const standalone: Item[] = [];
    for (const act of actions) {
      const tid = act.workspaceTurnId;
      if (tid && anchorByTurn.has(tid)) {
        const idx = anchorByTurn.get(tid)!;
        const arr = byIndex.get(idx) || [];
        arr.push(act);
        byIndex.set(idx, arr);
      } else {
        standalone.push(act);
      }
    }
    return { actionsByAnchorIndex: byIndex, standaloneActions: standalone };
  }, [items, actions]);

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
    if (standaloneActions.length === 0 && extraCompactions.length === 0) {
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
  }, [items, standaloneActions, extraCompactions]);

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

  const renderInlineActions = (index: number) => {
    const turnActs = actionsByAnchorIndex.get(index);
    if (!turnActs?.length) return null;
    return (
      <div className="ws-turn-actions-cards">
        {turnActs.map((act) => (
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

        {timelineSlots.map((slot) => {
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
                  <div className="ws-msg-header">
                    <strong>You</strong>
                    <div className="ws-msg-badges">
                      {turn?.allowEdits && <span className="ws-turn-badge">Edits</span>}
                      {turn?.allowCommands && <span className="ws-turn-badge warn">Commands</span>}
                      {turn?.thinkingLevel && turn.thinkingLevel !== 'off' && (
                        <span className="ws-turn-badge ws-turn-thinking">
                          <Brain size={10} aria-hidden="true" />
                          {thinkingLabel[turn.thinkingLevel] || turn.thinkingLevel}
                        </span>
                      )}
                      {turn?.model && <span className="ws-turn-model">{turn.model}</span>}
                      {item.created && (
                        <span className="ws-msg-time">{formatRelativeTime(item.created)}</span>
                      )}
                    </div>
                  </div>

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

                  {!isEditing && (
                    <div className="ws-turn-action-bar">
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
            const { tone, initials } = agentTone(item.agentName);
            return (
              <React.Fragment key={item.id}>
                <article className="chat-event chat-event-text ws-msg-assistant">
                  <div className="ws-msg-header">
                    <div className="ws-agent-tag">
                      <span className={cx('ws-msg-avatar', `ws-tone-${tone}`)}>{initials}</span>
                      <strong>{item.agentName}</strong>
                    </div>
                    <div className="ws-msg-badges">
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
                  </div>
                  <div className="chat-message-markdown">
                    <WorkspaceMarkdown>{item.text}</WorkspaceMarkdown>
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
