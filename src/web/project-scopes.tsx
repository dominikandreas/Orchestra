import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Clock,
  FolderGit2,
  FolderTree,
  GitBranch,
  MessageSquare,
  Pencil,
  Plus,
  Rocket,
  RotateCw,
  Settings2,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  X
} from 'lucide-react';
import {
  ago,
  api,
  autonomyLabel,
  cx,
  repoSourceMeta,
  thinkingLabel,
  type Item
} from './lib';
import { Confirm, CopyButton, ErrorNote, Spinner, Status, useWorkspace } from './ui';
import { NewConsoleModal, NewDeploymentModal } from './pages';
import type { WorkspaceScope, WorkspaceSession } from './workspace/types';

const PROTECTED_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.env']);

/** Extract unique repository directory paths from either `{ files }` or `{ entries }` tree payloads. */
export function extractDirectorySuggestions(res: any): string[] {
  const dirs = new Set<string>();
  const addParents = (relPath: string) => {
    const parts = relPath.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join('/'));
    }
  };
  if (Array.isArray(res?.entries)) {
    for (const entry of res.entries) {
      if (!entry || typeof entry.path !== 'string') continue;
      if (entry.type === 'tree') dirs.add(entry.path.replace(/^\/+|\/+$/g, ''));
      addParents(entry.path);
    }
  }
  if (Array.isArray(res?.files)) {
    for (const filePath of res.files) {
      if (typeof filePath === 'string') addParents(filePath);
    }
  }
  return [...dirs]
    .filter((d) => {
      if (!d) return false;
      return !d.split('/').some((seg) => {
        const low = seg.toLowerCase();
        return PROTECTED_SEGMENTS.has(low) || low.startsWith('.env.');
      });
    })
    .sort((a, b) => a.localeCompare(b));
}

export function RepositoriesSection({
  repos,
  changes,
  onNewRepo,
  onConfigureRepo,
  onBrowseRepo
}: {
  repos: Item[];
  changes: Item[];
  onNewRepo?: () => void;
  onConfigureRepo?: (repo: Item) => void;
  onBrowseRepo: (repoId: string) => void;
}) {
  const { canEdit, isAdmin, modal, close, notify, refresh } = useWorkspace();
  const [syncingId, setSyncingId] = useState<string | null>(null);

  const handleSync = async (repo: Item) => {
    if (syncingId) return;
    setSyncingId(repo.id);
    try {
      const res = await api(`/repos/${encodeURIComponent(repo.id)}/sync`, 'POST', {});
      await refresh();
      if (Array.isArray(res?.diverged) && res.diverged.length > 0) {
        notify(`Synced ${repo.name} (diverged: ${res.diverged.join(', ')})`, 'bad');
      } else {
        notify(`Synced ${repo.name}`);
      }
    } catch (e) {
      notify((e as Error).message, 'bad');
    } finally {
      setSyncingId(null);
    }
  };

  return (
    <section id="pw-repos-section" className="pw-panel pw-repos-panel" aria-label="Repositories and sources">
      <header className="pw-panel-heading">
        <div>
          <h2>
            <FolderGit2 size={16} />
            Repositories &amp; sources
            <span>{repos.length}</span>
          </h2>
          <p>Inspect origin remotes, sync upstream branches, browse committed code, and edit repository settings.</p>
        </div>
        {isAdmin && onNewRepo && (
          <button type="button" className="btn btn-sm" onClick={onNewRepo}>
            <Plus size={13} />
            Connect repository
          </button>
        )}
      </header>

      {!repos.length ? (
        <p className="pw-empty-inline">
          No repositories linked yet. Project knowledge and project-level conversations work without a repository.
        </p>
      ) : (
        <div className="pw-repo-cards">
          {repos.map((r) => {
            const srcMeta = repoSourceMeta(r);
            const diverged = Array.isArray(r.diverged) ? r.diverged : [];
            const openCrCount = changes.filter((c) => c.repoId === r.id && c.status === 'open').length;
            return (
              <article key={r.id} className="pw-repo-card">
                <div className="pw-repo-card-top">
                  <div className="pw-repo-title-row">
                    <FolderGit2 size={15} />
                    <strong>{r.name}</strong>
                    {r.self && <span className="tag tag-accent">Self-repository</span>}
                    <Status value={r.status} />
                  </div>
                  <div className="pw-repo-actions">
                    {isAdmin && r.status === 'ready' && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={syncingId === r.id}
                        onClick={() => void handleSync(r)}
                      >
                        <RotateCw size={12} className={syncingId === r.id ? 'spin' : ''} />
                        <span>{syncingId === r.id ? 'Syncing…' : 'Sync'}</span>
                      </button>
                    )}
                    {r.status === 'ready' && (
                      <button type="button" className="btn btn-sm" onClick={() => onBrowseRepo(r.id)}>
                        <span>Browse code</span>
                      </button>
                    )}
                    {canEdit && r.status === 'ready' && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => modal(<NewDeploymentModal defaultRepoId={r.id} onClose={close} />)}
                        >
                          <Rocket size={12} />
                          <span>Deploy</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => modal(<NewConsoleModal defaultRepoId={r.id} onClose={close} />)}
                        >
                          <Terminal size={12} />
                          <span>Console</span>
                        </button>
                      </>
                    )}
                    {isAdmin && onConfigureRepo && (
                      <button type="button" className="btn btn-sm" onClick={() => onConfigureRepo(r)}>
                        <Settings2 size={12} />
                        <span>Configure</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="pw-repo-source-row">
                  <span className={cx('tag', srcMeta.tone !== 'neutral' && `tone-${srcMeta.tone}`)}>
                    {srcMeta.label}
                  </span>
                  <code className="pw-source-code" title={r.source || ''}>
                    {r.source || 'Source not configured'}
                  </code>
                  {r.source && <CopyButton text={r.source} />}
                </div>

                <div className="pw-repo-meta">
                  <span>
                    <GitBranch size={12} />
                    Base: <code>{r.base || 'main'}</code> · {openCrCount} open {openCrCount === 1 ? 'change' : 'changes'}
                  </span>
                  <span>
                    <Clock size={12} />
                    Last synced: {r.lastSync ? ago(r.lastSync) : 'Never'}
                  </span>
                  <span>
                    <Sparkles size={12} />
                    {r.model || 'No default model'}
                    {r.thinkingLevel && r.thinkingLevel !== 'off'
                      ? ` (${thinkingLabel[r.thinkingLevel] || r.thinkingLevel})`
                      : ''}
                  </span>
                  <span>
                    <Shield size={12} />
                    Autonomy: {autonomyLabel(r.autonomy)}
                  </span>
                </div>

                {diverged.length > 0 && (
                  <div className="note note-warn" role="status">
                    <span>
                      <AlertCircle size={13} style={{ verticalAlign: '-2px', marginRight: 6 }} />
                      Diverged branch{diverged.length === 1 ? '' : 'es'} on last sync: <code>{diverged.join(', ')}</code>
                    </span>
                  </div>
                )}
                {r.error && <ErrorNote>{r.error}</ErrorNote>}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function SubprojectsSection({
  projectId,
  repos,
  scopes,
  sessions,
  loading,
  error,
  canEdit,
  onReload,
  onOpenChat
}: {
  projectId: string;
  repos: Item[];
  scopes: WorkspaceScope[];
  sessions: WorkspaceSession[];
  loading: boolean;
  error: string;
  canEdit: boolean;
  onReload: () => Promise<void>;
  onOpenChat: (scopeId: string) => void;
}) {
  const { modal, close, notify } = useWorkspace();
  const readyRepos = repos.filter((r) => r.status === 'ready');

  const [adding, setAdding] = useState(false);
  const [addRepoId, setAddRepoId] = useState('');
  const [addName, setAddName] = useState('');
  const [addDir, setAddDir] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDir, setEditDir] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');

  const [suggestionsRepoId, setSuggestionsRepoId] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const suggestionsTicket = useRef(0);

  useEffect(() => {
    setAdding(false);
    setEditingId(null);
    setAddName('');
    setAddDir('');
    setAddError('');
    setEditError('');
    setSuggestions([]);
    setSuggestionsRepoId('');
  }, [projectId]);

  useEffect(() => {
    if (!addRepoId && readyRepos.length > 0) {
      setAddRepoId(readyRepos[0].id);
    } else if (addRepoId && !readyRepos.some((r) => r.id === addRepoId)) {
      setAddRepoId(readyRepos[0]?.id || '');
    }
  }, [addRepoId, readyRepos]);

  const loadDirectorySuggestions = (repoId: string) => {
    if (!repoId) {
      setSuggestions([]);
      setSuggestionsRepoId('');
      return;
    }
    const ticket = ++suggestionsTicket.current;
    setSuggestionsRepoId(repoId);
    setSuggestionsLoading(true);
    void api(`/repos/${encodeURIComponent(repoId)}/tree?recursive=true`)
      .then((res) => {
        if (ticket !== suggestionsTicket.current) return;
        setSuggestions(extractDirectorySuggestions(res));
      })
      .catch(() => {
        if (ticket === suggestionsTicket.current) setSuggestions([]);
      })
      .finally(() => {
        if (ticket === suggestionsTicket.current) setSuggestionsLoading(false);
      });
  };

  useEffect(() => {
    if (adding && addRepoId) {
      loadDirectorySuggestions(addRepoId);
    }
  }, [adding, addRepoId]);

  const sessionCountByScope = new Map<string, number>();
  for (const s of sessions) {
    if (s.scopeId) {
      sessionCountByScope.set(s.scopeId, (sessionCountByScope.get(s.scopeId) || 0) + 1);
    }
  }

  const handleAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addRepoId || !addName.trim() || !addDir.trim() || addBusy) return;
    setAddBusy(true);
    setAddError('');
    try {
      await api(`/workspace/projects/${encodeURIComponent(projectId)}/scopes`, 'POST', {
        repoId: addRepoId,
        name: addName.trim(),
        directory: addDir.trim()
      });
      await onReload();
      notify(`Added subproject "${addName.trim()}"`);
      setAddName('');
      setAddDir('');
      setAdding(false);
    } catch (err) {
      setAddError((err as Error).message);
    } finally {
      setAddBusy(false);
    }
  };

  const startEdit = (sc: WorkspaceScope) => {
    setEditingId(sc.id);
    setEditName(sc.name);
    setEditDir(sc.directory);
    setEditError('');
    if (!sc.auto && sc.repoId) {
      loadDirectorySuggestions(sc.repoId);
    }
  };

  const handleSaveEdit = async (sc: WorkspaceScope) => {
    if (!editName.trim() || editBusy) return;
    if (!sc.auto && !editDir.trim()) {
      setEditError('Subproject directory is required');
      return;
    }
    setEditBusy(true);
    setEditError('');
    try {
      await api(
        `/workspace/projects/${encodeURIComponent(projectId)}/scopes/${encodeURIComponent(sc.id)}`,
        'PATCH',
        {
          name: editName.trim(),
          ...(sc.auto ? {} : { directory: editDir.trim() })
        }
      );
      await onReload();
      notify(`Updated subproject "${editName.trim()}"`);
      setEditingId(null);
    } catch (err) {
      setEditError((err as Error).message);
    } finally {
      setEditBusy(false);
    }
  };

  const handleDeleteScope = (sc: WorkspaceScope, count: number) => {
    modal(
      <Confirm
        title={`Delete subproject "${sc.name}"?`}
        action="Delete subproject"
        danger
        body={
          <div className="stack-xs">
            <p>
              This removes the custom subproject mapping for <code>{sc.directory === '.' ? '/' : sc.directory}</code>.
              Repository files on disk are not deleted.
            </p>
            {count > 0 && (
              <p>
                <strong>{count}</strong> existing chat {count === 1 ? 'session references' : 'sessions reference'} this
                subproject and will require creating a new session for scoped tools.
              </p>
            )}
          </div>
        }
        onConfirm={async () => {
          await api(
            `/workspace/projects/${encodeURIComponent(projectId)}/scopes/${encodeURIComponent(sc.id)}`,
            'DELETE'
          );
          await onReload();
          notify(`Deleted subproject "${sc.name}"`);
        }}
        onClose={close}
      />
    );
  };

  const filteredAddSuggestions = suggestions
    .filter((d) => !addDir.trim() || d.toLowerCase().includes(addDir.trim().toLowerCase()))
    .slice(0, 12);

  return (
    <section id="pw-subprojects-section" className="pw-panel pw-subprojects-panel" aria-label="Subprojects">
      <header className="pw-panel-heading">
        <div>
          <h2>
            <FolderTree size={16} />
            Subprojects
            <span>{scopes.length}</span>
          </h2>
          <p>
            Workspace scopes bind persistent chat sessions and file tools to a repository root or subdirectory.
          </p>
        </div>
        {canEdit && readyRepos.length > 0 && (
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={adding}
            onClick={() => {
              setAdding((v) => !v);
              setAddError('');
            }}
          >
            {adding ? <X size={13} /> : <Plus size={13} />}
            <span>{adding ? 'Close' : 'Add subproject'}</span>
          </button>
        )}
      </header>

      {adding && canEdit && (
        <form className="pw-scope-form" onSubmit={(e) => void handleAddSubmit(e)}>
          <ErrorNote>{addError}</ErrorNote>
          <div className="pw-scope-form-grid">
            <label className="field">
              <span className="field-label">Repository</span>
              <select
                aria-label="Subproject repository"
                value={addRepoId}
                disabled={addBusy}
                onChange={(e) => setAddRepoId(e.target.value)}
              >
                {readyRepos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Subproject name</span>
              <input
                aria-label="Subproject name"
                placeholder="e.g. Web App"
                value={addName}
                disabled={addBusy}
                maxLength={160}
                onChange={(e) => setAddName(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Directory path</span>
              <input
                aria-label="Subproject directory"
                list={`pw-scope-dirs-${projectId}`}
                placeholder="e.g. packages/app"
                value={addDir}
                disabled={addBusy}
                onChange={(e) => setAddDir(e.target.value)}
              />
              <datalist id={`pw-scope-dirs-${projectId}`}>
                {suggestions.map((dir) => (
                  <option key={dir} value={dir} />
                ))}
              </datalist>
            </label>
          </div>

          {(suggestionsLoading || filteredAddSuggestions.length > 0) && (
            <div className="pw-dir-suggestions">
              <span className="pw-dir-suggestions-label">
                {suggestionsLoading && suggestionsRepoId === addRepoId
                  ? 'Loading directory suggestions…'
                  : 'Suggested directories:'}
              </span>
              {filteredAddSuggestions.map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className="pw-suggestion-chip"
                  onClick={() => {
                    setAddDir(dir);
                    if (!addName.trim()) {
                      setAddName(dir.split('/').pop() || dir);
                    }
                  }}
                >
                  <code>{dir}</code>
                </button>
              ))}
            </div>
          )}

          <div className="pw-scope-form-actions">
            <button type="button" className="btn btn-sm" disabled={addBusy} onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={addBusy || !addRepoId || !addName.trim() || !addDir.trim()}
            >
              {addBusy ? <Spinner size={12} /> : <Plus size={13} />}
              <span>Create subproject</span>
            </button>
          </div>
        </form>
      )}

      {error && (
        <div className="pw-error">
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}

      {loading && !scopes.length ? (
        <p className="pw-empty-inline">
          <Spinner /> Loading subprojects…
        </p>
      ) : !scopes.length ? (
        <p className="pw-empty-inline">
          No subprojects mapped yet. Ready repositories automatically map their root directory, and you can add custom subdirectory scopes.
        </p>
      ) : (
        <div className="pw-scope-list">
          {scopes.map((sc) => {
            const repoName = repos.find((r) => r.id === sc.repoId)?.name || 'Repository';
            const count = sessionCountByScope.get(sc.id) || 0;
            const isEditing = editingId === sc.id;
            const dirLabel = sc.directory === '.' ? '/' : sc.directory;

            return (
              <div key={sc.id} className="pw-scope-row">
                {isEditing ? (
                  <div className="pw-scope-edit-box">
                    <ErrorNote>{editError}</ErrorNote>
                    <div className="pw-scope-form-grid">
                      <label className="field">
                        <span className="field-label">Subproject name</span>
                        <input
                          aria-label="Edit subproject name"
                          value={editName}
                          disabled={editBusy}
                          maxLength={160}
                          onChange={(e) => setEditName(e.target.value)}
                        />
                      </label>
                      <label className="field">
                        <span className="field-label">Directory path</span>
                        <input
                          aria-label="Edit subproject directory"
                          list={`pw-edit-dirs-${sc.id}`}
                          value={sc.auto ? '.' : editDir}
                          disabled={editBusy || Boolean(sc.auto)}
                          readOnly={Boolean(sc.auto)}
                          onChange={(e) => setEditDir(e.target.value)}
                        />
                        {!sc.auto && (
                          <datalist id={`pw-edit-dirs-${sc.id}`}>
                            {suggestions.map((dir) => (
                              <option key={dir} value={dir} />
                            ))}
                          </datalist>
                        )}
                      </label>
                    </div>
                    <p className="pw-scope-edit-hint">
                      {sc.auto
                        ? 'Default repository root (/) directory cannot be changed; you can rename this subproject.'
                        : 'Changing the directory rotates this subproject revision; existing chat sessions mapped to it will require starting a new session.'}
                    </p>
                    <div className="pw-scope-form-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={editBusy}
                        onClick={() => setEditingId(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={editBusy || !editName.trim() || (!sc.auto && !editDir.trim())}
                        onClick={() => void handleSaveEdit(sc)}
                      >
                        {editBusy ? <Spinner size={12} /> : <Check size={12} />}
                        <span>Save changes</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="pw-scope-info">
                      <div className="pw-scope-title-line">
                        <strong>{sc.name}</strong>
                        <span className={cx('tag', !sc.auto && 'tag-accent')}>
                          {sc.auto ? 'Default' : 'Custom'}
                        </span>
                      </div>
                      <div className="pw-scope-meta-line">
                        <span>{repoName}</span>
                        <span>·</span>
                        <code>{dirLabel}</code>
                        <span>·</span>
                        <span>
                          {count} chat {count === 1 ? 'session' : 'sessions'}
                        </span>
                      </div>
                    </div>
                    <div className="pw-scope-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onOpenChat(sc.id)}
                      >
                        <MessageSquare size={12} />
                        <span>Open chat</span>
                      </button>
                      {canEdit && (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-label={`Edit ${sc.name}`}
                            onClick={() => startEdit(sc)}
                          >
                            <Pencil size={12} />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            className={cx('btn btn-sm', !sc.auto && 'btn-danger')}
                            aria-label={`Delete ${sc.name}`}
                            disabled={Boolean(sc.auto)}
                            title={
                              sc.auto
                                ? 'Default repository root subprojects are protected and cannot be deleted'
                                : `Delete subproject ${sc.name}`
                            }
                            onClick={() => {
                              if (!sc.auto) handleDeleteScope(sc, count);
                            }}
                          >
                            <Trash2 size={12} />
                            <span>Delete</span>
                          </button>
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
