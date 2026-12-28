import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createTempRoot,cleanupTempRoot} from './helpers/temp-dir.js';
import {createGitRepoFixture} from './helpers/git-fixture.js';
import {startOpenAISseMock} from './helpers/openai-sse-mock.js';

// Real Pi SDK/worker and tool protocol, with a deterministic provider. Docker lifecycle is a
// no-op fixture: this test does not claim to verify real container isolation or host access.
test('onboarding worker proposes a connection without edits, checks, change requests, or auto-merge',{timeout:60000},async()=>{
 const {root}=await createTempRoot('external-agent-');
 const oldPath=process.env.PATH;await mkdir(join(root,'bin'));const dockerLog=join(root,'docker.log');
 await writeFile(join(root,'bin','docker'),`#!/bin/sh\nprintf '%s\\n' "$*" >> '${dockerLog}'\nif [ "$1" = "inspect" ]; then printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"Tmpfs":null,"Pid":0,"Running":true}'; fi\nexit 0\n`,{mode:0o700});process.env.PATH=join(root,'bin')+':'+oldPath;
 const s=await import('../src/server/store.js'),g=await import('../src/server/git.js'),jobs=await import('../src/server/jobs.js');let requests=0;
 const mockAi=await startOpenAISseMock(({body:parsed,sendToolCall,sendText})=>{
  requests++;
  assert.ok(parsed.tools.some((t:any)=>t.function.name==='propose_deployment_connection'));assert.ok(!parsed.tools.some((t:any)=>t.function.name==='propose_resource'));assert.match(JSON.stringify(parsed.messages),/external deployment connection contract v2/);assert.doesNotMatch(JSON.stringify(parsed.messages),/Implement the requested work carefully/);
  if(!parsed.messages.some((m:any)=>m.role==='tool')){
   sendToolCall('call','propose_deployment_connection',{content:'export default async i => ({operation:i.operation});',notes:'Fixture only, not live verified.',checkoutPaths:[]});
  }else{
   sendText('Draft submitted for exact-content approval. No service was inspected or restarted.');
  }
 },{id:'fixture'});
 try{
 const project=s.put('projects',{name:'Fixture'}),user=s.put('users',{name:'Admin',role:'admin'});
 const {repo:imported}=await createGitRepoFixture({dir:join(root,'repo'),projectId:project.id,name:'Fixture',files:{'readme':'Fixture'},commitMessage:'initial',gitModule:g});
 const c=s.put('connections',{name:'Fixture',provider:'external-fixture',ownerId:user.id,status:'connected',secret:s.encrypt({type:'api_key',key:'fixture-key'}),config:{name:'Fixture',api:'openai-completions',baseUrl:mockAi.baseUrl,models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text'],contextWindow:32000,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}});
 const repo=s.put('repos',{id:imported.id,connectionId:c.id,model:'fixture',autonomy:'auto',testCommand:'exit 99'});
 const d=s.put('externalDeployments',{repoId:repo.id,projectId:project.id,name:'Connection',policy:'manual'});
 let job=jobs.enqueue({repoId:repo.id,kind:'deployment_connection',title:'Connect',prompt:'Describe an existing service connection, no live changes.',autonomy:'prepare'},user);
 job=s.put('jobs',{id:job.id,deploymentId:d.id});s.put('externalDeployments',{id:d.id,jobId:job.id});await jobs.runJob(job);
 const done=s.get('jobs',job.id)!;if(done.status!=='completed')console.error('FAILED JOB EVENTS:',s.events(job.id));assert.equal(done.status,'completed',done.error);assert.ok(requests>=2);assert.equal(done.changeId,undefined);assert.equal(s.all('checks').filter(c=>c.jobId===job.id).length,0);assert.equal(s.all('changes').filter(c=>c.repoId===repo.id).length,0);assert.equal(s.all('externalOperations').filter(o=>o.deploymentId===d.id).length,0);
 const linked=s.get('externalDeployments',d.id)!;assert.equal(linked.status,'needs_approval');assert.equal(linked.approvedDigest,null);assert.equal(s.get('externalConnections',linked.connectionId)?.jobId,job.id);assert.equal(await g.git(done.path,'status','--porcelain'),'');
 const calls=await readFile(dockerLog,'utf8');assert.match(calls,/target=\/workspace,readonly/);assert.ok(!calls.includes('exec '));
 }finally{process.env.PATH=oldPath;await mockAi.close();await cleanupTempRoot(root,s.db);}
});
