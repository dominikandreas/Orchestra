import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
const root=await mkdtemp(join(tmpdir(),'orchestra-self-release-'));process.env.RELAY_DATA_DIR=join(root,'data');
const s=await import('../src/server/store.js'),g=await import('../src/server/git.js'),self=await import('../src/server/self.js');
after(async()=>{s.db.close();await rm(root,{recursive:true,force:true})});
test('activation rejects missing SHA evidence, changed source, and non-admins',async()=>{
 const path=join(root,'release');await g.command('git',['init','-b','main',path]);await g.git(path,'config','user.name','Test');await g.git(path,'config','user.email','test@localhost');await writeFile(join(path,'file'),'base');await g.git(path,'add','.');await g.git(path,'commit','-m','base');
 const sha=await g.git(path,'rev-parse','HEAD'),owner=s.put('users',{role:'owner'}),viewer=s.put('users',{role:'viewer'}),d=s.put('releases',{path,sha,status:'ready'});
 await assert.rejects(()=>self.activateDeployment(d.id,owner.id),/evidence/);s.put('releases',{id:d.id,evidenceSha:sha});
 await assert.rejects(()=>self.activateDeployment(d.id,viewer.id),/administrator/);
 await writeFile(join(path,'file'),'changed');await assert.rejects(()=>self.activateDeployment(d.id,owner.id),/source changed/);
 await writeFile(join(path,'file'),'base');await mkdir(join(path,'dist'));await writeFile(join(path,'dist','index.html'),'built');s.put('releases',{id:d.id,artifactDigest:await self.releaseFingerprint(path)});await writeFile(join(path,'dist','index.html'),'tampered');await assert.rejects(()=>self.activateDeployment(d.id,owner.id),/artifacts changed/);
 assert.equal(s.get('releases',d.id)?.status,'ready');
});
test('git helpers isolate inherited repository environment',async()=>{
 const prior=process.env.GIT_DIR;process.env.GIT_DIR='/missing-host-git-dir';try{const result=await g.command('git',['--version']);assert.match(result,/git version/);await assert.rejects(()=>g.git(root,'rev-parse','HEAD'),e=>!String(e).includes('/missing-host-git-dir'));}finally{if(prior===undefined)delete process.env.GIT_DIR;else process.env.GIT_DIR=prior;}
});
