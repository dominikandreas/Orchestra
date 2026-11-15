import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';
const root=await mkdtemp(join(tmpdir(),'orchestra-admin-test-'));process.env.RELAY_DATA_DIR=join(root,'data');
const s=await import('../src/server/store.js');const control=await import('../src/server/admin-control.js');const agent=await import('../src/server/admin-agent.js');const {createApp}=await import('../src/server/app.js');
let app:any,owner:any,ownerToken:string,viewerToken:string,connection:any,repo:any;const requests:any[]=[];
const marker=join(root,'approved.txt');
let knowledgeProject:any;const publishedKnowledge='# Agreed project decisions\n\nCanonical metadata only.\n';
const server=http.createServer(async(req,res)=>{let body='';for await(const b of req)body+=b;const parsed=JSON.parse(body);requests.push(parsed);const hasTool=parsed.messages.some((m:any)=>m.role==='tool');const text=parsed.messages.filter((m:any)=>m.role==='user').map((m:any)=>JSON.stringify(m.content)).join('\n');
 res.writeHead(200,{'Content-Type':'text/event-stream'});const chunk=(delta:any,finish:any=null)=>res.write(`data: ${JSON.stringify({id:'admin-fixture',object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model:'fixture',choices:[{index:0,delta,finish_reason:finish}]})}\n\n`);
 if(text.includes('knowledge-only fixture')){
  const results=parsed.messages.filter((m:any)=>m.role==='tool');
  const initial=results[0]?JSON.parse(results[0].content):undefined;
  const saved=results[1]?JSON.parse(results[1].content):undefined;
  const steps=[{name:'project_knowledge',args:{projectId:knowledgeProject.id}},
   {name:'save_project_knowledge',args:{projectId:knowledgeProject.id,path:'knowledge.md',content:publishedKnowledge,revision:initial?.revision}},
   {name:'project_knowledge',args:{projectId:knowledgeProject.id}},
   {name:'project_knowledge_history',args:{projectId:knowledgeProject.id}},
   {name:'project_knowledge_revision',args:{projectId:knowledgeProject.id,revision:saved?.revision}}];
  const step=steps[results.length];
  if(step){chunk({role:'assistant',tool_calls:[{index:0,id:`knowledge_${results.length}`,type:'function',function:{name:step.name,arguments:JSON.stringify(step.args)}}]});chunk({},'tool_calls');}
  else{chunk({role:'assistant',content:`Canonical metadata verified for ${knowledgeProject.id}, knowledge.md, revision ${saved.revision}.`});chunk({},'stop');}
  res.end('data: [DONE]\n\n');return;
 }
 if(!hasTool && parsed.tools?.length){let name='workspace_state',args:any={};if(text.includes('host fixture')){name='request_admin_action';args={reason:'Write a test marker after approval',action:JSON.stringify({kind:'host',command:`printf approved > '${marker}'`,cwd:root,timeout:10})};}else if(text.includes('orchestrate fixture')){name='start_job';args={repoId:repo.id,title:'Contextual improvement',prompt:'Implement fixture change',kind:'implement',reviewAfter:true,autonomy:'auto'};}else if(text.includes('self fixture')){name='start_job';args={self:true,title:'Improve Orchestra fixture',prompt:'Adapt the app',kind:'adapt',reviewAfter:true};}else if(text.includes('plugin fixture'))name='extension_ping';chunk({role:'assistant',tool_calls:[{index:0,id:'call_admin',type:'function',function:{name,arguments:JSON.stringify(args)}}]});chunk({},'tool_calls');}else{chunk({role:'assistant',content:'Fixture request handled. Check tracked work and approvals.'});chunk({},'stop');}res.end('data: [DONE]\n\n');
});
const request=(method:string,url:string,token=ownerToken,payload?:any)=>app.inject({method,url,headers:{authorization:`Bearer ${token}`},payload});
async function chat(text:string,context:any={}){const thread=agent.createAdminThread(owner.id);const run=agent.startAdminTurn(thread.id,owner.id,{message:text,connectionId:connection.id,model:'fixture',context});for(let n=0;n<500;n++){if(s.get('adminRuns',run.id)?.status!=='running')break;await new Promise(r=>setTimeout(r,20));}assert.equal(s.get('adminRuns',run.id)?.status,'completed',s.get('adminRuns',run.id)?.error);return agent.adminThread(thread.id,owner.id);}
before(async()=>{app=await createApp();const r=s.redeemInvite(s.issueInvite(undefined,'owner').token,'Admin');owner=r.user;ownerToken=r.token;viewerToken=s.redeemInvite(s.issueInvite(undefined,'viewer').token,'Viewer').token;await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const port=(server.address() as any).port;const project=s.put('projects',{name:'Fixture'});repo=s.put('repos',{name:'Repo',projectId:project.id,autonomy:'prepare',status:'ready'});connection=s.put('connections',{name:'Fixture',provider:'orchestra-admin-fixture',ownerId:owner.id,status:'connected',secret:s.encrypt({type:'api_key',key:'admin-fixture-key'}),config:{name:'Fixture',api:'openai-completions',baseUrl:`http://127.0.0.1:${port}/v1`,models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text'],contextWindow:32000,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}});});
after(async()=>{await agent.shutdownAdmin();await control.waitForAdminActions();await app.close();await new Promise<void>(r=>server.close(()=>r()));s.db.close();});
test('admin endpoints reject non-admins and keep conversations private',async()=>{assert.equal((await request('GET','/api/admin',viewerToken)).statusCode,400);assert.equal((await request('POST','/api/admin/actions',viewerToken,{reason:'No',action:{kind:'host',command:'true',cwd:root}})).statusCode,400);const t=agent.createAdminThread(owner.id);const other=s.redeemInvite(s.issueInvite(undefined,'admin').token,'Other');assert.equal((await request('GET',`/api/admin/threads/${t.id}`,other.token)).statusCode,400);});
test('real Pi admin turn receives current context and starts a tracked review pipeline without bypassing policy',async()=>{const t=await chat('orchestrate fixture',{repoId:repo.id,page:'changes',changeId:'context-fixture'});const j=s.all('jobs').find(j=>j.adminThreadId===t.id)!;assert.ok(j);assert.equal(j.reviewAfter,true);assert.equal(j.autonomy,'prepare');assert.equal(j.status,'queued');assert.equal(j.connectionId,connection.id);const wire=requests.at(-1);assert.ok(JSON.stringify(wire.messages).includes('context-fixture'));assert.ok(wire.tools.some((t:any)=>t.function.name==='start_job'));assert.ok(!wire.tools.some((t:any)=>['bash','write','edit'].includes(t.function.name)));assert.ok(t.messages.some((m:any)=>m.role==='assistant'));});
test('host tool only proposes; human approval executes exactly once',async()=>{const t=await chat('host fixture');const a=s.all('adminActions').find(a=>a.threadId===t.id)!;assert.equal(a.status,'awaiting_approval');await assert.rejects(()=>access(marker));assert.equal((await request('POST',`/api/admin/actions/${a.id}/decision`,viewerToken,{decision:'approve'})).statusCode,400);await assert.rejects(()=>access(marker));assert.equal((await request('POST',`/api/admin/actions/${a.id}/decision`,ownerToken,{decision:'approve'})).statusCode,200);await control.waitForAdminActions();assert.equal(s.get('adminActions',a.id)?.status,'completed',s.get('adminActions',a.id)?.error);assert.equal(await readFile(marker,'utf8'),'approved');assert.equal((await request('POST',`/api/admin/actions/${a.id}/decision`,ownerToken,{decision:'approve'})).statusCode,400);});
test('rejected, stale, and revoked approvals cannot execute',async()=>{const a=control.proposeAction(owner.id,'Reject fixture',{kind:'host',command:'exit 7',cwd:root});await control.decideAction(a.id,'reject',owner.id);await assert.rejects(()=>control.decideAction(a.id,'approve',owner.id));const p=control.draftPlugin(owner.id,{name:'Stale',content:'export default function() {}'});const b=control.proposeAction(owner.id,'Enable',{kind:'extension_enable',pluginId:p.id,digest:p.digest});s.put('adminPlugins',{id:p.id,digest:'changed'});await control.decideAction(b.id,'approve',owner.id);await control.waitForAdminActions();assert.equal(s.get('adminActions',b.id)?.status,'failed');const other=s.put('users',{role:'admin',name:'Revoked'});const c=control.proposeAction(other.id,'Revoked',{kind:'host',command:'exit 8',cwd:root});s.put('users',{id:other.id,disabled:true});await assert.rejects(()=>control.decideAction(c.id,'approve',owner.id),/administrator/);});
test('Pi extension stays a draft until approved and loads into the actual admin session',async()=>{const content=`export default function(pi) { pi.registerTool({name:'extension_ping',label:'Ping',description:'Fixture ping',parameters:{type:'object',properties:{}},execute:async()=>({content:[{type:'text',text:'approved-extension-pong'}],details:{}})}); }`;const p=control.draftPlugin(owner.id,{name:'Ping',content});assert.equal(control.pluginPaths().length,0);const a=control.proposeAction(owner.id,'Enable exact extension',{kind:'extension_enable',pluginId:p.id,digest:p.digest});await control.decideAction(a.id,'approve',owner.id);await control.waitForAdminActions();assert.equal(s.get('adminActions',a.id)?.status,'completed',s.get('adminActions',a.id)?.error);await chat('plugin fixture');assert.ok(JSON.stringify(requests.at(-1).messages).includes('approved-extension-pong'));const off=control.proposeAction(owner.id,'Disable',{kind:'extension_disable',pluginId:p.id,digest:p.digest});await control.decideAction(off.id,'approve',owner.id);await control.waitForAdminActions();assert.equal(control.pluginPaths().length,0);});
test('Pi package install is approval gated and uses its package manager',async(t)=>{const {DefaultPackageManager}=await import('@earendil-works/pi-coding-agent');let called='';t.mock.method(DefaultPackageManager.prototype,'installAndPersist',async(source:string)=>{called=source});const a=control.proposeAction(owner.id,'Install test package',{kind:'plugin_install',source:'npm:fixture-package@1.0.0'});assert.equal(called,'');await control.decideAction(a.id,'approve',owner.id);await control.waitForAdminActions();assert.equal(called,'npm:fixture-package@1.0.0');assert.equal(s.get('adminActions',a.id)?.status,'completed',s.get('adminActions',a.id)?.error);});
test('self-adaptation starts one tracked adaptive stage',async()=>{await chat('self fixture');const p=s.all('changePipelines').find(p=>s.get('repos',p.repoId)?.self)!;assert.ok(p);assert.equal(p.mode,'adaptive');assert.equal(p.stage,'research');assert.equal(p.currentJobId,null);assert.equal(p.stageCount,0);assert.equal(s.get('changes',p.changeId)?.status,'open');});
test('restart interrupts admin work and does not replay approved host operations',()=>{const a=s.put('adminActions',{status:'running'});const r=s.put('adminRuns',{status:'running'});agent.recoverAdminRuns();assert.equal(s.get('adminActions',a.id)?.status,'interrupted');assert.equal(s.get('adminRuns',r.id)?.status,'interrupted');});
test('admin approval executes merge action with admin authorization',async()=>{const git=await import('../src/server/git.js');const rootSource=join(root,'admin-repo-source');await git.command('git',['init','-b','main',rootSource]);await git.git(rootSource,'config','user.name','Tests');await git.git(rootSource,'config','user.email','tests@example.com');await (await import('node:fs/promises')).writeFile(join(rootSource,'hello.txt'),'hi\n');await git.git(rootSource,'add','.');await git.git(rootSource,'commit','-m','init');const r=await git.importRepository(rootSource,'Admin Merge Repo',repo.projectId);const wt=await git.createWorktree(r,'admin-merge',r.base);await (await import('node:fs/promises')).writeFile(join(wt,'merge-target.txt'),'merge\n');await git.git(wt,'add','.');await git.git(wt,'commit','-m','feature commit');const c=await git.createChange(r,'relay/admin-merge','main','Admin merge feature',owner.id);const a=control.proposeAction(owner.id,'Admin requested merge',{kind:'merge',changeId:c.id,sourceSha:c.sourceSha,targetSha:c.targetSha});assert.equal(a.status,'awaiting_approval');await control.decideAction(a.id,'approve',owner.id);await control.waitForAdminActions();assert.equal(s.get('adminActions',a.id)?.status,'completed',s.get('adminActions',a.id)?.error);assert.equal(s.get('changes',c.id)?.status,'merged');});
test('admin agent message accepts and persists thinking effort and forwards it to start_job',async()=>{const thread=agent.createAdminThread(owner.id);const invalid=await request('POST',`/api/admin/threads/${thread.id}/messages`,ownerToken,{message:'Test thinking',connectionId:connection.id,model:'fixture',thinkingLevel:'invalid_level'});assert.equal(invalid.statusCode,400);const run=agent.startAdminTurn(thread.id,owner.id,{message:'orchestrate fixture with thinking',connectionId:connection.id,model:'fixture',thinkingLevel:'high'});assert.equal(s.get('adminRuns',run.id)?.thinkingLevel,'high');assert.equal(s.get('adminThreads',thread.id)?.thinkingLevel,'high');const tools=agent.adminTools(run,{connectionId:connection.id,model:'fixture',thinkingLevel:'high'});const startJob=tools.find(t=>t.name==='start_job')!;assert.ok(startJob);const res=await startJob.execute('call_start_job',{repoId:repo.id,title:'Thinking job',prompt:'Solve with high effort',kind:'implement'});const parsedRes=JSON.parse(res.content[0].text);const createdJob=s.get('jobs',parsedRes.id)!;assert.equal(createdJob.thinkingLevel,'high');const customRes=await startJob.execute('call_start_job_2',{repoId:repo.id,title:'Custom thinking job',prompt:'Solve with minimal effort',kind:'implement',thinkingLevel:'minimal'});const parsedCustom=JSON.parse(customRes.content[0].text);const customJob=s.get('jobs',parsedCustom.id)!;assert.equal(customJob.thinkingLevel,'minimal');});

test('adminSnapshot orders past threads by date descending and supports deleting threads/actions',async()=>{
 const t1=s.put('adminThreads',{authorId:owner.id,title:'Older thread',created:'2026-01-01T00:00:00.000Z',updated:'2026-01-01T00:00:00.000Z'});
 const t2=s.put('adminThreads',{authorId:owner.id,title:'Newer thread',created:'2026-01-02T00:00:00.000Z',updated:'2026-01-02T00:00:00.000Z'});
 const snap=agent.adminSnapshot(owner.id);
 const idx1=snap.threads.findIndex((t:any)=>t.id===t1.id);
 const idx2=snap.threads.findIndex((t:any)=>t.id===t2.id);
 assert.ok(idx2<idx1,'Newer thread should appear before older thread');

 const delRes=await request('DELETE',`/api/admin/threads/${t1.id}`,ownerToken);
 assert.equal(delRes.statusCode,200);
 assert.equal(s.get('adminThreads',t1.id),undefined);

 const action=s.put('adminActions',{authorId:owner.id,status:'failed',reason:'Test'});
 const delAct=await request('DELETE',`/api/admin/actions/${action.id}`,ownerToken);
 assert.equal(delAct.statusCode,200);
 assert.equal(s.get('adminActions',action.id),undefined);
});

test('revoked author action can still be rejected by an active administrator',async()=>{
 const other=s.put('users',{role:'admin',name:'Revoked2'});
 const c=control.proposeAction(other.id,'Revoked proposal',{kind:'host',command:'exit 8',cwd:root});
 s.put('users',{id:other.id,disabled:true});
 // Rejecting should succeed even though proposer was disabled
 const res=await control.decideAction(c.id,'reject',owner.id);
 assert.equal(res.status,'rejected');
});

test('follow-up prompts preserve exact chronological order of user prompt and assistant response',async()=>{
 const thread=agent.createAdminThread(owner.id);
 // First turn
 const run1=agent.startAdminTurn(thread.id,owner.id,{message:'Initial prompt 1',connectionId:connection.id,model:'fixture'});
 for(let n=0;n<500;n++){if(s.get('adminRuns',run1.id)?.status!=='running')break;await new Promise(r=>setTimeout(r,20));}
 assert.equal(s.get('adminRuns',run1.id)?.status,'completed');

 // Follow-up turn
 const run2=agent.startAdminTurn(thread.id,owner.id,{message:'Follow-up prompt 2',connectionId:connection.id,model:'fixture'});
 for(let n=0;n<500;n++){if(s.get('adminRuns',run2.id)?.status!=='running')break;await new Promise(r=>setTimeout(r,20));}
 assert.equal(s.get('adminRuns',run2.id)?.status,'completed');

 const t=agent.adminThread(thread.id,owner.id);
 assert.equal(t.messages.length,4);
 assert.equal(t.messages[0].role,'user');
 assert.equal(t.messages[0].text,'Initial prompt 1');
 assert.equal(t.messages[1].role,'assistant');
 assert.equal(t.messages[2].role,'user');
 assert.equal(t.messages[2].text,'Follow-up prompt 2');
 assert.equal(t.messages[3].role,'assistant');
});

test('messages can be edited and deleted in assistant session',async()=>{
 const thread=agent.createAdminThread(owner.id);
 const msg=s.put('adminMessages',{threadId:thread.id,role:'user',text:'Original text'});
 
 // Edit message
 const editRes=await request('PATCH',`/api/admin/threads/${thread.id}/messages/${msg.id}`,ownerToken,{text:'Edited text'});
 assert.equal(editRes.statusCode,200);
 assert.equal(s.get('adminMessages',msg.id)?.text,'Edited text');

 // Delete message
 const delRes=await request('DELETE',`/api/admin/threads/${thread.id}/messages/${msg.id}`,ownerToken);
 assert.equal(delRes.statusCode,200);
 assert.equal(s.get('adminMessages',msg.id),undefined);
});

test('sessions can be forked into separate sessions with parentThreadId and copied messages',async()=>{
 const thread=agent.createAdminThread(owner.id);
 s.put('adminMessages',{threadId:thread.id,role:'user',text:'Turn 1 user',created:'2026-01-01T00:00:01.000Z'});
 s.put('adminMessages',{threadId:thread.id,role:'assistant',text:'Turn 1 assistant',created:'2026-01-01T00:00:02.000Z'});
 const msg3=s.put('adminMessages',{threadId:thread.id,role:'user',text:'Turn 2 user',created:'2026-01-01T00:00:03.000Z'});
 s.put('adminMessages',{threadId:thread.id,role:'assistant',text:'Turn 2 assistant',created:'2026-01-01T00:00:04.000Z'});

 // Full fork
 const forkRes=await request('POST',`/api/admin/threads/${thread.id}/fork`,ownerToken,{title:'Forked Conversation'});
 assert.equal(forkRes.statusCode,200);
 const forkedData=JSON.parse(forkRes.body);
 assert.equal(forkedData.parentThreadId,thread.id);
 assert.equal(forkedData.title,'Forked Conversation');
 assert.equal(forkedData.messages.length,4);

 // Partial fork up to Turn 2 user message
 const partialRes=await request('POST',`/api/admin/threads/${thread.id}/fork`,ownerToken,{title:'Partial Fork',messageId:msg3.id});
 assert.equal(partialRes.statusCode,200);
 const partialData=JSON.parse(partialRes.body);
 assert.equal(partialData.parentThreadId,thread.id);
 assert.equal(partialData.title,'Partial Fork');
 assert.equal(partialData.messages.length,3);
 assert.equal(partialData.messages[2].text,'Turn 2 user');
});

test('sessions can use and create agent skills via admin tools',async()=>{
 const thread=agent.createAdminThread(owner.id);
 const run=s.put('adminRuns',{threadId:thread.id,authorId:owner.id,status:'running'});
 const tools=agent.adminTools(run,{connectionId:connection.id,model:'fixture'});

 const createSkillTool=tools.find(t=>t.name==='create_skill')!;
 assert.ok(createSkillTool);

 // Create a skill
 const createResult=await createSkillTool.execute('call_create_skill',{
  name:'deploy-verification',
  description:'Verifies container and HTTP endpoints before signoff',
  content:'1. Check docker ps\n2. Verify health endpoint\n3. Confirm SSL status'
 });
 const parsed=JSON.parse(createResult.content[0].text);
 assert.equal(parsed.ok,true);
 assert.equal(parsed.skill.name,'deploy-verification');
 assert.equal(parsed.skill.active,true);

 // List skills
 const listSkillTool=tools.find(t=>t.name==='list_skills')!;
 const listResult=await listSkillTool.execute('call_list_skills',{});
 const listed=JSON.parse(listResult.content[0].text);
 assert.ok(listed.some((s:any)=>s.name==='deploy-verification'));

 // Use skill
 const useSkillTool=tools.find(t=>t.name==='use_skill')!;
 const useResult=await useSkillTool.execute('call_use_skill',{nameOrId:'deploy-verification'});
 const used=JSON.parse(useResult.content[0].text);
 assert.equal(used.name,'deploy-verification');
 assert.ok(used.content.includes('Check docker ps'));

 // Deactivate skill via tool
 const deactivateSkillTool=tools.find(t=>t.name==='deactivate_skill')!;
 assert.ok(deactivateSkillTool);
 const deactivateResult=await deactivateSkillTool.execute('call_deactivate_skill',{nameOrId:'deploy-verification'});
 const deactivated=JSON.parse(deactivateResult.content[0].text);
 assert.equal(deactivated.ok,true);
 assert.equal(deactivated.skill.active,false);
});

test('skill resources can be activated, deactivated via PATCH/POST and deleted via API',async()=>{
 // Create a skill resource
 const createRes=await app.inject({
  method:'POST',
  url:'/api/resources',
  headers:{authorization:`Bearer ${ownerToken}`},
  payload:{
   name:'ci-cleanup',
   kind:'skill',
   content:'echo "cleaning containers"'
  }
 });
 assert.equal(createRes.statusCode,200);
 const skill=createRes.json();
 assert.equal(skill.name,'ci-cleanup');
 assert.equal(skill.active,false);

 // Activate skill
 const activateRes=await app.inject({
  method:'POST',
  url:`/api/resources/${skill.id}/activate`,
  headers:{authorization:`Bearer ${ownerToken}`}
 });
 assert.equal(activateRes.statusCode,200);
 assert.equal(activateRes.json().active,true);

 // Deactivate skill via PATCH /api/resources/:id
 const patchRes=await app.inject({
  method:'PATCH',
  url:`/api/resources/${skill.id}`,
  headers:{authorization:`Bearer ${ownerToken}`},
  payload:{active:false}
 });
 assert.equal(patchRes.statusCode,200);
 assert.equal(patchRes.json().active,false);

 // Re-activate
 await app.inject({
  method:'POST',
  url:`/api/resources/${skill.id}/activate`,
  headers:{authorization:`Bearer ${ownerToken}`}
 });

 // Deactivate skill via POST /api/resources/:id/deactivate
 const postDeactivateRes=await app.inject({
  method:'POST',
  url:`/api/resources/${skill.id}/deactivate`,
  headers:{authorization:`Bearer ${ownerToken}`}
 });
 assert.equal(postDeactivateRes.statusCode,200);
 assert.equal(postDeactivateRes.json().active,false);

 // Delete skill via DELETE /api/resources/:id
 const deleteRes=await app.inject({
  method:'DELETE',
  url:`/api/resources/${skill.id}`,
  headers:{authorization:`Bearer ${ownerToken}`}
 });
 assert.equal(deleteRes.statusCode,200);
 assert.equal(deleteRes.json().ok,true);
 assert.equal(s.get('resources',skill.id),undefined);
});

test('thread exposes token counts and supports manual compaction endpoint',async()=>{
 const thread=agent.createAdminThread(owner.id);
 const tInit=agent.adminThread(thread.id,owner.id);
 assert.ok(tInit.tokens);
 assert.equal(typeof tInit.tokens.total,'number');
 assert.ok(Array.isArray(tInit.compactions));

 // Run a turn
 const run=agent.startAdminTurn(thread.id,owner.id,{message:'Hello assistant tokens',connectionId:connection.id,model:'fixture'});
 for(let n=0;n<500;n++){if(s.get('adminRuns',run.id)?.status!=='running')break;await new Promise(r=>setTimeout(r,20));}
 assert.equal(s.get('adminRuns',run.id)?.status,'completed');

 const tAfter=agent.adminThread(thread.id,owner.id);
 assert.ok(tAfter.tokens);
 assert.ok(tAfter.tokens.total>=0);

 // Test POST /api/admin/threads/:id/compact
 const compactRes=await app.inject({
  method:'POST',
  url:`/api/admin/threads/${thread.id}/compact`,
  headers:{authorization:`Bearer ${ownerToken}`},
  payload:{instructions:'Keep concise'}
 });
 // Because the fixture conversation is very small, it will either succeed or report conversation is too short/already compacted
 if(compactRes.statusCode===200){
  assert.equal(compactRes.json().ok,true);
 }else{
  assert.equal(compactRes.statusCode,400);
  assert.ok(compactRes.json().error.includes('compact')||compactRes.json().error.includes('short'));
 }
});

test('interrupted assistant run is positioned chronologically and not at the bottom after newer messages arrive',async()=>{
 const thread=agent.createAdminThread(owner.id);

 // Turn 1: user sends prompt 1, run starts and is interrupted
 const t1=new Date(Date.now()-10000).toISOString();
 const msg1=s.put('adminMessages',{threadId:thread.id,role:'user',text:'Prompt 1',created:t1});
 const run1=s.put('adminRuns',{threadId:thread.id,authorId:owner.id,title:'Prompt 1',status:'interrupted',error:'Turn was interrupted',created:new Date(Date.now()-9900).toISOString()});

 // Turn 2: user sends prompt 2 later, run completes
 const t2=new Date(Date.now()-5000).toISOString();
 const msg2=s.put('adminMessages',{threadId:thread.id,role:'user',text:'Prompt 2',created:t2});
 const run2=s.put('adminRuns',{threadId:thread.id,authorId:owner.id,title:'Prompt 2',status:'completed',created:new Date(Date.now()-4900).toISOString()});
 const msg3=s.put('adminMessages',{threadId:thread.id,role:'assistant',text:'Response 2',runId:run2.id,created:new Date(Date.now()-4500).toISOString()});

 const t=agent.adminThread(thread.id,owner.id);
 assert.equal(t.messages.length,3);
 assert.equal(t.runs.length,2);

 // Build the timeline identical to admin-console's timelineEntries
 const completedAssistantRunIds=new Set(t.messages.filter((m:any)=>m.role==='assistant'&&m.runId).map((m:any)=>m.runId));
 const unfinalizedRuns=t.runs.filter((r:any)=>!completedAssistantRunIds.has(r.id)&&(r.status==='running'||r.status==='failed'||r.status==='interrupted'||r.status==='cancelled'));

 const timeline:any[]=[
  ...t.messages.map((m:any)=>({kind:'message',data:m,created:m.created,role:m.role})),
  ...unfinalizedRuns.map((r:any)=>({kind:'run',data:r,created:r.created,role:'assistant'}))
 ].sort((a,b)=>{
  const diff=(a.created||'').localeCompare(b.created||'');
  if(diff!==0)return diff;
  if(a.role==='user'&&b.role==='assistant')return -1;
  if(a.role==='assistant'&&b.role==='user')return 1;
  return 0;
 });

 assert.equal(timeline.length,4);
 // Order MUST be: Prompt 1 -> Interrupted Run 1 -> Prompt 2 -> Response 2
 assert.equal(timeline[0].kind,'message');
 assert.equal(timeline[0].data.text,'Prompt 1');

 assert.equal(timeline[1].kind,'run');
 assert.equal(timeline[1].data.status,'interrupted');

 assert.equal(timeline[2].kind,'message');
 assert.equal(timeline[2].data.text,'Prompt 2');

 assert.equal(timeline[3].kind,'message');
 assert.equal(timeline[3].data.text,'Response 2');
});

test('deployment activation and rollback always require explicit approval even in YOLO',()=>{const t=agent.createAdminThread(owner.id);s.put('adminThreads',{id:t.id,permissionMode:'yolo'});for(const action of [{kind:'deploy',deploymentId:t.id,sha:'abc'},{kind:'rollback',selection:'abc'}]){const a=control.proposeAction(owner.id,'Explicit deployment approval',action,t.id);assert.equal(a.status,'awaiting_approval');assert.equal(a.approvalMode,'manual');}});


test('real Pi metadata-only workflow publishes and verifies without repository, code job, build or deployment',async()=>{
 const m=await import('../src/server/project-metadata.js');
 knowledgeProject=s.put('projects',{name:'Knowledge only',description:'Preserve description'});
 const initial=await m.createProjectMetadata(knowledgeProject.id,{name:knowledgeProject.name,description:knowledgeProject.description,knowledge:'Before'});
 const seeded=await m.updateProjectMetadata(knowledgeProject.id,{files:{'knowledge.md':'Before','other.md':'Preserve this'}},initial.revision);
 const kinds=['projects','repos','jobs','changes','changePipelines','releases','adminActions','selfAutomationRuns'];
 const before=Object.fromEntries(kinds.map(k=>[k,s.all(k)]));
 const thread=await chat('knowledge-only fixture: publish agreed knowledge, not code',{projectId:knowledgeProject.id});
 const readback=await m.projectKnowledge(knowledgeProject),state=await m.readProjectMetadata(knowledgeProject.id);
 assert.notEqual(readback.revision,seeded.revision);assert.equal(state.metadata.knowledge,publishedKnowledge);
 assert.equal(state.metadata.files?.['knowledge.md'],publishedKnowledge);assert.equal(state.metadata.files?.['other.md'],'Preserve this');
 assert.equal(state.metadata.name,knowledgeProject.name);assert.equal(state.metadata.description,knowledgeProject.description);
 assert.equal((await m.projectMetadataHistory(knowledgeProject.id))[0].revision,readback.revision);
 for(const kind of kinds)assert.deepEqual(s.all(kind),before[kind],kind);
 assert.equal(s.all('audit').filter(a=>a.action==='project.knowledge.update'&&a.target===`${knowledgeProject.id}:knowledge.md`).length,1);
 const run=thread.runs[0],calls=s.events(run.id).filter(e=>e.type==='tool').map(e=>e.data.name);
 assert.deepEqual(calls,['project_knowledge','save_project_knowledge','project_knowledge','project_knowledge_history','project_knowledge_revision']);
 const wire=requests.at(-1),prompt=JSON.stringify(wire.messages.filter((m:any)=>m.role==='system'||m.role==='developer'));
 for(const rule of ['metadata-only requests never start_job','Proposed text is a draft','matching readback and history evidence','self=true','authenticated project knowledge editor/API'])assert.ok(prompt.includes(rule),rule);
 assert.ok(thread.messages.some((m:any)=>m.role==='assistant'&&m.text.includes(readback.revision)));
});

test('System Assistant knowledge tools validate scope, revisions and live administrator/turn access',async()=>{
 const m=await import('../src/server/project-metadata.js'),g=await import('../src/server/git.js');
 const user=s.put('users',{role:'admin',name:'Knowledge administrator'}),project=s.put('projects',{name:'Guarded'});
 const thread=agent.createAdminThread(user.id),run=s.put('adminRuns',{threadId:thread.id,authorId:user.id,status:'running'});
 const tools=agent.adminTools(run,{connectionId:connection.id,model:'fixture'});
 const invoke=async(name:string,args:any)=>JSON.parse((await tools.find(t=>t.name===name)!.execute('knowledge',args)).content[0].text);
 for(const projectId of [undefined,'','../invalid','missing-project',23])await assert.rejects(()=>invoke('project_knowledge',{projectId}));
 const first=await invoke('project_knowledge',{projectId:project.id}),args={projectId:project.id,path:'knowledge.md',content:'Agreed',revision:first.revision};
 for(const patch of [{revision:undefined},{revision:''},{revision:' '},{revision:1},{path:42},{content:42},{path:'../escape'}])await assert.rejects(()=>invoke('save_project_knowledge',{...args,...patch}));
 const saved=await invoke('save_project_knowledge',args);
 await assert.rejects(()=>invoke('save_project_knowledge',{...args,content:'Stale'}),/changed/);
 assert.equal((await invoke('save_project_knowledge',{...args,revision:saved.revision})).revision,saved.revision);
 const history=await m.projectMetadataHistory(project.id),auditCount=s.all('audit').length;
 // Block the persistence lock, start a save, then revoke the actor before it acquires the lock.
 for(const revoke of ['disabled','demoted','cancelled','deleted-project']){
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(r=>entered=r);
  const lock=g.locked(`project-metadata:${project.id}`,async()=>{entered();await new Promise<void>(r=>release=r);});await held;
  const pending=invoke('save_project_knowledge',{...args,revision:saved.revision,content:revoke});
  const rejected=assert.rejects(pending,/administrator|no longer running|access denied/);
  await new Promise(r=>setTimeout(r,10));
  if(revoke==='disabled')s.put('users',{id:user.id,disabled:true});
  if(revoke==='demoted')s.put('users',{id:user.id,role:'operator',projects:[project.id]});
  if(revoke==='cancelled')s.put('adminRuns',{id:run.id,status:'cancelled'});
  if(revoke==='deleted-project')s.del('projects',project.id);
  release();await lock;await rejected;
  s.put('users',{id:user.id,role:'admin',disabled:false});s.put('adminRuns',{id:run.id,status:'running'});s.put('projects',project);
  assert.deepEqual(await m.projectMetadataHistory(project.id),history);assert.equal((await m.projectKnowledge(project)).revision,saved.revision);
 }
 assert.equal(s.all('audit').length,auditCount);
 s.put('adminRuns',{id:run.id,status:'completed'});
});
