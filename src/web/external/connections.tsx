import React, { useEffect, useRef, useState } from 'react';
import { type Item } from '../lib';
import { Status } from '../ui';
import { Hash, type Target } from './shared';

function Diff({ data }: { data: Item }) {
  return (
    <div>
      <h4>Changes from active</h4>
      {data.notesChanged && (
        <p>
          Notes: {data.from?.notes} → {data.to?.notes}
        </p>
      )}
      {data.contractVersionChanged && (
        <p>
          Contract version: {data.from?.contractVersion} → {data.to?.contractVersion}
        </p>
      )}
      {data.checkoutPathsAdded?.map((path: string) => (
        <p key={path} className="ext-add">
          Checkout added: {path}
        </p>
      ))}
      {data.checkoutPathsRemoved?.map((path: string) => (
        <p key={path} className="ext-remove">
          Checkout removed: {path}
        </p>
      ))}
      <pre className="terminal">
        {data.unifiedDiff?.split('\n').map((line: string, i: number) => (
          <span
            key={i}
            className={
              line.startsWith('+')
                ? 'ext-add'
                : line.startsWith('-')
                  ? 'ext-remove'
                  : line.startsWith('@@')
                    ? 'ext-hunk'
                    : ''
            }
          >
            {line}
            {'\n'}
          </span>
        ))}
      </pre>
      {data.truncated && <p className="note">Diff truncated. Review the full content below.</p>}
    </div>
  );
}
function Manifest({ version: v }: { version: Item }) {
  return (
    <>
      <p>
        Version {v.version} · Contract v{v.contractVersion} · SHA-256 <Hash value={v.digest} />
      </p>
      <p>Declared checkouts: {v.checkoutPaths?.join(', ') || 'None'}</p>
      <pre className="terminal">{v.notes}</pre>
    </>
  );
}
function Version({
  target,
  version: v,
  pending = false,
  review = false,
  history = false
}: {
  target: Target;
  version: Item;
  pending?: boolean;
  review?: boolean;
  history?: boolean;
}) {
  const { api, base, d, run, busy, admin } = target;
  const [content, setContent] = useState<string | undefined>(pending ? undefined : v.content),
    [diff, setDiff] = useState<Item>(),
    [error, setError] = useState(''),
    [diffError, setDiffError] = useState(''),
    [checked, setChecked] = useState(false);
  const requested = useRef(false);
  const load = React.useCallback(async () => {
    if (requested.current || content !== undefined) return;
    requested.current = true;
    setError('');
    try {
      const res = await api(`${base}/versions/${v.id}`);
      if (!res.content || (res.digest && res.digest !== v.digest) || (res.id && res.id !== v.id))
        throw Error('Missing or changed connection content. Refresh before approving.');
      setContent(res.content);
    } catch (e) {
      requested.current = false;
      setError((e as Error).message);
    }
  }, [api, base, v.id, v.digest, content]);
  const compare = React.useCallback(async () => {
    setDiffError('');
    try {
      const data = await api(
        `${base}/diff` +
          (pending ? '' : `?fromId=${encodeURIComponent(d.connection.id)}&toId=${encodeURIComponent(v.id)}`)
      );
      if ((data.to?.digest && data.to.digest !== v.digest) || (data.from?.id && data.from.id !== d.connection?.id))
        throw Error('Comparison changed. Refresh to review.');
      setDiff(data);
    } catch (e) {
      setDiffError((e as Error).message);
    }
  }, [api, base, pending, d.connection?.id, v.id, v.digest]);
  useEffect(() => {
    if (pending) void load();
  }, [pending, load]);
  useEffect(() => {
    if (pending) void compare();
  }, [pending, compare]);
  const body = (
    <>
      <Manifest version={v} />
      {history && d.connection && (
        <button className="btn" onClick={() => void compare()}>
          Compare with active
        </button>
      )}
      {diff && <Diff data={diff} />}
      {diffError && (
        <p role="alert">
          {diffError}{' '}
          <button className="btn" onClick={() => void compare()}>
            Retry comparison
          </button>
        </p>
      )}
      {error ? (
        <p role="alert">
          {error}{' '}
          <button className="btn" onClick={() => void load()}>
            Retry content
          </button>
        </p>
      ) : (
        <pre className="terminal">{content ?? 'Loading content…'}</pre>
      )}
      {admin && review && (
        <>
          <p>
            Trusted host JavaScript — review all code, imports, read-only behavior and deployment safety. Approval does
            not execute it.
          </p>
          <label>
            <input
              type="checkbox"
              disabled={!content || !v.digest}
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />{' '}
            I reviewed this exact code and manifest for trusted host execution.
          </label>
          <button
            className="btn btn-primary"
            disabled={busy || !content || !checked || !v.digest}
            onClick={() => void run(() => api(base + '/approve', 'POST', { digest: v.digest }))}
          >
            Approve exact connection
          </button>
        </>
      )}
    </>
  );
  return history ? (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open) void load();
      }}
    >
      <summary>Version {v.version}</summary>
      {body}
    </details>
  ) : (
    body
  );
}
export function Connections({ target }: { target: Target }) {
  const { d, api, base, admin, approved, ask, run, busy } = target;
  const { connection: c, pendingConnection: p } = d;
  return (
    <div className="card padded stack-md">
      {c && (
        <div>
          <h3>{approved ? 'Active approved connection' : 'Connection awaiting approval'}</h3>
          <Version
            key={`${c.id}:${c.digest}:${approved}:${!!p}`}
            version={c}
            target={target}
            review={!approved && !p}
          />
          {admin && approved && (
            <button
              className="btn"
              disabled={busy}
              onClick={() =>
                ask(
                  'Revoke approval',
                  'Block execution until the connection is approved again.',
                  'Revoke approval',
                  () => api(base + '/revoke', 'POST', {})
                )
              }
            >
              Revoke approval
            </button>
          )}
        </div>
      )}
      {d.revisionStatus && d.revisionStatus !== 'idle' && (
        <div>
          Revision <Status value={d.revisionStatus} />
        </div>
      )}
      {p && (
        <div className="ext-box">
          <h3>Pending revision draft</h3>
          <Version key={`${c?.id}:${p.id}:${p.digest}`} version={p} pending review target={target} />
          {admin && (
            <button
              className="btn"
              disabled={busy}
              onClick={() =>
                ask('Discard draft', 'Keep the current connection and discard this draft?', 'Discard draft', () =>
                  api(base + '/draft/discard', 'POST', {})
                )
              }
            >
              Discard draft
            </button>
          )}
        </div>
      )}
      {admin && (
        <details>
          <summary>Revise connection with the agent</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const prompt = (form.elements.namedItem('prompt') as HTMLTextAreaElement).value;
              void run(async () => {
                await api(base + '/revise', 'POST', { prompt });
                form.reset();
              });
            }}
          >
            <label className="field">
              Complete connection instructions
              <textarea name="prompt" required maxLength={20000} />
            </label>
            <p>An active approved connection stays usable until the draft is approved.</p>
            <button className="btn" disabled={busy}>
              Request revised connection
            </button>
          </form>
        </details>
      )}
      <details>
        <summary>Connection revision history</summary>
        {d.versions?.map((v: Item) => (
          <Version key={`${c?.id}:${v.id}:${v.digest}`} version={v} target={target} history />
        ))}
      </details>
    </div>
  );
}
