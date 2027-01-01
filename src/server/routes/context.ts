import { z } from 'zod';
import { tlsCertPath } from '../env.js';
import { httpError } from '../http-error.js';
import {
  admin,
  all,
  canOperate,
  canProject,
  get,
  GLOBAL_WORKSPACE_PROJECT_ID,
  type Row
} from '../store.js';

export const str = z.string().trim().min(1).max(20000);
export const id = z.string().uuid();
export const mode = z.enum(['approve', 'prepare', 'auto']);
export const kind = z.enum(['implement', 'review', 'address', 'conflict', 'test', 'coverage', 'improve', 'adapt', 'system']);
export const thinking = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
export const optId = id.or(z.literal('')).nullable().optional();
export const optMode = mode.or(z.literal('')).nullable().optional();
export const optThinking = thinking.or(z.literal('')).nullable().optional();

// Ten 15 MiB base64 strings, plus 10 MiB for text attachments and JSON.
export const IMAGE_BODY_LIMIT = 160 * 1024 * 1024;

export const imageSchema = z.object({
  type: z.literal('image'),
  data: z.string().min(1).max(15 * 1024 * 1024),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  name: z.string().max(255).optional(),
  url: z.string().max(2048).optional()
});

export const attachmentSchema = z.object({
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative().max(512 * 1024).optional(),
  // Missing browser MIME types are treated as plain text, never as arbitrary content.
  type: z.enum(['', 'text/plain', 'text/markdown', 'text/csv', 'text/html', 'text/xml',
    'application/json', 'application/xml', 'application/yaml', 'text/yaml', 'image/svg+xml'])
    .optional().transform(value => value || 'text/plain'),
  data: z.string().max(512 * 1024).refine(value => Buffer.byteLength(value, 'utf8') <= 512 * 1024, 'Attachment exceeds byte limit')
});

/** Validate that a string parses as an http: or https: URL. */
export function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function snippet(text: string | undefined, needle: string): string | undefined {
  if (!text) return undefined;
  const idx = text.toLowerCase().indexOf(needle);
  if (idx === -1) return undefined;
  const start = Math.max(0, idx - 40);
  const end = Math.min(text.length, idx + needle.length + 80);
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '');
}

/** Bounded in-memory timestamp map that prunes expired entries and evicts oldest keys on overflow. */
export class BoundedTimestampMap {
  private readonly map = new Map<string, number>();

  constructor(
    private readonly maxSize = 2048,
    private readonly ttlMs = 60_000,
    private readonly pruneAt = 512
  ) {}

  get(key: string): number | undefined {
    return this.map.get(key);
  }

  set(key: string, ts: number): void {
    if (this.map.size >= this.pruneAt) {
      for (const [k, entryTs] of this.map) {
        if (ts - entryTs > this.ttlMs) {
          this.map.delete(k);
        }
      }
    }
    this.map.delete(key);
    while (this.map.size >= this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    this.map.set(key, ts);
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

export interface AppContext {
  user: (req: any) => Row;
  needAdmin: (req: any) => void;
  entity: (req: any, type: string, key: string, write?: boolean) => Row;
  guardProjectWrite: (req: any, projectId: string) => void;
  base: (req: any) => string;
  body: <T extends z.ZodTypeAny>(req: any, schema: T) => z.infer<T>;
  changeRefreshAt: BoundedTimestampMap;
}

export function createAppContext(): AppContext {
  const user = (req: any): Row => req.user;
  const needAdmin = (req: any) => {
    if (!admin(user(req))) throw httpError(403, 'Administrator access required');
  };
  const entity = (req: any, type: string, key: string, write = false): Row => {
    if (type === 'projects' && key === GLOBAL_WORKSPACE_PROJECT_ID) {
      throw Object.assign(Error('__global__ is a virtual workspace scope only'), { statusCode: 400 });
    }
    const r = get(type, key);
    if (!r) throw httpError(404, 'Not found');
    const projectId = type === 'projects' ? r.id : r.projectId;
    // Only resources may intentionally be global. An orphaned job, change,
    // repository or workflow must not become readable merely by losing scope.
    // A membership entry is not proof that the project still exists.
    const allowed = !projectId
      ? type === 'resources' && admin(user(req))
      : !!get('projects', projectId) && (write ? canOperate(user(req), projectId) : canProject(user(req), projectId));
    if (!allowed) throw httpError(403, 'Project access denied');
    return r;
  };
  const guardProjectWrite = (req: any, projectId: string) => {
    const actor = get('users', user(req).id);
    if (!actor || actor.disabled) throw httpError(403, 'Project access denied');
    if (!get('projects', projectId)) throw httpError(404, 'Project not found');
    if (!canOperate(actor, projectId)) throw httpError(403, 'Project access denied');
  };
  const base = (req: any) => {
    // Documented contract: ORCHESTRA_BASE_URL takes precedence, RELAY_BASE_URL is the legacy fallback.
    const configured = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL;
    if (configured) return configured.replace(/\/$/, '');
    // Host is client controlled. Without a configured public origin, generate links
    // only for literal loopback hosts; external installations must configure one.
    const host = req.headers.host;
    if (typeof host !== 'string' || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::(?:[1-9]\d{0,4}))?$/i.test(host)) {
      throw httpError(400, 'Configure ORCHESTRA_BASE_URL to generate external links');
    }
    const port = host.match(/:(\d+)$/)?.[1];
    if (port && Number(port) > 65535) throw httpError(400, 'Invalid Host header');
    return `${tlsCertPath() ? 'https' : 'http'}://${host}`;
  };
  const body = <T extends z.ZodTypeAny>(req: any, schema: T): z.infer<T> => schema.parse(req.body);

  return {
    user,
    needAdmin,
    entity,
    guardProjectWrite,
    base,
    body,
    changeRefreshAt: new BoundedTimestampMap(2048, 60_000, 512)
  };
}

/** Reject cascade deletion when active background jobs, pipelines, turns, or operations are running in scope. */
export function assertNoActiveExecution(scope: { projectId?: string; repoId?: string; changeId?: string }): void {
  const activeJob = (j: Row) => ['queued', 'running'].includes(j.status);
  const activePipeline = (p: Row) => ['queued', 'running'].includes(p.status);
  const activeExtOp = (op: Row) => ['queued', 'running', 'ready', 'cancelling'].includes(op.status);

  if (scope.changeId) {
    const changeSessionIds = new Set(
      all('workspaceSessions')
        .filter((s) => s.changeId === scope.changeId)
        .map((s) => s.id)
    );
    if (
      all('jobs').some((j) => j.changeId === scope.changeId && activeJob(j)) ||
      all('changePipelines').some((p) => (p.changeId === scope.changeId || p.id === scope.changeId) && activePipeline(p)) ||
      all('workspaceTurns').some((t) => changeSessionIds.has(t.sessionId) && ['queued', 'running'].includes(t.status))
    ) {
      throw Object.assign(Error('Cannot delete change request while active execution is in progress'), { statusCode: 409 });
    }
  }

  if (scope.repoId) {
    const repoChangeIds = new Set(all('changes').filter((c) => c.repoId === scope.repoId).map((c) => c.id));
    if (
      all('jobs').some((j) => j.repoId === scope.repoId && activeJob(j)) ||
      all('changePipelines').some(
        (p) => (p.repoId === scope.repoId || repoChangeIds.has(p.changeId) || repoChangeIds.has(p.id)) && activePipeline(p)
      ) ||
      all('externalOperations').some((op) => op.repoId === scope.repoId && activeExtOp(op)) ||
      all('consoles').some((c) => c.repoId === scope.repoId && c.status === 'starting')
    ) {
      throw Object.assign(Error('Cannot delete repository while active execution is in progress'), { statusCode: 409 });
    }
  }

  if (scope.projectId) {
    if (
      all('jobs').some((j) => j.projectId === scope.projectId && activeJob(j)) ||
      all('changePipelines').some((p) => p.projectId === scope.projectId && activePipeline(p)) ||
      all('externalOperations').some((op) => op.projectId === scope.projectId && activeExtOp(op)) ||
      all('workspaceTurns').some((t) => t.projectId === scope.projectId && ['queued', 'running'].includes(t.status)) ||
      all('consoles').some((c) => c.projectId === scope.projectId && c.status === 'starting')
    ) {
      throw Object.assign(Error('Cannot delete project while active execution is in progress'), { statusCode: 409 });
    }
  }
}
