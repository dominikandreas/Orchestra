import { createProviderUsage } from '../provider-usage.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hasHostConfiguredAuth, isCliProvider, runtime, safeConnection } from '../providers.js';
import { getModelCatalogStatus, refreshModelCatalog } from '../model-catalog.js';
import { httpError } from '../http-error.js';
import { admin, del, get, installationDeviceId, put, redact } from '../store.js';
import { id, isHttpUrl, str, type AppContext } from './context.js';

type LoginState = {
  status: 'pending' | 'connected' | 'error';
  events: any[];
  prompt: any;
  resolve: ((answer: string) => void) | null;
  abort: AbortController;
  timeout?: ReturnType<typeof setTimeout>;
  updatedAt: number;
  error?: string;
};

export function registerProviderRoutes(app: FastifyInstance, ctx: AppContext): void {
  const usage = createProviderUsage();
  app.get('/api/connections/usage', async (req, reply) => {
    const query = z.object({ projectId: str.optional(), connectionId: str.optional(), refresh: z.string().optional() }).safeParse(req.query);
    if (!query.success) throw httpError(400, 'Invalid usage query');
    reply.header('Cache-Control', 'private, no-store');
    return usage(ctx.user(req), { ...query.data, refresh: query.data.refresh === '1' });
  });

  const logins = new Map<string, LoginState>();

  app.addHook('onClose', async () => {
    for (const entry of logins.values()) {
      if (entry.timeout) clearTimeout(entry.timeout);
      entry.abort.abort();
    }
    logins.clear();
  });

  const pruneSettledLogins = (now: number) => {
    for (const [k, entry] of logins) {
      if (entry.status !== 'pending' && now - entry.updatedAt > 10 * 60_000) {
        if (entry.timeout) clearTimeout(entry.timeout);
        logins.delete(k);
      }
    }
  };

  app.get('/api/model-catalog/status', async () => getModelCatalogStatus());

  app.post('/api/model-catalog/refresh', async (req: any) => {
    ctx.needAdmin(req);
    const body = (req.body || {}) as { force?: boolean };
    return refreshModelCatalog({ force: body.force === true, reason: 'manual' });
  });

  app.get('/api/providers', async (req: any) => {
    const r = await runtime();
    const isAdmin = admin(ctx.user(req));
    return Promise.all(
      r.getProviders().map(async (p) => ({
        id: p.id,
        name: p.name,
        methods: (isAdmin && (await hasHostConfiguredAuth(r, p.id))) || isCliProvider(r, p.id)
          ? []
          : [...(p.auth.apiKey?.login ? ['api_key'] : []), ...(p.auth.oauth ? ['oauth'] : [])],
        models: r.getModels(p.id).map((m) => ({ id: m.id, name: m.name, reasoning: Boolean(m.reasoning) }))
      }))
    );
  });

  app.post('/api/connections', async (req) => {
    const b = ctx.body(
      req,
      z.object({
        name: str,
        provider: str,
        shared: z.boolean().default(false),
        projects: z.array(id).default([]),
        config: z
          .object({
            name: str,
            baseUrl: z.string().refine(isHttpUrl, 'Use an http:// or https:// URL'),
            api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']),
            models: z
              .array(
                z.object({
                  id: str,
                  name: str,
                  reasoning: z.boolean().default(false),
                  input: z.array(z.enum(['text', 'image'])).default(['text']),
                  contextWindow: z.number().positive().default(128000),
                  maxTokens: z.number().positive().default(8192),
                  cost: z
                    .object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() })
                    .default({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
                })
              )
              .min(1)
          })
          .optional()
      })
    );
    if (b.config) ctx.needAdmin(req);
    if (b.shared) ctx.needAdmin(req);
    for (const p of b.projects) ctx.entity(req, 'projects', p, true);
    const r = await runtime();
    const isCli = !b.config && isCliProvider(r, b.provider);
    if (isCli) ctx.needAdmin(req);
    const isAutoConnected = admin(ctx.user(req)) && (isCli || (await hasHostConfiguredAuth(r, b.provider)));
    return safeConnection(put('connections', { ...b, ownerId: ctx.user(req).id, status: isAutoConnected ? 'connected' : 'disconnected' }), r);
  });

  const connection = (req: any) => {
    const c = get('connections', req.params.id);
    if (!c) throw httpError(404, 'Connection not found');
    if (c.ownerId !== ctx.user(req).id && !admin(ctx.user(req))) throw httpError(403, 'Connection access denied');
    return c;
  };

  app.delete('/api/connections/:id', (req: any) => {
    const c = connection(req);
    const existing = logins.get(c.id);
    if (existing) {
      if (existing.timeout) clearTimeout(existing.timeout);
      existing.abort.abort();
      logins.delete(c.id);
    }
    del('connections', c.id);
    return { ok: true };
  });

  app.post('/api/connections/:id/cancel-login', (req: any) => {
    const c = connection(req);
    const b = ctx.body(req, z.object({ discard: z.boolean().default(false) }));
    const existing = logins.get(c.id);
    if (existing) {
      if (existing.timeout) clearTimeout(existing.timeout);
      existing.abort.abort();
      logins.delete(c.id);
    }
    if (b.discard && !c.secret) del('connections', c.id);
    return { ok: true };
  });

  app.post('/api/connections/:id/login', async (req: any) => {
    const c = connection(req);
    const b = ctx.body(req, z.object({ method: z.enum(['api_key', 'oauth', 'ambient']) }));
    const hostRuntime = await runtime();
    const isCli = !c.config && isCliProvider(hostRuntime, c.provider);
    if (b.method === 'ambient' || isCli) {
      ctx.needAdmin(req);
      put('connections', { ...c, status: 'connected' });
      return { ok: true, status: 'connected' };
    }
    if (admin(ctx.user(req)) && (await hasHostConfiguredAuth(hostRuntime, c.provider))) {
      put('connections', { ...c, status: 'connected' });
      return { ok: true, status: 'connected' };
    }
    const r = await runtime(c.id);
    connection(req);
    const now = Date.now();
    pruneSettledLogins(now);
    if (logins.get(c.id)?.status === 'pending') throw Error('A login is already in progress');
    const state: LoginState = { status: 'pending', events: [], prompt: null, resolve: null, abort: new AbortController(), updatedAt: now };
    const timeout = setTimeout(() => state.abort.abort(), 10 * 60000);
    timeout.unref?.();
    state.timeout = timeout;
    logins.set(c.id, state);
    void r
      .login(
        c.provider,
        b.method,
        {
          signal: state.abort.signal,
          notify: (e) => {
            state.updatedAt = Date.now();
            state.events.push(e);
          },
          prompt: (p) =>
            new Promise((resolve, reject) => {
              state.updatedAt = Date.now();
              state.prompt = { ...p, signal: undefined };
              state.resolve = resolve;
              state.abort.signal.addEventListener('abort', () => reject(Error('Login timed out')), { once: true });
            })
        },
        { getDeviceId: installationDeviceId, agentName: 'Orchestra' }
      )
      .then(() => {
        state.status = 'connected';
        state.prompt = null;
        state.updatedAt = Date.now();
      })
      .catch((e) => {
        state.status = 'error';
        state.error = String(e);
        state.prompt = null;
        state.updatedAt = Date.now();
      })
      .finally(() => {
        clearTimeout(timeout);
        state.timeout = undefined;
      });
    return { ok: true };
  });

  app.get('/api/connections/:id/login', (req: any) => {
    connection(req);
    const s = logins.get(req.params.id);
    return s ? { status: s.status, events: s.events, prompt: s.prompt, error: redact(s.error) } : { status: 'idle' };
  });

  app.post('/api/connections/:id/answer', (req: any) => {
    connection(req);
    const b = ctx.body(req, z.object({ answer: z.string().min(1).max(20000) }));
    const s = logins.get(req.params.id);
    if (!s?.resolve) throw Error('No authentication prompt pending');
    const resolve = s.resolve;
    s.resolve = null;
    s.prompt = null;
    s.updatedAt = Date.now();
    resolve(b.answer);
    return { ok: true };
  });
}
