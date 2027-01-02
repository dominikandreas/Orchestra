import React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, RefreshCw, RotateCw, Server, Zap } from 'lucide-react';
import { api as defaultApi, onInvalidate, type Item } from '../lib';
import { ErrorNote, Spinner, useWorkspace } from '../ui';
import { MaintenancePanel } from './maintenance-panel';
import { PipelineDefaults } from './pipeline-defaults';
import { SelfReleaseStatus } from './self-release-status';
import { UpstreamUpdatesPanel } from './upstream-updates';

type ApiFn = (path: string, method?: string, data?: any) => Promise<any>;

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

      <UpstreamUpdatesPanel apiFn={apiFn} onPrepared={load} />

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

