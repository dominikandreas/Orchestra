import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomBytes, createHash, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';
// Accept Orchestra settings while retaining compatibility with existing installations.
for(const [name,value] of Object.entries(process.env)){if(name.startsWith('ORCHESTRA_')&&value!==undefined&&process.env['RELAY_'+name.slice(10)]===undefined)process.env['RELAY_'+name.slice(10)]=value;}
export const dataDir=resolve(process.env.RELAY_DATA_DIR||process.env.ORCHESTRA_DATA_DIR||'.data');
mkdirSync(dataDir,{recursive:true,mode:0o700});
export const db=new DatabaseSync(join(dataDir,'relay.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id)); CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created TEXT NOT NULL); CREATE INDEX IF NOT EXISTS events_job ON events(job,seq); PRAGMA user_version=1;`);
export const GLOBAL_WORKSPACE_PROJECT_ID="__global__";
export type Row={id:string;created:string;updated:string;[key:string]:any};
let revision=1;
export function storeRevision(){return revision;}
function emitChange(kind:string,id:string,row?:Row){
 revision++;
 eventBus.emit('change',{
  revision,
  kind,
  id,
  projectId:row?.projectId,
  sessionId:row?.sessionId,
  workspaceSessionId:row?.workspaceSessionId,
  pipelineId:row?.pipelineId,
  changeId:row?.changeId,
  threadId:row?.threadId,
  jobId:row?.jobId,
  deploymentId:row?.deploymentId,
  authorId:row?.authorId
 });
}
export function all(kind:string):Row[]{return (db.prepare('SELECT data FROM records WHERE kind=?').all(kind) as any[]).map(r=>JSON.parse(r.data));}
export function get(kind:string,id:string):Row|undefined{if(!id)return undefined;const r=db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind,id) as any;return r?JSON.parse(r.data):undefined;}
export function put(kind:string,entry:Partial<Row>&{id?:string}):Row{if(kind==="projects"&&entry.id===GLOBAL_WORKSPACE_PROJECT_ID)throw Error("Reserved project ID");const old=entry.id?get(kind,entry.id):undefined;const now=new Date().toISOString();const row={id:randomUUID(),created:now,...old,...entry,updated:now} as Row;db.prepare('INSERT OR REPLACE INTO records(kind,id,data) VALUES(?,?,?)').run(kind,row.id,JSON.stringify(row));emitChange(kind,row.id,row);return row;}
export function del(kind:string,id:string){const old=get(kind,id);db.prepare('DELETE FROM records WHERE kind=? AND id=?').run(kind,id);if(old)emitChange(kind,id,old);}
export function transaction<T>(fn:()=>T):T{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}
export const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export const token=()=>randomBytes(32).toString('base64url');
const keyPath=join(dataDir,'master.key');if(!existsSync(keyPath))writeFileSync(keyPath,randomBytes(32),{mode:0o600});const key=readFileSync(keyPath);
export function encrypt(value:any){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);const body=Buffer.concat([c.update(JSON.stringify(value),'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),body]).toString('base64');}
export function decrypt(value:string){const b=Buffer.from(value,'base64'),d=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));d.setAuthTag(b.subarray(12,28));return JSON.parse(Buffer.concat([d.update(b.subarray(28)),d.final()]).toString());}
import { EventEmitter } from 'node:events';

export const eventBus = new EventEmitter();
eventBus.setMaxListeners(500);

export function event(job:string,type:string,data:any){
 const now = new Date().toISOString();
 const redacted = redact(data);
 const info = db.prepare('INSERT INTO events(job,type,data,created) VALUES(?,?,?,?)').run(job,type,JSON.stringify(redacted),now);
 const seq = Number(info.lastInsertRowid);
 eventBus.emit(`event:${job}`, { seq, job, type, data: redacted, created: now });
}
export function events(job:string,after=0){return (db.prepare('SELECT * FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT 500').all(job,after) as any[]).map(r=>({...r,data:JSON.parse(r.data)}));}
export function allEvents(job:string,after=0){return (db.prepare('SELECT * FROM events WHERE job=? AND seq>? ORDER BY seq').all(job,after) as any[]).map(r=>({...r,data:JSON.parse(r.data)}));}
export function maxEventSeq(job:string):number{const row=db.prepare('SELECT COALESCE(MAX(seq),0) AS maxSeq FROM events WHERE job=?').get(job) as any;return Number(row?.maxSeq||0);}
export function copyEvents(fromJob:string,toJob:string){db.prepare('INSERT INTO events(job,type,data,created) SELECT ?,type,data,created FROM events WHERE job=? ORDER BY seq').run(toJob,fromJob);}
export function deleteEventsForJob(jobId:string):number{if(!jobId)return 0;const info=db.prepare('DELETE FROM events WHERE job=?').run(jobId);return Number(info.changes||0);}
export function countEvents():number{const row=db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as any;return Number(row?.cnt||0);}
// Match against the JSON-encoded form so quotes and newlines in the query line up with stored text.
export function searchEvents(q:string,types:string[],limit=2000,jobs?:string[]){
 if(jobs&&jobs.length===0)return [];
 const pattern='%'+JSON.stringify(q).slice(1,-1).replace(/[\\%_]/g,m=>'\\'+m)+'%';
 const typeSql=types.map(()=>'?').join(',');
 if(jobs&&jobs.length>0){
  // Batch large IN lists safely under SQLite's bind parameter limit without starving later chunks.
  const out:any[]=[];
  const chunkSize=400;
  for(let i=0;i<jobs.length;i+=chunkSize){
   const slice=jobs.slice(i,i+chunkSize);
   const rows=db.prepare(`SELECT seq,job,type,data FROM events WHERE job IN (${slice.map(()=>'?').join(',')}) AND type IN (${typeSql}) AND data LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ?`).all(...slice,...types,pattern,limit) as any[];
   for(const r of rows)out.push({...r,data:JSON.parse(r.data)});
  }
  out.sort((a,b)=>b.seq-a.seq);
  return out.slice(0,limit);
 }
 return (db.prepare(`SELECT seq,job,type,data FROM events WHERE type IN (${typeSql}) AND data LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ?`).all(...types,pattern,limit) as any[]).map(r=>({...r,data:JSON.parse(r.data)}));
}
export const admin=(u:Row)=>['owner','admin'].includes(u.role);
export const canProject=(u:Row,id:string)=>id===GLOBAL_WORKSPACE_PROJECT_ID?admin(u):admin(u)||(u.projects||[]).includes(id);
export const canOperate=(u:Row,id:string)=>canProject(u,id)&&u.role!=='viewer';
export function audit(actor:string,action:string,target:string){put('audit',{actor,action,target});}
export function issueInvite(userId?:string,role='viewer',projects:string[]=[],hours=24){const secret=token();const row=put('invites',{hash:hash(secret),userId,role,projects,expires:Date.now()+hours*3600000});return {id:row.id,token:secret};}
export function redeemInvite(secret:string,name:string){return transaction(()=>{const invite=all('invites').find(i=>i.hash===hash(secret)&&i.expires>Date.now());if(!invite)throw Error('This invite has expired or was already used.');const user=invite.userId?get('users',invite.userId):put('users',{name,role:invite.role,projects:invite.projects});if(!user||user.disabled)throw Error('Account unavailable');const raw=token();put('devices',{userId:user.id,name:'Browser',hash:hash(raw)});del('invites',invite.id);return {token:raw,user};});}

export function collectSecrets():string[]{
 const out:string[]=[];
 for(const c of all('connections')){
  if(!c.secret)continue;
  try{
   const secret=decrypt(c.secret);
   for(const key of ['key','access','refresh'])if(typeof secret[key]==='string'&&secret[key].length>7)out.push(secret[key]);
  }catch{}
 }
 // Sort longest-first so shorter secret prefixes never mask longer secret tails during replacement.
 return [...new Set(out)].sort((a,b)=>b.length-a.length);
}
export function redactText(input:string,secrets:string[]):string{
 let text=input;
 for(const s of secrets)if(text.includes(s))text=text.split(s).join('[REDACTED]');
 return text;
}
export function redact(value:any):any{let text=JSON.stringify(value);if(text===undefined)return value;for(const s of collectSecrets())text=text.split(s).join('[REDACTED]');try{return JSON.parse(text)}catch{return '[Redacted output]';}}

// Persist across restarts and share across provider connections on this installation.
export function installationDeviceId():string {
 return transaction(()=>{
  const existing=get('system','installation');
  if(existing?.deviceId)return existing.deviceId;
  return put('system',{id:'installation',deviceId:randomUUID()}).deviceId;
 });
}
