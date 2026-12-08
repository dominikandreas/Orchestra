import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

test('store startup waits for a concurrent database writer', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'store-startup-'));
 const db = new DatabaseSync(join(dir, 'relay.sqlite'));
 let child: ReturnType<typeof spawn> | undefined;
 try {
  db.exec('CREATE TABLE existing (id INTEGER); BEGIN EXCLUSIVE; INSERT INTO existing VALUES (1)');
  const script = `console.log('starting'); const {db} = await import(${JSON.stringify(resolve('src/server/store.ts'))}); db.close();`;
  child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {env:{...process.env, ORCHESTRA_DATA_DIR:dir, RELAY_DATA_DIR:dir}, stdio:['ignore','pipe','pipe']});
  let stderr = '';
  child.stderr!.on('data', data => stderr += data);
  const result = new Promise<number | null>((ok, fail) => { child!.on('error', fail); child!.on('close', ok); });
  // Wait until the child is ready to import, then hold the exclusive lock.
  await new Promise<void>((ok, fail) => { child!.stdout!.once('data', () => ok()); child!.once('error', fail); child!.once('close', () => fail(Error('child exited before startup'))); });
  await new Promise(resolve => setTimeout(resolve, 500));
  db.exec('COMMIT');
  assert.equal(await result, 0, stderr);
 } finally {
  child?.kill();
  db.close();
  await rm(dir, {recursive:true, force:true});
 }
});

test('concurrent store startups publish one complete master key', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'store-key-race-'));
 try {
  const script = `const s = await import(${JSON.stringify(resolve('src/server/store.ts'))}); console.log(JSON.stringify({key:s.ensureMasterKey(${JSON.stringify(join(dir, 'master.key'))}).toString('hex'), ciphertext:s.encrypt('shared')})); s.db.close();`;
  const results = await Promise.all(Array.from({length: 8}, () => new Promise<{key:string;ciphertext:string}>((ok, fail) => {
   const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {env:{...process.env, ORCHESTRA_DATA_DIR:dir, RELAY_DATA_DIR:dir}, stdio:['ignore','pipe','pipe']});
   let out = '', err = '';
   child.stdout.on('data', data => out += data);
   child.stderr.on('data', data => err += data);
   child.on('error', fail);
   child.on('close', code => { if (code !== 0) fail(Error(`child exit ${code}: ${err}`)); else { try { ok(JSON.parse(out)); } catch (e) { fail(e); } } });
  })));
  assert.equal(new Set(results.map(r => r.key)).size, 1);
  assert.equal(results[0].key.length, 64);
  const { createDecipheriv } = await import('node:crypto');
  for (const result of results) {
   const b = Buffer.from(result.ciphertext, 'base64');
   const decipher = createDecipheriv('aes-256-gcm', Buffer.from(results[0].key, 'hex'), b.subarray(0, 12));
   decipher.setAuthTag(b.subarray(12, 28));
   assert.equal(JSON.parse(Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString()), 'shared');
  }
 } finally { await rm(dir, {recursive:true, force:true}); }
});

test('store rejects a pre-existing incomplete master key without replacing it', async () => {
 const { writeFile, readFile } = await import('node:fs/promises');
 const dir = await mkdtemp(join(tmpdir(), 'store-key-invalid-'));
 try {
  const keyFile = join(dir, 'master.key');
  await writeFile(keyFile, 'incomplete');
  const script = `await import(${JSON.stringify(resolve('src/server/store.ts'))})`;
  const { code, stderr } = await new Promise<{code:number|null;stderr:string}>((ok, fail) => {
   const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {env:{...process.env, ORCHESTRA_DATA_DIR:dir, RELAY_DATA_DIR:dir}, stdio:['ignore','ignore','pipe']});
   let stderr = ''; child.stderr.on('data', data => stderr += data);
   child.on('error', fail); child.on('close', code => ok({code, stderr}));
  });
  assert.notEqual(code, 0);
  assert.match(stderr, /Invalid master key length/);
  assert.equal(await readFile(keyFile, 'utf8'), 'incomplete');
 } finally { await rm(dir, {recursive:true, force:true}); }
});

test('store startup fails rather than waiting indefinitely for a persistent lock', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'store-startup-timeout-'));
 const db = new DatabaseSync(join(dir, 'relay.sqlite'));
 try {
  db.exec('CREATE TABLE existing (id INTEGER); BEGIN EXCLUSIVE; INSERT INTO existing VALUES (1)');
  const script = `await import(${JSON.stringify(resolve('src/server/store.ts'))});`;
  const result = await new Promise<{code:number|null;stderr:string}>((ok, fail) => {
   const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {env:{...process.env, ORCHESTRA_DATA_DIR:dir, RELAY_DATA_DIR:dir}, stdio:['ignore','ignore','pipe']});
   let stderr = '';
   const timer = setTimeout(() => { child.kill('SIGKILL'); fail(Error('store startup did not time out')); }, 12000);
   child.stderr.on('data', data => stderr += data);
   child.on('error', error => { clearTimeout(timer); fail(error); });
   child.on('close', code => { clearTimeout(timer); ok({code, stderr}); });
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /database is locked/);
 } finally {
  db.exec('ROLLBACK');
  db.close();
  await rm(dir, {recursive:true, force:true});
 }
});
