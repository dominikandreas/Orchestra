import React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Database, HardDrive, RefreshCw, Trash2 } from 'lucide-react';
import { api as defaultApi, ago, cx, onInvalidate, type Item } from '../lib';
import { ErrorNote, Spinner, Switch, useWorkspace } from '../ui';

type ApiFn = (path: string, method?: string, data?: any) => Promise<any>;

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
    Number(dirs.bunCacheBytes || 0) +
    Number(dirs.npmCacheBytes || 0) +
    Number(dirs.adminPiBytes || 0) +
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
            Sessions {formatBytes(dirs.sessionsBytes)} · Bun cache {formatBytes(dirs.bunCacheBytes)} · npm cache {formatBytes(dirs.npmCacheBytes)}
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
