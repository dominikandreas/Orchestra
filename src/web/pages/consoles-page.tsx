import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Clock,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitPullRequest,
  Globe,
  Layers,
  Plus,
  RotateCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
  WifiOff
} from 'lucide-react';
import {
  ago,
  api,
  cx,
  formatLifetime,
  namedPreviewTarget,
  onInvalidate,
  realProjectId,
  short,
  shortDigest,
  type Item
} from '../lib';
import {
  Confirm,
  Dot,
  Empty,
  ErrorNote,
  PageHeader,
  Spinner,
  Status,
  Tabs,
  useWorkspace
} from '../ui';
import { DiffBlock } from '../session-view-blocks';
import { TerminalView } from '../terminal-view';
import {
  ConfigureConsoleModal,
  CreateChangeFromConsoleModal,
  NewConsoleModal
} from './modals-console';

const DIFF_PAGE_LIMIT = 100;

export function ConsolesPage({ consoleId }: { consoleId?: string | null }) {
  const { canEdit } = useWorkspace();

  if (!canEdit) {
    return (
      <div className="page-body stack-md">
        <PageHeader
          title="Consoles"
          subtitle="Interactive sandbox shells, previews, and working-tree diff workflows."
        />
        <section className="card padded">
          <Empty icon={ShieldAlert} title="Operator permissions required">
            <p>
              Viewer accounts cannot inspect or launch interactive consoles. Ask an owner or
              operator for project write access.
            </p>
          </Empty>
        </section>
      </div>
    );
  }

  if (consoleId) {
    return <ConsoleDetail key={consoleId} consoleId={consoleId} />;
  }

  return <ConsolesList />;
}

function ConsolesList() {
  const { state, project, isAdmin, modal, close, run, refresh, notify, go } = useWorkspace();
  const [tab, setTab] = useState<'all' | 'active' | 'stopped'>('all');
  const [query, setQuery] = useState('');

  const filterProject = realProjectId(project);
  const consoles = (state.consoles || []).filter(
    (c: Item) => !filterProject || c.projectId === filterProject
  );
  const findRepo = (id: string) => (state.repos || []).find((r: Item) => r.id === id);
  const hasReadyRepo = (state.repos || []).some((r: Item) => r.status === 'ready');

  const isActive = (c: Item) => ['running', 'starting'].includes(c.status);

  const filtered = consoles.filter((c: Item) => {
    if (tab === 'active' && !isActive(c)) return false;
    if (tab === 'stopped' && isActive(c)) return false;
    if (query.trim()) {
      const q = query.toLowerCase().trim();
      const repo = findRepo(c.repoId);
      const previewTarget = namedPreviewTarget(c.previewSubdomain, state.previewOrigin);
      const hay = [
        repo?.name,
        c.customName,
        c.previewSubdomain,
        previewTarget?.host,
        previewTarget?.url,
        c.branch,
        c.sha,
        c.image,
        c.status,
        c.error,
        c.id
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const allActive = consoles.filter(isActive);
  const allStopped = consoles.filter((c: Item) => !isActive(c));
  const activeFiltered = filtered.filter(isActive);
  const stoppedFiltered = filtered.filter((c: Item) => !isActive(c));

  function renderConsoleRow(c: Item) {
    const repo = findRepo(c.repoId);
    const branch = c.branch || repo?.base || 'main';
    const running = c.status === 'running';
    const active = isActive(c);
    const offline = c.networkMode === 'none';
    const previewTarget = namedPreviewTarget(c.previewSubdomain, state.previewOrigin);

    return (
      <div key={c.id} className="row-item-static">
        <Terminal size={15} className={active ? 'tone-ok-text' : 'muted-meta'} />
        <div className="row-main">
          <div className="row-title-line">
            <button
              type="button"
              className="console-row-title-btn"
              onClick={() => go('consoles', c.id)}
            >
              <strong>{c.customName || repo?.name || 'Console'}</strong>
            </button>
            {c.customName && repo?.name && <span className="muted-meta">({repo.name})</span>}
            <code className="branch-pill">
              <GitBranch size={11} />
              {branch}
            </code>
            {c.sha && <code className="muted-meta">{short(c.sha)}</code>}
            {previewTarget && (
              <span className="tag tag-accent" title={previewTarget.url || previewTarget.host}>
                <Globe size={11} />
                <code>{previewTarget.host}</code>
              </span>
            )}
            {c.image && (
              <span className="tag" title={c.imageId || c.image}>
                {c.image}
                {c.imageId ? ` · ${shortDigest(c.imageId)}` : ''}
              </span>
            )}
            <span className="tag">
              {offline ? <WifiOff size={11} /> : <Globe size={11} />}
              {offline ? 'offline' : 'bridge'}
            </span>
            {typeof c.port === 'number' && c.port > 0 ? (
              <span className="tag">:{c.port}</span>
            ) : typeof c.publishPort === 'number' && c.publishPort > 0 ? (
              <span className="tag muted-meta">:{c.publishPort}</span>
            ) : null}
            <span className="tag" title="Auto-stop idle lifetime">
              <Clock size={11} />
              {formatLifetime(c.lifetimeMinutes, 60)}
            </span>
          </div>
          <small>
            {c.error ? (
              <span style={{ color: 'var(--bad)' }}>{c.error}</span>
            ) : active ? (
              `Started ${ago(c.created)} · Last activity ${ago(c.lastUsed || c.updated || c.created)}`
            ) : (
              `Stopped · Created ${ago(c.created)}`
            )}
          </small>
        </div>

        <Status value={c.status} live={active} />

        <div className="toolbar-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => go('consoles', c.id)}
          >
            <span>Open</span>
            <ArrowRight size={12} />
          </button>
          {running && typeof c.port === 'number' && c.port > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() =>
                void run(async () => {
                  const x = await api(`/consoles/${encodeURIComponent(c.id)}/preview-link`, 'POST', {});
                  window.open(x.url, '_blank', 'noopener,noreferrer');
                })
              }
            >
              <span>Open preview</span>
              <ExternalLink size={12} />
            </button>
          )}
          {['running', 'failed', 'stopped'].includes(c.status) && (
            <button
              type="button"
              className="icon-btn"
              title="Restart console"
              onClick={() =>
                void run(
                  () => api(`/consoles/${encodeURIComponent(c.id)}/restart`, 'POST', {}),
                  'Restarting console'
                )
              }
            >
              <RotateCw size={14} />
            </button>
          )}
          {running && (
            <button
              type="button"
              className="icon-btn"
              title="Stop console"
              onClick={() =>
                void run(
                  () => api(`/consoles/${encodeURIComponent(c.id)}/stop`, 'POST', {}),
                  'Console stopped'
                )
              }
            >
              <Square size={14} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="Delete console"
            onClick={() =>
              modal(
                <Confirm
                  title="Delete console"
                  body={`Permanently delete console "${c.customName || repo?.name || 'Console'}" (${branch}) and discard its worktree?`}
                  danger
                  action="Delete"
                  onConfirm={async () => {
                    await api(`/consoles/${encodeURIComponent(c.id)}`, 'DELETE');
                    await refresh();
                    notify('Console deleted');
                  }}
                  onClose={close}
                />
              )
            }
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="page-body stack-md">
      <PageHeader
        title="Consoles"
        subtitle="Ephemeral interactive sandbox shells pinned to a repository, change request, or task run."
        actions={
          <div className="toolbar-row" style={{ gap: '0.5rem', marginBottom: 0 }}>
            {allStopped.length > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  modal(
                    <Confirm
                      title="Clear stopped consoles"
                      body={`Permanently remove ${allStopped.length} stopped or failed console${allStopped.length > 1 ? 's' : ''} and their detached worktrees?`}
                      danger
                      action="Clear stopped"
                      onConfirm={async () => {
                        if (filterProject || isAdmin) {
                          await api('/consoles/cleanup', 'POST', {
                            projectId: filterProject || undefined
                          });
                        } else {
                          const projectIds = [
                            ...new Set(allStopped.map((c: Item) => c.projectId).filter(Boolean))
                          ];
                          for (const pid of projectIds) {
                            await api('/consoles/cleanup', 'POST', { projectId: pid });
                          }
                        }
                        await refresh();
                        notify('Stopped consoles cleared');
                      }}
                      onClose={close}
                    />
                  )
                }
              >
                <Trash2 size={13} />
                <span>Clear stopped ({allStopped.length})</span>
              </button>
            )}
            {hasReadyRepo && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => modal(<NewConsoleModal onClose={close} />)}
              >
                <Plus size={14} />
                <span>New console</span>
              </button>
            )}
          </div>
        }
      >
        <div className="section-bar" style={{ flexWrap: 'wrap', gap: '0.75rem', marginTop: '0.5rem' }}>
          <Tabs
            value={tab}
            onChange={(v) => setTab(v as any)}
            tabs={[
              { id: 'all', label: 'All', count: consoles.length },
              { id: 'active', label: 'Active', count: allActive.length },
              { id: 'stopped', label: 'Stopped', count: allStopped.length }
            ]}
          />
          <div className="search-box">
            <Search size={14} />
            <input
              placeholder="Filter consoles…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
      </PageHeader>

      {!consoles.length ? (
        <section className="card">
          <Empty icon={Terminal} title="No consoles">
            <p>
              Launch an interactive sandbox shell from here or from any repository, change request,
              or task run.
            </p>
            {hasReadyRepo && (
              <div style={{ marginTop: '0.75rem' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => modal(<NewConsoleModal onClose={close} />)}
                >
                  <Plus size={14} />
                  <span>New console</span>
                </button>
              </div>
            )}
          </Empty>
        </section>
      ) : !filtered.length ? (
        <section className="card">
          <Empty icon={Search} title="No matching consoles">
            No consoles match your filter. Try adjusting your search query or tab.
          </Empty>
        </section>
      ) : tab === 'all' ? (
        <div className="stack-md">
          {activeFiltered.length > 0 && (
            <section className="card">
              <div className="section-bar" style={{ padding: '0.75rem 1rem 0.25rem' }}>
                <span className="section-title">
                  <Dot status="running" />
                  Active consoles ({activeFiltered.length})
                </span>
              </div>
              <div className="list-divide">{activeFiltered.map(renderConsoleRow)}</div>
            </section>
          )}
          {stoppedFiltered.length > 0 && (
            <section className="card">
              <div className="section-bar" style={{ padding: '0.75rem 1rem 0.25rem' }}>
                <span className="section-title">
                  Stopped consoles ({stoppedFiltered.length})
                </span>
              </div>
              <div className="list-divide">{stoppedFiltered.map(renderConsoleRow)}</div>
            </section>
          )}
        </div>
      ) : (
        <section className="card">
          <div className="list-divide">{filtered.map(renderConsoleRow)}</div>
        </section>
      )}
    </div>
  );
}

function ConsoleDetail({ consoleId }: { consoleId: string }) {
  const { state, go, modal, close, run, refresh, notify } = useWorkspace();
  const [item, setItem] = useState<Item | null>(null);
  const [tab, setTab] = useState<'terminal' | 'changes'>('terminal');
  const [error, setError] = useState('');
  const [terminalGen, setTerminalGen] = useState(0);

  // Working-tree diff state
  const [diffData, setDiffData] = useState<Item | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [diffOffset, setDiffOffset] = useState(0);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [selectedPath, setSelectedPath] = useState('');
  const [fileDiff, setFileDiff] = useState<Item | null>(null);
  const [fileDiffError, setFileDiffError] = useState('');
  const [loadingFileDiff, setLoadingFileDiff] = useState(false);
  const [diffRefreshSeq, setDiffRefreshSeq] = useState(0);

  const loadGeneration = useRef(0);
  const diffGeneration = useRef(0);
  const fileGeneration = useRef(0);

  const load = useCallback(async () => {
    const req = ++loadGeneration.current;
    try {
      const data = await api(`/consoles/${encodeURIComponent(consoleId)}`);
      if (req === loadGeneration.current) {
        setItem(data);
        setError('');
      }
    } catch (e) {
      if (req === loadGeneration.current) {
        setError((e as Error).message || 'Failed to load console');
      }
    }
  }, [consoleId]);

  useEffect(() => {
    setItem(null);
    setError('');
    setDiffData(null);
    setSelectedPath('');
    setFileDiff(null);
    setFileDiffError('');
    setDiffOffset(0);
    setDiffRefreshSeq(0);
    setTerminalGen(0);
    setTab('terminal');
    void load();
    const off = onInvalidate(['consoles', 'changes', 'jobs'], () => {
      void load();
    });
    const genRef = loadGeneration;
    return () => {
      ++genRef.current;
      off();
    };
  }, [consoleId, load]);

  const loadDiff = useCallback(async () => {
    const req = ++diffGeneration.current;
    setLoadingDiff(true);
    setDiffError('');
    try {
      const d = await api(
        `/consoles/${encodeURIComponent(consoleId)}/files?includeHidden=${includeHidden ? 'true' : 'false'}&offset=${diffOffset}&limit=${DIFF_PAGE_LIMIT}`
      );
      if (req !== diffGeneration.current) return;
      if (diffOffset > 0 && !(d?.files?.length) && (d?.counts?.matching ?? 0) > 0) {
        setDiffOffset(0);
        return;
      }
      setDiffData(d);
      setSelectedPath((prev) => {
        const files = d?.files || [];
        if (prev && files.some((f: Item) => f.path === prev)) return prev;
        return files[0]?.path || '';
      });
      setDiffRefreshSeq((n) => n + 1);
    } catch (e) {
      if (req === diffGeneration.current) {
        setDiffData(null);
        setDiffError((e as Error).message || 'Failed to load working-tree diff');
      }
    } finally {
      if (req === diffGeneration.current) {
        setLoadingDiff(false);
      }
    }
  }, [consoleId, includeHidden, diffOffset]);

  useEffect(() => {
    if (tab !== 'changes') return;
    void loadDiff();
    const genRef = diffGeneration;
    return () => {
      ++genRef.current;
    };
  }, [tab, loadDiff, item?.sha, item?.status]);

  useEffect(() => {
    if (tab !== 'changes' || !selectedPath || diffRefreshSeq === 0) {
      setFileDiff(null);
      setFileDiffError('');
      return;
    }
    const req = ++fileGeneration.current;
    setLoadingFileDiff(true);
    setFileDiffError('');
    void api(
      `/consoles/${encodeURIComponent(consoleId)}/file?path=${encodeURIComponent(selectedPath)}&includeHidden=${includeHidden ? 'true' : 'false'}`
    )
      .then((res) => {
        if (req === fileGeneration.current) setFileDiff(res);
      })
      .catch((e) => {
        if (req === fileGeneration.current) {
          setFileDiff(null);
          setFileDiffError((e as Error).message || 'Failed to load file diff');
        }
      })
      .finally(() => {
        if (req === fileGeneration.current) setLoadingFileDiff(false);
      });
    const genRef = fileGeneration;
    return () => {
      ++genRef.current;
    };
  }, [consoleId, tab, selectedPath, includeHidden, diffRefreshSeq]);

  if (error && !item) {
    return (
      <div className="page-body stack-md">
        <div>
          <button type="button" className="btn btn-sm" onClick={() => go('consoles')}>
            <ArrowLeft size={14} />
            <span>Consoles</span>
          </button>
        </div>
        <ErrorNote>{error}</ErrorNote>
      </div>
    );
  }

  if (!item) {
    return (
      <div className="page-loading">
        <Spinner size={18} />
        <span>Loading console…</span>
      </div>
    );
  }

  const repo = (state.repos || []).find((r: Item) => r.id === item.repoId);
  const linkedChange = item.changeId
    ? (state.changes || []).find((c: Item) => c.id === item.changeId)
    : undefined;
  const linkedJob = item.jobId
    ? (state.jobs || []).find((j: Item) => j.id === item.jobId)
    : undefined;
  const createdChange = item.lastCreatedChangeId
    ? (state.changes || []).find((c: Item) => c.id === item.lastCreatedChangeId)
    : undefined;

  const isRunning = item.status === 'running';
  const isActive = ['running', 'starting'].includes(item.status);
  const offline = item.networkMode === 'none';
  const previewTarget = namedPreviewTarget(item.previewSubdomain, state.previewOrigin);

  return (
    <div className="session-page">
      <header className="session-header">
        <div className="session-header-top">
          <div className="session-breadcrumb">
            <button type="button" className="crumb-btn" onClick={() => go('consoles')}>
              <ArrowLeft size={13} />
              <span>Consoles</span>
            </button>
            <span className="crumb-sep">/</span>
            <span className="crumb-repo">{repo?.name || 'Repository'}</span>
            <code className="branch-pill">
              <GitBranch size={11} />
              {item.branch || repo?.base || 'main'}
            </code>
            {item.sha && <code className="muted-meta">{short(item.sha)}</code>}
            <Status value={item.status} live={isActive} />
          </div>

          <div className="session-actions">
            {isRunning && typeof item.port === 'number' && item.port > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() =>
                  void run(async () => {
                    const x = await api(
                      `/consoles/${encodeURIComponent(item.id)}/preview-link`,
                      'POST',
                      {}
                    );
                    window.open(x.url, '_blank', 'noopener,noreferrer');
                  })
                }
              >
                <ExternalLink size={13} />
                <span>Open preview</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                modal(
                  <ConfigureConsoleModal
                    consoleItem={item}
                    onSaved={async (updated) => {
                      setItem(updated);
                      await load();
                    }}
                    onClose={close}
                  />
                )
              }
            >
              <SlidersHorizontal size={13} />
              <span>Configure</span>
            </button>
            {['running', 'failed', 'stopped'].includes(item.status) && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void run(async () => {
                    const res = await api(
                      `/consoles/${encodeURIComponent(item.id)}/restart`,
                      'POST',
                      {}
                    );
                    if (res?.console) setItem(res.console);
                    else await load();
                    setTerminalGen((g) => g + 1);
                  }, 'Console restarted')
                }
              >
                <RotateCw size={13} />
                <span>Restart</span>
              </button>
            )}
            {isRunning && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void run(async () => {
                    const updated = await api(
                      `/consoles/${encodeURIComponent(item.id)}/stop`,
                      'POST',
                      {}
                    );
                    if (updated?.id) setItem(updated);
                    else await load();
                  }, 'Console stopped')
                }
              >
                <Square size={12} />
                <span>Stop</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              title="Delete console"
              onClick={() =>
                modal(
                  <Confirm
                    title="Delete console"
                    body={`Permanently delete console "${item.customName || repo?.name || 'Console'}" and remove its worktree?`}
                    danger
                    action="Delete"
                    onConfirm={async () => {
                      await api(`/consoles/${encodeURIComponent(item.id)}`, 'DELETE');
                      await refresh();
                      notify('Console deleted');
                      go('consoles');
                    }}
                    onClose={close}
                  />
                )
              }
            >
              <Trash2 size={14} />
            </button>
          </div>
        </div>

        <div className="session-title-bar">
          <h1 className="session-title" style={{ cursor: 'default' }}>
            {item.customName || repo?.name || 'Console'}
          </h1>
          <div className="console-meta-strip">
            {previewTarget && (
              <span className="tag tag-accent" title={previewTarget.url || previewTarget.host}>
                <Globe size={11} />
                <code>{previewTarget.host}</code>
              </span>
            )}
            {item.image && (
              <span className="tag" title={item.imageId || item.image}>
                Image: <code>{item.image}</code>
              </span>
            )}
            {item.imageId && (
              <span className="tag" title={item.imageId}>
                Digest: <code>{item.imageId}</code>
              </span>
            )}
            <span className="tag">
              {offline ? <WifiOff size={11} /> : <Globe size={11} />}
              {offline ? 'offline' : 'bridge'}
            </span>
            <span className="tag">
              Port:{' '}
              {typeof item.port === 'number' && item.port > 0
                ? `:${item.port}`
                : typeof item.publishPort === 'number' && item.publishPort > 0
                  ? `:${item.publishPort} (stopped)`
                  : 'none'}
            </span>
            <span className="tag">
              <Clock size={11} />
              {formatLifetime(item.lifetimeMinutes, 60)}
            </span>
            {item.changeId && (
              <button
                type="button"
                className="lineage-chip"
                onClick={() => go('changes', item.changeId)}
              >
                <GitPullRequest size={11} />
                <span>Change: {linkedChange?.title || short(item.changeId)}</span>
              </button>
            )}
            {item.jobId && (
              <button
                type="button"
                className="lineage-chip"
                onClick={() => go('sessions', item.jobId)}
              >
                <Layers size={11} />
                <span>Task: {linkedJob?.title || short(item.jobId)}</span>
              </button>
            )}
            {item.lastCreatedChangeId && (
              <button
                type="button"
                className="lineage-chip"
                onClick={() => go('changes', item.lastCreatedChangeId)}
              >
                <GitPullRequest size={11} />
                <span>Created CR: {createdChange?.title || short(item.lastCreatedChangeId)}</span>
              </button>
            )}
          </div>
        </div>

        <ErrorNote>{error}</ErrorNote>

        {item.error && (
          <div className="note note-bad">
            <span>{item.error}</span>
          </div>
        )}

        <Tabs
          value={tab}
          onChange={(v) => setTab(v as 'terminal' | 'changes')}
          tabs={[
            { id: 'terminal', label: 'Terminal' },
            {
              id: 'changes',
              label: 'Changes',
              count: diffData?.counts?.total || undefined
            }
          ]}
        />
      </header>

      {tab === 'terminal' ? (
        <div className="console-detail-pane">
          {isRunning ? (
            <TerminalView
              key={`${item.id}:${terminalGen}`}
              targetKind="console"
              targetId={item.id}
              targetStatus={item.status}
              onExit={() => void load()}
            />
          ) : (
            <div className="page-body">
              <section className="card padded stack-sm">
                <Empty
                  icon={Terminal}
                  title={
                    item.status === 'starting'
                      ? 'Console is starting…'
                      : item.status === 'failed'
                        ? 'Console failed to start'
                        : 'Console is stopped'
                  }
                >
                  <p>
                    {item.status === 'starting'
                      ? 'Waiting for container startup to finish before attaching a shell.'
                      : item.error ||
                        'Restart the console container to attach a shell, or inspect working-tree changes below.'}
                  </p>
                  <div className="toolbar-actions" style={{ marginTop: 8, justifyContent: 'center' }}>
                    {['stopped', 'failed'].includes(item.status) && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() =>
                          void run(async () => {
                            const res = await api(
                              `/consoles/${encodeURIComponent(item.id)}/restart`,
                              'POST',
                              {}
                            );
                            if (res?.console) setItem(res.console);
                            else await load();
                            setTerminalGen((g) => g + 1);
                          }, 'Console restarted')
                        }
                      >
                        <RotateCw size={13} />
                        <span>Restart console</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setTab('changes')}
                    >
                      <GitPullRequest size={13} />
                      <span>Inspect changes</span>
                    </button>
                  </div>
                </Empty>
              </section>
            </div>
          )}
        </div>
      ) : (
        <div className="session-tab-pane page-body">
          <div className="toolbar-row">
            <div className="diff-summary-meta">
              <GitBranch size={14} />
              <code>{short(diffData?.baseSha || item.sha) || 'base'}</code>
              <ArrowRight size={13} />
              <code>{short(diffData?.headSha || item.sha) || 'worktree'}</code>
              {diffData?.counts && (
                <span className="muted-meta">
                  {diffData.counts.total} changed {diffData.counts.total === 1 ? 'file' : 'files'}
                  {diffData.untracked?.length ? ` · ${diffData.untracked.length} untracked` : ''}
                </span>
              )}
            </div>
            <div className="toolbar-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void loadDiff()}
                disabled={loadingDiff}
              >
                {loadingDiff && <Spinner size={12} />}
                <span>Refresh diff</span>
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() =>
                  modal(<CreateChangeFromConsoleModal consoleItem={item} onClose={close} />)
                }
              >
                <GitPullRequest size={13} />
                <span>Create change request</span>
              </button>
            </div>
          </div>

          <ErrorNote>{diffError}</ErrorNote>

          <div className="toolbar" style={{ padding: '0 0 8px', justifyContent: 'space-between' }}>
            <label
              className="muted-meta"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <input
                type="checkbox"
                checked={includeHidden}
                onChange={(e) => {
                  setIncludeHidden(e.target.checked);
                  setDiffOffset(0);
                }}
              />
              <span>
                Show dependency / generated files
                {diffData?.counts?.hidden ? ` (${diffData.counts.hidden})` : ''}
              </span>
            </label>
            {(diffOffset > 0 || diffData?.hasMore) && (
              <div className="toolbar-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={diffOffset === 0 || loadingDiff}
                  onClick={() => setDiffOffset((o) => Math.max(0, o - DIFF_PAGE_LIMIT))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!diffData?.hasMore || loadingDiff}
                  onClick={() => setDiffOffset((o) => o + DIFF_PAGE_LIMIT)}
                >
                  Next
                </button>
              </div>
            )}
          </div>

          {diffData?.files?.length ? (
            <div className="diff-file-strip">
              {diffData.files.map((f: Item) => (
                <button
                  type="button"
                  key={f.path}
                  className={cx('diff-file-chip', selectedPath === f.path && 'selected')}
                  onClick={() => setSelectedPath(f.path)}
                  style={{ cursor: 'pointer' }}
                >
                  <FileCode2 size={12} />
                  <span>{f.path}</span>
                  {(f.additions > 0 || f.deletions > 0) && (
                    <small>
                      {f.additions > 0 && <span className="tone-ok-text">+{f.additions}</span>}
                      {f.deletions > 0 && <span className="tone-bad-text"> -{f.deletions}</span>}
                    </small>
                  )}
                  {f.status === '?' && <small className="muted-meta">untracked</small>}
                </button>
              ))}
            </div>
          ) : null}

          <div className="card">
            {loadingDiff && !diffData ? (
              <div className="padded">
                <Spinner size={14} /> <span>Loading changed files…</span>
              </div>
            ) : loadingFileDiff ? (
              <div className="padded">
                <Spinner size={14} /> <span>Loading file diff…</span>
              </div>
            ) : fileDiffError ? (
              <div className="padded">
                <ErrorNote>{fileDiffError}</ErrorNote>
              </div>
            ) : fileDiff?.tooLarge ? (
              <div className="padded muted">File exceeds preview size limit; no text downloaded.</div>
            ) : fileDiff?.file?.binary ? (
              <div className="padded muted">Binary file; no text diff available.</div>
            ) : !diffData?.files?.length ? (
              <div className="padded muted">
                {diffData?.counts?.hidden && !includeHidden
                  ? 'Only dependency or generated files changed. Enable the toggle above to inspect them.'
                  : 'No working-tree changes in this console yet.'}
              </div>
            ) : (
              <DiffBlock diff={fileDiff?.patch} />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
