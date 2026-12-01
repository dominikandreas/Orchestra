import React from 'react';
import { Loader2, Minimize2, Trash2 } from 'lucide-react';
import { Modal } from '../ui';
import type { WorkspaceSession } from './types';

interface CompactSessionModalProps {
  open: boolean;
  compacting: boolean;
  instructions: string;
  onInstructionsChange: (value: string) => void;
  tokens?: {
    total: number;
    input: number;
    output: number;
  } | null;
  ctxPct: number | null;
  onCompact: () => void;
  onClose: () => void;
}

export function CompactSessionModal({
  open,
  compacting,
  instructions,
  onInstructionsChange,
  tokens,
  ctxPct,
  onCompact,
  onClose
}: CompactSessionModalProps) {
  if (!open) return null;

  return (
    <Modal
      title="Compact conversation"
      size="md"
      onClose={() => {
        if (!compacting) onClose();
      }}
      footer={
        <>
          <button
            type="button"
            className="btn"
            disabled={compacting}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={compacting}
            onClick={onCompact}
          >
            {compacting ? <Loader2 size={13} className="spin" /> : <Minimize2 size={13} />}
            <span>{compacting ? 'Compacting…' : 'Compact conversation'}</span>
          </button>
        </>
      }
    >
      <div className="stack-sm">
        <p className="muted">
          Summarize earlier conversation turns to free context window capacity while preserving key decisions and files.
        </p>
        {tokens && (
          <div className="ws-compact-stats">
            <span>Total: <strong>{tokens.total.toLocaleString()}</strong></span>
            <span>Input: <strong>{tokens.input.toLocaleString()}</strong></span>
            <span>Output: <strong>{tokens.output.toLocaleString()}</strong></span>
            {ctxPct !== null && (
              <span>Context: <strong>{ctxPct}%</strong></span>
            )}
          </div>
        )}
        <label className="field">
          <span>Custom instructions (optional)</span>
          <textarea
            rows={3}
            placeholder="E.g. Keep all deployment SHAs, exact file paths, and open blockers…"
            value={instructions}
            onChange={(e) => onInstructionsChange(e.target.value)}
            disabled={compacting}
          />
        </label>
      </div>
    </Modal>
  );
}

interface DeleteSessionModalProps {
  session: WorkspaceSession | null;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function DeleteSessionModal({
  session,
  busy,
  onConfirm,
  onClose
}: DeleteSessionModalProps) {
  if (!session) return null;

  return (
    <Modal
      title="Delete conversation"
      size="sm"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={onConfirm}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>Delete</span>
          </button>
        </>
      }
    >
      <p>
        Delete <strong>{session.title}</strong>? This permanently removes the session, its turns, and transcript file.
      </p>
    </Modal>
  );
}
