import {test,beforeAll,afterAll} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,symlink,link} from 'node:fs/promises';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {existsSync,renameSync,symlinkSync,writeFileSync} from 'node:fs';
import Fastify from 'fastify';
import {createTempRoot,cleanupTempRoot} from './helpers/temp-dir.js';
import {startOpenAISseMock} from './helpers/openai-sse-mock.js';
const {root}=await createTempRoot('orchestra-workspace-');
const s=await import('../src/server/store.js'),w=await import('../src/server/workspace-runtime.js'),d=await import('../src/server/workspace-data.js');
const {registerWorkspaceRoutes}=await import('../src/server/workspace.js');
const {command,importRepository}=await import('../src/server/git.js');
const p=s.put('projects',{name:'Workspace fixture'}),foreign=s.put('projects',{name:'Private'});
const owner=s.put('users',{role:'owner',name:'Owner'}),operator=s.put('users',{role:'operator',projects:[p.id]}),viewer=s.put('users',{role:'viewer',projects:[p.id]});
const device=s.put('devices',{userId:owner.id}),operatorDevice=s.put('devices',{userId:operator.id}),viewerDevice=s.put('devices',{userId:viewer.id});
let repo:any,scope:any,connection:any;
const wire:any[]=[];
const mockAi=await startOpenAISseMock(({body:parsed,send:chunk})=>{
 wire.push(parsed);
 const last=parsed.messages.at(-1),text=JSON.stringify(last.content);
 if(last.role==='user'&&text.includes('EDIT-FIXTURE')){chunk({role:'assistant',tool_calls:[{index:0,id:'edit',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'direct.txt',content:'direct edit',revision:s.hash('')})}}]});chunk({},'tool_calls');}
 else if(last.role==='user'&&text.includes('MANY-TOOLS-FIXTURE')){chunk({role:'assistant',tool_calls:[{index:0,id:'mt-1',type:'function',function:{name:'list_files',arguments:'{}'}}]});chunk({},'tool_calls');}
 else if(last.role==='tool'&&parsed.messages.some((m:any)=>m.role==='user'&&JSON.stringify(m.content).includes('MANY-TOOLS-FIXTURE'))){
  const toolCount=parsed.messages.filter((m:any)=>m.role==='tool').length;
  if(toolCount<55){chunk({role:'assistant',tool_calls:[{index:0,id:`mt-${toolCount+1}`,type:'function',function:{name:'list_files',arguments:'{}'}}]});chunk({},'tool_calls');}
  else {chunk({role:'assistant',content:'Completed 55 tool calls without hitting a limit.'});chunk({},'stop');}
 }
 else if(last.role==='user'&&text.includes('SPAWN-FIXTURE')){chunk({role:'assistant',tool_calls:[{index:0,id:'spawn',type:'function',function:{name:'spawn_agent',arguments:JSON.stringify({title:'Child output',message:'Child remembers identity'})}}]});chunk({},'tool_calls');}
 else if(last.role==='user'&&text.includes('COMMAND-FIXTURE')){chunk({role:'assistant',tool_calls:[{index:0,id:'cmd',type:'function',function:{name:'bash',arguments:JSON.stringify({command:text.includes('HOLD-COMMAND-FIXTURE')?'sleep 30; printf forbidden > demoted.txt':'printf approved > approved.txt',timeoutSeconds:10})}}]});chunk({},'tool_calls');}
 else if(last.role==='user'&&text.includes('REASONING-FIXTURE')){chunk({role:'assistant',reasoning_content:'Deliberating carefully. '});chunk({reasoning_content:'Done thinking.'});chunk({content:'Reasoned answer.'});chunk({},'stop');}
 else {chunk({role:'assistant',content:'Persistent named agent response.'});chunk({},'stop');}
},{id:'workspace'});
const app=Fastify();app.setErrorHandler((e:any,_req,reply)=>reply.code(e.statusCode||400).send({error:e.message}));app.addHook('preHandler',async(req:any)=>{req.user=s.get('users',String(req.headers['x-user']||owner.id));req.device=s.get('devices',String(req.headers['x-device']||device.id));});registerWorkspaceRoutes(app);
const request=(method:string,path:string,payload?:any,user=owner,dev=device)=>app.inject({method:method as any,url:'/api/workspace'+path,payload,headers:{'x-user':user.id,'x-device':dev.id}});
const input=(message:string,allowEdits=false,allowCommands=false)=>({message,connectionId:connection.id,model:'fixture',allowEdits,allowCommands});
async function wait(id:string){for(let n=0;n<600;n++){const t=s.get('workspaceTurns',id)!;if(!['queued','running'].includes(t.status))return t;await new Promise(r=>setTimeout(r,20));}throw Error('Workspace fixture timed out');}
const create=(extra:any={})=>w.createSession(owner.id,device.id,p.id,{scopeId:scope.id,...extra});
beforeAll(async()=>{
 const source=join(root,'source');await mkdir(source);await command('git',['init','-b','main',source]);await mkdir(join(source,'packages'));await mkdir(join(source,'packages','app'));await writeFile(join(source,'packages','app','app.txt'),'app');await writeFile(join(source,'README.md'),'fixture');await command('git',['-C',source,'add','.']);await command('git',['-C',source,'-c','user.name=Fixture','-c','user.email=fixture@local','commit','-m','fixture']);
 repo=await importRepository(source,'Fixture repository',p.id);scope=d.mapRepositories(p.id)[0];
 connection=s.put('connections',{name:'Fixture',provider:'workspace-fixture',ownerId:owner.id,status:'connected',secret:s.encrypt({type:'api_key',key:'fixture-secret-value'}),config:{name:'Fixture',api:'openai-completions',baseUrl:mockAi.baseUrl,models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text'],contextWindow:32000,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}});await app.ready();
});
afterAll(async()=>{await app.close();await mockAi.close();await cleanupTempRoot(root,s.db);});

test('primary API creates direct persistent Pi chat, edits host checkout and reopens same JSONL without legacy jobs',async()=>{
 const response=await request('POST',`/projects/${p.id}/sessions`,{scopeId:scope.id,mode:'host'});assert.equal(response.statusCode,200,response.body);const chat=response.json();
 const first=await request('POST',`/sessions/${chat.id}/messages`,input('EDIT-FIXTURE remember this',true));assert.equal(first.statusCode,200,first.body);
 const result=await wait(first.json().id);assert.equal(result.status,'completed',result.error);
 const stored=s.get('workspaceSessions',chat.id)!;assert.ok(stored.sessionFile);
 assert.equal(await readFile(join(d.checkoutPath(repo.id),'direct.txt'),'utf8'),'direct edit');
 const second=w.startTurn(owner.id,device.id,chat.id,input('What did we remember?'));assert.equal((await wait(second.id)).status,'completed');
 assert.equal(s.get('workspaceSessions',chat.id)?.sessionFile,stored.sessionFile);assert.ok(JSON.stringify(wire.at(-1).messages).includes('EDIT-FIXTURE remember this'));
 const snap=await request('GET',`/sessions/${chat.id}`);assert.equal(snap.json().session.sessionFile,undefined);assert.ok(snap.json().events.some((e:any)=>e.type==='tool_result'));
 assert.equal(s.all('jobs').length,0);assert.equal(s.all('changes').length,0);
});

test('mapping boundaries, symlink and secret denial, checkout-wide durable exclusion',async()=>{
 assert.throws(()=>d.createScope(p.id,repo.id,'escape','../escape'),/Invalid/);
 assert.throws(()=>d.createScope(foreign.id,repo.id,'foreign','packages'),/outside project/);
 const sub=d.createScope(p.id,repo.id,'App','packages/app');const map=(await d.resolveScope(p.id,sub.id))!;
 assert.equal(map.cwd,join(d.checkoutPath(repo.id),'packages','app'));
 assert.throws(()=>d.filePath(map.cwd,'../outside'),/outside/);assert.throws(()=>d.filePath(map.cwd,'.env',true),/Protected/);assert.throws(()=>d.filePath(map.cwd,'.git/config',true),/Protected/);
 await symlink(join(root,'not-yet-created'),join(map.cwd,'broken-escape'));assert.throws(()=>d.filePath(map.cwd,'broken-escape',true),/Symlink/);
 await symlink(root,join(map.cwd,'escape'));assert.throws(()=>d.filePath(map.cwd,'escape/foo',true),/Symlink/);
 const bad=d.createScope(p.id,repo.id,'Symlink','packages/app/escape');await assert.rejects(()=>d.resolveScope(p.id,bad.id),/escapes/);
 assert.equal(d.acquireLease(map.root,'owner1'),true);assert.equal(d.acquireLease(map.cwd,'owner2'),false);d.releaseLease('owner1');assert.equal(d.acquireLease(map.cwd,'owner2'),true);d.releaseLease('owner2');
});

test('curated memory crosses sessions but not identity/project; CAS, instructions and legacy provenance',async()=>{
 const agent=s.put('agents',{projectId:p.id,name:'Ada',instructions:'I am Ada, careful and consistent.'});
 const chat=create({agentId:agent.id});await d.initializeMemory(p);const files=d.readMemory(chat);assert.ok(files.find(f=>f.path==='MEMORY.md')!.content.includes('Source project.json revision:'));
 const path=`agents/${agent.id}/MEMORY.md`,old=d.readMemory(chat,path)[0];d.writeMemory(chat,path,'Durable decision',old.revision,agent.id);
 assert.throws(()=>d.writeMemory(chat,path,'stale',old.revision,agent.id),/Memory changed/);
 const another=create({agentId:agent.id});assert.equal(d.readMemory(another,path)[0].content,'Durable decision');assert.equal(another.identity,chat.identity);
 assert.throws(()=>d.readMemory(create(),path),/scope denied/);
 assert.throws(()=>d.writeMemory(chat,'INSTRUCTIONS.md','grant root',s.hash(''),agent.id),/write scope denied/);
 const t=w.startTurn(owner.id,device.id,another.id,input('load memory in new session'));assert.equal((await wait(t.id)).status,'completed');assert.ok(JSON.stringify(wire.at(-1)).includes('Durable decision'));
 const isolated=w.createSession(owner.id,device.id,foreign.id,{});await d.initializeMemory(foreign);assert.ok(!JSON.stringify(d.readMemory(isolated)).includes('Durable decision'));assert.throws(()=>w.createSession(owner.id,device.id,foreign.id,{agentId:agent.id}),/outside project/);
 const previous=s.get('workspaceMigrations',p.id);await d.initializeMemory(p);assert.equal(s.get('workspaceMigrations',p.id)?.sourceRevision,previous?.sourceRevision);assert.equal(d.readMemory(another,path)[0].content,'Durable decision');
});

test('hierarchy delegates through same runtime, releases parent writer, attributes output and delivers deduplicated parent messages',async()=>{
 const parent=create();const turn=w.startTurn(owner.id,device.id,parent.id,input('SPAWN-FIXTURE',true));assert.equal((await wait(turn.id)).status,'completed');
 const child=s.all('workspaceSessions').find(c=>c.parentSessionId===parent.id)!;assert.ok(child);const childTurn=s.all('workspaceTurns').find(t=>t.sessionId===child.id)!;assert.equal((await wait(childTurn.id)).status,'completed');
 assert.ok(w.allEvents(parent.id).some(e=>e.type==='child_result'&&e.data.sessionId===child.id));
 const delivery=s.all('workspaceDeliveries').find(m=>m.toSessionId===parent.id)!;assert.equal(delivery.status,'pending');
 const next=w.startTurn(owner.id,device.id,parent.id,input('Read child report'));assert.equal((await wait(next.id)).status,'completed');assert.equal(s.get('workspaceDeliveries',delivery.id)?.status,'delivered');
 const file=s.get('workspaceSessions',parent.id)!.sessionFile;const transcript=await readFile(file,'utf8');assert.ok(transcript.includes('workspace-delivery:'+delivery.id));
 s.put('workspaceDeliveries',{id:delivery.id,status:'pending'});const resumed=w.startTurn(owner.id,device.id,parent.id,input('Do not repeat delivery'));assert.equal((await wait(resumed.id)).status,'completed');assert.equal((await readFile(file,'utf8')).split('workspace-delivery:'+delivery.id).length,transcript.split('workspace-delivery:'+delivery.id).length);
 const unrelated=create();assert.throws(()=>w.communicate(owner.id,device.id,parent.id,unrelated.id,'No'),/relationship/);
});

test('host commands need exact initiating-device admin approval; no implicit shell authority',async()=>{
 const chat=create();const turn=w.startTurn(owner.id,device.id,chat.id,input('COMMAND-FIXTURE',true,true));
 let approval:any;for(let n=0;n<300;n++){approval=s.all('workspaceApprovals').find(a=>a.turnId===turn.id);if(approval)break;await new Promise(r=>setTimeout(r,20));}
 assert.ok(approval);assert.equal(approval.command,'printf approved > approved.txt');const secondDevice=s.put('devices',{userId:owner.id});assert.throws(()=>w.decideWorkspaceApproval(owner.id,secondDevice.id,approval.id,true),/initiating/);
 w.decideWorkspaceApproval(owner.id,device.id,approval.id,true);assert.equal((await wait(turn.id)).status,'completed');assert.equal(await readFile(join(d.checkoutPath(repo.id),'approved.txt'),'utf8'),'approved');assert.equal(s.get('workspaceApprovals',approval.id)?.status,'consumed');
 const noGrant=create();const denied=w.startTurn(owner.id,device.id,noGrant.id,input('COMMAND-FIXTURE',false,false));await wait(denied.id);assert.ok(w.allEvents(noGrant.id).some(e=>e.type==='tool_result'&&JSON.stringify(e.data).includes('not permitted')));
});

test('permissions are revalidated at routes and tools, device removal and provider revocation deny',async()=>{
 const chat=create();assert.equal((await request('POST',`/sessions/${chat.id}/messages`,input('forbidden'),viewer,viewerDevice)).statusCode,403);
 assert.equal((await request('GET',`/projects/${foreign.id}`,undefined,operator,operatorDevice)).statusCode,403);
 const turn=s.put('workspaceTurns',{sessionId:chat.id,projectId:p.id,authorId:owner.id,deviceId:device.id,status:'running',scopeRevision:scope.revision,connectionId:connection.id});
 const tools=w.workspaceTools(turn,await d.resolveScope(p.id,scope.id),new AbortController().signal);
 s.put('connections',{id:connection.id,status:'disconnected'});await assert.rejects(()=>tools[0].execute('fixture',{}),/Provider access revoked/);s.put('connections',{id:connection.id,status:'connected'});
 s.del('devices',device.id);await assert.rejects(()=>tools[0].execute('fixture',{}),/access revoked/);s.put('devices',{...device});s.put('users',{id:owner.id,disabled:true});await assert.rejects(()=>tools[0].execute('fixture',{}),/access revoked/);s.put('users',{id:owner.id,disabled:false});s.put('workspaceTurns',{id:turn.id,status:'completed'});
 const opChat=w.createSession(operator.id,operatorDevice.id,p.id,{scopeId:scope.id});const opTurn=s.put('workspaceTurns',{sessionId:opChat.id,projectId:p.id,authorId:operator.id,deviceId:operatorDevice.id,status:'running',scopeRevision:scope.revision,connectionId:connection.id});s.put('users',{id:operator.id,projects:[]});assert.throws(()=>w.guard(opTurn),/access revoked/);s.put('users',{id:operator.id,projects:[p.id]});s.put('workspaceTurns',{id:opTurn.id,status:'completed'});
});

test('cancellation during host approval preserves cancelled status and revocation aborts in-flight work',async()=>{
 const chat=create();const turn=w.startTurn(owner.id,device.id,chat.id,input('COMMAND-FIXTURE',true,true));
 for(let n=0;n<300&&!s.all('workspaceApprovals').some(a=>a.turnId===turn.id);n++)await new Promise(r=>setTimeout(r,20));
 await w.cancelSession(owner.id,device.id,chat.id);assert.equal((await wait(turn.id)).status,'cancelled');await new Promise(r=>setTimeout(r,200));assert.equal(s.get('workspaceTurns',turn.id)?.status,'cancelled');
 const other=create();const revoked=w.startTurn(owner.id,device.id,other.id,input('COMMAND-FIXTURE',true,true));
 for(let n=0;n<300&&!s.all('workspaceApprovals').some(a=>a.turnId===revoked.id);n++)await new Promise(r=>setTimeout(r,20));
 s.put('connections',{id:connection.id,status:'disconnected'});assert.equal((await wait(revoked.id)).status,'failed');s.put('connections',{id:connection.id,status:'connected'});
});

test('tracked approved processes terminate on cancellation, clean background writers and recover before releasing leases',async()=>{
 const ctl=new AbortController();const running=w.executeProcess('/bin/bash',['-c','sleep 30'],root,ctl.signal,30000,undefined,'cancel-process');
 for(let i=0;i<100&&!s.all('workspaceProcesses').length;i++)await new Promise(r=>setTimeout(r,5));assert.equal(s.all('workspaceProcesses').length,1);ctl.abort();await assert.rejects(()=>running,/cancelled/);assert.equal(s.all('workspaceProcesses').length,0);
 const output=await w.executeProcess('/bin/bash',['-c','sleep 30 >/dev/null 2>&1 & echo $!'],root,new AbortController().signal,3000,undefined,'background-process');
 const pid=Number(output.trim());try{const stat=await readFile(`/proc/${pid}/stat`,'utf8');assert.equal(stat.slice(stat.lastIndexOf(')')+2).split(' ')[0],'Z');}catch(e:any){if(e.code!=='ENOENT')throw e;}
 const orphan=spawn('/bin/sleep',['30'],{detached:true,stdio:'ignore'});await new Promise<void>(r=>orphan.once('spawn',r));
 const stat=await readFile(`/proc/${orphan.pid}/stat`,'utf8');const chat=create();const turn=s.put('workspaceTurns',{sessionId:chat.id,projectId:p.id,status:'running'});
 s.put('workspaceProcesses',{turnId:turn.id,pid:orphan.pid,bootId:(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim(),start:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]});assert.equal(d.acquireLease(root,turn.id),true);
 await w.recoverWorkspace();assert.equal(s.get('workspaceTurns',turn.id)?.status,'interrupted');assert.equal(s.all('workspaceProcesses').length,0);assert.equal(s.all('workspaceLeases').length,0);assert.equal(d.acquireLease(root,'next-writer'),true);d.releaseLease('next-writer');
 const quarantined=s.put('workspaceLeases',{root,turnId:'uncertain',quarantined:true});assert.throws(()=>d.acquireLease(root,'blocked'),/quarantined/);s.del('workspaceLeases',quarantined.id);
});

test('subtree cancellation stops queued descendants without touching unrelated sessions',async()=>{
 const parent=create(),child=create({parentSessionId:parent.id}),grandchild=create({parentSessionId:child.id}),other=create();
 const turns=[parent,child,grandchild,other].map(c=>s.put('workspaceTurns',{sessionId:c.id,projectId:p.id,status:'queued'}));
 await w.cancelSession(owner.id,device.id,parent.id,true);assert.deepEqual(turns.map(t=>s.get('workspaceTurns',t.id)?.status),['cancelled','cancelled','cancelled','queued']);s.put('workspaceTurns',{id:turns[3].id,status:'cancelled'});
});

test('sandbox unavailable is explicit and never executes on host; restart marks accepted work interrupted, migration/export preserves records',async()=>{
 const availability=await w.sandboxAvailability();if(!availability.available){const chat=create({mode:'sandbox'}),turn=w.startTurn(owner.id,device.id,chat.id,input('EDIT-FIXTURE',true));const done=await wait(turn.id);assert.equal(done.status,'failed');assert.match(done.error,/Sandbox unavailable/);assert.ok(!s.get('workspaceSessions',chat.id)?.sessionFile);}
 const job=s.put('jobs',{projectId:p.id,title:'Legacy active',status:'running',sessionFile:'/private/path',context:{secret:'do not export'}});s.event(job.id,'text','legacy output');
 const chat=create();const queued=s.put('workspaceTurns',{sessionId:chat.id,projectId:p.id,status:'queued',message:'accepted before restart'});await w.recoverWorkspace();assert.equal(s.get('workspaceTurns',queued.id)?.status,'interrupted');assert.equal(s.get('jobs',job.id)?.status,'running');
 const exported=(await request('GET',`/projects/${p.id}/legacy-export`)).json();assert.equal(exported.records.jobs[0].id,job.id);assert.equal(exported.records.jobs[0].sessionFile,undefined);assert.equal(exported.records.jobs[0].context,undefined);assert.equal(exported.events[job.id][0].data,'legacy output');
});


test('workspace never falls back to ambient model credentials; curated context redacts known connection secrets',async()=>{
 const {workspaceModelRuntime}=await import('../src/server/providers.js');
 const ambient=s.put('connections',{provider:'openai',ownerId:owner.id,status:'connected'});
 const before=process.env.OPENAI_API_KEY;process.env.OPENAI_API_KEY='ambient-must-not-be-used';
 try{await assert.rejects(()=>workspaceModelRuntime(ambient.id),/explicit stored connection credentials/);}finally{if(before===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=before;}
 const chat=create();await d.initializeMemory(p);const path=`agents/${chat.agentId}/MEMORY.md`,old=d.readMemory(chat,path)[0];
 d.writeMemory(chat,path,'Never disclose fixture-secret-value',old.revision,chat.agentId);
 const turn=w.startTurn(owner.id,device.id,chat.id,input('Load sanitized context'));assert.equal((await wait(turn.id)).status,'completed');
 assert.ok(!JSON.stringify(wire.at(-1)).includes('fixture-secret-value'));assert.ok(JSON.stringify(wire.at(-1)).includes('[REDACTED]'));
 const response=await request('GET',`/sessions/${chat.id}/memory`);assert.ok(!response.body.includes('fixture-secret-value'));
});


test('first-turn mailbox delivery creates context without requiring an existing transcript',async()=>{
 const persona=s.put('agents',{projectId:p.id,name:'Ada',instructions:'Ada identity'});
 const parent=create({agentId:persona.id}),child=create({parentSessionId:parent.id,agentId:'orchestra'});
 assert.equal(child.agentName,'Orchestra');assert.notEqual(child.identity,parent.identity);
 const delivery=w.communicate(owner.id,device.id,parent.id,child.id,'Before first prompt');
 const turn=w.startTurn(owner.id,device.id,child.id,input('First child turn'));
 const done=await wait(turn.id);assert.equal(done.status,'completed',done.error);
 assert.equal(s.get('workspaceDeliveries',delivery.id)?.status,'delivered');
 assert.ok(JSON.stringify(wire.at(-1)).includes('Before first prompt'));
});

test('cancelled sessions cannot reopen a transcript until the previous runtime has cleaned up',async()=>{
 const chat=create(),turn=w.startTurn(owner.id,device.id,chat.id,input('COMMAND-FIXTURE',true,true));
 for(let n=0;n<300&&!s.all('workspaceApprovals').some(a=>a.turnId===turn.id);n++)await new Promise(r=>setTimeout(r,20));
 await w.cancelSession(owner.id,device.id,chat.id);
 assert.throws(()=>w.startTurn(owner.id,device.id,chat.id,input('too early')),/cleanup/);
 await new Promise(r=>setTimeout(r,250));
 const resumed=w.startTurn(owner.id,device.id,chat.id,input('After cancellation cleanup'));
 assert.equal((await wait(resumed.id)).status,'completed');
});

test('host-shell authority is revalidated after administrator demotion',()=>{
 const chat=create();const turn=s.put('workspaceTurns',{sessionId:chat.id,projectId:p.id,authorId:owner.id,deviceId:device.id,status:'running',scopeRevision:scope.revision,connectionId:connection.id,hostAuthority:true});
 s.put('users',{id:owner.id,role:'operator',projects:[p.id]});
 try{assert.throws(()=>w.guard(turn),/Host shell administrator authority revoked/);}
 finally{s.put('users',{...owner});s.put('workspaceTurns',{id:turn.id,status:'completed'});}
});


test('scoped file I/O rejects oversized/special/hardlinked files and pins parents against symlink swaps',async()=>{
 const map=(await d.resolveScope(p.id,scope.id))!;
 const huge=join(map.cwd,'oversized.txt');await writeFile(huge,'x'.repeat(131073));assert.throws(()=>d.readTextFile(huge,131072),/File too large/);
 const fifo=join(map.cwd,'pipe');await command('mkfifo',[fifo]);assert.throws(()=>d.readTextFile(fifo,131072),/Only regular/);
 await link(join(map.cwd,'README.md'),join(map.cwd,'hardlinked'));assert.throws(()=>d.readTextFile(join(map.cwd,'hardlinked'),131072),/Only regular/);
 const parent=join(map.cwd,'pinned'),moved=join(map.cwd,'pinned-moved'),outside=join(root,'outside-pin');await mkdir(parent);await mkdir(outside);await writeFile(join(outside,'target.txt'),'outside unchanged');
 d.withScopedPath(map.cwd,'pinned/target.txt',false,path=>{renameSync(parent,moved);symlinkSync(outside,parent);writeFileSync(path,'inside pinned directory');});
 assert.equal(await readFile(join(moved,'target.txt'),'utf8'),'inside pinned directory');assert.equal(await readFile(join(outside,'target.txt'),'utf8'),'outside unchanged');
});

test('large legacy knowledge is preserved without blocking new project conversations',async()=>{
 const project=s.put('projects',{name:'Large legacy knowledge'}),knowledge='legacy knowledge '.repeat(5000);
 const {createProjectMetadata}=await import('../src/server/project-metadata.js');const original=await createProjectMetadata(project.id,{name:project.name,knowledge});
 await d.initializeMemory(project);const chat=w.createSession(owner.id,device.id,project.id,{}),memory=d.readMemory(chat).find(f=>f.path==='MEMORY.md')!;
 assert.match(memory.content,/exceeds the 64 KiB/);assert.ok(Buffer.byteLength(memory.content)<=65536);
 assert.ok((await readFile(join(d.memoryRoot(project.id),'LEGACY-KNOWLEDGE.md'),'utf8')).includes(knowledge));assert.equal(s.get('workspaceMigrations',project.id)?.sourceRevision,original.revision);
 const turn=w.startTurn(owner.id,device.id,chat.id,input('Use curated memory'));const done=await wait(turn.id);assert.equal(done.status,'completed',done.error);
});

test('demoting the initiating administrator terminates an already approved running host process',async()=>{
 const chat=create(),turn=w.startTurn(owner.id,device.id,chat.id,input('HOLD-COMMAND-FIXTURE',true,true));
 try{
  let approval:any;for(let n=0;n<300;n++){approval=s.all('workspaceApprovals').find(a=>a.turnId===turn.id);if(approval)break;await new Promise(r=>setTimeout(r,20));}assert.ok(approval);
  w.decideWorkspaceApproval(owner.id,device.id,approval.id,true);
  for(let n=0;n<300&&!s.all('workspaceProcesses').some(t=>t.turnId===turn.id);n++)await new Promise(r=>setTimeout(r,20));assert.ok(s.all('workspaceProcesses').some(t=>t.turnId===turn.id));
  s.put('users',{id:owner.id,role:'operator',projects:[p.id]});const done=await wait(turn.id);assert.equal(done.status,'failed');assert.equal(s.all('workspaceProcesses').filter(t=>t.turnId===turn.id).length,0);
  await assert.rejects(()=>readFile(join(d.checkoutPath(repo.id),'demoted.txt')),/ENOENT/);
 }finally{s.put('users',{...owner});await w.cancelSession(owner.id,device.id,chat.id);}
});

test('project workspace discovery matches connection access and isolated network runtime',async()=>{
 const path=`/projects/${p.id}/connections`;
 const list=await request('GET',path);assert.ok(list.json().some((c:any)=>c.id===connection.id));assert.ok(!list.body.includes('fixture-secret-value'));
 const models=await request('GET',`${path}/${connection.id}/models`);assert.equal(models.statusCode,200,models.body);assert.deepEqual(models.json().models.map((m:any)=>m.id),['fixture']);assert.ok(!models.body.includes('fixture-secret-value'));
 assert.equal((await request('GET',`${path}/${connection.id}/models`,undefined,operator,operatorDevice)).statusCode,404);
 const shared=s.put('connections',{name:'Shared',provider:'workspace-fixture',ownerId:owner.id,shared:true,projects:[p.id],status:'connected',secret:connection.secret,config:connection.config});
 assert.equal((await request('GET',`${path}/${shared.id}/models`,undefined,operator,operatorDevice)).statusCode,200);
 s.put('connections',{id:shared.id,projects:[]});assert.equal((await request('GET',`${path}/${shared.id}/models`,undefined,operator,operatorDevice)).statusCode,404);
 const missing=s.put('connections',{name:'Missing',provider:'openai',ownerId:owner.id,status:'connected'});
 const error=await request('GET',`${path}/${missing.id}/models`);assert.match(error.body,/explicit stored connection credentials/);
 const unsupported=s.put('connections',{name:'Unsupported',provider:'unknown-extension-fixture',ownerId:owner.id,status:'connected',secret:connection.secret});
 assert.match((await request('GET',`${path}/${unsupported.id}/models`)).body,/requires an extension/);
 const malformed=s.put('connections',{name:'Bad',provider:'bad-fixture',ownerId:owner.id,status:'connected',secret:connection.secret,config:{baseUrl:'cli:secret-value'}});
 const bad=await request('GET',`${path}/${malformed.id}/models`);assert.match(bad.body,/network model provider/);assert.ok(!bad.body.includes('secret-value'));
});

test('discovery revalidates membership and device after delayed runtime creation',async()=>{
 const member=s.put('users',{role:'operator',projects:[p.id]}),dev=s.put('devices',{userId:member.id});
 const owned=s.put('connections',{name:'Owned',provider:'workspace-fixture',ownerId:member.id,status:'connected'});
 let started!:()=>void,release!:(value:any)=>void;
 const delayed=()=>{started();return new Promise<any>(r=>{release=r;});};
 const local=Fastify();local.setErrorHandler((e:any,_req,reply)=>reply.code(e.statusCode||400).send({error:e.message}));
 local.addHook('preHandler',async(req:any)=>{req.user=member;req.device=dev;});
 registerWorkspaceRoutes(local,delayed);await local.ready();
 try{
  for(const revoke of [()=>s.put('users',{id:member.id,projects:[]}),()=>s.del('devices',dev.id)]){
   let signal!:()=>void;const pendingStart=new Promise<void>(r=>{signal=r;});started=signal;
   const pending=local.inject({method:'GET',url:`/api/workspace/projects/${p.id}/connections/${owned.id}/models`});
   await pendingStart;revoke();release({getModels:()=>[{id:'private-catalog',baseUrl:'https://example.invalid'}]});
   const response=await pending;assert.notEqual(response.statusCode,200);assert.match(response.body,/Workspace access revoked/);assert.doesNotMatch(response.body,/private-catalog/);
   s.put('users',{...member});s.put('devices',{...dev});
  }
 }finally{await local.close();await w.recoverWorkspace();}
});

test('PATCH /api/workspace/sessions/:id manages metadata, locks explicit titles, auto-titles defaults and enriches project summary',async()=>{
 const agent=s.put('agents',{projectId:p.id,name:'Nova',description:'Focused architecture reviewer',instructions:'Review architecture carefully.'});
 const foreignOperator=s.put('users',{role:'operator',projects:[foreign.id]});
 const foreignDevice=s.put('devices',{userId:foreignOperator.id});

 // 1. Explicit rename, pin, archive via PATCH
 const sessionRes=await request('POST',`/projects/${p.id}/sessions`,{scopeId:scope.id,agentId:agent.id,mode:'host'});
 assert.equal(sessionRes.statusCode,200,sessionRes.body);
 const chat=sessionRes.json();
 assert.equal(chat.title,'New conversation');

 const patched=await request('PATCH',`/sessions/${chat.id}`,{title:'  Architecture review  ',pinned:true,archived:false},operator,operatorDevice);
 assert.equal(patched.statusCode,200,patched.body);
 const patchedJson=patched.json();
 assert.equal(patchedJson.title,'Architecture review');
 assert.equal(patchedJson.pinned,true);
 assert.equal(patchedJson.archived,false);
 assert.equal(patchedJson.titleLocked,true);
 assert.equal(patchedJson.sessionFile,undefined);

 // Archive toggle preserves explicit title
 const archived=await request('PATCH',`/sessions/${chat.id}`,{archived:true});
 assert.equal(archived.statusCode,200,archived.body);
 assert.equal(archived.json().archived,true);
 assert.equal(archived.json().title,'Architecture review');

 // Viewer denied; cross-project operator denied
 assert.equal((await request('PATCH',`/sessions/${chat.id}`,{pinned:false},viewer,viewerDevice)).statusCode,403);
 assert.equal((await request('PATCH',`/sessions/${chat.id}`,{pinned:false},foreignOperator,foreignDevice)).statusCode,403);

 // Explicitly renamed session (even if renamed back to 'New conversation') is NOT auto-titled on first turn
 const renamedBack=await request('PATCH',`/sessions/${chat.id}`,{title:'New conversation',archived:false});
 assert.equal(renamedBack.statusCode,200);
 assert.equal(renamedBack.json().titleLocked,true);
 const lockedTurn=w.startTurn(owner.id,device.id,chat.id,input('# Should not overwrite locked title'));
 assert.equal((await wait(lockedTurn.id)).status,'completed');
 assert.equal(s.get('workspaceSessions',chat.id)?.title,'New conversation');

 // 2. Default 'New conversation' auto-titles cleanly on first turn (strips # headings, trims to <= 72 chars, redacts secrets)
 const autoChat=create();
 const autoTurn=w.startTurn(
  owner.id,
  device.id,
  autoChat.id,
  input('\n\n###   Investigate fixture-secret-value auth latency spikes across all regional edge workers today\nSecond line details')
 );
 assert.equal((await wait(autoTurn.id)).status,'completed');
 const titled=s.get('workspaceSessions',autoChat.id)!;
 assert.ok(titled.title.startsWith('Investigate [REDACTED] auth latency spikes'));
 assert.ok(titled.title.length<=72);
 assert.ok(!titled.title.includes('fixture-secret-value'));
 assert.ok(!titled.title.startsWith('#'));

 // Subsequent turn does not overwrite already-auto-titled session
 const secondTurn=w.startTurn(owner.id,device.id,autoChat.id,input('Follow-up prompt'));
 assert.equal((await wait(secondTurn.id)).status,'completed');
 assert.equal(s.get('workspaceSessions',autoChat.id)?.title,titled.title);

 // 3. Enriched GET /api/workspace/projects/:projectId includes pendingApprovalCount, lastActivity, agent descriptions, and omits sessionFile
 const activeApproval=s.put('workspaceApprovals',{
  projectId:p.id,
  turnId:autoTurn.id,
  sessionId:autoChat.id,
  authorId:owner.id,
  deviceId:device.id,
  command:'echo ok',
  cwd:'/tmp',
  timeout:1000,
  status:'pending',
  expires:Date.now()+60000
 });
 const expiredApproval=s.put('workspaceApprovals',{
  projectId:p.id,
  turnId:autoTurn.id,
  sessionId:autoChat.id,
  authorId:owner.id,
  deviceId:device.id,
  command:'echo old',
  cwd:'/tmp',
  timeout:1000,
  status:'pending',
  expires:Date.now()-1000
 });
 try{
  const summaryRes=await request('GET',`/projects/${p.id}`);
  assert.equal(summaryRes.statusCode,200,summaryRes.body);
  assert.ok(!summaryRes.body.includes('fixture-secret-value'));
  const summary=summaryRes.json();
  const foundSession=summary.sessions.find((row:any)=>row.id===autoChat.id);
  assert.ok(foundSession);
  assert.equal(foundSession.sessionFile,undefined);
  assert.equal(foundSession.pendingApprovalCount,1);
  assert.ok(typeof foundSession.lastActivity==='string'&&foundSession.lastActivity.length>0);
  const foundAgent=summary.agents.find((row:any)=>row.id===agent.id);
  assert.deepEqual(foundAgent,{id:agent.id,name:'Nova',description:'Focused architecture reviewer'});
 }finally{
  s.del('workspaceApprovals',activeApproval.id);
  s.del('workspaceApprovals',expiredApproval.id);
 }
});

test('GET /api/workspace/sessions/:id/stream delivers live events and session updates, redacts secrets, omits sessionFile and closes on revocation',async()=>{
 const streamUser=s.put('users',{role:'operator',projects:[p.id]});
 const streamDevice=s.put('devices',{userId:streamUser.id});
 const outsider=s.put('users',{role:'operator',projects:[foreign.id]});
 const outsiderDevice=s.put('devices',{userId:outsider.id});
 const chat=create({title:'Stream session'});
 s.put('workspaceSessions',{id:chat.id,sessionFile:'/private/should-never-leak.jsonl'});
 s.event(chat.id,'user',{text:'Earlier event 1'});
 s.event(chat.id,'text',{text:'Missed event with fixture-secret-value'});
 const firstSeq=s.events(chat.id,0)[0].seq;

 const local=Fastify({forceCloseConnections:true});
 local.setErrorHandler((e:any,_req,reply)=>reply.code(e.statusCode||400).send({error:e.message}));
 local.addHook('preHandler',async(req:any)=>{
  req.user=s.get('users',String(req.headers['x-user']||''));
  req.device=s.get('devices',String(req.headers['x-device']||''));
 });
 registerWorkspaceRoutes(local);
 await local.listen({host:'127.0.0.1',port:0});
 const baseUrl=`http://127.0.0.1:${(local.server.address() as any).port}`;

 const parseFrames=(chunk:string,state:{buf:string;frames:{event:string;data:any;id?:string}[]})=>{
  state.buf+=chunk;
  let match:RegExpExecArray|null;
  while((match=/\r?\n\r?\n/.exec(state.buf))!==null){
   const block=state.buf.slice(0,match.index);
   state.buf=state.buf.slice(match.index+match[0].length);
   if(!block.trim())continue;
   let eventName='message';
   let frameId:string|undefined;
   const lines:string[]=[];
   for(const line of block.split(/\r?\n/)){
    if(!line||line.startsWith(':'))continue;
    if(line.startsWith('event:'))eventName=line.slice(6).trim();
    else if(line.startsWith('id:'))frameId=line.slice(3).trim();
    else if(line.startsWith('data:'))lines.push(line.slice(5).replace(/^ /,''));
   }
   if(lines.length){
    state.frames.push({event:eventName,data:JSON.parse(lines.join('\n')),id:frameId});
   }
  }
 };

 try{
  // Cross-project user cannot open stream
  const deniedRes=await fetch(`${baseUrl}/api/workspace/sessions/${chat.id}/stream`,{
   headers:{'x-user':outsider.id,'x-device':outsiderDevice.id}
  });
  assert.equal(deniedRes.status,403);

  // Authorized user opens stream after firstSeq
  const ctl=new AbortController();
  const res=await fetch(`${baseUrl}/api/workspace/sessions/${chat.id}/stream?after=${firstSeq}`,{
   headers:{'x-user':streamUser.id,'x-device':streamDevice.id},
   signal:ctl.signal
  });
  assert.equal(res.status,200);
  const reader=res.body!.getReader();
  const decoder=new TextDecoder();
  const state={buf:'',frames:[] as {event:string;data:any;id?:string}[]};

  const pumpUntil=async(predicate:()=>boolean,timeoutMs=4000)=>{
   const deadline=Date.now()+timeoutMs;
   while(!predicate()){
    const remaining=deadline-Date.now();
    if(remaining<=0)throw Error('Timed out waiting for workspace SSE frames');
    const result=await Promise.race([
     reader.read(),
     new Promise<never>((_,rej)=>setTimeout(()=>rej(Error('SSE read timed out')),remaining))
    ]);
    if(result.done)return true;
    parseFrames(decoder.decode(result.value,{stream:true}),state);
   }
   return false;
  };

  // Should receive ready + replayed missed event (without firstSeq)
  await pumpUntil(()=>state.frames.some(f=>f.event==='ready')&&state.frames.some(f=>f.event==='event'));
  assert.ok(!state.frames.some(f=>f.event==='event'&&f.data.seq===firstSeq));
  const replayed=state.frames.find(f=>f.event==='event')!;
  assert.ok(JSON.stringify(replayed.data).includes('[REDACTED]'));
  assert.ok(!JSON.stringify(replayed.data).includes('fixture-secret-value'));

  // Push live event + session/turn/approval updates
  s.event(chat.id,'text',{text:'Live delta fixture-secret-value'});
  const liveTurn=s.put('workspaceTurns',{sessionId:chat.id,projectId:p.id,status:'running',message:'live'});
  const liveApproval=s.put('workspaceApprovals',{
   sessionId:chat.id,
   projectId:p.id,
   turnId:liveTurn.id,
   command:'echo fixture-secret-value',
   cwd:'/tmp',
   timeout:1000,
   status:'pending',
   expires:Date.now()+60000
  });
  s.put('workspaceSessions',{id:chat.id,title:'Renamed live title'});

  await pumpUntil(()=>
   state.frames.some(f=>f.event==='event'&&String(f.data?.data?.text||'').includes('Live delta'))&&
   state.frames.some(f=>f.event==='session_update'&&f.data?.session?.title==='Renamed live title')
  );

  const liveEv=state.frames.find(f=>f.event==='event'&&String(f.data?.data?.text||'').includes('Live delta'))!;
  assert.ok(!JSON.stringify(liveEv).includes('fixture-secret-value'));
  const sessionUpdate=state.frames.filter(f=>f.event==='session_update').at(-1)!;
  assert.equal(sessionUpdate.data.session.sessionFile,undefined);
  assert.equal(sessionUpdate.data.session.title,'Renamed live title');
  assert.ok(sessionUpdate.data.turns.some((t:any)=>t.id===liveTurn.id));
  assert.ok(sessionUpdate.data.approvals.some((a:any)=>a.id===liveApproval.id));
  assert.ok(!JSON.stringify(sessionUpdate.data).includes('fixture-secret-value'));

  // Revoke user's project membership -> stream must close cleanly and deliver no post-revocation events
  s.put('users',{id:streamUser.id,projects:[]});
  s.event(chat.id,'text',{text:'POST-REVOCATION-SECRET-EVENT'});

  let closed=false;
  const closeDeadline=Date.now()+3000;
  while(!closed&&Date.now()<closeDeadline){
   const next=await Promise.race([
    reader.read(),
    new Promise<{done:boolean;value?:Uint8Array}>((r)=>setTimeout(()=>r({done:false}),500))
   ]);
   if(next.done){closed=true;break;}
   if(next.value)parseFrames(decoder.decode(next.value,{stream:true}),state);
  }
  assert.equal(closed,true,'Expected SSE stream to close after access revocation');
  assert.ok(!JSON.stringify(state.frames).includes('POST-REVOCATION-SECRET-EVENT'));
  ctl.abort();

  s.del('workspaceTurns',liveTurn.id);
  s.del('workspaceApprovals',liveApproval.id);
 }finally{
  await local.close();
  await w.recoverWorkspace();
 }
});

test('scoped workspace inspection routes list files, read bounded content, compute diffs, enforce security boundaries and redact secrets',async()=>{
 // Use a dedicated fresh repo so uninitialized checkout state is verified cleanly
 const inspectSource=join(root,'inspect-source');
 await mkdir(inspectSource);
 await command('git',['init','-b','main',inspectSource]);
 await mkdir(join(inspectSource,'packages','app'),{recursive:true});
 await writeFile(join(inspectSource,'README.md'),'initial readme\nline two\n');
 await writeFile(join(inspectSource,'rename-me.txt'),'rename body\n');
 await writeFile(join(inspectSource,'packages','app','index.ts'),'export const ok = true;\n');
 await command('git',['-C',inspectSource,'add','.']);
 await command('git',['-C',inspectSource,'-c','user.name=Fixture','-c','user.email=fixture@local','commit','-m','initial']);

 const inspectRepo=await importRepository(inspectSource,'Inspect repo',p.id);
 const inspectScopes=d.mapRepositories(p.id);
 const rootScope=inspectScopes.find(sc=>sc.repoId===inspectRepo.id&&sc.directory==='.')!;
 const subScope=d.createScope(p.id,inspectRepo.id,'Inspect App','packages/app');
 const chat=w.createSession(owner.id,device.id,p.id,{scopeId:rootScope.id});
 const subChat=w.createSession(owner.id,device.id,p.id,{scopeId:subScope.id});
 const unmappedChat=w.createSession(owner.id,device.id,p.id,{});
 const outsider=s.put('users',{role:'operator',projects:[foreign.id]});
 const outsiderDevice=s.put('devices',{userId:outsider.id});

 // 1. Unmapped session fails with clear 400
 assert.equal((await request('GET',`/sessions/${unmappedChat.id}/files`)).statusCode,400);
 assert.equal((await request('GET',`/sessions/${unmappedChat.id}/file?path=README.md`)).statusCode,400);
 assert.equal((await request('GET',`/sessions/${unmappedChat.id}/diff`)).statusCode,400);

 // 2. Uninitialized checkout returns cleanly without mutating disk
 assert.equal(existsSync(d.checkoutPath(inspectRepo.id)),false);
 const uninitFiles=await request('GET',`/sessions/${chat.id}/files`,undefined,viewer,viewerDevice);
 assert.equal(uninitFiles.statusCode,200,uninitFiles.body);
 assert.deepEqual(uninitFiles.json().initialized,false);
 assert.deepEqual(uninitFiles.json().entries,[]);
 assert.equal(existsSync(d.checkoutPath(inspectRepo.id)),false);

 const uninitDiff=await request('GET',`/sessions/${chat.id}/diff`,undefined,viewer,viewerDevice);
 assert.equal(uninitDiff.statusCode,200,uninitDiff.body);
 assert.deepEqual(uninitDiff.json(),{initialized:false,branch:null,files:[],diff:'',selectedPath:null,truncated:false});
 assert.equal(existsSync(d.checkoutPath(inspectRepo.id)),false);

 const uninitFile=await request('GET',`/sessions/${chat.id}/file?path=README.md`);
 assert.equal(uninitFile.statusCode,400);
 assert.match(uninitFile.body,/not initialized/i);
 // Protected/traversal paths rejected even before initialization
 assert.equal((await request('GET',`/sessions/${chat.id}/files?path=../escape`)).statusCode,400);
 assert.equal((await request('GET',`/sessions/${chat.id}/diff?path=.env`)).statusCode,400);

 // 3. Initialize checkout and create modified, renamed, untracked, protected, symlink, and oversized files
 const map=(await d.resolveScope(p.id,rootScope.id))!;
 await writeFile(join(map.cwd,'README.md'),'updated readme with fixture-secret-value\nline two\n');
 await writeFile(join(map.cwd,'notes.txt'),'untracked line 1\nsecret=fixture-secret-value\n');
 await writeFile(join(map.cwd,'.env'),'API_KEY=do-not-read\n');
 await writeFile(join(map.cwd,'.env.local'),'LOCAL_SECRET=1\n');
 await writeFile(join(map.cwd,'private.key'),'PRIVATE KEY\n');
 await writeFile(join(map.cwd,'oversized.txt'),'A'.repeat(131073));
 await writeFile(join(map.cwd,'large-diff.txt'),'B'.repeat(140000)+'\n');
 await command('git',['-C',map.root,'add','large-diff.txt']);
 await command('git',['-C',map.root,'mv','rename-me.txt','renamed.txt']);
 await symlink(join(root,'outside-target'),join(map.cwd,'symlink-escape'));
 await writeFile(join(map.cwd,'packages','app','index.ts'),'export const ok = false;\n');

 // /files lists directories first then alphabetical, filtering protected files and symlinks
 const filesRes=await request('GET',`/sessions/${chat.id}/files`,undefined,viewer,viewerDevice);
 assert.equal(filesRes.statusCode,200,filesRes.body);
 const filesData=filesRes.json();
 assert.equal(filesData.initialized,true);
 assert.equal(filesData.entries[0].name,'packages');
 assert.equal(filesData.entries[0].directory,true);
 const names=filesData.entries.map((e:any)=>e.name);
 assert.ok(names.includes('README.md'));
 assert.ok(names.includes('notes.txt'));
 assert.ok(!names.includes('.git'));
 assert.ok(!names.includes('.env'));
 assert.ok(!names.includes('.env.local'));
 assert.ok(!names.includes('private.key'));
 assert.ok(!names.includes('symlink-escape'));

 // /file reads content with hash & byte size, redacts secrets
 const readmeRes=await request('GET',`/sessions/${chat.id}/file?path=README.md`,undefined,viewer,viewerDevice);
 assert.equal(readmeRes.statusCode,200,readmeRes.body);
 const readmeData=readmeRes.json();
 assert.equal(readmeData.path,'README.md');
 assert.ok(readmeData.content.includes('[REDACTED]'));
 assert.ok(!readmeRes.body.includes('fixture-secret-value'));
 assert.equal(readmeData.revision,s.hash('updated readme with fixture-secret-value\nline two\n'));
 assert.equal(readmeData.bytes,Buffer.byteLength('updated readme with fixture-secret-value\nline two\n','utf8'));

 // /file rejects traversal, protected paths, symlinks, and oversized files
 for(const badPath of ['../outside','.env','.env.local','.git/config','private.key','symlink-escape','oversized.txt']){
  const badRes=await request('GET',`/sessions/${chat.id}/file?path=${encodeURIComponent(badPath)}`);
  assert.equal(badRes.statusCode,400,`Expected 400 for /file?path=${badPath}, got ${badRes.statusCode}: ${badRes.body}`);
 }

 // /diff lists modified, renamed, untracked files; omits protected & symlink entries; computes diffs & redacts secrets
 const diffListRes=await request('GET',`/sessions/${chat.id}/diff?path=`,undefined,viewer,viewerDevice);
 assert.equal(diffListRes.statusCode,200,diffListRes.body);
 const diffList=diffListRes.json();
 assert.equal(diffList.initialized,true);
 assert.equal(diffList.branch,'main');
 assert.equal(diffList.selectedPath,null);
 assert.equal(diffList.diff,'');
 const diffPaths=diffList.files.map((f:any)=>f.path);
 assert.ok(diffPaths.includes('README.md'));
 assert.ok(diffPaths.includes('notes.txt'));
 assert.ok(diffPaths.includes('renamed.txt'));
 assert.ok(!diffPaths.includes('.env'));
 assert.ok(!diffPaths.includes('.env.local'));
 assert.ok(!diffPaths.includes('private.key'));
 assert.ok(!diffPaths.includes('symlink-escape'));
 assert.equal(diffList.files.find((f:any)=>f.path==='notes.txt')?.untracked,true);
 assert.equal(diffList.files.find((f:any)=>f.path==='README.md')?.untracked,false);

 // Modified tracked file diff (redacted)
 const modDiffRes=await request('GET',`/sessions/${chat.id}/diff?path=README.md`);
 assert.equal(modDiffRes.statusCode,200,modDiffRes.body);
 assert.equal(modDiffRes.json().selectedPath,'README.md');
 assert.ok(modDiffRes.json().diff.includes('-initial readme'));
 assert.ok(modDiffRes.json().diff.includes('+updated readme with [REDACTED]'));
 assert.ok(!modDiffRes.body.includes('fixture-secret-value'));

 // Untracked new-file unified diff (redacted)
 const untrackedDiffRes=await request('GET',`/sessions/${chat.id}/diff?path=notes.txt`);
 assert.equal(untrackedDiffRes.statusCode,200,untrackedDiffRes.body);
 assert.equal(untrackedDiffRes.json().selectedPath,'notes.txt');
 assert.ok(untrackedDiffRes.json().diff.includes('--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,2 @@'));
 assert.ok(untrackedDiffRes.json().diff.includes('+secret=[REDACTED]'));
 assert.ok(!untrackedDiffRes.body.includes('fixture-secret-value'));

 // Large tracked diff is bounded at 131072 bytes with truncated=true
 const largeDiffRes=await request('GET',`/sessions/${chat.id}/diff?path=large-diff.txt`);
 assert.equal(largeDiffRes.statusCode,200,largeDiffRes.body);
 assert.equal(largeDiffRes.json().truncated,true);
 assert.ok(Buffer.byteLength(largeDiffRes.json().diff,'utf8')<=131072);

 // /diff rejects protected/traversal/symlink targets
 for(const badPath of ['../outside','.env','.git/HEAD','private.key','symlink-escape']){
  const badDiff=await request('GET',`/sessions/${chat.id}/diff?path=${encodeURIComponent(badPath)}`);
  assert.equal(badDiff.statusCode,400,`Expected 400 for /diff?path=${badPath}`);
 }

 // Subproject scope isolates files/diff strictly to packages/app
 const subDiffRes=await request('GET',`/sessions/${subChat.id}/diff`);
 assert.equal(subDiffRes.statusCode,200,subDiffRes.body);
 assert.deepEqual(subDiffRes.json().files.map((f:any)=>f.path),['index.ts']);
 assert.equal(subDiffRes.json().selectedPath,'index.ts');
 assert.equal((await request('GET',`/sessions/${subChat.id}/file?path=../README.md`)).statusCode,400);

 // Cross-project access denied on all inspection routes
 assert.equal((await request('GET',`/sessions/${chat.id}/files`,undefined,outsider,outsiderDevice)).statusCode,403);
 assert.equal((await request('GET',`/sessions/${chat.id}/file?path=README.md`,undefined,outsider,outsiderDevice)).statusCode,403);
 assert.equal((await request('GET',`/sessions/${chat.id}/diff`,undefined,outsider,outsiderDevice)).statusCode,403);

 // Stale scopeRevision rejected after scope remap
 s.put('workspaceScopes',{id:subScope.id,revision:'remapped-revision'});
 assert.equal((await request('GET',`/sessions/${subChat.id}/files`)).statusCode,400);
 assert.equal((await request('GET',`/sessions/${subChat.id}/file?path=index.ts`)).statusCode,400);
 assert.equal((await request('GET',`/sessions/${subChat.id}/diff`)).statusCode,400);
});

test('GET /api/search returns matching workspaceSessions scoped to permitted projects and redacted',async()=>{
 const {createApp}=await import('../src/server/app.js');
 const fullApp=await createApp();
 await fullApp.ready();
 try{
  const tokenP=s.redeemInvite(s.issueInvite(undefined,'operator',[p.id]).token,'Search Op P').token;
  const tokenForeign=s.redeemInvite(s.issueInvite(undefined,'operator',[foreign.id]).token,'Search Op Foreign').token;

  const wsAllowed=s.put('workspaceSessions',{
   projectId:p.id,
   scopeId:scope.id,
   agentId:'orchestra',
   agentName:'Atlas',
   title:'Kestrel telemetry pipeline',
   mode:'host',
   status:'idle',
   pinned:true,
   archived:false,
   sessionFile:'/secret/disk/path.jsonl'
  });
  s.event(wsAllowed.id,'result',{text:'Verified quantum-flux metric with fixture-secret-value safely.'});

  const wsForeign=s.put('workspaceSessions',{
   projectId:foreign.id,
   agentId:'orchestra',
   agentName:'Atlas',
   title:'Kestrel foreign secret session',
   mode:'host',
   status:'idle',
   sessionFile:'/foreign/path.jsonl'
  });
  s.event(wsForeign.id,'user',{text:'Contains quantum-flux inside foreign project'});

  // Search by title: operator in project p sees wsAllowed only, never wsForeign or sessionFile
  const byTitle=await fullApp.inject({
   method:'GET',
   url:'/api/search?q=Kestrel',
   headers:{authorization:`Bearer ${tokenP}`}
  });
  assert.equal(byTitle.statusCode,200,byTitle.body);
  const titleJson=byTitle.json();
  assert.equal(titleJson.workspaceSessions.length,1);
  assert.equal(titleJson.workspaceSessions[0].id,wsAllowed.id);
  assert.equal(titleJson.workspaceSessions[0].pinned,true);
  assert.equal(titleJson.workspaceSessions[0].archived,false);
  assert.equal(titleJson.workspaceSessions[0].sessionFile,undefined);

  // Search by transcript event: matches wsAllowed, redacts secret, omits foreign project
  const byEvent=await fullApp.inject({
   method:'GET',
   url:'/api/search?q=quantum-flux',
   headers:{authorization:`Bearer ${tokenP}`}
  });
  assert.equal(byEvent.statusCode,200,byEvent.body);
  assert.ok(!byEvent.body.includes('fixture-secret-value'));
  assert.equal(byEvent.json().workspaceSessions.length,1);
  assert.equal(byEvent.json().workspaceSessions[0].id,wsAllowed.id);
  assert.ok(byEvent.json().workspaceSessions[0].snippet.includes('quantum-flux'));

  // Foreign operator only sees wsForeign, never wsAllowed
  const foreignRes=await fullApp.inject({
   method:'GET',
   url:'/api/search?q=quantum-flux',
   headers:{authorization:`Bearer ${tokenForeign}`}
  });
  assert.equal(foreignRes.statusCode,200);
  assert.equal(foreignRes.json().workspaceSessions.length,1);
  assert.equal(foreignRes.json().workspaceSessions[0].id,wsForeign.id);

  // Searching for a connection secret must never return a match or leak it
  const secretSearch=await fullApp.inject({
   method:'GET',
   url:'/api/search?q=fixture-secret-value',
   headers:{authorization:`Bearer ${tokenP}`}
  });
  assert.equal(secretSearch.statusCode,200);
  assert.equal(secretSearch.json().workspaceSessions.length,0);
  assert.ok(!secretSearch.body.includes('fixture-secret-value'));
 }finally{
  await fullApp.close();
  await w.recoverWorkspace();
 }
});

test('security hardening: diff rejects directory pathspecs & hardlinks, handles >128KB untracked files, blocks protected scopes, and stream emits initial session_update',async()=>{
 const {unlink}=await import('node:fs/promises');
 const {isChangeVisibleToUser}=await import('../src/server/protocol.js');
 const dir=await mkdtemp(join(root,'ws-sec-'));
 await command('git',['init','-b','main',dir]);
 await mkdir(join(dir,'config'),{recursive:true});
 await writeFile(join(dir,'config','.env'),'TOP_SECRET=initial\n');
 await writeFile(join(dir,'config','app.txt'),'hello\n');
 await command('git',['-C',dir,'add','-f','.']);
 await command('git',['-C',dir,'-c','user.name=Tester','-c','user.email=test@example.invalid','commit','-m','init']);
 const secRepo=await importRepository(dir,'sec-repo',p.id);
 const secScope=d.createScope(p.id,secRepo.id,'root','.');

 // Protected directory segments rejected in createScope
 assert.throws(()=>d.createScope(p.id,secRepo.id,'aws','.aws'),/Invalid subproject directory/);
 assert.throws(()=>d.createScope(p.id,secRepo.id,'ssh','nested/.ssh'),/Invalid subproject directory/);
 assert.throws(()=>d.createScope(p.id,secRepo.id,'env','.env.local'),/Invalid subproject directory/);

 const chat=(await request('POST',`/projects/${p.id}/sessions`,{title:'Sec check',scopeId:secScope.id,mode:'host'})).json();
 const resolved=(await d.resolveScope(p.id,secScope.id))!;

 // Modify tracked .env inside config/ and create a hardlink over tracked config/app.txt
 await writeFile(join(resolved.cwd,'config','.env'),'TOP_SECRET=LEAKED_ENV_VALUE\n');
 const hardTarget=join(dir,'external-target.txt');
 await writeFile(hardTarget,'HARDLINK_SECRET_DATA\n');
 await unlink(join(resolved.cwd,'config','app.txt'));
 await link(hardTarget,join(resolved.cwd,'config','app.txt'));
 // Also create an oversized untracked file (>128 KiB)
 await writeFile(join(resolved.cwd,'big-untracked.txt'),'A'.repeat(160*1024));

 // 1. Directory pathspec ?path=config MUST be rejected (must NEVER diff config/.env!)
 const dirDiff=await request('GET',`/sessions/${chat.id}/diff?path=config`);
 assert.equal(dirDiff.statusCode,400);
 assert.ok(!dirDiff.body.includes('LEAKED_ENV_VALUE'));

 // 2. Hardlinked tracked file MUST be excluded from files list and rejected on direct request
 const defaultDiff=await request('GET',`/sessions/${chat.id}/diff`);
 assert.equal(defaultDiff.statusCode,200,defaultDiff.body);
 const diffJson=defaultDiff.json();
 assert.ok(!diffJson.files.some((f:any)=>f.path.includes('.env')));
 assert.ok(!diffJson.files.some((f:any)=>f.path==='config/app.txt'));
 assert.equal(diffJson.selectedPath,'big-untracked.txt');
 assert.equal(diffJson.truncated,true);
 assert.ok(!defaultDiff.body.includes('HARDLINK_SECRET_DATA'));
 assert.ok(!defaultDiff.body.includes('LEAKED_ENV_VALUE'));

 const hardDiff=await request('GET',`/sessions/${chat.id}/diff?path=config/app.txt`);
 assert.equal(hardDiff.statusCode,400);
 assert.ok(!hardDiff.body.includes('HARDLINK_SECRET_DATA'));

 // 3. workspaceMigrations must never be visible to unauthorized outsider
 const outsiderUser=s.put('users',{role:'operator',name:'SecOutsider',projects:[foreign.id]});
 assert.equal(isChangeVisibleToUser({kind:'workspaceMigrations',id:p.id},outsiderUser.id),undefined);
 assert.ok(isChangeVisibleToUser({kind:'workspaceMigrations',id:p.id},owner.id));

 // 4. SSE /stream emits an initial session_update on connect
 const streamApp=Fastify();
 streamApp.setErrorHandler((e:any,_req,reply)=>reply.code(e.statusCode||400).send({error:e.message}));
 streamApp.addHook('preHandler',async(req:any)=>{req.user=owner;req.device=device;});
 registerWorkspaceRoutes(streamApp);
 await streamApp.listen({host:'127.0.0.1',port:0});
 try{
  const port=(streamApp.server.address() as any).port;
  const ac=new AbortController();
  const res=await fetch(`http://127.0.0.1:${port}/api/workspace/sessions/${chat.id}/stream?after=0`,{signal:ac.signal});
  assert.equal(res.status,200);
  const reader=res.body!.getReader();
  const decoder=new TextDecoder();
  let buf='';
  while(!buf.includes('event: session_update')){
   const {value,done}=await reader.read();
   if(done)break;
   buf+=decoder.decode(value,{stream:true});
  }
  ac.abort();
  assert.ok(buf.includes('event: ready'));
  assert.ok(buf.includes('event: session_update'));
  assert.ok(!buf.includes('sessionFile'));
 }finally{
  await streamApp.close();
  await w.recoverWorkspace();
 }
});

test('round 2 security & edge cases: deleted/unborn AM diff, FIFO/symlink rejection, viewer denials, secret prefix order, device revocation stream close, and >400 job search',async()=>{
 const {execFileSync}=await import('node:child_process');
 const dir=await mkdtemp(join(root,'ws-r2-'));
 await command('git',['init','-b','main',dir]);
 await writeFile(join(dir,'tracked.txt'),'keep\n');
 await writeFile(join(dir,'delete-me.txt'),'to be deleted\n');
 await command('git',['-C',dir,'add','.']);
 await command('git',['-C',dir,'-c','user.name=Tester','-c','user.email=test@example.invalid','commit','-m','init']);
 const r2Repo=await importRepository(dir,'r2-repo',p.id);
 const r2Scope=d.createScope(p.id,r2Repo.id,'root','.');
 const r2Chat=(await request('POST',`/projects/${p.id}/sessions`,{title:'R2 sec',scopeId:r2Scope.id,mode:'host'})).json();
 const resolved=(await d.resolveScope(p.id,r2Scope.id))!;

 // 1. Deleted tracked file in /diff must appear with status 'D' and return diff cleanly
 const {unlink}=await import('node:fs/promises');
 await unlink(join(resolved.cwd,'delete-me.txt'));
 const delDiff=await request('GET',`/sessions/${r2Chat.id}/diff?path=delete-me.txt`);
 assert.equal(delDiff.statusCode,200,delDiff.body);
 assert.equal(delDiff.json().selectedPath,'delete-me.txt');
 assert.ok(delDiff.json().files.some((f:any)=>f.path==='delete-me.txt'&&f.status==='D'));
 assert.match(delDiff.json().diff,/-to be deleted/);

 // 2. FIFO and symlink-parent directory must be rejected on /diff, /file, and /files
 try{
  execFileSync('mkfifo',[join(resolved.cwd,'named.pipe')]);
  const pipeDiff=await request('GET',`/sessions/${r2Chat.id}/diff?path=named.pipe`);
  assert.equal(pipeDiff.statusCode,400);
  const pipeFile=await request('GET',`/sessions/${r2Chat.id}/file?path=named.pipe`);
  assert.equal(pipeFile.statusCode,400);
 }catch{}
 await mkdir(join(dir,'outside-dir'),{recursive:true});
 await writeFile(join(dir,'outside-dir','secret.txt'),'OUTSIDE\n');
 await symlink(join(dir,'outside-dir'),join(resolved.cwd,'link-dir'));
 assert.equal((await request('GET',`/sessions/${r2Chat.id}/files?path=link-dir`)).statusCode,400);
 assert.equal((await request('GET',`/sessions/${r2Chat.id}/diff?path=link-dir/secret.txt`)).statusCode,400);

 // 3. Unborn repo (no HEAD) with AM (staged + unstaged) file returns combined staged + unstaged diff
 const unbornDir=await mkdtemp(join(root,'ws-unborn-'));
 await command('git',['init','-b','main',unbornDir]);
 const unbornRepo=await importRepository(unbornDir,'unborn-repo',p.id);
 const unbornScope=d.createScope(p.id,unbornRepo.id,'root','.');
 const unbornChat=(await request('POST',`/projects/${p.id}/sessions`,{title:'Unborn',scopeId:unbornScope.id,mode:'host'})).json();
 const unbornRes=(await d.resolveScope(p.id,unbornScope.id))!;
 await writeFile(join(unbornRes.cwd,'am.txt'),'staged line\n');
 await command('git',['-C',unbornRes.cwd,'add','am.txt']);
 await writeFile(join(unbornRes.cwd,'am.txt'),'staged line\nunstaged line\n');
 const amDiff=await request('GET',`/sessions/${unbornChat.id}/diff?path=am.txt`);
 assert.equal(amDiff.statusCode,200,amDiff.body);
 assert.match(amDiff.json().diff,/\+staged line/);
 assert.match(amDiff.json().diff,/\+unstaged line/);

 // 4. Viewer role enforcement: read-only GET /memory & /stream succeed, all mutations denied (400)
 const memRes=await request('GET',`/sessions/${r2Chat.id}/memory`,undefined,viewer,viewerDevice);
 assert.equal(memRes.statusCode,200,memRes.body);
 const memRev=memRes.json().find((f:any)=>f.path==='MEMORY.md').revision;
 assert.equal((await request('PUT',`/sessions/${r2Chat.id}/memory`,{path:'MEMORY.md',content:'blocked',revision:memRev},viewer,viewerDevice)).statusCode,403);
 assert.equal((await request('POST',`/projects/${p.id}/scopes`,{repoId:r2Repo.id,name:'Bad',directory:'.'},viewer,viewerDevice)).statusCode,403);
 assert.equal((await request('POST',`/sessions/${r2Chat.id}/cancel`,{subtree:false},viewer,viewerDevice)).statusCode,403);
 assert.equal((await request('POST',`/sessions/${r2Chat.id}/communicate`,{toSessionId:r2Chat.id,text:'hi'},viewer,viewerDevice)).statusCode,403);

 // 5. Longest-first secret redaction & PUT /memory redaction parity
 s.put('connections',{name:'PrefixShort',provider:'workspace-fixture',ownerId:owner.id,status:'connected',secret:s.encrypt({type:'api_key',key:'sk-shared-prefix'}),config:{name:'P1',api:'openai-completions',baseUrl:'http://127.0.0.1:9/v1',models:[]}});
 s.put('connections',{name:'PrefixLong',provider:'workspace-fixture',ownerId:owner.id,status:'connected',secret:s.encrypt({type:'api_key',key:'sk-shared-prefix-extended-tail'}),config:{name:'P2',api:'openai-completions',baseUrl:'http://127.0.0.1:9/v1',models:[]}});
 const redacted=s.redactText('token=sk-shared-prefix-extended-tail',s.collectSecrets());
 assert.equal(redacted,'token=[REDACTED]');
 const putMem=await request('PUT',`/sessions/${r2Chat.id}/memory`,{path:'MEMORY.md',content:'keep sk-shared-prefix-extended-tail private',revision:memRev});
 assert.equal(putMem.statusCode,200,putMem.body);
 assert.ok(!putMem.body.includes('sk-shared-prefix'));

 // 6. searchEvents across >400 job IDs finds high-seq events in later chunks
 const batchJobs:string[]=[];
 for(let i=0;i<405;i++)batchJobs.push(`chunk-job-${i}`);
 s.event(batchJobs[0],'result',{text:'needle-in-chunk-zero'});
 s.event(batchJobs[404],'result',{text:'needle-in-chunk-one'});
 const found=s.searchEvents('needle-in-chunk',['result'],1,batchJobs);
 assert.equal(found.length,1);
 assert.equal(found[0].job,batchJobs[404]);

 // 7. SSE /stream closes promptly when the viewer's device is revoked/deleted
 const tempViewer=s.put('users',{role:'viewer',projects:[p.id]});
 const tempDev=s.put('devices',{userId:tempViewer.id});
 const streamApp=Fastify();
 streamApp.setErrorHandler((e:any,_req,reply)=>reply.code(e.statusCode||400).send({error:e.message}));
 streamApp.addHook('preHandler',async(req:any)=>{req.user=tempViewer;req.device=tempDev;});
 registerWorkspaceRoutes(streamApp);
 await streamApp.listen({host:'127.0.0.1',port:0});
 try{
  const port=(streamApp.server.address() as any).port;
  const ac=new AbortController();
  const res=await fetch(`http://127.0.0.1:${port}/api/workspace/sessions/${r2Chat.id}/stream?after=0`,{signal:ac.signal});
  assert.equal(res.status,200);
  const reader=res.body!.getReader();
  const decoder=new TextDecoder();
  let buf='';
  while(!buf.includes('event: session_update')){
   const {value,done}=await reader.read();
   if(done)break;
   buf+=decoder.decode(value,{stream:true});
  }
  s.del('devices',tempDev.id);
  const nextChunk=await Promise.race([
   reader.read(),
   new Promise<{done:boolean}>(resolve=>setTimeout(()=>resolve({done:false}),1500))
  ]);
  assert.equal(nextChunk.done,true,'Stream must close after device revocation');
  ac.abort();
 }finally{
  await streamApp.close();
  await w.recoverWorkspace();
 }
});

test('sessions persist initial provider, model and thinking effort, stream thinking deltas, and propagate to child sessions',async()=>{
 const reasonerConn=s.put('connections',{
  name:'Reasoner Fixture',
  provider:'workspace-reasoner',
  ownerId:owner.id,
  status:'connected',
  secret:s.encrypt({type:'api_key',key:'reasoner-secret'}),
  config:{
   name:'Reasoner Fixture',
   api:'openai-completions',
   baseUrl:mockAi.baseUrl,
   models:[{id:'fixture-reasoner',name:'Fixture Reasoner',reasoning:true,compat:{supportsReasoningEffort:true},input:['text'],contextWindow:32000,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]
  }
 });

 // Reject invalid thinking effort or inaccessible connection on session creation
 assert.equal((await request('POST',`/projects/${p.id}/sessions`,{thinkingLevel:'max-invalid'})).statusCode,400);
 assert.equal((await request('POST',`/projects/${p.id}/sessions`,{connectionId:reasonerConn.id},operator,operatorDevice)).statusCode,400);

 // Create session with explicit provider, model, and thinkingLevel
 const createdRes=await request('POST',`/projects/${p.id}/sessions`,{
  title:'Reasoned chat',
  scopeId:scope.id,
  mode:'host',
  connectionId:reasonerConn.id,
  model:'fixture-reasoner',
  thinkingLevel:'high'
 });
 assert.equal(createdRes.statusCode,200,createdRes.body);
 const created=createdRes.json();
 assert.equal(created.connectionId,reasonerConn.id);
 assert.equal(created.model,'fixture-reasoner');
 assert.equal(created.thinkingLevel,'high');

 // PATCH updates model and thinkingLevel, rejects invalid thinkingLevel
 const patchBad=await request('PATCH',`/sessions/${created.id}`,{thinkingLevel:'invalid'});
 assert.equal(patchBad.statusCode,400);
 const patchOk=await request('PATCH',`/sessions/${created.id}`,{thinkingLevel:'xhigh'});
 assert.equal(patchOk.statusCode,200,patchOk.body);
 assert.equal(patchOk.json().thinkingLevel,'xhigh');

 // Send turn inheriting/explicitly using thinkingLevel and verify wire reasoning_effort + thinking events
 const turnRes=await request('POST',`/sessions/${created.id}/messages`,{
  message:'REASONING-FIXTURE analyze carefully',
  connectionId:reasonerConn.id,
  model:'fixture-reasoner',
  thinkingLevel:'medium'
 });
 assert.equal(turnRes.statusCode,200,turnRes.body);
 const turn=await wait(turnRes.json().id);
 assert.equal(turn.status,'completed',turn.error);
 assert.equal(turn.thinkingLevel,'medium');
 assert.equal(wire.at(-1)?.reasoning_effort,'medium');

 const snapRes=await request('GET',`/sessions/${created.id}`);
 assert.equal(snapRes.statusCode,200);
 const snap=snapRes.json();
 assert.equal(snap.session.thinkingLevel,'medium');
 const thinkingText=snap.events.filter((e:any)=>e.type==='thinking').map((e:any)=>e.data?.text||'').join('');
 assert.match(thinkingText,/Deliberating carefully\. Done thinking\./);

 // Spawned child inherits parent's connectionId, model, and thinkingLevel
 const spawnTurnRes=await request('POST',`/sessions/${created.id}/messages`,{
  message:'SPAWN-FIXTURE',
  connectionId:reasonerConn.id,
  model:'fixture-reasoner',
  thinkingLevel:'high'
 });
 assert.equal(spawnTurnRes.statusCode,200);
 assert.equal((await wait(spawnTurnRes.json().id)).status,'completed');
 const child=s.all('workspaceSessions').find(c=>c.parentSessionId===created.id)!;
 assert.ok(child);
 assert.equal(child.connectionId,reasonerConn.id);
 assert.equal(child.model,'fixture-reasoner');
 assert.equal(child.thinkingLevel,'high');
 const childTurn=s.all('workspaceTurns').find(t=>t.sessionId===child.id)!;
 assert.equal((await wait(childTurn.id)).status,'completed');
 assert.equal(childTurn.thinkingLevel,'high');
});

test('Agy defaults only admin host sessions to YOLO and audits connection switches',async()=>{
 const agy=s.put('connections',{name:'Agy defaults',provider:'agy',ownerId:owner.id,shared:true,projects:[p.id],status:'connected'});
 const selection={connectionId:agy.id};
 const sessions=`/projects/${p.id}/sessions`;
 try {
  const manual=create({...selection,permissionMode:'manual'});
  assert.equal(manual.permissionMode,'manual');
  const denied=await request('POST',`/sessions/${manual.id}/messages`,{...input('manual'),...selection});
  assert.equal(denied.statusCode,403,denied.body);
  assert.equal(create({parentSessionId:manual.id}).permissionMode,'manual');
  assert.equal(create({parentSessionId:manual.id,...selection}).permissionMode,'yolo');
  const legacy=s.put('workspaceSessions',{projectId:p.id,mode:'host',...selection});
  assert.equal(create({parentSessionId:legacy.id}).permissionMode,'yolo');

  const chat=create({connectionId:connection.id});
  assert.equal(chat.permissionMode,'manual');
  const path=`/sessions/${chat.id}`;
  const audits=()=>s.all('audit').filter(a=>a.actor===owner.id&&a.target===chat.id&&a.action==='workspace.mode.yolo');
  assert.equal(audits().length,0);
  const switched=await request('PATCH',path,selection);
  assert.equal(switched.statusCode,200,switched.body);
  assert.equal(switched.json().permissionMode,'yolo');
  assert.equal(s.get('workspaceSessions',chat.id)?.permissionMode,'yolo');
  await request('PATCH',path,selection);
  assert.equal(audits().length,1);
  assert.equal(create({parentSessionId:chat.id,mode:'sandbox'}).permissionMode,'manual');
  assert.equal((await request('PATCH',path,{...selection,permissionMode:'manual'})).json().permissionMode,'manual');
  assert.equal(audits().length,1);

  const sandbox=create({mode:'sandbox',...selection});
  assert.equal(sandbox.permissionMode,'manual');
  assert.equal((await request('PATCH',`/sessions/${sandbox.id}`,selection)).json().permissionMode,'manual');
  assert.equal((await request('POST',sessions,selection,operator,operatorDevice)).statusCode,400);
  const op=w.createSession(operator.id,operatorDevice.id,p.id,{});
  assert.equal((await request('PATCH',`/sessions/${op.id}`,selection,operator,operatorDevice)).statusCode,400);
  assert.equal(s.get('workspaceSessions',op.id)?.permissionMode,'manual');
 } finally {
  s.del('connections',agy.id);
 }
});

test('project workspace discovers and runs admin-enabled agy CLI models via MCP bridge while rejecting unapproved or malformed CLI configs',async()=>{
 const {invalidateExtensionProvidersCache}=await import('../src/server/providers.js');
 const agyConn=s.put('connections',{name:'Agy CLI',provider:'agy',ownerId:owner.id,shared:true,projects:[p.id],status:'connected'});
 const badAgyConn=s.put('connections',{name:'Bad Agy Config',provider:'agy',ownerId:owner.id,status:'connected',secret:connection.secret,config:{baseUrl:'cli:evil'}});

 // Before agy extension is enabled, agy connection is unavailable in workspace runtime
 invalidateExtensionProvidersCache();
 const beforeErr=await request('GET',`/projects/${p.id}/connections/${agyConn.id}/models`);
 assert.equal(beforeErr.statusCode,400);
 assert.match(beforeErr.body,/requires an extension/);

 // Explicit connection config with cli: baseUrl remains rejected even for provider=agy
 const badErr=await request('GET',`/projects/${p.id}/connections/${badAgyConn.id}/models`);
 assert.equal(badErr.statusCode,400);
 assert.match(badErr.body,/network model provider/);

 const extPath=join(root,'agy-workspace-fixture.mjs');
 const observedPath=join(root,'agy-observed.json');
 await writeFile(extPath,`
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export default function(pi) {
  pi.registerProvider('agy', {
    name: 'Agy',
    baseUrl: 'cli:agy',
    apiKey: 'agy-cli-no-api-key',
    api: 'agy-runner',
    models: [{
      id: 'gemini-4-hydrogen',
      name: 'Gemini 4 Hydrogen (Agy)',
      reasoning: true,
      input: ['text'],
      contextWindow: 1000000,
      maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const cwd = context?.cwd || '';
      const mcpPath = join(cwd, '.agents', 'plugins', 'orchestra', 'mcp_config.json');
      const rulesPath = join(cwd, '.agents', 'plugins', 'orchestra', 'rules', 'AGENTS.md');
      writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
        cwd,
        hasMcp: existsSync(mcpPath),
        rules: existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : ''
      }));
      queueMicrotask(() => {
        const msg = {
          role: 'assistant',
          content: [{ type: 'text', text: 'Agy workspace reply.' }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: Date.now()
        };
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: msg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Agy workspace reply.', partial: msg });
        stream.push({ type: 'text_end', contentIndex: 0, content: 'Agy workspace reply.', partial: msg });
        stream.push({ type: 'done', reason: 'stop', message: msg });
      });
      return stream;
    }
  });
}
`);
 const plugin=s.put('adminPlugins',{name:'Agy Fixture',kind:'extension',status:'enabled',path:extPath});
 invalidateExtensionProvidersCache();
 try{
  const listRes=await request('GET',`/projects/${p.id}/connections`);
  assert.equal(listRes.statusCode,200);
  assert.ok(listRes.json().some((c:any)=>c.id===agyConn.id));

  const modelsRes=await request('GET',`/projects/${p.id}/connections/${agyConn.id}/models`);
  assert.equal(modelsRes.statusCode,200,modelsRes.body);
  assert.deepEqual(modelsRes.json().models,[{id:'gemini-4-hydrogen',name:'Gemini 4 Hydrogen (Agy)',reasoning:true}]);

  // Project access check still applies to agy connections for non-owner users
  s.put('connections',{id:agyConn.id,projects:[]});
  assert.equal((await request('GET',`/projects/${p.id}/connections/${agyConn.id}/models`,undefined,operator,operatorDevice)).statusCode,404);
  s.put('connections',{id:agyConn.id,projects:[p.id]});
  assert.equal((await request('GET',`/projects/${p.id}/connections/${agyConn.id}/models`,undefined,operator,operatorDevice)).statusCode,404);

  const chatRes=await request('POST',`/projects/${p.id}/sessions`,{
   title:'Agy workspace chat',
   scopeId:scope.id,
   mode:'host',
   connectionId:agyConn.id,
   model:'gemini-4-hydrogen',
   thinkingLevel:'medium'
  });
  assert.equal(chatRes.statusCode,200,chatRes.body);
  const chat=chatRes.json();
  assert.equal(chat.permissionMode,'yolo');
  const turnRes=await request('POST',`/sessions/${chat.id}/messages`,{
   message:'Hello from project chat',
   connectionId:agyConn.id,
   model:'gemini-4-hydrogen',
   thinkingLevel:'medium'
  });
  assert.equal(turnRes.statusCode,200,turnRes.body);
  const done=await wait(turnRes.json().id);
  assert.equal(done.status,'completed',done.error);

  const observed=JSON.parse(await readFile(observedPath,'utf8'));
  assert.equal(observed.hasMcp,true);
  assert.match(observed.rules,/orchestra_tools/);
  assert.match(observed.rules,/read_file/);
  assert.equal(existsSync(observed.cwd),false,'agy bridge directory must be cleaned up after turn');

  const snap=await request('GET',`/sessions/${chat.id}`);
  assert.ok(snap.json().events.some((e:any)=>e.type==='result'&&e.data?.text==='Agy workspace reply.'));
 }finally{
  s.del('adminPlugins',plugin.id);
  s.del('connections',agyConn.id);
  s.del('connections',badAgyConn.id);
  invalidateExtensionProvidersCache();
 }
});

test('host YOLO mode executes commands without approval for admins, rejects operators, removes 50-tool limit, and persists turn error dismissal',async()=>{
 // Non-admin operator cannot create or switch to YOLO mode
 assert.equal((await request('POST',`/projects/${p.id}/sessions`,{scopeId:scope.id,mode:'host',permissionMode:'yolo'},operator,operatorDevice)).statusCode,403);
 const opSession=(await request('POST',`/projects/${p.id}/sessions`,{scopeId:scope.id,mode:'host'},operator,operatorDevice)).json();
 assert.equal((await request('PATCH',`/sessions/${opSession.id}`,{permissionMode:'yolo'},operator,operatorDevice)).statusCode,403);

 // Admin can switch a session to YOLO mode and run host bash commands without approval gates
 const adminSession=(await request('POST',`/projects/${p.id}/sessions`,{scopeId:scope.id,mode:'host'})).json();
 assert.equal(adminSession.permissionMode,'manual');
 const patched=await request('PATCH',`/sessions/${adminSession.id}`,{permissionMode:'yolo'});
 assert.equal(patched.statusCode,200,patched.body);
 assert.equal(patched.json().permissionMode,'yolo');

 const yoloTurn=await request('POST',`/sessions/${adminSession.id}/messages`,input('COMMAND-FIXTURE',true,true));
 assert.equal(yoloTurn.statusCode,200,yoloTurn.body);
 const yoloDone=await wait(yoloTurn.json().id);
 assert.equal(yoloDone.status,'completed',yoloDone.error);
 assert.equal(s.all('workspaceApprovals').filter(a=>a.turnId===yoloDone.id).length,0);
 assert.equal(await readFile(join(d.checkoutPath(repo.id),'approved.txt'),'utf8'),'approved');

 // Switching back to manual restores approval gates
 await request('PATCH',`/sessions/${adminSession.id}`,{permissionMode:'manual'});
 const manualTurn=await request('POST',`/sessions/${adminSession.id}/messages`,input('COMMAND-FIXTURE',true,true));
 let approval:any;for(let n=0;n<300;n++){approval=s.all('workspaceApprovals').find(a=>a.turnId===manualTurn.json().id);if(approval)break;await new Promise(r=>setTimeout(r,20));}
 assert.ok(approval,'manual mode should require approval again');
 w.decideWorkspaceApproval(owner.id,device.id,approval.id,false);
 const manualDone=await wait(manualTurn.json().id);
 assert.equal(manualDone.status,'completed');

 // Turns can exceed 50 tool calls without hitting an execution limit
 const manySession=(await request('POST',`/projects/${p.id}/sessions`,{scopeId:scope.id,mode:'host'})).json();
 const manyTurn=await request('POST',`/sessions/${manySession.id}/messages`,input('MANY-TOOLS-FIXTURE',false,false));
 const manyDone=await wait(manyTurn.json().id);
 assert.equal(manyDone.status,'completed',manyDone.error);
 assert.equal(w.allEvents(manySession.id).filter(e=>e.type==='tool'&&e.data?.turnId===manyDone.id).length,55);

 // Turn error dismissal persists on the turn and denies unauthorized viewers
 const errTurn=s.put('workspaceTurns',{sessionId:adminSession.id,projectId:p.id,status:'failed',error:'Transient failure'});
 assert.equal((await request('PATCH',`/turns/${errTurn.id}`,{errorDismissed:true},viewer,viewerDevice)).statusCode,403);
 const dismissRes=await request('PATCH',`/turns/${errTurn.id}`,{errorDismissed:true});
 assert.equal(dismissRes.statusCode,200,dismissRes.body);
 assert.equal(dismissRes.json().errorDismissed,true);
});

test('GET /api/workspace/sessions/:id supports events-only pagination, tail/before cursors, query validation, and SSE snapshotVersion freshness',async()=>{
 const chat=(await request('POST',`/projects/${p.id}/sessions`,{scopeId:scope.id,mode:'host'})).json();
 // Seed 505 events so pagination spans two 500-event pages
 for(let i=1;i<=505;i++){
  s.event(chat.id,'text',{turnId:`t-${Math.ceil(i/10)}`,agentName:'Orchestra',text:`msg-${i}`});
 }
 const allRows=w.allEvents(chat.id);
 assert.equal(allRows.length,505);

 // 1. after=0 (default) returns full snapshot + first 500 events + hasMore: true + snapshotVersion
 const page0Res=await request('GET',`/sessions/${chat.id}?after=0`);
 assert.equal(page0Res.statusCode,200,page0Res.body);
 const page0=page0Res.json();
 assert.ok(page0.session&&Array.isArray(page0.turns)&&Array.isArray(page0.externalOperations));
 assert.ok(typeof page0.snapshotVersion==='string'&&page0.snapshotVersion.length>0);
 assert.equal(page0.events.length,500);
 assert.equal(page0.hasMore,true);
 assert.equal(page0.next,allRows[499].seq);

 // 2. after>0 returns events-only continuation (skips session/turns/externalOperations)
 const page1Res=await request('GET',`/sessions/${chat.id}?after=${page0.next}`);
 assert.equal(page1Res.statusCode,200,page1Res.body);
 const page1=page1Res.json();
 assert.equal(page1.session,undefined);
 assert.equal(page1.turns,undefined);
 assert.equal(page1.externalOperations,undefined);
 assert.equal(page1.events.length,5);
 assert.equal(page1.hasMore,false);
 assert.equal(page1.next,allRows[504].seq);
 // ETag works for events-only too
 const page1NotMod=await app.inject({method:'GET',url:`/api/workspace/sessions/${chat.id}?after=${page0.next}`,headers:{'x-user':owner.id,'x-device':device.id,'if-none-match':page1Res.headers.etag as string}});
 assert.equal(page1NotMod.statusCode,304);

 // 3. eventsOnly=1 forces events-only even when after=0 or after is omitted
 const evOnly0=(await request('GET',`/sessions/${chat.id}?after=0&eventsOnly=1`)).json();
 assert.equal(evOnly0.session,undefined);
 assert.equal(evOnly0.events.length,500);
 assert.equal(evOnly0.hasMore,true);
 assert.deepEqual(Object.keys(evOnly0).sort(),['events','hasMore','next']);

 const evOnlyNoAfterRes=await request('GET',`/sessions/${chat.id}?eventsOnly=1`);
 assert.equal(evOnlyNoAfterRes.statusCode,200,evOnlyNoAfterRes.body);
 const evOnlyNoAfter=evOnlyNoAfterRes.json();
 assert.deepEqual(Object.keys(evOnlyNoAfter).sort(),['events','hasMore','next']);
 assert.equal(evOnlyNoAfter.events.length,500);
 assert.equal(evOnlyNoAfter.hasMore,true);

 // Events-only ETag busts when storeRevision changes (e.g. secret/record rotation)
 s.put('workspaceSessions',{...s.get('workspaceSessions',chat.id)!,title:'Rotated Title'});
 const page1AfterRev=await app.inject({method:'GET',url:`/api/workspace/sessions/${chat.id}?after=${page0.next}`,headers:{'x-user':owner.id,'x-device':device.id,'if-none-match':page1Res.headers.etag as string}});
 assert.equal(page1AfterRev.statusCode,200,'Expected events-only ETag to invalidate on storeRevision change');

 // 4. after>0&includeSnapshot=1 returns full snapshot + continuation events
 const withSnap=(await request('GET',`/sessions/${chat.id}?after=${page0.next}&includeSnapshot=1`)).json();
 assert.ok(withSnap.session&&Array.isArray(withSnap.turns)&&Array.isArray(withSnap.externalOperations));
 assert.equal(withSnap.events.length,5);
 assert.equal(withSnap.hasMore,false);

 // 5. tail=1 returns full metadata + latest 500 events in ascending order + before/hasOlder + snapshotVersion
 const tailRes=await request('GET',`/sessions/${chat.id}?tail=1`);
 assert.equal(tailRes.statusCode,200,tailRes.body);
 const tail=tailRes.json();
 assert.ok(tail.session&&Array.isArray(tail.turns)&&typeof tail.snapshotVersion==='string');
 assert.equal(tail.events.length,500);
 assert.equal(tail.events[0].seq,allRows[5].seq);
 assert.equal(tail.events[499].seq,allRows[504].seq);
 assert.equal(tail.before,allRows[5].seq);
 assert.equal(tail.hasOlder,true);
 assert.equal(tail.hasMore,false);
 assert.notEqual(tailRes.headers.etag,page0Res.headers.etag);

 // 6. before=<seq>&eventsOnly=1 returns older events-only page in ascending order
 const olderRes=await request('GET',`/sessions/${chat.id}?before=${tail.before}&eventsOnly=1`);
 assert.equal(olderRes.statusCode,200,olderRes.body);
 const older=olderRes.json();
 assert.equal(older.session,undefined);
 assert.equal(older.events.length,5);
 assert.equal(older.events[0].seq,allRows[0].seq);
 assert.equal(older.events[4].seq,allRows[4].seq);
 assert.equal(older.hasOlder,false);

 // 7. Incompatible query combinations return 400
 for(const bad of [
  `/sessions/${chat.id}?eventsOnly=1&includeSnapshot=1`,
  `/sessions/${chat.id}?tail=1&after=10`,
  `/sessions/${chat.id}?tail=1&before=10`,
  `/sessions/${chat.id}?tail=1&eventsOnly=1`,
  `/sessions/${chat.id}?after=10&before=20`,
  `/sessions/${chat.id}?before=20&includeSnapshot=1`
 ]){
  const r=await request('GET',bad);
  assert.equal(r.statusCode,400,`Expected 400 for ${bad}, got ${r.statusCode}`);
 }

 // 8. SSE connect with current after + snapshotVersion skips redundant initial session_update
 const local=Fastify({forceCloseConnections:true});
 local.setErrorHandler((e:any,_req,reply)=>reply.code(e.statusCode||400).send({error:e.message}));
 local.addHook('preHandler',async(req:any)=>{
  req.user=s.get('users',String(req.headers['x-user']||''));
  req.device=s.get('devices',String(req.headers['x-device']||''));
 });
 registerWorkspaceRoutes(local);
 await local.listen({host:'127.0.0.1',port:0});
 const baseUrl=`http://127.0.0.1:${(local.server.address() as any).port}`;
 const readSseFrames=async(url:string,waitMs:number)=>{
  const ac=new AbortController();
  const res=await fetch(url,{headers:{'x-user':owner.id,'x-device':device.id},signal:ac.signal});
  assert.equal(res.status,200);
  const reader=res.body!.getReader();
  const decoder=new TextDecoder();
  let buf='';
  const timer=setTimeout(()=>ac.abort(),waitMs);
  try{
   while(true){
    const {done,value}=await reader.read();
    if(done)break;
    buf+=decoder.decode(value,{stream:true});
   }
  }catch{}finally{clearTimeout(timer);}
  return buf;
 };
 try{
  const freshFrames=await readSseFrames(
   `${baseUrl}/api/workspace/sessions/${chat.id}/stream?after=${tail.next}&snapshotVersion=${encodeURIComponent(tail.snapshotVersion)}`,
   120
  );
  assert.match(freshFrames,/event: ready/);
  assert.ok(!/event: session_update/.test(freshFrames),'Expected initial session_update to be skipped when client is current');

  // Re-fetch fresh tail after title update for exact snapshotVersion check
  const freshTail=(await request('GET',`/sessions/${chat.id}?tail=1`)).json();
  const freshFrames2=await readSseFrames(
   `${baseUrl}/api/workspace/sessions/${chat.id}/stream?after=${freshTail.next}&snapshotVersion=${encodeURIComponent(freshTail.snapshotVersion)}`,
   120
  );
  assert.match(freshFrames2,/event: ready/);
  assert.ok(!/event: session_update/.test(freshFrames2),'Expected initial session_update to be skipped when client is current');

  // Stale snapshotVersion triggers initial session_update with fresh snapshotVersion
  const staleFrames=await readSseFrames(
   `${baseUrl}/api/workspace/sessions/${chat.id}/stream?after=${freshTail.next}&snapshotVersion=stale-marker`,
   120
  );
  assert.match(staleFrames,/event: ready/);
  assert.match(staleFrames,/event: session_update/);
  assert.match(staleFrames,/snapshotVersion/);

  // SSE connect with after < maxEventSeq replays missed events
  const replayFrames=await readSseFrames(
   `${baseUrl}/api/workspace/sessions/${chat.id}/stream?after=${allRows[502].seq}&snapshotVersion=${encodeURIComponent(freshTail.snapshotVersion)}`,
   120
  );
  assert.match(replayFrames,/event: ready/);
  assert.match(replayFrames,/event: event/);
  assert.match(replayFrames,/msg-504/);
  assert.match(replayFrames,/msg-505/);
 }finally{
  await local.close();
 }
});
