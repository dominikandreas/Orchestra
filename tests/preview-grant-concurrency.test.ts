import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';

test('isolated preview grant is consumed once across listener processes and checks current access', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'preview-grant-race-'));
 const id = '123e4567-e89b-42d3-a456-426614174000';
 const host = `d-${id.replaceAll('-', '')}.preview.example.test`;
 const env = {
  ...process.env, ORCHESTRA_DATA_DIR: dir, RELAY_DATA_DIR: dir,
  ORCHESTRA_BASE_URL: 'http://dashboard.example.test', RELAY_PREVIEW_BASE_URL: 'http://preview.example.test', ORCHESTRA_PREVIEW_PORT: '0'
 };
 const storePath = JSON.stringify(resolve('src/server/store.ts'));
 const deploymentPath = JSON.stringify(resolve('src/server/deployments.ts'));
 const setup = `const s=await import(${storePath}); const id=${JSON.stringify(id)};
  const grant=(secret,expires=Date.now()+60000)=>s.put('previewGrants',{deploymentId:id,host:${JSON.stringify(host)},userId:'u',hash:s.hash(secret),expires});`;
 const listener = `const {serveDeployments}=await import(${deploymentPath});
  const {request}=await import('node:http');
  const server=serveDeployments('127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const claim=(secret)=>new Promise((resolve,reject)=>{
   const req=request({hostname:'127.0.0.1',port:server.address().port,path:'/__orchestra/claim',method:'POST',headers:{host:${JSON.stringify(host)}}},res=>{
    res.resume(); res.once('end',()=>resolve(res.statusCode));
   });
   req.on('error',reject); req.end(secret);
  });`;
 const run = (script: string) => new Promise<string>((ok, fail) => {
  const child = spawn(process.execPath, ['-e', script], { env });
  let out = '', err = '';
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
  child.on('error', fail); child.on('close', code => code === 0 ? ok(out) : fail(Error(err)));
 });
 try {
  await run(`${setup} s.put('users',{id:'u',role:'owner'}); s.put('deployments',{id,status:'running'}); grant('secret'); s.db.close();`);
  const db = new Database(join(dir, 'relay.sqlite'));
  const script = `${listener} process.stdout.write('ready\\n'); await new Promise(resolve=>process.stdin.once('data',resolve));
   console.log(await claim('secret')); server.close();`;
  const children = Array.from({length: 2}, () => spawn(process.execPath, ['-e', script], { env, stdio: ['pipe', 'pipe', 'pipe'] }));
  const outputs = children.map(child => {
   let out = '', err = '';
   child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
   const ready = Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => { throw Error(`Listener exited before ready: ${err}`); })
   ]);
   const done = new Promise<string>((ok, fail) => {
    child.on('error', fail); child.on('close', code => code === 0 ? ok(out) : fail(Error(err)));
   });
   return { child, ready, done };
  });
  const results = Promise.all(outputs.map(x => x.done));
  // Attach a rejection handler while waiting on readiness, but still assert results below.
  void results.catch(() => {});
  try {
   await Promise.all(outputs.map(child => child.ready));
   db.exec('BEGIN IMMEDIATE');
   for (const {child} of outputs) child.stdin.end('go');
   await new Promise(resolve => setTimeout(resolve, 300));
   db.exec('COMMIT');
   assert.deepEqual((await results).map(x => x.trim().split('\n').at(-1)).sort(), ['200', '401']);
  } finally {
   db.close();
   for (const child of children) child.kill();
   await results.catch(() => {});
  }
  const stateChecks = await run(`${setup} ${listener}
   s.put('users',{id:'u',disabled:true}); grant('disabled'); const disabled=await claim('disabled');
   s.put('users',{id:'u',disabled:false,role:'operator',projects:[]}); s.put('deployments',{id,projectId:'p'});
   grant('no-access'); const noAccess=await claim('no-access');
   s.put('users',{id:'u',projects:['p']}); s.put('deployments',{id,status:'stopped'});
   grant('stopped'); const stopped=await claim('stopped');
   s.put('deployments',{id,status:'running'}); grant('expired',Date.now()-1); const expired=await claim('expired');
   console.log(JSON.stringify([disabled,noAccess,stopped,expired])); server.close();`);
  assert.deepEqual(JSON.parse(stateChecks.trim()), [401, 401, 401, 401]);
 } finally { await rm(dir, {recursive:true, force:true}); }
}, 30_000);
