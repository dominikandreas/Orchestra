import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

// The Git wrapper holds both processes after clone and before publication, so
// the test exercises the actual cross-process rename collision deterministically.
test('concurrent checkout initialization publishes once and cleans losing and failed clones', async () => {
 const root = await mkdtemp(join(tmpdir(), 'checkout-race-'));
 try {
  const source=join(root,'source'), checkout=join(root,'checkouts','repo'), bin=join(root,'bin'), barrier=join(root,'barrier');
  await mkdir(source); await mkdir(bin); await mkdir(barrier);
  const env={...process.env}; for (const key of Object.keys(env)) if(key.startsWith('GIT_')) delete env[key];
  execFileSync('git',['init','-b','main',source],{stdio:'ignore',env});
  await writeFile(join(source,'file.txt'),'original');
  execFileSync('git',['-C',source,'add','.'],{env});
  execFileSync('git',['-C',source,'-c','user.name=Test','-c','user.email=test@example.com','commit','-m','initial'],{stdio:'ignore',env});
  const git=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  await writeFile(join(bin,'git'),`#!/bin/sh\n"${git}" "$@" || exit $?\ntouch "$BARRIER/$$"\nn=0\nwhile [ "$(ls "$BARRIER" | wc -l)" -lt 2 ]; do n=$((n+1)); [ "$n" -lt 500 ] || exit 1; sleep 0.02; done\n`,{mode:0o755});
  const script=`import { initializeWorkspaceCheckout } from ${JSON.stringify(resolve('src/server/workspace-data.ts'))}; await initializeWorkspaceCheckout(process.argv[1],process.argv[2]);`;
  const run=(id:string)=>new Promise<void>((ok,fail)=>{
   const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',script,checkout,source],{env:{...process.env,PATH:`${bin}:${process.env.PATH}`,BARRIER:barrier,ORCHESTRA_DATA_DIR:join(root,'data-'+id),RELAY_DATA_DIR:join(root,'data-'+id),NODE_ENV:'test'}});
   let err=''; child.stderr.on('data',d=>err+=d); child.on('error',fail); child.on('close',code=>code===0?ok():fail(Error(`child exited ${code}: ${err}`)));
  });
  await Promise.all([run('one'),run('two')]);
  assert.equal(await readFile(join(checkout,'file.txt'),'utf8'),'original');
  assert.deepEqual(await readdir(join(root,'checkouts')),['repo']);
  process.env.RELAY_DATA_DIR=join(root,'parent-data');process.env.ORCHESTRA_DATA_DIR=process.env.RELAY_DATA_DIR;
  const {initializeWorkspaceCheckout}=await import('../src/server/workspace-data.js');
  await assert.rejects(initializeWorkspaceCheckout(join(root,'checkouts','bad'),join(root,'missing')));
  assert.deepEqual(await readdir(join(root,'checkouts')),['repo']);
  const invalid=join(root,'checkouts','invalid'); await mkdir(invalid); await writeFile(join(invalid,'keep'),'unchanged');
  await assert.rejects(initializeWorkspaceCheckout(invalid,source));
  assert.equal(await readFile(join(invalid,'keep'),'utf8'),'unchanged');
  assert.deepEqual((await readdir(join(root,'checkouts'))).sort(),['invalid','repo']);
 } finally { await rm(root,{recursive:true,force:true}); }
});
