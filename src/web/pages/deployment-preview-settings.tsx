import React, { useEffect, useState } from 'react';
import { MAX_PREVIEW_BASE_ORIGIN_LENGTH, type DeploymentPreviewSettings } from '../../shared/deployment-preview-settings';
import { api } from '../lib';
import { ErrorNote, Field, useWorkspace } from '../ui';

const PATH = '/settings/deployment-previews';

function describeEffective({ effective }: DeploymentPreviewSettings): string {
  switch (effective.mode) {
    case 'origin': return `Per-deployment origins: ${effective.baseOrigin} (${effective.source === 'settings' ? 'saved setting' : 'environment fallback'}).`;
    case 'fixed': return `Fixed hostname: ${effective.baseOrigin} (restricted interactive preview).`;
    case 'invalid': return `Invalid ${effective.source === 'settings' ? 'saved setting' : 'environment fallback'}; previews are unavailable from this dashboard.`;
    case 'unconfigured': return 'No preview origin configured in Settings or the environment.';
  }
}

export function DeploymentPreviewSettingsPanel() {
  const { notify, refresh } = useWorkspace();
  const [settings, setSettings] = useState<DeploymentPreviewSettings | null>(null);
  const [value, setValue] = useState('');
  const [mode, setMode] = useState<'origin' | 'fixed'>('origin');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  function apply(next: DeploymentPreviewSettings) {
    setSettings(next);
    setValue(next.savedBaseOrigin ?? '');
    setMode(next.savedMode ?? 'origin');
  }

  useEffect(() => {
    let active = true;
    setError('');
    api(PATH).then((next: DeploymentPreviewSettings) => {
      if (active) apply(next);
    }).catch((err: Error) => {
      if (active) setError(err.message);
    });
    return () => { active = false; };
  }, [loadAttempt]);

  async function save(baseOrigin: string | null) {
    setBusy(true);
    setError('');
    try {
      apply(await api(PATH, 'PUT', { baseOrigin, mode }));
      await refresh().catch(() => {});
      notify(baseOrigin === null ? 'Deployment preview override cleared.' : 'Deployment preview origin saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the deployment preview setting.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="sys-section-card stack-md">
      <h2 className="section-title">Deployment Previews</h2>
      <p>Set the isolated public base URL for this installation. By default, each deployment and console web preview gets its own hostname under this base, separate from the Orchestra dashboard.</p>
      <p className="muted"><strong>Per-deployment, local:</strong> Use <code>http://localhost:4311</code> for the default local HTTP preview listener. Open the dashboard directly on its loopback listener port and use the preview listener’s actual scheme and port.</p>
      <p className="muted"><strong>Per-deployment, hosted:</strong> Use a dedicated base such as <code>https://preview.example.com</code> and set <code>ORCHESTRA_BASE_URL</code> to the dashboard URL users open, including any non-default public port. This is also required for local port forwarding or proxying. Configure wildcard DNS and a TLS certificate for <code>*.preview.example.com</code> on your reverse proxy. Route HTTP and WebSocket traffic to the preview listener, preserving the public Host header.</p>
      <p className="muted">Saving or clearing updates new links and requests without restarting Orchestra. It does not configure DNS, TLS, a reverse proxy, or change the listener's bind address, port or TLS. Reopen previews from Orchestra after changing the origin. Previously shared or dashboard-origin links no longer work.</p>
      {settings ? (
        <form className="stack-md" onSubmit={e => { e.preventDefault(); void save(value); }}>
          <div role="status">{describeEffective(settings)}</div>
          {settings.effective.mode === 'invalid' && <ErrorNote>{settings.effective.error}</ErrorNote>}
          <Field label="Preview isolation mode">
            <select value={mode} disabled={busy} onChange={e => setMode(e.target.value === 'fixed' ? 'fixed' : 'origin')}>
              <option value="origin">Per-deployment origins (default)</option>
              <option value="fixed">Fixed hostname — restricted interactive preview</option>
            </select>
          </Field>
          {mode === 'fixed' && <div className="stack-md">
            <p><strong>Restricted compatibility:</strong> This shares one network hostname, not one app origin. Apps run in an opaque sandbox with no unsandboxed fallback. Use only a fresh, dedicated HTTPS hostname, one DNS record, and one ordinary TLS certificate. Set <code>ORCHESTRA_BASE_URL</code> to the separate dashboard URL and route this exact Host to the preview listener without rewriting paths or logging them.</p>
            <p>Use a production build with relative assets and read-only requests within its preview prefix. Root-relative URLs, app cookies and storage, redirects, service workers, WebSockets, dev-server HMR, and console web previews are unsupported. Dashboard terminals are unchanged. Fixed hostname routing requires local Docker Engine access over a Unix socket, Bun in the deployment image, and a workload listening on container loopback. A relay that does not exit can hold capacity until the deployment container is removed. Restart older deployments and reopen from Orchestra when access expires.</p>
          </div>}
          <Field label={mode === 'fixed' ? 'Fixed HTTPS origin' : 'Preview base origin'} hint="Enter a DNS hostname and optional port in an origin URL. Leave the wildcard and any path out.">
            <input value={value} onChange={e => setValue(e.target.value)} disabled={busy} placeholder={mode === 'fixed' ? 'https://orchestra-previews.example.com' : 'http://localhost:4311'} maxLength={MAX_PREVIEW_BASE_ORIGIN_LENGTH} spellCheck={false} autoCapitalize="none" />
          </Field>
          <div className="form-actions">
            <button type="button" className="btn" disabled={busy || settings.effective.source !== 'settings'} onClick={() => void save(null)}>Clear override</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !value.trim() || (value === settings.savedBaseOrigin && mode === (settings.savedMode ?? 'origin') && settings.effective.mode !== 'invalid')}>Save origin</button>
          </div>
          <small className="muted">Clearing restores the isolated preview base configured in the environment. If none is set, deployment links remain unavailable.</small>
        </form>
      ) : error ? <button type="button" className="btn" onClick={() => setLoadAttempt(n => n + 1)}>Retry</button> : <p role="status">Loading preview settings…</p>}
      <ErrorNote>{error}</ErrorNote>
    </section>
  );
}
