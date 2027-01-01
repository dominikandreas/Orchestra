import { parseTestSummary } from '../test-summary.js';
import { recordActivity, recordToolCall } from '../provider-activity.js';
import { resolveWorkerRoute, type RoutingContext } from '../worker-routing.js';
import { fork } from 'node:child_process';
import { grantJobCapability, revokeJobCapability } from '../owner-caps.js';
import { ownerSocketPath } from '../owner-client.js';
import { requireExternalAdmin,currentConnectionJob } from '../external.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, stat, cp, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { admin, all, get, put, event, canOperate, copyEvents, redact, dataDir, type Row } from '../store.js';
import { createWorktree, worktreeBranchName, git, locked, createChange, refreshChange, revision, emitBranchUpdated } from '../git.js';
import { gitOutput } from '../git-process.js';
import { buildJobContext, DEFAULT_CHECK_LOG_TAIL, truncateText } from '../agent-context.js';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { isCliModel, isCliProvider, runtime, usable } from '../providers.js';
import { resolveFallbackChain } from '../fallback-model-settings.js';
import { classifyFallbackError, type WorkerFailureDetail } from '../fallback-error-classifier.js';
import {
 MAX_FALLBACK_ATTEMPTS_HISTORY,
 MAX_FALLBACK_HOPS,
 fallbackTupleKey,
 type FallbackModelAttempt,
 type FallbackModelEntry
} from '../../shared/fallback-models.js';
import type { ThinkingLevel } from '../../shared/constants.js';
import { startSandbox, stopSandbox, dockerExec } from '../docker.js';
import { defaultSandboxImage } from '../sandbox-image.js';
import { active, runs, ensureOwnerIpc, jobStopped } from './runtime.js';
import { isReadOnlyJob, shouldRunPostJobTests } from './scheduler.js';
import { queueRequestedReview, maybeAutoMerge, emitAutomation } from './automation.js';
export async function runTests(job:Row,repo:Row){
 const start = Date.now();
 const save = (status:string, log = '', exitCode?:number) => {
  const end = Date.now();
  put('checks', {changeId:job.changeId, repoId:repo.id, projectId:repo.projectId, jobId:job.id,
   sourceSha:job.sourceSha, targetSha:job.targetSha, status, exitCode, log,
   startedAt:new Date(start).toISOString(), finishedAt:new Date(end).toISOString(),
   durationMs:Math.max(0,end-start), testSummary:parseTestSummary(log)});
 };
 if(!repo.testCommand){save('not_run');event(job.id,'notice','No test command configured');return 'not_run';}
 const name=`relay-test-${job.id}`;let log='',path=job.path;
 try{
  // Test the candidate merge, not just a source revision paired with an untested target.
  if(job.changeId){path=await locked(repo.id,()=>createWorktree(repo,`test-${job.id}-${Date.now()}`,job.targetSha,undefined,{detached:true}));await git(path,'merge','--no-ff','--no-edit',job.sourceSha);}
  const sandboxImage=repo.image||defaultSandboxImage();const sandboxInfo=await startSandbox(name,path,sandboxImage,false,{cacheKey:repo.self?'self':repo.id});if(!job.image||(!job.imageId&&sandboxInfo?.imageId)){put('jobs',{id:job.id,image:sandboxImage,...(sandboxInfo?.imageId?{imageId:sandboxInfo.imageId}:{})});}
  const result=await dockerExec(name,repo.testCommand,b=>{log=(log+b.toString()).slice(-200000);event(job.id,'test_output',b.toString());},undefined,1800);
  if(jobStopped(job.id))return 'cancelled';
  const status=result.exitCode===0?'passed':'failed';save(status,log,result.exitCode);return status;
 }catch(e){save('failed',log+'\n'+String(e));throw e;
 }finally{await stopSandbox(name);if(path&&path!==job.path){const cleanupPath=path;await locked(repo.id,async()=>{await git(repo.path,'worktree','remove','--force',cleanupPath).catch(()=>{});await rm(cleanupPath,{recursive:true,force:true}).catch(()=>{});await git(repo.path,'worktree','prune').catch(()=>{});});}}
}

export function resolveFallbackThinkingLevel(
 model: any,
 entryThinking: ThinkingLevel | undefined,
 currentThinking: ThinkingLevel | undefined,
 repoThinking: ThinkingLevel | undefined
): ThinkingLevel {
 if (!model?.reasoning) return 'off';
 const supported = getSupportedThinkingLevels(model);
 const desired = entryThinking ?? currentThinking ?? repoThinking ?? 'medium';
 if (desired === 'off') return supported.includes('off') ? 'off' : ((supported[0] as ThinkingLevel | undefined) ?? 'off');
 if (supported.includes(desired)) return desired;
 if (supported.includes('medium')) return 'medium';
 return (supported[0] as ThinkingLevel | undefined) ?? 'off';
}

export async function pickNextEligibleFallback(
 job: Row,
 repo: Row,
 queue: FallbackModelEntry[],
 triedTuples: Set<string>
): Promise<{ entry: FallbackModelEntry; conn: Row; model: any; isCli: boolean } | null> {
 const author = get('users', job.authorId);
 if (!author || author.disabled || !canOperate(author, repo.projectId)) return null;
 for (const entry of queue) {
  const key = fallbackTupleKey(entry);
  if (triedTuples.has(key)) continue;
  const conn = usable(entry.connectionId, job.authorId, repo.projectId);
  if (!conn) {
   triedTuples.add(key);
   event(job.id, 'notice', `Skipping fallback ${entry.connectionId}/${entry.model}: connection is unavailable or unauthorized.`);
   continue;
  }
  if (conn.provider === 'agy' && !admin(author)) {
   triedTuples.add(key);
   event(job.id, 'notice', `Skipping fallback ${entry.connectionId}/${entry.model}: CLI providers require administrator access.`);
   continue;
  }
  let mr: Awaited<ReturnType<typeof runtime>>;
  try {
   mr = await runtime(conn.id);
  } catch {
   triedTuples.add(key);
   event(job.id, 'notice', `Skipping fallback ${entry.connectionId}/${entry.model}: connection runtime could not be loaded.`);
   continue;
  }
  const providerIsCli = conn.provider === 'agy' || isCliProvider(mr, conn.provider);
  if (providerIsCli && !admin(author)) {
   triedTuples.add(key);
   event(job.id, 'notice', `Skipping fallback ${entry.connectionId}/${entry.model}: CLI providers require administrator access.`);
   continue;
  }
  const model = mr.getModel(conn.provider, entry.model);
  if (!model) {
   triedTuples.add(key);
   event(job.id, 'notice', `Skipping fallback ${entry.connectionId}/${entry.model}: model is unavailable.`);
   continue;
  }
  const modelIsCli = isCliModel(model);
  if (modelIsCli && !admin(author)) {
   triedTuples.add(key);
   event(job.id, 'notice', `Skipping fallback ${entry.connectionId}/${entry.model}: CLI models require administrator access.`);
   continue;
  }
  return { entry, conn, model, isCli: providerIsCli || modelIsCli };
 }
 return null;
}

export function runJob(job:Row){const work=(async()=>{await ensureOwnerIpc();return executeJob(job);})();runs.set(job.id,work);return work.finally(()=>{runs.delete(job.id);});}
function currentRoutingStage(job: Row) {
 if (!job.pipelineId) return true;
 const p = get('changePipelines', job.pipelineId);
 return p?.runId === job.pipelineRunId && p?.currentJobId === job.id && p?.status === 'running';
}
function blockRouting(job: Row, reason: string) {
 put('jobs',{id:job.id,status:'blocked',error:reason,workerRoute:{state:'blocked',reason}});
 event(job.id,'status','blocked');
 event(job.id,'notice',reason);
}
async function applyWorkerRoute(job: Row, change?: Row) {
 const context: RoutingContext = job.workerRouting;
 // A reviewAfter is tied to the exact revision that triggered it. Other
 // reviews use the most recent worker known to have published this source SHA.
 const writer = !context.implementationModel && context.role === 'review' && change && all('jobs').filter(j =>
  j.changeId === change.id && j.sourceSha === change.sourceSha && j.sourceSha !== j.baseSha &&
  !isReadOnlyJob(j) && j.model && ['completed','running'].includes(j.status)).sort((a,b) =>
    String(b.finished || b.updated).localeCompare(String(a.finished || a.updated)))[0];
 const route = await resolveWorkerRoute(job, {...context, implementationModel: context.implementationModel || (writer ? writer.model : undefined)});
 if (jobStopped(job.id)) return;
 if (!currentRoutingStage(job)) { blockRouting(job,'This task no longer belongs to the current pipeline stage. Resume the current pipeline.'); return; }
 if (route.state === 'blocked') { blockRouting(job,route.reason); return; }
 const selected = route.state === 'selected' ? route : null;
 const dispatched = put('jobs', {id:job.id,workerRoute:route,connectionId:selected?.connectionId ?? null,
  provider:selected?.provider ?? null,model:selected?.model ?? null,thinkingLevel:selected?.thinkingLevel ?? null});
 event(job.id,'notice',selected ? 'Worker model: '+selected.connectionId+' / '+selected.model+' / '+selected.thinkingLevel+' — '+selected.reason : route.reason);
 return dispatched;
}
async function executeJob(job:Row){active.set(job.id,null);try{if(job.workerRouting&&get('jobs',job.id)?.status!=='queued')return;job=put('jobs',{id:job.id,status:'running',started:new Date().toISOString(),error:null,restartPending:false});event(job.id,'status','running');const repo=get('repos',job.repoId)!,user=get('users',job.authorId);if(!repo||!user||!canOperate(user,repo.projectId)||user.disabled){if(job.workerRouting){blockRouting(job,'The job owner no longer has project access. Restore access before resuming.');return;}throw Error('The job owner no longer has access');}if(job.deploymentId){requireExternalAdmin(user);if(!currentConnectionJob(job))throw Error('Onboarding job is no longer current');}let change=job.changeId?get('changes',job.changeId):undefined;if(change){change=await refreshChange(change);if(change.status!=='open')throw Error('Change request is closed');if(job.workerRouting&&job.reviewSourceSha&&(change.sourceSha!==job.reviewSourceSha||change.targetSha!==job.reviewTargetSha)){blockRouting(job,'The reviewAfter revision has changed. Request a new review for the current source and target.');return;}if(!isReadOnlyJob(job)&&job.worktreePruned)throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');if(job.path&&!existsSync(job.path)){if(isReadOnlyJob(job)){job=put('jobs',{id:job.id,path:null,worktreePruned:true});}else{throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');}}if(job.path&&job.sourceSha&&await git(job.path,'branch','--show-current')===change.source)await git(job.path,'update-ref','--no-deref','HEAD',job.sourceSha);if(job.path&&await git(job.path,'rev-parse','HEAD')!==change.sourceSha)throw Error('This task workspace is behind the change source. Start a new linked task to preserve newer work.');job=put('jobs',{...job,sourceSha:change.sourceSha,targetSha:change.targetSha});}
 if(job.workerRouting?.role==='command-only'){const routed=await applyWorkerRoute(job,change);if(!routed)return;job=routed;}
 if(!isReadOnlyJob(job)&&job.worktreePruned)throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');
 if(!job.path){const targetBranch=(job.targetBranch&&job.targetBranch!=='auto')?job.targetBranch:undefined;const base=change?.sourceSha||(targetBranch?await revision(repo,targetBranch).catch(()=>revision(repo,repo.base)):await revision(repo,repo.base));const detached=isReadOnlyJob(job);const path=await locked(repo.id,()=>createWorktree(repo,job.id,base,job.title,{detached}));job=put('jobs',{...job,path,sourceSha:base,baseSha:base,targetSha:change?.targetSha,worktreePruned:false});}else if(!existsSync(job.path)){if(isReadOnlyJob(job)){const targetBranch=(job.targetBranch&&job.targetBranch!=='auto')?job.targetBranch:undefined;const base=change?.sourceSha||(targetBranch?await revision(repo,targetBranch).catch(()=>revision(repo,repo.base)):await revision(repo,repo.base));const path=await locked(repo.id,()=>createWorktree(repo,job.id,base,job.title,{detached:true}));job=put('jobs',{...job,path,sourceSha:base,baseSha:base,targetSha:change?.targetSha,worktreePruned:false});}else{throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');}}
 if(jobStopped(job.id))return;

 if(job.kind==='test'){const status=await runTests(job,repo);if(status==='cancelled')return;if(job.changeId)await maybeAutoMerge(job.changeId);if(job.pipelineMode!=='adaptive'){put('jobs',{id:job.id,status:status==='failed'?'failed':'completed',result:`Tests ${status.replace('_',' ')}`,finished:new Date().toISOString()});return;}const jobChecks=all('checks').filter(c=>c.jobId===job.id);const checkSummary=jobChecks.map(c=>{const tail=c.log?truncateText(c.log,DEFAULT_CHECK_LOG_TAIL,{fromTail:true}).text:'(no output)';return `Check ${c.id}: status=${c.status}${c.exitCode!==undefined?`, exitCode=${c.exitCode}`:''}\n${tail}`;}).join('\n\n');const basePrompt=job.basePrompt??job.prompt;job=put('jobs',{id:job.id,basePrompt,testOutcome:status,prompt:`Tests finished with status ${status}.\n${checkSummary}\nInspect the recorded test output above, report the result, then choose the next stage when Orchestra asks. Do not edit files.\n${basePrompt}`});}
 const connection=job.workerRouting?null:usable(job.connectionId,job.authorId,repo.projectId);if(!job.workerRouting&&!connection){put('jobs',{id:job.id,status:'blocked',error:'Provider connection is missing or access was revoked.'});return;}if(connection)job=put('jobs',{id:job.id,provider:connection.provider});
 if(job.kind==='conflict'&&change){const inMerge=await git(job.path,'rev-parse','-q','--verify','MERGE_HEAD').then(()=>true,()=>false);if(!inMerge){try{await git(job.path,'merge','--no-commit','--no-ff',change.targetSha);}catch{}}const basePrompt=job.basePrompt??job.prompt;job=put('jobs',{id:job.id,basePrompt,prompt:`Resolve the merge of target branch ${change.target} into this source branch. Resolve all conflicts, retain intended behavior, and test. Do not run git commands; Orchestra will commit the result.\n${basePrompt}`});}
 const project=get('projects',repo.projectId);
 const promptAlreadyHasMetadata=typeof job.prompt==='string'&&job.prompt.includes('\n\nProject metadata context (reference material):\n');
 const jobContext=await buildJobContext({job,change,project,promptAlreadyHasMetadata});
 job=put('jobs',{id:job.id,context:jobContext,promptPersisted:false});
 if(jobStopped(job.id))return;
 // Recheck after asynchronous worktree/tests/context setup, immediately before
 // minting the connection-bound capability. Never ask a legacy resolver.
 if(job.workerRouting){const routed=await applyWorkerRoute(job,change);if(!routed)return;job=routed;}
 const triedTuples = new Set<string>();
 if (!job.workerRouting && job.connectionId && job.model) {
  triedTuples.add(fallbackTupleKey({ connectionId: job.connectionId, model: job.model }));
 }
 const fallbackQueue: FallbackModelEntry[] = job.workerRouting ? [] : resolveFallbackChain(repo);
 let hops = 0;
 let activeResult = job.resumePhase === 'decision' && typeof job.result === 'string' ? job.result : '';
 let activeResultEmitted = Boolean(activeResult);
 let activeIsCli = job.provider === 'agy';
 if (!job.workerRouting && !activeIsCli && job.connectionId) {
  try {
   const mr = await runtime(job.connectionId);
   const m = job.model ? mr.getModel(job.provider, job.model) : undefined;
   activeIsCli = isCliProvider(mr, job.provider) || (m ? isCliModel(m) : false);
  } catch {
   // Worker will surface the runtime load failure cleanly.
  }
 }

 while (true) {
  if (jobStopped(job.id)) return;
  const hopUser = get('users', job.authorId);
  const hopRepo = get('repos', job.repoId);
  if (!hopRepo || !hopUser || hopUser.disabled || !canOperate(hopUser, hopRepo.projectId)) {
   if (job.workerRouting) {
    blockRouting(job, 'The job owner no longer has project access. Restore access before resuming.');
    return;
   }
   throw Error('The job owner no longer has access');
  }
  if (job.deploymentId) {
   requireExternalAdmin(hopUser);
   if (!currentConnectionJob(job)) {
    throw Error('Onboarding job is no longer current');
   }
  }
  if (change && get('changes', change.id)?.status !== 'open') {
   throw Error('Change request is closed');
  }
  if (!job.workerRouting) {
   const hopConn = usable(job.connectionId, job.authorId, hopRepo.projectId);
   if (!hopConn || hopConn.provider !== job.provider) {
    throw Error('Job owner or provider access was revoked');
   }
   if ((hopConn.provider === 'agy' || activeIsCli) && !admin(hopUser)) {
    throw Error('CLI providers are unavailable for isolated jobs');
   }
  }

  let routeFailure = '', failure = '';
  let failureDetail: WorkerFailureDetail | undefined;
  let exitError: Error | null = null;
  const workerToken = grantJobCapability({
   jobId: job.id,
   authorId: job.authorId,
   projectId: hopRepo.projectId,
   repoId: job.repoId,
   kind: job.kind,
   connectionId: job.connectionId,
   deploymentId: job.deploymentId,
   tools: Array.isArray(job.tools) ? job.tools : [],
   hostTerminal: Array.isArray(job.tools) && job.tools.includes('host_terminal')
  });
  const child = fork(new URL('../worker.ts', import.meta.url), [job.id], {
   cwd: job.path || process.cwd(),
   stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
   env: {
    ...process.env,
    PATH: process.env.PATH,
    HOME: process.env.HOME || '',
    RELAY_DATA_DIR: process.env.RELAY_DATA_DIR || dataDir,
    LANG: 'C.UTF-8',
    RELAY_STORE_ROLE: 'readonly',
    ORCHESTRA_JOB_ID: job.id,
    ORCHESTRA_JOB_TOKEN: workerToken,
    ORCHESTRA_OWNER_SOCKET: ownerSocketPath(dataDir)
   }
  });
  active.set(job.id, child);
  child.stderr?.on('data', b => event(job.id, 'notice', b.toString().slice(0, 4000)));
  child.on('message', (m: any) => {
   if (m.type === 'tool') recordToolCall('jobs', job.id);
   if (m.type === 'usage') recordActivity('jobs', job.id, job.connectionId, m.data?.usage);
   if (m.type === 'session') put('jobs', { id: job.id, sessionFile: m.data });
   else if (m.type === 'prompt_persisted') put('jobs', { id: job.id, promptPersisted: true });
   else if (m.type === 'sandbox_info') put('jobs', { id: job.id, ...(m.data?.image ? { image: m.data.image } : {}), ...(m.data?.imageId ? { imageId: m.data.imageId } : {}) });
   else if (m.type === 'failure') { failure = m.data; failureDetail = m.detail; }
   else if (m.type === 'worker_route_unavailable') routeFailure = m.data;
   else if (m.type === 'review' && change) {
    const existing = all('reviews').find(r => r.jobId === job.id && r.sourceSha === job.sourceSha && r.targetSha === job.targetSha);
    if (existing) put('reviews', { id: existing.id, body: m.data.body, verdict: m.data.verdict });
    else put('reviews', { changeId: change.id, jobId: job.id, sourceSha: job.sourceSha, targetSha: job.targetSha, body: m.data.body, verdict: m.data.verdict, ai: true, authorId: job.authorId });
   } else if (m.type === 'pipeline_decision') {
    put('jobs', { id: job.id, pipelineDecision: m.data });
    event(job.id, 'notice', `Next pipeline stage chosen: ${m.data?.stage}${m.data?.reason ? ` — ${m.data.reason}` : ''}`);
   } else if (m.type === 'result') {
    if (m.data) {
     activeResult = m.data;
     put('jobs', { id: job.id, result: activeResult });
     event(job.id, 'result', activeResult);
     activeResultEmitted = true;
    }
   } else event(job.id, m.type, m.data);
  });
  try {
   await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => code === 0 || jobStopped(job.id) ? resolve() : reject(Error(failure || `Worker exited ${signal || code}`)));
   });
  } catch (e) {
   exitError = e instanceof Error ? e : Error(String(e));
  } finally {
   revokeJobCapability(job.id);
   active.set(job.id, null);
  }
  if (jobStopped(job.id)) return;
  if (routeFailure && job.workerRouting) {
   blockRouting(job, routeFailure);
   return;
  }
  if (!exitError && !failure) break;

  const terminalError = Error(failure || exitError?.message || 'Worker failed');
  if (job.workerRouting) throw terminalError;

  const classification = classifyFallbackError(failureDetail);
  if (!classification.eligible) throw terminalError;

  if (hops >= MAX_FALLBACK_HOPS) {
   event(job.id, 'notice', `Fallback model limit reached (${MAX_FALLBACK_HOPS} switches); stopping automatic continuation.`);
   throw terminalError;
  }

  const preSwitchUser = get('users', job.authorId);
  const preSwitchRepo = get('repos', job.repoId);
  if (!preSwitchUser || preSwitchUser.disabled || !preSwitchRepo || !canOperate(preSwitchUser, preSwitchRepo.projectId)) {
   throw Error('Job owner or provider access was revoked');
  }

  const next = await pickNextEligibleFallback(job, preSwitchRepo, fallbackQueue, triedTuples);
  if (!next) {
   if (jobStopped(job.id)) return;
   const postCheckUser = get('users', job.authorId);
   const postCheckRepo = get('repos', job.repoId);
   if (!postCheckUser || postCheckUser.disabled || !postCheckRepo || !canOperate(postCheckUser, postCheckRepo.projectId)) {
    throw Error('Job owner or provider access was revoked');
   }
   if (hops > 0) {
    event(job.id, 'notice', `Fallback model chain exhausted after ${hops} switch${hops === 1 ? '' : 'es'}; no eligible fallback models remain.`);
   }
   throw terminalError;
  }

  // Re-verify stop/access/deployment state immediately before mutating the job row.
  if (jobStopped(job.id)) return;
  const switchUser = get('users', job.authorId);
  const switchRepo = get('repos', job.repoId);
  if (!switchUser || switchUser.disabled || !switchRepo || !canOperate(switchUser, switchRepo.projectId)) {
   throw Error('Job owner or provider access was revoked');
  }
  if (job.deploymentId) {
   requireExternalAdmin(switchUser);
   if (!currentConnectionJob(job)) {
    throw Error('Onboarding job is no longer current');
   }
  }
  if (next.isCli && !admin(switchUser)) {
   throw Error('CLI providers are unavailable for isolated jobs');
  }

  const prevConn = job.connectionId;
  const prevProvider = job.provider;
  const prevModel = job.model;
  const prevThinking = job.thinkingLevel as ThinkingLevel | undefined;
  const nextThinking = resolveFallbackThinkingLevel(
   next.model,
   next.entry.thinkingLevel,
   prevThinking,
   switchRepo.thinkingLevel as ThinkingLevel | undefined
  );
  const safeReason = String(redact(classification.reason)).slice(0, 300);
  const attemptRecord: FallbackModelAttempt = {
   at: new Date().toISOString(),
   from: { connectionId: prevConn, provider: prevProvider, model: prevModel, thinkingLevel: prevThinking },
   to: { connectionId: next.entry.connectionId, provider: next.conn.provider, model: next.model.id, thinkingLevel: nextThinking },
   code: classification.code,
   reason: safeReason,
   phase: classification.phase
  };
  const nextResumePhase = classification.phase === 'decision' ? 'decision' : null;
  const nextResumePrompt =
   classification.phase === 'decision'
    ? null
    : `[Automatic model fallback continuation]\nThe previous model (${prevConn}/${prevModel}) hit a ${classification.code} error. Continue from the current workspace and session transcript without repeating already completed actions.`;
  const existingAttempts = Array.isArray(job.fallbackAttempts) ? job.fallbackAttempts : [];
  triedTuples.add(fallbackTupleKey(next.entry));
  hops++;
  job = put('jobs', {
   id: job.id,
   ...(!job.initialModel
    ? {
       initialConnectionId: prevConn,
       initialProvider: prevProvider,
       initialModel: prevModel,
       initialThinkingLevel: prevThinking
      }
    : {}),
   connectionId: next.entry.connectionId,
   provider: next.conn.provider,
   model: next.model.id,
   thinkingLevel: nextThinking,
   fallbackAttempts: [...existingAttempts, attemptRecord].slice(-MAX_FALLBACK_ATTEMPTS_HISTORY),
   resumePhase: nextResumePhase,
   resumePrompt: nextResumePrompt
  });
  activeIsCli = next.isCli;
  event(
   job.id,
   'notice',
   `Fallback switch (${hops}/${MAX_FALLBACK_HOPS}): ${prevConn}/${prevModel} → ${next.entry.connectionId}/${next.model.id} (${classification.code}: ${safeReason})`
  );
 }

 const currentRepo=get('repos',job.repoId);const currentUser=get('users',job.authorId);const currentConnection=currentRepo?usable(job.connectionId,job.authorId,currentRepo.projectId):undefined;if(!currentRepo||!currentUser||currentUser.disabled||!canOperate(currentUser,currentRepo.projectId)||!currentConnection||currentConnection.provider!==job.provider){if(job.workerRouting){blockRouting(job,'Job owner or provider access was revoked. Resume to recheck the saved worker pool.');return;}throw Error('Job owner or provider access was revoked');}if((job.provider==='agy'||activeIsCli)&&!admin(currentUser))throw Error('CLI providers are unavailable for isolated jobs');
 if(job.deploymentId){requireExternalAdmin(currentUser);const d=get('externalDeployments',job.deploymentId);const c=d&&get('externalConnections',d.connectionId);if(c?.jobId!==job.id&&get('externalConnections',d?.pendingConnectionId)?.jobId!==job.id)throw Error('The agent did not submit a connection draft for this onboarding job');}
 else if(job.kind!=='review'&&job.kind!=='test'){await locked(currentRepo.id,async()=>{await stageJobChanges(job.path);if(await git(job.path,'diff','--cached','--name-only'))await git(job.path,'commit','-m',`Orchestra: ${job.title.replace(/[\r\n]/g,' ').slice(0,120)}`);const sha=await git(job.path,'rev-parse','HEAD');if(sha!==job.sourceSha){const sourceBranch=change?.source||((job.sourceBranch&&job.sourceBranch!=='auto')?job.sourceBranch:((await git(job.path,'branch','--show-current'))||worktreeBranchName(job.id,job.title)));const targetBranch=(job.targetBranch&&job.targetBranch!=='auto')?job.targetBranch:(change?.target||currentRepo.base);await publishJobBranch(currentRepo,job,sourceBranch,sha,change);emitBranchUpdated(currentRepo.id,sourceBranch);const existing=change?.source===sourceBranch;const cr=existing?await refreshChange(change!):await createChange(currentRepo,sourceBranch,targetBranch,job.title,job.authorId);change=put('changes',{...cr,originWorkflowId:job.workflowId});emitAutomation(existing?'change_updated':'change_created',change);job=put('jobs',{id:job.id,changeId:cr.id,sourceSha:sha,targetSha:cr.targetSha});}});
 if(shouldRunPostJobTests(job)){const testStatus=await runTests(job,currentRepo);if(jobStopped(job.id))return;if(change&&job.reviewAfter)queueRequestedReview(job,change,currentUser);if(job.autonomy==='auto'&&change&&testStatus==='passed'){await maybeAutoMerge(change.id);}}
 }else if(job.kind==='review'&&change&&!all('reviews').some(r=>r.jobId===job.id))put('reviews',{changeId:change.id,jobId:job.id,sourceSha:job.sourceSha,targetSha:job.targetSha,body:activeResult,verdict:'commented',authorId:job.authorId,ai:true});
 if(jobStopped(job.id))return;if(change)await maybeAutoMerge(change.id);put('jobs',{id:job.id,status:job.testOutcome==='failed'?'failed':'completed',result:activeResult,finished:new Date().toISOString(),resumePrompt:null,resumePhase:null,restartPending:false,restartDepth:0});if(activeResult&&!activeResultEmitted)event(job.id,'result',activeResult);event(job.id,'status','completed');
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
  if(source.workerRouting)throw Object.assign(Error('Start a new chat task to change the saved worker policy; Auto tasks cannot be forked.'),{statusCode:400});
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
  // Fork starts a clean independent job keeping the active model (no fallbackAttempts/initial*/resumePhase).
  const job=put('jobs',{id,repoId:repo.id,projectId:repo.projectId,agentId:source.agentId,authorId:user.id,kind:['review','test'].includes(source.kind)?'implement':source.kind||'implement',title:(title||`${source.title} (fork)`).slice(0,200),prompt:source.prompt,images:source.images,attachments:source.attachments,targetBranch:source.targetBranch,connectionId:source.connectionId,provider:source.provider,model:source.model,thinkingLevel:source.thinkingLevel,autonomy:source.autonomy,status:'idle',attempt:1,forkedFrom:source.id,path,sourceSha,baseSha,sessionFile});
  copyEvents(source.id,id);event(id,'notice',recreatedFromSha?`Forked from "${source.title}" (original workspace was pruned; recreated from saved commit)`:`Forked from "${source.title}"`);
  return job;
}
