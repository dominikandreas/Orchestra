import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderGit2,
  GitBranch,
  Layers,
  PackageCheck,
  Play,
  Rocket,
  RotateCcw,
  RotateCw,
  Server,
  Sparkles,
  Terminal,
  Zap
} from 'lucide-react';
import { api as defaultApi, ago, cx, onInvalidate, short, type Item } from '../lib';
import { Confirm, CopyButton, Empty, ErrorNote, Segmented, Spinner, Status, Switch, useWorkspace } from '../ui';
import { startRestartWatch } from '../workspace/restart-watch';

type ApiFn = (path: string, method?: string, data?: any) => Promise<any>;

function SourceNodeCard({
  title,
  role,
  icon: Icon,
  source,
  managedSha,
  extraFooter
}: {
  title: string;
  role: string;
  icon: React.ComponentType<{ size?: number }>;
  source: Item | null | undefined;
  managedSha?: string;
  extraFooter?: React.ReactNode;
}) {
  const unavailable = !source || Boolean(source.error);
  const dirtyText = typeof source?.dirty === 'string' ? source.dirty.trim() : '';
  const isDirty = Boolean(dirtyText);
  const diverged = Array.isArray(source?.diverged)
    ? source.diverged.length > 0
    : Boolean(source?.diverged);
  const inSync = Boolean(managedSha && source?.sha && source.sha === managedSha);
  const behind = Boolean(managedSha && source?.sha && source.sha !== managedSha);

  return (
    <div
      className={cx(
        'sys-source-node',
        !unavailable && !isDirty && !diverged && (inSync || !managedSha) && 'synced',
        (unavailable || isDirty || diverged || behind) && 'warn'
      )}
    >
      <div className="sys-source-node-top">
        <div>
          <div className="sys-source-title">
            <Icon size={14} />
            <span>{title}</span>
          </div>
          <div className="sys-source-role">{role}</div>
        </div>

        <div className="sys-source-badges">
          {unavailable ? (
            <span className="status tone-bad">Unavailable</span>
          ) : (
            <>
              {managedSha && (
                <span className={cx('status', inSync ? 'tone-ok' : 'tone-warn')}>
                  {inSync ? 'In sync' : 'Behind managed'}
                </span>
              )}
              {diverged && <span className="status tone-warn">Diverged</span>}
              {source.dirty !== undefined && (
                <span className={cx('status', isDirty ? 'tone-warn' : 'tone-ok')}>
                  {isDirty ? 'Dirty' : 'Clean'}
                </span>
              )}
            </>
          )}
        </div>
      </div>

      {source?.sha ? (
        <div className="sys-sha-row">
          <span className="sys-sha-pill" title={source.sha}>
            <GitBranch size={11} />
            <code>{short(source.sha)}</code>
          </span>
          <CopyButton text={source.sha} label="Copy SHA" />
        </div>
      ) : (
        <div className="muted-meta">{source?.error || 'Not initialized'}</div>
      )}

      {source?.path && (
        <div className="sys-source-path" title={source.path}>
          {source.path}
        </div>
      )}

      {isDirty && (
        <details className="sys-dirty-details">
          <summary>View uncommitted local files</summary>
          <pre>{dirtyText}</pre>
        </details>
      )}

      {extraFooter && <div className="sys-source-actions">{extraFooter}</div>}
    </div>
  );
}

function ReleaseCard({
  release,
  runningSha,
  selectedId,
  selectedSha,
  changeTitle,
  logState,
  busy,
  onOpenChange,
  onLoadLog,
  onRequestActivate
}: {
  release: Item;
  runningSha?: string;
  selectedId?: string;
  selectedSha?: string;
  changeTitle?: string;
  logState?: { loading?: boolean; log?: string; error?: string };
  busy: boolean;
  onOpenChange?: (changeId: string) => void;
  onLoadLog: (id: string) => void;
  onRequestActivate: (release: Item) => void;
}) {
  const [logOpen, setLogOpen] = useState(false);
  const isRunning = Boolean(runningSha && release.sha === runningSha);
  const isSelected = Boolean(
    (selectedId && release.id === selectedId) ||
      (!selectedId && selectedSha && release.sha === selectedSha)
  );
  const logText = release.log !== undefined ? release.log : logState?.log;

  const toggleLog = () => {
    const next = !logOpen;
    setLogOpen(next);
    if (next && (release.hasLog || release.log) && logText === undefined) {
      onLoadLog(release.id);
    }
  };

  return (
    <article
      className={cx(
        'sys-release-card',
        isRunning && 'is-running',
        release.status === 'ready' && 'is-ready',
        release.status === 'failed' && 'is-failed'
      )}
    >
      <div className="sys-release-main">
        <div className="sys-release-info">
          <div className="sys-release-title-row">
            <Status value={release.status} live={release.status === 'building'} />
            <span className="sys-sha-pill" title={release.sha}>
              <code>{short(release.sha)}</code>
            </span>
            {release.changeId && onOpenChange ? (
              <button
                type="button"
                className="sys-link-btn"
                onClick={() => onOpenChange(release.changeId)}
              >
                {changeTitle || `Change ${short(release.changeId)}`}
              </button>
            ) : (
              <strong>{changeTitle || (release.source === 'github-release' ? `GitHub Release ${release.tag || release.version || ''}`.trim() : 'Managed main snapshot')}</strong>
            )}
            {isRunning && <span className="status tone-ok">Running</span>}
            {isSelected && !isRunning && <span className="status tone-warn">Selected next boot</span>}
            {release.health === 'passed' && <span className="tag">Health probe passed</span>}
            {release.pruned && <span className="tag">Worktree pruned</span>}
          </div>

          <div className="sys-release-sub">
            <span>
              <Clock size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              {ago(release.verifiedAt || release.created) || 'just now'}
            </span>
            {release.artifactDigest && (
              <span title={`Artifact SHA-256: ${release.artifactDigest}`}>
                <PackageCheck size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                Digest <code>{release.artifactDigest.slice(0, 10)}</code>
              </span>
            )}
            <CopyButton text={release.sha} label="Copy SHA" />
          </div>

          {release.status === 'building' && (
            <div className="muted-meta" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
              <Spinner size={12} />
              <span>{release.source === 'github-release' ? 'Downloading, verifying & checking GitHub Release…' : 'Building & testing in isolated Docker container…'}</span>
            </div>
          )}

          {release.error && (
            <div className="tone-bad-text" style={{ fontSize: 12, marginTop: 2 }}>
              {release.error}
            </div>
          )}
        </div>

        <div className="sys-release-actions">
          {release.status === 'ready' && !release.pruned && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => onRequestActivate(release)}
            >
              <Rocket size={13} />
              <span>Approve activation</span>
            </button>
          )}
          {release.status === 'ready' && release.pruned && (
            <span className="muted-meta" style={{ fontSize: 11.5 }}>Worktree pruned — rebuild to activate</span>
          )}
          {(release.hasLog || release.log || release.error) && (
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={logOpen}
              onClick={toggleLog}
            >
              <Terminal size={13} />
              <span>{logOpen ? 'Hide output' : 'Build output'}</span>
              {logOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          )}
        </div>
      </div>

      {logOpen && (
        <div className="sys-release-log-wrap">
          <div className="sys-release-log-bar">
            <span>{release.source === 'github-release' ? 'Release verification & health probe output' : 'Docker build, test suite & health probe output'}</span>
            {logText && <CopyButton text={logText} label="Copy log" />}
          </div>
          <pre className="terminal">
            {logState?.loading
              ? 'Loading build output…'
              : logState?.error || logText || release.error || 'No log output recorded.'}
          </pre>
        </div>
      )}
    </article>
  );
}

export function SelfReleaseStatus({
  apiFn = defaultApi,
  data: externalData,
  automation: externalAutomation,
  onReload,
  onTriggerReload,
  reloading
}: {
  apiFn?: ApiFn;
  data?: Item;
  automation?: Item;
  onReload?: () => Promise<void>;
  onTriggerReload?: () => void;
  reloading?: boolean;
}) {
  const { state, go, modal, close, notify, refresh } = useWorkspace();
  const [ownData, setOwnData] = useState<Item>({ deployments: [] });
  const [ownAutomation, setOwnAutomation] = useState<Item>({ settings: {}, runs: [] });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectedMerge, setSelectedMerge] = useState('');
  const [releaseFilter, setReleaseFilter] = useState<'all' | 'ready' | 'failed'>('all');
  const [showAllReleases, setShowAllReleases] = useState(false);
  const [showAllRuns, setShowAllRuns] = useState(false);
  const [logs, setLogs] = useState<Record<string, { loading?: boolean; log?: string; error?: string }>>({});
  const logStatusRef = useRef<Record<string, 'loading' | 'loaded'>>({});
  const stopRestartWatchRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      stopRestartWatchRef.current?.();
      stopRestartWatchRef.current = null;
    };
  }, []);

  const controlled = externalData !== undefined && externalAutomation !== undefined;
  const data = controlled ? externalData! : ownData;
  const automation = controlled ? externalAutomation! : ownAutomation;

  const load = useCallback(async () => {
    if (controlled && onReload) {
      await onReload();
      return;
    }
    try {
      const [summary, auto] = await Promise.all([
        apiFn('/self?view=summary'),
        apiFn('/self/automation')
      ]);
      setOwnData(summary);
      setOwnAutomation(auto);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [apiFn, controlled, onReload]);

  const hasLiveActivity =
    (data.deployments || []).some((d: Item) => d.status === 'building') ||
    (automation.runs || []).some((r: Item) => ['queued', 'syncing', 'building'].includes(r.status));

  useEffect(() => {
    if (controlled) return;
    void load();
    const off = onInvalidate(['releases', 'selfAutomation', 'repos', 'changes', 'jobs'], () => void load());
    const intervalMs = hasLiveActivity ? 4000 : 30000;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, intervalMs);
    return () => {
      off();
      clearInterval(t);
    };
  }, [controlled, hasLiveActivity, load]);

  const runAction = async (path: string, body: Item = {}, okMsg?: string) => {
    setBusy(true);
    setError('');
    try {
      await apiFn(path, 'POST', body);
      await load();
      await refresh?.().catch(() => {});
      if (okMsg) notify?.(okMsg);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleAutomation = async (enabled: boolean) => {
    setBusy(true);
    setError('');
    try {
      await apiFn('/self/automation', 'PUT', { enabled });
      await load();
      notify?.(enabled ? 'Post-merge automation enabled' : 'Post-merge automation paused');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const loadReleaseLog = async (id: string) => {
    const status = logStatusRef.current[id];
    if (status === 'loading' || status === 'loaded') return;
    logStatusRef.current[id] = 'loading';
    setLogs((prev) => ({ ...prev, [id]: { loading: true } }));
    try {
      const res = await apiFn(`/self/releases/${id}/log`);
      logStatusRef.current[id] = 'loaded';
      setLogs((prev) => ({ ...prev, [id]: { log: res.log || '', loading: false } }));
    } catch (e) {
      delete logStatusRef.current[id];
      setLogs((prev) => ({ ...prev, [id]: { error: (e as Error).message, loading: false } }));
    }
  };

  const changeById = useMemo(() => {
    const map = new Map<string, Item>();
    for (const c of state.changes || []) map.set(c.id, c);
    return map;
  }, [state.changes]);

  const activeJobs = useMemo(
    () => (state.jobs || []).filter((j: Item) => ['running', 'queued'].includes(j.status)),
    [state.jobs]
  );

  const mergedChanges = useMemo(() => {
    if (!data.repo) return [];
    return (state.changes || [])
      .filter((c: Item) => c.repoId === data.repo.id && c.status === 'merged')
      .sort((a: Item, b: Item) =>
        String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || ''))
      );
  }, [data.repo, state.changes]);

  const sortedDeployments = useMemo(
    () =>
      [...(data.deployments || [])].sort((a: Item, b: Item) =>
        String(b.created || '').localeCompare(String(a.created || ''))
      ),
    [data.deployments]
  );

  const filteredDeployments = useMemo(() => {
    if (releaseFilter === 'ready') {
      return sortedDeployments.filter((d) => ['ready', 'active', 'building'].includes(d.status));
    }
    if (releaseFilter === 'failed') {
      return sortedDeployments.filter((d) => d.status === 'failed');
    }
    return sortedDeployments;
  }, [releaseFilter, sortedDeployments]);

  const visibleDeployments = showAllReleases
    ? filteredDeployments
    : filteredDeployments.slice(0, 6);

  const runs = automation.runs || [];
  const visibleRuns = showAllRuns ? runs : runs.slice(0, 5);

  const managedSha = data.sources?.managed?.sha;
  const runningSha = data.runningSha;
  const selectedSha = data.selection?.sha;
  const selectionDiffersFromRunning = Boolean(
    selectedSha && runningSha && selectedSha !== runningSha
  );
  const canRollback = Boolean(data.selection?.previous);
  const managedRelease = managedSha
    ? sortedDeployments.find(
        (d) => d.sha === managedSha && !d.pruned && ['building', 'ready', 'active'].includes(d.status)
      )
    : undefined;
  const anyBuilding = sortedDeployments.some((d) => d.status === 'building');

  const requestActivate = (release: Item) => {
    const cr = release.changeId ? changeById.get(release.changeId) : undefined;
    modal(
      <Confirm
        title="Approve release activation"
        action="Activate & restart"
        body={
          <div className="stack-xs">
            <p>
              Activate tested release <code>{short(release.sha)}</code>
              {cr ? ` (${cr.title})` : ''} and restart Orchestra?
            </p>
            <p className="muted-meta">
              Current running revision: <code>{short(runningSha) || 'unknown'}</code>
              {release.artifactDigest
                ? ` · Verified digest: ${release.artifactDigest.slice(0, 12)}`
                : ''}
            </p>
          </div>
        }
        onConfirm={async () => {
          await apiFn('/self/activate', 'POST', { id: release.id });
          stopRestartWatchRef.current?.();
          stopRestartWatchRef.current = startRestartWatch();
          await load();
          notify?.('Release activated — Orchestra is restarting');
        }}
        onClose={close}
      />
    );
  };

  const requestRollback = () => {
    if (!canRollback) return;
    modal(
      <Confirm
        title="Approve rollback"
        action="Roll back & restart"
        danger
        body={
          <div className="stack-xs">
            <p>
              Roll back from <code>{short(selectedSha || runningSha)}</code> to previous release{' '}
              <code>{short(data.selection?.previousSha)}</code> and restart Orchestra?
            </p>
            <p className="muted-meta">
              Target checkout: <code>{data.selection?.previous}</code>
            </p>
          </div>
        }
        onConfirm={async () => {
          await apiFn('/self/rollback', 'POST', {});
          stopRestartWatchRef.current?.();
          stopRestartWatchRef.current = startRestartWatch();
          await load();
          notify?.('Rollback approved — Orchestra is restarting');
        }}
        onClose={close}
      />
    );
  };

  return (
    <div className="stack-md">
      <ErrorNote>{error}</ErrorNote>

      {selectionDiffersFromRunning && (
        <div className="sys-banner sys-banner-warn" role="status">
          <div className="sys-banner-left">
            <AlertTriangle size={16} />
            <span>
              Release <code>{short(selectedSha)}</code> is selected for the next boot, while{' '}
              <code>{short(runningSha)}</code> is currently serving requests.
            </span>
          </div>
          {onTriggerReload && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={reloading}
              onClick={onTriggerReload}
            >
              <RotateCw size={13} className={reloading ? 'spin' : ''} />
              <span>{reloading ? 'Restarting…' : 'Restart service'}</span>
            </button>
          )}
        </div>
      )}

      {activeJobs.length > 0 && (
        <div className="sys-banner sys-banner-live" role="status">
          <div className="sys-banner-left">
            <Spinner size={14} />
            <span>
              {activeJobs.length} active {activeJobs.length === 1 ? 'job is' : 'jobs are'} running —
              release builds, activations, and rollbacks wait until active jobs finish.
            </span>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => go('sessions')}>
            View sessions
          </button>
        </div>
      )}

      {/* Runtime & Boot Selection Strip */}
      <div className="sys-runtime-grid">
        <section className="sys-stat-card" aria-label="Running process">
          <div className="sys-stat-head">
            <span className="sys-stat-label">
              <Server size={13} />
              <span>Running process</span>
            </span>
            <span className="status tone-ok">
              <i className="dot tone-ok" />
              Live
            </span>
          </div>
          <div className="sys-sha-row">
            <span className="sys-sha-hero" title={runningSha || 'unknown'}>
              {runningSha ? short(runningSha) : 'unknown'}
            </span>
            {runningSha && <CopyButton text={runningSha} label="Copy SHA" />}
          </div>
          <div className="sys-stat-foot">
            <span>
              {!selectedSha
                ? 'Running directly from installation checkout'
                : selectedSha === runningSha
                  ? 'Matches selected release'
                  : `Selected boot target is ${short(selectedSha)}`}
            </span>
            {managedSha && runningSha && (
              <span className={cx('tag', managedSha === runningSha ? 'tone-ok-text' : 'tone-warn-text')}>
                {managedSha === runningSha ? 'At managed main' : 'Behind managed main'}
              </span>
            )}
          </div>
        </section>

        <section className="sys-stat-card" aria-label="Selected release and rollback">
          <div className="sys-stat-head">
            <span className="sys-stat-label">
              <Rocket size={13} />
              <span>Selected boot release</span>
            </span>
            {data.selection?.deploymentId ? (
              <span className="tag tag-accent">Release #{short(data.selection.deploymentId)}</span>
            ) : (
              <span className="tag">Installation checkout</span>
            )}
          </div>
          <div className="sys-sha-row">
            <span className="sys-sha-hero" title={selectedSha || data.sources?.installation?.sha}>
              {selectedSha ? short(selectedSha) : short(data.sources?.installation?.sha) || 'default'}
            </span>
            {selectedSha && <CopyButton text={selectedSha} label="Copy SHA" />}
          </div>
          <div className="sys-stat-foot">
            <span>
              {canRollback
                ? `Previous: ${short(data.selection?.previousSha)}`
                : 'No previous release recorded'}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || !canRollback}
              title={
                canRollback
                  ? `Roll back to ${short(data.selection?.previousSha)}`
                  : 'No previous release is available for rollback'
              }
              onClick={requestRollback}
            >
              <RotateCcw size={13} />
              <span>Approve rollback</span>
            </button>
          </div>
        </section>
      </div>

      {/* Source Topology */}
      <section className="sys-section-card" aria-label="Source topology">
        <div className="sys-section-head">
          <div>
            <h3>
              <GitBranch size={15} />
              <span>Source Topology & Alignment</span>
            </h3>
            <p>
              Merging to managed main updates the bare repository first; synchronizing propagates committed history to the mirror and installation.
            </p>
          </div>
          <span className="tag">Merging never deploys automatically</span>
        </div>

        <div className="sys-topology">
          <SourceNodeCard
            title="Managed Main"
            role="Authoritative Orchestra branch"
            icon={FolderGit2}
            source={data.sources?.managed}
            extraFooter={
              managedSha && (
                <>
                  {managedRelease?.status === 'ready' ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={() => requestActivate(managedRelease)}
                    >
                      <Rocket size={13} />
                      <span>Approve activation</span>
                    </button>
                  ) : managedRelease?.status === 'building' ? (
                    <span className="status tone-live">
                      <Spinner size={11} />
                      Building {short(managedSha)}…
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy || anyBuilding}
                      onClick={() =>
                        void runAction(
                          '/self/build-revision',
                          { sha: managedSha },
                          `Started build for managed main ${short(managedSha)}`
                        )
                      }
                    >
                      <Play size={12} />
                      <span>Build & test managed main {short(managedSha)}</span>
                    </button>
                  )}
                </>
              )
            }
          />

          <div className="sys-topology-arrow" aria-hidden="true">
            <ArrowRight size={16} />
          </div>

          <SourceNodeCard
            title="Self-Source Mirror"
            role="Data-dir fast-forward mirror"
            icon={Layers}
            source={data.sources?.mirror}
            managedSha={managedSha}
          />

          <div className="sys-topology-arrow" aria-hidden="true">
            <ArrowRight size={16} />
          </div>

          <SourceNodeCard
            title="Installation Checkout"
            role="Host source directory"
            icon={Server}
            source={data.sources?.installation}
            managedSha={managedSha}
          />
        </div>
      </section>

      {/* Prepare Release + Post-Merge Automation */}
      <div className="sys-two-col">
        {data.repo && (
          <section className="sys-section-card" aria-label="Build from merged change request">
            <div className="sys-section-head">
              <div>
                <h3>
                  <Sparkles size={15} />
                  <span>Build from Merged Change</span>
                </h3>
                <p>
                  Select any merged Orchestra change request to run isolated Docker build, full test suite, and HTTP health checks.
                </p>
              </div>
              <span className="tag">{mergedChanges.length} merged</span>
            </div>

            {mergedChanges.length ? (
              <div className="sys-build-row">
                <select
                  aria-label="Merged change request"
                  value={selectedMerge}
                  disabled={busy || anyBuilding}
                  onChange={(e) => setSelectedMerge(e.target.value)}
                >
                  <option value="">Select merged change request…</option>
                  {mergedChanges.map((c: Item) => {
                    const built = sortedDeployments.find((d) => d.sha === c.mergedSha);
                    return (
                      <option key={c.id} value={c.id}>
                        {c.title} ({short(c.mergedSha)}
                        {built ? ` · ${built.status}` : ''})
                      </option>
                    );
                  })}
                </select>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!selectedMerge || busy || anyBuilding}
                  onClick={() =>
                    void runAction(
                      '/self/build',
                      { changeId: selectedMerge },
                      'Release build started'
                    )
                  }
                >
                  {busy ? <Spinner size={12} /> : <Play size={12} />}
                  <span>Build release</span>
                </button>
              </div>
            ) : (
              <p className="muted-meta">
                No merged Orchestra change requests yet. Use the Global Admin Workspace or Changes page to land an improvement first.
              </p>
            )}
          </section>
        )}

        <section className="sys-section-card" aria-label="Post-merge automation">
          <div className="sys-section-head">
            <div>
              <h3>
                <Zap size={15} />
                <span>Post-Merge Automation</span>
              </h3>
              <p>
                Automatically fast-forwards mirror & installation and prepares a tested release after each Orchestra merge.
              </p>
            </div>
            <span className={cx('status', automation.settings?.enabled ? 'tone-ok' : 'tone-neutral')}>
              {automation.settings?.enabled ? 'Enabled' : 'Paused'}
            </span>
          </div>

          <div className="sys-automation-toggle">
            <div className="sys-automation-toggle-text">
              <strong>After an Orchestra merge, synchronize sources and prepare a release</strong>
              <small>
                Fast-forward only · Existing merges excluded on first enable · Activation still requires explicit approval
              </small>
            </div>
            <Switch
              checked={!!automation.settings?.enabled}
              disabled={busy}
              label="After an Orchestra merge, synchronize sources and prepare a release"
              onChange={(checked) => void toggleAutomation(checked)}
            />
          </div>

          {runs.length > 0 ? (
            <div className="sys-run-list">
              {visibleRuns.map((r: Item) => {
                const cr = r.changeId ? changeById.get(r.changeId) : undefined;
                return (
                  <div
                    key={r.id}
                    className={cx('sys-run-item', r.status === 'blocked' && 'blocked')}
                  >
                    <div className="sys-run-top">
                      <div className="row-title-line">
                        <Status
                          value={r.status}
                          live={['queued', 'syncing', 'building'].includes(r.status)}
                        />
                        <span className="sys-sha-pill">
                          <code>{short(r.sha)}</code>
                        </span>
                        {r.changeId ? (
                          <button
                            type="button"
                            className="sys-link-btn"
                            onClick={() => go('changes', r.changeId)}
                          >
                            {cr?.title || `Change ${short(r.changeId)}`}
                          </button>
                        ) : null}
                      </div>
                      <span className="muted-meta">{ago(r.updated || r.created)}</span>
                    </div>

                    <div className="sys-run-meta">
                      <span>Attempt #{r.attempt || 1}</span>
                      <span>Release: {r.releaseId ? `#${short(r.releaseId)}` : 'not prepared'}</span>
                    </div>

                    {r.error && (
                      <div className="tone-bad-text" style={{ fontSize: 12 }}>
                        {r.error}
                      </div>
                    )}

                    {r.status === 'blocked' && (
                      <div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() =>
                            void runAction(
                              `/self/automation/${r.id}/retry`,
                              {},
                              'Automation run queued for retry'
                            )
                          }
                        >
                          <RotateCw size={12} />
                          <span>Retry after resolving blocker</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

              {runs.length > 5 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ alignSelf: 'flex-start' }}
                  onClick={() => setShowAllRuns((v) => !v)}
                >
                  {showAllRuns ? 'Show recent 5 runs' : `Show all ${runs.length} runs`}
                </button>
              )}
            </div>
          ) : (
            <p className="muted-meta">
              No automation runs recorded yet. Subsequent merges targeting Orchestra's main branch will appear here.
            </p>
          )}
        </section>
      </div>

      {/* Releases & Verification Evidence */}
      <section className="sys-section-card" aria-label="Release history">
        <div className="sys-section-head">
          <div>
            <h3>
              <PackageCheck size={15} />
              <span>Releases & Verification Evidence</span>
            </h3>
            <p>
              Each release is pinned to an exact commit SHA, built and tested in Docker, and fingerprinted before activation.
            </p>
          </div>
          <Segmented
            size="sm"
            value={releaseFilter}
            onChange={(v) => setReleaseFilter(v)}
            options={[
              { value: 'all', label: `All (${sortedDeployments.length})` },
              {
                value: 'ready',
                label: `Ready / Active (${sortedDeployments.filter((d) => ['ready', 'active', 'building'].includes(d.status)).length})`
              },
              {
                value: 'failed',
                label: `Failed (${sortedDeployments.filter((d) => d.status === 'failed').length})`
              }
            ]}
          />
        </div>

        {visibleDeployments.length ? (
          <div className="sys-release-list">
            {visibleDeployments.map((d: Item) => {
              const cr = d.changeId ? changeById.get(d.changeId) : undefined;
              return (
                <ReleaseCard
                  key={d.id}
                  release={d}
                  runningSha={runningSha}
                  selectedId={data.selection?.deploymentId}
                  selectedSha={selectedSha}
                  changeTitle={cr?.title}
                  logState={logs[d.id]}
                  busy={busy}
                  onOpenChange={(changeId) => go('changes', changeId)}
                  onLoadLog={(id) => void loadReleaseLog(id)}
                  onRequestActivate={requestActivate}
                />
              );
            })}
            {filteredDeployments.length > 6 && (
              <button
                type="button"
                className="btn btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() => setShowAllReleases((v) => !v)}
              >
                {showAllReleases
                  ? 'Show latest 6 releases'
                  : `Show all ${filteredDeployments.length} releases`}
              </button>
            )}
          </div>
        ) : (
          <Empty icon={PackageCheck} title="No releases match this filter">
            {sortedDeployments.length
              ? 'Try switching the release filter to All.'
              : 'Build managed main or a merged change request to create a verified release.'}
          </Empty>
        )}
      </section>
    </div>
  );
}
