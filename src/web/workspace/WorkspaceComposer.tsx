import React, { useEffect, useRef } from 'react';
import { ArrowUp, FileEdit, Square, Terminal, Zap } from 'lucide-react';
import { cx } from '../lib';
import { VoiceButton } from '../voice';
import type { WorkspaceSession } from './types';
import { ModelThinkingPickers, type ModelSelectionProps } from './ModelThinkingPickers';

interface WorkspaceComposerProps extends ModelSelectionProps {
  session: WorkspaceSession;
  isAdmin: boolean;
  busy: boolean;
  active: boolean;
  message: string;
  onMessageChange: (next: string) => void;
  edits: boolean;
  onEditsChange: (checked: boolean) => void;
  commands: boolean;
  onCommandsChange: (checked: boolean) => void;
  onPermissionModeChange?: (nextMode: 'manual' | 'yolo') => void;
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
  thinkingLevel,
  onThinkingLevelChange,
  onRetryDiscovery,
  message,
  onMessageChange,
  edits,
  onEditsChange,
  commands,
  onCommandsChange,
  onPermissionModeChange,
  onSend,
  onCancel
}: WorkspaceComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const voiceAvailable = hasSpeechRecognition();

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 38), 200);
    el.style.height = `${nextHeight}px`;
  }, [message]);

  const commandsDisabled =
    !edits || !session.scopeId || (session.mode === 'host' && !isAdmin);

  const commandsDisabledReason = !session.scopeId
    ? 'Commands require a conversation scoped to a subproject.'
    : !edits
      ? 'Enable file edits first to allow commands.'
      : session.mode === 'host' && !isAdmin
        ? 'Host mode commands require administrator authority.'
        : 'Allow command execution (persists across turns).';

  const effectiveCommands = commands && !commandsDisabled;
  const isYolo = session.permissionMode === 'yolo';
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
            Working… Send another message when this turn finishes.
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

      <textarea
        ref={textareaRef}
        aria-label="Message"
        className="ws-composer-input"
        placeholder={`Message ${session.agentName}…`}
        value={message}
        onChange={(e) => onMessageChange(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={active}
        rows={1}
      />

      <div className="ws-composer-footer">
        <ModelThinkingPickers
          variant="composer"
          project={project}
          providerChoices={providerChoices}
          connectionState={connectionState}
          connection={connection}
          onConnectionChange={onConnectionChange}
          validModels={validModels}
          modelState={modelState}
          modelError={modelError}
          model={model}
          onModelChange={onModelChange}
          validModel={validModel}
          thinkingLevel={thinkingLevel}
          onThinkingLevelChange={onThinkingLevelChange}
          onRetryDiscovery={onRetryDiscovery}
        />

        <div className="chat-controls chat-permissions ws-composer-bottom">
          <div className="ws-perm-group">
            <label
              className={cx('ws-perm-pill', edits && 'active')}
              title="Allow file & memory edits (persists across turns)."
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
              <span>File edits</span>
            </label>

            <label
              className={cx(
                'ws-perm-pill',
                effectiveCommands && 'active',
                commandsDisabled && 'disabled'
              )}
              title={commandsDisabledReason}
            >
              <input
                type="checkbox"
                checked={effectiveCommands}
                onChange={(e) => onCommandsChange(e.target.checked)}
                disabled={commandsDisabled}
              />
              <Terminal size={12} aria-hidden="true" />
              <span>Commands</span>
            </label>

            {isAdmin && session.mode === 'host' && onPermissionModeChange && (
              <button
                type="button"
                className={cx('ws-yolo-pill', isYolo && 'active')}
                aria-pressed={isYolo}
                disabled={busy}
                title={
                  isYolo
                    ? 'YOLO mode active: host commands run immediately without approval prompts. Click to switch to Manual.'
                    : 'Manual mode: host commands pause for approval. Click to enable YOLO auto-execution.'
                }
                onClick={() => onPermissionModeChange(isYolo ? 'manual' : 'yolo')}
              >
                <Zap size={12} aria-hidden="true" />
                <span>{isYolo ? 'YOLO' : 'Manual'}</span>
              </button>
            )}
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
      </div>
    </form>
  );
}
