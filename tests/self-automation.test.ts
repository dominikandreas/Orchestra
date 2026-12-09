import {test,afterAll} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
const root=await mkdtemp(join(tmpdir(),'orchestra-self-auto-'));process.env.RELAY_DATA_DIR=join(root,'data');process.env.ORCHESTRA_DATA_DIR=process.env.RELAY_DATA_DIR;
const s=await import('../src/server/store.js'),g=await import('../src/server/git.js'),a=await import('../src/server/self-automation.js');
afterAll(async()=>{s.db.close();await rm(root,{recursive:true,force:true})});
let sequence=0;
async function fixture(){
 for(const r of s.all('repos'))s.put('repos',{id:r.id,self:false});s.del('system','selfDeploymentAutomation');
 const installation=join(root,'installation-'+(++sequence));await g.command('git',['init','-b','main',installation]);await g.git(installation,'config','user.name','Test');await g.git(installation,'config','user.email','test@localhost');
 await writeFile(join(installation,'file'),'base');await writeFile(join(installation,'.gitignore'),'cache/\n');await g.git(installation,'add','.');await g.git(installation,'commit','-m','base');
 const base=await g.git(installation,'rev-parse','HEAD');const repo=await g.importRepository(installation,'Orchestra','project');s.put('repos',{id:repo.id,self:true});const mirror=join(s.dataDir,'self-source');await rm(mirror,{recursive:true,force:true});await g.command('git',['clone',repo.path,mirror]);
 const owner=s.put('users',{role:'owner'});process.env.ORCHESTRA_INSTALLATION=installation;
 const merge=async(name='feature',file='file')=>{const wt=await g.createWorktree(repo,`${sequence}-${name}`,'main');await writeFile(join(wt,file),name);await g.git(wt,'add','.');await g.git(wt,'commit','-m',name);const old=await g.revision(repo,'main'),sha=await g.git(wt,'rev-parse','HEAD');await g.git(repo.path,'update-ref','refs/heads/main',sha,old);const change=s.put('changes',{repoId:repo.id,target:'main',status:'merged',mergedSha:sha});return {sha,change};};
 return {installation,mirror,repo,owner,merge,base};
}
test('post-merge automation synchronizes both sources, preserves unrelated files, deduplicates and waits for activation',async()=>{
 const f=await fixture();const historical=await f.merge('history');a.configureSelfAutomation(true,f.owner.id);const {sha,change}=await f.merge('new');
 await writeFile(join(f.installation,'models.json'),'local config');await mkdir(join(f.installation,'cache'));await writeFile(join(f.installation,'cache','keep'),'ignored');
 let builds=0;const deps={prepare:async(_sha:string,actor:string,origin:any)=>{builds++;assert.equal(actor,f.owner.id);return s.put('releases',{sha:_sha,status:'building',...origin});}};
 await Promise.all([a.pollSelfAutomation(deps),a.pollSelfAutomation(deps)]);await a.pollSelfAutomation(deps);
 const runs=a.selfAutomationState().runs.filter(r=>r.repoId===f.repo.id);assert.equal(runs.length,1);assert.equal(runs[0].changeId,change.id);assert.notEqual(runs[0].changeId,historical.change.id);assert.equal(builds,1);
 assert.equal(await g.git(f.installation,'rev-parse','HEAD'),sha);assert.equal(await g.git(f.mirror,'rev-parse','HEAD'),sha);assert.equal(await readFile(join(f.installation,'models.json'),'utf8'),'local config');assert.equal(await readFile(join(f.installation,'cache','keep'),'utf8'),'ignored');
 s.put('releases',{id:runs[0].releaseId,status:'ready'});await a.pollSelfAutomation(deps);assert.equal(s.get('selfDeploymentRuns',runs[0].id)?.status,'awaiting_approval');assert.equal(s.get('releases',runs[0].releaseId)?.status,'ready');
 a.configureSelfAutomation(false,f.owner.id);await f.merge('disabled');await a.pollSelfAutomation(deps);assert.equal(a.selfAutomationState().runs.filter(r=>r.repoId===f.repo.id).length,1);
});
test('dirty checkout blocks before either source moves and explicit retry succeeds',async()=>{
 const f=await fixture();a.configureSelfAutomation(true,f.owner.id);const {sha}=await f.merge();await writeFile(join(f.mirror,'file'),'local work');
 await a.pollSelfAutomation();const run=a.selfAutomationState().runs.find(r=>r.repoId===f.repo.id)!;assert.equal(run.status,'blocked');assert.equal(await g.git(f.installation,'rev-parse','HEAD'),f.base);assert.equal(await readFile(join(f.mirror,'file'),'utf8'),'local work');
 await writeFile(join(f.mirror,'file'),'base');a.retrySelfAutomation(run.id,f.owner.id);await a.pollSelfAutomation({prepare:async()=>s.put('releases',{sha,status:'ready'})});assert.equal(await g.git(f.installation,'rev-parse','HEAD'),sha);
});
test('untracked and ignored collisions cannot be overwritten; divergent history is preserved',async()=>{
 const f=await fixture();const {sha}=await f.merge('incoming','models.json');await writeFile(join(f.installation,'models.json'),'secret local config');await assert.rejects(()=>a.synchronizeMergedSources(f.repo,sha,f.installation),/overlap/);assert.equal(await readFile(join(f.installation,'models.json'),'utf8'),'secret local config');assert.equal(await g.git(f.mirror,'rev-parse','HEAD'),f.base);
 await rm(join(f.installation,'models.json'));await writeFile(join(f.installation,'other'),'local commit');await g.git(f.installation,'add','.');await g.git(f.installation,'commit','-m','local work');const local=await g.git(f.installation,'rev-parse','HEAD');await assert.rejects(()=>a.synchronizeMergedSources(f.repo,sha,f.installation));assert.equal(await g.git(f.installation,'rev-parse','HEAD'),local);
});
test('newer managed tips supersede old runs; revoked administrators block execution',async()=>{
 const f=await fixture();a.configureSelfAutomation(true,f.owner.id);await f.merge('first');await f.merge('second');s.put('users',{id:f.owner.id,disabled:true});await a.pollSelfAutomation();assert.ok(a.selfAutomationState().runs.filter(r=>r.repoId===f.repo.id).every(r=>r.status==='blocked'));assert.equal(await g.git(f.installation,'rev-parse','HEAD'),f.base);
 assert.throws(()=>a.configureSelfAutomation(true,s.put('users',{role:'viewer'}).id),/administrator/);
});
test('restart after source sync reuses an existing release for the same attempt',async()=>{
 const f=await fixture();a.configureSelfAutomation(true,f.owner.id);const {sha}=await f.merge();let builds=0;await a.pollSelfAutomation({prepare:async(_sha,_actor,origin)=>{builds++;return s.put('releases',{status:'ready',sha,...origin})}});const run=a.selfAutomationState().runs.find(r=>r.repoId===f.repo.id)!;s.put('selfDeploymentRuns',{id:run.id,status:'syncing',releaseId:null});await a.pollSelfAutomation({prepare:async()=>{throw Error('Duplicate build')}});assert.equal(builds,1);assert.equal(s.get('selfDeploymentRuns',run.id)?.releaseId,run.releaseId);
});

test('installation symlink to the running checkout blocks synchronization',async()=>{
 const f=await fixture();a.configureSelfAutomation(true,f.owner.id);await f.merge();const alias=join(root,'live-alias');await symlink(process.cwd(),alias);s.put('system',{id:'selfDeploymentAutomation',installation:alias});
 await a.pollSelfAutomation({sync:async()=>{throw Error('Unsafe sync attempted')}});const run=a.selfAutomationState().runs.find(r=>r.repoId===f.repo.id)!;assert.equal(run.status,'blocked');assert.match(run.error,/prepared release/);
});
test('ignored directory collisions preserve local content',async()=>{
 const f=await fixture();const {sha}=await f.merge('incoming','cache');await mkdir(join(f.installation,'cache'));await writeFile(join(f.installation,'cache','keep'),'local');await assert.rejects(()=>a.synchronizeMergedSources(f.repo,sha,f.installation),/overlap/);assert.equal(await readFile(join(f.installation,'cache','keep'),'utf8'),'local');assert.equal(await g.git(f.mirror,'rev-parse','HEAD'),f.base);
});
test('older merged revisions are superseded and disabled automation still observes releases',async()=>{
 const f=await fixture();a.configureSelfAutomation(true,f.owner.id);const old=await f.merge('old');const latest=await f.merge('latest');await a.pollSelfAutomation({prepare:async(sha,_actor,origin)=>s.put('releases',{sha,status:'ready',...origin})});
 const runs=a.selfAutomationState().runs.filter(r=>r.repoId===f.repo.id);assert.equal(runs.find(r=>r.changeId===old.change.id)?.status,'superseded');const run=runs.find(r=>r.changeId===latest.change.id)!;a.configureSelfAutomation(false,f.owner.id);await a.pollSelfAutomation();assert.equal(s.get('selfDeploymentRuns',run.id)?.status,'awaiting_approval');assert.equal(await g.git(f.installation,'rev-parse','HEAD'),latest.sha);
});

test('pollSelfAutomation avoids SQLite churn while awaiting_approval and observes superseded releases', async () => {
 const f = await fixture();
 a.configureSelfAutomation(true, f.owner.id);
 await f.merge('steady');
 await a.pollSelfAutomation({
  prepare: async (sha, _actor, origin) => s.put('releases', { sha, status: 'ready', ...origin })
 });
 const run = a.selfAutomationState().runs.find((r) => r.repoId === f.repo.id)!;
 await a.pollSelfAutomation();
 assert.equal(s.get('selfDeploymentRuns', run.id)?.status, 'awaiting_approval');
 const revBefore = s.storeRevision();
 const updatedBefore = s.get('selfDeploymentRuns', run.id)!.updated;
 for (let i = 0; i < 5; i++) await a.pollSelfAutomation();
 assert.equal(s.storeRevision(), revBefore);
 assert.equal(s.get('selfDeploymentRuns', run.id)!.updated, updatedBefore);

 s.put('releases', { id: run.releaseId, status: 'superseded' });
 await a.pollSelfAutomation();
 assert.equal(s.get('selfDeploymentRuns', run.id)?.status, 'superseded');
 const revSuperseded = s.storeRevision();
 await a.pollSelfAutomation();
 assert.equal(s.storeRevision(), revSuperseded);
});

test('synchronizeMergedSources handles git ls-files and diff output larger than 64 KiB', async () => {
 const f = await fixture();
 const wt = await g.createWorktree(f.repo, 'large-sync', 'main');
 await mkdir(join(wt, 'bulk'), { recursive: true });
 for (let i = 0; i < 1500; i++) {
  const name = `long-checkout-entry-padding-to-exceed-64kib-stdout-${String(i).padStart(4, '0')}.txt`;
  await writeFile(join(wt, 'bulk', name), 'x');
 }
 await g.git(wt, 'add', '.');
 await g.git(wt, 'commit', '-m', 'large tree');
 const old = await g.revision(f.repo, 'main');
 const sha = await g.git(wt, 'rev-parse', 'HEAD');
 await g.git(f.repo.path, 'update-ref', 'refs/heads/main', sha, old);
 await a.synchronizeMergedSources(f.repo, sha, f.installation);
 assert.equal(await g.git(f.installation, 'rev-parse', 'HEAD'), sha);
 assert.equal(await g.git(f.mirror, 'rev-parse', 'HEAD'), sha);
});
