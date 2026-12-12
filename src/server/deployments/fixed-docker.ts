import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

// Talk to the daemon directly so that a lost attach connection cannot be
// mistaken for an exited exec. Fixed previews only support a local Unix socket.
const api = '/v1.44';
const idPattern = /^[a-f0-9]{64}$/;

function socketPath() {
  const host = process.env.DOCKER_HOST || 'unix:///var/run/docker.sock';
  if ((process.env.DOCKER_CONTEXT && process.env.DOCKER_CONTEXT !== 'default') || !host.startsWith('unix:///')) {
    throw Error('Fixed previews require a local Docker Unix socket');
  }
  return host.slice('unix://'.length);
}

function request(socket: string, path: string, method: 'GET' | 'POST', signal: AbortSignal, body?: string,
  upgrade = false) {
  return http.request({ socketPath: socket, path: api + path, method, signal, agent: false, headers: {
    ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
    ...(upgrade ? { Connection: 'Upgrade', Upgrade: 'tcp' } : {})
  } });
}

async function json(socket: string, path: string, payload?: object, cancel?: AbortSignal) {
  const signal = cancel ? AbortSignal.any([cancel, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000);
  const body = payload && JSON.stringify(payload);
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = request(socket, path, body === undefined ? 'GET' : 'POST', signal, body);
    req.once('response', resolve).once('error', reject).end(body);
  });
  // Container inspect can contain large environment/configuration records. We
  // only need a daemon 404 for this call, not the contents of a successful one.
  if (path.startsWith('/containers/') && body === undefined && response.statusCode !== 404) {
    response.destroy();
    return { status: response.statusCode, data: {} };
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > 8192) throw Error('Invalid Docker metadata');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid Docker metadata');
  return { status: response.statusCode, data };
}

// Docker uses an 8-byte stdout/stderr frame header for attached non-TTY execs.
// Stream the frame payload rather than allocating according to its wire length.
async function* stdout(source: AsyncIterable<Buffer>) {
  const header = Buffer.alloc(8);
  let filled = 0;
  let remaining = 0;
  for await (const input of source) {
    let chunk = input;
    while (chunk.length) {
      if (!remaining) {
        const n = Math.min(8 - filled, chunk.length);
        chunk.copy(header, filled, 0, n);
        filled += n;
        chunk = chunk.subarray(n);
        if (filled < 8) break;
        if ((header[0] !== 1 && header[0] !== 2) || header[1] || header[2] || header[3]) throw Error('Invalid Docker stream');
        remaining = header.readUInt32BE(4);
        filled = 0;
        if (!remaining) continue;
      }
      const n = Math.min(remaining, chunk.length);
      if (header[0] === 1 && n) yield chunk.subarray(0, n);
      remaining -= n;
      chunk = chunk.subarray(n);
    }
  }
  if (filled || remaining) throw Error('Incomplete Docker stream');
}

export function openDockerExec(containerId: string, cmd: string[], signal: AbortSignal, drainMs: number) {
  if (!idPattern.test(containerId)) throw Error('Invalid preview container');
  const socket = socketPath();
  const detach = new AbortController();
  const abandon = new AbortController();
  const attachSignal = AbortSignal.any([detach.signal, AbortSignal.timeout(drainMs)]);
  const prepareSignal = AbortSignal.any([signal, abandon.signal, attachSignal]);
  let execId: string | undefined;
  let startAttempted = false;

  const attached = (async () => {
    const created = await json(socket, `/containers/${containerId}/exec`, {
      AttachStdout: true, Tty: false, WorkingDir: '/', Cmd: cmd
    }, prepareSignal);
    if (created.status !== 201 || typeof created.data.Id !== 'string' || !idPattern.test(created.data.Id)) {
      throw Error('Preview transport unavailable');
    }
    execId = created.data.Id;
    // Docker accepts a name as well as an ID in the create URL. Confirm
    // the daemon resolved the exact immutable container before starting it.
    const pending = await json(socket, `/exec/${execId}/json`, undefined, prepareSignal);
    if (pending.status !== 200 || pending.data.ID !== execId || pending.data.ContainerID !== containerId ||
        pending.data.Running !== false || pending.data.ExitCode !== null) throw Error('Preview transport unavailable');
    prepareSignal.throwIfAborted();
    return await new Promise<AsyncGenerator<Buffer>>((resolve, reject) => {
      const body = JSON.stringify({ Detach: false, Tty: false });
      const req = request(socket, `/exec/${execId}/start`, 'POST', attachSignal, body, true);
      req.once('error', reject);
      req.once('response', res => { res.destroy(); reject(Error('Preview transport unavailable')); });
      req.once('upgrade', (res, stream, head) => {
        if (res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== 'tcp' || attachSignal.aborted) {
          stream.destroy();
          reject(Error('Preview transport unavailable'));
          return;
        }
        // After upgrade, the request signal no longer owns the socket.
        const stop = () => stream.destroy();
        attachSignal.addEventListener('abort', stop, { once: true });
        stream.on('error', stop);
        stream.once('close', () => attachSignal.removeEventListener('abort', stop));
        if (head.length) stream.unshift(head);
        resolve(stdout(stream));
      });
      // Do not retry Start: after this point even a failed request could have
      // reached the daemon. A never-started exec's Running:false is not proof.
      startAttempted = true;
      req.end(body);
    });
  })();
  void attached.catch(() => {});

  async function inspectExit(signal?: AbortSignal): Promise<number | undefined> {
    const exec = await json(socket, `/exec/${execId}/json`, undefined, signal);
    // Moby can synthesize 126 on an attach error while the process still
    // runs. Do not treat it (or the null code before start) as exit evidence.
    if (exec.status === 200 && exec.data.ID === execId && exec.data.ContainerID === containerId &&
        exec.data.Running === false && Number.isInteger(exec.data.ExitCode) && exec.data.ExitCode !== 126) return exec.data.ExitCode;
  }

  let confirmed = false;
  async function exitCode() {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(250, undefined, { signal: prepareSignal, ref: false });
      prepareSignal.throwIfAborted();
      const code = await inspectExit(prepareSignal);
      if (code !== undefined) {
        confirmed = true;
        return code;
      }
    }
    throw Error('Preview exec exit not confirmed');
  }

  async function confirmedExit() {
    if (confirmed || !startAttempted) return true;
    try {
      if (await inspectExit() !== undefined) return true;
    } catch { /* an unavailable daemon proves nothing */ }
    try {
      const container = await json(socket, `/containers/${containerId}/json`);
      // A stopped container may restart with the same ID. Only accept removal.
      return container.status === 404 && container.data.message === `No such container: ${containerId}`;
    } catch { return false; }
  }

  let cleanup: Promise<void> | undefined;
  return {
    attached, exitCode,
    close: () => cleanup ??= (async () => {
      abandon.abort(); // Cancel preparation, not a Start already sent to Docker.
      try {
        // Drain through the same iterator used for delivery, never return() it
        // on HTTP cancellation. Its queued next() calls serialize the handoff.
        // Early detach under output can cause Moby to record a synthetic 126.
        const reader = await attached;
        while (!(await reader.next()).done) { /* discard, without buffering */ }
      } catch { /* a bad or timed-out attach still needs daemon confirmation */ }
      finally { detach.abort(); }
      while (!(await confirmedExit())) await sleep(2000, undefined, { ref: false });
    })()
  };
}
