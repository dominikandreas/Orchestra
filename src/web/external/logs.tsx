import React, { useEffect, useRef, useState, useCallback } from 'react';
import { subscribeSse, type Item } from '../lib';
import { CopyButton } from '../ui';
import { Hash, active, type Target } from './shared';
const fields = ['state', 'healthy', 'status', 'image', 'revision', 'ports', 'uptime', 'containerName'];
const display = (value: unknown) => (typeof value === 'object' ? JSON.stringify(value) : String(value));
function field(key: string, value: unknown) {
  return key === 'revision' && typeof value === 'string' ? <Hash value={value} /> : display(value);
}
export function Diagnostics({ data }: { data: Item }) {
  const rows: Item[] = Array.isArray(data.containers)
    ? data.containers.filter((v: unknown) => v && typeof v === 'object')
    : [];
  const columns = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  return (
    <div className="ext-diagnostics">
      <dl className="ext-grid">
        {fields
          .filter((k) => data[k] != null)
          .map((k) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{field(k, data[k])}</dd>
            </div>
          ))}
      </dl>
      {!!rows.length && (
        <div className="ext-scroll">
          <table>
            <thead>
              <tr>
                {columns.map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {columns.map((k) => (
                    <td key={k}>{r[k] == null ? '—' : field(k, r[k])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details>
        <summary>Raw JSON</summary>
        <pre className="terminal">{JSON.stringify(data, null, 2)}</pre>
      </details>
    </div>
  );
}
// Each keyed operation owns its request stamp, even while collapsed. A new
// snapshot invalidates an older HTTP read so it can't overwrite streamed chunks.
const terminal = (status: string) => !!status && !active(status) && status !== 'awaiting_approval';
export function useOutput({ api, reload }: Target, o: Item, open: boolean) {
  const { id, status, logLength = 0 } = o;
  const [output, setOutput] = useState<Item>({}),
    [connected, setConnected] = useState(false);
  const stamp = useRef<{ status: string; length: number } | undefined>(undefined);
  const path = `/external-operations/${encodeURIComponent(id)}`;
  const load = useCallback(
    async (next = status, force = false) => {
      const old = stamp.current;
      if (!force && old && (old.status === next || (terminal(old.status) && active(next))) && old.length >= logLength)
        return;
      const request = { status: next, length: logLength };
      stamp.current = request;
      setOutput((prev) => ({ ...prev, loading: true, failure: '' }));
      try {
        const response = await api(path + '/log');
        if (stamp.current !== request) return;
        request.length = Math.max(request.length, response.logLength || 0);
        setOutput({ ...response, loading: false });
        if (active(next) && terminal(response.status)) {
          request.status = response.status;
          void reload();
        }
      } catch (e) {
        if (stamp.current !== request) return;
        stamp.current = undefined;
        setOutput((prev) => ({ ...prev, loading: false, failure: (e as Error).message }));
      }
    },
    [api, path, status, logLength, reload]
  );
  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  const streaming = open && active(status) && !terminal(output.status);
  // Summary polling can change the watermark without needing to reconnect.
  const latest = useRef({ load, status, logLength });
  useEffect(() => {
    latest.current = { load, status, logLength };
  }, [load, status, logLength]);
  useEffect(() => {
    if (!streaming) {
      setConnected(false);
      return;
    }
    let alive = true;
    const off = subscribeSse('/api' + path + '/stream', {
      onStatusChange: (value) => {
        if (alive) setConnected(value);
      },
      onEvent: (event, data) => {
        if (!alive) return;
        const { status, logLength, load } = latest.current;
        if (event === 'snapshot') {
          stamp.current = { status: data.status || status, length: data.logLength ?? logLength };
          setOutput(data);
        } else if (event === 'chunk') {
          setOutput((prev) => ({ ...prev, log: ((prev.log || '') + data.chunk).slice(-65536) }));
        } else if (event === 'progress')
          setOutput((prev) => ({ ...prev, progress: data.info ?? data.message ?? data }));
        else if (event === 'status') setOutput((prev) => ({ ...prev, ...data }));
        if ((event === 'snapshot' || event === 'status') && terminal(data.status)) {
          alive = false;
          void load(data.status, true);
          void reload();
        }
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, [streaming, path, reload]);
  return { output, connected, load };
}
export function LogViewer({ o, output, connected }: { o: Item; output: Item; connected: boolean }) {
  const [query, search] = useState(''),
    [paused, pause] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const text: string = output.log ?? o.log ?? '';
  useEffect(() => {
    if (pre.current && !paused) pre.current.scrollTop = pre.current.scrollHeight;
  }, [text, paused]);
  const parts = query ? text.split(new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi')) : [text];
  const code = output.errorCode || o.errorCode || o.status;
  const empty =
    code === 'idle_timed_out'
      ? 'Idle timeout while waiting for output.'
      : code === 'timed_out'
        ? 'Time limit reached before output was recorded.'
        : active(o.status)
          ? 'Waiting for host output…'
          : o.status === 'awaiting_approval'
            ? 'Waiting for approval before execution.'
            : `No log recorded for this ${o.operation} (${o.status}).`;
  const result = output.result ?? o.result;
  return (
    <div className="stack-md">
      {result && ['status', 'inspect'].includes(o.operation) && <Diagnostics data={result} />}
      <div className="ext-row">
        {connected && (
          <span className="status tone-live">
            <i className="dot tone-live pulse" /> Live
          </span>
        )}
        <input
          type="search"
          aria-label="Search logs"
          placeholder="Search logs"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {query && <span>{Math.floor(parts.length / 2)} matches</span>}
        <CopyButton text={text} />
        {paused && (
          <button className="btn" onClick={() => pause(false)}>
            Jump to bottom
          </button>
        )}
      </div>
      {output.progress != null && <p>Progress: {display(output.progress)}</p>}
      {(output.truncated || o.truncated) && <p>Output truncated to the last 64 KiB.</p>}
      {output.failure && <p role="alert">{output.failure}</p>}
      <pre
        className="terminal"
        ref={pre}
        onScroll={(e) => {
          const el = e.currentTarget;
          pause(el.scrollHeight - el.scrollTop - el.clientHeight > 10);
        }}
      >
        {text
          ? parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p))
          : output.loading
            ? 'Loading output…'
            : empty}
      </pre>
    </div>
  );
}
