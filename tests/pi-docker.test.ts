import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createTempRoot,cleanupTempRoot} from './helpers/temp-dir.js';
import {createGitRepoFixture} from './helpers/git-fixture.js';
import {startOpenAISseMock} from './helpers/openai-sse-mock.js';

test('real Pi worker executes a tool in Docker, records events, creates a change and runs tests',{skip:(process.env.ORCHESTRA_DOCKER_TEST||process.env.RELAY_DOCKER_TEST)!=='1',timeout:120000},async()=>{
 const {root}=await createTempRoot('relay-pi-');
 const s=await import('../src/server/store.js'),g=await import('../src/server/git.js'),jobs=await import('../src/server/jobs.js');
 let requests=0;
 const mockAi=await startOpenAISseMock(({body:parsed,sendToolCall,sendText})=>{
  requests++;
  const hasTool=parsed.messages.some((m:any)=>m.role==='tool');
  if(!hasTool&&parsed.tools?.some((t:any)=>t.function.name==='submit_review')){
   sendToolCall('call_review','submit_review',{body:'Fixture implementation is correct and tested.',verdict:'approved'});
  }else if(!hasTool){
   sendToolCall('call_1','workspace',{command:"printf 'implemented by Pi\\n' > result.txt"});
  }else{
   sendText('Implemented result.txt in the isolated workspace.');
  }
 },{id:'test-completion'});
 try{
  const project=s.put('projects',{name:'Pi verification'}),user=s.put('users',{name:'Test',role:'owner'});
  let {repo}=await createGitRepoFixture({dir:join(root,'repo'),projectId:project.id,name:'Fixture',userName:'Test',userEmail:'test@example.com',files:{'readme.md':'Fixture'},commitMessage:'initial',gitModule:g});
  const c=s.put('connections',{name:'Deterministic provider',provider:'relay-fixture',ownerId:user.id,status:'connected',secret:s.encrypt({type:'api_key',key:'fixture-key'}),config:{name:'Fixture',api:'openai-completions',baseUrl:mockAi.baseUrl,models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text'],contextWindow:32000,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}});
  repo=s.put('repos',{id:repo.id,connectionId:c.id,model:'fixture',autonomy:'auto',testCommand:'test -f result.txt && cat result.txt'});
  const queued=jobs.enqueue({repoId:repo.id,kind:'implement',title:'Fixture work',prompt:'Create result.txt',autonomy:'auto'},user);
  const job=s.put('jobs',{id:queued.id,reviewAfter:true});
  await jobs.runJob(job);
  const finished=s.get('jobs',job.id)!;assert.equal(finished.status,'completed',finished.error);assert.ok(requests>=2);assert.ok(finished.changeId);assert.equal(await readFile(join(finished.path,'result.txt'),'utf8'),'implemented by Pi\n');assert.ok(s.events(job.id).some(e=>e.type==='tool'));assert.ok(s.all('checks').some(c=>c.jobId===job.id&&c.status==='passed'));
  const change=s.get('changes',finished.changeId)!;assert.equal(change.status,'open');assert.equal(await g.git(repo.path,'show','main:readme.md'),'Fixture');
  const review=s.all('jobs').find(j=>j.parentJobId===job.id)!;assert.ok(review);assert.equal(review.kind,'review');
  const again=jobs.queueRequestedReview(job,change,user);assert.equal(again.id,review.id);
  await jobs.runJob(review);
  assert.equal(s.get('jobs',review.id)?.status,'completed',s.get('jobs',review.id)?.error);
  assert.equal(s.get('changes',change.id)?.status,'merged');
  assert.equal(await g.git(repo.path,'show','main:result.txt'),'implemented by Pi');
 }finally{
  await mockAi.close();
  await cleanupTempRoot(root,s.db);
 }
});
