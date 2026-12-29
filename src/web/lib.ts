import {requestOptions} from './request';
export type Item=Record<string,any>;
// Shared wire DTOs (types only; zero runtime weight in the web bundle).
export type { ApiRow, ApiJob, ApiChange, ApiRepo, ApiConsole, ApiDeployment, ApiPreviewOrigin, ApiSession, ApiTurn, ApiApproval, ApiMcpServer, ApiProject, ApiWorkflow, ApiAgent, ApiUser, ApiDevice, ApiPipelineDecision } from '../shared/api-types';
import type { ApiPreviewOrigin } from '../shared/api-types';
import { slugifyPreviewSubdomain, validatePreviewSubdomain } from '../shared/preview-subdomain';
export { slugifyPreviewSubdomain, validatePreviewSubdomain };
import { GLOBAL_WORKSPACE_PROJECT_ID, THINKING_LEVELS, type ThinkingLevel } from '../shared/constants';
export { GLOBAL_WORKSPACE_PROJECT_ID, THINKING_LEVELS, type ThinkingLevel };
export function realProjectId(project?:string|null):string{
 return !project||project==='all'||project===GLOBAL_WORKSPACE_PROJECT_ID?'':project;
}

export const token=()=>{try{return localStorage.getItem('relay.device');}catch{return null;}};

/**
 * Clears the stored device token ONLY when the server explicitly rejected it with
 * HTTP 401. Network errors, 5xx responses, and other failures keep the token so a
 * transient backend outage does not silently sign the user out.
 */
export function clearStoredTokenIfUnauthorized(err:unknown):boolean{
 const status=(err as {status?:unknown}|null|undefined)?.status;
 if(status!==401)return false;
 try{
  localStorage.removeItem('relay.device');
  return true;
 }catch{return false;}
}
const etagCache=new Map<string,{etag:string;data:any}>();
let etagToken='';
export function clearApiCache(){etagCache.clear();}

export async function api(path:string,method='GET',data?:any){
 const tok=token()||'';
 if(tok!==etagToken){etagCache.clear();etagToken=tok;}
 const upper=method.toUpperCase();
 const opts=requestOptions(upper,tok||undefined,data);
 const cached=upper==='GET'?etagCache.get(path):undefined;
 if(cached?.etag){
  opts.headers={...(opts.headers as Record<string,string>), 'If-None-Match':cached.etag};
 }
 const r=await fetch('/api'+path,opts);
 if(r.status===304&&cached)return cached.data;
 const b=await r.json().catch(()=>({}));
 if(!r.ok){
  if(r.status===401)etagCache.clear();
  throw Object.assign(Error(b.error||`Request failed (${r.status})`),{status:r.status});
 }
 if(upper==='GET'){
  const etag=r.headers.get('etag');
  if(etag){
   if(etagCache.size>=64&&!etagCache.has(path)){
    const first=etagCache.keys().next().value;
    if(first!==undefined)etagCache.delete(first);
   }
   etagCache.set(path,{etag,data:b});
  }
 }
 return b;
}

export type InvalidateDetail={revision?:number;kinds?:string[];ids?:string[]};
const INVALIDATE_EVENT='orchestra:invalidate';
export function emitInvalidate(detail:InvalidateDetail){
 if(typeof window!=='undefined'){
  window.dispatchEvent(new CustomEvent<InvalidateDetail>(INVALIDATE_EVENT,{detail}));
 }
}
export function onInvalidate(kinds:string[],handler:(detail:InvalidateDetail)=>void){
 if(typeof window==='undefined')return ()=>{};
 const kindSet=new Set(kinds);
 const listener=(ev:Event)=>{
  const detail=(ev as CustomEvent<InvalidateDetail>).detail||{};
  if(!detail.kinds?.length||detail.kinds.some(k=>kindSet.has(k)))handler(detail);
 };
 window.addEventListener(INVALIDATE_EVENT,listener);
 return ()=>window.removeEventListener(INVALIDATE_EVENT,listener);
}

/** Subscribe to an authenticated Server-Sent Events stream with automatic reconnect and block parsing. */
export function subscribeSse(
 getUrl:string|(()=>string),
 options:{
  onEvent:(eventName:string,data:any,id?:string)=>void;
  onStatusChange?:(connected:boolean)=>void;
  reconnectMs?:number;
 }
):()=>void{
 const controller=new AbortController();
 const baseDelay=options.reconnectMs??2000;
 let delay=baseDelay;
 const connect=async()=>{
  while(!controller.signal.aborted){
   try{
    const url=typeof getUrl==='function'?getUrl():getUrl;
    const tok=token();
    const res=await fetch(url,{
     headers:tok?{Authorization:`Bearer ${tok}`}:{},
     signal:controller.signal
    });
    if(!res.ok||!res.body){
     options.onStatusChange?.(false);
     if(res.status===401||res.status===403||res.status===404)break;
     throw Error(`SSE failed (${res.status})`);
    }
    options.onStatusChange?.(true);
    delay=baseDelay;
    const reader=res.body.getReader();
    const decoder=new TextDecoder();
    let buf='';
    while(true){
     const {value,done}=await reader.read();
     if(done)break;
     buf+=decoder.decode(value,{stream:true});
     let match:RegExpExecArray|null;
     while((match=/\r?\n\r?\n/.exec(buf))!==null){
      const block=buf.slice(0,match.index);
      buf=buf.slice(match.index+match[0].length);
      if(!block.trim())continue;
      let eventName='message',eventId:string|undefined;
      const dataLines:string[]=[];
      for(const line of block.split(/\r?\n/)){
       if(!line||line.startsWith(':'))continue;
       if(line.startsWith('event:'))eventName=line.slice(6).trim();
       else if(line.startsWith('id:'))eventId=line.slice(3).trim();
       else if(line.startsWith('data:'))dataLines.push(line.slice(5).replace(/^ /,''));
      }
      if(!dataLines.length)continue;
      try{
       options.onEvent(eventName,JSON.parse(dataLines.join('\n')),eventId);
      }catch{}
     }
    }
   }catch{}
   options.onStatusChange?.(false);
   if(controller.signal.aborted)break;
   await new Promise(r=>setTimeout(r,delay));
   delay=Math.min(delay*2,15000);
  }
 };
 void connect();
 return ()=>controller.abort();
}

export function ago(s?:string|number){
 if(!s)return '';
 const m=Math.floor((Date.now()-new Date(s).getTime())/60000);
 if(m<1)return 'now';
 if(m<60)return `${m}m`;
 if(m<1440)return `${Math.floor(m/60)}h`;
 if(m<43200)return `${Math.floor(m/1440)}d`;
 return new Date(s).toLocaleDateString([],{month:'short',day:'numeric'});
}
export const label=(s?:string)=>s?s.replaceAll('_',' ').replace(/^\w/,x=>x.toUpperCase()):'';
export const cx=(...c:any[])=>c.filter(Boolean).join(' ');
export const short=(sha?:string)=>sha?sha.slice(0,7):'';
export const shortDigest=(digest?:string)=>!digest?'':digest.startsWith('sha256:')?`sha256:${digest.slice(7,19)}`:digest.slice(0,12);

export const thinkingLevels=THINKING_LEVELS;
export const thinkingLabel:Record<string,string>={off:'Off',minimal:'Minimal',low:'Low',medium:'Medium',high:'High',xhigh:'Max'};

/** Autonomy levels, from most to least supervised. */
export const autonomyModes=[
 {value:'approve',label:'Ask first',description:'Waits for approval before editing files.'},
 {value:'prepare',label:'Prepare',description:'Edits, tests and opens a change request. You merge.'},
 {value:'auto',label:'Auto-merge',description:'Merges when required tests and reviews pass.'}
];
export const autonomyLabel=(v?:string)=>autonomyModes.find(m=>m.value===v)?.label||'Prepare';

export function repoSourceMeta(repo?:Item):{kind:'self'|'remote'|'local'|'unknown';label:string;tone:string}{
 if(repo?.self)return {kind:'self',label:'Self mirror',tone:'neutral'};
 const src=String(repo?.source||'').trim();
 if(/^(https?:\/\/|ssh:\/\/|git:\/\/|git@)/i.test(src))return {kind:'remote',label:'Remote Git',tone:'live'};
 if(src)return {kind:'local',label:'Local path',tone:'neutral'};
 return {kind:'unknown',label:'Unconfigured',tone:'warn'};
}

export const jobKinds=[
 {value:'implement',label:'Implement'},
 {value:'review',label:'Review'},
 {value:'address',label:'Address feedback'},
 {value:'conflict',label:'Resolve conflicts'},
 {value:'test',label:'Run tests'},
 {value:'coverage',label:'Improve coverage'},
 {value:'improve',label:'Improve'},
 {value:'adapt',label:'Adapt agents'},
 {value:'system',label:'System'}
];
export const kindLabel=(v?:string)=>jobKinds.find(k=>k.value===v)?.label||label(v);
export const promptOptionalKinds=['review','test','address','conflict','coverage','improve'];
export const isPromptOptionalKind=(kind?:string)=>promptOptionalKinds.includes(kind||'');

export const triggers=[
 {value:'change_created',label:'Change request opened'},
 {value:'change_updated',label:'Change request updated'},
 {value:'comment',label:'Comment added'},
 {value:'conflict',label:'Merge conflict detected'},
 {value:'test_failed',label:'Tests failed'},
 {value:'schedule',label:'Schedule'}
];
export const triggerLabel=(v?:string)=>triggers.find(t=>t.value===v)?.label||label(v);

/** Session status groups used for sorting and dot colours. */
export const activeStatuses=['running','queued'];
export const attentionStatuses=['awaiting_approval','blocked','failed','interrupted'];
export const statusLabel:Record<string,string>={succeeded:'Succeeded',linked:'Linked',authoring:'Authoring',cancelling:'Cancelling',needs_approval:'Needs approval',timed_out:'Timed out',idle_timed_out:'Idle timeout',rejected:'Rejected',superseded:'Superseded',revoked:'Revoked',checkout_dirty:'Dirty checkout',permission_denied:'Permission denied',exit_error:'Exit error',running:'Running',queued:'Queued',completed:'Done',failed:'Failed',blocked:'Blocked',awaiting_approval:'Needs approval',interrupted:'Interrupted',cancelled:'Stopped',idle:'Idle',open:'Open',merged:'Merged',closed:'Closed',passed:'Passed',not_run:'Not run',starting:'Starting',stopped:'Stopped',ready:'Ready',importing:'Importing',error:'Error',connected:'Connected',disconnected:'Not connected',pending:'Pending',active:'Active',draft:'Draft',enabled:'Enabled',paused:'Paused'};
export const statusText=(s?:string)=>s?statusLabel[s]||label(s):'';
export function statusTone(s?:string){
 if(!s)return 'neutral';
 if(['authoring','cancelling','running','queued','starting','pending','importing'].includes(s))return 'live';
 if(['succeeded','linked','completed','passed','merged','connected','active','enabled','ready'].includes(s))return 'ok';
 if(['timed_out','idle_timed_out','permission_denied','exit_error','checkout_dirty','failed','error','blocked'].includes(s))return 'bad';
 if(['needs_approval','rejected','superseded','revoked','awaiting_approval','interrupted','disconnected','draft'].includes(s))return 'warn';
 if(s==='open')return 'open';
 return 'neutral';
}

export function modelsFor(connection:Item|undefined,catalog:Item[]):Item[]{
 if(!connection)return [];
 return connection.models||catalog.find(p=>p.id===connection.provider)?.models||connection.config?.models||[];
}

export const imagePayload=(images:Item[])=>images.map(img=>{
 const hasInlineUrl=typeof img.url==='string'&&img.url.startsWith('data:')&&typeof img.data==='string';
 return {type:'image',data:img.data,mimeType:img.mimeType,name:img.name,...(!hasInlineUrl&&img.url?{url:img.url}:{})};
});

export const lifetimeOptions = [
  { value: 30, label: '30 minutes idle' },
  { value: 60, label: '1 hour idle' },
  { value: 360, label: '6 hours idle' },
  { value: 1440, label: '24 hours idle' },
  { value: 10080, label: '7 days idle' },
  { value: 0, label: '♾️ Infinite (never auto-stops)' },
];

export function lifetimeOptionsFor(defaultMinutes = 30) {
  return lifetimeOptions.map((opt) =>
    opt.value === defaultMinutes ? { ...opt, label: `${opt.label} (default)` } : opt
  );
}

export function formatLifetime(minutes?: number, defaultMinutes = 30) {
  const effective = minutes === undefined || minutes === null ? defaultMinutes : minutes;
  if (effective === 0) return 'Infinite';
  if (effective < 60) return `${effective}m idle`;
  if (effective < 1440) return `${Math.round(effective / 60)}h idle`;
  return `${Math.round(effective / 1440)}d idle`;
}

/** Session job filters that the dashboard counts link to. Shared so counts and destinations never diverge. */
export type JobAttentionFilter='ongoing'|'attention';
export function jobMatchesFilter(job:Item,filter:JobAttentionFilter):boolean{
 if(!job||job.archived)return false;
 return (filter==='ongoing'?activeStatuses:attentionStatuses).includes(job.status);
}
/** Jobs in a project scope ('' / 'all' / the global workspace mean every project). */
export function jobsInScope(jobs:Item[]|undefined,project?:string|null):Item[]{
 const pid=realProjectId(project);
 return (jobs||[]).filter(j=>!pid||j.projectId===pid);
}
export function countJobsByFilter(jobs:Item[]|undefined,project?:string|null):{ongoing:number;attention:number}{
 const scoped=jobsInScope(jobs,project);
 return {ongoing:scoped.filter(j=>jobMatchesFilter(j,'ongoing')).length,attention:scoped.filter(j=>jobMatchesFilter(j,'attention')).length};
}

export function deploymentPreviewTarget(deployment: Item, previewOrigin?: ApiPreviewOrigin | null) {
  const showDefault = deployment.publicAccess === true && previewOrigin?.mode === 'origin';
  const label = deployment.previewSubdomain || (showDefault ? 'd-' + deployment.id.replace(/-/g, '').toLowerCase() : null);
  return namedPreviewTarget(label, previewOrigin);
}

export function namedPreviewTarget(
  previewSubdomain?: string | null,
  previewOrigin?: ApiPreviewOrigin | null
): { subdomain: string; host: string; url?: string } | null {
  if (!previewSubdomain) return null;
  if (previewOrigin?.mode === 'origin' && previewOrigin.suffix) {
    const host = `${previewSubdomain}.${previewOrigin.suffix}`;
    return { subdomain: previewSubdomain, host, url: `${previewOrigin.scheme}://${host}` };
  }
  return { subdomain: previewSubdomain, host: previewSubdomain };
}

export function previewSubdomainFieldHint(
  input: string,
  customName: string,
  previewOrigin: ApiPreviewOrigin | undefined,
  mode: 'create' | 'edit',
  targetKind: 'deployment' | 'console'
): { hint: string; error: string | null } {
  const trimmed = input.trim();
  if (trimmed) {
    const check = validatePreviewSubdomain(trimmed);
    if (!check.ok) return { hint: check.error, error: check.error };
    if (previewOrigin?.mode === 'origin' && previewOrigin.suffix) {
      return { hint: `Preview URL: ${previewOrigin.scheme}://${check.value}.${previewOrigin.suffix}`, error: null };
    }
    return { hint: `Named subdomain: ${check.value} (used in per-deployment origin mode).`, error: null };
  }
  if (mode === 'create') {
    const autoSlug = slugifyPreviewSubdomain(customName);
    if (autoSlug) {
      if (previewOrigin?.mode === 'origin' && previewOrigin.suffix) {
        return { hint: `Leave blank to auto-assign ${previewOrigin.scheme}://${autoSlug}.${previewOrigin.suffix} if available.`, error: null };
      }
      return { hint: `Leave blank to auto-derive "${autoSlug}" from custom label if available.`, error: null };
    }
  }
  if (previewOrigin?.mode === 'origin' && previewOrigin.suffix) {
    return {
      hint: `Optional single DNS label for ${previewOrigin.scheme}://<name>.${previewOrigin.suffix}. Leave blank to use a generated ${targetKind} ID subdomain.`,
      error: null
    };
  }
  return {
    hint: `Optional single DNS label (lowercase letters, digits, hyphens). Leave blank to use a generated ${targetKind} ID subdomain.`,
    error: null
  };
}

export function shortHash(hash:string){
 return hash.length>15?`${hash.slice(0,8)}…${hash.slice(-6)}`:hash;
}
export function localTimestamp(value?:string){
 return value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleString():'—';
}
export function elapsedTime(ms:number){
 if(!Number.isFinite(ms)||ms<0)return '—';
 if(ms<1000)return `${Math.floor(ms)}ms`;
 const seconds=Math.floor(ms/1000);
 return `${seconds>=60?`${Math.floor(seconds/60)}m `:''}${seconds%60}s`;
}
