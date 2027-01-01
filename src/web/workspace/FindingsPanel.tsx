import React, { useEffect, useState } from 'react';
import type { Finding } from '../../shared/api-types';
import { emitInvalidate, onInvalidate } from '../lib';
import type { ContextInspectorProps } from './context-inspector-parts';
import './workspace-setup.css';
import './findings.css';

type Props = Pick<ContextInspectorProps, 'api' | 'canEdit' | 'isAdmin' | 'onOpenChange' | 'onOpenJob'> & {
  projectId?: string;
  inbox?: boolean;
  scopeLabel?: (f: Finding) => string;
  onUsePrompt?: (text: string, f: Finding) => void | Promise<void>;
};

function ProposalCard({
  f,
  api,
  isAdmin,
  canEdit,
  onUsePrompt,
  onOpenChange,
  onOpenJob,
  scopeLabel,
  applied
}: Props & {
  f: Finding;
  applied: (result: Finding) => void;
}) {
  const [draft, setDraft] = useState<{
    title: string;
    summary: string;
    rationale: string;
    action: string;
    expectedUpdated: string;
  }>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const action = JSON.stringify(f.action, null, 2);
  const prompt = `Discuss proposal ${f.id} (${f.title}) in project ${f.projectId}. Review the evidence and suggest refinements without executing anything.`;
  const adminOnly = f.action.type === 'update_repo_settings' && !isAdmin;
  async function run(task: () => Promise<void> | void) {
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function mutate(body: object, apply = false) {
    return run(async () => {
      const saved = await api(`/findings/${f.id}${apply ? '/apply' : ''}`, apply ? 'POST' : 'PATCH', {
        expectedUpdated: f.updated,
        ...body
      });
      setDraft(undefined);
      setNote('');
      if (apply) applied(saved);
      emitInvalidate({ kinds: ['findings', ...(apply ? ['changes', 'repos', 'resources', 'projects'] : [])] });
    });
  }
  const discuss = (detail = '') => run(() => onUsePrompt?.(`${prompt}${detail}`, f));
  const refs = Object.entries(f.evidence).flatMap(([kind, values]) => {
    const labels: string[] = Array.isArray(values) ? values : Object.entries(values).map(([k, v]) => `${k}: ${v}`);
    return labels.map((value, i) => (
      <button
        key={`${kind}-${i}`}
        title={`${kind}: ${value}`}
        onClick={() => {
          if (kind === 'changeIds') onOpenChange?.(value);
          else if (kind === 'jobIds') onOpenJob?.(value);
          else void discuss(` Focus on ${kind}: ${value}`);
        }}
      >
        {kind.replace(/Ids$/, '')}: {value}
      </button>
    ));
  });
  return (
    <fieldset className="ws-setup-card" disabled={busy}>
      <div className="ws-setup-row">
        {scopeLabel && <strong>{scopeLabel(f)}</strong>}
        {[f.category, f.severity, f.status].map((label) => (
          <span className="ws-setup-chip" key={label} data-severity={label}>
            {label.replaceAll('_', ' ')}
          </span>
        ))}
      </div>
      {draft ? (
        <>
          <label>
            Title
            <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
          </label>
          <label>
            Summary
            <textarea
              rows={3}
              value={draft.summary}
              onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
            />
          </label>
          <label>
            Rationale
            <textarea value={draft.rationale} onChange={(e) => setDraft({ ...draft, rationale: e.target.value })} />
          </label>
          <label>
            Action (JSON)
            <textarea rows={7} value={draft.action} onChange={(e) => setDraft({ ...draft, action: e.target.value })} />
          </label>
          <div className="ws-setup-row">
            <button
              className="ws-setup-primary"
              onClick={() => {
                try {
                  void mutate({ ...draft, action: JSON.parse(draft.action) });
                } catch {
                  setError('Enter valid JSON for the action.');
                }
              }}
            >
              Save edits
            </button>
            <button
              onClick={() => {
                setDraft(undefined);
                setError('');
              }}
            >
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <h3>{f.title}</h3>
          <p>{f.summary}</p>
          {f.rationale && (
            <p>
              <strong>Why:</strong> {f.rationale}
            </p>
          )}
          {refs.length > 0 && <div className="ws-setup-row">{refs}</div>}
          <details open={f.action.type !== 'note'}>
            <summary>Inspect · {f.action.type.replaceAll('_', ' ')}</summary>
            {f.repoId && !('repoId' in f.action) && <p>Repository: {f.repoId}</p>}
            <pre>{action}</pre>
          </details>
          {f.feedback.note && <p>Feedback: {f.feedback.note}</p>}
          {f.execution.summary && <p>{f.execution.summary}</p>}
          {f.execution.spawnedChangeId && (
            <button onClick={() => onOpenChange?.(f.execution.spawnedChangeId!)}>Open change</button>
          )}
          {canEdit && f.status === 'open' && (
            <input
              aria-label="Decision note"
              placeholder="Optional feedback for dismiss or snooze"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
          <div className="ws-setup-row">
            {canEdit && f.status === 'open' && (
              <>
                <button
                  className="ws-setup-primary"
                  disabled={adminOnly}
                  title={adminOnly ? 'Administrator required' : undefined}
                  onClick={() => mutate({}, true)}
                >
                  {f.action.type === 'plan_change' ? 'Start Change' : 'Apply'}
                </button>
                <button
                  onClick={() =>
                    setDraft({
                      title: f.title,
                      summary: f.summary,
                      rationale: f.rationale ?? '',
                      action,
                      expectedUpdated: f.updated
                    })
                  }
                >
                  Edit
                </button>
                <button onClick={() => mutate({ status: 'dismissed', note })}>Dismiss</button>
                <button
                  onClick={() =>
                    mutate({ status: 'snoozed', note, snoozedUntil: new Date(Date.now() + 86400000).toISOString() })
                  }
                >
                  Snooze 1 day
                </button>
              </>
            )}
            {canEdit && f.status !== 'open' && !f.execution.appliedAt && (
              <button onClick={() => mutate({ status: 'open' })}>Reopen</button>
            )}
            {canEdit && onUsePrompt && <button onClick={() => discuss()}>Discuss</button>}
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}

export function FindingsPanel(props: Props) {
  const { api, projectId, inbox, onOpenChange } = props;
  const [items, setItems] = useState<Finding[]>();
  const [status, setStatus] = useState('open');
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<Finding>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let generation = 0;
    const load = async () => {
      const seq = ++generation;
      try {
        const params = new URLSearchParams({ status, limit: inbox ? '5' : '100' });
        if (projectId) params.set('projectId', projectId);
        const result = await api(`/findings?${params}`);
        if (generation === seq) {
          setItems(result.items);
          setError('');
        }
      } catch (e) {
        if (generation === seq) {
          setItems([]);
          setError((e as Error).message);
        }
      }
    };
    void load();
    const unsubscribe = onInvalidate(['findings'], load);
    const timer = setInterval(load, 60000);
    return () => {
      generation++;
      unsubscribe();
      clearInterval(timer);
    };
  }, [api, projectId, inbox, status, refresh]);
  if (inbox && !items?.length && !receipt && !error) return null;
  return (
    <section aria-label="Proposals" className="findings ws-setup-pane ws-setup-content">
      <div className="ws-setup-row">
        <h3>{inbox ? 'Insights / Proposals' : 'Proposals'}</h3>
        {!inbox && (
          <select
            aria-label="Proposal status"
            value={status}
            onChange={(e) => {
              setItems(undefined);
              setStatus(e.target.value);
            }}
          >
            {['open', 'snoozed', 'dismissed', 'accepted', 'resolved'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        )}
        <button onClick={() => setRefresh((n) => n + 1)}>Refresh</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {receipt && (
        <div role="status" className="ws-setup-row">
          {receipt.title}: {receipt.execution.summary}
          {receipt.execution.spawnedChangeId && (
            <button onClick={() => onOpenChange?.(receipt.execution.spawnedChangeId!)}>Open change</button>
          )}
          <button onClick={() => setReceipt(undefined)}>Close</button>
        </div>
      )}
      {!items
        ? 'Loading…'
        : !items.length && !error
          ? `No ${status} proposals.`
          : items.map((f) => <ProposalCard key={f.id} {...props} f={f} applied={setReceipt} />)}
    </section>
  );
}
