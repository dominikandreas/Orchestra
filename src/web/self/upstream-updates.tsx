import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  KeyRound,
  RefreshCw,
  Save,
  Terminal
} from 'lucide-react';
import { ago, api as defaultApi, onInvalidate, short, type Item } from '../lib';
import { CopyButton, ErrorNote, Spinner, useWorkspace } from '../ui';

type ApiFn = (path: string, method?: string, data?: any) => Promise<any>;

function safeGithubUrl(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function UpstreamUpdatesPanel({
  apiFn = defaultApi,
  onPrepared
}: {
  apiFn?: ApiFn;
  onPrepared?: () => Promise<void> | void;
}) {
  const { notify } = useWorkspace();
  const [status, setStatus] = useState<Item | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const [enabled, setEnabled] = useState(true);
  const [repo, setRepo] = useState('dominikandreas/Orchestra');
  const [intervalHours, setIntervalHours] = useState(6);
  const [tokenInput, setTokenInput] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const formDirtyRef = useRef(false);

  const syncForm = (res: Item | null, force = false) => {
    if (!force && formDirtyRef.current) return;
    const s = res?.settings;
    if (!s) return;
    setEnabled(Boolean(s.enabled));
    setRepo(String(s.repo || 'dominikandreas/Orchestra'));
    setIntervalHours(Number(s.intervalHours || 6));
  };

  const load = useCallback(async () => {
    try {
      const res = await apiFn('/updates/status');
      setStatus(res);
      syncForm(res);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [apiFn]);

  useEffect(() => {
    void load();
    const off = onInvalidate(['settings', 'releases'], () => void load());
    return () => off();
  }, [load]);

  const handleCheckNow = async () => {
    setChecking(true);
    setError('');
    try {
      const res = await apiFn('/updates/check', 'POST', {});
      setStatus(res);
      syncForm(res);
      if (!res?.error) {
        notify?.(res.updateAvailable ? `Update ${res.latest?.tag} available` : 'Checked for upstream updates');
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const handlePrepare = async () => {
    const tag = status?.latest?.tag;
    setPreparing(true);
    setError('');
    try {
      await apiFn('/updates/prepare', 'POST', tag ? { tag } : {});
      await load();
      await onPrepared?.();
      notify?.(`Prepared release ${tag || ''}. Approve activation in Releases below.`.trim());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPreparing(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const overrides = status?.settings?.envOverrides || {};
      const payload: Record<string, any> = {
        intervalHours: Number(intervalHours)
      };
      if (!overrides.enabled) payload.enabled = enabled;
      if (!overrides.repo) payload.repo = repo.trim();
      if (!overrides.token) {
        if (clearToken) {
          payload.token = null;
        } else if (tokenInput.trim()) {
          payload.token = tokenInput.trim();
        }
      }
      const res = await apiFn('/updates/settings', 'PUT', payload);
      setStatus(res);
      formDirtyRef.current = false;
      syncForm(res, true);
      setTokenInput('');
      setClearToken(false);
      notify?.('Saved upstream update settings');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const current = status?.current;
  const latest = status?.latest;
  const comparison = status?.comparison;
  const settings = status?.settings;
  const envOverrides = settings?.envOverrides || {};
  const prepared = status?.preparedRelease;

  const safeHtmlUrl = safeGithubUrl(latest?.htmlUrl);
  const canPrepare = Boolean(
    latest?.tarballUrl &&
      (latest?.sumsUrl || latest?.manifestUrl) &&
      status?.updateAvailable &&
      prepared?.status !== 'ready' &&
      prepared?.status !== 'active'
  );

  const gitUpdateCmd = 'git pull --ff-only && bun install --frozen-lockfile && bun run build';
  const tarballUpdateCmd =
    latest?.tarballUrl && latest?.sumsUrl
      ? `curl -fsSLO ${shellQuote(String(latest.tarballUrl))} && curl -fsSLO ${shellQuote(String(latest.sumsUrl))} && sha256sum -c SHA256SUMS`
      : latest?.tag
        ? `gh release download ${shellQuote(String(latest.tag))} --repo ${shellQuote(String(settings?.repo || 'dominikandreas/Orchestra'))} && sha256sum -c SHA256SUMS`
        : '';

  return (
    <section className="sys-card" data-testid="upstream-updates-panel">
      <div className="sys-card-head">
        <div>
          <div className="sys-hero-title-row">
            <h3>Upstream Updates</h3>
            {comparison?.status === 'behind' ? (
              <span className="status tone-warn">
                <ArrowUpCircle size={12} />
                Update available ({latest?.tag})
              </span>
            ) : comparison?.status === 'up-to-date' ? (
              <span className="status tone-ok">
                <CheckCircle2 size={12} />
                Up to date
              </span>
            ) : comparison?.status === 'diverged' ? (
              <span className="tag">Local / dev checkout</span>
            ) : null}
          </div>
          <p className="muted-meta" style={{ marginTop: 3 }}>
            Check GitHub Releases on <code>{settings?.repo || 'dominikandreas/Orchestra'}</code> and stage verified updates for admin approval.
          </p>
        </div>

        <div className="sys-hero-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={checking || loading}
            onClick={() => void handleCheckNow()}
          >
            <RefreshCw size={13} className={checking ? 'spin' : ''} />
            <span>{checking ? 'Checking…' : 'Check now'}</span>
          </button>
          {canPrepare && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={preparing || checking}
              onClick={() => void handlePrepare()}
            >
              {preparing ? <Spinner size={12} /> : <Download size={13} />}
              <span>{preparing ? 'Preparing…' : 'Download & Prepare Update'}</span>
            </button>
          )}
        </div>
      </div>

      <ErrorNote>{error || status?.error || ''}</ErrorNote>

      {loading ? (
        <div className="muted-meta" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Spinner size={14} />
          <span>Loading upstream update status…</span>
        </div>
      ) : (
        <div className="sys-updates-grid">
          <div className="sys-updates-box">
            <div className="sys-updates-label">Current installation</div>
            <div className="sys-updates-row">
              <strong>{current?.tag || (current?.version ? `v${current.version}` : 'Unknown version')}</strong>
              {current?.installType && <span className="tag">{current.installType}</span>}
            </div>
            <div className="sys-updates-meta">
              {current?.sha ? (
                <>
                  <span>Commit </span>
                  <code title={current.sha}>{short(current.sha)}</code>
                  <CopyButton text={current.sha} label="Copy current SHA" />
                </>
              ) : (
                <span>Commit SHA unavailable</span>
              )}
            </div>
            {status?.checkedAt && (
              <div className="muted-meta" style={{ marginTop: 6 }}>
                Last checked {ago(status.checkedAt) || status.checkedAt}
              </div>
            )}
          </div>

          <div className="sys-updates-box">
            <div className="sys-updates-label">Latest GitHub Release</div>
            {latest ? (
              <>
                <div className="sys-updates-row">
                  <strong>{latest.tag}</strong>
                  {latest.publishedAt && (
                    <span className="muted-meta">{ago(latest.publishedAt) || latest.publishedAt}</span>
                  )}
                  {safeHtmlUrl && (
                    <a
                      href={safeHtmlUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="sys-link-btn"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    >
                      <span>View on GitHub</span>
                      <ExternalLink size={11} />
                    </a>
                  )}
                </div>
                <div className="sys-updates-meta">
                  {latest.sha ? (
                    <>
                      <span>Commit </span>
                      <code title={latest.sha}>{short(latest.sha)}</code>
                    </>
                  ) : (
                    <span>SHA not reported</span>
                  )}
                </div>
                {latest.body && (
                  <pre className="sys-updates-notes">{latest.body}</pre>
                )}
              </>
            ) : (
              <div className="muted-meta">
                No release fetched yet. Click <strong>Check now</strong> to query GitHub Releases.
              </div>
            )}
          </div>
        </div>
      )}

      {prepared && (
        <div className={prepared.status === 'ready' ? 'sys-banner sys-banner-ok' : 'sys-banner sys-banner-warn'}>
          <div className="sys-banner-left">
            {prepared.status === 'ready' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
            <span>
              {prepared.status === 'ready'
                ? `Release ${prepared.tag || short(prepared.sha)} is verified and ready. Use "Approve activation" in the Releases list below to switch.`
                : prepared.status === 'active'
                  ? `Release ${prepared.tag || short(prepared.sha)} is active.`
                  : `Prepared release ${prepared.tag || short(prepared.sha)} status: ${prepared.status}${prepared.error ? ` — ${prepared.error}` : ''}`}
            </span>
          </div>
        </div>
      )}

      <form className="sys-updates-form" onSubmit={(e) => void handleSaveSettings(e)}>
        <div className="sys-updates-label">Update Settings</div>
        <div className="sys-updates-form-grid">
          <label className="sys-field">
            <span>Upstream repository (owner/name)</span>
            <input
              type="text"
              className="input"
              value={repo}
              disabled={Boolean(envOverrides.repo)}
              onChange={(e) => { formDirtyRef.current = true; setRepo(e.target.value); }}
              placeholder="dominikandreas/Orchestra"
            />
            {envOverrides.repo && <small className="muted-meta">Set by ORCHESTRA_UPDATE_REPO</small>}
          </label>

          <label className="sys-field">
            <span>Check interval (hours)</span>
            <input
              type="number"
              className="input"
              min={1}
              max={168}
              value={intervalHours}
              onChange={(e) => { formDirtyRef.current = true; setIntervalHours(Number(e.target.value)); }}
            />
          </label>

          <label className="sys-field">
            <span>
              <KeyRound size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              GitHub token (optional, write-only)
            </span>
            <input
              type="password"
              className="input"
              value={tokenInput}
              disabled={Boolean(envOverrides.token)}
              onChange={(e) => {
                formDirtyRef.current = true;
                setTokenInput(e.target.value);
                if (e.target.value) setClearToken(false);
              }}
              placeholder={settings?.hasToken ? 'Token configured (leave blank to keep)' : 'ghp_... or fine-grained PAT'}
              autoComplete="new-password"
            />
            {envOverrides.token ? (
              <small className="muted-meta">Set by ORCHESTRA_UPDATE_TOKEN</small>
            ) : settings?.hasToken ? (
              <label className="sys-checkbox-inline">
                <input
                  type="checkbox"
                  checked={clearToken}
                  onChange={(e) => { formDirtyRef.current = true; setClearToken(e.target.checked); }}
                />
                <span>Clear stored token</span>
              </label>
            ) : null}
          </label>
        </div>

        <div className="sys-updates-form-footer">
          <label className="sys-checkbox-inline">
            <input
              type="checkbox"
              checked={enabled}
              disabled={Boolean(envOverrides.enabled)}
              onChange={(e) => { formDirtyRef.current = true; setEnabled(e.target.checked); }}
            />
            <span>Enable background update checks</span>
            {envOverrides.enabled && <small className="muted-meta">(ORCHESTRA_UPDATE_ENABLED)</small>}
          </label>

          <button type="submit" className="btn btn-sm" disabled={saving}>
            {saving ? <Spinner size={12} /> : <Save size={13} />}
            <span>{saving ? 'Saving…' : 'Save settings'}</span>
          </button>
        </div>
      </form>

      <div className="sys-updates-manual">
        <div className="sys-updates-label">
          <Terminal size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
          Manual update commands
        </div>
        <div className="sys-updates-cmd-row">
          <span className="muted-meta">Git checkout:</span>
          <code className="sys-updates-cmd">{gitUpdateCmd}</code>
          <CopyButton text={gitUpdateCmd} label="Copy git update command" />
        </div>
        {tarballUpdateCmd && (
          <div className="sys-updates-cmd-row">
            <span className="muted-meta">Release tarball:</span>
            <code className="sys-updates-cmd">{tarballUpdateCmd}</code>
            <CopyButton text={tarballUpdateCmd} label="Copy tarball update command" />
          </div>
        )}
      </div>
    </section>
  );
}
