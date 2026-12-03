import { fork,type ChildProcess } from 'node:child_process';
import { grantJobCapability, revokeJobCapability } from './owner-caps.js';
import { ownerSocketPath } from './owner-client.js';
import { ensureCliToken, startOwnerIpc } from './owner-ipc.js';

// The owner process serves job-worker mutations over IPC. The server starts it
// in index.ts; standalone runJob callers (tests, scripts) lazily start it here
// so forked read-only workers always have a live owner to talk to. If another
// owner already serves this directory, its socket is used as-is.
let localOwnerIpcDir: string | undefined;
async function ensureOwnerIpc(): Promise<void> {
  if (localOwnerIpcDir === dataDir) return;
  try {
    const handle = await startOwnerIpc(ownerSocketPath(dataDir), ensureCliToken(dataDir));
    void handle;
  } catch {
    // Another owner (the running server) already serves this directory.
  }
  localOwnerIpcDir = dataDir;
}
import { requireExternalAdmin } from './external.js';
import { httpError } from './http-error.js';
import { randomUUID } from 'node:crypto';
import { existsSync, constants, openSync, closeSync, fstatSync, lstatSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { mkdtemp,mkdir,rm,stat,cp,copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,dirname,basename,isAbsolute } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { all,get,put,event,admin,canOperate,canProject,copyEvents,redact,dataDir,type Row } from './store.js';
import { createWorktree,worktreeBranchName,git,locked,createChange,refreshChange,mergeChange,revision,syncRepository,emitBranchUpdated } from './git.js';
import { syncDeployments } from './deployments.js';
import { advanceChangePipelines } from './change-pipeline.js';
import { processWatches,notifyWatchMonitor } from './agent-jobs.js';
import { gitOutput,GitCommandError } from './git-process.js';
import { BASE_DIFF_ARGS,capUtf8,formatNewFileDiff,hiddenDiffReason,parseDiffHunks,MAX_DIFF_FILE_BYTES,MAX_DIFF_PATCH_BYTES,type DiffOptions,type DiffFile,type DiffHunk } from './structured-diff.js';
import { buildJobContext,buildRestartContinuationPrompt,claimRestartCandidates,DEFAULT_CHECK_LOG_TAIL,truncateText } from './agent-context.js';
import { usable } from './providers.js';
import { jobActionRequiresAdmin } from './job-action-policy.js';
import { startSandbox,stopSandbox,dockerExec } from './docker.js';
const active=new Map<string,ChildProcess|null>();
const runs=new Map<string,Promise<void>>();
let shuttingDown=false;
let queueTimer:ReturnType<typeof setInterval>|undefined;
let automationTimer:ReturnType<typeof setInterval>|undefined;
let deploymentTimer:ReturnType<typeof setInterval>|undefined;
const jobStopped=(id:string)=>['cancelled','interrupted'].includes(get('jobs',id)?.status);
const levels=['approve','prepare','auto'];
export function visibleAgent(user:Row,agentId:string,projectId:string){const a=get('agents',agentId);if(!a||(a.projectId&&(a.projectId!==projectId||!canProject(user,a.projectId))))throw Object.assign(new Error('Agent is not available for this project'), {statusCode:400});return a;}
export function enqueue(input:any,user:Row){
  if(input.kind==='deployment_connection')requireExternalAdmin(user);
  const r=get('repos',input.repoId);
  if(!r)throw httpError(404,'Repository not found');
  if(!canOperate(user,r.projectId))throw httpError(403,'Repository access denied');
  const c=input.changeId?get('changes',input.changeId):undefined;
  if(input.changeId&&(!c||c.repoId!==r.id||c.status!=='open'))throw Error('Invalid change request');
  // Precedence: explicit input, then agent definition, then repository defaults.
  const agent=input.agentId?visibleAgent(user,input.agentId,r.projectId):undefined;
  const agentPrompt=agent?.systemPrompt||agent?.instructions;
  const agentContext=agentPrompt?`Agent "${agent.name}" system prompt:\n${agentPrompt}\n\n`:'';
  const kind=input.kind||agent?.kind||'implement';
  const mode=levels[Math.min(levels.indexOf(input.autonomy||agent?.autonomy||r.autonomy||'prepare'),levels.indexOf(r.autonomy||'prepare'))]||'approve';
  const connectionId=input.connectionId||agent?.connectionId||r.connectionId;
  const connection=usable(connectionId,user.id,r.projectId);
  const status=mode==='approve'&&!['review','test'].includes(kind)?'awaiting_approval':kind!=='test'&&!connection?'blocked':'queued';
  
  const defaultPrompts: Record<string, string> = {
    review: c
      ? 'Independently review this change for correctness, regressions, and test coverage. Inspect the diff and record an honest verdict. Approve only when ready to merge.'
      : 'Independently review this repository for correctness, bugs, and test coverage.',
    test: 'Run repository tests and verify all checks pass.',
    address: 'Address review comments and feedback on this change request.',
    conflict: 'Resolve merge conflicts between the target branch and source branch.',
    coverage: 'Analyze test coverage and add tests for uncovered code paths.',
    improve: 'Review the codebase and improve code quality, performance, and structure.',
  };
  const defaultTitles: Record<string, string> = {
    review: c ? `Review: ${c.title}` : 'Code review',
    test: c ? `Test: ${c.title}` : 'Run tests',
    address: c ? `Address feedback: ${c.title}` : 'Address feedback',
    conflict: c ? `Resolve conflicts: ${c.title}` : 'Resolve conflicts',
    coverage: c ? `Test coverage: ${c.title}` : 'Improve coverage',
    improve: 'Improve code quality',
    implement: 'Task',
  };

  let promptText=(input.prompt||'').trim();
  if(input.attachments?.length){
    for(const att of input.attachments){
      promptText+=`\n\n--- Attachment: ${att.name} ---\n${att.data}`;
    }
  }
  if(!promptText){
    if(defaultPrompts[kind]){
      promptText=defaultPrompts[kind];
    }else if(!input.attachments?.length&&!input.images?.length&&!agentPrompt){
      throw Object.assign(new Error('Prompt is required'), {statusCode:400});
    }
  }

  const jobTitle=input.title?.trim()||(input.prompt?.trim()?input.prompt.trim().slice(0,90):undefined)||defaultTitles[kind]||'Task';

  const job=put('jobs',{
    repoId:r.id,
    projectId:r.projectId,
    changeId:c?.id,
    agentId:agent?.id,
    authorId:user.id,
    kind,
    title:jobTitle,
    prompt:promptText,
    context:input.context||(agentContext?agentContext.trimEnd():undefined),
    images:input.images,
    attachments:input.attachments,
    targetBranch:input.targetBranch,
    sourceBranch:input.sourceBranch,
    connectionId,
    provider:connection?.provider,
    model:input.model||agent?.model||r.model,
    thinkingLevel:input.thinkingLevel||agent?.thinkingLevel||r.thinkingLevel||'off',
    tools:input.tools||agent?.tools,
    mcpServers:input.mcpServers||agent?.mcpServers,
    status,
    autonomy:mode,
    workflowId:input.workflowId,
    workspaceSessionId:input.workspaceSessionId,
    workspaceTurnId:input.workspaceTurnId,
    parentJobId:input.parentJobId,
    projectThreadId:input.projectThreadId,
    parentProjectThreadId:input.parentProjectThreadId,
    parentThreadId:input.parentThreadId,
    parentRunId:input.parentRunId,
    projectRunId:input.projectRunId,
    reviewAfter:input.reviewAfter===true,
    attempt:input.attempt||1,
    error:status==='blocked'?'Connect a model provider and select it in repository settings.':undefined
  });
  event(job.id,'status',status);
  event(job.id,'user',{text:input.prompt?.trim()||promptText,images:input.images,attachments:input.attachments,mode:'prompt'});
  return job;
}
export function signalJob(id:string,type:string,text?:string,images?:any[],attachments?:any[]){
  const j=get('jobs',id);
  if(!j)throw Error('Job not found');
  if(type==='cancel'){
    if(['completed','failed','cancelled'].includes(j.status))throw Object.assign(Error('Job is already finished'), { statusCode: 400 });
    put('jobs',{id,status:'cancelled'});
    for(const action of all('adminActions').filter(a=>a.jobId===id&&a.status==='awaiting_approval'))put('adminActions',{id:action.id,status:'rejected',error:'Owning task was cancelled',decided:new Date().toISOString()});
    active.get(id)?.send({type});
    void stopSandbox(`relay-job-${id}`);
    void stopSandbox(`relay-test-${id}`);
  }else if(active.get(id)){
    if(!text?.trim()&&!images?.length&&!attachments?.length)throw Error('Message text or attachment is required');
    let fullText=text||'';
    if(attachments?.length){
      for(const att of attachments){
        fullText+=`\n\n--- Attachment: ${att.name} ---\n${att.data}`;
      }
    }
    active.get(id)!.send({type,text:fullText,images});
    event(id,'user',{text,images,attachments,mode:type});
  }else throw Error('Job is not running');
}
export function updateJobSettings(id:string,thinkingLevel?:string){
  if(active.get(id)&&thinkingLevel){
    active.get(id)!.send({type:'update_settings',thinkingLevel});
  }
}
// Per-job signal serialization (approved decision 3): authorize AND deliver under
// the same per-job lock with a fresh re-read at delivery time, so a concurrent
// role, author, agent/tools, project or revocation change cannot invalidate the
// authorization between check and send. A second owner process is impossible
// (owner lock fails closed), so this in-process chain is the single authority.
const signalLocks=new Map<string,Promise<unknown>>();
export function withJobSignalLock<T>(id:string,fn:()=>T|Promise<T>):Promise<T>{
  const prev=signalLocks.get(id)??Promise.resolve();
  const tracked=(async()=>{await prev.catch(()=>{});return await fn();})();
  const tail=tracked.catch(()=>{});
  signalLocks.set(id,tail);
  void tail.finally(()=>{if(signalLocks.get(id)===tail)signalLocks.delete(id);});
  return tracked;
}
function freshSignalAuthority(jobId:string,actorId:string,deviceId:string){
  const j=get('jobs',jobId);
  if(!j)throw Object.assign(Error('Job not found'),{statusCode:404});
  const actor=get('users',actorId);
  const device=get('devices',deviceId);
  if(!actor||actor.disabled)throw Object.assign(Error('Account unavailable'),{statusCode:403});
  if(!device||device.userId!==actor.id)throw Object.assign(Error('Device session revoked'),{statusCode:401});
  const repo=get('repos',j.repoId);
  if(!repo||!j.projectId||!get('projects',j.projectId)||!canOperate(actor,j.projectId))throw Object.assign(Error('Project access denied'),{statusCode:403});
  if(jobActionRequiresAdmin(j,actor)&&!admin(actor))throw Object.assign(Error('Administrator access required for this job'),{statusCode:403});
  const author=get('users',j.authorId);
  if(!author||author.disabled||!canOperate(author,j.projectId))throw Object.assign(Error('Job owner access was revoked'),{statusCode:403});
  return j;
}
export function signalJobAuthorized(jobId:string,actorId:string,deviceId:string,type:string,text?:string,images?:any[],attachments?:any[]):Promise<void>{
  return withJobSignalLock(jobId,()=>{
    const j=freshSignalAuthority(jobId,actorId,deviceId);
    const live=active.get(j.id);
    if(type==='cancel'){
      if(['completed','failed','cancelled'].includes(j.status))throw Object.assign(Error('Job is already finished'),{statusCode:400});
      put('jobs',{id:jobId,status:'cancelled'});
      for(const action of all('adminActions').filter(a=>a.jobId===jobId&&a.status==='awaiting_approval'))put('adminActions',{id:action.id,status:'rejected',error:'Owning task was cancelled',decided:new Date().toISOString()});
      live?.send({type});
      void stopSandbox(`relay-job-${jobId}`);
      void stopSandbox(`relay-test-${jobId}`);
      return;
    }
    if(j.status!=='running'||!live)throw Object.assign(Error('Job is not running'),{statusCode:400});
    if(!text?.trim()&&!images?.length&&!attachments?.length)throw Error('Message text or attachment is required');
    let fullText=text||'';
    if(attachments?.length){for(const att of attachments){fullText+=`\n\n--- Attachment: ${att.name} ---\n${att.data}`;}}
    live.send({type,text:fullText,images});
    event(jobId,'user',{text,images,attachments,mode:type});
  });
}
export function deliverJobSettingsAuthorized(jobId:string,actorId:string,deviceId:string,thinkingLevel?:string):Promise<void>{
  return withJobSignalLock(jobId,()=>{
    const j=freshSignalAuthority(jobId,actorId,deviceId);
    const live=active.get(j.id);
    if(j.status!=='running'||!live)throw Object.assign(Error('Job is not running'),{statusCode:400});
    if(thinkingLevel)live.send({type:'update_settings',thinkingLevel});
  });
}
/** Persisted settings are honored on resume; live delivery only when running. */
export function deliverJobSettingsIfRunning(jobId:string,actorId:string,deviceId:string,thinkingLevel?:string):Promise<boolean>{
  return withJobSignalLock(jobId,()=>{
    const j=freshSignalAuthority(jobId,actorId,deviceId);
    const live=active.get(j.id);
    if(j.status!=='running'||!live||!thinkingLevel)return false;
    live.send({type:'update_settings',thinkingLevel});
    return true;
  });
}
export async function runTests(job:Row,repo:Row){
 if(!repo.testCommand){if(job.changeId)put('checks',{changeId:job.changeId,sourceSha:job.sourceSha,targetSha:job.targetSha,status:'not_run',jobId:job.id});event(job.id,'notice','No test command configured');return 'not_run';}
 const name=`relay-test-${job.id}`;let log='',path=job.path;
 try{
  // Test the candidate merge, not just a source revision paired with an untested target.
  if(job.changeId){path=await locked(repo.id,()=>createWorktree(repo,`test-${job.id}-${Date.now()}`,job.targetSha,undefined,{detached:true}));await git(path,'merge','--no-ff','--no-edit',job.sourceSha);}
  await startSandbox(name,path,repo.image,false,{cacheKey:repo.self?'self':repo.id});
  const result=await dockerExec(name,repo.testCommand,b=>{log=(log+b.toString()).slice(-200000);event(job.id,'test_output',b.toString());},undefined,1800);
  if(jobStopped(job.id))return 'cancelled';
  const status=result.exitCode===0?'passed':'failed';put('checks',{changeId:job.changeId,repoId:repo.id,jobId:job.id,sourceSha:job.sourceSha,targetSha:job.targetSha,status,exitCode:result.exitCode,log});return status;
 }catch(e){put('checks',{changeId:job.changeId,repoId:repo.id,jobId:job.id,sourceSha:job.sourceSha,targetSha:job.targetSha,status:'failed',log:log+'\n'+String(e)});throw e;
 }finally{await stopSandbox(name);if(path&&path!==job.path){const cleanupPath=path;await locked(repo.id,async()=>{await git(repo.path,'worktree','remove','--force',cleanupPath).catch(()=>{});await rm(cleanupPath,{recursive:true,force:true}).catch(()=>{});await git(repo.path,'worktree','prune').catch(()=>{});});}}
}

export function runJob(job:Row){const work=(async()=>{await ensureOwnerIpc();return executeJob(job);})();runs.set(job.id,work);return work.finally(()=>{runs.delete(job.id);});}
async function executeJob(job:Row){active.set(job.id,null);try{job=put('jobs',{id:job.id,status:'running',started:new Date().toISOString(),error:null,restartPending:false});event(job.id,'status','running');const repo=get('repos',job.repoId)!,user=get('users',job.authorId);if(!user||!canOperate(user,repo.projectId)||user.disabled)throw Error('The job owner no longer has access');if(job.deploymentId){requireExternalAdmin(user);if(get('externalDeployments',job.deploymentId)?.jobId!==job.id)throw Error('Onboarding job is no longer current');}let change=job.changeId?get('changes',job.changeId):undefined;if(change){change=await refreshChange(change);if(change.status!=='open')throw Error('Change request is closed');if(!isReadOnlyJob(job)&&job.worktreePruned)throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');if(job.path&&!existsSync(job.path)){if(isReadOnlyJob(job)){job=put('jobs',{id:job.id,path:null,worktreePruned:true});}else{throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');}}if(job.path&&job.sourceSha&&await git(job.path,'branch','--show-current')===change.source)await git(job.path,'update-ref','--no-deref','HEAD',job.sourceSha);if(job.path&&await git(job.path,'rev-parse','HEAD')!==change.sourceSha)throw Error('This task workspace is behind the change source. Start a new linked task to preserve newer work.');job=put('jobs',{...job,sourceSha:change.sourceSha,targetSha:change.targetSha});}
 if(!isReadOnlyJob(job)&&job.worktreePruned)throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');
 if(!job.path){const targetBranch=(job.targetBranch&&job.targetBranch!=='auto')?job.targetBranch:undefined;const base=change?.sourceSha||(targetBranch?await revision(repo,targetBranch).catch(()=>revision(repo,repo.base)):await revision(repo,repo.base));const detached=isReadOnlyJob(job);const path=await locked(repo.id,()=>createWorktree(repo,job.id,base,job.title,{detached}));job=put('jobs',{...job,path,sourceSha:base,baseSha:base,targetSha:change?.targetSha,worktreePruned:false});}else if(!existsSync(job.path)){if(isReadOnlyJob(job)){const targetBranch=(job.targetBranch&&job.targetBranch!=='auto')?job.targetBranch:undefined;const base=change?.sourceSha||(targetBranch?await revision(repo,targetBranch).catch(()=>revision(repo,repo.base)):await revision(repo,repo.base));const path=await locked(repo.id,()=>createWorktree(repo,job.id,base,job.title,{detached:true}));job=put('jobs',{...job,path,sourceSha:base,baseSha:base,targetSha:change?.targetSha,worktreePruned:false});}else{throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');}}
 if(jobStopped(job.id))return;

 if(job.kind==='test'){const status=await runTests(job,repo);if(status==='cancelled')return;if(job.changeId)await maybeAutoMerge(job.changeId);if(job.pipelineMode!=='adaptive'){put('jobs',{id:job.id,status:status==='failed'?'failed':'completed',result:`Tests ${status.replace('_',' ')}`,finished:new Date().toISOString()});return;}const jobChecks=all('checks').filter(c=>c.jobId===job.id);const checkSummary=jobChecks.map(c=>{const tail=c.log?truncateText(c.log,DEFAULT_CHECK_LOG_TAIL,{fromTail:true}).text:'(no output)';return `Check ${c.id}: status=${c.status}${c.exitCode!==undefined?`, exitCode=${c.exitCode}`:''}\n${tail}`;}).join('\n\n');const basePrompt=job.basePrompt??job.prompt;job=put('jobs',{id:job.id,basePrompt,testOutcome:status,prompt:`Tests finished with status ${status}.\n${checkSummary}\nInspect the recorded test output above, report the result, then choose the next stage when Orchestra asks. Do not edit files.\n${basePrompt}`});}
 const connection=usable(job.connectionId,job.authorId,repo.projectId);if(!connection){put('jobs',{id:job.id,status:'blocked',error:'Provider connection is missing or access was revoked.'});return;}job=put('jobs',{id:job.id,provider:connection.provider});
 if(job.kind==='conflict'&&change){const inMerge=await git(job.path,'rev-parse','-q','--verify','MERGE_HEAD').then(()=>true,()=>false);if(!inMerge){try{await git(job.path,'merge','--no-commit','--no-ff',change.targetSha);}catch{}}const basePrompt=job.basePrompt??job.prompt;job=put('jobs',{id:job.id,basePrompt,prompt:`Resolve the merge of target branch ${change.target} into this source branch. Resolve all conflicts, retain intended behavior, and test. Do not run git commands; Orchestra will commit the result.\n${basePrompt}`});}
 const project=get('projects',repo.projectId);
 const promptAlreadyHasMetadata=typeof job.prompt==='string'&&job.prompt.includes('\n\nProject metadata context (reference material):\n');
 const jobContext=await buildJobContext({job,change,project,promptAlreadyHasMetadata});
 job=put('jobs',{id:job.id,context:jobContext,promptPersisted:false});
 if(jobStopped(job.id))return;
 let failure='',result='',resultEmitted=false;const workerToken=grantJobCapability({jobId:job.id,authorId:job.authorId,projectId:job.projectId,repoId:job.repoId,kind:job.kind,connectionId:job.connectionId,deploymentId:job.deploymentId,tools:Array.isArray(job.tools)?job.tools:[],hostTerminal:Array.isArray(job.tools)&&job.tools.includes('host_terminal')});const child=fork(new URL('./worker.ts',import.meta.url),[job.id],{cwd:job.path||process.cwd(),execArgv:['--import',import.meta.resolve('tsx')],stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,PATH:process.env.PATH,HOME:process.env.HOME||'',RELAY_DATA_DIR:process.env.RELAY_DATA_DIR||dataDir,LANG:'C.UTF-8',RELAY_STORE_ROLE:'readonly',ORCHESTRA_JOB_ID:job.id,ORCHESTRA_JOB_TOKEN:workerToken,ORCHESTRA_OWNER_SOCKET:ownerSocketPath(dataDir)}});active.set(job.id,child);child.stderr?.on('data',b=>event(job.id,'notice',b.toString().slice(0,4000)));child.on('message',(m:any)=>{if(m.type==='session')put('jobs',{id:job.id,sessionFile:m.data});else if(m.type==='prompt_persisted')put('jobs',{id:job.id,promptPersisted:true});else if(m.type==='failure')failure=m.data;else if(m.type==='review'&&change){const existing=all('reviews').find(r=>r.jobId===job.id&&r.sourceSha===job.sourceSha&&r.targetSha===job.targetSha);if(existing)put('reviews',{id:existing.id,body:m.data.body,verdict:m.data.verdict});else put('reviews',{changeId:change.id,jobId:job.id,sourceSha:job.sourceSha,targetSha:job.targetSha,body:m.data.body,verdict:m.data.verdict,ai:true,authorId:job.authorId});}else if(m.type==='pipeline_decision'){put('jobs',{id:job.id,pipelineDecision:m.data});event(job.id,'notice',`Next pipeline stage chosen: ${m.data?.stage}${m.data?.reason?` — ${m.data.reason}`:''}`);}else if(m.type==='result'){result=m.data;if(result){event(job.id,'result',result);resultEmitted=true;}}else event(job.id,m.type,m.data);});
 try{await new Promise<void>((resolve,reject)=>{child.on('error',reject);child.on('exit',(code,signal)=>code===0||jobStopped(job.id)?resolve():reject(Error(failure||`Worker exited ${signal||code}`)));});}finally{revokeJobCapability(job.id);}
 if(jobStopped(job.id))return;if(failure)throw Error(failure);
 const currentUser=get('users',job.authorId);if(!currentUser||currentUser.disabled||!canOperate(currentUser,repo.projectId))throw Error('Job owner access was revoked');
 if(job.deploymentId){requireExternalAdmin(currentUser);const d=get('externalDeployments',job.deploymentId);const c=d&&get('externalConnections',d.connectionId);if(d?.jobId!==job.id||c?.jobId!==job.id)throw Error('The agent did not submit a connection draft for this onboarding job');}
 else if(job.kind!=='review'&&job.kind!=='test'){await locked(repo.id,async()=>{await stageJobChanges(job.path);if(await git(job.path,'diff','--cached','--name-only'))await git(job.path,'commit','-m',`Orchestra: ${job.title.replace(/[\r\n]/g,' ').slice(0,120)}`);const sha=await git(job.path,'rev-parse','HEAD');if(sha!==job.sourceSha){const sourceBranch=change?.source||((job.sourceBranch&&job.sourceBranch!=='auto')?job.sourceBranch:((await git(job.path,'branch','--show-current'))||worktreeBranchName(job.id,job.title)));const targetBranch=(job.targetBranch&&job.targetBranch!=='auto')?job.targetBranch:(change?.target||repo.base);await publishJobBranch(repo,job,sourceBranch,sha,change);emitBranchUpdated(repo.id,sourceBranch);const existing=change?.source===sourceBranch;const cr=existing?await refreshChange(change!):await createChange(repo,sourceBranch,targetBranch,job.title,job.authorId);change=put('changes',{...cr,originWorkflowId:job.workflowId});emitAutomation(existing?'change_updated':'change_created',change);job=put('jobs',{id:job.id,changeId:cr.id,sourceSha:sha,targetSha:cr.targetSha});}});
 if(shouldRunPostJobTests(job)){const testStatus=await runTests(job,repo);if(jobStopped(job.id))return;if(change&&job.reviewAfter)queueRequestedReview(job,change,user);if(job.autonomy==='auto'&&change&&testStatus==='passed'){await maybeAutoMerge(change.id);}}
 }else if(job.kind==='review'&&change&&!all('reviews').some(r=>r.jobId===job.id))put('reviews',{changeId:change.id,jobId:job.id,sourceSha:job.sourceSha,targetSha:job.targetSha,body:result,verdict:'commented',authorId:job.authorId,ai:true});
 if(jobStopped(job.id))return;if(change)await maybeAutoMerge(change.id);put('jobs',{id:job.id,status:job.testOutcome==='failed'?'failed':'completed',result,finished:new Date().toISOString(),resumePrompt:null,restartPending:false,restartDepth:0});if(result&&!resultEmitted)event(job.id,'result',result);event(job.id,'status','completed');
 }catch(e){if(jobStopped(job.id))return;put('jobs',{id:job.id,status:'failed',error:redact(String(e)),finished:new Date().toISOString()});event(job.id,'error',String(e));}finally{active.delete(job.id);}}

// Publish follow-up work to the existing change, never silently fork another request.
// Preserve tracked changes and meaningful lockfiles, but never accidentally add installed
// dependencies or build output just because a repository lacks a .gitignore.
export async function stageJobChanges(path:string){
 await git(path,'add','-u');
 const untracked=(await gitOutput(path,['ls-files','--others','--exclude-standard','-z'])).split('\0').filter(Boolean).filter(name=>!/(^|\/)(node_modules|bower_components|\.pnpm-store|\.yarn|dist|build|coverage|\.next|\.nuxt|\.cache)(\/|$)/i.test(name));
 for(let i=0;i<untracked.length;i+=100)await git(path,'add','--',...untracked.slice(i,i+100).map(name=>`:(literal)${name}`));
}
export async function publishJobBranch(repo:Row,job:Row,branch:string,sha:string,change?:Row){
 if(jobStopped(job.id))throw Error('Task was stopped before publication');
 // A published change ref must not remain the symbolic HEAD of another task:
 // moving that ref would silently change its baseline without updating its files/index.
 const worktrees=(await gitOutput(repo.path,['worktree','list','--porcelain','-z'])).split('\0\0');
 for(const block of worktrees){const fields=block.split('\0');if(!fields.includes(`branch refs/heads/${branch}`))continue;const path=fields.find(f=>f.startsWith('worktree '))?.slice(9),head=fields.find(f=>f.startsWith('HEAD '))?.slice(5);if(path&&head)await git(path,'update-ref','--no-deref','HEAD',head);}
 if(change){
  // A legacy task may have the change source checked out: committing already advances it.
  // Publication is also idempotent when submitting the same task a second time.
  if(await revision(repo,branch)===sha)return;
  const expected=job.sourceSha||change.sourceSha;
  await git(repo.path,'update-ref',`refs/heads/${branch}`,sha,expected);
 }else{
  if(await revision(repo,branch).catch(()=>'')!==sha)await git(repo.path,'update-ref',`refs/heads/${branch}`,sha,'0'.repeat(40));
 }
}
export async function submitChangeForJob(job:Row,repo:Row,user:Row){
  if(job.status==='running')throw Object.assign(Error('Cannot submit while task is actively running. Wait for the model to finish or steer/stop it.'), { statusCode: 400 });
  if(!job.path||!existsSync(job.path)||!existsSync(join(job.path,'.git')))throw Error(job.worktreePruned?'Task workspace was pruned by storage retention. Fork this task to recreate a workspace.':'No workspace exists for this task.');
  let change=job.changeId?get('changes',job.changeId):undefined;
  let resultChange:Row;
  let updatedJob:Row=job;
  await locked(repo.id,async()=>{
    if(change){
     if(job.sourceSha&&await revision(repo,change.source)!==job.sourceSha)throw Error('This task workspace is stale. Start a new linked task to preserve newer work.');
     if(await git(job.path,'branch','--show-current')===change.source)await git(job.path,'update-ref','--no-deref','HEAD',job.sourceSha||change.sourceSha);
    }
    await stageJobChanges(job.path);
    if(await git(job.path,'diff','--cached','--name-only')){
      await git(job.path,'commit','-m',`Orchestra: ${job.title.replace(/[\r\n]/g,' ').slice(0,120)}`);
    }
    const sha=await git(job.path,'rev-parse','HEAD');
    const sourceBranch=change?.source||((job.sourceBranch&&job.sourceBranch!=='auto')?job.sourceBranch:((await git(job.path,'branch','--show-current'))||worktreeBranchName(job.id,job.title)));
    const targetBranch=(job.targetBranch&&job.targetBranch!=='auto')?job.targetBranch:(change?.target||repo.base);
    await publishJobBranch(repo,job,sourceBranch,sha,change);
    emitBranchUpdated(repo.id,sourceBranch);
    const existing=!!change;
    const cr=existing?await refreshChange(change!):await createChange(repo,sourceBranch,targetBranch,job.title,user.id);
    resultChange=put('changes',{...cr,originWorkflowId:job.workflowId});
    emitAutomation(existing?'change_updated':'change_created',resultChange);
    updatedJob=put('jobs',{id:job.id,changeId:cr.id,sourceSha:sha,targetSha:cr.targetSha});
  });
  event(job.id,'notice',`Change request ${resultChange!.id} submitted.`);
  return {change:resultChange!,job:updatedJob};
}
// Continue a session in a new job: same commit, same uncommitted/untracked files, forked Pi transcript and copied events.
export async function forkJob(source:Row,user:Row,title?:string){
  const repo=get('repos',source.repoId);if(!repo||!canOperate(user,repo.projectId))throw Error('Repository access denied');
  const id=randomUUID();let path:string|undefined,sourceSha:string|undefined,baseSha:string|undefined,sessionFile:string|undefined;
  const hasSourceWorktree=Boolean(source.path&&existsSync(source.path)&&existsSync(join(source.path,'.git')));
  let recreatedFromSha=false;
  if(hasSourceWorktree&&repo.path&&existsSync(repo.path)){
    const head=await git(source.path,'rev-parse','HEAD').catch(()=>'');
    if(head){
      path=await locked(repo.id,()=>createWorktree(repo,id,head,title||source.title));
      const tmp=await mkdtemp(join(tmpdir(),'orchestra-fork-'));
      try{const patch=join(tmp,'changes.patch');await git(source.path,'diff','HEAD','--binary','--no-ext-diff','--no-color',`--output=${patch}`);if((await stat(patch)).size)await git(path,'apply','--binary','--whitespace=nowarn',patch);}finally{await rm(tmp,{recursive:true,force:true});}
      for(const f of (await git(source.path,'ls-files','--others','--exclude-standard','-z')).split('\0').filter(Boolean)){const target=join(path,f);await mkdir(dirname(target),{recursive:true});await cp(join(source.path,f),target,{recursive:true,verbatimSymlinks:true});}
      sourceSha=head;baseSha=source.baseSha||head;
    }
  }else if(source.sourceSha&&repo.path&&existsSync(repo.path)){
    const exists=await git(repo.path,'cat-file','-e',`${source.sourceSha}^{commit}`).then(()=>true,()=>false);
    if(exists){
      path=await locked(repo.id,()=>createWorktree(repo,id,source.sourceSha,title||source.title));
      sourceSha=source.sourceSha;baseSha=source.baseSha||source.sourceSha;
      recreatedFromSha=true;
    }
  }
  if(source.sessionFile&&existsSync(source.sessionFile)&&(await stat(source.sessionFile)).size){
    const dir=join(dataDir,'sessions',id);await mkdir(dir,{recursive:true});
    try{sessionFile=SessionManager.forkFrom(source.sessionFile,path||process.cwd(),dir).getSessionFile();}catch{}
    // Fall back to a verbatim transcript copy when Pi cannot fork (for example a header-only session).
    if(!sessionFile||!existsSync(sessionFile)){sessionFile=join(dir,basename(source.sessionFile));await copyFile(source.sessionFile,sessionFile);}
  }
  const job=put('jobs',{id,repoId:repo.id,projectId:repo.projectId,agentId:source.agentId,authorId:user.id,kind:['review','test'].includes(source.kind)?'implement':source.kind||'implement',title:(title||`${source.title} (fork)`).slice(0,200),prompt:source.prompt,images:source.images,attachments:source.attachments,targetBranch:source.targetBranch,connectionId:source.connectionId,provider:source.provider,model:source.model,thinkingLevel:source.thinkingLevel,autonomy:source.autonomy,status:'idle',attempt:1,forkedFrom:source.id,path,sourceSha,baseSha,sessionFile});
  copyEvents(source.id,id);event(id,'notice',recreatedFromSha?`Forked from "${source.title}" (original workspace was pruned; recreated from saved commit)`:`Forked from "${source.title}"`);
  return job;
}
const numstat=(out:string)=>out.split('\n').filter(Boolean).map(l=>{const [a,d,...p]=l.split('\t');return {path:p.join('\t'),additions:a==='-'?0:Number(a),deletions:d==='-'?0:Number(d),binary:a==='-'};});
async function jobDiffManifest(job:Row){
  const empty={baseSha:null as string|null,headSha:null as string|null,files:[] as DiffFile[],untracked:[] as string[],...(job.worktreePruned?{pruned:true}:{})};
  if(!job.path||!existsSync(job.path)||!existsSync(join(job.path,'.git')))return empty;
  const repo=get('repos',job.repoId);if(!repo)return empty;
  const target=(job.targetBranch&&job.targetBranch!=='auto')?job.targetBranch:repo.base;
  const headSha=await git(job.path,'rev-parse','HEAD').catch(()=>null);if(!headSha)return empty;
  const baseSha=job.baseSha||await git(job.path,'merge-base','HEAD',`refs/heads/${target}`).catch(()=>headSha);
  const [stats,names,others]=await Promise.all([git(job.path,...BASE_DIFF_ARGS,'--numstat','--no-renames',baseSha),git(job.path,...BASE_DIFF_ARGS,'--name-status','--no-renames',baseSha),git(job.path,'ls-files','--others','--exclude-standard','-z')]);
  const status=new Map(names.split('\n').filter(Boolean).map(l=>{const [s,...p]=l.split('\t');return [p.join('\t'),s] as [string,string];}));
  const untracked=others.split('\0').filter(Boolean);
  const trackedFiles:DiffFile[]=numstat(stats).map(f=>{const hiddenReason=hiddenDiffReason(f.path);return {path:f.path,status:status.get(f.path)||'M',additions:f.additions,deletions:f.deletions,binary:f.binary,hidden:hiddenReason!==null,hiddenReason};});
  const untrackedFiles:DiffFile[]=untracked.map(p=>{const hiddenReason=hiddenDiffReason(p);return {path:p,status:'?',additions:0,deletions:0,binary:false,hidden:hiddenReason!==null,hiddenReason};});
  return {baseSha,headSha,files:[...trackedFiles,...untrackedFiles],untracked,pruned:Boolean(job.worktreePruned)};
}
export async function jobDiff(job:Row){
  const {baseSha,headSha,files,untracked,pruned}=await jobDiffManifest(job);
  if(!baseSha||!headSha)return {base:null,head:null,diff:'',files:[],untracked:[],...(pruned?{pruned:true}:{})};
  const rawDiff=await git(job.path,...BASE_DIFF_ARGS,'--no-renames',baseSha);
  const capped=capUtf8(rawDiff,400_000);
  return {base:baseSha,head:headSha,diff:capped.truncated?capped.text+'\n… diff truncated …':capped.text,truncated:capped.truncated,files:files.filter(f=>f.status!=='?').map(({hidden:_h,hiddenReason:_hr,...rest})=>rest),untracked,pruned:Boolean(pruned)};
}
export async function structuredJobDiff(job:Row,options:DiffOptions={}){
  const {baseSha,headSha,files,untracked,pruned}=await jobDiffManifest(job);
  const hiddenFiles=files.filter(f=>f.hidden).length;
  const visible=options.includeHidden?files:files.filter(f=>!f.hidden);
  const offset=Math.min(Math.max(0,options.offset||0),files.length),limit=Math.min(Math.max(1,options.limit||100),500);
  const page=visible.slice(offset,offset+limit);
  return {baseSha,headSha,files:page,untracked,...(pruned?{pruned:true}:{}),counts:{total:files.length,hidden:hiddenFiles,visible:files.length-hiddenFiles,matching:visible.length,returned:page.length},offset,limit,hasMore:offset+limit<visible.length};
}
// Pin every directory before inspecting the final component. Checking realpath and
// subsequently reading by pathname lets a concurrent sandbox process replace a
// checked parent or file with a symlink. Linux /proc is also used by workspace tools.
export function readUntrackedDiffFile(root:string,path:string):{content:Buffer; tooLarge:boolean} {
 const parts=path.split('/');
 if(isAbsolute(path)||parts.some(p=>!p||p==='.'||p==='..'||p.includes('\\')||p.includes('\0')))throw Error('Invalid diff path');
 let dir=openSync(realpathSync(root),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{
  for(const part of parts.slice(0,-1)){
   const next=openSync(`/proc/self/fd/${dir}/${part}`,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
   closeSync(dir);dir=next;
  }
  const name=`/proc/self/fd/${dir}/${parts[parts.length-1]}`;
  const info=lstatSync(name);
  if(info.isSymbolicLink())return {content:Buffer.from(readlinkSync(name)),tooLarge:false};
  if(!info.isFile())throw Error('File is not a regular file');
  const fd=openSync(name,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
   const current=fstatSync(fd);
   if(!current.isFile()||current.nlink!==1)throw Error('File is not a regular non-hardlinked file');
   if(current.size>MAX_DIFF_FILE_BYTES)return {content:Buffer.alloc(0),tooLarge:true};
   const buffer=Buffer.alloc(MAX_DIFF_FILE_BYTES+1);let length=0,n:number;
   while(length<buffer.length&&(n=readSync(fd,buffer,length,buffer.length-length,null))>0)length+=n;
   if(length>MAX_DIFF_FILE_BYTES)return {content:Buffer.alloc(0),tooLarge:true};
   return {content:buffer.subarray(0,length),tooLarge:false};
  }finally{closeSync(fd);}
 }finally{closeSync(dir);}
}
export async function structuredJobFileDiff(job:Row,path:string,options:Pick<DiffOptions,'includeHidden'>={}){
  const {baseSha,headSha,files}=await jobDiffManifest(job);
  const file=files.find(f=>f.path===path);if(!file)throw Error('File is not in this diff');
  const result={baseSha,headSha,file,hunks:[] as DiffHunk[],patch:'',tooLarge:false};
  if(file.hidden&&!options.includeHidden)return {...result,hidden:true};
  if(file.binary)return {...result,hidden:false};
  if(file.status==='?'){
   const {content:buf,tooLarge}=readUntrackedDiffFile(job.path,path);
   if(tooLarge)return {...result,tooLarge:true,hidden:false};
   if(buf.includes(0))return {...result,file:{...file,binary:true},hidden:false};
   const patch=formatNewFileDiff(path,buf.toString('utf8'));
   return {...result,patch,hunks:parseDiffHunks(patch),hidden:false};
  }
  if(file.status!=='D'){
   const workPath=join(job.path,path);
   if(existsSync(workPath)&&(await stat(workPath)).size>MAX_DIFF_FILE_BYTES)return {...result,tooLarge:true,hidden:false};
  }
  try{
   const patch=await gitOutput(job.path,[...BASE_DIFF_ARGS,'--unified=3','--no-renames',baseSha!,'--',path],MAX_DIFF_PATCH_BYTES);
   return {...result,patch,hunks:parseDiffHunks(patch),hidden:false};
  }catch(e){if(e instanceof GitCommandError&&e.code===null&&e.message==='Git output exceeds size limit')return {...result,tooLarge:true,hidden:false};throw e;}
}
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
   if(!admin(user)||get('externalDeployments',claimed.deploymentId)?.jobId!==claimed.id){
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
  const targetConnId=claimed.connectionId||repo.connectionId;
  const conn=targetConnId?usable(targetConnId,user.id,repo.projectId):undefined;
  if(claimed.kind!=='test'&&!conn){
   put('jobs',{id:claimed.id,status:'blocked',error:'Service restarted; no connected model provider is available to continue.'});
   continue;
  }
  const nextResumePrompt=claimed.kind==='test'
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
   connectionId:targetConnId,
   provider:conn?.provider||claimed.provider,
   model:claimed.model||repo.model,
   thinkingLevel:claimed.thinkingLevel||repo.thinkingLevel||'off',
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
export function selectQueuedJobsToStart(
 activeJobs:Row[],
 queuedJobs:Row[],
 maxConcurrent=Math.max(1,Number(process.env.ORCHESTRA_MAX_CONCURRENT_JOBS)||4)
):Row[]{
 const runningMutatingRepos=new Set<string>();
 const runningMutatingChanges=new Set<string>();
 const runningReadOnlyChanges=new Set<string>();
 for(const activeJob of activeJobs){
  if(!isReadOnlyJob(activeJob)){
   if(activeJob.repoId)runningMutatingRepos.add(activeJob.repoId);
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
   if(j.changeId)runningReadOnlyChanges.add(j.changeId);
  }else{
   if(j.repoId&&runningMutatingRepos.has(j.repoId))continue;
   if(j.changeId&&(runningMutatingChanges.has(j.changeId)||runningReadOnlyChanges.has(j.changeId)))continue;
   if(j.repoId)runningMutatingRepos.add(j.repoId);
   if(j.changeId)runningMutatingChanges.add(j.changeId);
  }
  chosen.push(j);
  activeIds.add(j.id);
  totalActive++;
 }
 return chosen;
}
export function startQueue(){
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
let scanning=false;
export async function scanAutomation(){if(scanning)return;scanning=true;try{for(const repo of all('repos').filter(r=>r.status==='ready')){try{await syncRepository(repo)}catch(e){put('repos',{id:repo.id,error:String(e)})}}for(const c of all('changes').filter(c=>c.status==='open')){try{const updated=await refreshChange(c);if(c.sourceSha!==updated.sourceSha||c.targetSha!==updated.targetSha)emitAutomation('change_updated',updated);if(updated.conflict)emitAutomation('conflict',updated);}catch{}}
 for(const w of all('workflows').filter(w=>w.enabled&&w.trigger==='schedule'&&w.nextRun<=Date.now())){const u=get('users',w.authorId);if(u){try{enqueue({...w,title:w.name,workflowId:w.id},u)}catch(e){put('workflows',{id:w.id,error:String(e)})}}put('workflows',{id:w.id,nextRun:Date.now()+w.intervalMinutes*60000});}
 for(const check of all('checks').filter(c=>c.status==='failed')){const c=get('changes',check.changeId);if(c&&c.status==='open'&&c.sourceSha===check.sourceSha&&c.targetSha===check.targetSha)emitAutomation('test_failed',c,check.id);}
 }finally{scanning=false;}}
export function emitAutomation(trigger:string,c:Row,eventId=''){for(const w of all('workflows').filter(w=>w.enabled&&w.repoId===c.repoId&&w.trigger===trigger)){if(c.originWorkflowId===w.id)continue;const key=`${w.id}:${c.id}:${c.sourceSha}:${c.targetSha}:${eventId}`;if(get('triggers',key))continue;put('triggers',{id:key});const attempts=all('jobs').filter(j=>j.workflowId===w.id&&j.changeId===c.id);if(attempts.length>=3||attempts.some(j=>['queued','running','awaiting_approval'].includes(j.status)))continue;const u=get('users',w.authorId);if(u)try{enqueue({...w,title:w.name,changeId:c.id,workflowId:w.id,attempt:attempts.length+1},u);}catch(e){put('workflows',{id:w.id,error:String(e)});}}}
export function queueRequestedReview(job:Row,change:Row,user:Row){
 const existing=all('jobs').find(j=>j.parentJobId===job.id&&j.kind==='review'&&j.reviewSourceSha===change.sourceSha&&j.reviewTargetSha===change.targetSha);if(existing)return existing;
 const review=enqueue({repoId:job.repoId,changeId:change.id,title:`Review: ${job.title}`,prompt:'Independently review this change for correctness, regressions, and test coverage. Inspect the diff and record an honest verdict. Approve only when ready to merge.',kind:'review',autonomy:job.autonomy,connectionId:job.connectionId,model:job.model,thinkingLevel:job.thinkingLevel},user);
 return put('jobs',{id:review.id,parentJobId:job.id,workspaceSessionId:job.workspaceSessionId,workspaceTurnId:job.workspaceTurnId,projectThreadId:job.projectThreadId,parentProjectThreadId:job.parentProjectThreadId,parentThreadId:job.parentThreadId,parentRunId:job.parentRunId,projectRunId:job.projectRunId,reviewSourceSha:change.sourceSha,reviewTargetSha:change.targetSha});
}
export async function maybeAutoMerge(changeId:string){if(all('changePipelines').some(p=>p.changeId===changeId))return;const c=get('changes',changeId);if(!c||c.status!=='open')return;const repo=get('repos',c.repoId);if(repo?.autonomy!=='auto'||!repo.testCommand)return;const job=all('jobs').find(j=>j.changeId===c.id&&j.autonomy==='auto'&&j.kind!=='review');if(!job)return;if(job.reviewAfter&&!all('reviews').some(r=>r.changeId===c.id&&r.sourceSha===c.sourceSha&&r.targetSha===c.targetSha&&r.verdict==='approved'&&get('jobs',r.jobId)?.parentJobId===job.id))return;try{await mergeChange(c.id);event(job.id,'notice','Merged automatically after current tests and review gates passed.');}catch{/* Pending gates remain visible on the change request. */}}

export async function shutdownJobs(){
 shuttingDown=true;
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
