import {realpath} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {all,get,put,admin,audit,hash,dataDir,type Row} from './store.js';
import {locked,revision} from './git.js';
import {checkoutGit} from './external-checkout.js';
import {prepareMainRelease} from './self.js';
const key='selfDeploymentAutomation';
function administrator(id:string){const u=get('users',id);if(!u||u.disabled||!admin(u))throw Error('Active administrator required');return u;}
export function selfAutomationState(){return {settings:get('system',key)||{enabled:false},runs:all('selfDeploymentRuns').sort((a,b)=>b.created.localeCompare(a.created))};}
export function configureSelfAutomation(enabled:boolean,actor:string){
 administrator(actor);const repo=all('repos').find(r=>r.self);if(!repo)throw Error('Register Orchestra first');const old=get('system',key);
 const installation=process.env.ORCHESTRA_INSTALLATION||all('sourceSyncs').at(-1)?.installation||resolve('.');
 const settings=put('system',{id:key,enabled,actor,installation:old?.installation||installation,baseline:old?.baseline||all('changes').filter(c=>c.repoId===repo.id&&c.status==='merged').map(c=>c.id)});
 audit(actor,enabled?'self.automation.enable':'self.automation.disable',repo.id);return settings;
}
async function preflight(path:string,branch:string,sha:string){
 if(await realpath(await checkoutGit(path,['rev-parse','--show-toplevel']))!==await realpath(path))throw Error('Expected checkout root: '+path);
 if(await checkoutGit(path,['branch','--show-current'])!==branch)throw Error('Checkout is not on '+branch+': '+path);
 const flags=await checkoutGit(path,['ls-files','-v','-z']);if(flags.split('\0').some(x=>/^[a-zS] /.test(x)))throw Error('Checkout hides tracked changes: '+path);
 if(await checkoutGit(path,['status','--porcelain','--untracked-files=no','--ignore-submodules=none']))throw Error('Tracked local changes must be preserved and reconciled: '+path);
 await checkoutGit(path,['merge-base','--is-ancestor','HEAD',sha]);
 const changed=(await checkoutGit(path,['diff','--name-only','-z','HEAD',sha])).split('\0').filter(Boolean);
 const files=(await checkoutGit(path,['ls-files','--others','--exclude-standard','--directory','-z'])+'\0'+await checkoutGit(path,['ls-files','--others','--ignored','--exclude-standard','--directory','-z'])).split('\0').filter(Boolean).map(x=>x.replace(/\/$/,''));
 if(files.some(f=>changed.some(c=>c===f||c.startsWith(f+'/')||f.startsWith(c+'/'))))throw Error('Incoming changes overlap local untracked/ignored files: '+path);
 return checkoutGit(path,['rev-parse','HEAD']);
}
/** Checks both destinations before moving either; retry after a partial FF is idempotent. */
export async function synchronizeMergedSources(repo:Row,sha:string,installation:string,authorize:()=>void=()=>{}){
 return locked(repo.id,async()=>{
  authorize();if(await revision(repo,repo.base)!==sha)throw Error('Managed main changed; do not synchronize an older revision');
  const paths=[installation,join(dataDir,'self-source')];
  const before:Record<string,string>={};
  for(const path of paths){await checkoutGit(path,['fetch','--no-tags','--no-recurse-submodules','--',repo.path,sha]);before[path]=await preflight(path,repo.base,sha);}
  for(const path of paths){authorize();if(await revision(repo,repo.base)!==sha)throw Error('Managed main changed during synchronization');if(await preflight(path,repo.base,sha)!==before[path])throw Error('Checkout changed during synchronization: '+path);await checkoutGit(path,['merge','--ff-only','--no-edit','--no-overwrite-ignore',sha]);if(await checkoutGit(path,['rev-parse','HEAD'])!==sha)throw Error('Checkout changed during synchronization: '+path);}
  return put('sourceSyncs',{installation,sha,before,status:'completed',direction:'managed-to-sources'});
 });
}
export function retrySelfAutomation(id:string,actor:string){administrator(actor);const run=get('selfDeploymentRuns',id);if(!run||run.status!=='blocked')throw Error('Only blocked automation runs can be retried');audit(actor,'self.automation.retry',id);return put('selfDeploymentRuns',{id,status:'queued',error:null,attempt:(run.attempt||1)+1,releaseId:null});}
let busy=false;
type Dependencies={sync?:typeof synchronizeMergedSources,prepare?:typeof prepareMainRelease};
export async function pollSelfAutomation(deps:Dependencies={}){
 if(busy)return;busy=true;
 try{
  const config=get('system',key);if(!config)return;const repo=all('repos').find(r=>r.self);if(!repo)return;
  const authorize=()=>{administrator(config.actor);const latest=get('system',key);if(!latest?.enabled||latest.actor!==config.actor)throw Error('Automation disabled or administrator changed');};
  for(const c of (config.enabled?all('changes'):[]).filter(c=>c.repoId===repo.id&&c.status==='merged'&&c.target===repo.base&&!(config.baseline||[]).includes(c.id))){const id=hash(JSON.stringify([c.id,c.mergedSha]));if(!get('selfDeploymentRuns',id))put('selfDeploymentRuns',{id,changeId:c.id,repoId:repo.id,sha:c.mergedSha,status:'queued',attempt:1});}
  for(let run of all('selfDeploymentRuns').filter(r=>r.repoId===repo.id)){
   if(['building','awaiting_approval'].includes(run.status)){
    const d=get('releases',run.releaseId);
    if(d?.status==='ready'){
     if(run.status!=='awaiting_approval')put('selfDeploymentRuns',{id:run.id,status:'awaiting_approval'});
    }else if(d?.status==='active'){
     if(run.status!=='active')put('selfDeploymentRuns',{id:run.id,status:'active'});
    }else if(d?.status==='superseded'){
     if(run.status!=='superseded')put('selfDeploymentRuns',{id:run.id,status:'superseded'});
    }else if(!d||d.status==='failed'){
     const error=d?.error||'Release missing';
     if(run.status!=='blocked'||run.error!==error)put('selfDeploymentRuns',{id:run.id,status:'blocked',error});
    }
    continue;
   }
   if(!config.enabled||!['queued','syncing'].includes(run.status))continue;
   try{
    authorize();if(await revision(repo,repo.base)!==run.sha){put('selfDeploymentRuns',{id:run.id,status:'superseded',error:'Managed main has a newer revision; no checkout was rolled back.'});continue;}
    if(all('jobs').some(j=>['queued','running'].includes(j.status))||all('releases').some(d=>d.status==='building'))continue;
    if(await realpath(config.installation)===await realpath(process.cwd()))throw Error('Run Orchestra from a prepared release before automatically updating installation sources');
    if(run.status!=='syncing')put('selfDeploymentRuns',{id:run.id,status:'syncing'});
    const sync=await (deps.sync||synchronizeMergedSources)(repo,run.sha,config.installation,authorize);authorize();
    // The release records its origin before any await, so restart cannot duplicate a build.
    const previous=all('releases').find(d=>d.automationRunId===run.id&&d.automationAttempt===(run.attempt||1));
    const release=previous||await (deps.prepare||prepareMainRelease)(run.sha,config.actor,{automationRunId:run.id,automationAttempt:run.attempt||1});
    put('selfDeploymentRuns',{id:run.id,status:'building',releaseId:release.id,syncId:sync.id,error:null});
   }catch(e){put('selfDeploymentRuns',{id:run.id,status:'blocked',error:String(e)});}
  }
 }finally{busy=false;}
}
export function startSelfAutomation(){void pollSelfAutomation().catch(()=>{});const timer=setInterval(()=>void pollSelfAutomation().catch(()=>{}),5000);timer.unref();return ()=>clearInterval(timer);}
