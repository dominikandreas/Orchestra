import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const root=await mkdtemp(join(tmpdir(),'orchestra-backend-'));
process.env.RELAY_DATA_DIR=join(root,'data');process.env.ORCHESTRA_DATA_DIR=process.env.RELAY_DATA_DIR;
const g=await import('../src/server/git.js');
const store=await import('../src/server/store.js');
const d=await import('../src/server/structured-diff.js');
const m=await import('../src/server/project-metadata.js');
const {gitOutput}=await import('../src/server/git-process.js');
afterAll(async()=>{store.db.close();await rm(root,{recursive:true,force:true});});
async function repository(name:string){
 const path=join(root,name);await mkdir(path);
 await g.git(path,'init','-b','main');await g.git(path,'config','user.name','Test');await g.git(path,'config','user.email','test@localhost');
 await writeFile(join(path,'hello.txt'),'one\ntwo\nthree\n');await commit(path,'initial');
 return store.put('repos',{path,base:'main',projectId:'project'});
}
async function commit(path:string,message:string){await g.git(path,'add','-A');await g.git(path,'commit','-m',message);return g.git(path,'rev-parse','HEAD');}

test('refresh distinguishes clean merges, actual conflicts, and operational errors without persisting false conflicts',async()=>{
 const repo=await repository('conflicts');await g.git(repo.path,'checkout','-b','feature');
 await writeFile(join(repo.path,'hello.txt'),'feature\n');await commit(repo.path,'feature');
 await g.git(repo.path,'checkout','main');
 const change=await g.createChange(repo,'feature','main','Feature','user');
 assert.deepEqual(change.diffStats,{filesChanged:1,insertions:1,deletions:3,touchedFiles:['hello.txt']});
 assert.equal((await g.refreshChange(change)).conflict,false);
 await writeFile(join(repo.path,'hello.txt'),'main\n');await commit(repo.path,'main');
 assert.equal((await g.refreshChange(change)).conflict,true);
 await g.refreshChange(change);
 const history=()=>store.all('changeConflicts').filter(row=>row.changeId===change.id);
 assert.equal(history().length,1);
 assert.deepEqual(history()[0].files,['hello.txt']);
 assert.equal(history()[0].targetBranch,'main');
 await g.git(repo.path,'checkout','feature');
 await writeFile(join(repo.path,'hello.txt'),'main\n');
 await writeFile(join(repo.path,'new file'),'resolved\n');await commit(repo.path,'resolved');
 const resolved=await g.refreshChange(change);
 assert.equal(resolved.conflict,false);
 assert.equal(resolved.diffStats.filesChanged,2);
 assert.equal(history().length,1);
 await g.git(repo.path,'checkout','--orphan','unrelated');await g.git(repo.path,'rm','-rf','.');await writeFile(join(repo.path,'new.txt'),'unrelated');await commit(repo.path,'unrelated');
 const unrelated=await g.createChange(repo,'unrelated','main','Unrelated','user');
 await assert.rejects(()=>g.refreshChange(unrelated),/unrelated histories/);
 assert.equal(store.get('changes',unrelated.id)?.conflict,undefined);
 await assert.rejects(()=>g.mergeConflict(repo,'0'.repeat(40),change.sourceSha));
 await assert.rejects(()=>g.refreshChange({...change,source:'missing'}));
});

test('optional titles create safe meaningful names; existing worktree callers retain exact branch names',async()=>{
 const repo=await repository('worktrees');
 const legacy=await g.createWorktree(repo,'legacy',repo.base);
 assert.equal(await g.git(legacy,'branch','--show-current'),'relay/legacy');
 const path=await g.createWorktree(repo,'task-123',repo.base,'Fix Café / login: [urgent]');
 assert.equal(await g.git(path,'branch','--show-current'),'relay/fix-cafe-login-urgent-task-123');
 assert.equal(g.worktreeBranchName('task-123','💥'),'relay/task-123');
 assert.throws(()=>g.worktreeBranchName('../escape','Bad'),/Invalid/);
 assert.notEqual(g.worktreeBranchName('one','Same'),g.worktreeBranchName('two','Same'));
 await writeFile(join(path,'untracked'),'temporary');
 const recreated=await g.createWorktree(repo,'task-123',repo.base,'Fix Café / login: [urgent]');
 assert.equal(await g.git(recreated,'branch','--show-current'),'relay/fix-cafe-login-urgent-task-123');
});

test('structured diffs navigate hunks, renamed and unusual filenames, hidden files, binary files, and limits',async()=>{
 const repo=await repository('diff');
 await writeFile(join(repo.path,'rename.txt'),'unchanged content\n');await writeFile(join(repo.path,'delete.txt'),'delete\n');await commit(repo.path,'base');
 const base=await g.git(repo.path,'rev-parse','HEAD');await g.git(repo.path,'checkout','-b','feature');
 await writeFile(join(repo.path,'hello.txt'),'one\nTWO\nthree\n');
 await g.git(repo.path,'mv','rename.txt','renamed.txt');await rm(join(repo.path,'delete.txt'));
 for(const dir of ['node_modules/pkg','dist','src'])await mkdir(join(repo.path,dir),{recursive:true});
 await writeFile(join(repo.path,'node_modules/pkg/index.js'),'dependency\n');await writeFile(join(repo.path,'dist/app.js'),'generated\n');
 await writeFile(join(repo.path,'bun.lock'),'{}\n');
 await writeFile(join(repo.path,'src/odd\tname\n.txt'),'odd\n');
 await writeFile(join(repo.path,'binary.dat'),Buffer.from([0,1,2,3]));
 await writeFile(join(repo.path,'large.txt'),'x'.repeat(d.MAX_DIFF_FILE_BYTES+1));
 await writeFile(join(repo.path,'expanded.txt'),('short line\n').repeat(30000));
 const head=await commit(repo.path,'changes');
 const summary=await d.structuredDiff(repo,base,head);
 assert.equal(summary.counts.total,10);assert.equal(summary.counts.hidden,3);assert.equal(summary.counts.returned,7);
 assert.ok(summary.files.every(f=>!f.hidden));
 const all=await d.structuredDiff(repo,base,head,{includeHidden:true,limit:2});assert.equal(all.counts.matching,10);assert.equal(all.files.length,2);assert.equal(all.hasMore,true);
 assert.equal((await d.structuredDiff(repo,base,head,{includeHidden:true,offset:2,limit:2})).files.length,2);
 await assert.rejects(()=>d.structuredDiff(repo,base,head,{limit:NaN}),/pagination/);
 const content=await d.structuredFileDiff(repo,base,head,'hello.txt');
 assert.equal(content.file.additions,1);assert.equal(content.file.deletions,1);
 assert.deepEqual(content.hunks[0].lines.find(l=>l.kind==='addition'),{kind:'addition',text:'TWO',oldLine:null,newLine:2});
 assert.equal(content.hunks[0].lines.find(l=>l.kind==='deletion')?.oldLine,2);
 assert.equal((await d.structuredFileDiff(repo,base,head,'renamed.txt')).file.oldPath,'rename.txt');
 assert.equal((await d.structuredFileDiff(repo,base,head,'src/odd\tname\n.txt')).hunks.length,1);
 assert.equal((await d.structuredFileDiff(repo,base,head,'delete.txt')).file.deletions,1);
 assert.equal((await d.structuredFileDiff(repo,base,head,'binary.dat')).file.binary,true);
 assert.equal((await d.structuredFileDiff(repo,base,head,'dist/app.js')).patch,'');
 assert.ok((await d.structuredFileDiff(repo,base,head,'dist/app.js',{includeHidden:true})).patch.includes('generated'));
 assert.equal((await d.structuredFileDiff(repo,base,head,'large.txt')).tooLarge,true);
 assert.equal((await d.structuredFileDiff(repo,base,head,'expanded.txt')).tooLarge,true);
 const change={id:'diff-change',created:'',updated:'',repoId:repo.id,targetSha:base,sourceSha:head};
 const raw=await g.diffChange(change);assert.ok(!raw.includes('node_modules/pkg/index.js'));assert.ok(!raw.includes('dist/app.js'));
 const full=await g.diffChange(change,{includeGenerated:true});assert.ok(full.includes('node_modules/pkg/index.js'));assert.ok(full.includes('dist/app.js'));
 await assert.rejects(()=>d.structuredFileDiff(repo,base,head,':(glob)**'));
 await assert.rejects(()=>gitOutput(repo.path,['show',`${head}:large.txt`],20),/size limit/);
 assert.equal(await gitOutput(repo.path,['show',`${head}:hello.txt`]),'one\nTWO\nthree\n');
});

test('project knowledge is independent, versioned, bounded, and protected against stale updates',async()=>{
 const initial=await m.createProjectMetadata('standalone',{name:'No code repository',knowledge:'First knowledge\n'});
 assert.equal(store.all('repos').some(r=>r.projectId==='standalone'),false);
 assert.equal(initial.metadata.description,'');
 const updated=await m.updateProjectMetadata('standalone',{knowledge:'New knowledge\n',description:'Project only'},initial.revision);
 assert.notEqual(initial.revision,updated.revision);
 assert.equal((await m.readProjectMetadata('standalone',initial.revision)).metadata.knowledge,'First knowledge\n');
 assert.equal((await m.readProjectMetadata('standalone')).metadata.knowledge,'New knowledge\n');
 assert.equal((await m.projectMetadataHistory('standalone')).length,2);
 assert.equal((await m.updateProjectMetadata('standalone',{},updated.revision)).revision,updated.revision);
 await assert.rejects(()=>m.updateProjectMetadata('standalone',{name:'Lost edit'},initial.revision),/changed/);
 await assert.rejects(()=>m.updateProjectMetadata('standalone',{knowledge:'x'.repeat(m.MAX_PROJECT_METADATA_BYTES)},updated.revision),/size limit/);
 await assert.rejects(()=>m.createProjectMetadata('standalone',{name:'Duplicate'}),/already exists/);
 await assert.rejects(()=>m.createProjectMetadata('../escape',{name:'Invalid'}),/Invalid/);
 await assert.rejects(()=>m.updateProjectMetadata('standalone',{knowledge:undefined},updated.revision),/Invalid/);
 const outcomes=await Promise.allSettled([m.updateProjectMetadata('standalone',{knowledge:'Concurrent one'},updated.revision),m.updateProjectMetadata('standalone',{knowledge:'Concurrent two'},updated.revision)]);
 assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);
 assert.equal((await m.projectMetadataHistory('standalone')).length,3);
 assert.ok((await readFile(join(m.projectMetadataPath('standalone'),'project.json'),'utf8')).includes('Concurrent'));
 const project={id:'files-project',name:'Knowledge files'};
 assert.equal((await g.projectKnowledge(project)).files[0].path,'knowledge.md');
 await g.saveProjectKnowledge(project,'docs/design.md','Design knowledge','editor',(await g.projectKnowledge(project)).revision);
 assert.equal((await g.projectKnowledge(project)).files.find(f=>f.path==='docs/design.md')?.content,'Design knowledge');
 for(const path of ['../escape','/absolute','a/../b','.git/config','a\\b','a\0b'])await assert.rejects(()=>g.saveProjectKnowledge(project,path,'unsafe'),/Invalid knowledge path/);
 assert.equal((await m.projectMetadataHistory(project.id)).length,2);
});

test('knowledge save requires a revision, preserves unrelated metadata and has one concurrent winner',async()=>{
 const project={id:'knowledge-cas',name:'Keep name',description:'Keep description'},author=store.put('users',{name:'Editor',role:'operator'});
 const initial=await m.ensureProjectKnowledge(project);
 const seeded=await m.updateProjectMetadata(project.id,{files:{'knowledge.md':initial.metadata.knowledge,'unrelated.md':'Keep file'}},initial.revision);
 for(const revision of [undefined,'',' '])await assert.rejects(()=>m.saveProjectKnowledge(project,'knowledge.md','No',author,revision),/revision is required/);
 await assert.rejects(()=>m.saveProjectKnowledge(project,'knowledge.md','x'.repeat(m.MAX_PROJECT_METADATA_BYTES),author,seeded.revision),/size limit/);
 const results=await Promise.allSettled(['One','Two'].map(content=>m.saveProjectKnowledge(project,'knowledge.md',content,author,seeded.revision)));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 const winner=results.find(r=>r.status==='fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof m.saveProjectKnowledge>>>;
 const current=await m.readProjectMetadata(project.id,winner.value.revision);
 assert.equal(current.metadata.knowledge,winner.value.files.find(f=>f.path==='knowledge.md')?.content);
 assert.equal(current.metadata.files?.['knowledge.md'],current.metadata.knowledge);assert.equal(current.metadata.files?.['unrelated.md'],'Keep file');
 assert.equal(current.metadata.name,project.name);assert.equal(current.metadata.description,project.description);
 const history=await m.projectMetadataHistory(project.id);assert.equal(history.length,3);assert.equal(history[0].revision,current.revision);
 assert.equal((await m.readProjectMetadata(project.id,seeded.revision)).metadata.files?.['unrelated.md'],'Keep file');
 await m.saveProjectKnowledge(project,'knowledge.md',current.metadata.knowledge,author,current.revision);
 assert.deepEqual(await m.projectMetadataHistory(project.id),history);
 assert.equal(store.all('audit').filter(a=>a.action==='project.knowledge.update'&&a.target===`${project.id}:knowledge.md`).length,1);
});

test('reentrant transaction uses SAVEPOINTs, defers change events until outermost commit, and discards on rollback',()=>{
 const seen:any[]=[];
 const listener=(ev:any)=>seen.push(ev);
 store.eventBus.on('change',listener);
 try{
  const result=store.transaction(()=>{
   const outer1=store.put('projects',{name:'TxOuter1'});
   assert.equal(seen.length,0,'change events must be deferred during active transaction');
   assert.throws(()=>{
    store.transaction(()=>{
     store.put('projects',{id:'tx-inner-fail',name:'TxInnerFail'});
     throw Error('inner rollback');
    });
   },/inner rollback/);
   const innerOk=store.transaction(()=>store.put('projects',{name:'TxInnerOk'}));
   assert.equal(seen.length,0,'nested savepoint release must still defer until outermost commit');
   return {outer1,innerOk};
  });
  assert.ok(store.get('projects',result.outer1.id));
  assert.ok(store.get('projects',result.innerOk.id));
  assert.equal(store.get('projects','tx-inner-fail'),undefined);
  assert.deepEqual(seen.map(e=>e.id),[result.outer1.id,result.innerOk.id]);

  seen.length=0;
  const devHash=store.hash(store.token());
  assert.throws(()=>{
   store.transaction(()=>{
    store.put('devices',{id:'tx-dev-rollback',userId:'u1',hash:devHash});
    store.put('connections',{id:'tx-conn-rollback',secret:store.encrypt({key:'rolled-back-secret-123'})});
    assert.equal(store.findDeviceByHash(devHash)?.id,'tx-dev-rollback');
    assert.ok(store.collectSecrets().includes('rolled-back-secret-123'));
    throw Error('outer rollback');
   });
  },/outer rollback/);
  assert.equal(seen.length,0);
  assert.equal(store.findDeviceByHash(devHash),undefined);
  assert.ok(!store.collectSecrets().includes('rolled-back-secret-123'));
 }finally{
  store.eventBus.off('change',listener);
 }
});

test('device and redaction caches observe writes from another SQLite connection', async () => {
 const { Database } = await import('bun:sqlite');
 const device = store.put('devices', { hash: 'cross-process-hash', userId: 'cache-user' });
 assert.ok(store.findDeviceByHash('cross-process-hash'));
 const other = new Database(join(store.dataDir, 'relay.sqlite'));
 try {
  other.prepare('DELETE FROM records WHERE kind=? AND id=?').run('devices', device.id);
  assert.equal(store.findDeviceByHash('cross-process-hash'), undefined);
 } finally { other.close(); }
});

test('redact walks nested strings without corrupting quotes or object shape', () => {
 const secret = 'secret-with-"quotes"-and-\\-slashes';
 const c = store.put('connections', { provider: 'test', secret: store.encrypt({key: secret}) });
 try {
  const value = { nested: [`prefix ${secret} suffix`, 42], ok: true };
  assert.deepEqual(store.redact(value), { nested: ['prefix [REDACTED] suffix', 42], ok: true });
 } finally { store.del('connections', c.id); }
});

test('redact masks secret-bearing object keys without losing collisions or mutating prototypes', () => {
 const secret = 'secret-object-key-123';
 const c = store.put('connections', { provider: 'test', secret: store.encrypt({key: secret}) });
 try {
  const value = JSON.parse(`{"${secret}":"first","[REDACTED]":"second","__proto__":{"${secret}":"third"}}`);
  const safe = store.redact(value);
  assert.equal(JSON.stringify(safe).includes(secret), false);
  assert.equal(safe['[REDACTED]'], 'first');
  assert.equal(safe['[REDACTED] (2)'], 'second');
  assert.equal(Object.getPrototypeOf(safe), Object.prototype);
  assert.equal(Object.hasOwn(safe, '__proto__'), true);
  assert.equal(safe.__proto__['[REDACTED]'], 'third');
 } finally { store.del('connections', c.id); }
});

test('agy connections are unavailable to non-admin and disabled users', async () => {
 const { usable } = await import('../src/server/providers.js');
 const operator = store.put('users', { role: 'operator' });
 const owner = store.put('users', { role: 'owner' });
 const connection = store.put('connections', { provider: 'agy', ownerId: operator.id, status: 'connected', shared: true, projects: ['p'] });
 assert.equal(usable(connection.id, operator.id, 'p'), undefined);
 assert.equal(usable(connection.id, owner.id, 'p')?.id, connection.id);
 store.put('users', { id: owner.id, disabled: true });
 assert.equal(usable(connection.id, owner.id, 'p'), undefined);
});


test('network connections require an active existing user for owned and shared access', async () => {
 const { usable } = await import('../src/server/providers.js');
 const owner = store.put('users', { role: 'operator' });
 const sharedUser = store.put('users', { role: 'operator' });
 const connection = store.put('connections', { provider: 'openai', ownerId: owner.id, status: 'connected', shared: true, projects: ['p'] });
 assert.equal(usable(connection.id, owner.id, 'p')?.id, connection.id);
 assert.equal(usable(connection.id, sharedUser.id, 'p')?.id, connection.id);
 store.put('users', { id: owner.id, disabled: true });
 store.del('users', sharedUser.id);
 assert.equal(usable(connection.id, owner.id, 'p'), undefined);
 assert.equal(usable(connection.id, sharedUser.id, 'p'), undefined);
});

test('transactions reject async callbacks and roll back promise-returning callbacks at both depths', async () => {
 let called = false;
 assert.throws(() => store.transaction(async () => { called = true; }), /Transaction callback must be synchronous/);
 assert.equal(called, false);
 const changes: any[] = [];
 const listener = (ev: any) => changes.push(ev);
 store.eventBus.on('change', listener);
 try {
  assert.throws(() => store.transaction(() => {
   store.put('projects', { id: 'promise-rollback', name: 'rolled back' });
   return Promise.resolve();
  }), /Transaction callback must be synchronous/);
  assert.equal(store.get('projects', 'promise-rollback'), undefined);
  store.transaction(() => {
   assert.throws(() => store.transaction(() => {
    store.put('projects', { id: 'nested-promise-rollback', name: 'rolled back' });
    return Promise.resolve();
   }), /Transaction callback must be synchronous/);
   store.put('projects', { id: 'after-promise-rollback', name: 'committed' });
  });
  assert.equal(store.get('projects', 'nested-promise-rollback'), undefined);
  assert.ok(store.get('projects', 'after-promise-rollback'));
  assert.deepEqual(changes.map(e => e.id), ['after-promise-rollback']);
 } finally { store.eventBus.off('change', listener); }
});

test('workspace model selection rejects CLI API aliases even with an HTTP base URL', async () => {
 const {isAllowedWorkspaceModel}=await import('../src/server/providers.js');
 const network={provider:'custom'};
 assert.equal(isAllowedWorkspaceModel(network,{baseUrl:'https://example.test',api:'openai-completions'}),true);
 assert.equal(isAllowedWorkspaceModel(network,{baseUrl:'https://example.test',api:'agy-runner'}),false);
 assert.equal(isAllowedWorkspaceModel(network,{baseUrl:'cli:agy',api:'openai-completions'}),false);
 assert.equal(isAllowedWorkspaceModel({provider:'agy',config:{}},{baseUrl:'https://example.test',api:'agy-runner'}),false);
 assert.equal(isAllowedWorkspaceModel({provider:'agy'},{baseUrl:'https://example.test',api:'agy-runner'}),false);
 assert.equal(isAllowedWorkspaceModel({provider:'agy'},{baseUrl:'cli:other',api:'agy-runner'}),false);
 assert.equal(isAllowedWorkspaceModel({provider:'agy'},{baseUrl:'cli:agy',api:'openai-completions'}),false);
 assert.equal(isAllowedWorkspaceModel({provider:'agy'},{baseUrl:'cli:agy',api:'agy-runner'}),true);
});

test('isolated worker CLI classification checks individual resolved models as well as provider enumeration', async () => {
 const { isCliModel, isCliProvider } = await import('../src/server/providers.js');
 const network = { api: 'openai-completions', baseUrl: 'https://example.test' };
 // A dynamic runtime need not enumerate the same object returned by getModel.
 const runtime = { getProvider: () => network, getModels: () => [network], getModel: () => ({ api: 'agy-runner', baseUrl: 'https://example.test' }) } as any;
 assert.equal(isCliProvider(runtime, 'example'), false);
 assert.equal(isCliModel(runtime.getModel()), true);
 assert.equal(isCliModel({ api: 'openai-completions', baseUrl: 'cli:custom' }), true);
 assert.equal(isCliModel(network), false);
 assert.equal(isCliProvider({ ...runtime, getModels: () => [{ api: 'agy-runner' }] }, 'example'), true);
});
