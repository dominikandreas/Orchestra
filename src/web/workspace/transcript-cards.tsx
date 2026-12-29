import React,{useState,useEffect,useRef} from 'react';
import { AlertTriangle, BookOpen, Brain, Check, CheckCircle2, ChevronRight, Copy, FileEdit, FileText, FolderOpen, GitBranch, Loader2, Mail, Minimize2, Sparkles, Terminal, Wrench, XCircle } from 'lucide-react';
import { cx, type Item } from '../lib';
import { PairedToolCall, TranscriptItem, WorkspaceCompaction } from './types';
import { formatTokenCount, formatToolPayload } from './utils';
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

export type TimelineSlot =
  | { kind: 'external'; operation: Item; createdMs: number; order: number }
  | { kind: 'item'; item: TranscriptItem; index: number; createdMs: number; order: number }
  | { kind: 'action'; action: Item; createdMs: number; order: number }
  | { kind: 'compaction'; compaction: WorkspaceCompaction; key: string; createdMs: number; order: number };

// Memoized row/card components for the transcript list: props are primitives or
// arrays owned by the caller's memoized state, so shallow compare avoids
// re-rendering large trees when the timeline re-renders for unrelated reasons.
export const ToolIcon = React.memo(ToolIconBase);
export const CopyMiniButton = React.memo(CopyMiniButtonBase);
export const ToolCallRow = React.memo(ToolCallRowBase);
export const ThinkingCard = React.memo(ThinkingCardBase);
export const ToolGroupCard = React.memo(ToolGroupCardBase);
export const CompactionDivider = React.memo(CompactionDividerBase);
