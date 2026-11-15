import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, realpathSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve, relative, dirname, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { all, get, put, del, transaction, hash, dataDir, canProject, canOperate, type Row } from './store.js';
import { projectKnowledge } from './project-metadata.js';
import { command, locked } from './git.js';

export function access(userId:string,deviceId:string,projectId:string,write=false){
 const user=get('users',userId),device=get('devices',deviceId);
 if(!user||user.disabled||device?.userId!==userId||!get('projects',projectId)||!(write?canOperate(user,projectId):canProject(user,projectId)))throw Error('Workspace access revoked');
 return user;
}
export function scoped(kind:string,id:string,projectId:string){const row=get(kind,id);if(!row||row.projectId!==projectId)throw Error('Workspace resource outside project');return row;}
export function inside(root:string,path:string){const rel=relative(root,path);return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!rel.startsWith(sep));}
export function safeId(id:string){if(!/^[a-zA-Z0-9_-]{1,160}$/.test(id))throw Error('Invalid workspace ID');return id;}
export const checkoutPath=(repoId:string)=>join(dataDir,'workspace-checkouts',safeId(repoId));
export function mapRepositories(projectId:string){
 for(const repo of all('repos').filter(r=>r.projectId===projectId&&r.status==='ready')){
  const id=hash(`workspace-repo:${repo.id}`);
  if(!get('workspaceScopes',id))put('workspaceScopes',{id,projectId,repoId:repo.id,name:repo.name,directory:'.',revision:randomUUID()});
 }
 return all('workspaceScopes').filter(r=>r.projectId===projectId);
}
export function createScope(projectId:string,repoId:string,name:string,directory:string){
 scoped('repos',repoId,projectId);
 if(!directory||directory.includes('\\')||directory.startsWith('/')||directory.split('/').some(p=>p==='..'||p==='.git'||p==='' )||/[\x00-\x1f]/.test(directory))throw Error('Invalid subproject directory');
 return put('workspaceScopes',{projectId,repoId,name,directory,revision:randomUUID()});
}
export async function resolveScope(projectId:string,scopeId?:string){
 if(!scopeId)return undefined;
 const scope=scoped('workspaceScopes',scopeId,projectId),repo=scoped('repos',scope.repoId,projectId);
 const checkout=checkoutPath(repo.id);
 await locked(`workspace-clone:${repo.id}`,async()=>{
  if(existsSync(checkout))return;
  if(repo.status!=='ready'||!repo.path)throw Error('Repository is unavailable');
  mkdirSync(dirname(checkout),{recursive:true,mode:0o700});
  // Independent clone: legacy jobs/refs cannot collide with this checkout's writers.
  const temp=checkout+'.initializing-'+randomUUID();
  await command('git',['-c','core.hooksPath=/dev/null','clone','--no-hardlinks','--',repo.path,temp]);
  renameSync(temp,checkout);
 });
 const root=realpathSync(checkout),cwd=realpathSync(resolve(root,scope.directory));
 if(!inside(root,cwd)||cwd.split(sep).includes('.git'))throw Error('Subproject escapes checkout');
 if(!lstatSync(cwd).isDirectory())throw Error('Subproject is not a directory');
 return {scope,repo,root,cwd};
}
/** All file tools prohibit symlinks, Git control files, and common credential files. Host bash is separately privileged. */
export function filePath(root:string,path:string,write=false){
 if(!path||path.includes('\\')||/[\x00-\x1f]/.test(path))throw Error('Invalid file path');
 const target=resolve(root,path);
 if(!inside(root,target))throw Error('Path outside subproject');
 const parts=relative(root,target).split(sep);
 if(parts.some(p=>p==='.git'||p==='.ssh'||p==='.aws'||p==='.env'||p.startsWith('.env.')||/\.(pem|key)$/i.test(p)))throw Error('Protected file');
 let cursor=root;
 for(const part of parts){cursor=join(cursor,part);try{if(lstatSync(cursor).isSymbolicLink())throw Error('Symlink paths are not allowed');}catch(e:any){if(e.code!=='ENOENT')throw e;}}
 if(!write&&!existsSync(target))throw Error('File not found');
 return target;
}
export function listFiles(root:string,path:string){const full=filePath(root,path||'.');return readdirSync(full,{withFileTypes:true}).filter(e=>!e.isSymbolicLink()&&!['.git','.env','.ssh','.aws'].includes(e.name)&&!e.name.startsWith('.env.')).slice(0,500).map(e=>({name:e.name,directory:e.isDirectory()}));}
export function acquireLease(root:string,turnId:string){return transaction(()=>{
 for(const l of all('workspaceLeases'))if(inside(l.root,root)||inside(root,l.root)){if(l.quarantined)throw Error('Checkout quarantined after uncertain execution cleanup; administrator must stop orphans and restart before retrying');return false;}
 put('workspaceLeases',{id:turnId,root,turnId});return true;
});}
export function releaseLease(turnId:string){del('workspaceLeases',turnId);}

export const memoryRoot=(projectId:string)=>join(dataDir,'workspace-memory',safeId(projectId));
function memoryKeys(session:Row){return ['INSTRUCTIONS.md','MEMORY.md',`agents/${safeId(session.agentId)}/IDENTITY.md`,`agents/${safeId(session.agentId)}/MEMORY.md`,...(session.scopeId?[`subprojects/${safeId(session.scopeId)}/INSTRUCTIONS.md`,`subprojects/${safeId(session.scopeId)}/MEMORY.md`,`subprojects/${safeId(session.scopeId)}/agents/${safeId(session.agentId)}/MEMORY.md`]:[])];}
export async function initializeMemory(project:Row){
 await locked(`workspace-memory-init:${project.id}`,async()=>{
  const root=memoryRoot(project.id);mkdirSync(root,{recursive:true,mode:0o700});
  if(get('workspaceMigrations',project.id))return;
  const knowledge=await projectKnowledge(project);
  const imported=`# Imported legacy knowledge\n\nSource project.json revision: ${knowledge.revision}\n\n${knowledge.files.map(f=>`## ${f.path}\n\n${f.content}`).join('\n\n')}`;
  for(const [name,text] of [['INSTRUCTIONS.md',project.instructions||''],['MEMORY.md',imported],['LEGACY-KNOWLEDGE.md',imported]])if(!existsSync(join(root,name)))writeFileSync(join(root,name),text,{mode:0o600,flag:'wx'});
  put('workspaceMigrations',{id:project.id,version:1,sourceRevision:knowledge.revision,policy:'additive-no-overwrite'});
 });
}
export function readMemory(session:Row,key?:string){
 const keys=memoryKeys(session);if(key&&!keys.includes(key))throw Error('Memory scope denied');
 return (key?[key]:keys).map(path=>{
  const full=filePath(memoryRoot(session.projectId),path,true);
  const content=existsSync(full)?readFileSync(full,'utf8'):(path.endsWith('/IDENTITY.md')?session.identity:'');
  if(Buffer.byteLength(content)>65536)throw Error(`Memory file too large: ${path}`);
  return {path,content,revision:hash(content),missing:!existsSync(full)};
 });
}
export function writeMemory(session:Row,path:string,content:string,revision:string,actor:string,instructions=false){
 if(!['MEMORY.md',...(session.scopeId?[`subprojects/${session.scopeId}/MEMORY.md`]:[]),`agents/${session.agentId}/MEMORY.md`,...(session.scopeId?[`subprojects/${session.scopeId}/agents/${session.agentId}/MEMORY.md`]:[]),...(instructions?['INSTRUCTIONS.md',...(session.scopeId?[`subprojects/${session.scopeId}/INSTRUCTIONS.md`]:[])]:[])].includes(path))throw Error('Memory write scope denied');
 if(Buffer.byteLength(content)>65536)throw Error('Memory file too large');
 return transaction(()=>{
  const current=readMemory(session,path)[0];if(current.revision!==revision)throw Error('Memory changed; read again before updating');
  const full=filePath(memoryRoot(session.projectId),path,true);mkdirSync(dirname(full),{recursive:true,mode:0o700});
  const temp=full+'.'+randomUUID();writeFileSync(temp,content,{mode:0o600,flag:'wx'});renameSync(temp,full);
  put('workspaceMemoryEdits',{projectId:session.projectId,sessionId:session.id,agentId:session.agentId,path,actor,previousRevision:revision,revision:hash(content)});
  return readMemory(session,path)[0];
 });
}
