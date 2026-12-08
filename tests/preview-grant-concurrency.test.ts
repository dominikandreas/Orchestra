import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';

test('preview grant is consumed once across processes and checks current access', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'preview-grant-race-'));
 const env = { ...process.env, ORCHESTRA_DATA_DIR: dir, RELAY_DATA_DIR: dir };
 const storePath = JSON.stringify(resolve('src/server/store.ts'));
 const deploymentPath = JSON.stringify(resolve('src/server/deployments.ts'));
 const run = (script: string) => new Promise<string>((ok, fail) => {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env });
  let out = '', err = '';
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
  child.on('error', fail); child.on('close', code => code === 0 ? ok(out) : fail(Error(err)));
 });
 try {
  await run(`const s=await import(${storePath}); s.put('users',{id:'u',role:'owner'}); s.put('deployments',{id:'d',status:'running'}); s.put('previewGrants',{id:'g',deploymentId:'d',userId:'u',hash:s.hash('secret'),expires:Date.now()+60000}); s.db.close();`);
  const db = new DatabaseSync(join(dir, 'relay.sqlite'));
  try {
   const script = `const d=await import(${deploymentPath}); process.stdout.write('ready\\n'); process.stdin.once('data',()=>{console.log(JSON.stringify(!!d.claimGrantToken('d','secret'))); process.exit(0)});`;
   const children = Array.from({length: 2}, () => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env, stdio: ['pipe', 'pipe', 'pipe'] }));
   const outputs = children.map(child => {
    let out = '', err = '';
    child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
    const done = new Promise<string>((ok, fail) => { child.on('error', fail); child.on('close', code => code === 0 ? ok(out) : fail(Error(err))); });
    return { child, done };
   });
   await Promise.all(children.map(child => once(child.stdout, 'data')));
   db.exec('BEGIN IMMEDIATE');
   for (const {child} of outputs) child.stdin.end('go');
   await new Promise(resolve => setTimeout(resolve, 300));
   db.exec('COMMIT');
   const results = await Promise.all(outputs.map(x => x.done));
   assert.deepEqual(results.map(x => x.trim().split('\n').at(-1)).sort(), ['false', 'true']);
  } finally { db.close(); }
  const denied = await run(`const s=await import(${storePath}); const d=await import(${deploymentPath}); s.put('users',{id:'u',disabled:true}); s.put('previewGrants',{id:'g2',deploymentId:'d',userId:'u',hash:s.hash('second'),expires:Date.now()+60000}); console.log(JSON.stringify(d.claimGrantToken('d','second'))); s.db.close();`);
  assert.equal(denied.trim(), 'null');
  const stateChecks = await run(`const s=await import(${storePath}); const d=await import(${deploymentPath});
   s.put('users',{id:'u',disabled:false,role:'operator',projects:[]}); s.put('deployments',{id:'d',projectId:'p'});
   const grant=(id,expiry=Date.now()+60000)=>s.put('previewGrants',{id,deploymentId:'d',userId:'u',hash:s.hash(id),expires:expiry});
   grant('no-access'); const noAccess=d.claimGrantToken('d','no-access');
   s.put('users',{id:'u',projects:['p']}); s.put('deployments',{id:'d',status:'stopped'});
   grant('stopped'); const stopped=d.claimGrantToken('d','stopped');
   s.put('deployments',{id:'d',status:'running'}); grant('expired',Date.now()-1); const expired=d.claimGrantToken('d','expired');
   console.log(JSON.stringify([noAccess,stopped,expired])); s.db.close();`);
  assert.deepEqual(JSON.parse(stateChecks.trim()), [null, null, null]);
 } finally { await rm(dir, {recursive:true, force:true}); }
});
