import { test, afterAll } from 'bun:test';
import { strict as assert } from 'node:assert';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const { root } = await createTempRoot('orchestra-attachment-val-');
const { attachmentSchema, imageSchema } = await import('../src/server/routes/context.js');
const store = await import('../src/server/store.js');
afterAll(async () => { await cleanupTempRoot(root, store.db); });
import { z } from 'zod';

test('attachment MIME and byte bounds apply to text representations', () => {
  const base = { name: 'notes.txt', data: 'hello' };
  assert.equal(attachmentSchema.parse(base).type, 'text/plain');
  assert.equal(attachmentSchema.parse({ ...base, type: '' }).type, 'text/plain');
  for (const type of ['text/plain', 'application/json', 'image/svg+xml']) {
    assert.equal(attachmentSchema.safeParse({ ...base, type }).success, true);
  }
  for (const type of ['application/octet-stream', 'application/pdf', 'text/plain; charset=utf-8', 'invalid', 'TEXT/PLAIN']) {
    assert.equal(attachmentSchema.safeParse({ ...base, type }).success, false, type);
  }
  assert.equal(attachmentSchema.safeParse({ ...base, size: 512 * 1024, data: 'x'.repeat(512 * 1024) }).success, true);
  assert.equal(attachmentSchema.safeParse({ ...base, size: 512 * 1024 + 1 }).success, false);
  assert.equal(attachmentSchema.safeParse({ ...base, size: 1.5 }).success, false);
  assert.equal(attachmentSchema.safeParse({ ...base, data: 'é'.repeat(262145) }).success, false);
  assert.equal(z.array(attachmentSchema).max(10).safeParse(Array(11).fill(base)).success, false);
  assert.equal(imageSchema.safeParse({ type: 'image', data: 'x', mimeType: 'image/svg+xml' }).success, false);
});
