import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { createAgentSession,createExtensionRuntime,SessionManager,SettingsManager,DefaultResourceLoader,createBashToolDefinition,type ResourceLoader } from '@earendil-works/pi-coding-agent';
import { connectionContract } from './external-contract.js';
import { connectionReference,draftSchema,saveConnectionDraft,requireExternalAdmin } from './external.js';
import { defineZodTool } from '../shared/tool-schema.js';
import { join,resolve } from 'node:path';
import { Type } from 'typebox';
import { mkdir } from 'node:fs/promises';
import { get,all,put,dataDir,event,eventBus,canOperate,admin,waitForStoreCondition } from './store.js';
import { protectExtensionProviderRegistrations,runtime,usable,isCliProvider,isCliModel } from './providers.js';
import { attachAgyBridge,createAgyToolBridge,type AgyToolSpec,type AgyTurnBridge } from './agy-bridge.js';
import { loadRuleTemplate } from './assistant-rules.js';
import { startSandbox,stopSandbox,dockerExec } from './docker.js';
import { defaultSandboxImage } from './sandbox-image.js';
import { proposeAction } from './admin-control.js';
import { workerCall } from './owner-client.js';
// Worker mutations are routed through the owner IPC when this process was spawned
// as a job worker (ORCHESTRA_JOB_ID set with a per-job capability token). Direct
// store writes are read-only-blocked there; the owner validates job scope.
const workerJobId = process.env.ORCHESTRA_JOB_ID || '';
const workerUsesOwnerIpc = Boolean(workerJobId && process.env.ORCHESTRA_JOB_TOKEN && process.env.ORCHESTRA_OWNER_SOCKET);
import { connectMcpServers,selectRuntimeMcpServers,type ActiveMcpSession } from './mcp.js';
import { PIPELINE_DECISIONS,adaptiveStagePrompt } from './pipeline-stages.js';
import { formatPromptsAndSkills } from './agent-context.js';
import { WorkerClassifiedError, extractProviderErrorMetadata, isNonProviderError, markNonProviderError, type WorkerFailureDetail } from './fallback-error-classifier.js';
const id=process.argv[2],job=get('jobs',id)!,repo=get('repos',job.repoId)!;
if(job?.path){try{process.chdir(job.path);}catch{}}
let session:any;let mcpSession:ActiveMcpSession|undefined;let agyBridge:AgyTurnBridge|undefined;const container=`relay-job-${id}`;
let finishing=false;
let stopRevocationWatch:(()=>void)|undefined;
let shutdownPromise:Promise<never>|null=null;
const shutdown=(abortSession:boolean)=>{
 if(shutdownPromise)return shutdownPromise;
 finishing=true;
 stopRevocationWatch?.();
 shutdownPromise=(async()=>{
  if(abortSession)await Promise.resolve(session?.abort()).catch(()=>{});
  await Promise.allSettled([agyBridge?.close(),mcpSession?.close(),stopSandbox(container)]);
  process.exit(0);
 })();
 return shutdownPromise;
};
process.on('disconnect',()=>{if(!finishing)void shutdown(false);});
process.on('SIGTERM',()=>{void shutdown(true);});
const send=(type:string,data:any)=>process.send?.({type,data});
const sendFailure=(message:string,detail:WorkerFailureDetail)=>process.send?.({type:'failure',data:message,detail});
let phase:WorkerFailureDetail['phase']='startup';
let revocationError:unknown=null;
const classified=(source:WorkerFailureDetail['source'],message:string,extra?:Partial<Omit<WorkerFailureDetail,'source'|'message'|'fromProvider'>>)=>new WorkerClassifiedError(message,{source,phase:extra?.phase??phase,message,fromProvider:source==='provider'||source==='provider_decision',...extra});
process.on('message',async(m:any)=>{try{if(m.type==='cancel'){await shutdown(true);}else if(m.type==='update_settings'){if(!job.workerRouting&&m.thinkingLevel&&session?.setThinkingLevel)session.setThinkingLevel(m.thinkingLevel);}else if(m.type==='steer')await session?.steer(m.text,m.images);else if(m.type==='followup')await session?.followUp(m.text,m.images);}catch(e){send('notice',String(e))}});
try {
 // Only active administrators may run CLI/Agy models in job workers: the CLI
 // executes on the host while repository commands stay inside the Docker sandbox
 // via `createAgyToolBridge`. Non-admins and revoked/demoted authors must fail
 // closed before starting any sandbox or invoking any CLI.
 let isCliJob=false;
 let routedConfig: string | undefined;
 const routeUnavailable=(message:string):never=>{
  if(job.workerRouting)send('worker_route_unavailable',message+' Resume to recheck the saved worker pool.');
  throw classified('route',message);
 };
 const checkConnection=(requireAdmin=isCliJob)=>{
  const author=get('users',job.authorId);
  const connection=usable(job.connectionId,job.authorId,repo.projectId);
  if(!author||author.disabled||!canOperate(author,repo.projectId)||!connection||connection.provider!==job.provider){
   if(job.workerRouting)routeUnavailable('Job owner or provider access was revoked.');
   throw classified('auth','Job owner or provider access was revoked.');
  }
  if(job.workerRouting && (get('repos',job.repoId)?.projectId!==job.projectId ||
    (routedConfig!==undefined && JSON.stringify(connection.config ?? null)!==routedConfig)))
   routeUnavailable('Repository or provider configuration changed.');
  if((requireAdmin||connection.provider==='agy')&&!admin(author)){
   if(job.workerRouting)routeUnavailable('CLI providers are unavailable for isolated jobs.');
   throw classified('auth','CLI providers are unavailable for isolated jobs.');
  }
  if(get('jobs',job.id)?.status==='cancelled')
   throw classified('aborted','Job was cancelled',{stopReason:'aborted'});
  return {author,connection};
 };
 const checkRuntimeAccess=()=>{
  try{
   return checkConnection(isCliJob);
  }catch(err){
   if(!revocationError)revocationError=err;
   void Promise.resolve(session?.abort()).catch(()=>{});
   throw err;
  }
 };
 const initialConnection=checkConnection().connection;
 if(job.workerRouting)routedConfig=JSON.stringify(initialConnection.config ?? null);
 const mr=await runtime(job.connectionId).catch(error=>{
  if(job.workerRouting)throw routeUnavailable('The selected worker connection could not be loaded.');
  throw classified('model',String(error));
 });
 const {author:runtimeAuthor,connection:runtimeConn}=checkConnection();
 if(runtimeConn.provider==='agy'||isCliProvider(mr,job.provider)){
  isCliJob=true;
  if(!admin(runtimeAuthor)){if(job.workerRouting)routeUnavailable('CLI providers are unavailable for isolated jobs.');throw classified('auth','CLI providers are unavailable for isolated jobs.');}
 }
 const model=job.workerRouting ? mr.getPhysicalModel(job.provider,job.model) : mr.getModel(job.provider,job.model);
 if(!model){if(job.workerRouting)routeUnavailable('Selected model is not available.');throw classified('model','Selected model is not available.');}
 if(job.workerRouting && (!mr.getModels(job.provider).some(m=>m.id===job.model) || !getSupportedThinkingLevels(model).includes(job.thinkingLevel))) {
  routeUnavailable('The saved worker model or effort is no longer available.');
 }
 // A runtime may resolve a model not present in its enumeration. Check the
 // exact selection too, before creating any sandbox or agent session.
 if(isCliModel(model)){
  isCliJob=true;
  checkConnection(true);
 }
 if(job.workerRouting){
  // Pi can resolve virtual models and extensions can select another provider.
  // Check the physical tuple at the request boundary as well as session startup.
  const stream=mr.streamSimple.bind(mr);
  mr.streamSimple=(selected,context,options)=>{
   checkRuntimeAccess();
   if(selected.provider!==job.provider || selected.id!==job.model || selected.api!==model.api || selected.baseUrl!==model.baseUrl)
    throw routeUnavailable('A request attempted to use a model outside the selected worker route.');
   return stream(selected,context,options);
  };
 }
 const sandboxImage=repo.image||defaultSandboxImage();const sandboxInfo=await startSandbox(container,job.path,sandboxImage,['review','test'].includes(job.kind)||!!job.deploymentId,{cacheKey:repo.self?'self':repo.id}).catch(err=>{throw classified('sandbox',String(err));});send('sandbox_info',{image:sandboxImage,imageId:sandboxInfo?.imageId});send('notice','Isolated workspace ready');
 checkConnection(isCliJob);
 const resources=(job.deploymentId||job.kind==='test')?[]:all('resources').filter(x=>(!x.projectId||x.projectId===repo.projectId)&&x.active);
 const {promptSection,skillSection,indexedSkills}=formatPromptsAndSkills(resources,{hasSkillTool:!job.deploymentId&&job.kind!=='test',includeSkillsInlineMaxChars:1200,totalSkillBudgetChars:3600});
 const resourceBlock=[promptSection,skillSection].filter(Boolean).join('\n\n');
 const agent=job.agentId?get('agents',job.agentId):undefined;
 const agentTools:string[]=job.tools||agent?.tools||['workspace','propose_resource','propose_workflow'];
 const enableWorkspace=agentTools.includes('workspace');
 const enableHostTerminal=job.kind==='system'||agent?.kind==='system'||agentTools.includes('host_terminal');
 if(enableHostTerminal){const author=get('users',job.authorId);if(!author||author.disabled||!admin(author))throw classified('auth','System jobs require an active administrator');}
 const activeMcpServerIds:string[]|undefined=job.mcpServers||agent?.mcpServers;
 const selectedMcpServers=job.deploymentId?[]:selectRuntimeMcpServers(all('mcpServers'),{projectId:repo.projectId,target:'jobs',ids:activeMcpServerIds});
 mcpSession=await connectMcpServers(selectedMcpServers,server=>{
  checkRuntimeAccess();
  if(!job.mcpServers&&agent){
   const liveAgent=get('agents',agent.id);
   if(!liveAgent||(liveAgent.projectId&&liveAgent.projectId!==repo.projectId)||(liveAgent.mcpServers!==undefined&&!liveAgent.mcpServers.includes(server.id))){
    throw classified('mcp','Agent MCP server access changed; start a new task');
   }
  }
  const current=get('mcpServers',server.id);
  const targets=Array.isArray(current?.targets)&&current.targets.length?current.targets:['chat','jobs'];
  if(!current?.enabled||current.updated!==server.updated||(current.projectId&&current.projectId!==repo.projectId)||(!current.projectId&&Array.isArray(current.excludedProjectIds)&&current.excludedProjectIds.includes(repo.projectId))||!targets.includes('jobs'))throw classified('mcp','MCP configuration changed or was disabled; start a new task');
 }).catch(err=>{if(err instanceof WorkerClassifiedError)throw err;throw classified('mcp',String(err));});

 const systemModeText=enableHostTerminal?'\nYou are operating in system mode. You have access to the host_terminal tool to propose bash terminal commands on the host machine. Every host command is paused and requires administrator approval in Orchestra before execution.':'';
 const mcpText=mcpSession.tools?.length?`\nYou have access to external tools from enabled MCP servers: ${mcpSession.tools.map((t:any)=>t.name).join(', ')}.`:'' ;
 const agentInstructions=agent?.systemPrompt||agent?.instructions;
 const prompt=`You are Orchestra, an autonomous software engineering collaborator. ${enableWorkspace?'Work only in /workspace using the workspace tool. Describe evidence, remaining issues and tests honestly.':''} You cannot merge, change app permissions, or activate extensions. Do not modify .git. ${job.deploymentId?'Author a deployment connection only; do not implement repository changes or run tests.':job.kind==='review'?'Review without edits. Report findings with file paths, lines, severity and rationale.':'Implement the requested work carefully and run relevant tests.'}${job.deploymentId?`\n${connectionContract}${connectionReference(job.deploymentId)}`:''}${resourceBlock?`\n${resourceBlock}`:''}${agent&&agentInstructions?`\n\nAgent "${agent.name}" instructions:\n${agentInstructions}`:''}${systemModeText}${mcpText}`;
 let loader:ResourceLoader={getExtensions:()=>({extensions:[],errors:[],runtime:createExtensionRuntime()}),getSkills:()=>({skills:[],diagnostics:[]}),getPrompts:()=>({prompts:[],diagnostics:[]}),getThemes:()=>({themes:[],diagnostics:[]}),getAgentsFiles:()=>({agentsFiles:[]}),getSystemPrompt:()=>prompt,getSystemPromptSource:()=>undefined,getAppendSystemPrompt:()=>[],getAppendSystemPromptSources:()=>[],extendResources:()=>{},reload:async()=>{}};
 const ext=resources.filter(x=>x.kind==='extension').map(x=>x.path).filter(Boolean);
 if(ext.length){const l=new DefaultResourceLoader({cwd:job.path,agentDir:join(dataDir,'pi'),noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,additionalExtensionPaths:ext,systemPromptOverride:()=>prompt});await l.reload();protectExtensionProviderRegistrations(l.getExtensions().runtime.pendingProviderRegistrations,mr);loader=l;}
 await mkdir(join(dataDir,'sessions',id),{recursive:true});
 const manager=job.sessionFile?SessionManager.open(job.sessionFile):SessionManager.create(job.path,join(dataDir,'sessions',id));
 const additionalTools:any[]=[];
 if(agentTools.includes('propose_resource')){
  additionalTools.push({
   name:'propose_resource',label:'Propose resource',description:'Save a versioned draft prompt, skill, or Pi TypeScript extension for this project. Activation is controlled by the dashboard.',parameters:Type.Object({name:Type.String(),kind:Type.Union([Type.Literal('prompt'),Type.Literal('skill'),Type.Literal('extension')]),content:Type.String()}),
   execute:async (_id:string,args:any)=>{const r=(workerUsesOwnerIpc?await workerCall('putResource',{name:args?.name,kind:args?.kind,content:args?.content}):put('resources',{...args,projectId:repo.projectId,authorId:job.authorId,active:false,version:all('resources').filter(r=>r.projectId===repo.projectId&&r.name===args.name).length+1,jobId:id})) as any;return {content:[{type:'text',text:`Draft ${r.id} saved. An authorized user must activate it.`}],details:{id:r.id}};}
  });
 }
 if(agentTools.includes('propose_workflow')){
  additionalTools.push({
   name:'propose_workflow',label:'Propose workflow',description:'Save a disabled workflow draft. A user must enable it in the dashboard.',parameters:Type.Object({name:Type.String(),prompt:Type.String(),kind:Type.Union(['implement','review','address','conflict','test','coverage','improve','adapt','system'].map(x=>Type.Literal(x))),trigger:Type.Union(['schedule','change_created','change_updated','comment','conflict','test_failed'].map(x=>Type.Literal(x))),intervalMinutes:Type.Optional(Type.Number({minimum:5}))}),
   execute:async (_id:string,args:any)=>{const wfArgs:any={name:args?.name,prompt:args?.prompt,kind:args?.kind,trigger:args?.trigger,intervalMinutes:args?.intervalMinutes};for(const k of ['workspaceSessionId','workspaceTurnId','projectThreadId','parentProjectThreadId','parentThreadId','parentRunId','projectRunId','projectThreadId'] as const){if((job as any)[k]!==undefined)wfArgs[k]=(job as any)[k];}const r=(workerUsesOwnerIpc?await workerCall('putWorkflow',wfArgs):put('workflows',{...args,projectId:repo.projectId,repoId:repo.id,authorId:job.authorId,enabled:false,autonomy:'prepare',intervalMinutes:args.intervalMinutes||60,nextRun:Date.now()+(args.intervalMinutes||60)*60000,jobId:id,...(job.workspaceSessionId?{workspaceSessionId:job.workspaceSessionId}:{}),...(job.workspaceTurnId?{workspaceTurnId:job.workspaceTurnId}:{}),...(job.projectThreadId?{projectThreadId:job.projectThreadId}:{}),...(job.parentProjectThreadId?{parentProjectThreadId:job.parentProjectThreadId}:{}),...(job.parentThreadId?{parentThreadId:job.parentThreadId}:{}),...(job.parentRunId?{parentRunId:job.parentRunId}:{}),...(job.projectRunId?{projectRunId:job.projectRunId}:{})})) as any;return {content:[{type:'text',text:`Workflow draft ${r.id} saved for review.`}],details:{id:r.id}};}
  });
 }
 if(enableHostTerminal){
  additionalTools.push({
   name:'host_terminal',label:'Host terminal (requires approval)',description:'Run a bash terminal command directly on the host system. Every command is proposed as an administrative action and pauses execution until approved by an administrator.',
   parameters:Type.Object({command:Type.String({description:'Bash command line to execute on host'}),reason:Type.String({description:'Clear reason why this host command is required'}),cwd:Type.Optional(Type.String({description:'Host directory (defaults to repository workspace)'})),timeout:Type.Optional(Type.Number({description:'Timeout in seconds (max 1800)'}))}),
   execute:async(_callId:string,args:any,signal?:AbortSignal)=>{
    const user=get('users',job.authorId);if(!user||user.disabled)throw Error('Job author unavailable');
    const cwd=args.cwd||job.path||resolve('.');
    const timeout=Math.min(Math.max(1,Number(args.timeout)||120),1800);
    const action=(workerUsesOwnerIpc?await workerCall('proposeHostAction',{command:args.command,reason:args.reason,cwd,timeout}):(()=>{const a=proposeAction(job.authorId,args.reason,{kind:'host',command:args.command,cwd,timeout});put('adminActions',{id:a.id,jobId:job.id});event(job.id,'action_proposed',{actionId:a.id,command:args.command,reason:args.reason});return a;})()) as any;
    send('notice',`Host command proposed (Action ${action.id}): "${args.command}". Awaiting administrator approval in Approvals dashboard...`);
    const decisionResult=await waitForStoreCondition({
     kinds:['adminActions','jobs'],
     fallbackIntervalMs:500,
     signal,
     check:()=>{
      const cur=get('adminActions',action.id);
      if(!cur)throw Error('Action proposal was removed');
      if(cur.status==='completed'){
       return {content:[{type:'text',text:cur.result||cur.log||'Command completed successfully.'}],details:{actionId:action.id,output:cur.result||cur.log}};
      }
      if(cur.status==='rejected'){
       return {isError:true,content:[{type:'text',text:'Host command was rejected by administrator.'}],details:{actionId:action.id}};
      }
      if(cur.status==='failed'||cur.status==='interrupted'){
       return {isError:true,content:[{type:'text',text:`Host command failed: ${cur.error||cur.log||'Unknown error'}`}],details:{actionId:action.id,error:cur.error}};
      }
      if(get('jobs',job.id)?.status==='cancelled'){
       throw Error('Job was cancelled');
      }
      return undefined;
     }
    });
    if(!decisionResult)throw Error('Job was cancelled');
    return decisionResult;
   }
  });
 }
 if(mcpSession.tools?.length){
  additionalTools.push(...mcpSession.tools);
 }
 if(indexedSkills.length&&!job.deploymentId){
  additionalTools.push({
   name:'use_skill',label:'Use skill',description:'Load full instructions for an active project/workspace skill by name or ID.',parameters:Type.Object({nameOrId:Type.String()}),
   execute:async(_id:string,args:any)=>{const skill=indexedSkills.find(s=>s.id===args.nameOrId||s.name===args.nameOrId);if(!skill)throw Error(`Skill "${args.nameOrId}" not found`);return {content:[{type:'text',text:JSON.stringify({id:skill.id,name:skill.name,description:skill.description,content:skill.content})}],details:{id:skill.id}};}
  });
 }
 if(job.deploymentId){additionalTools.length=0;additionalTools.push(defineZodTool({name:'propose_deployment_connection',label:'Propose deployment connection',description:'Save an unapproved, immutable host connection draft. This never executes the connection or authorizes operations.',parameters:draftSchema,execute:async(_id,args)=>{const c=(workerUsesOwnerIpc?await workerCall('proposeConnectionDraft',{deploymentId:job.deploymentId,content:args?.content,notes:args?.notes,checkoutPaths:args?.checkoutPaths}):(()=>{const user=get('users',job.authorId);if(!user)throw Error('Job owner unavailable');requireExternalAdmin(user);return saveConnectionDraft(job.deploymentId,args,user,id);})()) as any;return {content:[{type:'text',text:`Draft ${c.id} saved, digest ${c.digest}. Administrator review is required before any host execution.`}],details:{id:c.id,digest:c.digest}};}}));}
 const planningStage=['design','research'].includes(job.pipelineStage);
 const adaptiveStage=job.pipelineMode==='adaptive'&&job.pipelineId&&job.pipelineStage;
 let decision:any=null;let choosingNext=false;
 if(adaptiveStage)additionalTools.push({name:'choose_next_stage',label:'Choose next pipeline stage',description:`Choose the follow-up stage of this adaptive Orchestra pipeline once your ${job.pipelineStage} stage is complete. Orchestra validates the choice: done is rejected until an approved review and passing tests exist for the current revision.`,parameters:Type.Object({stage:Type.Union(PIPELINE_DECISIONS.map(x=>Type.Literal(x))),reason:Type.String({description:'Why this stage is the right follow-up'}),prompt:Type.Optional(Type.String({description:'Optional focused instructions for the next stage agent'}))}),execute:async(_id:string,args:any)=>{if(!choosingNext||decision)throw Error('Choose once, only after Orchestra requests the follow-up.');if(!String(args.reason||'').trim())throw Error('A transition reason is required');decision={stage:args.stage,reason:String(args.reason||'').slice(0,2000),prompt:args.prompt?String(args.prompt).slice(0,4000):undefined};send('pipeline_decision',decision);return {content:[{type:'text',text:`Next stage recorded: ${args.stage}. Finish your turn now.`}],details:decision};}});
 if(job.kind==='review'&&!planningStage)additionalTools.push({name:'submit_review',label:'Submit review',description:'Record your final review against these exact revisions. Approve only when there are no unresolved correctness concerns.',parameters:Type.Object({body:Type.String(),verdict:Type.Union([Type.Literal('approved'),Type.Literal('changes_requested'),Type.Literal('commented')])}),execute:async(_id:string,args:any)=>{send('review',args);return {content:[{type:'text',text:'Review recorded.'}],details:{}};}});
 const shell=createBashToolDefinition('/workspace',{exposeSessionEnvironment:false,operations:{exec:async(cmd,_cwd,options)=>{const {author:user}=checkRuntimeAccess();if(job.deploymentId)requireExternalAdmin(user);return dockerExec(container,cmd,options.onData,options.signal,options.timeout).catch(err=>{if(err instanceof WorkerClassifiedError)throw err;throw markNonProviderError(err instanceof Error?err:Error(String(err)));})}}});shell.name='workspace';shell.description='Run bash inside the isolated repository container. Use shell commands to read, edit, and test files in /workspace.';
 const activeToolNames=[...(enableWorkspace?['workspace']:[]),...additionalTools.map(t=>t.name),...loader.getExtensions().extensions.flatMap(e=>[...e.tools.keys()])];
 const activeCustomTools=[...(enableWorkspace?[shell as any]:[]),...additionalTools];
 ({session}=await createAgentSession({cwd:job.path,agentDir:join(dataDir,'pi'),modelRuntime:mr,model,...(job.workerRouting?{thinkingLevel:job.thinkingLevel}:{}),resourceLoader:loader,tools:activeToolNames,customTools:activeCustomTools,sessionManager:manager,settingsManager:SettingsManager.inMemory({retry:{enabled:true,maxRetries:2}})}));
 send('session',manager.getSessionFile());
 const {connection}=checkConnection(isCliJob);
 if(connection.provider==='agy'||(model as any).api==='agy-runner'){
  const extTools:AgyToolSpec[]=loader.getExtensions().extensions.flatMap(e=>[...e.tools.values()].map(rt=>({
   name:rt.definition.name,
   label:rt.definition.label,
   description:rt.definition.description,
   parameters:rt.definition.parameters,
   execute:(callId,args,sig)=>rt.definition.execute(callId,args,sig,undefined,undefined as any)
  })));
  const rawBridgeTools:AgyToolSpec[]=[...activeCustomTools,...extTools];
  const bridgeTools:AgyToolSpec[]=rawBridgeTools.map(t=>adaptiveStage?{
   ...t,
   execute:async(callId:string,args:any,sig?:AbortSignal)=>{
    if(choosingNext&&t.name!=='choose_next_stage')throw Error('Stage work is complete. Call choose_next_stage now; do not invoke other tools.');
    return t.execute(callId,args,sig);
   }
  }:t);
  const workerRules=loadRuleTemplate('job-worker');
  agyBridge=await createAgyToolBridge({
   tools:bridgeTools,
   systemPrompt:`${workerRules}\n\n${prompt}`,
   toolGuidance:[
    '## Orchestra Task Worker MCP Tools',
    `All Orchestra task tools (${bridgeTools.map(t=>`\`${t.name}\``).join(', ')}) are mounted on your \`orchestra_tools\` MCP server.`,
    'Use the `workspace` MCP tool for all repository reads, edits, builds, and tests in `/workspace` instead of touching the host filesystem.',
    ...(adaptiveStage?['Call `choose_next_stage` when prompted by Orchestra after finishing this stage.']:[]),
    ...(job.kind==='review'&&!planningStage?['End your review by calling `submit_review`.']:[])
   ].join('\n'),
   authorize:()=>{checkRuntimeAccess();},
   onToolStart:({toolCallId,name,args})=>send('tool',{toolCallId,name,args}),
   onToolEnd:({toolCallId,name,result,isError,durationMs})=>send('tool_result',{toolCallId,name,result,isError,durationMs})
  });
  attachAgyBridge(mr,agyBridge);
 }
 let streamedThinking = '';
 session.subscribe((e:any)=>{
  if(e.type==='message_end'&&e.message?.role==='user'){
   send('prompt_persisted',true);
  }
  else if(e.type==='message_update'){
   if(e.assistantMessageEvent.type==='text_delta')send('text',e.assistantMessageEvent.delta);
   else if(e.assistantMessageEvent.type==='thinking_delta'){
    streamedThinking += e.assistantMessageEvent.delta;
    send('thinking',e.assistantMessageEvent.delta);
   }
   else if(e.assistantMessageEvent.type==='thinking_end'){
    if(!streamedThinking && e.assistantMessageEvent.content){
     streamedThinking = e.assistantMessageEvent.content;
     send('thinking',e.assistantMessageEvent.content);
    }
   }
  }
  else if(e.type==='tool_execution_start')send('tool',{toolCallId:e.toolCallId,name:e.toolName,args:e.args});
  else if(e.type==='tool_execution_update')send('tool_update',{toolCallId:e.toolCallId,name:e.toolName,args:e.args,partialResult:e.partialResult});
  else if(e.type==='tool_execution_end')send('tool_result',{toolCallId:e.toolCallId,name:e.toolName,result:e.result,isError:e.isError,durationMs:e.durationMs});
  else if(e.type==='message_end'&&e.message.role==='assistant'){
   send('usage',{usage:e.message.usage,stopReason:e.message.stopReason});
   const fullText=e.message.content?.filter((c:any)=>c.type==='text').map((c:any)=>c.text).join('')||'';
   if(fullText)send('final_text',fullText);
   const thinkingBlocks=e.message.content?.filter((c:any)=>c.type==='thinking').map((c:any)=>c.thinking).join('')||'';
   if(thinkingBlocks && !streamedThinking){
    send('thinking',thinkingBlocks);
   }
   streamedThinking = '';
  }
 });
 const matchesModel = (current: any, target: any) =>
  current?.provider === target.provider &&
  current?.id === target.id &&
  current?.api === target.api &&
  current?.baseUrl === target.baseUrl;
 if(job.workerRouting) {
  // Transcripts can restore their earlier model and effort (and omit api/baseUrl/connectionId).
  // Set the validated model object from this connection whenever the reference differs.
  if(session.model !== model) {
   try { await session.setModel(model); }
   catch { routeUnavailable('The selected worker session could not load its provider model.'); }
  }
  session.setThinkingLevel(job.thinkingLevel);
  if(!matchesModel(session.model, model) || session.thinkingLevel!==job.thinkingLevel) {
   routeUnavailable('The worker session could not apply the selected model and effort.');
  }
 } else {
  if(session.model !== model) {
   try { await session.setModel(model); }
   catch(err) { throw classified('model',`Could not switch session to model ${job.provider}/${job.model}: ${String(err)}`); }
  }
  if(!matchesModel(session.model, model)) {
   throw classified('model',`Session could not apply model ${job.provider}/${job.model}`);
  }
  const supported = getSupportedThinkingLevels(model);
  if(model.reasoning) {
   const desired = job.thinkingLevel || repo.thinkingLevel || 'medium';
   const effectiveThinking = supported.includes(desired)
    ? desired
    : (desired === 'off'
     ? (supported[0] ?? 'off')
     : (supported.includes('medium') ? 'medium' : (supported[0] ?? 'off')));
   session.setThinkingLevel(effectiveThinking);
  } else if(session.thinkingLevel && session.thinkingLevel !== 'off') {
   session.setThinkingLevel('off');
  }
 }
 const hasPriorUserMessage=manager.getEntries().some((e:any)=>e.type==='message'&&e.message?.role==='user');
 const promptImages=!(job.resumePrompt&&hasPriorUserMessage)?job.images?.map((img:any)=>({type:'image' as const,data:img.data,mimeType:img.mimeType||'image/png'})):undefined;
 const ctx=job.context||'';
 const entryText=(e:any)=>{if(e.type!=='message'||e.message?.role!=='user')return '';const c=e.message.content;if(typeof c==='string')return c;if(Array.isArray(c))return c.filter((p:any)=>p.type==='text').map((p:any)=>p.text||'').join('\n');return '';};
 const alreadyHasContext=Boolean(job.resumePrompt&&ctx&&manager.getEntries().some((e:any)=>entryText(e).includes(ctx)));
 const suffix=job.kind==='review'&&!planningStage?'\nUse submit_review to record your final verdict.':job.kind==='adapt'?'\nUse propose_resource and propose_workflow to save changes as drafts. For modifications to Orchestra itself, edit source code as an ordinary change request.':'';
 const bodyPrompt=job.resumePrompt||job.prompt;
 const fullPrompt=!ctx||alreadyHasContext?`${bodyPrompt}${suffix}`:`${job.resumePrompt?'Updated context:\n':''}${ctx}\n\n${bodyPrompt}${suffix}`;
 const onRevocationChange=(ev:any)=>{
  if(!finishing&&ev&&(ev.kind==='users'||ev.kind==='connections'||ev.kind==='jobs')){
   try{checkRuntimeAccess();}catch{}
  }
 };
 eventBus.on('change',onRevocationChange);
 const revocationTimer=setInterval(()=>{
  if(finishing)return;
  try{checkRuntimeAccess();}catch{}
 },500);
 revocationTimer.unref?.();
 stopRevocationWatch=()=>{
  eventBus.off('change',onRevocationChange);
  clearInterval(revocationTimer);
 };
 const runSessionPrompt=async(text:string,opts?:any)=>{
  try{await session.prompt(text,opts);}
  catch(err){
   if(revocationError)throw revocationError;
   if(get('jobs',job.id)?.status==='cancelled')throw classified('aborted','Job was cancelled',{stopReason:'aborted'});
   if(err instanceof WorkerClassifiedError)throw err;
   if(isNonProviderError(err))throw classified('tool',String(err));
   throw classified('unknown',String(err));
  }
 };
 const decisionOnly=Boolean(adaptiveStage&&job.resumePhase==='decision');
 if(!decisionOnly){
  phase='prompt';
  checkRuntimeAccess();
  await runSessionPrompt(fullPrompt,promptImages?.length?{images:promptImages}:undefined);
  if(revocationError)throw revocationError;
  checkRuntimeAccess();
  const last=session.messages.filter((m:any)=>m.role==='assistant').at(-1);
  if(last?.stopReason==='error'){
   if(job.workerRouting)routeUnavailable('The selected provider request failed. Check this connection and model before resuming.');
   const meta=extractProviderErrorMetadata(last,'Provider request did not complete');
   throw new WorkerClassifiedError(meta.message,{source:'provider',phase:'prompt',stopReason:'error',...meta,fromProvider:true});
  }
  if(last?.stopReason==='aborted'){
   throw classified('aborted',last.errorMessage||'Provider request was aborted',{stopReason:'aborted'});
  }
  const finalRes=session.getLastAssistantText();
  if(finalRes)send('result',finalRes);
 }
 // Orchestra asks the stage agent for its follow-up once the stage work is done.
 phase='decision';
 choosingNext=true;if(adaptiveStage)session.setActiveToolsByName(['choose_next_stage']);
 for(let attempt=0;adaptiveStage&&!decision&&attempt<2;attempt++){
  checkRuntimeAccess();
  await runSessionPrompt(`Orchestra: the ${job.pipelineStage} stage has finished. ${adaptiveStagePrompt(job.pipelineStage)} Call choose_next_stage now; do not do further work.`);
  if(revocationError)throw revocationError;
  checkRuntimeAccess();
  const l=session.messages.filter((m:any)=>m.role==='assistant').at(-1);
  if(l?.stopReason==='error'){
   if(job.workerRouting)routeUnavailable('The selected provider request failed while choosing the next pipeline stage. Check this connection and model before resuming.');
   const meta=extractProviderErrorMetadata(l,'Provider request did not complete during stage decision');
   throw new WorkerClassifiedError(meta.message,{source:'provider_decision',phase:'decision',stopReason:'error',...meta,fromProvider:true});
  }
  if(l?.stopReason==='aborted'){
   throw classified('aborted',l.errorMessage||'Stage decision was aborted',{stopReason:'aborted'});
  }
 }
 phase='finalize';
 if(revocationError)throw revocationError;
 checkRuntimeAccess();
}catch(e){
 if(!finishing){
  if(revocationError){
   const revMsg=revocationError instanceof Error?revocationError.message:String(revocationError);
   const revDetail:WorkerFailureDetail=revocationError instanceof WorkerClassifiedError?revocationError.detail:{source:'auth',phase,message:revMsg,fromProvider:false};
   sendFailure(revMsg,revDetail);
  }else{
   const msg=String(e);
   const detail:WorkerFailureDetail=e instanceof WorkerClassifiedError?e.detail:{source:isNonProviderError(e)?'tool':'unknown',phase,message:msg,fromProvider:false};
   sendFailure(msg,detail);
  }
  process.exitCode=1;
 }
}finally{finishing=true;stopRevocationWatch?.();if(shutdownPromise){await shutdownPromise;}else{await Promise.allSettled([agyBridge?.close(),mcpSession?.close()]);session?.dispose();await stopSandbox(container);process.disconnect?.();}}
