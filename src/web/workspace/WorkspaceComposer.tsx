import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, FileEdit, Sparkles, Square, Terminal, Zap } from 'lucide-react';
import { cx } from '../lib';
import { VoiceButton } from '../voice';
import { AttachmentInput, type FileAttachment, type ImageAttachment } from '../attachments';
import type { WorkspaceSession, WorkspaceSkill } from './types';
import { ModelThinkingPickers, type ModelSelectionProps } from './ModelThinkingPickers';
import { WorkerModelsButton } from './WorkerModelsButton';

interface WorkspaceComposerProps extends ModelSelectionProps {
  userId?: string;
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
  images?: ImageAttachment[];
  attachments?: FileAttachment[];
  onAddFiles?: (imgs: ImageAttachment[], atts: FileAttachment[]) => void;
  onRemoveImage?: (index: number) => void;
  onRemoveAttachment?: (index: number) => void;
  onPasteFiles?: (e: React.ClipboardEvent) => Promise<void> | void;
  onDropFiles?: (e: React.DragEvent) => Promise<void> | void;
  skills?: WorkspaceSkill[];
  onSend: () => void;
  onCancel: () => void;
}

function hasSpeechRecognition(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}

export function WorkspaceComposer({
  userId,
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
  images = [],
  attachments = [],
  onAddFiles,
  onRemoveImage,
  onRemoveAttachment,
  onPasteFiles,
  onDropFiles,
  skills = [],
  onSend,
  onCancel
}: WorkspaceComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const voiceAvailable = hasSpeechRecognition();

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 38), 200);
    el.style.height = `${nextHeight}px`;
  }, [message]);

  // Detect `/query` at the end of message or after whitespace for skill autocomplete
  const slashMatch = useMemo(() => {
    if (slashDismissed || active) return null;
    const match = /(?:^|\s)\/([a-zA-Z0-9_-]*)$/.exec(message);
    if (!match) return null;
    return {
      query: match[1].toLowerCase(),
      tokenLength: match[1].length + 1
    };
  }, [message, slashDismissed, active]);

  const filteredSkills = useMemo(() => {
    if (!skills.length) return [];
    const needle = slashMatch ? slashMatch.query : '';
    if (!needle) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(needle) ||
        (s.description || '').toLowerCase().includes(needle)
    );
  }, [skills, slashMatch]);

  const showSlashPopup = Boolean(slashMatch && filteredSkills.length > 0);
  const showSkillMenu = skillsOpen || showSlashPopup;

  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatch?.query, skillsOpen]);

  const applySkill = (skill: WorkspaceSkill) => {
    const insertion = `Use skill "${skill.name}": `;
    let nextMessage = message;
    if (slashMatch) {
      const prefix = message.slice(0, message.length - slashMatch.tokenLength);
      nextMessage = `${prefix}${insertion}`;
    } else if (!message.trim()) {
      nextMessage = insertion;
    } else if (!message.includes(`"${skill.name}"`)) {
      nextMessage = `${insertion}${message}`;
    }
    onMessageChange(nextMessage);
    setSkillsOpen(false);
    setSlashDismissed(true);
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  // Unscoped host commands are valid for admins in host mode, while !edits still gates commands.
  const allowUnscopedHostCommands = isAdmin && session.mode === 'host';
  const commandsDisabled =
    !edits || (!session.scopeId && !allowUnscopedHostCommands) || (session.mode === 'host' && !isAdmin);

  const commandsDisabledReason = !edits
    ? 'Enable file edits first to allow commands.'
    : session.mode === 'host' && !isAdmin
      ? 'Host mode commands require administrator authority.'
      : !session.scopeId && !allowUnscopedHostCommands
        ? 'Commands require a conversation scoped to a subproject.'
        : allowUnscopedHostCommands && !session.scopeId
          ? 'Allow unscoped host command execution (administrator host mode; requires approval unless YOLO).'
          : 'Allow command execution (persists across turns).';

  const effectiveCommands = commands && !commandsDisabled;
  const isYolo = session.permissionMode === 'yolo';
  const hasAttachments = images.length > 0 || attachments.length > 0;
  const canSubmit =
    !busy &&
    !active &&
    Boolean(message.trim() || hasAttachments) &&
    Boolean(connection) &&
    validModel;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSkillsOpen(false);
    onSend();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (showSkillMenu && filteredSkills.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % filteredSkills.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + filteredSkills.length) % filteredSkills.length);
        return;
      }
      if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey) || e.key === 'Tab') {
        if (showSlashPopup) {
          e.preventDefault();
          const chosen = filteredSkills[slashIndex] || filteredSkills[0];
          if (chosen) applySkill(chosen);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSkillsOpen(false);
        setSlashDismissed(true);
        return;
      }
    }

    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (canSubmit) onSend();
    }
  };

  return (
    <form
      className={cx('chat-composer ws-composer', dragOver && 'ws-drag-over')}
      onSubmit={handleSubmit}
      onDragOver={(e) => {
        if (onDropFiles && e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        if (!onDropFiles) return;
        setDragOver(false);
        void onDropFiles(e);
      }}
    >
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

      {showSkillMenu && (
        <div className="ws-skill-popover" role="listbox" aria-label="Active skills">
          <div className="ws-skill-popover-head">
            <span>
              <Sparkles size={11} aria-hidden="true" /> Active Skills ({filteredSkills.length})
            </span>
            <button
              type="button"
              className="ws-row-icon-btn"
              aria-label="Close skills menu"
              onClick={() => {
                setSkillsOpen(false);
                setSlashDismissed(true);
              }}
            >
              ×
            </button>
          </div>
          {filteredSkills.length === 0 ? (
            <p className="ws-skill-popover-empty">
              No active skills for this project yet. Create or activate skills in Identities → Skills &amp; Prompts.
            </p>
          ) : (
            <div className="ws-skill-popover-list">
              {filteredSkills.map((sk, idx) => (
                <button
                  key={sk.id}
                  type="button"
                  role="option"
                  aria-selected={idx === slashIndex}
                  className={cx('ws-skill-option', idx === slashIndex && 'active')}
                  onMouseEnter={() => setSlashIndex(idx)}
                  onClick={() => applySkill(sk)}
                >
                  <div className="ws-skill-option-top">
                    <strong>/{sk.name}</strong>
                    <span className="tag">{sk.projectId ? 'Project' : 'Global'}</span>
                  </div>
                  {sk.description && <small>{sk.description}</small>}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <textarea
        ref={textareaRef}
        aria-label="Message"
        className="ws-composer-input"
        placeholder={`Message ${session.agentName}…${skills.length ? ' (type / for skills, paste or drop files)' : ' (paste or drop files)'}`}
        value={message}
        onChange={(e) => {
          setSlashDismissed(false);
          onMessageChange(e.target.value);
        }}
        onKeyDown={handleKeyDown}
        onPaste={onPasteFiles ? (e) => void onPasteFiles(e) : undefined}
        disabled={active}
        rows={1}
      />

      {onAddFiles && onRemoveImage && onRemoveAttachment && (
        <div className="ws-composer-attachments">
          <AttachmentInput
            images={images}
            attachments={attachments}
            onAdd={onAddFiles}
            onRemoveImage={onRemoveImage}
            onRemoveAttachment={onRemoveAttachment}
            disabled={active}
          />
        </div>
      )}

      <div className="ws-composer-footer">
        <ModelThinkingPickers
          variant="composer"
          workerButton={<WorkerModelsButton userId={userId} projectId={session.projectId} endpoint={`/workspace/sessions/${session.id}/worker-models`} />}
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

            <button
              type="button"
              className={cx('ws-skills-chip', skillsOpen && 'active')}
              aria-expanded={skillsOpen}
              disabled={active}
              title="Insert an active project or global skill (or type / in the composer)"
              onClick={() => {
                setSlashDismissed(false);
                setSkillsOpen((v) => !v);
              }}
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>Skills</span>
              {skills.length > 0 && <span className="ws-skills-count">{skills.length}</span>}
            </button>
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
