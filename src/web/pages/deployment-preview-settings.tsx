import React, { useEffect, useState } from 'react';
import { MAX_PREVIEW_BASE_ORIGIN_LENGTH, type DeploymentPreviewSettings } from '../../shared/deployment-preview-settings';
import { api } from '../lib';
import { ErrorNote, Field, useWorkspace } from '../ui';

const PATH = '/settings/deployment-previews';

function describeEffective({ effective }: DeploymentPreviewSettings): string {
  switch (effective.mode) {
    case 'origin': return `Per-deployment origins: ${effective.baseOrigin} (${effective.source === 'settings' ? 'saved setting' : 'environment fallback'}).`;
    case 'shared-sandbox': return 'Environment fallback: shared preview origin with a restrictive sandbox.';
    case 'same-origin': return 'Environment fallback: legacy dashboard-origin previews are explicitly enabled in the server environment.';
    case 'invalid': return `Invalid ${effective.source === 'settings' ? 'saved setting' : 'environment fallback'}; preview routing is blocked.`;
    case 'unconfigured': return 'No preview origin configured in Settings or the environment.';
  }
}

export function DeploymentPreviewSettingsPanel() {
  const { notify } = useWorkspace();
  const [settings, setSettings] = useState<DeploymentPreviewSettings | null>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  function apply(next: DeploymentPreviewSettings) {
    setSettings(next);
    setValue(next.savedBaseOrigin ?? '');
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
      apply(await api(PATH, 'PUT', { baseOrigin }));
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
      <p>Set the public base URL for this installation. Each deployment and console web preview gets its own hostname under this base, separate from the Orchestra dashboard.</p>
      <p className="muted"><strong>Local:</strong> Use <code>http://localhost:4311</code> for the default local HTTP preview listener. Use its actual port if different.</p>
      <p className="muted"><strong>Hosted:</strong> Use a dedicated base such as <code>https://preview.example.com</code> and configure <code>ORCHESTRA_BASE_URL</code> for the dashboard. Configure wildcard DNS and a TLS certificate for <code>*.preview.example.com</code> on your reverse proxy. Route HTTP and WebSocket traffic to the preview listener, preserving the public Host header.</p>
      <p className="muted">Saving or clearing updates new links and requests without restarting Orchestra. It does not configure DNS, TLS, a reverse proxy, or change the listener's bind address, port or TLS. Reopen previews from Orchestra after changing the origin.</p>
      {settings ? (
        <form className="stack-md" onSubmit={e => { e.preventDefault(); void save(value); }}>
          <div role="status">{describeEffective(settings)}</div>
          {settings.effective.mode === 'invalid' && <ErrorNote>{settings.effective.error}</ErrorNote>}
          <Field label="Preview base origin" hint="Enter only an HTTP(S) URL with a DNS hostname and optional port. Leave the wildcard and any path out.">
            <input value={value} onChange={e => setValue(e.target.value)} disabled={busy} placeholder="http://localhost:4311" maxLength={MAX_PREVIEW_BASE_ORIGIN_LENGTH} spellCheck={false} autoCapitalize="none" />
          </Field>
          <div className="form-actions">
            <button type="button" className="btn" disabled={busy || settings.effective.source !== 'settings'} onClick={() => void save(null)}>Clear override</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !value.trim() || value === settings.savedBaseOrigin}>Save origin</button>
          </div>
          <small className="muted">Clearing restores environment configuration. If none is set, deployment links remain unavailable.</small>
        </form>
      ) : error ? <button type="button" className="btn" onClick={() => setLoadAttempt(n => n + 1)}>Retry</button> : <p role="status">Loading preview settings…</p>}
      <ErrorNote>{error}</ErrorNote>
    </section>
  );
}
