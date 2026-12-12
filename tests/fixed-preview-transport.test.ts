import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { createFixedRelayPool } = await import('../src/server/deployments/fixed-admission.js');
const { openDockerExec } = await import('../src/server/deployments/fixed-docker.js');

test.each([[null], [126]])('lost exec-start reply with exit code %s retains admission until removal', async exitCode => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-engine-'));
  const socketPath = join(dir, 'd.sock');
  const id = 'a'.repeat(64);
  const execId = 'b'.repeat(64);
  const start = Promise.withResolvers<string>();
  const checkedContainer = Promise.withResolvers<void>();
  let removed = false;
  let started = false;
  const server = createServer(socket => {
    let input = '';
    socket.on('error', () => socket.destroy());
    socket.on('data', bytes => {
      input += bytes.toString();
      const split = input.indexOf('\r\n\r\n');
      if (split < 0) return;
      const headers = input.slice(0, split);
      const length = Number(/^Content-Length: (\d+)/im.exec(headers)?.[1] ?? 0);
      const body = input.slice(split + 4);
      if (body.length < length) return;
      const path = headers.split(' ')[1];
      const send = (status: number, data: object) => {
        const content = JSON.stringify(data);
        socket.end(`HTTP/1.1 ${status} Result\r\nContent-Type: application/json\r\nContent-Length: ${content.length}\r\nConnection: close\r\n\r\n${content}`);
      };
      if (path === `/v1.44/containers/${id}/exec`) send(201, { Id: execId });
      else if (path === `/v1.44/exec/${execId}/json`) {
        // Neither the created-but-not-started null nor Moby's synthetic 126
        // proves that an exec whose Start reply was lost has exited.
        send(200, { ID: execId, ContainerID: id, Running: false, ExitCode: started ? exitCode : null });
      } else if (path === `/v1.44/exec/${execId}/start`) {
        started = true;
        start.resolve(body);
        socket.destroy();
      } else if (path === `/v1.44/containers/${id}/json`) {
        if (removed) send(404, { message: `No such container: ${id}` });
        else send(200, { Id: id, State: { Running: false } });
        checkedContainer.resolve();
      } else send(404, { message: 'Unexpected endpoint' });
    });
  });
  const previous = { host: process.env.DOCKER_HOST, context: process.env.DOCKER_CONTEXT };
  let keepalive: ReturnType<typeof setTimeout> | undefined;
  try {
    server.listen(socketPath);
    await once(server, 'listening');
    process.env.DOCKER_HOST = `unix://${socketPath}`;
    delete process.env.DOCKER_CONTEXT;
    const pool = createFixedRelayPool({ globalActive: 1, deploymentActive: 1, globalStarts: 4, deploymentStarts: 4, windowMs: 100 });
    const lease = pool.start('deployment', () => openDockerExec(id, ['test'], AbortSignal.timeout(1000), 3000))!;
    expect(JSON.parse(await start.promise)).toEqual({ Detach: false, Tty: false });
    await expect(lease.transport.attached).rejects.toThrow();
    const cleanup = lease.close();
    await checkedContainer.promise;
    expect(pool.start('peer', () => { throw Error('unconfirmed exec released a slot'); })).toBeUndefined();
    removed = true;
    await Promise.race([cleanup, new Promise<never>((_, reject) => {
      keepalive = setTimeout(() => reject(Error('removal did not recover relay capacity')), 5000);
    })]);
    const next = pool.start('deployment', () => ({ close: async () => {} }));
    expect(next).toBeDefined();
    await next?.close();
  } finally {
    clearTimeout(keepalive);
    removed = true;
    if (previous.host === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = previous.host;
    if (previous.context === undefined) delete process.env.DOCKER_CONTEXT;
    else process.env.DOCKER_CONTEXT = previous.context;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 8000);
