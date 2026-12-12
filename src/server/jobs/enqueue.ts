import { rejectWorkerOverrides, type RoutingContext } from '../worker-routing.js';
import { requireExternalAdmin } from '../external.js';
import { httpError } from '../http-error.js';
import { all, get, put, event, admin, canOperate, canProject, type Row } from '../store.js';
import { usable } from '../providers.js';
import { jobActionRequiresAdmin } from '../job-action-policy.js';
import { stopSandbox } from '../docker.js';
import { active } from './runtime.js';
const levels=['approve','prepare','auto'];
export function visibleAgent(user:Row,agentId:string,projectId:string){const a=get('agents',agentId);if(!a||(a.projectId&&(a.projectId!==projectId||!canProject(user,a.projectId))))throw Object.assign(new Error('Agent is not available for this project'), {statusCode:400});return a;}
export function enqueue(input:any,user:Row,workerRouting?:RoutingContext){
  if(input.kind==='deployment_connection')requireExternalAdmin(user);
  const r=get('repos',input.repoId);
  if(!r)throw httpError(404,'Repository not found');
  if(workerRouting && (workerRouting.plan.authorId!==user.id || workerRouting.plan.repoId!==r.id || workerRouting.plan.projectId!==r.projectId))throw Error('Worker plan does not match job owner or repository');
  if(!canOperate(user,r.projectId))throw httpError(403,'Repository access denied');
  const c=input.changeId?get('changes',input.changeId):undefined;
  if(input.changeId&&(!c||c.repoId!==r.id||c.status!=='open'))throw Error('Invalid change request');
  // Precedence: explicit input, then agent definition, then repository defaults.
  const agent=input.agentId?visibleAgent(user,input.agentId,r.projectId):undefined;
  const agentPrompt=agent?.systemPrompt||agent?.instructions;
  const agentContext=agentPrompt?`Agent "${agent.name}" system prompt:\n${agentPrompt}\n\n`:'';
  const kind=input.kind||agent?.kind||'implement';
  const mode=levels[Math.min(levels.indexOf(input.autonomy||agent?.autonomy||r.autonomy||'prepare'),levels.indexOf(r.autonomy||'prepare'))]||'approve';
  const connectionId=workerRouting?null:input.connectionId||agent?.connectionId||r.connectionId;
  const connection=workerRouting?undefined:usable(connectionId,user.id,r.projectId);
  const status=mode==='approve'&&!['review','test'].includes(kind)?'awaiting_approval':!workerRouting&&kind!=='test'&&!connection?'blocked':'queued';
  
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
    ...(workerRouting ? { workerRouting } : {}),
    model:workerRouting?null:input.model||agent?.model||r.model,
    thinkingLevel:workerRouting?null:input.thinkingLevel||agent?.thinkingLevel||r.thinkingLevel||'off',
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
    rejectWorkerOverrides(get('jobs',id)!,{thinkingLevel});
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
    rejectWorkerOverrides(j,{thinkingLevel});
    if(thinkingLevel)live.send({type:'update_settings',thinkingLevel});
  });
}
/** Persisted settings are honored on resume; live delivery only when running. */
export function deliverJobSettingsIfRunning(jobId:string,actorId:string,deviceId:string,thinkingLevel?:string):Promise<boolean>{
  return withJobSignalLock(jobId,()=>{
    const j=freshSignalAuthority(jobId,actorId,deviceId);
    const live=active.get(j.id);
    rejectWorkerOverrides(j,{thinkingLevel});
    if(j.status!=='running'||!live||!thinkingLevel)return false;
    live.send({type:'update_settings',thinkingLevel});
    return true;
  });
}
