import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { all,get,put,events,redact,type Row } from './store.js';
import { usable,workspaceModelRuntime } from './providers.js';
import { access,scoped,mapRepositories,createScope,initializeMemory,readMemory,writeMemory } from './workspace-data.js';
import { createSession,sessionPublic,startTurn,cancelSession,communicate,recoverWorkspace,shutdownWorkspace,sandboxAvailability,decideWorkspaceApproval } from './workspace-runtime.js';

const id=z.string().min(1).max(160),text=z.string().trim().min(1).max(20000);
export function registerWorkspaceRoutes(app:FastifyInstance,modelRuntime:typeof workspaceModelRuntime=workspaceModelRuntime){
 app.addHook('onReady',async()=>{await recoverWorkspace();});app.addHook('onClose',shutdownWorkspace);
 const actor=(req:any,projectId:string,write=false)=>{
  if(!req.user?.id||!req.device?.id)throw Object.assign(Error('Authentication required'),{statusCode:401});
  access(req.user.id,req.device.id,projectId,write);return {userId:req.user.id as string,deviceId:req.device.id as string};
 };
 const session=(req:any,write=false)=>{const s=get('workspaceSessions',req.params.id);if(!s)throw Error('Session not found');return {...actor(req,s.projectId,write),s};};
 app.get('/api/workspace/projects/:projectId',async(req:any)=>{
  actor(req,req.params.projectId);const project=get('projects',req.params.projectId)!;
  const scopes=mapRepositories(project.id);
  return {project,scopes,sessions:all('workspaceSessions').filter(s=>s.projectId===project.id).map(sessionPublic),agents:all('agents').filter(a=>!a.projectId||a.projectId===project.id).map(a=>({id:a.id,name:a.name})),sandbox:await sandboxAvailability()};
 });
 app.get('/api/workspace/projects/:projectId/connections',async(req:any)=>{
  const {userId}=actor(req,req.params.projectId);
  return all('connections').filter(c=>usable(c.id,userId,req.params.projectId)).map(c=>({id:c.id,name:c.name}));
 });
 app.get('/api/workspace/projects/:projectId/connections/:connectionId/models',async(req:any,reply)=>{
  const {userId}=actor(req,req.params.projectId);
  const c=usable(req.params.connectionId,userId,req.params.projectId);
  if(!c)return reply.code(404).send({error:'Connection unavailable for this project.'});
  try{
   let runtime:Awaited<ReturnType<typeof workspaceModelRuntime>>;
   try{runtime=await modelRuntime(c.id);}finally{actor(req,req.params.projectId);}
   // Connection access may also have changed while the runtime was being created.
   if(!usable(c.id,userId,req.params.projectId))return reply.code(404).send({error:'Connection unavailable for this project.'});
   const models=runtime.getModels(c.provider).filter(m=>typeof m.baseUrl==='string'&&/^https?:\/\//.test(m.baseUrl)).map(m=>({id:m.id,name:m.name,reasoning:Boolean(m.reasoning)}));
   return {models};
  }catch(e){
   actor(req,req.params.projectId);
   const message=(e as Error).message;
   const error=message==='Workspace requires explicit stored connection credentials; ambient host credentials are not used'?message:message==='Provider requires an extension; unavailable in the isolated workspace runtime'?message:message==='Workspace requires a network model provider; executable transports are unavailable'?message:'Unable to discover workspace models. Check the connection configuration and stored credentials, then retry.';
   return reply.code(400).send({error});
  }
 });
 app.post('/api/workspace/projects/:projectId/scopes',(req:any)=>{actor(req,req.params.projectId,true);const b=z.object({repoId:id,name:text,directory:text}).parse(req.body);return createScope(req.params.projectId,b.repoId,b.name,b.directory);});
 app.post('/api/workspace/projects/:projectId/sessions',(req:any)=>{
  const a=actor(req,req.params.projectId,true);const b=z.object({title:text.optional(),scopeId:id.optional(),agentId:id.optional(),mode:z.enum(['host','sandbox']).default('host'),parentSessionId:id.optional()}).parse(req.body);
  return sessionPublic(createSession(a.userId,a.deviceId,req.params.projectId,b));
 });
 app.get('/api/workspace/sessions/:id',(req:any)=>{
  const {s}=session(req);const after=z.coerce.number().int().min(0).default(0).parse(req.query.after);
  const page=events(s.id,after);return redact({session:sessionPublic(s),turns:all('workspaceTurns').filter(t=>t.sessionId===s.id),events:page,next:page.at(-1)?.seq||after,hasMore:page.length===500,approvals:all('workspaceApprovals').filter(a=>a.sessionId===s.id&&a.status==='pending')});
 });
 app.post('/api/workspace/sessions/:id/messages',(req:any)=>{const {s,userId,deviceId}=session(req,true);const b=z.object({message:text,connectionId:id,model:text,allowEdits:z.boolean().default(false),allowCommands:z.boolean().default(false)}).parse(req.body);return startTurn(userId,deviceId,s.id,b);});
 app.post('/api/workspace/sessions/:id/cancel',(req:any)=>{const {s,userId,deviceId}=session(req,true);const b=z.object({subtree:z.boolean().default(false)}).parse(req.body||{});return cancelSession(userId,deviceId,s.id,b.subtree).then(()=>({ok:true}));});
 app.post('/api/workspace/sessions/:id/communicate',(req:any)=>{const {s,userId,deviceId}=session(req,true);const b=z.object({toSessionId:id,text}).parse(req.body);return communicate(userId,deviceId,s.id,b.toSessionId,b.text);});
 app.post('/api/workspace/approvals/:id',(req:any)=>{const b=z.object({approve:z.boolean()}).parse(req.body);return decideWorkspaceApproval(req.user.id,req.device.id,req.params.id,b.approve);});
 app.put('/api/workspace/sessions/:id/memory',(req:any)=>{const {s,userId}=session(req,true);const b=z.object({path:text,content:z.string().max(65536),revision:text}).parse(req.body);return writeMemory(s,b.path,b.content,b.revision,userId,true);});
 app.get('/api/workspace/sessions/:id/memory',async(req:any)=>{const {s}=session(req);await initializeMemory(get('projects',s.projectId)!);return redact(readMemory(s));});
 app.get('/api/workspace/projects/:projectId/legacy-export',(req:any)=>{
  actor(req,req.params.projectId);
  const kinds=['projects','repos','agents','projectThreads','projectMessages','projectRuns','changes','jobs','comments','reviews','checks','changePipelines'];
  const result:Record<string,Row[]>={};
  const belongs=(r:Row,kind:string)=> (kind==='projects'?r.id:r.projectId)===req.params.projectId || (r.changeId&&get('changes',r.changeId)?.projectId===req.params.projectId) || (r.jobId&&get('jobs',r.jobId)?.projectId===req.params.projectId);
  for(const kind of kinds)result[kind]=all(kind).filter(r=>belongs(r,kind)).map(r=>{
   const {secret,context,sessionFile,...safe}=r;return safe as Row;
  });
  // Export event history completely, not only the first 500 rows. Transcript files stay preserved on disk.
  const histories:Record<string,any[]>={};
  for(const kind of ['jobs','projectRuns'])for(const r of result[kind]){let after=0;histories[r.id]=[];for(;;){const page=events(r.id,after);histories[r.id].push(...page);if(page.length<500)break;after=page.at(-1)!.seq;}}
  return redact({version:1,policy:'read-only additive legacy export; original Pi JSONL preserved in data directory',records:result,events:histories});
 });
}
