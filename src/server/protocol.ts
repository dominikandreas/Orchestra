import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { get, canOperate, canProject, admin, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';

export const SUMMARY_PROMPT_LIMIT = 300;
export const SUMMARY_RESOURCE_PREVIEW_LIMIT = 300;
export const SUMMARY_EVIDENCE_RESULT_LIMIT = 1000;

const BOOT_NONCE = randomBytes(16).toString('hex');

/** Generate a short strong-safe ETag token from one or more inputs. */
export function makeEtag(...parts: unknown[]): string {
 const hash = createHash('sha1');
 hash.update(BOOT_NONCE).update('\0');
 for (const part of parts) hash.update(typeof part === 'string' ? part : JSON.stringify(part ?? null)).update('\0');
 return `"${hash.digest('base64url')}"`;
}

function normalizeEtagToken(token: string): string {
 const trimmed = token.trim();
 return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

/** Check If-None-Match and send 304 Not Modified when unchanged. */
export function sendNotModifiedIfMatch(req: FastifyRequest, reply: FastifyReply, etag: string): boolean {
 reply.header('ETag', etag);
 reply.header('Cache-Control', 'private, no-cache');
 const header = req.headers['if-none-match'];
 if (!header) return false;
 const target = normalizeEtagToken(etag);
 const candidates = String(header).split(',').map(normalizeEtagToken);
 if (candidates.includes('*') || candidates.includes(target)) {
  reply.code(304).send();
  return true;
 }
 return false;
}

/** Strip inline file data payloads from attachment descriptors when only metadata is needed. */
export function summarizeAttachments(attachments: any[] | undefined): any[] | undefined {
 if (!Array.isArray(attachments)) return attachments;
 return attachments.map((att) => {
  if (!att || typeof att !== 'object') return att;
  const { data, ...meta } = att;
  const size = typeof meta.size === 'number' ? meta.size : (typeof data === 'string' ? data.length : undefined);
  return size !== undefined ? { ...meta, size } : meta;
 });
}

/** Drop redundant data: URLs when raw base64 data + mimeType are already present. */
export function compactImages(images: any[] | undefined): any[] | undefined {
 if (!Array.isArray(images)) return images;
 return images.map((img) => {
  if (!img || typeof img !== 'object') return img;
  if (typeof img.url === 'string' && img.url.startsWith('data:') && typeof img.data === 'string') {
   const { url: _redundantUrl, ...rest } = img;
   return rest;
  }
  return img;
 });
}

function trimJobPrompt(prompt: unknown): string | undefined {
 if (typeof prompt !== 'string') return undefined;
 const base = prompt.split('\n\n--- Attachment:')[0] || prompt;
 return base.length > SUMMARY_PROMPT_LIMIT ? base.slice(0, SUMMARY_PROMPT_LIMIT) : base;
}

/** Lightweight job projection for workspace state and list views. */
export function summarizeJob(job: Row): Record<string, any> {
 const {
  context: _context,
  resumePrompt: _resumePrompt,
  basePrompt: _basePrompt,
  images: _images,
  attachments: _attachments,
  result: _result,
  sessionFile: _sessionFile,
  fallbackAttempts,
  prompt,
  ...rest
 } = job;
 const preview = trimJobPrompt(prompt);
 const fallbackCount = Array.isArray(fallbackAttempts) && fallbackAttempts.length > 0 ? fallbackAttempts.length : undefined;
 return {
  ...rest,
  ...(fallbackCount !== undefined ? { fallbackCount } : {}),
  ...(preview !== undefined ? { prompt: preview } : {})
 };
}

/** Slim job projection for SessionView detail polling/loading without context or attachment blobs. */
export function summarizeJobDetail(job: Row): Record<string, any> {
 const {
  context: _context,
  resumePrompt: _resumePrompt,
  basePrompt: _basePrompt,
  sessionFile: _sessionFile,
  prompt,
  images,
  attachments,
  ...rest
 } = job;
 return {
  ...rest,
  ...(typeof prompt === 'string' ? { prompt: prompt.split('\n\n--- Attachment:')[0] || prompt } : {}),
  ...(images !== undefined ? { images: compactImages(images) } : {}),
  ...(attachments !== undefined ? { attachments: summarizeAttachments(attachments) } : {})
 };
}

/** Check projection that omits bulky test logs until explicitly requested. */
export function summarizeCheck(check: Row): Record<string, any> {
 const { log, ...rest } = check;
 const logStr = typeof log === 'string' ? log : '';
 return {
  ...rest,
  hasLog: Boolean(logStr),
  logLength: logStr.length
 };
}

/** Pipeline projection that omits full check logs and truncates large stage artifacts. */
export function summarizePipeline(pipeline: Row | null): Record<string, any> | null {
 if (!pipeline) return null;
 if (!Array.isArray(pipeline.evidence)) return pipeline;
 return {
  ...pipeline,
  evidence: pipeline.evidence.map((ev: any) => {
   const result = typeof ev?.result === 'string' ? ev.result : '';
   const truncated = result.length > SUMMARY_EVIDENCE_RESULT_LIMIT;
   return {
    ...ev,
    ...(typeof ev?.result === 'string'
     ? {
        result: truncated ? `${result.slice(0, SUMMARY_EVIDENCE_RESULT_LIMIT)}\n…` : result,
        ...(truncated ? { resultTruncated: true, resultLength: result.length } : {})
       }
     : {}),
    ...(Array.isArray(ev?.checks)
     ? {
        checks: ev.checks.map((c: any) => {
         const { log, ...checkRest } = c || {};
         const len = typeof log === 'string' ? log.length : 0;
         return { ...checkRest, hasLog: len > 0, logLength: len };
        })
       }
     : {})
   };
  })
 };
}

export const PIPELINE_BRIEF_STRING_LIMIT = 300;

/**
 * Routine-status pipeline projection: scalar fields only, long strings truncated, and bulky
 * structured fields (evidence, settings, prompts, nested objects) replaced by counts/markers.
 * Full detail stays available through inspect_job / inspect_change (summarizePipeline).
 */
export function summarizePipelineBrief(pipeline: Row | null): Record<string, any> | null {
  if (!pipeline) return null;
  const out: Record<string, any> = {};
  const omitted: string[] = [];
  for (const [key, value] of Object.entries(pipeline)) {
    if (key === 'evidence') {
      out.evidenceCount = Array.isArray(value) ? value.length : 0;
      continue;
    }
    if (/prompt/i.test(key)) {
      // Prompts can be large and are detail-only; expose presence/length instead.
      if (typeof value === 'string' && value) {
        out['has' + key[0].toUpperCase() + key.slice(1)] = true;
        out[key + 'Length'] = value.length;
      }
      continue;
    }
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'string') {
      if (value.length > PIPELINE_BRIEF_STRING_LIMIT) {
        out[key] = `${value.slice(0, PIPELINE_BRIEF_STRING_LIMIT)}…`;
        out[`${key}Truncated`] = true;
        out[`${key}Length`] = value.length;
      } else out[key] = value;
    } else {
      omitted.push(key);
    }
  }
  if (omitted.length) out.omittedFields = omitted;
  return out;
}

export function summarizeComment(comment: Row): Record<string, any> {
 const { images, attachments, ...rest } = comment;
 return {
  ...rest,
  ...(images !== undefined ? { images: compactImages(images) } : {}),
  ...(attachments !== undefined ? { attachments: summarizeAttachments(attachments) } : {})
 };
}

export function summarizeMessage(msg: Row): Record<string, any> {
 const { images, attachments, ...rest } = msg;
 return {
  ...rest,
  ...(images !== undefined ? { images: compactImages(images) } : {}),
  ...(attachments !== undefined ? { attachments: summarizeAttachments(attachments) } : {})
 };
}

export function summarizeResource(resource: Row): Record<string, any> {
 const text = typeof resource.content === 'string' ? resource.content : '';
 return {
  ...resource,
  content: text.slice(0, SUMMARY_RESOURCE_PREVIEW_LIMIT),
  contentLength: text.length,
  contentTruncated: text.length > SUMMARY_RESOURCE_PREVIEW_LIMIT
 };
}

export function summarizeMcpServer(server: Record<string, any>): Record<string, any> {
 if (!Array.isArray(server.tools)) return server;
 return {
  ...server,
  tools: server.tools.map((tool: any) => {
   if (!tool || typeof tool !== 'object') return tool;
   const { inputSchema: _schema, ...meta } = tool;
   return meta;
  })
 };
}

export function summarizeAction(action: Row): Record<string, any> {
 const { log, ...rest } = action;
 const len = typeof log === 'string' ? log.length : 0;
 return { ...rest, hasLog: len > 0, logLength: len };
}

export function summarizeAdminAction(action: Row): Record<string, any> {
 const base = summarizeAction(action);
 if (action.action?.kind === 'deploy' && action.action?.deploymentId) {
  const rel = get('releases', action.action.deploymentId);
  if (rel) {
   return {
    ...base,
    releaseSummary: {
     id: rel.id,
     sha: rel.sha,
     status: rel.status,
     health: rel.health,
     verifiedAt: rel.verifiedAt,
     source: rel.source,
     changeId: rel.changeId
    }
   };
  }
 }
 return base;
}

export function summarizeTurn(turn: Row): Record<string, any> {
 const { images, attachments, ...rest } = turn;
 return {
  ...rest,
  ...(images !== undefined ? { images: compactImages(images) } : {}),
  ...(attachments !== undefined ? { attachments: summarizeAttachments(attachments) } : {})
 };
}

export function summarizePlugin(plugin: Row): Record<string, any> {
 const { content, ...rest } = plugin;
 const len = typeof content === 'string' ? content.length : 0;
 return { ...rest, ...(len ? { hasContent: true, contentLength: len } : {}) };
}

export function summarizeRelease(release: Row): Record<string, any> {
 const { log, ...rest } = release;
 const len = typeof log === 'string' ? log.length : 0;
 return { ...rest, hasLog: len > 0, logLength: len };
}

const IGNORED_UI_EVENTS = new Set(['usage', 'status', 'session', 'final_text']);

function extractToolCallId(data: any): string | undefined {
 return data?.toolCallId || data?.id || data?.callId;
}

export interface CoalesceResult {
 events: any[];
 maxSeq: number;
}

export function isTextDeltaObject(data: unknown): data is { turnId?: string; agentName?: string; text: string } {
 return Boolean(data && typeof data === 'object' && !Array.isArray(data) && typeof (data as any).text === 'string');
}

export function canCoalesceEventPair(
 prevType: string,
 prevData: any,
 nextType: string,
 nextData: any,
 options: { allowDeltaObjects?: boolean; allowTestOutput?: boolean } = {}
): any | null {
 if (prevType !== nextType) return null;
 const allowTestOutput = options.allowTestOutput ?? true;
 if (prevType !== 'text' && prevType !== 'thinking' && !(allowTestOutput && prevType === 'test_output')) {
  return null;
 }
 if (typeof prevData === 'string' && typeof nextData === 'string') {
  return prevData + nextData;
 }
 if (prevType === 'test_output') return null;
 const allowDeltaObjects = options.allowDeltaObjects ?? true;
 if (allowDeltaObjects && isTextDeltaObject(prevData) && isTextDeltaObject(nextData)) {
  if ((prevData.turnId ?? null) === (nextData.turnId ?? null) && (prevData.agentName ?? null) === (nextData.agentName ?? null)) {
   return { ...prevData, text: prevData.text + nextData.text };
  }
 }
 return null;
}

/** Coalesce streaming text/thinking deltas and drop superseded progress events without losing the highest seq. */
export function coalesceEvents(
 rows: any[],
 options: { stripNoise?: boolean; dropFinalDuplicates?: boolean; coalesceTestOutput?: boolean; allowDeltaObjects?: boolean } = {}
): CoalesceResult {
 if (!rows.length) return { events: [], maxSeq: 0 };
 const completedToolIds = new Set<string>();
 const lastPendingUpdateIndex = new Map<string, number>();

 for (let i = rows.length - 1; i >= 0; i--) {
  const r = rows[i];
  if (r.type === 'tool_result') {
   const tid = extractToolCallId(r.data);
   if (tid) completedToolIds.add(tid);
  } else if (r.type === 'tool_update') {
   const tid = extractToolCallId(r.data);
   if (tid && !completedToolIds.has(tid) && !lastPendingUpdateIndex.has(tid)) {
    lastPendingUpdateIndex.set(tid, i);
   }
  }
 }

 const out: any[] = [];
 let maxSeq = 0;
 let turnText = '';

 for (let i = 0; i < rows.length; i++) {
  const row = rows[i];
  if (row.seq > maxSeq) maxSeq = row.seq;
  if (options.stripNoise && IGNORED_UI_EVENTS.has(row.type)) continue;

  if (row.type === 'tool_update') {
   const tid = extractToolCallId(row.data);
   if (tid && (completedToolIds.has(tid) || lastPendingUpdateIndex.get(tid) !== i)) continue;
  }

  if (row.type === 'user') {
   turnText = '';
   const data = row.data && typeof row.data === 'object'
    ? {
       ...row.data,
       ...(row.data.images !== undefined ? { images: compactImages(row.data.images) } : {}),
       ...(row.data.attachments !== undefined ? { attachments: summarizeAttachments(row.data.attachments) } : {})
      }
    : row.data;
   out.push({ ...row, data });
   continue;
  }

  if (row.type === 'text') {
   const textChunk = typeof row.data === 'string'
    ? row.data
    : (options.allowDeltaObjects && isTextDeltaObject(row.data) ? row.data.text : '');
   if (textChunk) turnText += textChunk;
  }
  const prev = out.at(-1);
  if (prev) {
   const mergedData = canCoalesceEventPair(prev.type, prev.data, row.type, row.data, {
    allowDeltaObjects: Boolean(options.allowDeltaObjects),
    allowTestOutput: Boolean(options.coalesceTestOutput)
   });
   if (mergedData !== null) {
    prev.data = mergedData;
    prev.seq = row.seq;
    continue;
   }
  }

  if (row.type === 'result' && options.dropFinalDuplicates) {
   const resultText = typeof row.data === 'string'
    ? row.data
    : (options.allowDeltaObjects && isTextDeltaObject(row.data) ? row.data.text : undefined);
   if (resultText !== undefined && turnText && (turnText === resultText || turnText.endsWith(resultText))) continue;
  }

  out.push({ ...row });
 }

 return { events: out, maxSeq };
}

export interface SseConnection {
 send(data: unknown, eventName?: string, eventId?: string | number): void;
 comment(text: string): void;
 close(): void;
 isClosed(): boolean;
}

/** Open a Fastify hijacked Server-Sent Events stream with keepalive heartbeat and automatic teardown. */
export function openSseStream(
 reply: FastifyReply,
 heartbeatMs: number,
 onCleanup: () => void,
 onHeartbeat?: () => boolean | void,
 authorizationCheckMs?: number
): SseConnection {
 reply.hijack();
 reply.raw.writeHead(200, {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no'
 });

 let closed = false;
 const cleanup = () => {
  if (closed) return;
  closed = true;
  clearInterval(timer);
  if (authorizationTimer) clearInterval(authorizationTimer);
  try {
   onCleanup();
  } catch {}
  try {
   if (!reply.raw.writableEnded) reply.raw.end();
  } catch {}
 };

 const writeRaw = (chunk: string) => {
  if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
   cleanup();
   return;
  }
  try {
   reply.raw.write(chunk);
  } catch {
   cleanup();
  }
 };

 const timer = setInterval(() => {
  try {
   if (onHeartbeat && onHeartbeat() === false) { cleanup(); return; }
  } catch {
   cleanup();
   return;
  }
  writeRaw(': heartbeat\n\n');
 }, heartbeatMs);
 timer.unref?.();
 // Change notifications are process-local. Periodically re-check access even when
 // another process revokes a device and this connection receives no events.
 const authorizationTimer = authorizationCheckMs && onHeartbeat ? setInterval(() => {
  try {
   if (onHeartbeat() === false) cleanup();
  } catch {
   cleanup(); // A failed authorization check must not keep the stream open.
  }
 }, authorizationCheckMs) : undefined;
 authorizationTimer?.unref?.();

 reply.raw.on('close', cleanup);
 reply.raw.on('error', cleanup);

 return {
  send(data: unknown, eventName?: string, eventId?: string | number) {
   let msg = '';
   if (eventId !== undefined) msg += `id: ${eventId}\n`;
   if (eventName) msg += `event: ${eventName}\n`;
   msg += `data: ${JSON.stringify(data)}\n\n`;
   writeRaw(msg);
  },
  comment(text: string) {
   writeRaw(`: ${text}\n\n`);
  },
  close: cleanup,
  isClosed: () => closed
 };
}

const ADMIN_ONLY_KINDS = new Set([
 'adminActions',
 'adminPlugins',
 'settings',
 'releases',
 'selfAutomation',
 'users',
 'devices',
 'invites',
 'audit',
 'system',
 'sourceSyncs',
 'selfDeploymentRuns',
 'previewGrants'
]);

const WORKSPACE_SCOPED_KINDS = new Set([
 'findings',
 'workspaceSessions',
 'workspaceTurns',
 'workspaceScopes',
 'workspaceApprovals',
 'workspaceDeliveries',
 'workspaceMemoryEdits'
]);

function resolveScopedProjectId(ev: any): string | undefined {
 if (ev.projectId) return ev.projectId;
 const rec = ev.id ? get(ev.kind, ev.id) : undefined;
 if (rec?.projectId) return rec.projectId;
 const changeId = ev.changeId || rec?.changeId;
 if (changeId) {
  const ch = get('changes', changeId);
  if (ch?.projectId) return ch.projectId;
  if (ch?.repoId) {
   const repo = get('repos', ch.repoId);
   if (repo?.projectId) return repo.projectId;
  }
 }
 const jobId = ev.jobId || rec?.jobId;
 if (jobId) {
  const job = get('jobs', jobId);
  if (job?.projectId) return job.projectId;
  if (job?.repoId) {
   const repo = get('repos', job.repoId);
   if (repo?.projectId) return repo.projectId;
  }
 }
 const repoId = ev.repoId || rec?.repoId;
 if (repoId) {
  const repo = get('repos', repoId);
  if (repo?.projectId) return repo.projectId;
 }
 return undefined;
}

/** Determine whether a store change event falls inside the authenticated user's visibility boundary. */
export function isChangeVisibleToUser(ev: any, userId: string): Row | undefined {
 const u = get('users', userId);
 if (!u || u.disabled) return undefined;
 // A stale membership (or administrator role) does not make an orphaned
 // project scope valid. The reserved workspace is intentionally virtual.
 const hasProjectAccess = (id: string) =>
  (id === GLOBAL_WORKSPACE_PROJECT_ID || !!get('projects', id)) && canProject(u, id);
 if (ADMIN_ONLY_KINDS.has(ev.kind)) {
  if (!admin(u)) return undefined;
  return u;
 }
 if (WORKSPACE_SCOPED_KINDS.has(ev.kind)) {
  if (!ev.projectId || !hasProjectAccess(ev.projectId)) return undefined;
  return u;
 }
 if (ev.kind === 'consoles') {
  if (!ev.projectId || !get('projects', ev.projectId) || !canOperate(u, ev.projectId)) return undefined;
  return u;
 }
 if (ev.kind === 'workspaceMigrations') {
  if (!ev.id || !hasProjectAccess(ev.id)) return undefined;
  return u;
 }
 if (ev.kind === 'connections') {
  if (admin(u)) return u;
  const c = ev.id ? get('connections', ev.id) : undefined;
  const ownerId = c ? c.ownerId : ev.ownerId;
  const shared = c ? c.shared : ev.shared;
  const projects = c ? c.projects : ev.projects;
  if (ownerId === u.id) return u;
  if (shared && Array.isArray(projects) && projects.some((p: string) => hasProjectAccess(p))) return u;
  return undefined;
 }
 if (ev.kind === 'reviews' || ev.kind === 'checks') {
  const projectId = resolveScopedProjectId(ev);
  if (!projectId || !hasProjectAccess(projectId)) return undefined;
  return u;
 }
 if (ev.kind !== 'projects' && !ev.projectId) return undefined;
 if (ev.kind === 'projects' && !ev.id) return undefined;
 if (ev.projectId && !hasProjectAccess(ev.projectId)) {
  return undefined;
 }
 if (ev.projectId === GLOBAL_WORKSPACE_PROJECT_ID && !admin(u)) {
  return undefined;
 }
 if (ev.kind === 'projects' && ev.id && !hasProjectAccess(ev.id)) {
  return undefined;
 }
 return u;
}
