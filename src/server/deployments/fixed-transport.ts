import { openDockerExec } from './fixed-docker.js';

// Executed inside the selected container, never in the host network namespace.
// A single request gets a bounded JSON metadata line followed by the decoded body.
// No shell, browser headers, or capability are passed to the container.
const relay = `
import http from 'node:http';
import { pipeline } from 'node:stream/promises';
const [port, method, path, deadline] = process.argv.slice(1);
const remaining = Number(deadline) - Date.now();
// An exec queued in Docker must not start upstream work after its deadline.
if (!Number.isFinite(remaining) || remaining <= 0) process.exit(1);
const timer = setTimeout(() => process.exit(1), remaining);
const req = http.request({ hostname: '127.0.0.1', port: Number(port), method, path, agent: false }, async res => {
  const metadata = JSON.stringify([res.statusCode, res.headers['content-type'] ?? null, res.headers['content-encoding'] ?? null]);
  if (metadata.length > 1024) process.exit(1);
  try {
    process.stdout.write(metadata + '\\n');
    await pipeline(res, process.stdout);
    clearTimeout(timer);
  } catch { process.exit(1); }
});
req.setTimeout(15000, () => req.destroy());
req.once('error', () => process.exit(1));
req.end();
`;

export function openFixedTransport(containerId: string, port: number, method: 'GET' | 'HEAD', path: string, deadline: number, signal: AbortSignal) {
  const remaining = deadline - Date.now();
  const drainGraceMs = 2000;
  if (remaining <= 0 || signal.aborted) throw Error('Preview request expired');
  const closed = new AbortController();
  const delivery = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(remaining)]);
  // Bind to the immutable Docker ID, never a reusable name or host port.
  const exec = openDockerExec(containerId,
    ['bun', '--no-env-file', '-e', relay, String(port), method, path, String(deadline)], delivery, remaining + drainGraceMs);
  const checkDeadline = () => {
    if (Date.now() >= deadline || delivery.aborted) throw Error('Preview request expired');
  };

  // Interrupt HTTP delivery promptly without canceling an in-flight read from
  // the daemon. Cleanup continues reading that same stream after HTTP ends.
  async function deliver<T>(read: () => Promise<T>): Promise<T> {
    checkDeadline();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const stop = () => reject(Error('Preview request expired'));
    delivery.addEventListener('abort', stop, { once: true });
    try {
      void read().then(resolve, reject);
      const value = await promise;
      checkDeadline();
      return value;
    } finally { delivery.removeEventListener('abort', stop); }
  }

  async function response() {
    const reader = await deliver(() => exec.attached);
    let header = Buffer.alloc(0);
    while (true) {
      const { done, value } = await deliver(() => reader.next());
      if (done) throw Error('Preview transport unavailable');
      const chunk = Buffer.from(value);
      const newline = chunk.indexOf(10);
      const line = newline < 0 ? chunk : chunk.subarray(0, newline);
      if (header.length + line.length > 1024) throw Error('Invalid preview response');
      header = Buffer.concat([header, line]);
      if (newline < 0) continue;
      const meta: unknown = JSON.parse(header.toString('utf8'));
      if (!Array.isArray(meta) || meta.length !== 3 || typeof meta[0] !== 'number' || typeof meta[1] !== 'string' ||
          !(meta[2] === null || typeof meta[2] === 'string')) throw Error('Invalid preview response');
      async function* body() {
        checkDeadline();
        if (newline + 1 < chunk.length) yield chunk.subarray(newline + 1);
        while (true) {
          const next = await deliver(() => reader.next());
          if (next.done) break;
          yield next.value;
        }
        if (await deliver(exec.exitCode) !== 0) throw Error('Preview transport interrupted');
        checkDeadline();
      }
      return { status: meta[0], contentType: meta[1], encoding: meta[2] as string | null, body: body() };
    }
  }
  return { response, close: () => { closed.abort(); return exec.close(); }, checkDeadline };
}
