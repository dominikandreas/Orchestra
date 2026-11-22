import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Eye,
  FileText,
  History,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  X
} from 'lucide-react';
import { ago, api, cx, short, type Item } from './lib';
import { ErrorNote, Spinner, useWorkspace } from './ui';
import { Markdown } from './markdown';
import type { WorkspaceAgent, WorkspaceMemoryFile, WorkspaceScope } from './workspace/types';
import { formatBytes, parseMemoryMeta, utf8ByteLength } from './workspace/utils';

export type KnowledgeFile = { path: string; content?: string };
export type Draft = { content: string; saved: string; revision?: string };
export type Drafts = Map<string, Draft>;
type Selection = { kind: 'canonical'; path: string } | { kind: 'memory'; path: string } | null;

type HistoryEntry = { revision: string; created: string; message: string };
type RevisionSnapshot = {
  projectId: string;
  revision: string;
  metadata: { name: string; description: string; knowledge: string; files?: Record<string, string> };
};

const MAX_MEMORY_BYTES = 65536;
const draftStorageKey = 'orchestra:project-knowledge-drafts';

export function restoreKnowledgeDrafts(): Drafts {
  try {
    const entries = JSON.parse(sessionStorage.getItem(draftStorageKey) || '[]');
    return new Map(
      entries.filter(
        (e: any) =>
          Array.isArray(e) &&
          typeof e[0] === 'string' &&
          typeof e[1]?.content === 'string' &&
          typeof e[1]?.saved === 'string'
      )
    );
  } catch {
    return new Map();
  }
}

export const validRelativePath = (path: string) =>
  Boolean(path) &&
  !path.startsWith('/') &&
  !path.includes('\\') &&
  !path.split('/').some((p) => !p || p === '.' || p === '..');

export function UnifiedKnowledgePanel({
  projectId,
  drafts,
  scopes,
  agents,
  memoryReloadTick,
  onCountChange
}: {
  projectId: string;
  drafts: Drafts;
  scopes: WorkspaceScope[];
  agents: WorkspaceAgent[];
  memoryReloadTick: number;
  onCountChange?: (count: number) => void;
}) {
  const { canEdit, notify } = useWorkspace();
  const alive = useRef(true);
  const canonicalBase = `/projects/${encodeURIComponent(projectId)}/knowledge`;
  const memoryBase = `/workspace/projects/${encodeURIComponent(projectId)}/memory`;

  // Canonical knowledge state
  const [canonicalFiles, setCanonicalFiles] = useState<KnowledgeFile[]>([]);
  const [canonicalLoading, setCanonicalLoading] = useState(true);
  const [canonicalError, setCanonicalError] = useState('');
  const [canonicalReading, setCanonicalReading] = useState(false);
  const [canonicalUnavailable, setCanonicalUnavailable] = useState(false);
  const [canonicalContent, setCanonicalContent] = useState('');
  const [canonicalSaved, setCanonicalSaved] = useState('');
  const [canonicalSaving, setCanonicalSaving] = useState(false);
  const [canonicalMsg, setCanonicalMsg] = useState('');
  const [storageError, setStorageError] = useState('');
  const [creating, setCreating] = useState(false);
  const [newPath, setNewPath] = useState('');
  const canonicalRevision = useRef<string | undefined>(undefined);
  const canonicalTicket = useRef(0);

  // History panel state
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyList, setHistoryList] = useState<HistoryEntry[]>([]);
  const [selectedRev, setSelectedRev] = useState('');
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState('');
  const [snapshotData, setSnapshotData] = useState<RevisionSnapshot | null>(null);
  const [snapshotFilePath, setSnapshotFilePath] = useState('');
  const [snapshotPreview, setSnapshotPreview] = useState(false);

  // Workspace memory state
  const [memoryFiles, setMemoryFiles] = useState<WorkspaceMemoryFile[]>([]);
  const [memoryLoading, setMemoryLoading] = useState(true);
  const [memoryError, setMemoryError] = useState('');
  const [memoryDrafts, setMemoryDrafts] = useState<Record<string, string>>({});
  const [memorySaving, setMemorySaving] = useState(false);
  const [memorySaveError, setMemorySaveError] = useState('');
  const [memoryMsg, setMemoryMsg] = useState('');
  const memoryTicket = useRef(0);

  // Shared UI state
  const [selection, setSelection] = useState<Selection>(null);
  const [filter, setFilter] = useState('');
  const [preview, setPreview] = useState(false);

  const keyFor = (p: string) => `${projectId}:${p}`;

  function persistDrafts() {
    try {
      sessionStorage.setItem(draftStorageKey, JSON.stringify([...drafts]));
      setStorageError('');
    } catch {
      setStorageError(
        'Browser draft storage is unavailable or full. Save your changes before leaving this dashboard; unsaved edits currently exist only in memory.'
      );
    }
  }

  useEffect(() => {
    onCountChange?.(canonicalFiles.length + memoryFiles.length);
  }, [canonicalFiles.length, memoryFiles.length, onCountChange]);

  const openCanonical = useCallback(
    async (file: KnowledgeFile) => {
      const ticket = ++canonicalTicket.current;
      setSelection({ kind: 'canonical', path: file.path });
      setHistoryOpen(false);
      setCanonicalError('');
      setCanonicalUnavailable(false);
      setCanonicalMsg('');
      setCanonicalReading(true);
      setCanonicalContent('');
      setCanonicalSaved('');
      try {
        let text = file.content;
        const draft = drafts.get(keyFor(file.path));
        if (draft) {
          if (alive.current && ticket === canonicalTicket.current) {
            setCanonicalContent(draft.content);
            setCanonicalSaved(draft.saved);
          }
          return;
        }
        if (typeof text !== 'string') {
          const response = await api(`${canonicalBase}?path=${encodeURIComponent(file.path)}`);
          text =
            response.path === file.path
              ? response.content
              : response.files?.find((f: KnowledgeFile) => f.path === file.path)?.content;
        }
        if (typeof text !== 'string') {
          throw Error('The server did not return file content. Retry before editing this document.');
        }
        if (alive.current && ticket === canonicalTicket.current) {
          setCanonicalContent(text);
          setCanonicalSaved(text);
        }
      } catch (e) {
        if (alive.current && ticket === canonicalTicket.current) {
          setCanonicalError((e as Error).message);
          setCanonicalUnavailable(true);
        }
      } finally {
        if (alive.current && ticket === canonicalTicket.current) {
          setCanonicalReading(false);
        }
      }
    },
    [canonicalBase, drafts, projectId]
  );

  const loadCanonical = useCallback(
    async (selectFirst = true) => {
      setCanonicalLoading(true);
      setCanonicalError('');
      try {
        const result = await api(`${canonicalBase}?includeContent=false`);
        if (
          !Array.isArray(result.files) ||
          result.files.some((f: KnowledgeFile) => !f || typeof f.path !== 'string')
        ) {
          throw Error('Invalid knowledge file list returned by server.');
        }
        if (!alive.current) return;
        canonicalRevision.current = result.revision;
        const list: KnowledgeFile[] = [...result.files];
        for (const draftKey of drafts.keys()) {
          if (draftKey.startsWith(`${projectId}:`)) {
            const p = draftKey.slice(projectId.length + 1);
            if (!list.some((f) => f.path === p)) list.push({ path: p });
          }
        }
        list.sort((a, b) => a.path.localeCompare(b.path));
        setCanonicalFiles(list);
        if (selectFirst && list.length) {
          await openCanonical(list[0]);
        }
      } catch (e) {
        if (alive.current) setCanonicalError((e as Error).message);
      } finally {
        if (alive.current) setCanonicalLoading(false);
      }
    },
    [canonicalBase, drafts, openCanonical, projectId]
  );

  const loadMemory = useCallback(async () => {
    const ticket = ++memoryTicket.current;
    setMemoryLoading(true);
    setMemoryError('');
    try {
      const list = (await api(memoryBase)) as WorkspaceMemoryFile[];
      if (!alive.current || ticket !== memoryTicket.current) return;
      const safeList = Array.isArray(list) ? list : [];
      setMemoryFiles(safeList);
      setSelection((prev) => {
        if (prev?.kind === 'memory' && !safeList.some((m) => m.path === prev.path)) {
          return safeList[0] ? { kind: 'memory', path: safeList[0].path } : null;
        }
        return prev;
      });
    } catch (e) {
      if (alive.current && ticket === memoryTicket.current) {
        setMemoryError((e as Error).message || 'Could not load workspace memory');
      }
    } finally {
      if (alive.current && ticket === memoryTicket.current) {
        setMemoryLoading(false);
      }
    }
  }, [memoryBase]);

  useEffect(() => {
    alive.current = true;
    void loadCanonical(true);
    return () => {
      alive.current = false;
      canonicalTicket.current++;
      memoryTicket.current++;
    };
  }, [loadCanonical]);

  useEffect(() => {
    void loadMemory();
  }, [loadMemory, memoryReloadTick]);

  // If canonical list was empty, auto-select first memory file once loaded
  useEffect(() => {
    if (!canonicalLoading && !canonicalFiles.length && !selection && memoryFiles.length) {
      setSelection({ kind: 'memory', path: memoryFiles[0].path });
    }
  }, [canonicalLoading, canonicalFiles.length, memoryFiles, selection]);

  const canonicalDirty = selection?.kind === 'canonical' && canonicalContent !== canonicalSaved;
  const anyMemoryDirty = memoryFiles.some(
    (f) => Object.prototype.hasOwnProperty.call(memoryDrafts, f.path) && memoryDrafts[f.path] !== f.content
  );

  useEffect(() => {
    if (!canonicalDirty && !anyMemoryDirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [canonicalDirty, anyMemoryDirty]);

  const handleCanonicalChange = (text: string) => {
    if (selection?.kind !== 'canonical') return;
    setCanonicalContent(text);
    drafts.set(keyFor(selection.path), {
      content: text,
      saved: canonicalSaved,
      revision: drafts.get(keyFor(selection.path))?.revision || canonicalRevision.current
    });
    persistDrafts();
    setCanonicalMsg('');
  };

  const handleCreateCanonical = (e: React.FormEvent) => {
    e.preventDefault();
    const p = newPath.trim();
    if (!validRelativePath(p)) {
      setCanonicalError(
        'Use a relative file path such as decisions/architecture.md, without empty, . or .. segments.'
      );
      return;
    }
    const existing = canonicalFiles.find((f) => f.path === p);
    if (existing) {
      void openCanonical(existing);
    } else {
      const file = { path: p, content: '' };
      setCanonicalFiles((old) => [...old, file].sort((a, b) => a.path.localeCompare(b.path)));
      drafts.set(keyFor(p), { content: '', saved: '', revision: canonicalRevision.current });
      persistDrafts();
      void openCanonical(file);
    }
    setCreating(false);
    setNewPath('');
    setPreview(false);
  };

  const handleSaveCanonical = async () => {
    if (
      selection?.kind !== 'canonical' ||
      canonicalSaving ||
      canonicalReading ||
      canonicalUnavailable ||
      !canEdit
    ) {
      return;
    }
    const submitted = canonicalContent;
    const submittedPath = selection.path;
    setCanonicalSaving(true);
    setCanonicalError('');
    setCanonicalMsg('');
    try {
      const result = await api(canonicalBase, 'PUT', {
        path: submittedPath,
        content: submitted,
        revision: drafts.get(keyFor(submittedPath))?.revision || canonicalRevision.current
      });
      canonicalRevision.current = result.revision;
      drafts.delete(keyFor(submittedPath));
      persistDrafts();
      if (!alive.current) return;
      setCanonicalSaved(submitted);
      setCanonicalFiles((old) =>
        old.map((f) => (f.path === submittedPath ? { ...f, content: submitted } : f))
      );
      setCanonicalMsg('Saved to canonical project knowledge.');
      notify('Project knowledge saved');
    } catch (e) {
      if (alive.current) setCanonicalError((e as Error).message);
    } finally {
      if (alive.current) setCanonicalSaving(false);
    }
  };

  const loadSnapshot = async (rev: string) => {
    setSelectedRev(rev);
    setSnapshotLoading(true);
    setSnapshotError('');
    try {
      const snap = (await api(
        `${canonicalBase}/revision/${encodeURIComponent(rev)}`
      )) as RevisionSnapshot;
      if (!alive.current) return;
      setSnapshotData(snap);
      const snapFiles = snap.metadata.files ?? { 'knowledge.md': snap.metadata.knowledge };
      const keys = Object.keys(snapFiles).sort();
      setSnapshotFilePath((prev) =>
        prev && Object.prototype.hasOwnProperty.call(snapFiles, prev)
          ? prev
          : selection?.kind === 'canonical' && Object.prototype.hasOwnProperty.call(snapFiles, selection.path)
            ? selection.path
            : keys[0] || ''
      );
    } catch (e) {
      if (alive.current) setSnapshotError((e as Error).message);
    } finally {
      if (alive.current) setSnapshotLoading(false);
    }
  };

  const openHistory = async () => {
    setHistoryOpen(true);
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const res = await api(`${canonicalBase}/history`);
      if (!alive.current) return;
      const list = Array.isArray(res?.history) ? (res.history as HistoryEntry[]) : [];
      setHistoryList(list);
      if (list.length > 0) {
        await loadSnapshot(list[0].revision);
      } else {
        setSnapshotData(null);
        setSelectedRev('');
      }
    } catch (e) {
      if (alive.current) setHistoryError((e as Error).message);
    } finally {
      if (alive.current) setHistoryLoading(false);
    }
  };

  const activeMemoryFile =
    selection?.kind === 'memory' ? memoryFiles.find((f) => f.path === selection.path) : undefined;
  const activeMemoryDraft = activeMemoryFile
    ? Object.prototype.hasOwnProperty.call(memoryDrafts, activeMemoryFile.path)
      ? memoryDrafts[activeMemoryFile.path]
      : activeMemoryFile.content
    : '';
  const activeMemoryMeta = useMemo(
    () =>
      activeMemoryFile
        ? parseMemoryMeta(activeMemoryFile.path, activeMemoryDraft, scopes, agents)
        : null,
    [activeMemoryFile, activeMemoryDraft, scopes, agents]
  );

  const handleSaveMemory = async () => {
    if (!activeMemoryFile || !activeMemoryMeta || memorySaving || !canEdit) return;
    if (activeMemoryFile.readOnly || activeMemoryMeta.isReadOnly) return;
    const submittedPath = activeMemoryFile.path;
    const submittedContent = activeMemoryDraft;
    if (utf8ByteLength(submittedContent) > MAX_MEMORY_BYTES) {
      setMemorySaveError('Memory file exceeds the 64 KiB automatic context limit.');
      return;
    }
    setMemorySaving(true);
    setMemorySaveError('');
    setMemoryMsg('');
    try {
      const updated = (await api(memoryBase, 'PUT', {
        path: submittedPath,
        content: submittedContent,
        revision: activeMemoryFile.revision
      })) as WorkspaceMemoryFile;
      if (!alive.current) return;
      setMemoryFiles((prev) => prev.map((f) => (f.path === submittedPath ? updated : f)));
      setMemoryDrafts((prev) => {
        const next = { ...prev };
        delete next[submittedPath];
        return next;
      });
      setMemoryMsg('Saved to workspace memory.');
      notify('Workspace memory saved');
    } catch (e) {
      if (alive.current) setMemorySaveError((e as Error).message);
    } finally {
      if (alive.current) setMemorySaving(false);
    }
  };

  const needle = filter.trim().toLowerCase();
  const filteredCanonical = canonicalFiles.filter((f) => f.path.toLowerCase().includes(needle));
  const filteredMemory = memoryFiles.filter((f) => {
    if (!needle) return true;
    const meta = parseMemoryMeta(f.path, f.content, scopes, agents);
    return (
      f.path.toLowerCase().includes(needle) ||
      meta.title.toLowerCase().includes(needle) ||
      meta.scopeLabel.toLowerCase().includes(needle)
    );
  });

  const snapFilesMap = snapshotData
    ? snapshotData.metadata.files ?? { 'knowledge.md': snapshotData.metadata.knowledge }
    : {};
  const snapFileKeys = Object.keys(snapFilesMap).sort();
  const snapFileContent = snapshotFilePath ? snapFilesMap[snapshotFilePath] ?? '' : '';

  const memoryBytes = activeMemoryFile ? utf8ByteLength(activeMemoryDraft) : 0;
  const memoryRatio = Math.min(100, Math.round((memoryBytes / MAX_MEMORY_BYTES) * 100));
  const memoryTone = memoryBytes > MAX_MEMORY_BYTES ? 'bad' : memoryRatio >= 80 ? 'warn' : 'ok';
  const memoryDirty = Boolean(activeMemoryFile && activeMemoryDraft !== activeMemoryFile.content);
  const isMemoryReadOnly = Boolean(
    !canEdit || activeMemoryFile?.readOnly || activeMemoryMeta?.isReadOnly
  );

  return (
    <section id="pw-knowledge-section" className="pw-panel pw-knowledge" aria-label="Project knowledge and memory">
      <header className="pw-panel-heading">
        <div>
          <h2>
            <BookOpen size={17} />
            Project knowledge &amp; workspace memory
          </h2>
          <p>
            Manage both Git-versioned canonical project docs and persistent workspace instructions/memory loaded on every chat turn.
          </p>
        </div>
        <span className="pw-scope-tag">Project scope</span>
      </header>

      {storageError && (
        <div className="pw-error" role="alert">
          <ErrorNote>{storageError}</ErrorNote>
        </div>
      )}

      <div className="pw-knowledge-layout">
        <aside className="pw-files" aria-label="Knowledge and memory files">
          <div className="pw-file-tools">
            <label className="pw-search">
              <Search size={13} />
              <input
                aria-label="Filter knowledge and memory files"
                placeholder="Filter docs & memory…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
          </div>

          <div className="pw-sidebar-group">
            <div className="pw-sidebar-group-head">
              <div>
                <strong>Canonical docs</strong>
                <small>Git-versioned</small>
              </div>
              {canEdit && (
                <button
                  type="button"
                  className="btn btn-xs"
                  aria-label="New knowledge file"
                  disabled={canonicalLoading || canonicalSaving}
                  onClick={() => setCreating((v) => !v)}
                >
                  <Plus size={12} />
                </button>
              )}
            </div>

            {creating && (
              <form className="pw-new-file" onSubmit={handleCreateCanonical}>
                <label htmlFor={`pw-new-path-${projectId}`}>New file path</label>
                <input
                  id={`pw-new-path-${projectId}`}
                  autoFocus
                  placeholder="decisions/architecture.md"
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  disabled={canonicalSaving}
                />
                <button type="submit" className="btn btn-sm" disabled={!newPath.trim() || canonicalSaving}>
                  Create draft
                </button>
              </form>
            )}

            {canonicalLoading ? (
              <div className="pw-empty-inline">
                <Spinner /> Loading docs…
              </div>
            ) : (
              <nav className="pw-file-list" aria-label="Canonical knowledge documents">
                {filteredCanonical.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    disabled={canonicalSaving}
                    aria-current={
                      !historyOpen && selection?.kind === 'canonical' && selection.path === f.path
                        ? 'page'
                        : undefined
                    }
                    title={f.path}
                    onClick={() => void openCanonical(f)}
                  >
                    <FileText size={14} />
                    <span>{f.path}</span>
                    {drafts.has(keyFor(f.path)) && <i aria-label="Local draft" />}
                  </button>
                ))}
                {!filteredCanonical.length && (
                  <p className="pw-empty-inline">
                    {canonicalFiles.length ? 'No matching canonical docs.' : 'No canonical docs yet.'}
                  </p>
                )}
              </nav>
            )}
          </div>

          <div className="pw-sidebar-group">
            <div className="pw-sidebar-group-head">
              <div>
                <strong>Workspace memory</strong>
                <small>Loaded every turn</small>
              </div>
              <button
                type="button"
                className="btn btn-xs"
                aria-label="Reload workspace memory"
                disabled={memoryLoading}
                onClick={() => void loadMemory()}
              >
                <RefreshCw size={11} className={memoryLoading ? 'spin' : ''} />
              </button>
            </div>

            {memoryLoading && !memoryFiles.length ? (
              <div className="pw-empty-inline">
                <Spinner /> Loading memory…
              </div>
            ) : memoryError && !memoryFiles.length ? (
              <div className="pw-error">
                <ErrorNote>{memoryError}</ErrorNote>
              </div>
            ) : (
              <nav className="pw-file-list" aria-label="Workspace instructions and memory files">
                {filteredMemory.map((f) => {
                  const currentContent = Object.prototype.hasOwnProperty.call(memoryDrafts, f.path)
                    ? memoryDrafts[f.path]
                    : f.content;
                  const meta = parseMemoryMeta(f.path, currentContent, scopes, agents);
                  const isDirty =
                    Object.prototype.hasOwnProperty.call(memoryDrafts, f.path) &&
                    memoryDrafts[f.path] !== f.content;
                  const labelText =
                    meta.scopeLabel === 'Project' || meta.scopeLabel === 'Project · Archive'
                      ? meta.title
                      : `${meta.scopeLabel} · ${meta.title.replace(/^Subproject /, '')}`;
                  return (
                    <button
                      key={f.path}
                      type="button"
                      disabled={memorySaving}
                      aria-current={
                        !historyOpen && selection?.kind === 'memory' && selection.path === f.path
                          ? 'page'
                          : undefined
                      }
                      title={`${labelText} (${f.path})`}
                      onClick={() => {
                        setHistoryOpen(false);
                        setMemorySaveError('');
                        setMemoryMsg('');
                        setSelection({ kind: 'memory', path: f.path });
                      }}
                    >
                      {f.readOnly || meta.isReadOnly ? <Lock size={13} /> : <Sparkles size={13} />}
                      <span>{labelText}</span>
                      {isDirty && <i aria-label="Unsaved memory draft" />}
                    </button>
                  );
                })}
                {!filteredMemory.length && (
                  <p className="pw-empty-inline">
                    {memoryFiles.length ? 'No matching workspace memory files.' : 'No workspace memory files.'}
                  </p>
                )}
              </nav>
            )}
          </div>
        </aside>

        <div className="pw-document">
          {historyOpen ? (
            <div className="pw-history-panel" aria-label="Canonical knowledge revision history">
              <div className="pw-document-toolbar">
                <div>
                  <div className="pw-doc-title-row">
                    <strong>Revision history</strong>
                    <span className="tag tag-accent">Canonical metadata · Git-versioned</span>
                    <span className="tag">Read-only inspection</span>
                  </div>
                  <span className="pw-save-state">
                    Inspect committed revisions of canonical project metadata without altering HEAD.
                  </span>
                </div>
                <div className="pw-editor-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setHistoryOpen(false)}
                  >
                    <X size={13} />
                    <span>Close history</span>
                  </button>
                </div>
              </div>

              {historyError && (
                <div className="pw-error">
                  <ErrorNote>{historyError}</ErrorNote>
                </div>
              )}

              {historyLoading ? (
                <div className="pw-empty-inline">
                  <Spinner /> Loading revision history…
                </div>
              ) : !historyList.length ? (
                <p className="pw-empty-inline">No committed revisions found.</p>
              ) : (
                <div className="pw-history-grid">
                  <div className="pw-history-commits" role="list" aria-label="Commit revisions">
                    {historyList.map((h) => (
                      <button
                        key={h.revision}
                        type="button"
                        role="listitem"
                        className={cx('pw-history-item', selectedRev === h.revision && 'active')}
                        onClick={() => void loadSnapshot(h.revision)}
                      >
                        <div className="pw-history-item-top">
                          <code>{short(h.revision)}</code>
                          <span>{ago(h.created)}</span>
                        </div>
                        <small>{h.message}</small>
                      </button>
                    ))}
                  </div>

                  <div className="pw-history-snapshot">
                    {snapshotError && <ErrorNote>{snapshotError}</ErrorNote>}
                    {snapshotLoading ? (
                      <div className="pw-empty-inline">
                        <Spinner /> Loading snapshot…
                      </div>
                    ) : snapshotData ? (
                      <>
                        <div className="pw-history-snap-bar">
                          <div>
                            <strong>{snapshotData.metadata.name}</strong>
                            <small>
                              Revision <code>{short(snapshotData.revision)}</code> · Read-only
                            </small>
                          </div>
                          <div className="pw-editor-actions">
                            {snapFileKeys.length > 0 && (
                              <select
                                aria-label="Historical document"
                                value={snapshotFilePath}
                                onChange={(e) => setSnapshotFilePath(e.target.value)}
                              >
                                {snapFileKeys.map((k) => (
                                  <option key={k} value={k}>
                                    {k}
                                  </option>
                                ))}
                              </select>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm"
                              aria-pressed={snapshotPreview}
                              onClick={() => setSnapshotPreview((v) => !v)}
                            >
                              <Eye size={12} />
                              <span>{snapshotPreview ? 'Source' : 'Preview'}</span>
                            </button>
                          </div>
                        </div>
                        {snapshotPreview ? (
                          <div className="pw-preview">
                            {snapFileContent.trim() ? (
                              <Markdown>{snapFileContent}</Markdown>
                            ) : (
                              <p className="pw-empty-inline">This document was empty at this revision.</p>
                            )}
                          </div>
                        ) : (
                          <textarea
                            className="pw-editor"
                            aria-label={`Historical content of ${snapshotFilePath || 'knowledge.md'}`}
                            readOnly
                            spellCheck={false}
                            value={snapFileContent}
                          />
                        )}
                      </>
                    ) : (
                      <p className="pw-empty-inline">Select a revision to inspect its snapshot.</p>
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : !selection ? (
            <div className="pw-knowledge-welcome">
              <BookOpen size={30} />
              <h3>Give your project a shared reference</h3>
              <p>
                Write canonical project decisions in Git-backed docs or curate standing workspace memory loaded on every chat turn.
              </p>
              {canEdit && !canonicalLoading && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setNewPath('README.md');
                    setCreating(true);
                  }}
                >
                  Create your first document
                </button>
              )}
            </div>
          ) : selection.kind === 'canonical' ? (
            <>
              {canonicalError && (
                <div className="pw-error">
                  <ErrorNote>{canonicalError}</ErrorNote>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={canonicalReading || canonicalSaving}
                    onClick={() =>
                      void openCanonical(
                        canonicalFiles.find((f) => f.path === selection.path) || { path: selection.path }
                      )
                    }
                  >
                    Retry file
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={canonicalReading || canonicalSaving}
                    onClick={() => {
                      if (
                        !confirm(
                          'Discard this local draft and reload the server version? Copy any changes you want to keep first.'
                        )
                      ) {
                        return;
                      }
                      drafts.delete(keyFor(selection.path));
                      persistDrafts();
                      void loadCanonical(true);
                    }}
                  >
                    Reload server version
                  </button>
                </div>
              )}

              <div className="pw-document-toolbar">
                <div>
                  <div className="pw-doc-title-row">
                    <code>{selection.path}</code>
                    <span className="tag tag-accent">Canonical metadata · Git-versioned</span>
                  </div>
                  <span className="pw-save-state">
                    {canonicalReading
                      ? 'Loading…'
                      : canonicalDirty
                        ? 'Unsaved draft'
                        : drafts.has(keyFor(selection.path))
                          ? 'New draft'
                          : 'Saved'}
                    {!canEdit ? ' · Read only' : ''}
                  </span>
                </div>
                <div className="pw-editor-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void openHistory()}
                  >
                    <History size={13} />
                    <span>History</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={canonicalReading || canonicalUnavailable}
                    aria-pressed={preview}
                    onClick={() => setPreview(!preview)}
                  >
                    {preview ? 'Source' : 'Preview'}
                  </button>
                  {canEdit && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={
                        canonicalLoading ||
                        canonicalReading ||
                        canonicalSaving ||
                        canonicalUnavailable ||
                        (!canonicalDirty && !drafts.has(keyFor(selection.path)))
                      }
                      onClick={() => void handleSaveCanonical()}
                    >
                      {canonicalSaving ? <Spinner /> : <Save size={13} />}
                      <span>Save</span>
                    </button>
                  )}
                </div>
              </div>

              {canonicalReading ? (
                <div className="pw-empty-inline">
                  <Spinner /> Reading document…
                </div>
              ) : canonicalUnavailable ? (
                <p className="pw-empty-inline">
                  Document unavailable. Your local draft, if any, is kept in this browser tab.
                </p>
              ) : preview ? (
                <div className="pw-preview">
                  {canonicalContent.trim() ? (
                    <Markdown>{canonicalContent}</Markdown>
                  ) : (
                    <p className="pw-empty-inline">This document is empty.</p>
                  )}
                </div>
              ) : (
                <textarea
                  className="pw-editor"
                  aria-label={`Content of ${selection.path}`}
                  spellCheck={false}
                  readOnly={!canEdit || canonicalSaving}
                  value={canonicalContent}
                  placeholder={
                    '# Project purpose\n\nWhat are we building, and why?\n\n## Decisions\n\n## Constraints\n'
                  }
                  onChange={(e) => handleCanonicalChange(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      if (!canonicalUnavailable) void handleSaveCanonical();
                    }
                  }}
                />
              )}

              <footer className="pw-editor-footer">
                <span role="status">
                  {canonicalMsg ||
                    `${canonicalContent.length.toLocaleString()} characters · Markdown supported`}
                </span>
                <span>Drafts restored in this browser tab · Ctrl/⌘ S to save</span>
              </footer>
            </>
          ) : activeMemoryFile && activeMemoryMeta ? (
            <>
              {(memorySaveError || memoryError) && (
                <div className="pw-error">
                  <ErrorNote>{memorySaveError || memoryError}</ErrorNote>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={memorySaving}
                    onClick={() => {
                      setMemoryDrafts((prev) => {
                        const next = { ...prev };
                        delete next[activeMemoryFile.path];
                        return next;
                      });
                      setMemorySaveError('');
                      void loadMemory();
                    }}
                  >
                    <RefreshCw size={12} />
                    <span>Reload server version</span>
                  </button>
                </div>
              )}

              <div className="pw-document-toolbar">
                <div>
                  <div className="pw-doc-title-row">
                    <strong>{activeMemoryMeta.title}</strong>
                    <code>{activeMemoryFile.path}</code>
                    {activeMemoryMeta.scopeLabel !== 'Project' && (
                      <span className="tag">{activeMemoryMeta.scopeLabel}</span>
                    )}
                    <span className="tag tone-live">Workspace memory · Loaded every chat turn</span>
                    {(activeMemoryFile.readOnly || activeMemoryMeta.isReadOnly) && (
                      <span className="tag">
                        <Lock size={10} /> Read-only
                      </span>
                    )}
                  </div>
                  <span className="pw-save-state">
                    {activeMemoryFile.readOnly || activeMemoryMeta.isReadOnly
                      ? 'Read-only archive'
                      : memoryDirty
                        ? 'Unsaved draft'
                        : activeMemoryFile.missing
                          ? 'Empty (not yet written)'
                          : 'Saved'}
                    {!canEdit && !activeMemoryFile.readOnly ? ' · Read only' : ''}
                  </span>
                </div>
                <div className="pw-editor-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-pressed={preview}
                    onClick={() => setPreview(!preview)}
                  >
                    {preview ? 'Source' : 'Preview'}
                  </button>
                  {canEdit && !(activeMemoryFile.readOnly || activeMemoryMeta.isReadOnly) && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={
                        memorySaving || !memoryDirty || memoryBytes > MAX_MEMORY_BYTES
                      }
                      onClick={() => void handleSaveMemory()}
                    >
                      {memorySaving ? <Spinner /> : <Save size={13} />}
                      <span>Save memory</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="pw-memory-meter">
                <div className="pw-memory-meter-row">
                  <span>
                    {activeMemoryFile.path === 'LEGACY-KNOWLEDGE.md'
                      ? `Archive size: ${formatBytes(memoryBytes)} (not auto-loaded per turn)`
                      : `${formatBytes(memoryBytes)} / ${formatBytes(MAX_MEMORY_BYTES)} (${memoryBytes.toLocaleString()} / ${MAX_MEMORY_BYTES.toLocaleString()} bytes)`}
                  </span>
                  {memoryBytes > MAX_MEMORY_BYTES && activeMemoryFile.path !== 'LEGACY-KNOWLEDGE.md' && (
                    <span className="tone-bad-text">Exceeds 64 KiB cap — trim content before saving</span>
                  )}
                </div>
                {activeMemoryFile.path !== 'LEGACY-KNOWLEDGE.md' && (
                  <div className="pw-byte-bar">
                    <div
                      className={cx('pw-byte-bar-fill', `tone-${memoryTone}`)}
                      style={{ width: `${memoryRatio}%` }}
                    />
                  </div>
                )}
              </div>

              {preview ? (
                <div className="pw-preview">
                  {activeMemoryDraft.trim() ? (
                    <Markdown>{activeMemoryDraft}</Markdown>
                  ) : (
                    <p className="pw-empty-inline">This workspace memory file is empty.</p>
                  )}
                </div>
              ) : (
                <textarea
                  className="pw-editor"
                  aria-label={`Content of ${activeMemoryFile.path}`}
                  spellCheck={false}
                  readOnly={isMemoryReadOnly || memorySaving}
                  value={activeMemoryDraft}
                  placeholder={activeMemoryMeta.description}
                  onChange={(e) => {
                    const val = e.target.value;
                    setMemoryDrafts((prev) => ({ ...prev, [activeMemoryFile.path]: val }));
                    setMemoryMsg('');
                    setMemorySaveError('');
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      if (!isMemoryReadOnly && memoryDirty && memoryBytes <= MAX_MEMORY_BYTES) {
                        void handleSaveMemory();
                      }
                    }
                  }}
                />
              )}

              <footer className="pw-editor-footer">
                <span role="status">
                  {memoryMsg || activeMemoryMeta.description}
                </span>
                <span>
                  SHA256: <code>{activeMemoryFile.revision.slice(0, 12)}</code>
                  {!isMemoryReadOnly ? ' · Ctrl/⌘ S to save' : ''}
                </span>
              </footer>
            </>
          ) : (
            <div className="pw-empty-inline">Select a document or memory file to inspect.</div>
          )}
        </div>
      </div>
    </section>
  );
}
