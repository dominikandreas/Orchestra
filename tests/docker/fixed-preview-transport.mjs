#!/usr/bin/env bun
// Opt-in local integration test. Requires a local Docker daemon and a preloaded
// Bun image; never pulls images or touches existing containers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createFixedRelayPool } from '../../src/server/deployments/fixed-admission.ts';
import { openFixedTransport } from '../../src/server/deployments/fixed-transport.ts';

const image = process.env.ORCHESTRA_FIXED_TEST_IMAGE || 'oven/bun:1.4.5-debian';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const allocated = [];
assert.equal(docker('context', 'show'), 'default', 'use the default Docker context and a local Unix socket');
assert.ok(!process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith('unix:///'), 'local Docker is required');

function launch(body, port = '') {
  const id = docker('run', '-d', '--pull=never', '-p', `127.0.0.1:${port}:5173`, '--entrypoint', 'bun', image,
    '-e', `Bun.serve({hostname:'0.0.0.0',port:5173,fetch:()=>new Response(${JSON.stringify(body)})});`);
  allocated.push(id);
  return id;
}

async function preview(id) {
  const transport = openFixedTransport(id, 5173, 'GET', '/', Date.now() + 3000, AbortSignal.timeout(3000));
  try {
    const response = await transport.response();
    assert.equal(response.status, 200);
    const buffers = [];
    for await (const chunk of response.body) buffers.push(Buffer.from(chunk));
    return Buffer.concat(buffers).toString();
  } finally { void transport.close(); }
}

async function ready(port, expected) {
  for (let i = 0; i < 40; i++) {
    const body = await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(250) }).then(res => res.text()).catch(() => undefined);
    if (body === expected) return;
    await Bun.sleep(125);
  }
  throw Error('Fixture did not become ready');
}

// Deliberately ignore the deadline: an operator-controlled test image wrapper
// stands in for a workload-supplied runtime. It emits one frame, then holds
// stdout open without ever reading the relay script or honoring its timer.
const uncooperative = String.raw`
mkdir -p /tmp/fixed-fixture
cat > /tmp/fixed-fixture/bun <<'SH'
#!/bin/sh
printf '%s\n' '[200,"text/plain",null]' 'ready'
exec sleep 599
SH
chmod +x /tmp/fixed-fixture/bun
exec sleep 600
`;
async function verifyUnconfirmedExecs(replacement) {
  const target = docker('run', '-d', '--pull=never', '--user', '0', '-e',
    'PATH=/tmp/fixed-fixture:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    '--entrypoint', '/bin/sh', image, '-c', uncooperative);
  allocated.push(target);
  docker('exec', target, '/bin/sh', '-c', 'until test -x /tmp/fixed-fixture/bun; do sleep 0.1; done');
  const pool = createFixedRelayPool({ globalActive: 2, deploymentActive: 2, globalStarts: 10, deploymentStarts: 10, windowMs: 1000 });
  const disconnect = new AbortController();
  const deadline = Date.now() + 3000;
  const lease = signal => pool.start('test', () => openFixedTransport(target, 5173, 'GET', '/', deadline, signal));
  const disconnected = lease(disconnect.signal);
  const timedSignal = AbortSignal.timeout(3000);
  const timeout = lease(timedSignal);
  timedSignal.addEventListener('abort', () => { void timeout.close(); }, { once: true });
  const readers = await Promise.all([disconnected, timeout].map(async handle => {
    const response = await handle.transport.response();
    assert.equal(response.status, 200);
    const body = response.body[Symbol.asyncIterator]();
    let text = '';
    while (!text.includes('ready')) {
      const next = await body.next();
      assert.equal(next.done, false);
      text += Buffer.from(next.value).toString();
    }
    return body;
  }));
  disconnect.abort();
  const closing = [disconnected.close()];
  // Wait beyond the old lifetime-based release, while both real execs are
  // still alive. The same daemon must not get any new relay start.
  await Bun.sleep(Math.max(0, deadline - Date.now()) + 2500);
  assert.equal(pool.start('test', () => assert.fail('same deployment spawned a third exec')), undefined);
  assert.equal(pool.start('peer', () => assert.fail('global capacity was released early')), undefined);
  closing.push(timeout.close());
  assert.equal(docker('top', target, '-eo', 'args').match(/sleep 599/g)?.length, 2,
    'both uncooperative execs actually survived disconnect and expiry');
  for (const body of readers) await assert.rejects(body.next(), /expired|interrupt|abort/i);
  docker('rm', '-f', target);
  let guard;
  try {
    await Promise.race([Promise.all(closing), new Promise((_, reject) => {
      guard = setTimeout(() => reject(Error('Capacity did not recover after Docker confirmed removal')), 10_000);
    })]);
  } finally { clearTimeout(guard); }
  const recovered = pool.start('test', () => openFixedTransport(replacement, 5173, 'GET', '/',
    Date.now() + 3000, AbortSignal.timeout(3000)));
  assert.ok(recovered, 'confirmed removal recovers capacity');
  const response = await recovered.transport.response();
  for await (const _ of response.body) { /* drain response before closing */ }
  await recovered.close();
  console.log('PASS: real Docker uncooperative execs retain capacity after disconnect and expiry, until container removal');
}

try {
  const original = launch('original workload');
  const port = Number(docker('port', original, '5173/tcp').split(':').at(-1));
  assert.ok(port > 0);
  await ready(port, 'original workload');
  assert.equal(await preview(original), 'original workload');
  docker('stop', '-t', '1', original);
  const replacement = launch('replacement workload', port);
  await ready(port, 'replacement workload');
  assert.equal(await preview(replacement), 'replacement workload');
  await assert.rejects(preview(original), /Preview transport unavailable/);
  docker('rm', original);
  await assert.rejects(preview(original), /Preview transport unavailable/);
  console.log('PASS: real Docker fixed-host relay refuses a stopped/removed container ID after its published port is reused');
  await verifyUnconfirmedExecs(replacement);
} finally {
  for (const id of allocated.reverse()) {
    try { docker('rm', '-f', id); } catch { /* container may already have been removed */ }
  }
}
