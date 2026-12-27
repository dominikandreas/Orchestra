import type { WorkerSettings } from '../shared/worker-models.js';
import { existsSync, mkdirSync, writeFileSync, renameSync, rmSync, unlinkSync, realpathSync, lstatSync, readdirSync, openSync, closeSync, fstatSync, readSync, constants } from 'node:fs';
import { join, resolve, relative, dirname, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { all, get, put, del, transaction, hash, redact, audit, dataDir, admin, canProject, canOperate, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
export { GLOBAL_WORKSPACE_PROJECT_ID };
export function virtualGlobalProject(): Row {
 return {
  id: GLOBAL_WORKSPACE_PROJECT_ID,
  name: 'Global Admin Workspace',
  description: 'Workspace-wide administration, cross-project orchestration, self-releases, skills, and host operations.',
  global: true,
  created: '',
  updated: ''
 };
}
import { httpError } from './http-error.js';
import { projectKnowledge } from './project-metadata.js';
import { locked } from './git.js';
import { gitOutput, spawnGit } from './git-process.js';
import { BASE_DIFF_ARGS, capUtf8, formatNewFileDiff } from './structured-diff.js';

const MAX_INSPECT_BYTES = 131072;
const MAX_MEMORY_BYTES = 65536;
const MAX_LEGACY_ARCHIVE_BYTES = 512 * 1024;

function isProtectedSegment(part: string): boolean {
 const lower = part.toLowerCase();
 return (
  lower === '.git' ||
  lower === '.ssh' ||
  lower === '.aws' ||
  lower === '.env' ||
  lower.startsWith('.env.') ||
  /\.(pem|key)$/i.test(lower)
 );
}

export function isProtectedRelPath(relPath: string): boolean {
 if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || /[\x00-\x1f\x7f]/.test(relPath)) {
  return true;
 }
 return relPath.split('/').some((part) => part === '..' || isProtectedSegment(part));
}

export function access(userId:string,deviceId:string,projectId:string,write=false){
 const user=get('users',userId),device=get('devices',deviceId);
 if(!user||user.disabled||device?.userId!==userId)throw httpError(403,'Workspace access revoked');
 if(projectId===GLOBAL_WORKSPACE_PROJECT_ID){
  if(!admin(user))throw httpError(403,'Administrator access required for global workspace');
  return user;
 }
 if(!get('projects',projectId))throw httpError(404,'Project not found');
 if(!(write?canOperate(user,projectId):canProject(user,projectId)))throw httpError(403,'Workspace access revoked');
 return user;
}
export function scoped(kind:string,id:string,projectId:string){const row=get(kind,id);if(!row)throw httpError(404,'Not found');if(row.projectId!==projectId)throw httpError(403,'Workspace resource outside project');return row;}
export function inside(root:string,path:string){const rel=relative(root,path);return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!rel.startsWith(sep));}
export function safeId(id:string){if(!/^[a-zA-Z0-9_-]{1,160}$/.test(id))throw Error('Invalid workspace ID');return id;}
export const checkoutPath=(repoId:string)=>join(dataDir,'workspace-checkouts',safeId(repoId));
export function isAutoScope(scope:Row):boolean{
 return Boolean(scope?.repoId&&scope.id===hash(`workspace-repo:${scope.repoId}`));
}
export function validateScopeName(name:string):string{
 const trimmed=typeof name==='string'?name.trim():'';
 if(!trimmed||trimmed.length>160||/[\x00-\x1f\x7f]/.test(trimmed))throw Error('Invalid subproject name');
 return trimmed;
}
export function validateScopeDirectory(directory:string):string{
 const trimmed=typeof directory==='string'?directory.trim():'';
 if(!trimmed||trimmed.includes('\\')||trimmed.startsWith('/')||trimmed.split('/').some(p=>p==='..'||p===''||isProtectedSegment(p))||/[\x00-\x1f\x7f]/.test(trimmed))throw httpError(400, 'Invalid subproject directory');
 return trimmed;
}
export function mapRepositories(projectId:string){
 if(projectId===GLOBAL_WORKSPACE_PROJECT_ID)return [];
 for(const repo of all('repos').filter(r=>r.projectId===projectId&&r.status==='ready')){
  const id=hash(`workspace-repo:${repo.id}`);
  if(!get('workspaceScopes',id))put('workspaceScopes',{id,projectId,repoId:repo.id,name:repo.name,directory:'.',revision:randomUUID()});
 }
 return all('workspaceScopes').filter(r=>r.projectId===projectId);
}
export function createScope(projectId:string,repoId:string,name:string,directory:string){
 if(projectId===GLOBAL_WORKSPACE_PROJECT_ID)throw Object.assign(Error('Global workspace does not support subproject repository mappings'),{statusCode:400});
 scoped('repos',repoId,projectId);
 const cleanName=validateScopeName(name);
 const cleanDirectory=validateScopeDirectory(directory);
 return put('workspaceScopes',{projectId,repoId,name:cleanName,directory:cleanDirectory,revision:randomUUID()});
}
export function updateScope(projectId:string,scopeId:string,patch:{name?:string;directory?:string}){
 if(projectId===GLOBAL_WORKSPACE_PROJECT_ID)throw Object.assign(Error('Global workspace does not support subproject repository mappings'),{statusCode:400});
 const scope=scoped('workspaceScopes',scopeId,projectId);
 if(patch.name===undefined&&patch.directory===undefined)throw Error('Provide name or directory to update');
 const auto=isAutoScope(scope);
 const nextName=patch.name!==undefined?validateScopeName(patch.name):scope.name;
 let nextDirectory=scope.directory;
 let directoryChanged=false;
 if(patch.directory!==undefined){
  nextDirectory=validateScopeDirectory(patch.directory);
  if(auto&&nextDirectory!=='.')throw Object.assign(Error('Default repository root subproject directory cannot be changed'),{statusCode:400});
  directoryChanged=nextDirectory!==scope.directory;
 }
 const updated=put('workspaceScopes',{id:scope.id,name:nextName,directory:nextDirectory,...(directoryChanged?{revision:randomUUID()}:{})});
 return {...updated,auto};
}
export function deleteScope(projectId:string,scopeId:string){
 if(projectId===GLOBAL_WORKSPACE_PROJECT_ID)throw Object.assign(Error('Global workspace does not support subproject repository mappings'),{statusCode:400});
 const scope=scoped('workspaceScopes',scopeId,projectId);
 if(isAutoScope(scope))throw Object.assign(Error('Default repository root subproject cannot be deleted'),{statusCode:400});
 del('workspaceScopes',scope.id);
 return {ok:true,id:scope.id};
}
/** Publish a complete clone atomically. Other processes may initialize the same
 * checkout concurrently; a losing clone must never replace a populated checkout. */
export async function initializeWorkspaceCheckout(checkout:string, source:string){
 mkdirSync(dirname(checkout),{recursive:true,mode:0o700});
 const temp=checkout+'.initializing-'+randomUUID();
 try{
  await gitOutput(undefined,['clone','--no-hardlinks','--',source,temp]);
  try { renameSync(temp,checkout); }
  catch (e:unknown) {
   const code=(e as NodeJS.ErrnoException).code;
   // POSIX rename refuses to replace a non-empty directory. Only accept that
   // specific collision when the winner really is a complete Git checkout.
   if (!['EEXIST','ENOTEMPTY'].includes(code || '') || !lstatSync(checkout).isDirectory() || !lstatSync(join(checkout,'.git')).isDirectory()) throw e;
  }
 } finally { rmSync(temp,{recursive:true,force:true}); }
}
export async function resolveScope(projectId:string,scopeId?:string){
 if(!scopeId)return undefined;
 const rawScope=get('workspaceScopes',scopeId);
 if(!rawScope)throw httpError(400, 'Subproject mapping was deleted; create a new session');
 if(rawScope.projectId!==projectId)throw Error('Workspace resource outside project');
 const scope=rawScope,repo=scoped('repos',scope.repoId,projectId);
 const checkout=checkoutPath(repo.id);
 await locked(`workspace-clone:${repo.id}`,async()=>{
  if(existsSync(checkout))return;
  if(repo.status!=='ready'||!repo.path)throw Error('Repository is unavailable');
  // Independent clone: legacy jobs/refs cannot collide with this checkout's writers.
  await initializeWorkspaceCheckout(checkout,repo.path);
 });
 const root=realpathSync(checkout),cwd=realpathSync(resolve(root,scope.directory));
 const relParts=relative(root,cwd).split(sep).filter(Boolean);
 if(!inside(root,cwd)||relParts.some(isProtectedSegment))throw Error('Subproject escapes checkout');
 if(!lstatSync(cwd).isDirectory())throw Error('Subproject is not a directory');
 return {scope,repo,root,cwd};
}
/** All file tools prohibit symlinks, Git control files, and common credential files. Host bash is separately privileged. */
export function filePath(root:string,path:string,write=false){
 if(!path||path.includes('\\')||/[\x00-\x1f\x7f]/.test(path))throw Error('Invalid file path');
 const target=resolve(root,path);
 if(!inside(root,target))throw Error('Path outside subproject');
 const parts=relative(root,target).split(sep);
 if(parts.some(isProtectedSegment))throw Error('Protected file');
 let cursor=root;
 for(const part of parts){cursor=join(cursor,part);try{if(lstatSync(cursor).isSymbolicLink())throw Error('Symlink paths are not allowed');}catch(e:any){if(e.code!=='ENOENT')throw e;}}
 if(!write&&!existsSync(target))throw Error('File not found');
 return target;
}
/** Bounded reads reject FIFOs/devices and hardlinks before reading any content. */
export function readTextFile(path:string,maxBytes:number){
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1)throw Error('Only regular, non-hardlinked files are allowed');
  if(stat.size>maxBytes)throw Error(`File too large (limit ${maxBytes} bytes)`);
  const buffer=Buffer.alloc(maxBytes+1);let size=0,n=0;
  while(size<buffer.length&&(n=readSync(fd,buffer,size,buffer.length-size,null))>0)size+=n;
  if(size>maxBytes)throw Error(`File too large (limit ${maxBytes} bytes)`);
  return buffer.subarray(0,size).toString('utf8');
 }finally{closeSync(fd);}
}
/** Bounded prefix reader for diff previews; rejects symlinks, FIFOs/devices, and hardlinks. */
function readTextPrefix(path:string,maxBytes:number):{content:string;truncated:boolean}{
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1)throw Error('Only regular, non-hardlinked files are allowed');
  const buffer=Buffer.alloc(maxBytes+1);let size=0,n=0;
  while(size<buffer.length&&(n=readSync(fd,buffer,size,buffer.length-size,null))>0)size+=n;
  const truncated=size>maxBytes;
  const content=buffer.subarray(0,truncated?maxBytes:size).toString('utf8');
  return {content,truncated};
 }finally{closeSync(fd);}
}
/** Pin each parent directory with no-follow opens. A sandbox background process
 * cannot swap an already-checked parent for a symlink before a service file tool.
 * Linux /proc is required, as for host process recovery. Callbacks are synchronous.
 */
export function withScopedPath<T>(root:string,path:string,createDirectories:boolean,fn:(path:string)=>T):T{
 const target=filePath(root,path,true),parts=relative(root,target).split(sep),base=parts.pop()||'.';
 let fd=openSync(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{
  for(const part of parts){
   const next=`/proc/self/fd/${fd}/${part}`;
   if(createDirectories)try{mkdirSync(next,{mode:0o700});}catch(e:any){if(e.code!=='EEXIST')throw e;}
   const child=openSync(next,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);closeSync(fd);fd=child;
  }
  return fn(`/proc/self/fd/${fd}/${base}`);
 }finally{closeSync(fd);}
}
export function listFiles(root:string,path:string){return withScopedPath(root,path||'.',false,full=>{
 const fd=openSync(full,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{return readdirSync(`/proc/self/fd/${fd}`,{withFileTypes:true}).filter(e=>!e.isSymbolicLink()&&!isProtectedSegment(e.name)).map(e=>({name:e.name,directory:e.isDirectory()})).sort((a,b)=>Number(b.directory)-Number(a.directory)||a.name.localeCompare(b.name)).slice(0,500);}finally{closeSync(fd);}
});}
export function acquireLease(root:string,turnId:string){return transaction(()=>{
 for(const l of all('workspaceLeases'))if(inside(l.root,root)||inside(root,l.root)){if(l.quarantined)throw Error('Checkout quarantined after uncertain execution cleanup; administrator must stop orphans and restart before retrying');return false;}
 put('workspaceLeases',{id:turnId,root,turnId});return true;
});}
export function releaseLease(turnId:string){del('workspaceLeases',turnId);}

export const memoryRoot=(projectId:string)=>projectId===GLOBAL_WORKSPACE_PROJECT_ID?join(dataDir,'workspace-global-memory'):join(dataDir,'workspace-memory',safeId(projectId));
function memoryKeys(session:Row){return ['INSTRUCTIONS.md','MEMORY.md',`agents/${safeId(session.agentId)}/IDENTITY.md`,`agents/${safeId(session.agentId)}/MEMORY.md`,...(session.scopeId?[`subprojects/${safeId(session.scopeId)}/INSTRUCTIONS.md`,`subprojects/${safeId(session.scopeId)}/MEMORY.md`,`subprojects/${safeId(session.scopeId)}/agents/${safeId(session.agentId)}/MEMORY.md`]:[])];}
export async function initializeMemory(projectOrId:Row|string){
 const projectId=typeof projectOrId==='string'?projectOrId:projectOrId?.id;
 if(!projectId)throw Error('Project not found');
 if(projectId===GLOBAL_WORKSPACE_PROJECT_ID){
  await locked(`workspace-memory-init:${GLOBAL_WORKSPACE_PROJECT_ID}`,async()=>{
   const root=memoryRoot(GLOBAL_WORKSPACE_PROJECT_ID);mkdirSync(root,{recursive:true,mode:0o700});
   if(get('workspaceMigrations',GLOBAL_WORKSPACE_PROJECT_ID))return;
   const initialMemory='# Global Admin Memory\n\nCurated workspace-wide operational decisions and notes.\n';
   for(const [name,text] of [['INSTRUCTIONS.md',''],['MEMORY.md',initialMemory]])if(!existsSync(join(root,name)))writeFileSync(join(root,name),text,{mode:0o600,flag:'wx'});
   put('workspaceMigrations',{id:GLOBAL_WORKSPACE_PROJECT_ID,version:1,policy:'additive-no-overwrite'});
  });
  return;
 }
 const project=typeof projectOrId==='string'?get('projects',projectId)!:projectOrId;
 if(!project)throw Error('Project not found');
 await locked(`workspace-memory-init:${project.id}`,async()=>{
  const root=memoryRoot(project.id);mkdirSync(root,{recursive:true,mode:0o700});
  if(get('workspaceMigrations',project.id))return;
  const knowledge=await projectKnowledge(project);
  const imported=`# Imported legacy knowledge\n\nSource project.json revision: ${knowledge.revision}\n\n${knowledge.files.map(f=>`## ${f.path}\n\n${f.content}`).join('\n\n')}`;
  const initialMemory=Buffer.byteLength(imported)<=65536?imported:`# Legacy knowledge preserved\n\nSource project.json revision: ${knowledge.revision}\n\nLegacy knowledge exceeds the 64 KiB automatic context limit. Its complete content is preserved in LEGACY-KNOWLEDGE.md and the original project metadata history. Curate relevant decisions into this file intentionally; the archive is not automatically loaded.\n`;
  for(const [name,text] of [['INSTRUCTIONS.md',project.instructions||''],['MEMORY.md',initialMemory],['LEGACY-KNOWLEDGE.md',imported]])if(!existsSync(join(root,name)))writeFileSync(join(root,name),text,{mode:0o600,flag:'wx'});
  put('workspaceMigrations',{id:project.id,version:1,sourceRevision:knowledge.revision,policy:'additive-no-overwrite'});
 });
}
export function readMemory(session:Row,key?:string){
 const keys=memoryKeys(session);if(key&&!keys.includes(key))throw Error('Memory scope denied');
 return (key?[key]:keys).map(path=>{
  const full=filePath(memoryRoot(session.projectId),path,true);
  const content=existsSync(full)?readTextFile(full,65536):(path.endsWith('/IDENTITY.md')?(session.identity||''):'');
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

export interface ProjectMemoryFile{
 path:string;
 content:string;
 revision:string;
 missing:boolean;
 readOnly:boolean;
}

function readProjectMemoryFile(root:string,relPath:string,readOnly:boolean,maxBytes=MAX_MEMORY_BYTES):ProjectMemoryFile{
 const full=filePath(root,relPath,true);
 const missing=!existsSync(full);
 const content=missing?'':withScopedPath(root,relPath,false,pinned=>readTextFile(pinned,maxBytes));
 if(!readOnly&&Buffer.byteLength(content,'utf8')>MAX_MEMORY_BYTES){
  throw Error(`Memory file too large: ${relPath}`);
 }
 return {path:relPath,content,revision:hash(content),missing,readOnly};
}

function safeAgentMemoryEntries(root:string,dirRel:string,prefix:string):string[]{
 const dirFull=join(root,dirRel);
 if(!existsSync(dirFull)||hasSymlinkSegment(root,dirRel))return [];
 let stat;
 try{stat=lstatSync(dirFull);}catch{return [];}
 if(stat.isSymbolicLink()||!stat.isDirectory())return [];
 const out:string[]=[];
 for(const entry of readdirSync(dirFull,{withFileTypes:true})){
  if(entry.isSymbolicLink()||!entry.isDirectory())continue;
  if(!/^[a-zA-Z0-9_-]{1,160}$/.test(entry.name))continue;
  const rel=`${prefix}/${entry.name}/MEMORY.md`;
  try{
   filePath(root,rel,false);
   out.push(rel);
  }catch{}
 }
 return out.sort((a,b)=>a.localeCompare(b));
}

function isValidAgentForMemory(projectId:string,agentId:string,relPath:string):boolean{
 if(agentId==='orchestra')return true;
 const ag=get('agents',agentId);
 if(ag&&(!ag.projectId||(projectId!==GLOBAL_WORKSPACE_PROJECT_ID&&ag.projectId===projectId)))return true;
 try{
  filePath(memoryRoot(projectId),relPath,false);
  return true;
 }catch{
  return false;
 }
}

export function isWritableProjectMemoryPath(projectId:string,relPath:string):boolean{
 if(!relPath||isProtectedRelPath(relPath)||relPath==='LEGACY-KNOWLEDGE.md'||relPath==='IDENTITY.md'||relPath.endsWith('/IDENTITY.md'))return false;
 if(relPath==='INSTRUCTIONS.md'||relPath==='MEMORY.md')return true;
 const subMatch=/^subprojects\/([a-zA-Z0-9_-]{1,160})\/(INSTRUCTIONS|MEMORY)\.md$/.exec(relPath);
 if(subMatch){
  const scope=get('workspaceScopes',subMatch[1]);
  return Boolean(scope&&scope.projectId===projectId);
 }
 const agentMatch=/^agents\/([a-zA-Z0-9_-]{1,160})\/MEMORY\.md$/.exec(relPath);
 if(agentMatch){
  return isValidAgentForMemory(projectId,agentMatch[1],relPath);
 }
 const subAgentMatch=/^subprojects\/([a-zA-Z0-9_-]{1,160})\/agents\/([a-zA-Z0-9_-]{1,160})\/MEMORY\.md$/.exec(relPath);
 if(subAgentMatch){
  const scope=get('workspaceScopes',subAgentMatch[1]);
  return Boolean(scope&&scope.projectId===projectId&&isValidAgentForMemory(projectId,subAgentMatch[2],relPath));
 }
 return false;
}

export function readProjectMemory(projectId:string):ProjectMemoryFile[]{
 const root=memoryRoot(projectId);
 const scopes=mapRepositories(projectId);
 const files:ProjectMemoryFile[]=[];
 const seen=new Set<string>();
 const add=(relPath:string,readOnly:boolean,maxBytes=MAX_MEMORY_BYTES)=>{
  if(seen.has(relPath))return;
  seen.add(relPath);
  files.push(readProjectMemoryFile(root,relPath,readOnly,maxBytes));
 };
 add('INSTRUCTIONS.md',false);
 add('MEMORY.md',false);
 const legacyFull=filePath(root,'LEGACY-KNOWLEDGE.md',true);
 if(existsSync(legacyFull)){
  add('LEGACY-KNOWLEDGE.md',true,MAX_LEGACY_ARCHIVE_BYTES);
 }
 for(const scope of scopes){
  const sid=safeId(scope.id);
  add(`subprojects/${sid}/INSTRUCTIONS.md`,false);
  add(`subprojects/${sid}/MEMORY.md`,false);
 }
 for(const rel of safeAgentMemoryEntries(root,'agents','agents')){
  add(rel,false);
 }
 for(const scope of scopes){
  const sid=safeId(scope.id);
  for(const rel of safeAgentMemoryEntries(root,`subprojects/${sid}/agents`,`subprojects/${sid}/agents`)){
   add(rel,false);
  }
 }
 return files;
}

export function writeProjectMemory(projectId:string,path:string,content:string,revision:string,actorId:string):ProjectMemoryFile{
 if(!isWritableProjectMemoryPath(projectId,path))throw Object.assign(Error('Memory write scope denied'),{statusCode:400});
 if(typeof content!=='string'||Buffer.byteLength(content,'utf8')>MAX_MEMORY_BYTES)throw Object.assign(Error('Memory file too large'),{statusCode:400});
 const root=memoryRoot(projectId);
 mkdirSync(root,{recursive:true,mode:0o700});
 return transaction(()=>{
  const current=readProjectMemoryFile(root,path,false,MAX_MEMORY_BYTES);
  if(current.revision!==revision)throw Object.assign(Error('Memory changed; read again before updating'),{statusCode:400});
  withScopedPath(root,path,true,target=>{
   const temp=`${target}.${randomUUID()}`;
   try{
    writeFileSync(temp,content,{mode:0o600,flag:'wx'});
    renameSync(temp,target);
   }finally{
    try{unlinkSync(temp);}catch(e:any){if(e.code!=='ENOENT')throw e;}
   }
  });
  audit(actorId,'workspace.memory.update',`${projectId}:${path}`);
  return readProjectMemoryFile(root,path,false,MAX_MEMORY_BYTES);
 });
}

function hasSymlinkSegment(baseDir: string, relPosixPath: string): boolean {
 let cursor = baseDir;
 for (const part of relPosixPath.split('/')) {
  if (!part || part === '.') continue;
  cursor = join(cursor, part);
  try {
   if (lstatSync(cursor).isSymbolicLink()) return true;
  } catch (e: any) {
   if (e.code !== 'ENOENT') return true;
   break;
  }
 }
 return false;
}

async function gitBounded(
 cwd: string,
 args: string[],
 maxBytes: number,
 timeout = 30000
): Promise<{ stdout: string; truncated: boolean }> {
 return new Promise((resolvePromise, rejectPromise) => {
  const p = spawnGit(cwd, args);
  const chunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  let bytes = 0;
  let errBytes = 0;
  let truncated = false;
  let settled = false;

  const finish = (err?: Error) => {
   if (settled) return;
   settled = true;
   clearTimeout(timer);
   if (err) {
    rejectPromise(err);
   } else {
    resolvePromise({
     stdout: Buffer.concat(chunks).toString('utf8'),
     truncated
    });
   }
  };

  const timer = setTimeout(() => {
   p.kill('SIGKILL');
   finish(Error('Git inspection timed out'));
  }, timeout);

  p.stdout.on('data', (chunk: Buffer) => {
   if (truncated || settled) return;
   if (bytes + chunk.length > maxBytes) {
    const remaining = maxBytes - bytes;
    if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
    bytes = maxBytes;
    truncated = true;
    p.kill('SIGKILL');
    finish();
    return;
   }
   chunks.push(chunk);
   bytes += chunk.length;
  });

  p.stderr.on('data', (chunk: Buffer) => {
   if (errBytes < 20000) {
    const slice = chunk.subarray(0, 20000 - errBytes);
    errChunks.push(slice);
    errBytes += slice.length;
   }
  });

  p.on('error', (err) => finish(err));
  p.on('close', (code) => {
   if (settled) return;
   if (code === 0 || truncated) {
    finish();
   } else {
    const stderr = Buffer.concat(errChunks).toString('utf8').trim();
    finish(Error(stderr || `Git exited ${code}`));
   }
  });
 });
}

export async function inspectWorkspaceFiles(projectId: string, scopeId: string, relPath = '.') {
 const scope = scoped('workspaceScopes', scopeId, projectId);
 const repo = scoped('repos', scope.repoId, projectId);
 const cleanPath = relPath || '.';
 if (isProtectedRelPath(cleanPath)) {
  throw Error('Protected file');
 }
 if (!existsSync(checkoutPath(repo.id))) {
  return redact({ initialized: false, scope, path: cleanPath, entries: [] });
 }
 const mapping = (await resolveScope(projectId, scopeId))!;
 const entries = listFiles(mapping.cwd, cleanPath).sort((a, b) => {
  if (a.directory !== b.directory) return a.directory ? -1 : 1;
  return a.name.localeCompare(b.name);
 });
 return redact({ initialized: true, scope: mapping.scope, path: cleanPath, entries });
}

export async function readWorkspaceScopedFile(projectId: string, scopeId: string, relPath: string) {
 const scope = scoped('workspaceScopes', scopeId, projectId);
 const repo = scoped('repos', scope.repoId, projectId);
 if (isProtectedRelPath(relPath) || relPath === '.') {
  throw Error('Protected file');
 }
 if (!existsSync(checkoutPath(repo.id))) {
  throw Error('Checkout not initialized yet');
 }
 const mapping = (await resolveScope(projectId, scopeId))!;
 const content = withScopedPath(mapping.cwd, relPath, false, (full) => readTextFile(full, MAX_INSPECT_BYTES));
 return redact({
  path: relPath,
  content,
  revision: hash(content),
  bytes: Buffer.byteLength(content, 'utf8')
 });
}

export interface WorkspaceDiffFile {
 path: string;
 status: string;
 untracked: boolean;
}

export async function inspectWorkspaceDiff(projectId: string, scopeId: string, targetPath?: string) {
 const scope = scoped('workspaceScopes', scopeId, projectId);
 const repo = scoped('repos', scope.repoId, projectId);
 if (targetPath !== undefined && targetPath !== '' && (isProtectedRelPath(targetPath) || targetPath === '.')) {
  throw Error('Protected file');
 }
 if (!existsSync(checkoutPath(repo.id))) {
  return {
   initialized: false,
   branch: null as string | null,
   files: [] as WorkspaceDiffFile[],
   diff: '',
   selectedPath: null as string | null,
   truncated: false
  };
 }

 const mapping = (await resolveScope(projectId, scopeId))!;
 const branch = await gitOutput(mapping.root, ['rev-parse', '--abbrev-ref', 'HEAD'], 1024, 15000)
  .then((value) => value.trim() || null)
  .catch(() => null);

 const scopeDir = relative(mapping.root, mapping.cwd).split(sep).join('/') || '.';
 const rawStatus = await gitOutput(
  mapping.root,
  ['status', '--porcelain=v1', '-uall', '-z', '--', scopeDir],
  1024 * 1024,
  30000
 );

 const files: WorkspaceDiffFile[] = [];
 const seen = new Set<string>();
 const tokens = rawStatus.split('\0');
 for (let i = 0; i < tokens.length; i++) {
  const entry = tokens[i];
  if (!entry || entry.length < 4) continue;
  const x = entry[0];
  const y = entry[1];
  const repoRelPath = entry.slice(3);
  // In git status --porcelain=v1 -z, renames/copies emit "XY new\0old\0".
  if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
   i++;
  }
  if (!repoRelPath || isProtectedRelPath(repoRelPath)) continue;
  const fullPath = resolve(mapping.root, repoRelPath);
  if (!inside(mapping.cwd, fullPath)) continue;
  const scopeRelPath = relative(mapping.cwd, fullPath).split(sep).join('/');
  if (!scopeRelPath || scopeRelPath === '.' || isProtectedRelPath(scopeRelPath)) continue;
  if (hasSymlinkSegment(mapping.cwd, scopeRelPath)) continue;
  const xy = entry.slice(0, 2);
  const untracked = xy === '??';
  try {
   const stat = lstatSync(fullPath);
   if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) continue;
  } catch (e: any) {
   // Deleted tracked files no longer exist on disk (ENOENT); skip untracked/unreadable errors.
   if (untracked || e?.code !== 'ENOENT') continue;
  }
  if (seen.has(scopeRelPath)) continue;
  seen.add(scopeRelPath);
  files.push({
   path: scopeRelPath,
   status: untracked ? '??' : xy.trim() || xy,
   untracked
  });
 }
 files.sort((a, b) => a.path.localeCompare(b.path));

 const requestedPath =
  targetPath === undefined
   ? (files.length > 0 ? files[0].path : null)
   : targetPath === ''
    ? null
    : targetPath;

 let selectedPath: string | null = null;
 let diff = '';
 let truncated = false;

 if (requestedPath) {
  if (isProtectedRelPath(requestedPath) || requestedPath === '.') {
   throw Error('Protected file');
  }
  const absTarget = filePath(mapping.cwd, requestedPath, true);
  const normalizedTarget = relative(mapping.cwd, absTarget).split(sep).join('/');
  if (!normalizedTarget || normalizedTarget === '.' || isProtectedRelPath(normalizedTarget)) {
   throw Error('Protected file');
  }
  if (hasSymlinkSegment(mapping.cwd, normalizedTarget)) {
   throw Error('Symlink paths are not allowed');
  }
  try {
   const stat = lstatSync(absTarget);
   if (stat.isDirectory()) throw Error('Path must refer to a file, not a directory');
   if (stat.isSymbolicLink()) throw Error('Symlink paths are not allowed');
   if (!stat.isFile() || stat.nlink !== 1) throw Error('Only regular, non-hardlinked files are allowed');
  } catch (e: any) {
   if (e?.code !== 'ENOENT') throw e;
  }

  const matched = files.find((f) => f.path === normalizedTarget);
  if (matched) {
   selectedPath = normalizedTarget;
   if (matched.untracked) {
    const preview = withScopedPath(mapping.cwd, normalizedTarget, false, (full) =>
     readTextPrefix(full, MAX_INSPECT_BYTES)
    );
    const formatted = formatNewFileDiff(normalizedTarget, preview.content);
    const capped = capUtf8(formatted, MAX_INSPECT_BYTES);
    diff = capped.text;
    truncated = preview.truncated || capped.truncated;
   } else {
    const repoRelTarget = relative(mapping.root, absTarget).split(sep).join('/');
    if (!inside(mapping.root, absTarget) || isProtectedRelPath(repoRelTarget)) {
     throw Error('Protected file');
    }
    let result: { stdout: string; truncated: boolean };
    try {
     result = await gitBounded(mapping.root, [...BASE_DIFF_ARGS, 'HEAD', '--', repoRelTarget], MAX_INSPECT_BYTES, 30000);
    } catch {
     // Unborn repository (no HEAD yet): combine staged index diff and unstaged working-tree diff.
     const cached = await gitBounded(mapping.root, [...BASE_DIFF_ARGS, '--cached', '--', repoRelTarget], MAX_INSPECT_BYTES, 30000);
     const unstaged = await gitBounded(mapping.root, [...BASE_DIFF_ARGS, '--', repoRelTarget], MAX_INSPECT_BYTES, 30000);
     if (cached.stdout && unstaged.stdout) {
      const capped = capUtf8(`${cached.stdout.trimEnd()}\n${unstaged.stdout}`, MAX_INSPECT_BYTES);
      result = {
       stdout: capped.text,
       truncated: cached.truncated || unstaged.truncated || capped.truncated
      };
     } else {
      result = cached.stdout ? cached : unstaged;
     }
    }
    diff = result.stdout;
    truncated = result.truncated;
   }
  }
 }

 return redact({
  initialized: true,
  branch,
  files,
  diff,
  selectedPath,
  truncated
 });
}

export function canonicalConversationId(projectId: string, changeId?: string): string {
 return hash(JSON.stringify(['project-conversation', projectId, changeId || null]));
}

export function canonicalConversationTitle(_projectId: string, changeId?: string): string {
 if (!changeId) return 'Project conversation';
 try {
  const title = String(get('changes', changeId)?.title || '').trim();
  if (title) return title;
 } catch {}
 return 'Change conversation';
}

export function ensureCanonicalConversationSession(
 projectId: string,
 changeId?: string,
 authorId?: string,
 workerModels?: WorkerSettings
): Row {
 const id = canonicalConversationId(projectId, changeId);
 const existing = get('workspaceSessions', id);
 const conversationScope = changeId ? 'change' : 'project';
 const title = canonicalConversationTitle(projectId, changeId);
 if (existing) {
  const patch: Record<string, any> = {};
  if (existing.conversationScope !== conversationScope) patch.conversationScope = conversationScope;
  if (changeId && existing.changeId !== changeId) patch.changeId = changeId;
  if (!existing.agentId) patch.agentId = 'orchestra';
  if (!existing.agentName) patch.agentName = 'Orchestra';
  if (!existing.mode) patch.mode = 'host';
  if (!existing.permissionMode) patch.permissionMode = 'manual';
  // Never surface the generic placeholder when the change title is known.
  if (changeId && (!existing.title || existing.title === 'Change conversation') && existing.title !== title) patch.title = title;
  if (Object.keys(patch).length > 0) {
   return put('workspaceSessions', { id: existing.id, ...patch });
  }
  return existing;
 }
 return put('workspaceSessions', {
  id,
  projectId,
  ...(changeId ? { changeId } : {}),
  conversationScope,
  agentId: 'orchestra',
  agentName: 'Orchestra',
  identity: 'You are Orchestra, the Project Assistant orchestrating subagents, reviews, merges, and deployments.',
  title,
  mode: 'host',
  permissionMode: 'manual',
  ...(authorId ? { authorId } : {}),
  ...(workerModels ? { workerModels } : {}),
  status: 'idle',
  thinkingLevel: 'off'
 });
}
