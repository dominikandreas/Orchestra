import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import {
  MAX_FALLBACK_MODELS,
  fallbackTupleKey,
  type FallbackModelEntry,
  type FallbackModelSettings
} from '../../shared/fallback-models';
import { api, modelsFor, thinkingLabel, thinkingLevels, type Item } from '../lib';
import { ErrorNote, useWorkspace } from '../ui';

const PATH = '/settings/fallback-models';

export function findFallbackDuplicates(entries: FallbackModelEntry[]): Set<number> {
  const seen = new Map<string, number>();
  const dupes = new Set<number>();
  entries.forEach((entry, idx) => {
    if (!entry.connectionId || !entry.model) return;
    const key = fallbackTupleKey(entry);
    const first = seen.get(key);
    if (first !== undefined) {
      dupes.add(first);
      dupes.add(idx);
    } else {
      seen.set(key, idx);
    }
  });
  return dupes;
}

export function FallbackChainEditor({
  entries,
  onChange,
  connections,
  catalog,
  disabled = false
}: {
  entries: FallbackModelEntry[];
  onChange: (next: FallbackModelEntry[]) => void;
  connections: Item[];
  catalog: Item[];
  disabled?: boolean;
}) {
  const connected = useMemo(
    () => connections.filter((c) => c.status === 'connected'),
    [connections]
  );
  const duplicates = useMemo(() => findFallbackDuplicates(entries), [entries]);

  const updateRow = (idx: number, patch: Partial<FallbackModelEntry>) => {
    onChange(entries.map((entry, i) => (i === idx ? { ...entry, ...patch } : entry)));
  };

  const moveRow = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= entries.length) return;
    const copy = [...entries];
    const [moved] = copy.splice(idx, 1);
    copy.splice(target, 0, moved);
    onChange(copy);
  };

  const removeRow = (idx: number) => {
    onChange(entries.filter((_, i) => i !== idx));
  };

  const addRow = () => {
    if (entries.length >= MAX_FALLBACK_MODELS) return;
    const firstConn = connected[0];
    const opts = modelsFor(firstConn, catalog);
    onChange([
      ...entries,
      {
        connectionId: firstConn?.id || '',
        model: opts[0]?.id || ''
      }
    ]);
  };

  return (
    <div className="stack-sm">
      {entries.length === 0 && (
        <p className="muted" style={{ fontSize: 12, margin: 0 }}>
          No fallback models configured.
        </p>
      )}
      {entries.map((entry, idx) => {
        const conn = connections.find((c) => c.id === entry.connectionId);
        const connDisconnected = Boolean(entry.connectionId && (!conn || conn.status !== 'connected'));
        const modelOptions = modelsFor(conn, catalog);
        const hasCurrentModel = Boolean(entry.model && modelOptions.some((m) => m.id === entry.model));
        const isDuplicate = duplicates.has(idx);
        const isAgy = conn?.provider === 'agy';

        return (
          <div key={idx} className="card padded stack-xs">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="tag">#{idx + 1}</span>
              <select
                aria-label={`Fallback connection ${idx + 1}`}
                value={entry.connectionId}
                disabled={disabled}
                style={{ flex: '1 1 160px' }}
                onChange={(e) => {
                  const nextConnId = e.target.value;
                  const nextConn = connections.find((c) => c.id === nextConnId);
                  const nextOpts = modelsFor(nextConn, catalog);
                  updateRow(idx, {
                    connectionId: nextConnId,
                    model: nextOpts[0]?.id || '',
                    thinkingLevel: undefined
                  });
                }}
              >
                <option value="">Select connection…</option>
                {entry.connectionId && connDisconnected && (
                  <option value={entry.connectionId}>
                    {conn ? `${conn.name} (disconnected)` : `${entry.connectionId} (unavailable)`}
                  </option>
                )}
                {connected.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.provider})
                  </option>
                ))}
              </select>

              <select
                aria-label={`Fallback model ${idx + 1}`}
                value={entry.model}
                disabled={disabled || !entry.connectionId}
                style={{ flex: '1 1 180px' }}
                onChange={(e) => updateRow(idx, { model: e.target.value })}
              >
                <option value="">Select model…</option>
                {entry.model && !hasCurrentModel && (
                  <option value={entry.model}>{entry.model} (unavailable)</option>
                )}
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name || m.id}
                  </option>
                ))}
              </select>

              <select
                aria-label={`Fallback thinking level ${idx + 1}`}
                value={entry.thinkingLevel || ''}
                disabled={disabled}
                style={{ flex: '0 1 150px' }}
                onChange={(e) => {
                  const val = e.target.value;
                  updateRow(idx, {
                    thinkingLevel: val ? (val as FallbackModelEntry['thinkingLevel']) : undefined
                  });
                }}
              >
                <option value="">Inherit effort</option>
                {thinkingLevels.map((v) => (
                  <option key={v} value={v}>
                    {thinkingLabel[v]} ({v})
                  </option>
                ))}
              </select>

              <div className="toolbar-actions">
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Move fallback ${idx + 1} up`}
                  title="Move up"
                  disabled={disabled || idx === 0}
                  onClick={() => moveRow(idx, -1)}
                >
                  <ArrowUp size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Move fallback ${idx + 1} down`}
                  title="Move down"
                  disabled={disabled || idx === entries.length - 1}
                  onClick={() => moveRow(idx, 1)}
                >
                  <ArrowDown size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove fallback ${idx + 1}`}
                  title="Remove"
                  disabled={disabled}
                  onClick={() => removeRow(idx)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
            {(isDuplicate || connDisconnected || isAgy) && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                {isDuplicate && (
                  <span style={{ color: 'var(--danger, #c00)' }}>
                    Duplicate connection and model entry.
                  </span>
                )}
                {connDisconnected && (
                  <span className="tag tone-warn">Connection disconnected or unavailable</span>
                )}
                {isAgy && (
                  <span className="tag tone-warn">CLI / Agy model: admin-only jobs (skipped for non-admins)</span>
                )}
              </div>
            )}
          </div>
        );
      })}
      <div>
        <button
          type="button"
          className="btn btn-sm"
          disabled={disabled || entries.length >= MAX_FALLBACK_MODELS || connected.length === 0}
          onClick={addRow}
        >
          <Plus size={13} />
          <span>Add fallback model</span>
        </button>
        <span className="muted-meta" style={{ fontSize: 12, marginLeft: 8 }}>
          {entries.length}/{MAX_FALLBACK_MODELS}
        </span>
      </div>
    </div>
  );
}

export function FallbackModelSettingsPanel() {
  const { state, catalog, notify, refresh } = useWorkspace();
  const [settings, setSettings] = useState<FallbackModelSettings | null>(null);
  const [entries, setEntries] = useState<FallbackModelEntry[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  function apply(next: FallbackModelSettings) {
    setSettings(next);
    setEntries(Array.isArray(next.entries) ? next.entries : []);
  }

  useEffect(() => {
    let active = true;
    setError('');
    api(PATH)
      .then((next: FallbackModelSettings) => {
        if (active) apply(next);
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [loadAttempt]);

  const duplicates = useMemo(() => findFallbackDuplicates(entries), [entries]);
  const hasIncomplete = entries.some((e) => !e.connectionId || !e.model);
  const invalid = duplicates.size > 0 || hasIncomplete;

  async function save(nextEntries: FallbackModelEntry[]) {
    setBusy(true);
    setError('');
    try {
      const cleaned = nextEntries.map((e) => ({
        connectionId: e.connectionId,
        model: e.model,
        ...(e.thinkingLevel ? { thinkingLevel: e.thinkingLevel } : {})
      }));
      const saved = await api(PATH, 'PUT', { entries: cleaned });
      apply(saved);
      await refresh().catch(() => {});
      notify(cleaned.length === 0 ? 'Fallback model chain cleared.' : 'Fallback model chain saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update fallback model settings.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="sys-section-card stack-md">
      <h2 className="section-title">Fallback Models</h2>
      <p>
        Configure the installation-wide ordered fallback chain used when standard jobs hit provider
        rate limits, quota limits, or token throughput limits. Repositories can inherit this list,
        disable fallbacks, or define their own override.
      </p>
      <p className="muted" style={{ fontSize: 12 }}>
        Auto worker-routed jobs (<code>workerRouting</code>) never use fallback chains and always
        stay within their saved worker pool and policy.
      </p>
      {settings ? (
        <form
          className="stack-md"
          onSubmit={(e) => {
            e.preventDefault();
            if (!invalid) void save(entries);
          }}
        >
          <FallbackChainEditor
            entries={entries}
            onChange={setEntries}
            connections={state.connections || []}
            catalog={catalog || []}
            disabled={busy}
          />
          <div className="form-actions">
            <button
              type="button"
              className="btn"
              disabled={busy || (settings.entries.length === 0 && entries.length === 0)}
              onClick={() => void save([])}
            >
              Clear all
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || invalid}
            >
              Save fallback chain
            </button>
          </div>
          {settings.updatedAt && (
            <small className="muted">
              Last updated {new Date(settings.updatedAt).toLocaleString()}
            </small>
          )}
        </form>
      ) : error ? (
        <button type="button" className="btn" onClick={() => setLoadAttempt((n) => n + 1)}>
          Retry
        </button>
      ) : (
        <p role="status">Loading fallback model settings…</p>
      )}
      <ErrorNote>{error}</ErrorNote>
    </section>
  );
}
