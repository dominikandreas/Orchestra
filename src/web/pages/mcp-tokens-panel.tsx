import React, { useEffect, useState } from 'react';
import { capabilityProfiles } from '../../shared/capability-profile';
import { api, type Item } from '../lib';
import { ErrorNote, Field, useSubmit, useWorkspace } from '../ui';

export function McpTokensPanel() {
  const { state, isAdmin, notify } = useWorkspace();
  const { busy, error, submit, setError } = useSubmit();
  const [tokens, setTokens] = useState<Item[]>([]);
  const [issued, setIssued] = useState<Item | null>(null);
  const [scope, setScope] = useState(state.projects[0]?.id || (isAdmin ? '__global__' : ''));
  const [profile, setProfile] = useState('observer');
  const [label, setLabel] = useState('');
  const [expiry, setExpiry] = useState('');
  const url = `${window.location.origin}/api/mcp`;
  const config = JSON.stringify({ mcpServers: { orchestra: { type: 'http', url,
    headers: { Authorization: `Bearer ${issued?.token || '<token>'}` } } } }, null, 2);
  const copy = (value: string) => submit(async () => {
    await navigator.clipboard.writeText(value);
    notify('Copied to clipboard');
  });
  useEffect(() => {
    let active = true;
    api('/mcp/tokens').then(rows => { if (active) setTokens(rows); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [setError]);

  return <section className="card padded">
    <h2>Orchestra MCP</h2>
    <p>Streamable HTTP · <code>{url}</code></p>
    <p className="muted">Observer is read-only. Steward adds job triage and curation. Orchestrator can also merge, delete changes and deploy. Tokens use your current permissions.</p>
    <form onSubmit={e => {
      e.preventDefault();
      void submit(async () => {
        const row = await api('/mcp/tokens', 'POST', { label, scope, capabilityProfile: profile,
          expiresAt: expiry ? new Date(expiry).toISOString() : undefined });
        setIssued(row);
        setLabel('');
        setTokens(await api('/mcp/tokens'));
      });
    }}>
      <div className="form-grid-2">
        <Field label="Label"><input required maxLength={120} value={label} onChange={e => setLabel(e.target.value)} placeholder="Desktop client"/></Field>
        <Field label="Scope"><select required value={scope} onChange={e => setScope(e.target.value)}>
          {state.projects.map((p: Item) => <option key={p.id} value={p.id}>{p.name}</option>)}
          {isAdmin && <option value="__global__">Global workspace</option>}
        </select></Field>
        <Field label="Capability profile"><select value={profile} onChange={e => setProfile(e.target.value)}>
          {capabilityProfiles.map(p => <option key={p}>{p}</option>)}
        </select></Field>
        <Field label="Expires (optional, local time)"><input type="datetime-local" value={expiry} onChange={e => setExpiry(e.target.value)}/></Field>
      </div>
      <button className="btn btn-primary" disabled={busy || !scope || !label.trim() || !!issued}>Create token</button>
    </form>
    <ErrorNote>{error}</ErrorNote>
    {issued && <div className="card padded">
      <strong>Copy now — this secret will not be shown again.</strong>
      <input readOnly aria-label="New token" value={issued.token} onFocus={e => e.target.select()}/>
      <pre style={{overflowX:'auto'}}>{config}</pre>
      <div className="toolbar-actions">
        <button className="btn" onClick={() => void copy(issued.token)}>Copy token</button>
        <button className="btn" onClick={() => void copy(config)}>Copy client JSON</button>
        <button className="btn" onClick={() => setIssued(null)}>Dismiss</button>
      </div>
    </div>}
    <h3>MCP tokens</h3>
    {tokens.map(t => <article key={t.id} className="card padded">
      <strong>{t.label}</strong> <code>{t.prefix}</code> · {t.capabilityProfile} · {state.projects.find((p: Item) => p.id === t.scope)?.name || t.scope}
      <p className="muted">Created {new Date(t.created).toLocaleString()} · Last used {t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'never'} · Expires {t.expiresAt ? new Date(t.expiresAt).toLocaleString() : 'never'}</p>
      {t.revokedAt ? 'Revoked' : <button className="btn btn-sm" disabled={busy} onClick={() => void submit(async () => {
        await api(`/mcp/tokens/${t.id}`, 'DELETE');
        if (issued?.id === t.id) setIssued(null);
        setTokens(await api('/mcp/tokens'));
      })}>Revoke</button>}
    </article>)}
  </section>;
}
