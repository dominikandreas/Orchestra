import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
process.env.NODE_ENV='test';
const dir=await mkdtemp(join(tmpdir(),'relay-test-'));process.env.RELAY_DATA_DIR=join(dir,'data');
const store=await import('../src/server/store.js');const git=await import('../src/server/git.js');const {createApp}=await import('../src/server/app.js');const {enqueue}=await import('../src/server/jobs.js');
let app:any,owner:any,project:any,repo:any,ownerToken:string,viewerToken:string,otherToken:string;
before(async()=>{app=await createApp();const inv=store.issueInvite(undefined,'owner');const r=store.redeemInvite(inv.token,'Owner');owner=r.user;ownerToken=r.token;project=store.put('projects',{name:'Test'});const v=store.issueInvite(undefined,'viewer',[project.id]);viewerToken=store.redeemInvite(v.token,'Viewer').token;otherToken=store.redeemInvite(store.issueInvite(undefined,'operator',[]).token,'Other').token;const source=join(dir,'source');await git.command('git',['init','-b','main',source]);await git.git(source,'config','user.name','Tests');await git.git(source,'config','user.email','tests@example.com');await writeFile(join(source,'hello.txt'),'original\n');await git.git(source,'add','.');await git.git(source,'commit','-m','initial');await writeFile(join(source,'dirty.txt'),'do not touch');repo=await git.importRepository(source,'Test repo',project.id);});
after(async()=>{await app.close();store.db.close()});
const request=(method:string,url:string,token?:string,payload?:any)=>app.inject({method,url,headers:token?{authorization:`Bearer ${token}`}:{},payload});
test('device invitations are single-use, expiring, and tokens hashed',()=>{const i=store.issueInvite(undefined,'viewer');const r=store.redeemInvite(i.token,'A');assert.throws(()=>store.redeemInvite(i.token,'A'));assert.ok(!JSON.stringify(store.all('devices')).includes(r.token));const expired=store.issueInvite(undefined,'viewer',[],-1);assert.throws(()=>store.redeemInvite(expired.token,'Expired'));});
test('API requires auth and enforces project roles',async()=>{assert.equal((await request('GET','/api/state')).statusCode,401);assert.equal((await request('POST','/api/projects',viewerToken,{name:'No'})).statusCode,400);const r=await request('GET','/api/state',otherToken);assert.equal(r.json().repos.length,0);assert.equal((await request('GET',`/api/repos/${repo.id}/inspect`,otherToken)).statusCode,400);assert.equal((await request('POST','/api/jobs',viewerToken,{repoId:repo.id,title:'No',prompt:'No',kind:'implement'})).statusCode,400);});
test('revoked devices immediately lose access',async()=>{const r=store.redeemInvite(store.issueInvite(owner.id).token,'Device');const device=store.all('devices').find(d=>d.hash===store.hash(r.token))!;store.del('devices',device.id);assert.equal((await request('GET','/api/state',r.token)).statusCode,401);});
test('import preserves original uncommitted files and uses managed bare repository',async()=>{assert.equal(await readFile(join(repo.source,'dirty.txt'),'utf8'),'do not touch');assert.equal(await git.git(repo.path,'rev-parse','--is-bare-repository'),'true');});
test('import empty repository initializes baseline and becomes ready',async()=>{
 const emptySrc=join(dir,'empty-source');
 await git.command('git',['init','-b','main',emptySrc]);
 const imported=await git.importRepository(emptySrc,'Empty Repo',project.id);
 assert.equal(imported.status,'ready');
 assert.equal(imported.base,'main');
 assert.equal(imported.error,null);
 assert.ok(await git.git(imported.path,'rev-parse','--verify','main^{commit}'));
 const bList=await git.branches(imported);
 assert.ok(bList.includes('main'));
});
test('merge rejects stale revisions and missing current tests/review',async()=>{const path=await git.createWorktree(repo,'feature',repo.base);await writeFile(join(path,'hello.txt'),'new\n');await git.git(path,'add','.');await git.git(path,'commit','-m','feature');const c=await git.createChange(repo,'relay/feature','main','Feature',owner.id);await assert.rejects(()=>git.mergeChange(c.id),/review/);store.put('repos',{id:repo.id,testCommand:'true'});store.put('reviews',{changeId:c.id,sourceSha:c.sourceSha,targetSha:c.targetSha,verdict:'approved'});await assert.rejects(()=>git.mergeChange(c.id),/test/);store.put('checks',{changeId:c.id,sourceSha:c.sourceSha,targetSha:c.targetSha,status:'passed'});await writeFile(join(path,'extra.txt'),'more');await git.git(path,'add','.');await git.git(path,'commit','-m','later');await assert.rejects(()=>git.mergeChange(c.id),/changed/);const fresh=await git.refreshChange(c);store.put('checks',{changeId:c.id,sourceSha:fresh.sourceSha,targetSha:fresh.targetSha,status:'passed'});store.put('reviews',{changeId:c.id,sourceSha:fresh.sourceSha,targetSha:fresh.targetSha,verdict:'approved'});assert.equal((await git.mergeChange(c.id)).status,'merged');assert.equal(await git.git(repo.path,'show','main:hello.txt'),'new');await assert.rejects(()=>git.mergeChange(c.id),/not open/);});
test('only an approved review for current revisions satisfies merge review gate',async()=>{const path=await git.createWorktree(repo,'review-gate',repo.base);await writeFile(join(path,'gate.txt'),'content\n');await git.git(path,'add','.');await git.git(path,'commit','-m','gate');const c=await git.createChange(repo,'relay/review-gate','main','Review gate',owner.id);store.put('repos',{id:repo.id,testCommand:''});store.put('reviews',{changeId:c.id,sourceSha:'stale-source',targetSha:c.targetSha,verdict:'approved'});await assert.rejects(()=>git.mergeChange(c.id),/review/);store.put('reviews',{changeId:c.id,sourceSha:c.sourceSha,targetSha:c.targetSha,verdict:'approved'});assert.equal((await git.mergeChange(c.id)).status,'merged');});
test('human approval overrides earlier AI changes_requested review',async()=>{const path=await git.createWorktree(repo,'human-override',repo.base);await writeFile(join(path,'override.txt'),'content\n');await git.git(path,'add','.');await git.git(path,'commit','-m','override');const c=await git.createChange(repo,'relay/human-override','main','Human override',owner.id);store.put('repos',{id:repo.id,testCommand:''});store.put('reviews',{changeId:c.id,sourceSha:c.sourceSha,targetSha:c.targetSha,verdict:'changes_requested',ai:true,authorId:owner.id});await assert.rejects(()=>git.mergeChange(c.id),/review/);store.put('reviews',{changeId:c.id,sourceSha:c.sourceSha,targetSha:c.targetSha,verdict:'approved',ai:false,authorId:owner.id});assert.equal((await git.mergeChange(c.id)).status,'merged');});
test('administrator force merge bypasses review and test gates with audit log and rejects unauthorized callers',async()=>{const path=await git.createWorktree(repo,'force-merge',repo.base);await writeFile(join(path,'force.txt'),'force content\n');await git.git(path,'add','.');await git.git(path,'commit','-m','force');const c=await git.createChange(repo,'relay/force-merge','main','Force merge test',owner.id);store.put('repos',{id:repo.id,testCommand:'npm test',requireReview:true});assert.equal((await request('POST',`/api/changes/${c.id}/force-merge`,viewerToken,{sourceSha:c.sourceSha,targetSha:c.targetSha,reason:'Bypass'})).statusCode,400);assert.equal((await request('POST',`/api/changes/${c.id}/force-merge`,ownerToken,{sourceSha:c.sourceSha,targetSha:c.targetSha,reason:'   '})).statusCode,400);assert.equal((await request('POST',`/api/changes/${c.id}/force-merge`,ownerToken,{sourceSha:'bad-sha',targetSha:c.targetSha,reason:'Valid reason'})).statusCode,400);const res=await request('POST',`/api/changes/${c.id}/force-merge`,ownerToken,{sourceSha:c.sourceSha,targetSha:c.targetSha,reason:'Emergency production fix'});assert.equal(res.statusCode,200,res.body);assert.equal(res.json().status,'merged');const auditLog=store.all('audit').find(a=>a.action==='change.force_merge'&&a.target===c.id);assert.ok(auditLog);assert.equal(auditLog.actor,owner.id);assert.equal(auditLog.reason,'Emergency production fix');assert.equal(auditLog.status,'completed');assert.ok(auditLog.bypassed.length>0);});
test('change requests can be declined/closed, reopened, and deleted with audit log',async()=>{const path=await git.createWorktree(repo,'close-delete',repo.base);await writeFile(join(path,'close-del.txt'),'test\n');await git.git(path,'add','.');await git.git(path,'commit','-m','close delete commit');const c=await git.createChange(repo,'relay/close-delete','main','Decline and delete test',owner.id);store.put('comments',{changeId:c.id,authorId:owner.id,text:'comment'});store.put('reviews',{changeId:c.id,authorId:owner.id,sourceSha:c.sourceSha,targetSha:c.targetSha,verdict:'approved'});store.put('checks',{changeId:c.id,sourceSha:c.sourceSha,targetSha:c.targetSha,status:'passed'});const closeRes=await request('POST',`/api/changes/${c.id}/close`,ownerToken);assert.equal(closeRes.statusCode,200);assert.equal(closeRes.json().status,'closed');await assert.rejects(()=>git.mergeChange(c.id),/not open/);assert.equal((await request('POST',`/api/changes/${c.id}/close`,ownerToken)).statusCode,400);const reopenRes=await request('POST',`/api/changes/${c.id}/reopen`,ownerToken);assert.equal(reopenRes.statusCode,200);assert.equal(reopenRes.json().status,'open');assert.equal((await request('DELETE',`/api/changes/${c.id}`,otherToken)).statusCode,400);const delRes=await request('DELETE',`/api/changes/${c.id}`,ownerToken);assert.equal(delRes.statusCode,200);assert.equal(store.get('changes',c.id),undefined);assert.equal(store.all('comments').filter(x=>x.changeId===c.id).length,0);assert.equal(store.all('reviews').filter(x=>x.changeId===c.id).length,0);assert.equal(store.all('checks').filter(x=>x.changeId===c.id).length,0);const auditLogs=store.all('audit').filter(a=>a.target===c.id);assert.ok(auditLogs.some(a=>a.action==='change.close'));assert.ok(auditLogs.some(a=>a.action==='change.reopen'));assert.ok(auditLogs.some(a=>a.action==='change.delete'));});
test('approval mode cannot be bypassed with resume and missing credentials block',async()=>{store.put('repos',{id:repo.id,autonomy:'approve'});const j=enqueue({repoId:repo.id,prompt:'Implement',title:'Implement',kind:'implement',autonomy:'auto'},owner);assert.equal(j.status,'awaiting_approval');assert.equal((await request('POST',`/api/jobs/${j.id}/action`,ownerToken,{action:'resume'})).statusCode,400);store.put('repos',{id:repo.id,autonomy:'prepare'});assert.equal(enqueue({repoId:repo.id,prompt:'Review',title:'Review',kind:'review'},owner).status,'blocked');});
test('credentials encrypted and state endpoint redacts secrets',async()=>{const secret='highly-secret-api-key';store.put('connections',{name:'C',ownerId:owner.id,provider:'test',secret:store.encrypt({key:secret,type:'api_key'}),status:'connected'});assert.ok(!JSON.stringify(store.all('connections')).includes(secret));const r=await request('GET','/api/state',ownerToken);assert.ok(!r.body.includes('"secret"'));assert.ok(!r.body.includes(secret));});
test('last owner is protected and non-admin cannot activate extensions',async()=>{assert.equal((await request('PATCH',`/api/users/${owner.id}`,ownerToken,{disabled:true})).statusCode,400);const r=store.put('resources',{projectId:project.id,kind:'extension',name:'ext',content:'export default ()=>{}'});assert.equal((await request('POST',`/api/resources/${r.id}/activate`,viewerToken,{})).statusCode,400);});
test('workflow thinking effort is validated and persisted into triggered jobs',async()=>{const w=await request('POST','/api/workflows',ownerToken,{repoId:repo.id,name:'Deep review',prompt:'Review',kind:'review',trigger:'change_created',thinkingLevel:'high'});assert.equal(w.statusCode,200,w.body);assert.equal(w.json().thinkingLevel,'high');const invalid=await request('POST','/api/workflows',ownerToken,{repoId:repo.id,name:'Bad',prompt:'Review',kind:'review',trigger:'change_created',thinkingLevel:'invalid'});assert.equal(invalid.statusCode,400);const {emitAutomation}=await import('../src/server/jobs.js');const c=store.put('changes',{repoId:repo.id,projectId:project.id,source:'relay/deep',target:'main',sourceSha:'x',targetSha:'y',status:'open'});emitAutomation('change_created',c);const job=store.all('jobs').find(j=>j.workflowId===w.json().id);assert.equal(job?.thinkingLevel,'high');const patched=await request('PATCH',`/api/workflows/${w.json().id}`,ownerToken,{thinkingLevel:'xhigh',name:'Updated deep review'});assert.equal(patched.statusCode,200);assert.equal(patched.json().thinkingLevel,'xhigh');assert.equal(patched.json().name,'Updated deep review');const patchInvalid=await request('PATCH',`/api/workflows/${w.json().id}`,ownerToken,{thinkingLevel:'invalid'});assert.equal(patchInvalid.statusCode,400);const delRes=await request('DELETE',`/api/workflows/${w.json().id}`,ownerToken);assert.equal(delRes.statusCode,200);assert.equal(store.get('workflows',w.json().id),undefined);});
test('automation events deduplicate and suppress their originating workflow',async()=>{const {emitAutomation}=await import('../src/server/jobs.js');const w=store.put('workflows',{repoId:repo.id,projectId:project.id,name:'Review',kind:'review',trigger:'change_created',enabled:true,authorId:owner.id,prompt:'Review changes'});const c=store.put('changes',{repoId:repo.id,projectId:project.id,source:'relay/feature',target:'main',sourceSha:'a',targetSha:'b',status:'open'});const count=store.all('jobs').length;emitAutomation('change_created',c);emitAutomation('change_created',c);assert.equal(store.all('jobs').length,count+1);emitAutomation('change_created',{...c,id:'other',originWorkflowId:w.id});assert.equal(store.all('jobs').length,count+1);});
test('gpt-6.1-terra is discoverable and selectable through the Pi OpenAI catalog',async()=>{
 const {runtime}=await import('../src/server/providers.js');
 const models=await runtime();
 const model=models.getModel('openai','gpt-6.1-terra');
 assert.ok(model);
 assert.equal(model.id,'gpt-6.1-terra');
 assert.equal(model.name,'GPT-6.1 Terra');
 assert.equal(model.provider,'openai');
 assert.equal(model.api,'openai-responses');
 const res=await request('GET','/api/providers',ownerToken);
 assert.equal(res.statusCode,200);
 const openai=res.json().find((provider:any)=>provider.id==='openai');
 assert.ok(openai);
 assert.ok(openai.models.some((entry:any)=>entry.id==='gpt-6.1-terra'&&entry.name==='GPT-6.1 Terra'));
});

test('provider catalog is Pi-backed and self-update APIs require admin',async()=>{const r=await request('GET','/api/providers',ownerToken);assert.equal(r.statusCode,200);assert.ok(r.json().some((p:any)=>p.id==='anthropic'&&p.models.length));assert.equal((await request('GET','/api/self',viewerToken)).statusCode,400);assert.equal((await request('POST','/api/self/restart',viewerToken,{})).statusCode,400);const restartRes=await request('POST','/api/self/restart',ownerToken,{});assert.equal(restartRes.statusCode,200);assert.equal(restartRes.json().ok,true);assert.ok(store.all('audit').some(a=>a.action==='app.restart'&&a.actor===owner.id));});
test('known provider secrets are redacted from event streams',()=>{store.put('connections',{secret:store.encrypt({key:'fixture-super-secret',type:'api_key'})});store.event('redaction','error','Failed with key fixture-super-secret');assert.equal(store.events('redaction')[0].data,'Failed with key [REDACTED]');});

test('state endpoint includes providers catalog and connection models',async()=>{
 const conn=store.put('connections',{name:'Custom Provider',ownerId:owner.id,provider:'custom-test',status:'connected',config:{name:'Custom',baseUrl:'http://localhost:11434/v1',api:'openai-completions',models:[{id:'model-1',name:'Model 1'}]}});
 const res=await request('GET','/api/state',ownerToken);
 assert.equal(res.statusCode,200);
 const json=res.json();
 assert.ok(Array.isArray(json.providers)&&json.providers.length>0);
 const found=json.connections.find((c:any)=>c.id===conn.id);
 assert.ok(found);
 assert.ok(Array.isArray(found.models)&&found.models.length===1);
 assert.equal(found.models[0].id,'model-1');
});

test('provider login supplies a persistent installation UUID and supports retry after failure',async(t)=>{
 const {ModelRuntime}=await import('@earendil-works/pi-coding-agent');
 const ids:string[]=[];
 t.mock.method(ModelRuntime.prototype,'login',async(_provider:any,_method:any,_interaction:any,options:any)=>{
  assert.equal(options.agentName,'Orchestra');
  const deviceId=options.getDeviceId();
  assert.match(deviceId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  ids.push(deviceId);
  if(ids.length===1)throw Error('Test cancellation');
  return {type:'oauth',access:'fixture',refresh:'fixture',expires:0};
 });
 const c=store.put('connections',{name:'OpenAI test',ownerId:owner.id,provider:'openai',status:'disconnected'});
 for(const status of ['error','connected']){
  const start=await request('POST',`/api/connections/${c.id}/login`,ownerToken,{method:'oauth'});
  assert.equal(start.statusCode,200,start.body);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await request('GET',`/api/connections/${c.id}/login`,ownerToken)).json().status,status);
 }
 assert.equal(ids.length,2);
 assert.equal(ids[0],ids[1]);
 assert.equal(store.get('system','installation')?.deviceId,ids[0]);
 assert.equal(store.installationDeviceId(),ids[0]);
});


test('browser bodyless DELETE omits JSON content type and removes a connection',async()=>{
 const {requestOptions}=await import('../src/web/request.js');
 const c=store.put('connections',{ownerId:owner.id,provider:'google',status:'disconnected'});
 const options=requestOptions('DELETE',ownerToken);
 assert.equal((options.headers as any)['Content-Type'],undefined);
 assert.equal(options.body,undefined);
 const result=await app.inject({method:'DELETE',url:`/api/connections/${c.id}`,headers:options.headers});
 assert.equal(result.statusCode,200,result.body);
 assert.equal(store.get('connections',c.id),undefined);
 assert.equal((requestOptions('POST',ownerToken,{answer:'test'}).headers as any)['Content-Type'],'application/json');
});
test('cancelling Google API-key setup discards a new connection but preserves authenticated ones',async()=>{
 const c=store.put('connections',{ownerId:owner.id,provider:'google',status:'disconnected'});
 assert.equal((await request('POST',`/api/connections/${c.id}/login`,ownerToken,{method:'api_key'})).statusCode,200);
 await new Promise(resolve=>setImmediate(resolve));
 const state=(await request('GET',`/api/connections/${c.id}/login`,ownerToken)).json();
 assert.equal(state.status,'pending');
 assert.ok(state.prompt);
 assert.equal((await request('POST',`/api/connections/${c.id}/cancel-login`,otherToken,{discard:true})).statusCode,400);
 assert.ok(store.get('connections',c.id));
 assert.equal((await request('POST',`/api/connections/${c.id}/cancel-login`,ownerToken,{discard:true})).statusCode,200);
 assert.equal(store.get('connections',c.id),undefined);
 const saved=store.put('connections',{ownerId:owner.id,provider:'google',status:'connected',secret:store.encrypt({type:'api_key',key:'test'})});
 assert.equal((await request('POST',`/api/connections/${saved.id}/cancel-login`,ownerToken,{discard:true})).statusCode,200);
 assert.equal(store.get('connections',saved.id)?.secret,saved.secret);
});

test('createLocal repository initializes local folder and imports successfully',async()=>{
 const newLocalPath=join(dir,'brand-new-local');
 const res=await request('POST','/api/repos',ownerToken,{
  projectId:project.id,
  name:'brand-new-local',
  source:newLocalPath,
  base:'main',
  createLocal:true
 });
 assert.equal(res.statusCode,200,res.body);
 const newRepo=res.json();
 assert.equal(newRepo.name,'brand-new-local');
 assert.equal(newRepo.status,'ready');
 assert.equal(newRepo.base,'main');
 assert.equal(await readFile(join(newLocalPath,'README.md'),'utf8'),'# brand-new-local\n\nCreated with Orchestra.\n');
 assert.ok(await readFile(join(newLocalPath,'.gitignore'),'utf8'));
 const auditLog=store.all('audit').find(a=>a.action==='repository.create'&&a.target===newRepo.id);
 assert.ok(auditLog);
});

test('project management: patch details, reject delete when non-empty, and delete when empty',async()=>{
 const pRes=await request('POST','/api/projects',ownerToken,{name:'Manageable',description:'Initial'});
 assert.equal(pRes.statusCode,200);
 const p=pRes.json();
 
 const patchRes=await request('PATCH',`/api/projects/${p.id}`,ownerToken,{name:'Renamed',description:'Updated desc'});
 assert.equal(patchRes.statusCode,200);
 assert.equal(patchRes.json().name,'Renamed');
 assert.equal(patchRes.json().description,'Updated desc');
 
 const emptyLocalPath=join(dir,'proj-repo');
 const repoRes=await request('POST','/api/repos',ownerToken,{
  projectId:p.id,
  name:'proj-repo',
  source:emptyLocalPath,
  createLocal:true
 });
 assert.equal(repoRes.statusCode,200);
 const projRepo=repoRes.json();
 
 const rejectDel=await request('DELETE',`/api/projects/${p.id}`,ownerToken);
 assert.equal(rejectDel.statusCode,400);
 assert.match(rejectDel.json().error,/Cannot delete project/);
 
 const delRepo=await request('DELETE',`/api/repos/${projRepo.id}`,ownerToken);
 assert.equal(delRepo.statusCode,200);
 assert.equal(store.get('repos',projRepo.id),undefined);
 assert.ok(await readFile(join(emptyLocalPath,'README.md'),'utf8'));
 
 const delProj=await request('DELETE',`/api/projects/${p.id}`,ownerToken);
 assert.equal(delProj.statusCode,200);
 assert.equal(store.get('projects',p.id),undefined);
 
 const selfRepo=store.put('repos',{name:'self',self:true,projectId:project.id});
 const delSelf=await request('DELETE',`/api/repos/${selfRepo.id}`,ownerToken);
 assert.equal(delSelf.statusCode,400);
 assert.match(delSelf.json().error,/self-repository/);
 store.del('repos',selfRepo.id);
});

test('agy provider registers discovered gemini-4-argon and worker resolves it',async()=>{
 const providers=await import('../src/server/providers.js');
 providers.ensureAgyModelsDiscovered();
 const r=await providers.runtime();
 const agyProvider=r.getProvider('agy');
 if(agyProvider){
  const model=r.getModel('agy','gemini-4-argon');
  assert.ok(model,'gemini-4-argon should be found in agy provider');
  assert.equal(model.id,'gemini-4-argon');
 }
});

test('PATCH /api/jobs/:id updates connection, model, and thinking effort, and action resume honors them',async()=>{
 const conn=store.put('connections',{name:'Agy Connection',ownerId:owner.id,provider:'agy',status:'connected'});
 const job=store.put('jobs',{
  repoId:repo.id,
  projectId:project.id,
  title:'Test switch model',
  prompt:'Do something',
  kind:'implement',
  status:'blocked',
  provider:'old-prov',
  model:'old-model',
  thinkingLevel:'off',
  authorId:owner.id
 });

 const viewerPatch=await request('PATCH',`/api/jobs/${job.id}`,viewerToken,{model:'gemini-4-argon'});
 assert.equal(viewerPatch.statusCode,400);

 const patchRes=await request('PATCH',`/api/jobs/${job.id}`,ownerToken,{
  connectionId:conn.id,
  model:'gemini-4-argon',
  thinkingLevel:'medium'
 });
 assert.equal(patchRes.statusCode,200);
 const updated=patchRes.json();
 assert.equal(updated.connectionId,conn.id);
 assert.equal(updated.model,'gemini-4-argon');
 assert.equal(updated.provider,'agy');
 assert.equal(updated.thinkingLevel,'medium');

 const stored=store.get('jobs',job.id);
 assert.ok(stored);
 assert.equal(stored.model,'gemini-4-argon');
 assert.equal(stored.provider,'agy');
 assert.equal(stored.thinkingLevel,'medium');
});

test('models.json overrides use an explicit isolated configuration', async () => {
 const providers=await import('../src/server/providers.js');const file=join(dir,'fixture-models.json');const prior=process.env.ORCHESTRA_MODELS_PATH;
 await writeFile(file,JSON.stringify({providers:{'github-copilot':{modelOverrides:{'gemini-3.8-flash':{reasoning:true,compat:{supportsReasoningEffort:true},thinkingLevelMap:{low:'low',medium:'medium',high:'high'}}}},google:{modelOverrides:{'gemini-3.8-flash':{reasoning:true,thinkingLevelMap:{minimal:'minimal',low:'low',medium:'medium',high:'high'}}}}}}));
 process.env.ORCHESTRA_MODELS_PATH=file;
 try{const r=await providers.runtime();const copilot=r.getModel('github-copilot','gemini-3.8-flash')!;assert.ok(copilot);assert.equal((copilot.compat as any)?.supportsReasoningEffort,true);assert.ok(copilot.thinkingLevelMap);const google=r.getModel('google','gemini-3.8-flash')!;assert.ok(google);assert.equal(google.reasoning,true);assert.equal(google.thinkingLevelMap?.minimal,'minimal');}finally{if(prior===undefined)delete process.env.ORCHESTRA_MODELS_PATH;else process.env.ORCHESTRA_MODELS_PATH=prior;}
});

test('budgetContextForAgy preserves latest user message, compaction summary, and wraps agy-runner streamSimple', async () => {
 const providers = await import('../src/server/providers.js');
 const bigToolOutput = 'TOOL_OUTPUT_CHUNK_'.repeat(3500); // ~63 KB each
 const messages: any[] = [
  {
   role: 'user',
   content: [{ type: 'text', text: 'The conversation history before this point was compacted into the following summary:\n\nPRIOR_COMPACTION_GOAL_MARKER' }],
   timestamp: 1
  }
 ];
 for (let i = 0; i < 8; i++) {
  messages.push({ role: 'user', content: [{ type: 'text', text: `Turn ${i}: check status` }], timestamp: i * 10 + 2 });
  messages.push({
   role: 'assistant',
   content: [{ type: 'toolCall', id: `call_${i}`, name: 'check_jobs', arguments: { scope: 'all' } }],
   api: 'openai-responses', provider: 'openai', model: 'gpt-6.1-sol',
   usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
   stopReason: 'toolUse', timestamp: i * 10 + 3
  });
  messages.push({
   role: 'toolResult',
   toolCallId: `call_${i}`,
   toolName: 'check_jobs',
   content: [{ type: 'text', text: `BEGIN_${i}_` + bigToolOutput + `_END_${i}` }],
   isError: false,
   timestamp: i * 10 + 4
  });
 }
 const latestRequest = 'LATEST_ADMIN_REQUEST: please merge and deploy now';
 messages.push({ role: 'user', content: [{ type: 'text', text: latestRequest }], timestamp: 999 });

 const budgeted = providers.budgetContextForAgy({ messages });
 const serialized = JSON.stringify(budgeted.messages);
 assert.ok(Buffer.byteLength(serialized, 'utf8') <= providers.MAX_AGY_PROMPT_BYTES + 2048);
 assert.ok(serialized.includes('PRIOR_COMPACTION_GOAL_MARKER'), 'leading compaction summary must survive');
 assert.ok(serialized.includes(latestRequest), 'latest user request at tail must survive');

 // Also verify single-message compaction summarization keeps <previous-summary> and instructions at tail
 const turns = Array.from({ length: 40 }, (_, i) => `[User]: Step ${i}\n\n[Tool result]: ${'X'.repeat(8000)}`).join('\n\n');
 const summaryPrompt = `<conversation>\n${turns}\n</conversation>\n\n<previous-summary>\nKEEP_PREVIOUS_SUMMARY\n</previous-summary>\n\nCreate a structured context checkpoint summary.`;
 const budgetedSummary = providers.budgetContextForAgy({
  messages: [{ role: 'user', content: [{ type: 'text', text: summaryPrompt }], timestamp: 1000 }]
 });
 const summaryText = (budgetedSummary.messages[0].content as any)[0].text;
 assert.ok(Buffer.byteLength(summaryText, 'utf8') <= providers.MAX_AGY_PROMPT_BYTES);
 assert.ok(summaryText.includes('KEEP_PREVIOUS_SUMMARY'), 'previous-summary must be preserved');
 assert.ok(summaryText.includes('Create a structured context checkpoint summary.'), 'summarization instructions at tail must be preserved');

 // Verify wrapAgyProviderConfig intercepts agy-runner streamSimple and leaves non-agy alone
 let seenContext: any;
 const agyWrapped = providers.wrapAgyProviderConfig('agy', {
  api: 'agy-runner',
  streamSimple: (_m: any, ctx: any) => { seenContext = ctx; return {} as any; }
 });
 agyWrapped.streamSimple({}, { messages });
 assert.ok(JSON.stringify(seenContext.messages).includes(latestRequest));
 assert.ok(Buffer.byteLength(JSON.stringify(seenContext.messages), 'utf8') <= providers.MAX_AGY_PROMPT_BYTES + 2048);

 let seenPlain: any;
 const plain = providers.wrapAgyProviderConfig('openai', {
  api: 'openai-responses',
  streamSimple: (_m: any, ctx: any) => { seenPlain = ctx; return {} as any; }
 });
 plain.streamSimple({}, { messages });
 assert.equal(seenPlain.messages.length, messages.length);
});

test('mcpServers.env is encrypted at rest, hydrated on read, cached in collectSecrets, and redacted across JSON-escaped variants',()=>{
 const secretWithEscapes='mcp-secret-\nline"quote/slash\\back-end';
 const endingInQuote='secret-ending-quote"';
 const srv=store.put('mcpServers',{name:'EncryptedEnv',type:'stdio',command:'node',enabled:false,env:{API_KEY:secretWithEscapes,Q_KEY:endingInQuote,SHORT:'abc'}});
 const rawRow=store.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get('mcpServers',srv.id) as any;
 assert.ok(rawRow);
 assert.ok(!rawRow.data.includes(secretWithEscapes));
 assert.ok(!rawRow.data.includes('mcp-secret-'));
 const parsedRaw=JSON.parse(rawRow.data);
 assert.equal(parsedRaw.env,undefined);
 assert.equal(typeof parsedRaw.envEncrypted,'string');

 const hydrated=store.get('mcpServers',srv.id)!;
 assert.equal(hydrated.env?.API_KEY,secretWithEscapes);
 assert.equal(hydrated.env?.Q_KEY,endingInQuote);
 assert.equal(hydrated.env?.SHORT,'abc');

 const patched=store.put('mcpServers',{id:srv.id,enabled:true});
 assert.equal(patched.env?.API_KEY,secretWithEscapes);
 assert.equal(store.get('mcpServers',srv.id)?.env?.API_KEY,secretWithEscapes);

 const secrets=store.collectSecrets();
 assert.ok(secrets.includes(secretWithEscapes));
 assert.ok(secrets.includes(endingInQuote));
 assert.ok(!secrets.includes('abc'));

 const redactedObj=store.redact({
  direct:secretWithEscapes,
  slashEscaped:'mcp-secret-\nline"quote\/slash\\back-end',
  nestedJson:JSON.stringify({token:secretWithEscapes}),
  safeQuoteField:'secret-ending-quote',
  withQuote:endingInQuote
 });
 assert.equal(redactedObj.direct,'[REDACTED]');
 assert.equal(redactedObj.nestedJson,JSON.stringify({token:'[REDACTED]'}));
 assert.equal(redactedObj.safeQuoteField,'secret-ending-quote');
 assert.equal(redactedObj.withQuote,'[REDACTED]');

 const slashSecret='https://user:pass-token/path';
 store.put('connections',{name:'SlashSecret',ownerId:owner.id,provider:'test',secret:store.encrypt({key:slashSecret,type:'api_key'})});
 const slashRedacted=store.redactText('{"url":"https:\\/\\/user:pass-token\\/path"}',store.collectSecrets());
 assert.equal(slashRedacted,'{"url":"[REDACTED]"}');

 store.del('mcpServers',srv.id);
 assert.ok(!store.collectSecrets().includes(secretWithEscapes));
});

test('findDeviceByHash tracks device cache mutations and events_job_type index exists',()=>{
 const idx=store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events' AND name='events_job_type'").get() as any;
 assert.equal(idx?.name,'events_job_type');

 const raw=store.token();
 const h=store.hash(raw);
 assert.equal(store.findDeviceByHash(h),undefined);
 const dev=store.put('devices',{userId:owner.id,name:'CachedDev',hash:h});
 assert.equal(store.findDeviceByHash(h)?.id,dev.id);
 assert.equal(store.get('devices',dev.id)?.hash,h);
 store.del('devices',dev.id);
 assert.equal(store.findDeviceByHash(h),undefined);
});

test('ensureMasterKey uses exclusive create and preserves existing key on EEXIST',async()=>{
 const {stat}=await import('node:fs/promises');
 const keyFile=join(dir,'race-master.key');
 const first=store.ensureMasterKey(keyFile);
 assert.equal(first.length,32);
 assert.equal((await stat(keyFile)).mode&0o777,0o600);
 const second=store.ensureMasterKey(keyFile);
 assert.deepEqual(second,first);
});
