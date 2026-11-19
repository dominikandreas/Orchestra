import React, { useEffect, useRef } from 'react';
import {
  AlertCircle,
  ArrowUp,
  Cpu,
  FileEdit,
  Loader2,
  RefreshCw,
  Square,
  Terminal
} from 'lucide-react';
import { cx } from '../lib';
import { VoiceButton } from '../voice';
import type {
  WorkspaceConnectionChoice,
  WorkspaceModelChoice,
  WorkspaceSession
} from './types';

interface WorkspaceComposerProps {
  project: string;
  session: WorkspaceSession;
  isAdmin: boolean;
  busy: boolean;
  active: boolean;
  providerChoices: WorkspaceConnectionChoice[];
  connectionState: string;
  connection: string;
  onConnectionChange: (nextConnection: string) => void;
  validModels: WorkspaceModelChoice[];
  modelState: string;
  modelError: string;
  model: string;
  onModelChange: (nextModel: string) => void;
  validModel: boolean;
  onRetryDiscovery: () => void;
  message: string;
  onMessageChange: (next: string) => void;
  edits: boolean;
  onEditsChange: (checked: boolean) => void;
  commands: boolean;
  onCommandsChange: (checked: boolean) => void;
  onSend: () => void;
  onCancel: () => void;
}

function hasSpeechRecognition(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}

export function WorkspaceComposer({
  project,
  session,
  isAdmin,
  busy,
  active,
  providerChoices,
  connectionState,
  connection,
  onConnectionChange,
  validModels,
  modelState,
  modelError,
  model,
  onModelChange,
  validModel,
  onRetryDiscovery,
  message,
  onMessageChange,
  edits,
  onEditsChange,
  commands,
  onCommandsChange,
  onSend,
  onCancel
}: WorkspaceComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const voiceAvailable = hasSpeechRecognition();

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 56), 220);
    el.style.height = `${nextHeight}px`;
  }, [message]);

  const commandsDisabled =
    !edits || !session.scopeId || (session.mode === 'host' && !isAdmin);

  const commandsDisabledReason = !session.scopeId
    ? 'Commands require a conversation scoped to a subproject.'
    : !edits
      ? 'Enable file & memory edits first to opt into commands.'
      : session.mode === 'host' && !isAdmin
        ? 'Host mode commands require administrator authority.'
        : 'Allow command execution for this turn only (resets after send).';

  const canSubmit = !busy && !active && Boolean(message.trim()) && Boolean(connection) && validModel;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    onSend();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (canSubmit) onSend();
    }
  };

  return (
    <form className="chat-composer ws-composer" onSubmit={handleSubmit}>
      {active && (
        <div className="ws-composer-active-bar">
          <span className="ws-live-dot" aria-hidden="true" />
          <p className="chat-composer-hint">
            A turn is in progress. You can send another message when it finishes.
          </p>
          <button
            type="button"
            className="btn btn-sm ws-composer-stop"
            disabled={busy}
            onClick={onCancel}
          >
            <Square size={11} aria-hidden="true" />
            Stop
          </button>
        </div>
      )}

      <div className="chat-controls ws-composer-top">
        <div className="ws-model-pickers">
          <Cpu size={13} className="ws-model-icon" aria-hidden="true" />
          <select
            aria-label="Model connection"
            value={connection}
            onChange={(e) => onConnectionChange(e.target.value)}
          >
            <option value="">Choose connected provider</option>
            {providerChoices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Model"
            value={model}
            onChange={(e) => onModelChange(e.target.value)}
          >
            <option value="">Choose model</option>
            {validModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name || m.id}
              </option>
            ))}
          </select>
        </div>

        {(connectionState === 'error' || modelState === 'error' || modelState === 'empty') && (
          <button
            type="button"
            className="btn btn-sm ws-retry-btn"
            onClick={onRetryDiscovery}
          >
            <RefreshCw size={12} aria-hidden="true" />Retry model discovery
          </button>
        )}
      </div>

      <div className="ws-composer-notices">
        {connectionState === 'loading' && (
          <small className="ws-discovery-note">
            <Loader2 size={12} className="spin" aria-hidden="true" />
            Loading connections…
          </small>
        )}
        {connectionState === 'empty' && (
          <small className="ws-discovery-note">
            No connected providers are available to this project. Check your connection configuration.
          </small>
        )}
        {connectionState === 'error' && (
          <small role="alert" className="ws-discovery-error">
            <AlertCircle size={12} aria-hidden="true" />
            Could not load project connections. Retry or check project access.
          </small>
        )}
        {modelState === 'loading' && (
          <small className="ws-discovery-note">
            <Loader2 size={12} className="spin" aria-hidden="true" />
            Loading workspace models…
          </small>
        )}
        {modelState === 'empty' && (
          <small className="ws-discovery-note">
            No network models are available for this connection in the isolated workspace runtime.
            Check the provider configuration.
          </small>
        )}
        {modelState === 'error' && (
          <small role="alert" className="ws-discovery-error">
            <AlertCircle size={12} aria-hidden="true" />
            {modelError}
          </small>
        )}
        {connectionState !== 'loading' && !validModel && (
          <p className="chat-composer-hint">
            Connect a provider and select a model to send a message.{' '}
            <a href={`/settings?project=${encodeURIComponent(project)}`}>
              Open connection settings
            </a>
          </p>
        )}
      </div>

      <textarea
        ref={textareaRef}
        aria-label="Message"
        className="ws-composer-input"
        placeholder={`Message ${session.agentName}…`}
        value={message}
        onChange={(e) => onMessageChange(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={active}
        rows={2}
      />

      <div className="chat-controls chat-permissions ws-composer-bottom">
        <div className="ws-perm-group">
          <label
            className={cx('ws-perm-pill', edits && 'active')}
            title="Opt-in for this single turn only; automatically resets after sending."
          >
            <input
              type="checkbox"
              checked={edits}
              onChange={(e) => {
                const checked = e.target.checked;
                onEditsChange(checked);
                if (!checked) onCommandsChange(false);
              }}
            />
            <FileEdit size={12} aria-hidden="true" />
            <span>Allow file & memory edits this turn</span>
          </label>

          <label
            className={cx(
              'ws-perm-pill',
              commands && 'active',
              commandsDisabled && 'disabled'
            )}
            title={commandsDisabledReason}
          >
            <input
              type="checkbox"
              checked={commands}
              onChange={(e) => onCommandsChange(e.target.checked)}
              disabled={commandsDisabled}
            />
            <Terminal size={12} aria-hidden="true" />
            <span>Allow commands this turn</span>
          </label>
        </div>

        <div className="ws-composer-actions">
          {voiceAvailable && (
            <VoiceButton
              disabled={active}
              onTranscript={(chunk) =>
                onMessageChange(message ? `${message.trimEnd()} ${chunk}` : chunk)
              }
            />
          )}
          <span className="ws-shortcut-hint" aria-hidden="true">
            ⌘↵
          </span>
          <button
            type="submit"
            className="btn btn-primary ws-send-btn"
            disabled={!canSubmit}
          >
            <ArrowUp size={14} aria-hidden="true" />Send
          </button>
        </div>
      </div>
    </form>
  );
}
