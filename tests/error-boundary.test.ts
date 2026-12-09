import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'orchestra-errors-'));
process.env.RELAY_DATA_DIR = root;
process.env.ORCHESTRA_DATA_DIR = root;
const store = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const app = await createApp();
const secret = 'sensitive-test-token-value';
store.put('connections', { provider: 'openai', secret: store.encrypt({ key: secret }) });
app.get('/error-test-unexpected', () => { throw Error(`failed with ${secret}`); });
app.get('/error-test-explicit', () => { throw Object.assign(Error(`invalid ${secret}`), { statusCode: 400 }); });
afterAll(async () => { await app.close(); store.db.close(); await rm(root, { recursive: true, force: true }); });

test('error boundary hides unexpected failures and redacts explicit client errors', async () => {
  const unexpected = await app.inject({ method: 'GET', url: '/error-test-unexpected' });
  assert.equal(unexpected.statusCode, 500);
  assert.equal(unexpected.json().error, 'Internal server error');
  const explicit = await app.inject({ method: 'GET', url: '/error-test-explicit' });
  assert.equal(explicit.statusCode, 400);
  assert.ok(!explicit.body.includes(secret));
});
