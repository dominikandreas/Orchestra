import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,symlink,link} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {renameSync,symlinkSync,writeFileSync} from 'node:fs';
import Fastify from 'fastify';
const root=await mkdtemp(join(tmpdir(),'orchestra-workspace-'));process.env.RELAY_DATA_DIR=join(root,'data');
const s=await import('../src/server/store.js'),w=await import('../src/server/workspace-runtime.js'),d=await import('../src/server/workspace-data.js');
const {registerWorkspaceRoutes}=await import('../src/server/workspace.js');
const {command,importRepository}=await import('../src/server/git.js');
const p=s.put('projects',{name:'Workspace fixture'}),foreign=s.put('projects',{name:'Private'});
const owner=s.put('users',{role:'owner',name:'Owner'}),operator=s.put('users',{role:'operator',projects:[p.id]}),viewer=s.put('users',{role:'viewer',projects:[p.id]});
const device=s.put('devices',{userId:owner.id}),operatorDevice=s.put('devices',{userId:operator.id}),viewerDevice=s.put('devices',{userId:viewer.id});
let repo:any,scope:any,connection:any;
const wire:any[]=[];
const server=http.createServer(async(req,res)=>{
 let body='';for await(const b of req)body+=b;const parsed=JSON.parse(body);wire.push(parsed);
 res.writeHead(200,{'Content-Type':'text/event-stream'});
 const chunk=(delta:any,finish:any=null)=>res.write(`data: ${JSON.stringify({id:'workspace',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason:finish}]})}\n\n`);
 const last=parsed.messages.at(-1),text=JSON.stringify(last.content);
 if(last.role==='user'&&text.includes('EDIT-FIXTURE')){chunk({role:'assistant',tool_calls:[{index:0,id:'edit',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'direct.txt',content:'direct edit',revision:s.hash('')})}}]});chunk({},'tool_calls');}
 else if(last.role==='user'&&text.includes('SPAWN-FIXTURE')){chunk({role:'assistant',tool_calls:[{index:0,id:'spawn',type:'function',function:{name:'spawn_agent',arguments:JSON.stringify({title:'Child output',message:'Child remembers identity'})}}]});chunk({},'tool_calls');}
 else if(last.role==='user'&&text.includes('COMMAND-FIXTURE')){chunk({role:'assistant',tool_calls:[{index:0,id:'cmd',type:'function',function:{name:'bash',arguments:JSON.stringify({command:text.includes('HOLD-COMMAND-FIXTURE')?'sleep 30; printf forbidden > demoted.txt':'printf approved > approved.txt',timeoutSeconds:10})}}]});chunk({},'tool_calls');}
 else {chunk({role:'assistant',content:'Persistent named agent response.'});chunk({},'stop');}
 res.end('data: [DONE]\n\n');
});
const app=Fastify();app.setErrorHandler((e:any,_req,reply)=>reply.code(e.statusCode||400).send({error:e.message}));app.addHook('preHandler',async(req:any)=>{req.user=s.get('users',String(req.headers['x-user']||owner.id));req.device=s.get('devices',String(req.headers['x-device']||device.id));});registerWorkspaceRoutes(app);
const request=(method:string,path:string,payload?:any,user=owner,dev=device)=>app.inject({method:method as any,url:'/api/workspace'+path,payload,headers:{'x-user':user.id,'x-device':dev.id}});
const input=(message:string,allowEdits=false,allowCommands=false)=>({message,connectionId:connection.id,model:'fixture',allowEdits,allowCommands});
async function wait(id:string){for(let n=0;n<600;n++){const t=s.get('workspaceTurns',id)!;if(!['queued','running'].includes(t.status))return t;await new Promise(r=>setTimeout(r,20));}throw Error('Workspace fixture timed out');}
const create=(extra:any={})=>w.createSession(owner.id,device.id,p.id,{scopeId:scope.id,...extra});
before(async()=>{
 const source=join(root,'source');await mkdir(source);await command('git',['init','-b','main',source]);await mkdir(join(source,'packages'));await mkdir(join(source,'packages','app'));await writeFile(join(source,'packages','app','app.txt'),'app');await writeFile(join(source,'README.md'),'fixture');await command('git',['-C',source,'add','.']);await command('git',['-C',source,'-c','user.name=Fixture','-c','user.email=fixture@local','commit','-m','fixture']);
 repo=await importRepository(source,'Fixture repository',p.id);scope=d.mapRepositories(p.id)[0];
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 connection=s.put('connections',{name:'Fixture',provider:'workspace-fixture',ownerId:owner.id,status:'connected',secret:s.encrypt({type:'api_key',key:'fixture-secret-value'}),config:{name:'Fixture',api:'openai-completions',baseUrl:`http://127.0.0.1:${(server.address() as any).port}/v1`,models:[{id:'fixture',name:'Fixture',reasoning:false,input:['text'],contextWindow:32000,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}});await app.ready();
});
after(async()=>{await app.close();await new Promise<void>(r=>server.close(()=>r()));s.db.close();});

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
 const chat=create();assert.equal((await request('POST',`/sessions/${chat.id}/messages`,input('forbidden'),viewer,viewerDevice)).statusCode,400);
 assert.equal((await request('GET',`/projects/${foreign.id}`,undefined,operator,operatorDevice)).statusCode,400);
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
 }finally{await local.close();}
});
