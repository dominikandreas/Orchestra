#!/usr/bin/env bun
// Opt-in local integration test. Requires a local Docker daemon and a preloaded
// Bun image; never pulls images or touches existing containers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { openFixedTransport } from '../../src/server/deployments/fixed-transport.ts';

const image = process.env.ORCHESTRA_FIXED_TEST_IMAGE || 'oven/bun:1.4.5-debian';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const allocated = [];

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
  } finally { transport.close(); }
}

async function ready(port, expected) {
  for (let i = 0; i < 40; i++) {
    const body = await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(250) }).then(res => res.text()).catch(() => undefined);
    if (body === expected) return;
    await Bun.sleep(125);
  }
  throw Error('Fixture did not become ready');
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
} finally {
  for (const id of allocated.reverse()) {
    try { docker('rm', '-f', id); } catch { /* container may already have been removed */ }
  }
}
