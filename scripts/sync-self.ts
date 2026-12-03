import '../src/server/exclusive-writer.js';
// Exports committed installation history only. Never activates a deployment.
import {resolve,join} from 'node:path';
import {git,locked} from '../src/server/git.js';
import {all,put,dataDir} from '../src/server/store.js';
const installation=resolve(new URL('..',import.meta.url).pathname),mirror=join(dataDir,'self-source');
const repo=all('repos').find(r=>r.self);if(!repo)throw Error('Register the self repository first');
const sha=await git(installation,'rev-parse','HEAD');
const managed=await git(repo.path,'rev-parse',repo.base),mirrorSha=await git(mirror,'rev-parse','HEAD');
const local=await git(installation,'status','--porcelain'),mirrorDirty=await git(mirror,'status','--porcelain');
console.log(JSON.stringify({installation:{sha,status:local},managed:{sha:managed},mirror:{sha:mirrorSha,status:mirrorDirty},activation:'unchanged'},null,2));
if(process.argv.includes('--apply'))await locked(repo.id,async()=>{
 if(await git(installation,'diff','HEAD','--name-only'))throw Error('Commit tracked installation changes first. Untracked files remain local and are never exported.');
 if(mirrorDirty)throw Error('Mirror has local changes; reconcile manually');
 if(await git(mirror,'branch','--show-current')!==repo.base)throw Error('Mirror is not on the managed base branch');
 await git(repo.path,'fetch','--no-tags',installation,sha);
 await git(repo.path,'merge-base','--is-ancestor',managed,sha);
 await git(mirror,'fetch','--no-tags',installation,sha);
 await git(mirror,'merge-base','--is-ancestor',mirrorSha,sha);
 if(await git(installation,'rev-parse','HEAD')!==sha||await git(installation,'diff','HEAD','--name-only'))throw Error('Installation changed during synchronization');
 if(await git(mirror,'rev-parse','HEAD')!==mirrorSha||await git(mirror,'status','--porcelain'))throw Error('Mirror changed during synchronization');
 await git(mirror,'merge','--ff-only',sha);
 await git(repo.path,'update-ref',`refs/heads/${repo.base}`,sha,managed);
 put('sourceSyncs',{installation,sha,previousManaged:managed,previousMirror:mirrorSha,status:'completed'});
 put('repos',{id:repo.id,diverged:[],lastSync:new Date().toISOString()});
 console.log('Synchronized committed sources at '+sha+'. No deployment was activated.');
});
