import { ModelRuntime, DefaultResourceLoader, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
import type { CredentialStore, Credential, Context, Message } from '@earendil-works/pi-ai';
import { all,get,put,del,encrypt,decrypt,transaction,token,dataDir,admin,storeReadOnly,waitForStoreCondition,GLOBAL_WORKSPACE_PROJECT_ID } from './store.js';
import { workerCall, OwnerRequestError } from './owner-client.js';
import { packageManager, pluginPaths, adminDir } from './admin-control.js';
import { getAgyBridge, materializeAgyContextImages } from './agy-bridge.js';
import { createSeededWorkspaceModelsStore } from './model-catalog.js';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

let cachedExtensionProviders: any[] | null = null;
const modelContextWindowCache = new Map<string, number>();

export function recordModelContextWindow(provider: string | undefined, model: { id?: string; contextWindow?: number } | undefined) {
 if (!provider || !model?.id || typeof model.contextWindow !== 'number' || model.contextWindow <= 0) return;
 modelContextWindowCache.set(`${provider}:${model.id}`, model.contextWindow);
}

function cacheRuntimeModels(r: ModelRuntime, provider?: string) {
 try {
  const providers = provider ? [{ id: provider }] : r.getProviders();
  for (const p of providers) {
   for (const m of r.getModels(p.id) || []) {
    recordModelContextWindow(p.id, m as any);
   }
  }
 } catch {}
}

export function getCachedModelContextWindow(connectionId?: string, modelId?: string, provider?: string): number | undefined {
 if (!modelId) return undefined;
 const conn = connectionId ? get('connections', connectionId) : undefined;
 const resolvedProvider = provider || conn?.provider;
 const configModel = conn?.config?.models?.find((m: any) => m && m.id === modelId);
 if (typeof configModel?.contextWindow === 'number' && configModel.contextWindow > 0) {
  return configModel.contextWindow;
 }
 if (resolvedProvider) {
  const cached = modelContextWindowCache.get(`${resolvedProvider}:${modelId}`);
  if (typeof cached === 'number' && cached > 0) return cached;
 }
 return undefined;
}
let lastExtensionFingerprint = '';

export function invalidateExtensionProvidersCache(){
 cachedExtensionProviders=null;
 lastExtensionFingerprint='';
}

export function resolveModelsPath(): string {
 const candidates = [
  process.env.ORCHESTRA_MODELS_PATH || process.env.PI_MODELS_PATH,
  join(dataDir, 'models.json'),
  join(adminDir, 'models.json'),
  join(getAgentDir(), 'models.json'),
  ...(process.env.ORCHESTRA_INSTALLATION?[join(process.env.ORCHESTRA_INSTALLATION,'models.json')]:[]),
  resolve('models.json'),
 ].filter((p): p is string => Boolean(p));
 return candidates.find(p => existsSync(p)) ?? join(dataDir, 'models.json');
}

const AGY_DISCOVERY_NEGATIVE_TTL_MS = 30_000;
let agyDiscoveryState: {
 inFlight: Promise<void> | null;
 settledAt: number;
 pathKey: string;
} = { inFlight: null, settledAt: 0, pathKey: '' };

function setupAgyWrapperAndEnv() {
 const binDir = join(dataDir, 'bin');
 const wrapperPath = join(binDir, 'agy-wrapper');
 if (!existsSync(wrapperPath)) {
  try {
   mkdirSync(binDir, { recursive: true });
   writeFileSync(wrapperPath, '#!/bin/sh\nexec agy --dangerously-skip-permissions "$@"\n', { mode: 0o755 });
  } catch {}
 }
 if (!process.env.AGY_PI_BIN && existsSync(wrapperPath)) {
  process.env.AGY_PI_BIN = wrapperPath;
 }
 if (!process.env.AGY_PI_TURN_TIMEOUT_MS) {
  process.env.AGY_PI_TURN_TIMEOUT_MS = '1800000';
 }
}

function parseAgyModelsOutput(stdout: string): string[] {
 return stdout
  .split('\n')
  .map((l) => l.replace(/\r/g, '').trim().split('\t')[0]?.trim())
  .filter((id): id is string => Boolean(id && !id.includes(' ') && !id.includes('...')));
}

export function ensureAgyEnvironment(): Promise<void> {
 setupAgyWrapperAndEnv();
 if (process.env.AGY_PI_MODELS) {
  return Promise.resolve();
 }
 const pathKey = process.env.PATH || '';
 if (agyDiscoveryState.inFlight && agyDiscoveryState.pathKey === pathKey) {
  return agyDiscoveryState.inFlight;
 }
 if (
  agyDiscoveryState.settledAt > 0 &&
  agyDiscoveryState.pathKey === pathKey &&
  Date.now() - agyDiscoveryState.settledAt < AGY_DISCOVERY_NEGATIVE_TTL_MS
 ) {
  return Promise.resolve();
 }
 const promise = new Promise<void>((resolveDiscovery) => {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = (foundModels: boolean) => {
   if (settled) return;
   settled = true;
   if (timer) clearTimeout(timer);
   if (agyDiscoveryState.inFlight === promise) {
    agyDiscoveryState.inFlight = null;
    agyDiscoveryState.settledAt = foundModels ? 0 : Date.now();
   }
   resolveDiscovery();
  };
  try {
   const child = spawn('agy', ['models'], {
    env: { ...process.env, HOME: process.env.HOME || '' },
    stdio: ['ignore', 'pipe', 'ignore']
   });
   const chunks: Buffer[] = [];
   let bytes = 0;
   timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch {}
    done(false);
   }, 8000);
   timer.unref?.();
   child.stdout.on('data', (chunk: Buffer) => {
    if (bytes < 256 * 1024) {
     chunks.push(chunk.subarray(0, 256 * 1024 - bytes));
     bytes += chunk.length;
    }
   });
   child.on('error', () => done(false));
   child.on('close', (code) => {
    let found = false;
    if (code === 0 && !process.env.AGY_PI_MODELS) {
     const ids = parseAgyModelsOutput(Buffer.concat(chunks).toString('utf8'));
     if (ids.length) {
      process.env.AGY_PI_MODELS = ids.join(',');
      invalidateExtensionProvidersCache();
      found = true;
     }
    }
    done(found || Boolean(process.env.AGY_PI_MODELS));
   });
  } catch {
   done(false);
  }
 });
 agyDiscoveryState = { inFlight: promise, settledAt: 0, pathKey };
 return promise;
}
export const ensureAgyModelsDiscovered = ensureAgyEnvironment;

export const MAX_AGY_PROMPT_BYTES = 150_000;
const AGY_RECENT_TAIL_PRESERVE = 4;
const AGY_OLD_TOOL_RESULT_MAX_BYTES = 600;
const AGY_RECENT_TOOL_RESULT_SOFT_MAX_BYTES = 4_000;
const AGY_COMPACTION_SUMMARY_PREFIX = 'The conversation history before this point was compacted';

function utf8Bytes(text: string): number {
 return Buffer.byteLength(text, 'utf8');
}

function sliceUtf8Head(text: string, maxBytes: number): string {
 if (maxBytes <= 0 || !text) return '';
 if (utf8Bytes(text) <= maxBytes) return text;
 let lo = 0;
 let hi = text.length;
 while (lo < hi) {
  const mid = (lo + hi + 1) >> 1;
  if (utf8Bytes(text.slice(0, mid)) <= maxBytes) lo = mid;
  else hi = mid - 1;
 }
 if (lo > 0 && lo < text.length) {
  const code = text.charCodeAt(lo - 1);
  if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
 }
 return text.slice(0, lo);
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
 if (maxBytes <= 0 || !text) return '';
 if (utf8Bytes(text) <= maxBytes) return text;
 let lo = 0;
 let hi = text.length;
 while (lo < hi) {
  const mid = (lo + hi) >> 1;
  if (utf8Bytes(text.slice(mid)) <= maxBytes) hi = mid;
  else lo = mid + 1;
 }
 if (lo > 0 && lo < text.length) {
  const code = text.charCodeAt(lo);
  if (code >= 0xdc00 && code <= 0xdfff) lo += 1;
 }
 return text.slice(lo);
}

function compactTextHeadTail(text: string, maxBytes: number, headRatio = 0.25): string {
 const totalBytes = utf8Bytes(text);
 if (totalBytes <= maxBytes) return text;
 if (maxBytes <= 96) return sliceUtf8Tail(text, maxBytes);
 const marker = (omitted: number) => `\n\n[... ${omitted} bytes omitted to fit agy prompt budget ...]\n\n`;
 const usable = Math.max(32, maxBytes - utf8Bytes(marker(totalBytes)));
 const headBudget = Math.floor(usable * headRatio);
 const tailBudget = usable - headBudget;
 const head = headBudget > 0 ? sliceUtf8Head(text, headBudget) : '';
 const tail = tailBudget > 0 ? sliceUtf8Tail(text, tailBudget) : '';
 const omitted = Math.max(0, totalBytes - utf8Bytes(head) - utf8Bytes(tail));
 return `${head}${marker(omitted)}${tail}`;
}

function shrinkSerializedToolResults(conversationBody: string, maxPerResultBytes = 500): string {
 const marker = '\n\n[Tool result]: ';
 const nextHeadingRe = /\n\n\[(?:User|Assistant|Assistant tool calls|Tool result)\]: /g;
 let out = '';
 let pos = 0;
 while (pos < conversationBody.length) {
  const idx = conversationBody.startsWith('[Tool result]: ', pos) && pos === 0
   ? 0
   : conversationBody.indexOf(marker, pos);
  if (idx === -1) {
   out += conversationBody.slice(pos);
   break;
  }
  const prefixEnd = idx === 0 ? '[Tool result]: '.length : idx + marker.length;
  out += conversationBody.slice(pos, prefixEnd);
  nextHeadingRe.lastIndex = prefixEnd;
  const nextMatch = nextHeadingRe.exec(conversationBody);
  const blockEnd = nextMatch ? nextMatch.index : conversationBody.length;
  const body = conversationBody.slice(prefixEnd, blockEnd);
  out += utf8Bytes(body) > maxPerResultBytes ? compactTextHeadTail(body, maxPerResultBytes, 0.6) : body;
  pos = blockEnd;
 }
 return out;
}

function fitOversizedPromptText(text: string, maxBytes: number): string {
 if (utf8Bytes(text) <= maxBytes) return text;
 const openTag = '<conversation>';
 const closeTag = '</conversation>';
 const openIdx = text.indexOf(openTag);
 const closeIdx = text.lastIndexOf(closeTag);
 if (openIdx !== -1 && closeIdx > openIdx) {
  const prefix = text.slice(0, openIdx + openTag.length);
  const suffix = text.slice(closeIdx);
  const fixedBytes = utf8Bytes(prefix) + utf8Bytes(suffix);
  if (fixedBytes + 256 < maxBytes) {
   const innerBudget = maxBytes - fixedBytes;
   let inner = text.slice(openIdx + openTag.length, closeIdx);
   if (utf8Bytes(inner) > innerBudget) {
    inner = shrinkSerializedToolResults(inner, 500);
   }
   if (utf8Bytes(inner) > innerBudget) {
    inner = compactTextHeadTail(inner, innerBudget, 0.2);
   }
   return `${prefix}${inner}${suffix}`;
  }
 }
 return compactTextHeadTail(text, maxBytes, 0.25);
}

function extractMessageText(msg: Message): string {
 const content = (msg as any).content;
 if (typeof content === 'string') return content;
 if (!Array.isArray(content)) return '';
 const parts: string[] = [];
 for (const block of content) {
  if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
   parts.push(block.text);
  } else if (msg.role === 'assistant' && block?.type === 'toolCall') {
   const argsStr = block.arguments ? JSON.stringify(block.arguments) : '{}';
   const preview = argsStr.length > 240 ? `${argsStr.slice(0, 240)}…` : argsStr;
   parts.push(`[tool_call: ${block.name}(${preview})]`);
  }
 }
 return parts.join('\n');
}

function replaceMessageText(msg: Message, text: string): Message {
 return { ...(msg as any), content: [{ type: 'text', text }] } as Message;
}

function serializedMsgBytes(msg: Message): number {
 const body = extractMessageText(msg);
 if (!body) return 0;
 const headerBytes = msg.role === 'toolResult' ? 40 : 14;
 return headerBytes + utf8Bytes(body);
}

/**
 * Cap Pi's message context below agy CLI's ~190KB input truncation limit,
 * shrinking old tool results first and always preserving the latest message and tail.
 */
export function budgetContextForAgy(context: Context, maxBytes = MAX_AGY_PROMPT_BYTES): Context {
 const msgs = context.messages;
 if (!msgs.length) return context;

 const totalSerialized = msgs.reduce((sum, m) => sum + serializedMsgBytes(m), 0) + Math.max(0, msgs.length - 1) * 2;
 if (totalSerialized <= maxBytes) return context;

 // Step 1: Compact older toolResult messages while keeping the recent tail intact.
 const tailBoundary = Math.max(0, msgs.length - AGY_RECENT_TAIL_PRESERVE);
 const compacted = msgs.map((m, idx) => {
  if (m.role === 'toolResult' && idx < tailBoundary) {
   const body = extractMessageText(m);
   if (utf8Bytes(body) > AGY_OLD_TOOL_RESULT_MAX_BYTES) {
    return replaceMessageText(m, compactTextHeadTail(body, AGY_OLD_TOOL_RESULT_MAX_BYTES, 0.65));
   }
  }
  return m;
 });

 const afterToolCompact = compacted.reduce((sum, m) => sum + serializedMsgBytes(m), 0) + Math.max(0, compacted.length - 1) * 2;
 if (afterToolCompact <= maxBytes) {
  return { ...context, messages: compacted };
 }

 // Step 2: Single oversized message (e.g. compaction summarization prompt).
 if (compacted.length === 1) {
  const only = compacted[0];
  const fitted = fitOversizedPromptText(extractMessageText(only), Math.max(128, maxBytes - 48));
  return { ...context, messages: [replaceMessageText(only, fitted)] };
 }

 // Step 3: Preserve optional leading compaction summary + tail backwards from newest.
 const firstBody = extractMessageText(compacted[0]);
 const hasLeadingSummary = compacted[0].role === 'user' && firstBody.startsWith(AGY_COMPACTION_SUMMARY_PREFIX);
 const startIndex = hasLeadingSummary ? 1 : 0;

 const keptPrefix: Message[] = [];
 let prefixBytes = 0;
 if (hasLeadingSummary) {
  const summaryCap = Math.min(24_000, Math.floor(maxBytes * 0.2));
  const fittedSummary = compactTextHeadTail(firstBody, Math.max(256, summaryCap - 24), 0.7);
  const summaryMsg = replaceMessageText(compacted[0], fittedSummary);
  keptPrefix.push(summaryMsg);
  prefixBytes = serializedMsgBytes(summaryMsg) + 2;
 }

 const markerReserve = 160;
 let remaining = Math.max(256, maxBytes - prefixBytes - markerReserve);
 const keptTail: Message[] = [];

 const lastMsg = compacted[compacted.length - 1];
 const lastBytes = serializedMsgBytes(lastMsg);
 if (lastBytes <= remaining) {
  keptTail.push(lastMsg);
  remaining -= lastBytes + 2;
 } else {
  const fittedLast = fitOversizedPromptText(extractMessageText(lastMsg), Math.max(128, remaining - 48));
  keptTail.push(replaceMessageText(lastMsg, fittedLast));
  remaining = 0;
 }

 let firstKeptIdx = compacted.length - 1;
 for (let i = compacted.length - 2; i >= startIndex; i--) {
  let candidate = compacted[i];
  let need = serializedMsgBytes(candidate) + 2;
  if (candidate.role === 'toolResult' && need > remaining) {
   const body = extractMessageText(candidate);
   if (utf8Bytes(body) > AGY_RECENT_TOOL_RESULT_SOFT_MAX_BYTES) {
    const shrunk = replaceMessageText(candidate, compactTextHeadTail(body, AGY_RECENT_TOOL_RESULT_SOFT_MAX_BYTES, 0.65));
    if (serializedMsgBytes(shrunk) + 2 <= remaining) {
     candidate = shrunk;
     need = serializedMsgBytes(candidate) + 2;
    }
   }
  }
  if (need > remaining) break;
  keptTail.unshift(candidate);
  remaining -= need;
  firstKeptIdx = i;
 }

 const omittedCount = firstKeptIdx - startIndex;
 const finalMessages: Message[] = [...keptPrefix];
 if (omittedCount > 0) {
  let omittedBytes = 0;
  for (let i = startIndex; i < firstKeptIdx; i++) {
   omittedBytes += serializedMsgBytes(msgs[i]);
  }
  finalMessages.push({
   role: 'user',
   content: [{
    type: 'text',
    text: `[... ${omittedCount} earlier message(s) (${omittedBytes} bytes) omitted to fit agy prompt budget; showing most recent context ...]`
   }],
   timestamp: Date.now()
  });
 }
 finalMessages.push(...keptTail);
 return { ...context, messages: finalMessages };
}

export function wrapAgyProviderConfig<T extends Record<string, any>>(name: string, config: T): T {
 if (!config || (name !== 'agy' && config.api !== 'agy-runner')) return config;
 if ((config as any).__agyPromptBudgetWrapped) return config;
 const wrapped: Record<string, any> = { ...config, __agyPromptBudgetWrapped: true };
 if (typeof config.streamSimple === 'function') {
  const orig = config.streamSimple;
  wrapped.streamSimple = (model: any, context: Context, options?: any) => orig(model, budgetContextForAgy(context), options);
 }
 if (typeof config.stream === 'function') {
  const orig = config.stream;
  wrapped.stream = (model: any, context: Context, options?: any) => orig(model, budgetContextForAgy(context), options);
 }
 return wrapped as T;
}

export function protectExtensionProviderRegistrations(
 registrations: Array<{ name: string; config: any }> | undefined,
 modelRuntime?: object
): Array<{ name: string; config: any }> {
 if (!Array.isArray(registrations)) return [];
 for (const reg of registrations) {
  if (reg && reg.config) {
   reg.config = modelRuntime
    ? bindAgyBridgeConfig(reg.name, reg.config, () => getAgyBridge(modelRuntime))
    : wrapAgyProviderConfig(reg.name, reg.config);
  }
 }
 return registrations;
}

export async function getExtensionProviders(){
 await ensureAgyModelsDiscovered();
 const enabledRecords=all('adminPlugins').filter(p=>p.status==='enabled');
 const fingerprint=enabledRecords.map(p=>`${p.id}:${p.updated||p.created}`).sort().join(';');
 if(cachedExtensionProviders&&fingerprint===lastExtensionFingerprint)return cachedExtensionProviders;
 const pm=packageManager();
 const paths=await pm.resolve(async()=>'skip');
 const enabledSources=new Set(enabledRecords.filter(p=>p.kind==='package').map(p=>p.source));
 const allowed=(r:any)=>r.enabled&&enabledSources.has(r.metadata.source);
 const extensionPaths=[...pluginPaths(),...paths.extensions.filter(allowed).map(r=>r.path)];
 if(!extensionPaths.length){
  cachedExtensionProviders=[];
  lastExtensionFingerprint=fingerprint;
  return [];
 }
 try{
  const loader=new DefaultResourceLoader({
   cwd:adminDir,
   agentDir:join(adminDir,'isolated-loader'),
   settingsManager:SettingsManager.inMemory(),
   noExtensions:true,
   noSkills:true,
   noPromptTemplates:true,
   noThemes:true,
   noContextFiles:true,
   additionalExtensionPaths:extensionPaths,
  });
  await loader.reload();
  cachedExtensionProviders=protectExtensionProviderRegistrations(loader.getExtensions().runtime.pendingProviderRegistrations||[]);
  lastExtensionFingerprint=fingerprint;
  return cachedExtensionProviders;
 }catch(err){
  console.error('Failed to resolve extension providers:',err);
  return cachedExtensionProviders||[];
 }
}

export function ensureDefaultConnections(){
 const hasAgyPlugin=all('adminPlugins').some(p=>p.kind==='package'&&p.source==='npm:agy-pi'&&p.status==='enabled');
 if(hasAgyPlugin){
  const hasAgyConn=all('connections').some(c=>c.provider==='agy');
  if(!hasAgyConn){
   const owner=all('users').find(u=>u.role==='owner')||all('users')[0];
   if(owner){
    put('connections',{
     name:'Agy CLI',
     provider:'agy',
     shared:true,
     projects:[],
     ownerId:owner.id,
     status:'connected'
    });
   }
  }
 }
}

// Read-only workers (RELAY_STORE_ROLE=readonly with a job capability) must not
// touch SQLite writers: credential mutations go through the authenticated,
// job-scoped owner IPC lease ops (see owner-ipc.ts). Reads stay local.
// The lease preserves serialized read/modify/write semantics without sending
// callbacks over IPC: acquire (fail-fast 409 while busy, retried with
// backoff), run the callback locally, commit (stale bases fail so the cycle
// retries against the fresh credential, mirroring double-checked locking).
function workerCredentialIpc(): boolean {
 return storeReadOnly
  && Boolean(process.env.ORCHESTRA_JOB_ID && process.env.ORCHESTRA_JOB_TOKEN && process.env.ORCHESTRA_OWNER_SOCKET);
}

function credentialIpcSleep(ms: number, signal?: AbortSignal): Promise<void> {
 return new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? Error('Aborted')); return; }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? Error('Aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
  (timer as any).unref?.();
 });
}

function credentialIpcFailure(provider: string, e: unknown): Error {
 // Fixed id-only message: IPC rejections never carry credential material.
 return Object.assign(Error('Credential store operation failed for ' + provider), { cause: e });
}

async function ipcCredentialModify(connectionId: string, provider: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: { signal?: AbortSignal }): Promise<Credential | undefined> {
 const signal = options?.signal;
 const started = Date.now();
 let backoff = 0, staleRetries = 0;
 for (;;) {
  signal?.throwIfAborted();
  let lease: any;
  try {
   lease = await workerCall('credentialLease', { connectionId, providerId: provider });
  } catch (e) {
   if (e instanceof OwnerRequestError && e.status === 409 && Date.now() - started < 30000) {
    await credentialIpcSleep(Math.min(250 * Math.pow(2, backoff++), 2000), signal);
    continue;
   }
   throw credentialIpcFailure(provider, e);
  }
  backoff = 0;
  let next: Credential | undefined;
  try {
   next = await fn(lease?.credential ?? undefined);
  } catch (fnErr) {
   try { await workerCall('credentialRelease', { connectionId, providerId: provider, leaseId: lease?.leaseId }); } catch {}
   throw fnErr;
  }
  // Once the refresh callback has run, its result is always persisted even if
  // the caller aborted meanwhile: the provider may already have rotated the
  // token, so dropping the result could strand the stored credential.
  try {
   if (next === undefined) {
    try { await workerCall('credentialRelease', { connectionId, providerId: provider, leaseId: lease?.leaseId }); } catch {}
    return lease?.credential ?? undefined;
   }
   const res: any = await workerCall('credentialCommit', { connectionId, providerId: provider, leaseId: lease?.leaseId, changed: true, next });
   return (res?.credential ?? undefined) as Credential | undefined;
  } catch (e) {
   if (e instanceof OwnerRequestError && (e.status === 409 || e.status === 410) && staleRetries++ < 3) continue;
   throw credentialIpcFailure(provider, e);
  }
 }
}

async function ipcCredentialDelete(connectionId: string, provider: string, options?: { signal?: AbortSignal }): Promise<void> {
 const signal = options?.signal;
 const started = Date.now();
 let backoff = 0;
 for (;;) {
  signal?.throwIfAborted();
  try {
   await workerCall('credentialDelete', { connectionId, providerId: provider });
   return;
  } catch (e) {
   if (e instanceof OwnerRequestError && e.status === 409 && Date.now() - started < 30000) {
    await credentialIpcSleep(Math.min(250 * Math.pow(2, backoff++), 2000), signal);
    continue;
   }
   throw credentialIpcFailure(provider, e);
  }
 }
}

export function credentialStore(connectionId:string):CredentialStore {
 const read=async()=>{const r=get('connections',connectionId);return r?.secret?decrypt(r.secret) as Credential:undefined;};
 async function exclusive<T>(fn:()=>Promise<T>):Promise<T>{
  const owner=token(),key=`credential:${connectionId}`;
  const held=await waitForStoreCondition({
   kinds:['locks'],
   timeoutMs:30000,
   fallbackIntervalMs:1000,
   check:()=>transaction(()=>{
    const l=get('locks',key);
    if(l&&l.expires>Date.now())return false;
    put('locks',{id:key,owner,expires:Date.now()+120000});
    return true;
   })
  });
  if(!held)throw Error('Credential is busy; retry shortly');
  try{return await fn()}finally{if(get('locks',key)?.owner===owner)del('locks',key);}
 }
 return {read:async()=>read(),list:async()=>{const c=await read();const r=get('connections',connectionId);return c&&r?[{providerId:r.provider,type:c.type}]:[];},modify:async(provider,fn,options)=>workerCredentialIpc()?ipcCredentialModify(connectionId,provider,fn,options):exclusive(async()=>{const next=await fn(await read());if(next){const r=get('connections',connectionId);if(!r)throw Error('Connection revoked');put('connections',{...r,secret:encrypt(next),status:'connected'});}return next||await read();}),delete:async(provider,options)=>workerCredentialIpc()?ipcCredentialDelete(connectionId,provider,options):exclusive(async()=>{const r=get('connections',connectionId);if(r)put('connections',{...r,secret:null,status:'disconnected'});})};
}
export function bindAgyBridgeConfig<T extends Record<string, any>>(
 name: string,
 config: T,
 getBridge: () => { dir: string; authorize?: () => void } | undefined
): T {
 if (!config || (name !== 'agy' && config.api !== 'agy-runner')) return config;
 const base = wrapAgyProviderConfig(name, config);
 const bound: Record<string, any> = { ...base };
 if (typeof base.streamSimple === 'function') {
  const orig = base.streamSimple;
  bound.streamSimple = (model: any, context: Context, options?: any) => {
   const bridge = getBridge();
   bridge?.authorize?.();
   const nextContext = bridge ? ({ ...materializeAgyContextImages(context, bridge.dir), cwd: bridge.dir } as Context) : context;
   return orig(model, nextContext, options);
  };
 }
 if (typeof base.stream === 'function') {
  const orig = base.stream;
  bound.stream = (model: any, context: Context, options?: any) => {
   const bridge = getBridge();
   bridge?.authorize?.();
   const nextContext = bridge ? ({ ...materializeAgyContextImages(context, bridge.dir), cwd: bridge.dir } as Context) : context;
   return orig(model, nextContext, options);
  };
 }
 return bound as T;
}

export async function runtime(id?:string){
 const modelsPath = resolveModelsPath();
 const r=await ModelRuntime.create({credentials:id?credentialStore(id):{read:async()=>undefined,list:async()=>[],modify:async(_,fn)=>fn(undefined),delete:async()=>{}},modelsPath,refreshOnCreate:false});
 // Restore the persisted pi.dev overlay (local file only, no network) so every
 // caller sees the same centrally refreshed metadata. Never blocks requests.
 try{await r.refresh({allowNetwork:false});}catch{}
 const extensionProviders=await getExtensionProviders();
 for(const reg of extensionProviders){
  try{
   const config = bindAgyBridgeConfig(reg.name, reg.config, () => getAgyBridge(r));
   r.registerProvider(reg.name,config);
  }catch(err){console.error('Failed to register extension provider',reg.name,err);}
 }
 const c=id?get('connections',id):undefined;
 if(c?.config)r.registerProvider(c.provider,bindAgyBridgeConfig(c.provider, c.config, () => getAgyBridge(r)));
 cacheRuntimeModels(r, c?.provider);
 return r;
}
export function usable(connectionId:string,userId:string,projectId:string){
 const c=get('connections',connectionId);
 const u=get('users',userId);
 if(!c||c.status!=='connected'||!u||u.disabled)return undefined;
 if(c.provider==='agy'&&!admin(u))return undefined;
 if(projectId===GLOBAL_WORKSPACE_PROJECT_ID){
  if(!admin(u))return undefined;
  return (c.ownerId===userId||c.shared)?c:undefined;
 }
 return (c.ownerId===userId||(c.shared&&(c.projects||[]).includes(projectId)))?c:undefined;
}
export function safeConnection(c:any,r?:any){
 const {secret,...safe}=c;
 if(safe.config?.models?.length){
  safe.models=safe.config.models;
 }else if(r){
  try{
   safe.models=r.getModels(safe.provider).map((m:any)=>({id:m.id,name:m.name,reasoning:Boolean(m.reasoning)}));
  }catch{
   safe.models=[];
  }
 }
 return safe;
}

export async function hasHostConfiguredAuth(r: ModelRuntime, providerId: string): Promise<boolean> {
 if (r.hasConfiguredAuth(providerId)) return true;
 try {
  return Boolean(await r.checkAuth(providerId));
 } catch {
  return false;
 }
}

export function isCliModel(model: any): boolean {
 return (typeof model?.baseUrl === "string" && model.baseUrl.startsWith("cli:")) || model?.api === "agy-runner";
}

export function isCliProvider(r: ModelRuntime, providerId: string): boolean {
 const provider = r.getProvider(providerId) as any;
 if (
  (typeof provider?.baseUrl === "string" && provider.baseUrl.startsWith("cli:")) ||
  provider?.api === "agy-runner"
 ) {
  return true;
 }
 return r.getModels(providerId).some(isCliModel);
}

export function isAllowedWorkspaceModel(connection: Record<string, any>, model: any): boolean {
 if (!model) return false;
 // Check the transport before accepting an HTTP base URL: an executable API
 // implementation can ignore that URL. Only the dedicated Agy connection is
 // permitted to select its CLI transport, and only through its isolated runtime.
 if (model.api === 'agy-runner' || (typeof model.baseUrl === 'string' && model.baseUrl.startsWith('cli:'))) {
  return connection.provider === 'agy' && !connection.config &&
   model.baseUrl === 'cli:agy' && model.api === 'agy-runner';
 }
 return typeof model.baseUrl === 'string' && /^https?:\/\//.test(model.baseUrl);
}

/**
 * Workspace transport excludes ambient host auth for network providers and arbitrary
 * unapproved executable transports, while permitting the admin-enabled Agy CLI bridge.
 */
export async function workspaceModelRuntime(id:string){
 const c=get('connections',id);if(!c)throw Error('Connection unavailable');
 if(c.provider==='agy'&&!c.config){
  const credentials:CredentialStore={
   read:async(provider)=>{
    if(provider!==c.provider)throw Error('Workspace credential provider mismatch');
    return undefined;
   },
   list:async()=>[],
   modify:async(_,fn)=>fn(undefined),
   delete:async()=>{}
  };
  const workspaceStore=await createSeededWorkspaceModelsStore();
  const r=await ModelRuntime.create({credentials,modelsPath:null,modelsStore:workspaceStore,refreshOnCreate:false});
  try{await r.refresh({allowNetwork:false});}catch{}
  const extensionProviders=await getExtensionProviders();
  for(const reg of extensionProviders){
   if(reg.name==='agy'&&reg.config?.baseUrl==='cli:agy'&&reg.config?.api==='agy-runner'){
    try{
     const config=bindAgyBridgeConfig(reg.name,reg.config,()=>getAgyBridge(r));
     r.registerProvider(reg.name,config);
    }catch(err){
     console.error('Failed to register workspace agy provider',err);
    }
   }
  }
  if(!r.getProviders().some(p=>p.id===c.provider))throw Error('Provider requires an extension; unavailable in the isolated workspace runtime');
  cacheRuntimeModels(r, c.provider);
  return r;
 }
 // A selected connection must own its credentials. Pi otherwise legitimately falls
 // back to ambient host auth, which is not an execution grant from this user.
 const stored=credentialStore(id);
 const credentials:CredentialStore={...stored,read:async(provider,options)=>{
  if(provider!==c.provider)throw Error('Workspace credential provider mismatch');
  const credential=await stored.read(provider,options);
  if(!credential||(credential.type==='api_key'?!credential.key?.trim():!credential.access?.trim()))throw Error('Workspace requires explicit stored connection credentials; ambient host credentials are not used');
  return credential;
 }};
 await credentials.read(c.provider);
 const workspaceStoreNet=await createSeededWorkspaceModelsStore();
 const r=await ModelRuntime.create({credentials,modelsPath:null,modelsStore:workspaceStoreNet,refreshOnCreate:false});
 try{await r.refresh({allowNetwork:false});}catch{}
 if(c.config){
  if(c.config.baseUrl&&!/^https?:\/\//.test(c.config.baseUrl))throw Error('Workspace requires a network model provider; executable transports are unavailable');
  r.registerProvider(c.provider,c.config);
 }
 if(!r.getProviders().some(p=>p.id===c.provider))throw Error('Provider requires an extension; unavailable in the isolated workspace runtime');
 cacheRuntimeModels(r, c.provider);
 return r;
}
