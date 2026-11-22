import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  Server, GitBranch, Layers, RotateCw, RotateCcw, RefreshCw, Play, Rocket,
  CheckCircle2, AlertTriangle, AlertCircle, Terminal, ArrowRight, Compass,
  Search, Code2, ShieldCheck, FlaskConical, Wrench, Zap, SlidersHorizontal,
  ChevronDown, ChevronRight, FolderGit2, Sparkles, Clock, PackageCheck,
  Database, HardDrive, Trash2
} from 'lucide-react';
import {
  api as defaultApi, ago, short, label, cx, thinkingLevels, thinkingLabel,
  onInvalidate, type Item
} from './lib';
import {
  useWorkspace, Status, Dot, Switch, Confirm, ErrorNote, Empty,
  Spinner, CopyButton, Segmented
} from './ui';
import { buildModelChoices } from './composer';

type ApiFn = (path: string, method?: string, data?: any) => Promise<any>;

interface StageMeta {
  id: string;
  step: string;
  title: string;
  access: string;
  description: string;
  icon: React.ComponentType<{ size?: number }>;
}

const STAGE_ORDER = ['design', 'research', 'implement', 'review', 'test', 'address'] as const;

const STAGE_META: Record<string, StageMeta> = {
  design: {
    id: 'design',
    step: '01',
    title: 'Design',
    access: 'Read-only',
    description: 'Shapes goals, constraints, alternatives, and acceptance criteria.',
    icon: Compass
  },
  research: {
    id: 'research',
    step: '02',
    title: 'Research',
    access: 'Read-only',
    description: 'Maps files, existing patterns, dependencies, and implementation plan.',
    icon: Search
  },
  implement: {
    id: 'implement',
    step: '03',
    title: 'Implement',
    access: 'Read-write',
    description: 'Writes code and tests on the candidate change branch.',
    icon: Code2
  },
  review: {
    id: 'review',
    step: '04',
    title: 'Review',
    access: 'Independent',
    description: 'Audits correctness, security boundaries, regressions, and coverage.',
    icon: ShieldCheck
  },
  test: {
    id: 'test',
    step: '05',
    title: 'Test',
    access: 'Command + AI',
    description: 'Executes repository tests, then assesses recorded output evidence.',
    icon: FlaskConical
  },
  address: {
    id: 'address',
    step: '06',
    title: 'Address',
    access: 'Read-write',
    description: 'Resolves review findings and test failures on the change branch.',
    icon: Wrench
  }
};

function normalizeStages(raw: Item | undefined): Record<string, { connectionId: string | null; model: string | null; thinkingLevel: string | null }> {
  const out: Record<string, { connectionId: string | null; model: string | null; thinkingLevel: string | null }> = {};
  for (const stage of STAGE_ORDER) {
    const entry = raw?.[stage] || {};
    out[stage] = {
      connectionId: entry.connectionId || null,
      model: entry.model || null,
      thinkingLevel: entry.thinkingLevel || null
    };
  }
  return out;
}

function stagesEqual(a: Item, b: Item): boolean {
  for (const stage of STAGE_ORDER) {
    const sa = a[stage] || {};
    const sb = b[stage] || {};
    if ((sa.connectionId || null) !== (sb.connectionId || null)) return false;
    if ((sa.model || null) !== (sb.model || null)) return false;
    if ((sa.thinkingLevel || null) !== (sb.thinkingLevel || null)) return false;
  }
  return true;
}

export function PipelineDefaults({ apiFn = defaultApi }: { apiFn?: ApiFn }) {
  const { state, catalog, me, notify } = useWorkspace();
  const [stages, setStages] = useState<Item>(() => normalizeStages({}));
  const [savedStages, setSavedStages] = useState<Item>(() => normalizeStages({}));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const choices = useMemo(
    () =>
      buildModelChoices(
        (state.connections || []).filter(
          (c: Item) => c.status === 'connected' && (c.ownerId === me?.id || c.shared)
        ),
        catalog || []
      ),
    [state.connections, catalog, me?.id]
  );

  useEffect(() => {
    let alive = true;
    setLoading(true);
    apiFn('/pipeline-stage-defaults')
      .then((res) => {
        if (!alive) return;
        const norm = normalizeStages(res?.stages);
        setStages(norm);
        setSavedStages(norm);
        setError('');
      })
      .catch((e) => {
        if (alive) setError((e as Error).message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [apiFn]);

  const dirty = !stagesEqual(stages, savedStages);
  const customizedCount = STAGE_ORDER.filter(
    (s) => Boolean(stages[s]?.connectionId || stages[s]?.thinkingLevel)
  ).length;

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const res = await apiFn('/pipeline-stage-defaults', 'PUT', { stages });
      const norm = normalizeStages(res?.stages);
      setStages(norm);
      setSavedStages(norm);
      notify?.('Pipeline stage defaults saved');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const resetAll = () => {
    setStages(normalizeStages({}));
  };

  return (
    <section className="sys-section-card" aria-label="Pipeline stage defaults">
      <div className="sys-section-head">
        <div>
          <h3>
            <SlidersHorizontal size={15} />
            <span>Pipeline Stage Models</span>
            {dirty && <span className="tag tag-accent">Unsaved changes</span>}
          </h3>
          <p>
            Configure per-stage model and thinking defaults for adaptive and fixed change pipelines. Unavailable explicit models block the stage instead of silently substituting.
          </p>
        </div>
        <div className="toolbar-actions">
          <span className="tag">
            {customizedCount} customized · {STAGE_ORDER.length - customizedCount} inheriting
          </span>
        </div>
      </div>

      <div className="sys-precedence" aria-label="Model resolution precedence">
        <span className="muted-meta">Resolution order:</span>
        <span className="sys-precedence-step">1. Per-pipeline stage override</span>
        <ArrowRight size={11} className="muted" />
        <span className="sys-precedence-step current">2. Global stage default (below)</span>
        <ArrowRight size={11} className="muted" />
        <span className="sys-precedence-step">3. Pipeline model</span>
        <ArrowRight size={11} className="muted" />
        <span className="sys-precedence-step">4. Repository default</span>
      </div>

      <ErrorNote>{error}</ErrorNote>

      {loading ? (
        <div className="muted-meta" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 0' }}>
          <Spinner />
          <span>Loading stage defaults…</span>
        </div>
      ) : (
        <div className="sys-stage-grid">
          {STAGE_ORDER.map((stage) => {
            const meta = STAGE_META[stage];
            const Icon = meta.icon;
            const current = stages[stage] || { connectionId: null, model: null, thinkingLevel: null };
            const hasModel = Boolean(current.connectionId && current.model);
            const hasThinking = Boolean(current.thinkingLevel);
            const customized = hasModel || hasThinking;
            const unavailable =
              hasModel &&
              !choices.some(
                (c) => c.connectionId === current.connectionId && c.model === current.model
              );
            const modelValue = hasModel
              ? JSON.stringify([current.connectionId, current.model])
              : '';

            return (
              <div
                key={stage}
                className={cx('sys-stage-card', customized && 'customized')}
                data-stage={stage}
              >
                <div className="sys-stage-head">
                  <div className="sys-stage-id">
                    <span className="sys-stage-num">{meta.step}</span>
                    <Icon size={14} />
                    <strong>{meta.title}</strong>
                  </div>
                  <span className={cx('tag', unavailable && 'tone-bad-text')}>
                    {unavailable ? 'Unavailable' : meta.access}
                  </span>
                </div>

                <p className="sys-stage-desc">{meta.description}</p>

                <div className="sys-stage-controls">
                  <select
                    aria-label={`${meta.title} model`}
                    value={modelValue}
                    disabled={saving}
                    onChange={(e) => {
                      const v = e.target.value ? JSON.parse(e.target.value) : [];
                      setStages((prev) => ({
                        ...prev,
                        [stage]: {
                          ...prev[stage],
                          connectionId: v[0] || null,
                          model: v[1] || null
                        }
                      }));
                    }}
                  >
                    <option value="">Inherit pipeline / repo</option>
                    {unavailable && (
                      <option value={JSON.stringify([current.connectionId, current.model])}>
                        Unavailable: {current.model}
                      </option>
                    )}
                    {choices.map((c) => (
                      <option
                        key={c.value}
                        value={JSON.stringify([c.connectionId, c.model])}
                      >
                        {c.label} · {c.hint}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label={`${meta.title} thinking effort`}
                    value={current.thinkingLevel || ''}
                    disabled={saving}
                    onChange={(e) => {
                      const val = e.target.value || null;
                      setStages((prev) => ({
                        ...prev,
                        [stage]: {
                          ...prev[stage],
                          thinkingLevel: val
                        }
                      }));
                    }}
                  >
                    <option value="">Effort: Inherit</option>
                    {thinkingLevels.map((t) => (
                      <option key={t} value={t}>
                        Effort: {thinkingLabel[t] || t}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="sys-pipeline-foot">
        <span className="muted-meta">
          {dirty ? 'You have unsaved stage default changes.' : 'Stage defaults are up to date.'}
        </span>
        <div className="toolbar-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving || loading || customizedCount === 0}
            onClick={resetAll}
          >
            Reset all to inherit
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={saving || loading || !dirty}
            onClick={() => void save()}
          >
            {saving && <Spinner size={12} />}
            <span>Save stage defaults</span>
          </button>
        </div>
      </div>
    </section>
  );
}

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
              <strong>{changeTitle || 'Managed main snapshot'}</strong>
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
              <span>Building & testing in isolated Docker container…</span>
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
            <span>Docker build, test suite & health probe output</span>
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
    setLogs((prev) =>
      prev[id]?.log !== undefined || prev[id]?.loading ? prev : { ...prev, [id]: { loading: true } }
    );
    try {
      const res = await apiFn(`/self/releases/${id}/log`);
      setLogs((prev) => ({ ...prev, [id]: { log: res.log || '', loading: false } }));
    } catch (e) {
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

const DEFAULT_MAINTENANCE_POLICY_UI = {
  enabled: true,
  intervalMinutes: 60,
  readOnlyWorktreeHours: 24,
  closedChangeWorktreeDays: 3,
  standaloneWorktreeDays: 14,
  orphanWorktreeHours: 24,
  closedBranchDays: 7,
  keepReadyReleases: 2,
  releaseWorktreeDays: 3,
  releaseRecordRetentionDays: 30,
  stoppedDeploymentHours: 24,
  jobRecordRetentionDays: 30,
  auditRetentionDays: 90,
  operationalLogRetentionDays: 30,
  externalOpsMaxPerDeployment: 50,
  eventCompactionGraceHours: 6
};

const POLICY_NUMBER_FIELDS: Array<{
  key: keyof typeof DEFAULT_MAINTENANCE_POLICY_UI;
  label: string;
  unit: string;
  min: number;
  max: number;
}> = [
  { key: 'intervalMinutes', label: 'Sweep interval', unit: 'min', min: 5, max: 1440 },
  { key: 'readOnlyWorktreeHours', label: 'Review / test worktrees', unit: 'hrs', min: 0, max: 8760 },
  { key: 'closedChangeWorktreeDays', label: 'Merged / closed change worktrees', unit: 'days', min: 0, max: 3650 },
  { key: 'standaloneWorktreeDays', label: 'Standalone terminal worktrees', unit: 'days', min: 0, max: 3650 },
  { key: 'orphanWorktreeHours', label: 'Orphan temp & session dirs', unit: 'hrs', min: 0, max: 8760 },
  { key: 'closedBranchDays', label: 'Stale relay branches', unit: 'days', min: 0, max: 3650 },
  { key: 'keepReadyReleases', label: 'Ready / active releases kept', unit: 'count', min: 1, max: 20 },
  { key: 'releaseWorktreeDays', label: 'Superseded / failed release dirs', unit: 'days', min: 0, max: 3650 },
  { key: 'stoppedDeploymentHours', label: 'Stopped / failed deployments', unit: 'hrs', min: 0, max: 8760 },
  { key: 'jobRecordRetentionDays', label: 'Old terminal job records', unit: 'days', min: 1, max: 3650 },
  { key: 'auditRetentionDays', label: 'Audit log retention', unit: 'days', min: 1, max: 3650 },
  { key: 'eventCompactionGraceHours', label: 'Event stream compaction grace', unit: 'hrs', min: 0, max: 8760 }
];

function formatBytes(value?: number | null): string {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatNextSweep(ts?: string | number | null): string {
  if (!ts) return 'soon';
  const diffMs = new Date(ts).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'now';
  const mins = Math.ceil(diffMs / 60_000);
  if (mins <= 1) return 'in <1m';
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return remMins > 0 ? `in ${hrs}h ${remMins}m` : `in ${hrs}h`;
  return `in ${Math.floor(hrs / 24)}d`;
}

export function MaintenancePanel({ apiFn = defaultApi }: { apiFn?: ApiFn }) {
  const { notify } = useWorkspace();
  const [state, setState] = useState<Item>({});
  const [draft, setDraft] = useState<Record<string, any>>({ ...DEFAULT_MAINTENANCE_POLICY_UI });
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const setDirtyState = useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  }, []);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [runningNow, setRunningNow] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (preserveDirty = true) => {
    try {
      const res = (await apiFn('/self/maintenance')) || {};
      setState(res);
      if (!preserveDirty || !dirtyRef.current) {
        setDraft({ ...DEFAULT_MAINTENANCE_POLICY_UI, ...(res.policy || {}) });
        if (!preserveDirty) setDirtyState(false);
      }
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [apiFn, setDirtyState]);

  useEffect(() => {
    void load(false);
    return onInvalidate(['system', 'releases', 'jobs', 'deployments'], () => void load(true));
  }, [load]);

  const policy = { ...DEFAULT_MAINTENANCE_POLICY_UI, ...(state.policy || {}) };
  const status = state.status || {};
  const storage = state.storage || {};
  const dbStats = storage.db || {};
  const dirs = storage.directories || {};
  const totals = status.totals || {};
  const lastResult = status.lastResult || null;

  const cachesBytes =
    Number(dirs.sessionsBytes || 0) +
    Number(dirs.externalRunsBytes || 0) +
    Number(dirs.npmCacheBytes || 0) +
    Number(dirs.adminPiBytes || 0) +
    Number(dirs.projectAgentBytes || 0) +
    Number(dirs.workspaceSessionsBytes || 0) +
    Number(dirs.workspaceCheckoutsBytes || 0) +
    Number(dirs.projectMetadataBytes || 0) +
    Number(dirs.workspaceMemoryBytes || 0);

  const updateField = (key: string, value: any) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setDirtyState(true);
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      const res = (await apiFn('/self/maintenance', 'PUT', draft)) || {};
      setState(res);
      setDraft({ ...DEFAULT_MAINTENANCE_POLICY_UI, ...(res.policy || draft) });
      setDirtyState(false);
      notify?.('Storage maintenance policy saved');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async () => {
    setRunningNow(true);
    setError('');
    try {
      const res = (await apiFn('/self/maintenance/run', 'POST', {})) || {};
      setState(res);
      notify?.('Storage and database maintenance completed');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunningNow(false);
    }
  };

  const busy = saving || runningNow || Boolean(status.running);

  return (
    <section className="sys-section-card sys-maintenance-card">
      <div className="sys-section-head">
        <div>
          <h3>
            <Database size={14} />
            Storage & Database Maintenance
          </h3>
          <p>
            Automatically prunes stale Git branches, worktrees, old releases, stopped deployments, and compacts SQLite event logs.
          </p>
        </div>

        <div className="sys-hero-actions">
          <span className={cx('status', policy.enabled ? 'tone-ok' : 'tone-warn')}>
            {policy.enabled ? 'Scheduled' : 'Paused'}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={loading || busy}
            onClick={() => void load(true)}
          >
            <RefreshCw size={13} />
            <span>Refresh stats</span>
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => void handleRunNow()}
          >
            {runningNow || status.running ? <Spinner size={12} /> : <Trash2 size={13} />}
            <span>{runningNow || status.running ? 'Running…' : 'Run maintenance now'}</span>
          </button>
        </div>
      </div>

      <ErrorNote>{error}</ErrorNote>

      <div className="sys-maint-metrics">
        <div className="sys-maint-metric">
          <span className="sys-maint-label">
            <HardDrive size={12} /> Data footprint
          </span>
          <strong>{formatBytes(dirs.totalDataBytes)}</strong>
          <small className="muted-meta">
            Worktrees {dirs.worktreesCount ?? 0} ({formatBytes(dirs.worktreesBytes)}) · Repos {dirs.reposCount ?? 0} ({formatBytes(dirs.reposBytes)})
          </small>
        </div>

        <div className="sys-maint-metric">
          <span className="sys-maint-label">
            <Database size={12} /> SQLite + WAL
          </span>
          <strong>{formatBytes(dbStats.totalBytes)}</strong>
          <small className="muted-meta">
            {dbStats.recordsCount ?? 0} records · {dbStats.eventsCount ?? 0} events
          </small>
        </div>

        <div className="sys-maint-metric">
          <span className="sys-maint-label">Runtimes & caches</span>
          <strong>{formatBytes(cachesBytes)}</strong>
          <small className="muted-meta">
            Sessions {formatBytes(dirs.sessionsBytes)} · npm cache {formatBytes(dirs.npmCacheBytes)}
          </small>
        </div>

        <div className="sys-maint-metric">
          <span className="sys-maint-label">Reclaimed total</span>
          <strong>{formatBytes(totals.bytesReclaimed)}</strong>
          <small className="muted-meta">
            {status.lastFinishedAt ? `Last run ${ago(status.lastFinishedAt) || 'just now'}` : 'No sweep recorded yet'}
          </small>
        </div>
      </div>

      {lastResult && (
        <div className="muted-meta" style={{ fontSize: 11.5 }}>
          Last sweep ({status.lastReason || 'manual'}): {lastResult.worktreesPruned || 0} worktrees ·{' '}
          {lastResult.orphanDirsPruned || 0} orphan dirs · {lastResult.branchesPruned || 0} branches ·{' '}
          {(lastResult.releasesWorktreesPruned || 0) + (lastResult.releasesRecordsPruned || 0)} releases ·{' '}
          {lastResult.deploymentsPruned || 0} deployments · {lastResult.eventRowsDeleted || 0} event rows compacted ·{' '}
          {lastResult.vacuumRan ? 'VACUUM ran' : `VACUUM skipped (${lastResult.vacuumSkippedReason || 'n/a'})`}
          {totals.lastError ? ` · Error: ${totals.lastError}` : ''}
        </div>
      )}

      <div className="sys-maint-toggle-row">
        <div className="sys-maint-toggle-label">
          <Switch
            checked={Boolean(draft.enabled)}
            disabled={busy}
            label="Enable periodic automated storage & database maintenance"
            onChange={(checked) => updateField('enabled', checked)}
          />
          <span>Enable periodic automated storage & database maintenance</span>
        </div>
        {status.nextRunAt && policy.enabled && (
          <span className="muted-meta" style={{ fontSize: 11.5 }}>
            Next scheduled sweep {formatNextSweep(status.nextRunAt)}
          </span>
        )}
      </div>

      <div className="sys-maint-policy-grid">
        {POLICY_NUMBER_FIELDS.map((field) => (
          <label key={String(field.key)} className="sys-maint-field">
            <span>{field.label}</span>
            <div className="sys-maint-input-wrap">
              <input
                type="number"
                min={field.min}
                max={field.max}
                disabled={busy}
                value={draft[field.key] ?? DEFAULT_MAINTENANCE_POLICY_UI[field.key]}
                onChange={(e) => {
                  const num = Number(e.target.value);
                  if (Number.isFinite(num)) updateField(String(field.key), Math.max(field.min, Math.min(field.max, num)));
                }}
              />
              <small>{field.unit}</small>
            </div>
          </label>
        ))}
      </div>

      <div className="sys-pipeline-foot">
        <span className="muted-meta" style={{ fontSize: 11.5 }}>
          Active tasks, idle forked sessions, active/rollback/building releases, newest ready releases, and open planned-change branches are always protected.
        </span>
        <div className="toolbar-actions">
          {dirty && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => {
                setDraft({ ...DEFAULT_MAINTENANCE_POLICY_UI, ...(state.policy || {}) });
                setDirtyState(false);
              }}
            >
              Reset
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!dirty || busy}
            onClick={() => void handleSave()}
          >
            {saving && <Spinner size={12} />}
            <span>Save retention policy</span>
          </button>
        </div>
      </div>
    </section>
  );
}

export function SystemSettingsPanel({
  onTriggerReload,
  reloading = false,
  apiFn = defaultApi
}: {
  onTriggerReload?: () => void;
  reloading?: boolean;
  apiFn?: ApiFn;
}) {
  const { refresh, notify } = useWorkspace();
  const [data, setData] = useState<Item>({ deployments: [] });
  const [automation, setAutomation] = useState<Item>({ settings: {}, runs: [] });
  const [refreshing, setRefreshing] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [summary, auto] = await Promise.all([
        apiFn('/self?view=summary'),
        apiFn('/self/automation')
      ]);
      setData(summary);
      setAutomation(auto);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [apiFn]);

  const hasLiveActivity =
    (data.deployments || []).some((d: Item) => d.status === 'building') ||
    (automation.runs || []).some((r: Item) => ['queued', 'syncing', 'building'].includes(r.status));

  useEffect(() => {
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
  }, [hasLiveActivity, load]);

  const handleManualRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const handleRegisterSelf = async () => {
    setRegistering(true);
    setError('');
    try {
      await apiFn('/self/register', 'POST', {});
      await Promise.all([load(), refresh?.().catch(() => {})]);
      notify?.('Registered Orchestra self-repository');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRegistering(false);
    }
  };

  return (
    <div className="sys-root">
      <section className="sys-hero">
        <div className="sys-hero-left">
          <div className="sys-hero-icon">
            <Server size={18} />
          </div>
          <div>
            <div className="sys-hero-title-row">
              <h2>System & Self-Hosting</h2>
              {data.repo ? (
                <span className="status tone-ok">
                  <CheckCircle2 size={12} />
                  Self-repo registered
                </span>
              ) : (
                <span className="status tone-warn">
                  <AlertCircle size={12} />
                  Self-repo not registered
                </span>
              )}
              {automation.settings?.enabled && (
                <span className="tag tag-accent">
                  <Zap size={11} />
                  Auto-prepare active
                </span>
              )}
            </div>
            <p className="sys-hero-sub">
              Inspect running revision vs. source checkouts, build & verify isolated Docker releases, approve activations or rollbacks, and tune pipeline stage defaults.
            </p>
          </div>
        </div>

        <div className="sys-hero-actions">
          <button
            type="button"
            className="btn btn-sm"
            title="Refresh system state"
            disabled={refreshing}
            onClick={() => void handleManualRefresh()}
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : ''} />
            <span>Refresh</span>
          </button>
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
          {!data.repo && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={registering}
              onClick={() => void handleRegisterSelf()}
            >
              {registering && <Spinner size={12} />}
              <span>Register Orchestra repo</span>
            </button>
          )}
        </div>
      </section>

      <ErrorNote>{error}</ErrorNote>

      <SelfReleaseStatus
        apiFn={apiFn}
        data={data}
        automation={automation}
        onReload={load}
        onTriggerReload={onTriggerReload}
        reloading={reloading}
      />

      <PipelineDefaults apiFn={apiFn} />

      <MaintenancePanel apiFn={apiFn} />
    </div>
  );
}
