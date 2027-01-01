import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const { root } = await createTempRoot('orchestra-body-limit-');
const store = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const app = await createApp();
const { token } = store.redeemInvite(store.issueInvite(undefined, 'owner').token, 'Owner');
const headers = { authorization: `Bearer ${token}` };
const image = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(600 * 1024) };
const payload = { images: [image, image], text: 'Screenshots' };

// Observe the real parser and auth hooks without launching workers or model calls.
app.addHook('preHandler', async (req, reply) => {
  if (req.headers['x-parser-test']) {
    const { images } = req.body as typeof payload;
    return reply.send({ lengths: images.map(img => img.data.length), limit: req.routeOptions.bodyLimit });
  }
});
afterAll(async () => {
  await app.close();
  await cleanupTempRoot(root, store.db);
});

test('all four authenticated upload routes parse multi-image JSON above 1 MiB', async () => {
  for (const url of ['/api/jobs', '/api/jobs/j/action', '/api/workspace/sessions/s/messages', '/api/changes/c/comment']) {
    const res = await app.inject({ method: 'POST', url, headers: { ...headers, 'x-parser-test': '1' }, payload });
    assert.equal(res.statusCode, 200, url);
    assert.deepEqual(res.json(), { lengths: [image.data.length, image.data.length], limit: 160 * 1024 * 1024 });
  }
});

test('large comment passes validation and persists both images in SQLite', async () => {
  const project = store.put('projects', { name: 'Test' });
  const change = store.put('changes', { projectId: project.id, title: 'Test', status: 'open' });
  const url = `/api/changes/${change.id}/comment`;
  const res = await app.inject({ method: 'POST', url, headers, payload });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(store.get('comments', res.json().id)?.images, payload.images);
  const tooMany = await app.inject({ method: 'POST', url, headers, payload: { text: 'test', images: Array(11).fill({ ...image, data: 'AAAA' }) } });
  assert.equal(tooMany.statusCode, 400);
});

test('unrelated routes retain 1 MiB and oversized uploads report the route limit after authentication', async () => {
  for (const url of ['/api/invites', '/api/redeem']) {
    const res = await app.inject({ method: 'POST', url, payload });
    assert.equal(res.statusCode, 413);
    assert.match(res.json().error, /1 MiB.*resize images/);
  }
  // Exercise Fastify's Content-Length rejection without allocating 160 MiB.
  const options = { method: 'POST' as const, url: '/api/jobs', payload: {}, headers: { 'content-length': String(160 * 1024 * 1024 + 1) } };
  assert.equal((await app.inject(options)).statusCode, 401);
  const res = await app.inject({ ...options, headers: { ...options.headers, ...headers } });
  assert.equal(res.statusCode, 413);
  assert.match(res.json().error, /160 MiB.*resize images/);
});
