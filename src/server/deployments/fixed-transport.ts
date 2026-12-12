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
  if (Date.now() >= deadline || signal.aborted) throw Error('Preview request expired');
  // Use the immutable ID returned by docker run, not the reusable name, host
  // port, or container IP. Docker exec either enters THAT container or fails.
  const child = Bun.spawn(['docker', 'exec', '--workdir', '/', containerId, 'bun', '--no-env-file', '-e', relay,
    String(port), method, path, String(deadline)], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env: process.env });
  const reader = child.stdout.getReader();
  let reaped = false;
  const exited = child.exited.then(code => { reaped = true; return code; });
  let cleanup: Promise<void> | undefined;
  const close = () => cleanup ??= (async () => {
    signal.removeEventListener('abort', stop);
    if (!reaped) {
      try { child.kill('SIGKILL'); } catch { /* still wait for exit */ }
    }
    await reader.cancel().catch(() => {});
    const code = await exited;
    // Killing/reaping the attached CLI does not prove that the in-container
    // exec stopped. Only normal completion lets us reuse the slot early. On
    // unconfirmed exit, reserve it through the relay's own absolute deadline.
    if (code !== 0 && deadline > Date.now()) {
      await new Promise<void>(resolve => setTimeout(resolve, deadline - Date.now()).unref());
    }
  })();
  const stop = () => { void close().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  void exited.catch(stop);
  const checkDeadline = () => {
    if (Date.now() >= deadline || signal.aborted) throw Error('Preview request expired');
  };

  async function response() {
    let header = Buffer.alloc(0);
    while (true) {
      const { done, value } = await reader.read();
      checkDeadline();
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
          const next = await reader.read();
          checkDeadline();
          if (next.done) break;
          yield next.value;
        }
        if (await exited !== 0) throw Error('Preview transport interrupted');
        checkDeadline();
      }
      return { status: meta[0], contentType: meta[1], encoding: meta[2] as string | null, body: body() };
    }
  }
  return { response, close, checkDeadline };
}
