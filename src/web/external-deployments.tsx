import React, { useEffect, useRef, useState } from 'react';
import { onInvalidate, type Item } from './lib';
import { Confirm, Status } from './ui';
import { type Props, type Target, write, Timeout, timeoutData } from './external/shared';
import { Header } from './external/header';
import { Connections } from './external/connections';
import { History } from './external/history';
import './external-deployments.css';

export function ExternalDeployments(props: Props) {
  const {
    api,
    deployments,
    repos,
    admin,
    refresh,
    initialDeploymentId = '',
    initialOperationId,
    modal,
    close,
    onSelectTarget,
    notify
  } = props;
  const [operation, setOperation] = useState(initialOperationId);
  const [selected, setSelected] = useState(initialDeploymentId),
    [detail, setDetail] = useState<Item | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [repo, setRepo] = useState(''),
    [name, setName] = useState(''),
    [prompt, setPrompt] = useState(''),
    [dialog, setDialog] = useState<React.ReactNode>(null);
  const reload = useRef<() => Promise<void>>(async () => {});
  const select = (id: string) => {
    setOperation(undefined);
    setSelected(id);
    onSelectTarget?.(id);
  };
  useEffect(() => setSelected(initialDeploymentId), [initialDeploymentId]);
  useEffect(() => setOperation(initialOperationId), [initialOperationId, initialDeploymentId]);
  useEffect(() => {
    let alive = true,
      sequence = 0;
    setDetail(null);
    setError('');
    setDialog(null);
    const update = async () => {
      if (!selected) return;
      const request = ++sequence;
      try {
        const d = await api(`/external-deployments/${encodeURIComponent(selected)}`);
        if (alive && request === sequence) setDetail({ ...d, id: selected });
      } catch (e) {
        if (alive && request === sequence) {
          setDetail(null);
          setError((e as Error).message);
        }
      }
    };
    reload.current = update;
    void update();
    const off = onInvalidate(
      ['externalDeployments', 'externalOperations', 'externalConnections', 'jobs'],
      () => void update()
    );
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void update();
    }, 30000);
    return () => {
      alive = false;
      off();
      clearInterval(timer);
      reload.current = async () => {};
    };
  }, [selected, api]);
  const run: Target['run'] = async (task) => {
    setBusy(true);
    setError('');
    try {
      const current = reload.current;
      const result = (await task()) as Item | undefined;
      await refresh();
      await reload.current();
      if (current === reload.current && result?.deploymentId === selected && result?.operation && result.id) {
        setOperation(result.id);
        onSelectTarget?.(selected, result.id);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const ask: Target['ask'] = (title, body, action, task) => {
    const external = modal && close;
    const node = (
      <Confirm
        title={title}
        body={body}
        danger
        action={action}
        onClose={external ? close : () => setDialog(null)}
        onConfirm={async () => {
          await task();
          await refresh();
          await reload.current();
        }}
      />
    );
    if (external) modal(node);
    else setDialog(node);
  };
  const d = detail?.id === selected ? detail : null;
  const base = `/external-deployments/${encodeURIComponent(selected)}`;
  const target: Target | null = d
    ? {
        ...props,
        d,
        base,
        busy,
        run,
        ask,
        onSelectTarget: (id, op) => {
          setOperation(op);
          onSelectTarget?.(id, op);
        },
        approved: !!d.connection?.digest && d.approvedDigest === d.connection.digest,
        reload: reload.current,
        remove: () =>
          ask('Delete deployment', `Delete ${d.name} and its connection history?`, 'Delete', async () => {
            await api(base, 'DELETE');
            reload.current = async () => {};
            select('');
            notify?.('Deployment deleted');
          })
      }
    : null;
  return (
    <div className="external stack-md">
      <div className="page-heading">
        <div>
          <h1>External deployments</h1>
          <p>Describe a connection. Review the agent's code. Link first; deploy only when explicitly requested.</p>
        </div>
      </div>
      {error && (
        <p role="alert" className="note note-bad">
          {error}
        </p>
      )}
      {admin && (
        <details className="card padded">
          <summary>Connect an existing deployment with a prompt</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const d = await api('/external-deployments', 'POST', { repoId: repo || repos[0]?.id, name, prompt });
                select(d.id);
                setName('');
                setPrompt('');
              });
            }}
          >
            <label className="field">
              Managed repository
              <select required value={repo || (repos && repos[0]?.id) || ''} onChange={(e) => setRepo(e.target.value)}>
                {(repos || []).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Deployment name
              <input required value={name} maxLength={20000} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="field">
              Connection instructions
              <textarea
                required
                rows={5}
                maxLength={20000}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Describe the existing service or platform, location, permissions, read-only inspection and safe update procedure. Do not include secrets."
              />
            </label>
            <p className="muted">
              Creates a tracked agent job, not a deployment or restart. Generated host code cannot run before
              exact-content administrator approval.
            </p>
            <button className="btn btn-primary" disabled={busy || !(repos || []).length}>
              Ask agent to connect
            </button>
          </form>
        </details>
      )}
      <div className="section-heading">
        <h2>Linked deployments</h2>
      </div>
      {!deployments?.length && <p>No external deployments in this project.</p>}
      {!!deployments?.length && (
        <div className="card">
          {deployments.map((row) => {
            const count = (row.id === selected ? d?.pendingApprovalCount : null) ?? row.pendingApprovalCount;
            return (
              <button
                className="list-row"
                key={row.id}
                onClick={() => select(row.id)}
                aria-pressed={selected === row.id}
              >
                <strong>{row.name || 'Deployment'}</strong>
                <small>{repos.find((r) => r.id === row.repoId)?.name}</small>
                {row.status ? <Status value={row.status} /> : 'unknown'}
                {count > 0 && <span className="status tone-warn">{count} pending approval</span>}
              </button>
            );
          })}
        </div>
      )}
      {target && <TargetView key={selected} target={target} operation={operation} />}
      {dialog}
    </div>
  );
}
function TargetView({ target, operation }: { target: Target; operation?: string }) {
  const { d, api, base, ask } = target;
  const revisions = [
    ...new Set<string>(
      [
        d.lastDeployedRevision,
        ...(d.deployOperations || d.operations || [])
          .filter((o: Item) => write(o) && o.status === 'succeeded')
          .map((o: Item) => o.revision)
      ].filter(Boolean)
    )
  ];
  const rollback = (revision?: string) => {
    const form = React.createRef<HTMLFormElement>();
    ask(
      'Rollback deployment',
      <form ref={form} onSubmit={(e) => e.preventDefault()}>
        <label className="field">
          Rollback revision
          <select name="revision" defaultValue={revision}>
            {revisions.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
        <Timeout />
      </form>,
      'Request rollback',
      async () => {
        const el = form.current!;
        if (!el.reportValidity()) throw Error('Check timeout range');
        return api(base + '/rollback', 'POST', {
          revision: (el.elements.namedItem('revision') as HTMLSelectElement).value,
          ...timeoutData(el)
        });
      }
    );
  };
  return (
    <section className="stack-md" aria-label="Deployment detail">
      <Header target={target} rollback={revisions.length ? () => rollback() : undefined} />
      <History target={target} operation={operation} rollback={rollback} />
      <Connections target={target} />
    </section>
  );
}
