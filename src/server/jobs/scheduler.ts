import { currentConnectionJob } from '../external.js';
import { all, get, put, event, admin, canOperate, type Row } from '../store.js';
import { syncDeployments } from '../deployments.js';
import { advanceChangePipelines } from '../change-pipeline.js';
import { processWatches, notifyWatchMonitor } from '../agent-jobs.js';
import { buildRestartContinuationPrompt, claimRestartCandidates } from '../agent-context.js';
import { usable } from '../providers.js';
import { stopSandbox } from '../docker.js';
import { active, runs } from './runtime.js';
import { runJob } from './execute.js';
import { scanAutomation, watchAutomationLifecycle } from './automation.js';
let shuttingDown=false;
let queueTimer:ReturnType<typeof setInterval>|undefined;
let automationTimer:ReturnType<typeof setInterval>|undefined;
let deploymentTimer:ReturnType<typeof setInterval>|undefined;
let polling=false;
export function recoverJobs(){
 shuttingDown=false;
 for(const j of all('jobs').filter(j=>j.status==='running')){
  put('jobs',{id:j.id,status:'interrupted',error:'Service restarted. Continuing automatically.',interruptedByRestart:true,restartPending:true});
  for(const action of all('adminActions').filter(a=>a.jobId===j.id&&a.status==='awaiting_approval'))
   put('adminActions',{id:action.id,status:'rejected',error:'Owning task was interrupted by service restart',decided:new Date().toISOString()});
 }
}
export function resumeInterruptedJobs(){
 if(shuttingDown)return [];
 const candidates=claimRestartCandidates({
  kind:'jobs',
  groupKey:'id',
  sortOrder:'asc',
  depthExceededError:'Service restarted repeatedly; resume manually to continue.'
 });
 const resumed:Row[]=[];
 for(const claimed of candidates){
  const repo=get('repos',claimed.repoId);
  const user=get('users',claimed.authorId);
  if(!repo||!user||user.disabled||!canOperate(user,repo.projectId)){
   put('jobs',{id:claimed.id,error:'Service restarted; automatic continuation skipped because job owner access is unavailable.'});
   continue;
  }
  if(claimed.deploymentId){
   if(!admin(user)||!currentConnectionJob(claimed)){
    put('jobs',{id:claimed.id,error:'Service restarted; automatic continuation skipped because deployment onboarding job is no longer current.'});
    continue;
   }
  }
  if(claimed.changeId){
   const change=get('changes',claimed.changeId);
   if(!change||change.status!=='open'){
    put('jobs',{id:claimed.id,error:'Service restarted; automatic continuation skipped because change request is no longer open.'});
    continue;
   }
  }
  if(claimed.pipelineId){
   const pipeline=get('changePipelines',claimed.pipelineId);
   if(claimed.workerRouting&&(!pipeline||pipeline.runId!==claimed.pipelineRunId)){
    put('jobs',{id:claimed.id,error:'Service restarted; Auto task no longer belongs to the current pipeline run.'});
    continue;
   }
   if(pipeline){
    if(pipeline.status==='stopped'||pipeline.currentJobId!==claimed.id){
     put('jobs',{id:claimed.id,error:'Service restarted; pipeline is no longer waiting on this task.'});
     continue;
    }
    if(pipeline.status==='paused'&&typeof pipeline.reason==='string'&&pipeline.reason.startsWith('Task interrupted:')){
     const prunedEvidence=Array.isArray(pipeline.evidence)
      ?pipeline.evidence.filter((ev:any,idx:number)=>!(idx===pipeline.evidence.length-1&&ev?.jobId===claimed.id&&ev?.status==='interrupted'))
      :pipeline.evidence;
     put('changePipelines',{id:pipeline.id,status:'running',reason:null,evidence:prunedEvidence});
    }else if(pipeline.status!=='running'){
     put('jobs',{id:claimed.id,error:`Service restarted; linked pipeline is ${pipeline.status}.`});
     continue;
    }
   }
  }
  const targetConnId=claimed.workerRouting?undefined:claimed.connectionId||repo.connectionId;
  const conn=targetConnId?usable(targetConnId,user.id,repo.projectId):undefined;
  if(!claimed.workerRouting&&claimed.kind!=='test'&&!conn){
   put('jobs',{id:claimed.id,status:'blocked',error:'Service restarted; no connected model provider is available to continue.'});
   continue;
  }
  const isDecisionResume=claimed.resumePhase==='decision'&&claimed.kind!=='test';
  const nextResumePrompt=claimed.kind==='test'||isDecisionResume
   ?null
   :claimed.promptPersisted
    ?buildRestartContinuationPrompt({kind:'job'})
    :(claimed.resumePrompt??null);
  const updated=put('jobs',{
   id:claimed.id,
   status:'queued',
   error:null,
   restartPending:false,
   restartDepth:(claimed.restartDepth||0)+1,
   ...(!claimed.workerRouting?{connectionId:targetConnId,provider:conn?.provider||claimed.provider,model:claimed.model||repo.model,thinkingLevel:claimed.thinkingLevel||repo.thinkingLevel||'off'}:{}),
   resumePhase:isDecisionResume?'decision':null,
   resumePrompt:nextResumePrompt
  });
  event(claimed.id,'status','queued');
  event(claimed.id,'notice','Automatically continuing task after service restart.');
  resumed.push(updated);
 }
 return resumed;
}
const READ_ONLY_JOB_KINDS=new Set(['review','test']);
export function isReadOnlyJob(job:Row):boolean{
 return !job.deploymentId&&typeof job.kind==='string'&&READ_ONLY_JOB_KINDS.has(job.kind);
}
export function shouldRunPostJobTests(job:Row):boolean{
 return !job.pipelineId&&!job.deploymentId&&job.kind!=='review'&&job.kind!=='test';
}
export function maxMutatingPerRepo():number{
 const override=Number(process.env.ORCHESTRA_MAX_MUTATING_PER_REPO??process.env.RELAY_MAX_MUTATING_PER_REPO);
 if(override)return Math.max(1,override);
 return Math.max(1,Number(process.env.ORCHESTRA_MAX_CONCURRENT_JOBS)||4);
}
export function maxConcurrentTests():number{
 return Math.max(1,Number(process.env.ORCHESTRA_MAX_CONCURRENT_TESTS??process.env.RELAY_MAX_CONCURRENT_TESTS)||2);
}
export interface QueueCaps{
 maxMutatingPerRepo?:number;
 maxConcurrentTests?:number;
}
export function selectQueuedJobsToStart(
 activeJobs:Row[],
 queuedJobs:Row[],
 maxConcurrent=Math.max(1,Number(process.env.ORCHESTRA_MAX_CONCURRENT_JOBS)||4),
 caps:QueueCaps={}
):Row[]{
 const perRepoCap=caps.maxMutatingPerRepo??maxMutatingPerRepo();
 const testCap=caps.maxConcurrentTests??maxConcurrentTests();
 const runningMutatingPerRepo=new Map<string,number>();
 const runningMutatingChanges=new Set<string>();
 const runningReadOnlyChanges=new Set<string>();
 let runningTests=0;
 for(const activeJob of activeJobs){
  if(activeJob.kind==='test')runningTests++;
  if(!isReadOnlyJob(activeJob)){
   if(activeJob.repoId)runningMutatingPerRepo.set(activeJob.repoId,(runningMutatingPerRepo.get(activeJob.repoId)??0)+1);
   if(activeJob.changeId)runningMutatingChanges.add(activeJob.changeId);
  }else if(activeJob.changeId){
   runningReadOnlyChanges.add(activeJob.changeId);
  }
 }
 const activeIds=new Set(activeJobs.map(j=>j.id));
 const chosen:Row[]=[];
 let totalActive=activeJobs.length;
 const sorted=[...queuedJobs].sort((a,b)=>String(a.created||'').localeCompare(String(b.created||'')));
 for(const j of sorted){
  if(activeIds.has(j.id))continue;
  if(totalActive>=maxConcurrent)break;
  if(isReadOnlyJob(j)){
   if(j.changeId&&runningMutatingChanges.has(j.changeId))continue;
   if(j.kind==='test'&&runningTests>=testCap)continue;
   if(j.changeId)runningReadOnlyChanges.add(j.changeId);
   if(j.kind==='test')runningTests++;
  }else{
   if(j.changeId&&(runningMutatingChanges.has(j.changeId)||runningReadOnlyChanges.has(j.changeId)))continue;
   if(j.repoId&&(runningMutatingPerRepo.get(j.repoId)??0)>=perRepoCap)continue;
   if(j.repoId)runningMutatingPerRepo.set(j.repoId,(runningMutatingPerRepo.get(j.repoId)??0)+1);
   if(j.changeId)runningMutatingChanges.add(j.changeId);
  }
  chosen.push(j);
  activeIds.add(j.id);
  totalActive++;
 }
 return chosen;
}
let stopLifecycle: (()=>void) | undefined;
export function startQueue(){
 stopLifecycle?.();
 stopLifecycle=watchAutomationLifecycle();
 recoverJobs();
 resumeInterruptedJobs();
 if(queueTimer)clearInterval(queueTimer);
 if(automationTimer)clearInterval(automationTimer);
 if(deploymentTimer)clearInterval(deploymentTimer);
 queueTimer=setInterval(()=>{if(shuttingDown||polling)return;polling=true;try{advanceChangePipelines();void processWatches().catch(()=>{});const activeJobs=[...active.keys()].map(id=>get('jobs',id)).filter((j):j is Row=>Boolean(j));const queuedJobs=all('jobs').filter(j=>j.status==='queued');for(const j of selectQueuedJobsToStart(activeJobs,queuedJobs))void runJob(j);}finally{polling=false}},1000);
 queueTimer.unref();
 automationTimer=setInterval(()=>{if(!shuttingDown)void scanAutomation().catch(e=>put('system',{id:'automation',error:String(e)}))},30000);
 automationTimer.unref();
 deploymentTimer=setInterval(()=>{if(!shuttingDown)void syncDeployments().catch(()=>{})},20000);
 deploymentTimer.unref();
 notifyWatchMonitor();
}
export async function shutdownJobs(){
 shuttingDown=true;
 stopLifecycle?.();
 if(queueTimer){clearInterval(queueTimer);queueTimer=undefined;}
 if(automationTimer){clearInterval(automationTimer);automationTimer=undefined;}
 if(deploymentTimer){clearInterval(deploymentTimer);deploymentTimer=undefined;}
 const pending=[...runs.values()];
 const sandboxStops:Promise<unknown>[]=[];
 const now=new Date().toISOString();
 for(const [id,child] of [...active]){
  put('jobs',{id,status:'interrupted',error:'Service stopped. Continuing automatically on restart.',interruptedByRestart:true,restartPending:true});
  for(const action of all('adminActions').filter(a=>a.jobId===id&&a.status==='awaiting_approval'))
   put('adminActions',{id:action.id,status:'rejected',error:'Owning task was interrupted',decided:now});
  child?.kill('SIGTERM');
  sandboxStops.push(stopSandbox(`relay-job-${id}`).catch(()=>{}),stopSandbox(`relay-test-${id}`).catch(()=>{}));
 }
 await Promise.allSettled([...pending,...sandboxStops]);
}
