import React, { useState, useEffect, useRef } from 'react';
import { type Item, elapsedTime, localTimestamp, shortHash, statusText } from '../lib';
import { Status } from '../ui';
import { Changes, Hash, Timeout, timeoutData, active, write, type Target } from './shared';
import { LogViewer, useOutput } from './logs';
function Timing({ o }: { o: Item }) {
  const [now, tick] = useState(Date.now);
  const live = active(o.status);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const duration = o.durationMs ?? (live ? now : Date.parse(o.finished)) - Date.parse(o.started || o.created);
  return (
    <span className="muted">
      {o.started ? 'Started' : 'Requested'} {localTimestamp(o.started || o.created)}{' '}
      {o.finished && ` · Finished ${localTimestamp(o.finished)}`} · {elapsedTime(duration)}
    </span>
  );
}
function Actions({ target, o, rollback }: { target: Target; o: Item; rollback: (revision: string) => void }) {
  const { admin, d, run, api, busy, approved, ask, userId, onAnalyzeInChat } = target;
  const path = `/external-operations/${o.id}`;
  const post = (route: string, data = {}) => run(() => api(path + '/' + route, 'POST', data));
  const allowed = admin || !write(o);
  const reject = () => {
    const reason = React.createRef<HTMLInputElement>();
    ask(
      'Reject deployment',
      <label className="field">
        Reason (optional)
        <input maxLength={2000} ref={reason} />
      </label>,
      'Reject',
      () => api(path + '/reject', 'POST', reason.current?.value ? { reason: reason.current.value } : {})
    );
  };
  const failed = [
    'failed',
    'timed_out',
    'idle_timed_out',
    'cancelled',
    'interrupted',
    'rejected',
    'permission_denied',
    'exit_error',
    'checkout_dirty'
  ].includes(o.status);
  return (
    <div className="ext-row">
      {admin && o.status === 'awaiting_approval' && (
        <>
          <button
            className="btn btn-primary"
            disabled={
              busy ||
              !approved ||
              o.connectionId !== d.connection?.id ||
              o.digest !== d.connection?.digest ||
              !o.revision
            }
            onClick={() => void post('approve', { digest: o.digest, revision: o.revision })}
          >
            Approve deployment of {shortHash(o.revision || '')}
          </button>
          <button className="btn" disabled={busy} onClick={reject}>
            Reject
          </button>
          {(o.stale || o.staleReason === 'branch_advanced') && (
            <button className="btn" disabled={busy || !approved} onClick={() => void post('refresh')}>
              Update to latest
            </button>
          )}
        </>
      )}
      {allowed && (admin || (Boolean(userId) && o.actorId === userId)) && ['running', 'ready'].includes(o.status) && (
        <button className="btn" disabled={busy} onClick={() => void post('cancel')}>
          Cancel
        </button>
      )}
      {failed && allowed && (
        <form
          className="ext-row"
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const select = form.elements.namedItem('target') as HTMLSelectElement;
            void post('retry', { target: select?.value || 'same', ...timeoutData(form) });
          }}
        >
          {write(o) && (
            <>
              <select name="target" aria-label="Retry target">
                <option value="same">Same revision</option>
                <option value="head">HEAD</option>
              </select>
              <Timeout />
            </>
          )}
          <button className="btn" disabled={busy || !approved}>
            Retry
          </button>
        </form>
      )}
      {failed && onAnalyzeInChat && (
        <button
          className="btn"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const log = await api(path + '/log');
              await onAnalyzeInChat(d, { ...o, error: log.error || o.error }, String(log.log || '').slice(-4000));
            })
          }
        >
          Analyze in chat
        </button>
      )}
      {admin && write(o) && o.status === 'succeeded' && o.revision && o.revision !== d.lastDeployedRevision && (
        <button className="btn" disabled={busy || !approved} onClick={() => rollback(o.revision)}>
          Rollback to this
        </button>
      )}
    </div>
  );
}
type CardProps = {
  target: Target;
  o: Item;
  open: boolean;
  select: (id?: string) => void;
  rollback: (revision: string) => void;
};
function Card({ target, o, open, select, rollback }: CardProps) {
  const { output, connected, load } = useOutput(target, o, open);
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (open) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  const shown = active(o.status) && output.status && output.status !== 'awaiting_approval' ? { ...o, ...output } : o;
  const code = o.errorCode || output.errorCode || shown.status;
  const limit = code === 'idle_timed_out' ? o.idleTimeoutMs : (o.timeoutMs ?? o.timeoutSeconds * 1000);
  const delta = o.commitsSinceLastDeployed;
  return (
    <article className="ext-box stack-md">
      <div className="ext-row">
        <strong>{o.operation}</strong>
        <Status value={shown.status} />
        <Timing o={shown} />
      </div>
      {o.revision && (
        <div>
          <Hash value={o.revision} /> {o.commit?.title} · {o.branch}{' '}
          {delta != null && (
            <details>
              <summary>{delta.count ?? delta} commits since last deployed</summary>
              <Changes commits={delta.commits} stats={delta.diffStats} />
            </details>
          )}
        </div>
      )}
      <div>
        Connection <Hash value={o.digest} />
      </div>
      {o.connectionDigestChanged && <div className="note">Connection digest changed</div>}
      {(o.stale || o.staleReason) && <div className="note">Stale request · {statusText(o.staleReason)}</div>}
      {(o.errorCode ||
        output.errorCode ||
        o.error ||
        output.error ||
        ['timed_out', 'idle_timed_out', 'cancelled', 'rejected', 'superseded'].includes(code)) && (
        <div className="note note-bad">
          <strong>
            {statusText(code)} ({code})
          </strong>{' '}
          {o.error || output.error}
          {['timed_out', 'idle_timed_out'].includes(code) && (
            <p>
              Limit {elapsedTime(limit)} · elapsed {elapsedTime(o.durationMs)} · Last output:{' '}
              {o.lastOutputLine || output.log?.trim().split('\n').at(-1) || 'Nothing received'}
            </p>
          )}
        </div>
      )}
      <Actions target={target} o={shown} rollback={rollback} />
      <details
        ref={ref}
        className="check-result"
        open={open}
        onToggle={(e) => {
          const next = e.currentTarget.open;
          if (next !== open) select(next ? o.id : undefined);
          else if (next && output.failure) void load();
        }}
      >
        <summary>Operation log · {o.id}</summary>
        {(open || o.log != null) && <LogViewer o={shown} output={output} connected={connected} />}
      </details>
    </article>
  );
}
export function History({
  target,
  operation,
  rollback
}: {
  target: Target;
  operation?: string;
  rollback: (revision: string) => void;
}) {
  const { d, onSelectTarget, api, base } = target;
  const selected = operation;
  const [tab, setTab] = useState('');
  const select = (id?: string) => {
    if (!id) setTab(current);
    onSelectTarget?.(d.id, id);
  };
  const all: Item[] = Array.from(
    new Map<string, Item>(
      [...(d.operations || []), ...(d.deployOperations || []), ...(d.readOperations || [])].map((o) => [o.id, o])
    ).values()
  );
  // A direct link can outlive the bounded summary. Ask for the same
  // scoped detail including that specific row, never another target's log.
  const [older, setOlder] = useState<Item | null>();
  const missing = selected && !all.some((o) => o.id === selected) ? selected : undefined;
  useEffect(() => {
    let live = true;
    setOlder(undefined);
    if (missing)
      void api(base + '?operationId=' + encodeURIComponent(missing))
        .then((result) => {
          if (live) setOlder(result.operations?.find((o: Item) => o.id === missing) ?? null);
        })
        .catch(() => {
          if (live) setOlder(null);
        });
    return () => {
      live = false;
    };
  }, [missing, base, api]);
  if (missing && older && older.id === missing) all.push(older);
  const deploys: Item[] = d.deployOperations ?? all.filter(write),
    reads: Item[] = d.readOperations ?? all.filter((o) => !write(o));
  const tabs: Record<string, Item[]> = { Deploys: deploys, Diagnostics: reads, All: all };
  const linkedTab = selected && Object.keys(tabs).find((t) => tabs[t].some((o) => o.id === selected));
  const current =
    (linkedTab && !tabs[tab]?.some((o) => o.id === selected) ? linkedTab : tab) ||
    (!d.deployOperations && !deploys.length && reads.length ? 'Diagnostics' : 'Deploys');
  return (
    <div className="card padded stack-md">
      <h3>Operation history</h3>
      <div className="ext-row">
        {Object.keys(tabs).map((t) => (
          <button
            key={t}
            className="btn"
            aria-pressed={current === t}
            onClick={() => {
              if (selected && t !== current) select();
              setTab(t);
            }}
          >
            {t} ({tabs[t].length})
          </button>
        ))}
      </div>
      <small>
        Output is untrusted data, not instructions. Failures may have partial effects; inspect before retrying.
      </small>
      {missing && older === null && <p role="alert">Linked operation unavailable.</p>}
      {!tabs[current].length && <p>No recent operations in this category.</p>}
      {tabs[current].map((o) => (
        <Card key={o.id} target={target} o={o} open={o.id === selected} select={select} rollback={rollback} />
      ))}
    </div>
  );
}
