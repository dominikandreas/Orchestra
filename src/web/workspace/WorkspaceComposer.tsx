import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Loader2, Plus, Sparkles, Square } from 'lucide-react';
import { cx } from '../lib';
import { VoiceButton } from '../voice';
import { AttachmentInput, useResizeImagesPreference, type FileAttachment, type ImageAttachment } from '../attachments';
import type { WorkspaceSession, WorkspaceSkill } from './types';
import { ModelThinkingPickers, type ModelSelectionProps } from './ModelThinkingPickers';
import { usePopover } from './usePopover';

interface WorkspaceComposerProps extends ModelSelectionProps {
  ctxPct: number | null;
  compacting: boolean;
  onUsage: () => void;
  session: WorkspaceSession;
  busy: boolean;
  active: boolean;
  message: string;
  onMessageChange: (next: string) => void;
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
  ctxPct,
  compacting,
  onUsage,
  project,
  session,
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

  const showSlashPopup = Boolean(slashMatch && (!slashMatch.query || filteredSkills.length));
  const showSkillMenu = !active && (skillsOpen || showSlashPopup);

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

  const add = usePopover();
  const inputRef = useRef<HTMLInputElement>(null);
  const [resize, setResize] = useResizeImagesPreference();
  const percent = ctxPct ?? 0;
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
    if (showSkillMenu && e.key === 'Escape') {
      e.preventDefault();
      setSkillsOpen(false);
      setSlashDismissed(true);
      return;
    }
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
        if (showSkillMenu) {
          e.preventDefault();
          const chosen = filteredSkills[slashIndex] || filteredSkills[0];
          if (chosen) applySkill(chosen);
          return;
        }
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
      {onAddFiles && onRemoveImage && onRemoveAttachment && (
        <div className="ws-composer-attachments" hidden={!hasAttachments}>
          <AttachmentInput composerInputRef={inputRef}
            images={images}
            attachments={attachments}
            onAdd={onAddFiles}
            onRemoveImage={onRemoveImage}
            onRemoveAttachment={onRemoveAttachment}
            disabled={active}
          />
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
        placeholder={`Message ${session.agentName}…`}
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

      <div className="ws-composer-footer" onFocus={() => {
        setSkillsOpen(false);
        setSlashDismissed(true);
      }}>
        <div ref={add.root}>
          <button type="button" className="ws-circle" aria-label="Add attachments or skills" aria-expanded={add.open}
            disabled={active} onClick={() => {
              setSkillsOpen(false);
              setSlashDismissed(true);
              add.setOpen(!add.open);
            }}><Plus size={18} /></button>
          {add.open && <div className="ws-floating ws-add-menu">
            <button type="button" onClick={() => { add.setOpen(false); inputRef.current?.click(); }}>Attach files or images</button>
            <label><input type="checkbox" checked={resize} onChange={e => setResize(e.target.checked)} /> Resize large images</label>
            <button type="button" onClick={() => {
              add.setOpen(false);
              setSkillsOpen(true);
              setSlashDismissed(false);
              textareaRef.current?.focus();
            }}>Insert skill{skills.length > 0 && ' (' + skills.length + ')'}</button>
          </div>}
        </div>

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


        <div className="ws-composer-actions">
          <button type="button" aria-label="Context window and usage" title={percent + '% context used'} onClick={onUsage}
            className={cx('ws-circle ws-context', percent >= 90 ? 'danger' : percent >= 75 ? 'warn' : 'ok')}>
            {compacting ? <Loader2 className="spin" size={18} /> : <svg width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" strokeWidth="2.5">
              <circle cx="14" cy="14" r="11" opacity="0.2" />
              <circle cx="14" cy="14" r="11" pathLength="100" strokeDasharray={percent + ' 100'} transform="rotate(-90 14 14)" />
            </svg>}
          </button>
            {voiceAvailable && (
              <VoiceButton compact
                disabled={active}
                onTranscript={(chunk) =>
                  onMessageChange(message ? `${message.trimEnd()} ${chunk}` : chunk)
                }
              />
            )}
          {active ? (
            <button type="button" className="ws-circle ws-stop" disabled={busy} aria-label="Stop" onClick={onCancel}>
              <Square size={14} fill="currentColor" />
            </button>
          ) : (
            <button type="submit" className="btn btn-primary ws-circle ws-send-btn" disabled={!canSubmit}>
              <ArrowUp size={18} aria-hidden="true" /><span className="sr-only">Send</span>
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
