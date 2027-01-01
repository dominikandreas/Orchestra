import {
  diffLineClass,
  INSPECTOR_LINKED_PREVIEW_LIMIT,
  MAX_MEMORY_BYTES,
  statusBadgeMeta,
  type ContextInspectorProps
} from './context-inspector-parts';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronRight,
  Copy,
  Eye,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  GitFork,
  History,
  Loader2,
  Lock,
  Mail,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Send,
  Sparkles,
  X
} from 'lucide-react';
import { cx, GLOBAL_WORKSPACE_PROJECT_ID, thinkingLabel } from '../lib';
import type {
  InspectorTab,
  WorkspaceDiffResponse,
  WorkspaceFileReadResponse,
  WorkspaceFilesResponse,
  WorkspaceSession
} from './types';
import {
  agentTone,
  formatBytes,
  formatRelativeTime,
  parseMemoryMeta,
  scheduleFrame,
  utf8ByteLength
} from './utils';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import {
  LinkedWorkCategoryIcon,
  LinkedWorkFilterControls,
  openLinkedWorkItem
} from './LinkedWorkBar';
import {
  filterLinkedWorkItems,
  normalizeLinkedWork,
  type LinkedWorkFilter
} from './linked-work';


const FindingsPanel = React.lazy(async () => ({ default: (await import('./FindingsPanel')).FindingsPanel }));
const SetupBlueprintPanel = React.lazy(async () => ({
  default: (await import('./SetupBlueprintPanel')).SetupBlueprintPanel
}));

export function ContextInspector({
  api,
  session,
  sessions,
  scopes,
  agents,
  turns,
  linkedJobs,
  contextSnapshots,
  onOpenJob,
  onOpenChange,
  onOpenSystemSettings,
  open,
  tab,
  onTabChange,
  onClose,
  canEdit,
  isAdmin,
  isGlobalProject,
  onOpenProject,
  onOpenExternalDeployment,
  onUsePrompt,
  busy,
  memory,
  memoryPath,
  memoryDraft,
  memoryLoading,
  memoryError,
  onSelectMemoryPath,
  onMemoryDraftChange,
  onReloadMemory,
  onSaveMemory,
  onSelectSession,
  onCreateChild,
  target,
  onTargetChange,
  communication,
  onCommunicationChange,
  onCommunicate
}: ContextInspectorProps) {
  const [setupPendingCount, setSetupPendingCount] = useState(0);
  useEffect(() => setSetupPendingCount(0), [session.projectId]);
  const [memoryPreview, setMemoryPreview] = useState(false);
  const [linkedExpanded, setLinkedExpanded] = useState(false);
  const [linkedFilter, setLinkedFilter] = useState<LinkedWorkFilter>('all');
  const [linkedSearch, setLinkedSearch] = useState('');

  useEffect(() => {
    setLinkedExpanded(false);
    setLinkedFilter('all');
    setLinkedSearch('');
  }, [session.id]);

  const { items: linkedItems, counts: linkedCounts } = useMemo(
    () => normalizeLinkedWork(linkedJobs),
    [linkedJobs]
  );
  const filteredLinkedItems = useMemo(
    () => filterLinkedWorkItems(linkedItems, linkedFilter, linkedSearch),
    [linkedItems, linkedFilter, linkedSearch]
  );
  const hasLinkedOverflow = linkedCounts.total > INSPECTOR_LINKED_PREVIEW_LIMIT;
  const visibleLinkedItems =
    linkedExpanded || !hasLinkedOverflow
      ? filteredLinkedItems
      : linkedItems.slice(0, INSPECTOR_LINKED_PREVIEW_LIMIT);

  // Files & Diff inspector state
  const [filesMode, setFilesMode] = useState<'diff' | 'browse'>('diff');
  const [diffData, setDiffData] = useState<WorkspaceDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');

  const [browsePath, setBrowsePath] = useState('.');
  const [filesData, setFilesData] = useState<WorkspaceFilesResponse | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState('');

  const [openFile, setOpenFile] = useState<WorkspaceFileReadResponse | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);

  const diffGenRef = useRef(0);
  const filesGenRef = useRef(0);
  const fileReadGenRef = useRef(0);
  const lastSessionIdRef = useRef(session.id);
  const loadedFilesSessionRef = useRef<string | null>(null);
  const diffDataRef = useRef<WorkspaceDiffResponse | null>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const prevOpenRef = useRef(open);
  diffDataRef.current = diffData;

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (justOpened && typeof window !== 'undefined' && window.innerWidth <= 820) {
      scheduleFrame(() => {
        const activeTab = inspectorRef.current?.querySelector<HTMLButtonElement>(
          '[role="tab"][aria-selected="true"]'
        );
        activeTab?.focus({ preventScroll: true });
      });
    }
  }, [open]);

  const loadDiff = useCallback(
    async (selectedPath?: string) => {
      if (!session.scopeId) return;
      const gen = ++diffGenRef.current;
      setDiffLoading(true);
      setDiffError('');
      try {
        const qs = selectedPath ? `?path=${encodeURIComponent(selectedPath)}` : '';
        let res = (await api(
          `/workspace/sessions/${encodeURIComponent(session.id)}/diff${qs}`
        )) as WorkspaceDiffResponse;
        if (gen !== diffGenRef.current) return;
        // If a previously selected file was reverted cleanly, auto-select the first remaining changed file.
        if (selectedPath && !res.selectedPath && res.files.length > 0) {
          res = (await api(
            `/workspace/sessions/${encodeURIComponent(session.id)}/diff`
          )) as WorkspaceDiffResponse;
          if (gen !== diffGenRef.current) return;
        }
        setDiffData(res);
      } catch (e) {
        if (gen !== diffGenRef.current) return;
        setDiffError((e as Error).message || 'Could not load working tree changes.');
      } finally {
        if (gen === diffGenRef.current) setDiffLoading(false);
      }
    },
    [api, session.id, session.scopeId]
  );

  const loadFiles = useCallback(
    async (dirPath: string) => {
      if (!session.scopeId) return;
      const gen = ++filesGenRef.current;
      fileReadGenRef.current++;
      setFilesLoading(true);
      setFilesError('');
      setOpenFile(null);
      setFileError('');
      try {
        const res = (await api(
          `/workspace/sessions/${encodeURIComponent(session.id)}/files?path=${encodeURIComponent(dirPath)}`
        )) as WorkspaceFilesResponse;
        if (gen !== filesGenRef.current) return;
        loadedFilesSessionRef.current = session.id;
        setFilesData(res);
        setBrowsePath(res.path || dirPath);
      } catch (e) {
        if (gen !== filesGenRef.current) return;
        setFilesError((e as Error).message || 'Could not list scoped files.');
      } finally {
        if (gen === filesGenRef.current) setFilesLoading(false);
      }
    },
    [api, session.id, session.scopeId]
  );

  const loadFileContent = useCallback(
    async (relPath: string) => {
      if (!session.scopeId) return;
      const gen = ++fileReadGenRef.current;
      filesGenRef.current++;
      setFileLoading(true);
      setFileError('');
      try {
        const res = (await api(
          `/workspace/sessions/${encodeURIComponent(session.id)}/file?path=${encodeURIComponent(relPath)}`
        )) as WorkspaceFileReadResponse;
        if (gen !== fileReadGenRef.current) return;
        setOpenFile(res);
      } catch (e) {
        if (gen !== fileReadGenRef.current) return;
        setFileError((e as Error).message || 'Could not read file.');
      } finally {
        if (gen === fileReadGenRef.current) setFileLoading(false);
      }
    },
    [api, session.id, session.scopeId]
  );

  // Unified session-reset + scoped inspection effect (prevents stale closures across session switches)
  useEffect(() => {
    const switched = lastSessionIdRef.current !== session.id;
    if (switched) {
      lastSessionIdRef.current = session.id;
      loadedFilesSessionRef.current = null;
      diffGenRef.current++;
      filesGenRef.current++;
      fileReadGenRef.current++;
      setMemoryPreview(false);
      setDiffData(null);
      setDiffError('');
      setDiffLoading(false);
      setBrowsePath('.');
      setFilesData(null);
      setFilesError('');
      setFilesLoading(false);
      setOpenFile(null);
      setFileError('');
      setFileLoading(false);
      setCopiedCode(false);
    }

    if (!open || tab !== 'files' || !session.scopeId) return;
    if (filesMode === 'diff') {
      const keepPath = switched ? undefined : diffDataRef.current?.selectedPath || undefined;
      void loadDiff(keepPath);
    } else if (switched || loadedFilesSessionRef.current !== session.id) {
      void loadFiles(switched ? '.' : browsePath);
    }
  }, [open, tab, filesMode, session.id, session.scopeId, loadDiff, loadFiles]);

  const related = useMemo(
    () =>
      sessions.filter(
        (s) => s.id === session.parentSessionId || s.parentSessionId === session.id
      ),
    [sessions, session.id, session.parentSessionId]
  );

  const lineage = useMemo(() => {
    const map = new Map<string, WorkspaceSession>();
    for (const s of sessions) map.set(s.id, s);

    const ancestors: WorkspaceSession[] = [];
    const visited = new Set<string>([session.id]);
    let cursor = session.parentSessionId;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = map.get(cursor);
      if (!parent) break;
      ancestors.unshift(parent);
      cursor = parent.parentSessionId;
    }

    const children = sessions.filter((s) => s.parentSessionId === session.id);
    const siblings = session.parentSessionId
      ? sessions.filter(
          (s) => s.parentSessionId === session.parentSessionId && s.id !== session.id
        )
      : [];

    return { ancestors, children, siblings };
  }, [sessions, session.id, session.parentSessionId]);

  if (!open) return null;

  const currentMemoryFile = memory?.find((f) => f.path === memoryPath);
  const currentMemoryMeta = parseMemoryMeta(memoryPath, memoryDraft, scopes, agents);
  const draftBytes = utf8ByteLength(memoryDraft);
  const byteRatio = Math.min(100, Math.round((draftBytes / MAX_MEMORY_BYTES) * 100));
  const byteTone = byteRatio >= 95 ? 'bad' : byteRatio >= 80 ? 'warn' : 'ok';
  const memoryDirty = currentMemoryFile ? memoryDraft !== currentMemoryFile.content : false;
  const isMemoryReadOnly = !canEdit || currentMemoryMeta.isReadOnly;

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1500);
    } catch {
      // Ignore clipboard failures
    }
  };

  const breadcrumbs =
    browsePath === '.' ? [] : browsePath.split('/').filter(Boolean);

  const showSetupTab = Boolean(!isGlobalProject && session.projectId && session.projectId !== GLOBAL_WORKSPACE_PROJECT_ID);
  const availableTabs: InspectorTab[] = session.scopeId
    ? ['memory', 'files', 'agents', 'activity']
    : ['memory', 'agents', 'activity'];
  if (showSetupTab) availableTabs.unshift('setup');
  availableTabs.unshift('proposals');

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = availableTabs.indexOf(tab);
    if (idx === -1) return;
    let nextTab: InspectorTab | null = null;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      nextTab = availableTabs[(idx + 1) % availableTabs.length];
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      nextTab = availableTabs[(idx - 1 + availableTabs.length) % availableTabs.length];
    }
    if (nextTab) {
      onTabChange(nextTab);
      scheduleFrame(() => {
        document.getElementById(`ws-tab-${nextTab}`)?.focus();
      });
    }
  };

  const handleInspectorKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'Tab' && typeof window !== 'undefined' && window.innerWidth <= 820) {
      const rootEl = inspectorRef.current;
      if (!rootEl) return;
      const focusables = Array.from(
        rootEl.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.tabIndex >= 0 || ['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName));
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && (document.activeElement === first || !rootEl.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <aside
      ref={inspectorRef}
      className="ws-inspector"
      aria-label="Workspace inspector"
      onKeyDown={handleInspectorKeyDown}
    >
      <div className="ws-inspector-header">
        <div
          className="ws-inspector-tabs"
          role="tablist"
          aria-label="Inspector sections"
          onKeyDown={handleTabKeyDown}
        >
          <button id="ws-tab-proposals" type="button" role="tab" aria-selected={tab === 'proposals'}
            aria-controls="ws-panel-proposals" tabIndex={tab === 'proposals' ? 0 : -1}
            className={cx('ws-inspector-tab', tab === 'proposals' && 'active')} onClick={() => onTabChange('proposals')}>
            Proposals
          </button>
          {showSetupTab && (
            <button id="ws-tab-setup" type="button" role="tab" aria-selected={tab === 'setup'}
              aria-controls="ws-panel-setup" tabIndex={tab === 'setup' ? 0 : -1}
              className={cx('ws-inspector-tab', tab === 'setup' && 'active')} onClick={() => onTabChange('setup')}>
              <Sparkles size={13} aria-hidden="true" /> <span>Setup</span>
              {setupPendingCount > 0 && <span className="ws-tab-badge">{setupPendingCount}</span>}
            </button>
          )}
          <button
            id="ws-tab-memory"
            type="button"
            role="tab"
            aria-selected={tab === 'memory'}
            aria-controls="ws-panel-memory"
            tabIndex={tab === 'memory' ? 0 : -1}
            className={cx('ws-inspector-tab', tab === 'memory' && 'active')}
            onClick={() => {
              onTabChange('memory');
              if (!memory) onReloadMemory();
            }}
          >
            <BookOpen size={13} aria-hidden="true" />
            <span>Memory</span>
          </button>

          {session.scopeId && (
            <button
              id="ws-tab-files"
              type="button"
              role="tab"
              aria-selected={tab === 'files'}
              aria-controls="ws-panel-files"
              tabIndex={tab === 'files' ? 0 : -1}
              className={cx('ws-inspector-tab', tab === 'files' && 'active')}
              onClick={() => onTabChange('files')}
            >
              <FileDiff size={13} aria-hidden="true" />
              <span>Files</span>
              {diffData && diffData.files.length > 0 && (
                <span className="ws-tab-badge">{diffData.files.length}</span>
              )}
            </button>
          )}

          <button
            id="ws-tab-agents"
            type="button"
            role="tab"
            aria-selected={tab === 'agents'}
            aria-controls="ws-panel-agents"
            tabIndex={tab === 'agents' ? 0 : -1}
            className={cx('ws-inspector-tab', tab === 'agents' && 'active')}
            onClick={() => onTabChange('agents')}
          >
            <GitFork size={13} aria-hidden="true" />
            <span>Agents</span>
            {related.length > 0 && <span className="ws-tab-badge">{related.length}</span>}
          </button>

          <button
            id="ws-tab-activity"
            type="button"
            role="tab"
            aria-selected={tab === 'activity'}
            aria-controls="ws-panel-activity"
            tabIndex={tab === 'activity' ? 0 : -1}
            className={cx('ws-inspector-tab', tab === 'activity' && 'active')}
            onClick={() => onTabChange('activity')}
          >
            <Activity size={13} aria-hidden="true" />
            <span>Activity</span>
          </button>
        </div>

        <button
          type="button"
          className="ws-row-icon-btn"
          aria-label="Close inspector"
          title="Close inspector (⌘.)"
          onClick={onClose}
        >
          <X size={15} />
        </button>
      </div>

      {open && tab === 'proposals' && (
        <div id="ws-panel-proposals" role="tabpanel" aria-labelledby="ws-tab-proposals" className="ws-inspector-pane">
          <React.Suspense fallback="Loading proposals…">
            <FindingsPanel key={session.projectId} projectId={session.projectId} api={api} canEdit={canEdit}
              isAdmin={isAdmin} onUsePrompt={onUsePrompt} onOpenJob={onOpenJob} onOpenChange={onOpenChange} />
          </React.Suspense>
        </div>
      )}
      {tab === 'setup' && showSetupTab && (
        <div id="ws-panel-setup" role="tabpanel" aria-labelledby="ws-tab-setup" className="ws-inspector-pane ws-setup-pane">
          <React.Suspense fallback="Loading blueprint…">
            <SetupBlueprintPanel key={session.projectId} projectId={session.projectId} api={api} turns={turns}
              canEdit={canEdit} isAdmin={isAdmin} onUsePrompt={onUsePrompt} onOpenProject={onOpenProject}
              onOpenExternalDeployment={onOpenExternalDeployment} onPendingCountChange={setSetupPendingCount} />
          </React.Suspense>
        </div>
      )}

      {/* ---------------- TAB 1: MEMORY ---------------- */}
      {tab === 'memory' && (
        <div
          id="ws-panel-memory"
          role="tabpanel"
          aria-labelledby="ws-tab-memory"
          className="ws-inspector-pane chat-memory"
        >
          <div className="ws-pane-top">
            <div>
              <h3>Curated file memory</h3>
              <p className="ws-pane-sub">Not the transcript — loaded fresh into context each turn.</p>
            </div>
            <button
              type="button"
              className="ws-row-icon-btn"
              title="Reload memory files"
              aria-label="Reload memory files"
              disabled={memoryLoading}
              onClick={onReloadMemory}
            >
              <RefreshCw size={13} className={memoryLoading ? 'spin' : ''} />
            </button>
          </div>

          {memoryLoading && !memory ? (
            <div className="ws-pane-empty" role="status">
              <Loader2 size={16} className="spin" aria-hidden="true" />
              <span>Loading curated memory…</span>
            </div>
          ) : !memory && memoryError ? (
            <div className="ws-pane-empty" role="alert">
              <AlertCircle size={16} aria-hidden="true" />
              <strong>Could not load curated memory</strong>
              <p>{memoryError}</p>
              <button type="button" className="btn btn-sm" onClick={onReloadMemory}>
                Retry
              </button>
            </div>
          ) : (
            <>
              {memory && memory.length > 0 && (
                <div className="ws-memory-cards" role="group" aria-label="Memory files">
                  {memory.map((f) => {
                    const meta = parseMemoryMeta(f.path, f.content, scopes, agents);
                    const selected = f.path === memoryPath;
                    return (
                      <button
                        key={f.path}
                        type="button"
                        title={`${meta.title} (${f.path})`}
                        aria-pressed={selected}
                        className={cx('ws-memory-card', selected && 'selected')}
                        onClick={() => onSelectMemoryPath(f.path)}
                      >
                        <div className="ws-memory-card-top">
                          <strong>{meta.title}</strong>
                        </div>
                        <div className="ws-memory-card-meta">
                          <small>
                            {meta.scopeLabel} · {formatBytes(meta.bytes)}
                          </small>
                          <span className={cx('ws-meta-chip', meta.isReadOnly && 'muted')}>
                            {meta.isReadOnly && <Lock size={9} aria-hidden="true" />}
                            {meta.badge}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="ws-memory-meta-box">
                <div className="ws-memory-active-head">
                  <strong>{currentMemoryMeta.title}</strong>
                  <code>{memoryPath}</code>
                </div>
                <div className="ws-memory-meter-row">
                  <span>
                    {formatBytes(draftBytes)} / {formatBytes(MAX_MEMORY_BYTES)}
                  </span>
                  <div className="ws-memory-mode-pills">
                    <button
                      type="button"
                      aria-pressed={!memoryPreview}
                      className={cx('ws-mini-seg', !memoryPreview && 'on')}
                      onClick={() => setMemoryPreview(false)}
                    >
                      <Pencil size={11} aria-hidden="true" />
                      Edit
                    </button>
                    <button
                      type="button"
                      aria-pressed={memoryPreview}
                      className={cx('ws-mini-seg', memoryPreview && 'on')}
                      onClick={() => setMemoryPreview(true)}
                    >
                      <Eye size={11} aria-hidden="true" />
                      Preview
                    </button>
                  </div>
                </div>
                <div className="ws-byte-bar">
                  <div
                    className={cx('ws-byte-bar-fill', `tone-${byteTone}`)}
                    style={{ width: `${byteRatio}%` }}
                  />
                </div>
                <small className="ws-memory-trust-note">
                  Loaded fresh each turn. Untrusted context, never permissions. SHA256:{' '}
                  <code title={currentMemoryFile?.revision || undefined}>
                    {currentMemoryFile?.revision ? currentMemoryFile.revision.slice(0, 12) : '—'}
                  </code>
                </small>
              </div>

              {memoryPreview ? (
                <div className="ws-memory-preview">
                  {memoryDraft.trim() ? (
                    <WorkspaceMarkdown>{memoryDraft}</WorkspaceMarkdown>
                  ) : (
                    <p className="ws-pane-muted">This memory file is currently empty.</p>
                  )}
                </div>
              ) : (
                <textarea
                  aria-label="Memory content"
                  className="ws-memory-editor"
                  value={memoryDraft}
                  onChange={(e) => onMemoryDraftChange(e.target.value)}
                  readOnly={isMemoryReadOnly}
                  placeholder={currentMemoryMeta.description}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      if (!isMemoryReadOnly && !busy && currentMemoryFile?.revision) onSaveMemory();
                    }
                  }}
                />
              )}

              <div className="ws-memory-footer">
                {currentMemoryMeta.isReadOnly ? (
                  <span className="ws-readonly-note">
                    <Lock size={12} aria-hidden="true" />
                    {memoryPath === 'LEGACY-KNOWLEDGE.md'
                      ? 'Legacy archive (read-only)'
                      : 'Snapshotted identity (read-only)'}
                  </span>
                ) : canEdit ? (
                  <>
                    <span className="ws-dirty-note">
                      {memoryDirty ? 'Unsaved changes · ⌘S' : 'Up to date'}
                    </span>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy || !currentMemoryFile?.revision || draftBytes > MAX_MEMORY_BYTES}
                      onClick={onSaveMemory}
                    >
                      <Save size={13} aria-hidden="true" />Save curated memory
                    </button>
                  </>
                ) : (
                  <span className="ws-readonly-note">View-only access</span>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ---------------- TAB 2: FILES & DIFF ---------------- */}
      {tab === 'files' && session.scopeId && (
        <div
          id="ws-panel-files"
          role="tabpanel"
          aria-labelledby="ws-tab-files"
          className="ws-inspector-pane ws-files-pane"
        >
          <div className="ws-pane-top">
            <div className="ws-files-subtabs" role="group" aria-label="File inspection mode">
              <button
                type="button"
                aria-pressed={filesMode === 'diff'}
                className={cx('ws-mini-seg', filesMode === 'diff' && 'on')}
                onClick={() => setFilesMode('diff')}
              >
                <FileDiff size={12} aria-hidden="true" />
                Working changes
              </button>
              <button
                type="button"
                aria-pressed={filesMode === 'browse'}
                className={cx('ws-mini-seg', filesMode === 'browse' && 'on')}
                onClick={() => setFilesMode('browse')}
              >
                <FolderOpen size={12} aria-hidden="true" />
                Browse files
              </button>
            </div>
            <button
              type="button"
              className="ws-row-icon-btn"
              title="Refresh"
              aria-label="Refresh files"
              onClick={() => {
                if (filesMode === 'diff') void loadDiff(diffData?.selectedPath || undefined);
                else if (openFile) void loadFileContent(openFile.path);
                else void loadFiles(browsePath);
              }}
            >
              <RefreshCw
                size={13}
                className={diffLoading || filesLoading || fileLoading ? 'spin' : ''}
              />
            </button>
          </div>

          {filesMode === 'diff' ? (
            <div className="ws-diff-section">
              {diffError && (
                <div role="alert" className="ws-pane-alert">
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>{diffError}</span>
                </div>
              )}

              {diffLoading && !diffData ? (
                <div className="ws-pane-empty" role="status">
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                  <span>Checking working tree…</span>
                </div>
              ) : diffData && !diffData.initialized ? (
                <div className="ws-pane-empty">
                  <Folder size={18} aria-hidden="true" />
                  <strong>Checkout not initialized yet</strong>
                  <p>Checkout initializes automatically on the first tool turn.</p>
                </div>
              ) : diffData ? (
                <>
                  <div className="ws-diff-meta-bar">
                    {diffData.branch && (
                      <span className="ws-branch-pill">
                        <GitBranch size={12} aria-hidden="true" />
                        {diffData.branch}
                      </span>
                    )}
                    <span className="ws-pane-muted">
                      {diffData.files.length}{' '}
                      {diffData.files.length === 1 ? 'changed file' : 'changed files'}
                    </span>
                  </div>

                  {!diffData.files.length ? (
                    <div className="ws-pane-empty">
                      <Check size={18} aria-hidden="true" />
                      <strong>Working tree clean</strong>
                      <p>No modified or untracked files in this subproject.</p>
                    </div>
                  ) : (
                    <>
                      <div className="ws-diff-file-list">
                        {diffData.files.map((f) => {
                          const badge = statusBadgeMeta(f.status);
                          const selected = diffData.selectedPath === f.path;
                          return (
                            <button
                              key={f.path}
                              type="button"
                              className={cx('ws-diff-file-row', selected && 'selected')}
                              onClick={() => void loadDiff(f.path)}
                            >
                              <span className={cx('ws-git-badge', `tone-${badge.tone}`)}>
                                {badge.label}
                              </span>
                              <span className="ws-diff-file-path">{f.path}</span>
                            </button>
                          );
                        })}
                      </div>

                      {diffData.selectedPath && (
                        <div className="ws-diff-viewer-wrap">
                          <div className="ws-diff-viewer-head">
                            <code>{diffData.selectedPath}</code>
                            <button
                              type="button"
                              className="ws-copy-mini"
                              onClick={() => void copyText(diffData.diff)}
                            >
                              {copiedCode ? <Check size={11} /> : <Copy size={11} />}
                              <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                            </button>
                          </div>
                          {diffData.truncated && (
                            <div className="ws-diff-truncated">
                              Diff truncated at 128 KB limit.
                            </div>
                          )}
                          <pre className="ws-diff-code">
                            {(diffData.diff || '(empty diff)').split('\n').map((line, idx) => (
                              <div key={idx} className={diffLineClass(line)}>
                                {line || ' '}
                              </div>
                            ))}
                          </pre>
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : null}
            </div>
          ) : (
            <div className="ws-browse-section">
              {filesError && (
                <div role="alert" className="ws-pane-alert">
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>{filesError}</span>
                </div>
              )}
              {fileError && (
                <div role="alert" className="ws-pane-alert">
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>{fileError}</span>
                </div>
              )}

              {openFile ? (
                <div className="ws-file-viewer">
                  <div className="ws-file-viewer-head">
                    <button
                      type="button"
                      className="ws-link-btn"
                      onClick={() => setOpenFile(null)}
                    >
                      <ArrowLeft size={12} aria-hidden="true" />
                      Back
                    </button>
                    <code className="ws-file-viewer-path">{openFile.path}</code>
                    <span className="ws-pane-muted">{formatBytes(openFile.bytes)}</span>
                    <button
                      type="button"
                      className="ws-copy-mini"
                      onClick={() => void copyText(openFile.content)}
                    >
                      {copiedCode ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className="ws-file-code">
                    {openFile.content.split('\n').map((line, idx) => (
                      <div key={idx} className="ws-code-line">
                        <span className="ws-line-no">{idx + 1}</span>
                        <span className="ws-line-text">{line || ' '}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : filesLoading || fileLoading ? (
                <div className="ws-pane-empty" role="status">
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                  <span>Loading scoped files…</span>
                </div>
              ) : filesData && !filesData.initialized ? (
                <div className="ws-pane-empty">
                  <Folder size={18} aria-hidden="true" />
                  <strong>Checkout not initialized yet</strong>
                  <p>Checkout initializes automatically on the first tool turn.</p>
                </div>
              ) : filesData ? (
                <>
                  <nav className="ws-breadcrumbs" aria-label="Directory path">
                    <button
                      type="button"
                      className={cx('ws-crumb', breadcrumbs.length === 0 && 'active')}
                      onClick={() => void loadFiles('.')}
                    >
                      root
                    </button>
                    {breadcrumbs.map((part, idx) => {
                      const partial = breadcrumbs.slice(0, idx + 1).join('/');
                      return (
                        <React.Fragment key={partial}>
                          <ChevronRight size={12} aria-hidden="true" />
                          <button
                            type="button"
                            className={cx(
                              'ws-crumb',
                              idx === breadcrumbs.length - 1 && 'active'
                            )}
                            onClick={() => void loadFiles(partial)}
                          >
                            {part}
                          </button>
                        </React.Fragment>
                      );
                    })}
                  </nav>

                  {!filesData.entries.length ? (
                    <div className="ws-pane-empty">
                      <p>Empty directory.</p>
                    </div>
                  ) : (
                    <div className="ws-file-list">
                      {filesData.entries.map((entry) => {
                        const nextPath =
                          browsePath === '.' ? entry.name : `${browsePath}/${entry.name}`;
                        return (
                          <button
                            key={nextPath}
                            type="button"
                            className="ws-file-entry"
                            onClick={() => {
                              if (entry.directory) void loadFiles(nextPath);
                              else void loadFileContent(nextPath);
                            }}
                          >
                            {entry.directory ? (
                              <Folder size={14} className="ws-entry-folder" aria-hidden="true" />
                            ) : (
                              <FileCode2 size={14} className="ws-entry-file" aria-hidden="true" />
                            )}
                            <span className="ws-entry-name">{entry.name}</span>
                            {entry.directory && <ChevronRight size={13} aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}
        </div>
      )}

      {/* ---------------- TAB 3: AGENTS & MAILBOX ---------------- */}
      {tab === 'agents' && (
        <div
          id="ws-panel-agents"
          role="tabpanel"
          aria-labelledby="ws-tab-agents"
          className="ws-inspector-pane ws-agents-pane"
        >
          <div className="ws-pane-top">
            <div>
              <h3>Conversation lineage</h3>
              <p className="ws-pane-sub">Parent, siblings, and spawned child agents.</p>
            </div>
            {canEdit && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={onCreateChild}
              >
                <Plus size={12} aria-hidden="true" />New child
              </button>
            )}
          </div>

          <div className="ws-lineage-list">
            {lineage.ancestors.map((anc) => {
              const { tone, initials } = agentTone(anc.agentName);
              return (
                <button
                  key={anc.id}
                  type="button"
                  className="ws-lineage-item"
                  onClick={() => onSelectSession(anc.id)}
                >
                  <span className={cx('ws-mini-avatar', `ws-tone-${tone}`)}>{initials}</span>
                  <div className="ws-lineage-info">
                    <strong>{anc.title}</strong>
                    <small>
                      Parent · {anc.agentName} · {anc.status}
                    </small>
                  </div>
                </button>
              );
            })}

            <div className="ws-lineage-item current">
              <span
                className={cx('ws-mini-avatar', `ws-tone-${agentTone(session.agentName).tone}`)}
              >
                {agentTone(session.agentName).initials}
              </span>
              <div className="ws-lineage-info">
                <strong>{session.title}</strong>
                <small>
                  Current · {session.agentName} · {session.status}
                </small>
              </div>
            </div>

            {lineage.children.map((ch) => {
              const { tone, initials } = agentTone(ch.agentName);
              return (
                <button
                  key={ch.id}
                  type="button"
                  className="ws-lineage-item child"
                  onClick={() => onSelectSession(ch.id)}
                >
                  <span className={cx('ws-mini-avatar', `ws-tone-${tone}`)}>{initials}</span>
                  <div className="ws-lineage-info">
                    <strong>{ch.title}</strong>
                    <small>
                      Child · {ch.agentName} · {ch.status}
                    </small>
                  </div>
                </button>
              );
            })}

            {session.forkedFromSessionId && (() => {
              const forkSrc = sessions.find((x) => x.id === session.forkedFromSessionId);
              return forkSrc ? (
                <button
                  type="button"
                  className="ws-lineage-item"
                  onClick={() => onSelectSession(forkSrc.id)}
                >
                  <GitFork size={14} aria-hidden="true" />
                  <div className="ws-lineage-info">
                    <strong>{forkSrc.title}</strong>
                    <small>Forked from · {forkSrc.agentName}</small>
                  </div>
                </button>
              ) : null;
            })()}
            {sessions.filter((x) => x.forkedFromSessionId === session.id).map((fk) => (
              <button
                key={fk.id}
                type="button"
                className="ws-lineage-item child"
                onClick={() => onSelectSession(fk.id)}
              >
                <GitFork size={14} aria-hidden="true" />
                <div className="ws-lineage-info">
                  <strong>{fk.title}</strong>
                  <small>Fork branch · {fk.agentName} · {fk.status}</small>
                </div>
              </button>
            ))}
            {lineage.siblings.length > 0 && (
              <div className="ws-lineage-group-label">Sibling conversations</div>
            )}
            {lineage.siblings.map((sib) => {
              const { tone, initials } = agentTone(sib.agentName);
              return (
                <button
                  key={sib.id}
                  type="button"
                  className="ws-lineage-item"
                  onClick={() => onSelectSession(sib.id)}
                >
                  <span className={cx('ws-mini-avatar', `ws-tone-${tone}`)}>{initials}</span>
                  <div className="ws-lineage-info">
                    <strong>{sib.title}</strong>
                    <small>
                      Sibling · {sib.agentName} · {sib.status}
                    </small>
                  </div>
                </button>
              );
            })}
          </div>

          {related.length > 0 && canEdit && (
            <section className="ws-mailbox-card" aria-label="Parent and child mailbox">
              <div className="ws-mailbox-head">
                <Mail size={14} aria-hidden="true" />
                <strong>Communicate with parent / child</strong>
              </div>
              <form
                className="ws-mailbox-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  onCommunicate();
                }}
              >
                <select
                  aria-label="Recipient session"
                  value={target}
                  onChange={(e) => onTargetChange(e.target.value)}
                >
                  <option value="">Choose recipient</option>
                  {related.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.agentName} · {s.title}
                    </option>
                  ))}
                </select>
                <input
                  aria-label="Session message"
                  placeholder="Write context to deliver to this session…"
                  value={communication}
                  onChange={(e) => onCommunicationChange(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-sm ws-btn-full"
                  disabled={busy || !target || !communication.trim()}
                >
                  <Send size={12} aria-hidden="true" />
                  Send to session
                </button>
                <small className="ws-pane-muted">
                  Durably delivered as Pi context on the recipient&apos;s next turn; does not
                  automatically run commands.
                </small>
              </form>
            </section>
          )}
        </div>
      )}

      {/* ---------------- TAB 4: ACTIVITY & PROVENANCE ---------------- */}
      {tab === 'activity' && (
        <div
          id="ws-panel-activity"
          role="tabpanel"
          aria-labelledby="ws-tab-activity"
          className="ws-inspector-pane ws-activity-pane"
        >
          <div className="ws-pane-top">
            <div>
              <h3>Turn history &amp; context</h3>
              <p className="ws-pane-sub">Model, permission grants, and loaded memory hashes.</p>
            </div>
          </div>

          {linkedCounts.total > 0 && (
            <section className="ws-activity-section" aria-label="Inspector linked work">
              <div className="ws-inspector-section-head">
                <div className="ws-lineage-group-label">
                  <GitBranch size={12} aria-hidden="true" /> Linked work ({linkedCounts.total})
                </div>
                <div className="ws-linked-bar-actions">
                  {linkedCounts.active > 0 && (
                    <span className="ws-status-chip live ws-linked-summary-pill">
                      {linkedCounts.active} active
                    </span>
                  )}
                  {linkedCounts.attention > 0 && (
                    <span className="ws-status-chip bad ws-linked-summary-pill">
                      {linkedCounts.attention} attention
                    </span>
                  )}
                  {hasLinkedOverflow && (
                    <button
                      type="button"
                      className="ws-linked-toggle"
                      aria-expanded={linkedExpanded}
                      aria-controls="ws-inspector-linked-list"
                      onClick={() => setLinkedExpanded((v) => !v)}
                    >
                      <ChevronRight
                        size={12}
                        className={cx(linkedExpanded && 'rotated')}
                        aria-hidden="true"
                      />
                      <span>{linkedExpanded ? 'Collapse' : `Show all (${linkedCounts.total})`}</span>
                    </button>
                  )}
                </div>
              </div>

              {linkedExpanded && hasLinkedOverflow && (
                <LinkedWorkFilterControls
                  counts={linkedCounts}
                  filter={linkedFilter}
                  onFilterChange={setLinkedFilter}
                  search={linkedSearch}
                  onSearchChange={setLinkedSearch}
                  showSearch={linkedCounts.total >= 6}
                  compact
                />
              )}

              <div
                id="ws-inspector-linked-list"
                className={cx('ws-turn-list', linkedExpanded && 'ws-inspector-linked-list')}
              >
                {visibleLinkedItems.length === 0 ? (
                  <div className="ws-linked-empty">
                    <span>No linked work matches the current filter.</span>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => {
                        setLinkedFilter('all');
                        setLinkedSearch('');
                      }}
                    >
                      Reset filters
                    </button>
                  </div>
                ) : (
                  visibleLinkedItems.map((item) => {
                    const relTime = item.timestamp ? formatRelativeTime(item.timestamp) : '';
                    return (
                      <button
                        key={item.key}
                        type="button"
                        className="ws-lineage-item"
                        title={item.tooltip}
                        onClick={() =>
                          openLinkedWorkItem(item, {
                            onOpenJob,
                            onOpenChange,
                            onOpenSystemSettings
                          })
                        }
                      >
                        <LinkedWorkCategoryIcon category={item.category} size={14} />
                        <div className="ws-lineage-info">
                          <strong>{item.title}</strong>
                          <small>
                            {[item.subtitle, relTime, item.error].filter(Boolean).join(' · ')}
                          </small>
                        </div>
                        <span className={cx('ws-status-chip', item.tone !== 'neutral' && item.tone)}>
                          {item.status}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </section>
          )}

          <section className="ws-activity-section">
            <div className="ws-lineage-group-label">
              <History size={12} aria-hidden="true" /> Turns ({turns.length})
            </div>
            {!turns.length ? (
              <p className="ws-pane-muted">No turns recorded yet.</p>
            ) : (
              <div className="ws-turn-list">
                {[...turns].reverse().map((t) => (
                  <div key={t.id} className="ws-turn-card">
                    <div className="ws-turn-card-top">
                      <span className={cx('ws-status-chip', ['running', 'queued'].includes(t.status) && 'live')}>
                        {t.status}
                      </span>
                      {t.model && <code className="ws-turn-model-id">{t.model}</code>}
                      {t.created && (
                        <span className="ws-msg-time">{formatRelativeTime(t.created)}</span>
                      )}
                    </div>
                    <div className="ws-turn-grants">
                      <span className={cx('ws-grant-pill', t.allowEdits && 'granted')}>
                        {t.allowEdits ? 'Edits granted' : 'Read-only'}
                      </span>
                      {t.allowCommands && (
                        <span className="ws-grant-pill warn">Commands granted</span>
                      )}
                      {t.thinkingLevel && t.thinkingLevel !== 'off' && (
                        <span className="ws-grant-pill">
                          Thinking: {thinkingLabel[t.thinkingLevel] || t.thinkingLevel}
                        </span>
                      )}
                    </div>
                    {t.error && <p className="ws-turn-err-text">{t.error}</p>}
                  </div>
                ))}
              </div>
            )}
          </section>

          {contextSnapshots.length > 0 && (
            <section className="ws-activity-section">
              <div className="ws-lineage-group-label">
                <BookOpen size={12} aria-hidden="true" /> Context snapshots ({contextSnapshots.length})
              </div>
              <div className="ws-context-list">
                {[...contextSnapshots].reverse().slice(0, 6).map((snap) => (
                  <div key={snap.seq} className="ws-context-card">
                    <div className="ws-context-card-head">
                      <strong>{snap.agentName || session.agentName}</strong>
                      <span>{snap.mode || session.mode}</span>
                      {snap.created && (
                        <span className="ws-msg-time">{formatRelativeTime(snap.created)}</span>
                      )}
                    </div>
                    <ul className="ws-context-files">
                      {snap.files.map((f) => (
                        <li key={f.path}>
                          <code>{f.path}</code>
                          <span className="ws-hash-short">{f.revision?.slice(0, 10)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </aside>
  );
}
