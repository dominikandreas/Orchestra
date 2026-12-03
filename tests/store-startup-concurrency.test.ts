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
  child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {env:{...process.env, RELAY_DATA_DIR:dir}, stdio:['ignore','pipe','pipe']});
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
