import React, { useState } from 'react';
import { Status } from '../ui';
import { localTimestamp } from '../lib';
import { Hash, Changes, Timeout, timeoutData, type Target } from './shared';
import { Diagnostics } from './logs';

function Settings({ target }: { target: Target }) {
  const { d, api, base, ask, run, busy } = target;
  const fields = [
    ['readTimeoutSeconds', 'Read', 5, 300, 30],
    ['deployTimeoutSeconds', 'Deploy', 30, 7200, 900],
    ['idleTimeoutSeconds', 'Idle (0 disables)', 0, 3600, 0]
  ] as const;
  return (
    <div className="ext-box">
      <h3>Settings</h3>
      <p>Timeouts in seconds. Saving preserves connection approval.</p>
      <form
        className="ext-row"
        onSubmit={(e) => {
          e.preventDefault();
          const inputs = e.currentTarget.elements;
          const data = Object.fromEntries(
            fields.map(([key]) => [key, (inputs.namedItem(key) as HTMLInputElement).valueAsNumber])
          );
          void run(() => api(base + '/settings', 'PATCH', data));
        }}
      >
        {fields.map(([key, label, min, max, fallback]) => (
          <label key={key} className="field">
            {label}
            <input key={d[key] ?? fallback} required type="number" name={key} min={min} max={max} defaultValue={d[key] ?? fallback} />
          </label>
        ))}
        <button className="btn" disabled={busy}>
          Save settings
        </button>
      </form>
      <label className="field">
        Host mutation policy
        <select
          value={d.policy || 'manual'}
          disabled={busy}
          onChange={(e) => {
            const policy = e.target.value;
            const save = () => api(base + '/policy', 'PATCH', { policy });
            if (policy === 'yolo')
              ask(
                'Enable YOLO?',
                'Deploy requests execute without per-operation approval when repository autonomy is Auto. Exact connection approval is still required.',
                'Enable YOLO',
                save
              );
            else void run(save);
          }}
        >
          <option value="manual">Manual</option>
          <option value="yolo">YOLO</option>
        </select>
      </label>
    </div>
  );
}
export function Header({ target, rollback }: { target: Target; rollback?: () => void }) {
  const { d, admin, api, base, busy, approved, jobs, openJob, run, remove } = target;
  const [revision, setRevision] = useState(''),
    [lines, setLines] = useState(100),
    [settings, toggle] = useState(false);
  const g = d.git || {}, h = d.lastHealth;
  const deploy = (revision: string, options = {}) =>
    run(() => api(base + '/operations', 'POST', { operation: 'deploy', revision, ...options }));
  const blocked = busy || !approved;
  return (
    <div className="card padded stack-md">
      <div className="ext-row">
        <h2>{d.name || 'Deployment'}</h2>
        <Status value={d.status} />
        <span className="status">{d.policy === 'yolo' ? 'YOLO' : 'Manual'}</span>
        {h ? (
          <>
            <span className={'status tone-' + (h.healthy == null ? 'neutral' : h.healthy ? 'ok' : 'bad')}>
              {h.healthy == null ? String(h.state || h.status || 'Unknown') : h.healthy ? 'Healthy' : 'Unhealthy'}
            </span>
            Checked {localTimestamp(h.checkedAt || h.finished)}
          </>
        ) : (
          <span className="muted">Health not checked</span>
        )}
      </div>
      {h && <Diagnostics data={h} />}
      <div className="ext-grid">
        <div className="ext-box">
          Running · last deployed
          <p>
            <Hash value={d.lastDeployedRevision || g.lastDeployedCommit?.sha} /> {g.lastDeployedCommit?.title}
          </p>
        </div>
        <div className="ext-box">
          Base HEAD · {g.branch}
          <p>
            <Hash value={g.head} /> {g.headCommit?.title}
          </p>
        </div>
      </div>
      <div className="ext-row">
        <strong>
          {g.commitsAhead === 0 && g.commitsBehind === 0
            ? 'Up to date'
            : [
                g.commitsAhead > 0 && `${g.commitsAhead} commits ahead`,
                g.commitsBehind > 0 && `${g.commitsBehind} behind`
              ]
                .filter(Boolean)
                .join(' · ') || 'Drift unknown'}
        </strong>
        {admin && (
          <button className="btn btn-primary" disabled={blocked || !g.head} onClick={() => void deploy(g.head)}>
            Deploy latest
          </button>
        )}
      </div>
      {(g.diffStats || g.pendingCommits?.length > 0) && (
        <details>
          <summary>Pending commits</summary>
          <Changes commits={g.pendingCommits} stats={g.diffStats} />
        </details>
      )}
      <div className="ext-row">
        {['Status', 'Inspect', 'Logs'].map((label) => (
          <button
            className="btn"
            key={label}
            disabled={blocked || (label === 'Logs' && (!Number.isInteger(lines) || lines < 1 || lines > 500))}
            onClick={() =>
              void run(() =>
                api(base + '/operations', 'POST', {
                  operation: label.toLowerCase(),
                  lines: label === 'Logs' ? lines : 100
                })
              )
            }
          >
            {label}
          </button>
        ))}
        <label>
          Log lines (1–500){' '}
          <input type="number" min="1" max="500" value={lines} onChange={(e) => setLines(Number(e.target.value))} />
        </label>
        {admin && (
          <>
            <button className="btn" disabled={blocked || !rollback} onClick={rollback}>
              Rollback
            </button>
            <button className="btn" aria-expanded={settings} onClick={() => toggle(!settings)}>
              Settings
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={remove}>
              Delete
            </button>
          </>
        )}
        {[d.jobId, d.pendingJobId].map((id, i) => {
          const job = jobs.find((j) => j.id === id);
          return (
            id && (
              <React.Fragment key={i}>
                <button className="btn" onClick={() => openJob(id)}>
                  {i ? 'Revision job' : 'Onboarding job'} · {job?.status || 'View'}
                </button>
                {job?.error && <span role="alert">{job.error}</span>}
              </React.Fragment>
            )
          );
        })}
      </div>
      {admin && settings && <Settings target={target} />}
      {admin && (
        <details>
          <summary>Deploy explicit SHA</summary>
          <p>Runs approved host code and may build or restart the service.</p>
          <form
            className="ext-row"
            onSubmit={(e) => {
              e.preventDefault();
              void deploy(revision, timeoutData(e.currentTarget));
            }}
          >
            <label className="field">
              Explicit repository commit SHA
              <input
                required
                pattern="([0-9a-f]{40}|[0-9a-f]{64})"
                value={revision}
                onChange={(e) => setRevision(e.target.value)}
              />
            </label>
            <button className="btn" type="button" disabled={!g.head} onClick={() => setRevision(g.head)}>
              Use HEAD
            </button>
            <Timeout />
            <button className="btn btn-primary" disabled={blocked || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)}>
              Request deployment
            </button>
          </form>
        </details>
      )}
    </div>
  );
}
