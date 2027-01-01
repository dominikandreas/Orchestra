import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Value } from 'typebox/value';
import { z } from 'zod';
import { capabilityProfiles } from '../../shared/capability-profile.js';
import { httpError } from '../http-error.js';
import { projectTools } from '../orchestra-mcp-registry.js';
import { admin, all, audit, canOperate, get, GLOBAL_WORKSPACE_PROJECT_ID, hash, put, redact, token, type Row } from '../store.js';
import { createProjectAssistantTools } from '../workspace-project-tools.js';
import type { AppContext } from './context.js';

const createToken = z.object({
  scope: z.string().min(1).max(128), label: z.string().trim().min(1).max(120),
  capabilityProfile: z.enum(capabilityProfiles).default('observer'),
  expiresAt: z.iso.datetime({ offset: true }).refine(v => Date.parse(v) > Date.now(), 'Expiration must be in the future').optional()
});

function metadata(row: Row) {
  const { id, authorId, scope, label, prefix, capabilityProfile, created, lastUsedAt, expiresAt, revokedAt } = row;
  return { id, authorId, scope, label, prefix, capabilityProfile, created, lastUsedAt, expiresAt, revokedAt };
}

function manages(user: Row, row: Row) {
  return admin(user) || (row.authorId === user.id && canOperate(user, row.scope));
}

function principal(row?: Row) {
  if (!row || !capabilityProfiles.includes(row.capabilityProfile) || row.revokedAt || (row.expiresAt && !(Date.parse(row.expiresAt) > Date.now()))) {
    throw httpError(401, 'Invalid MCP token');
  }
  const user = get('users', row.authorId);
  if (!user || user.disabled || !canOperate(user, row.scope)) throw httpError(403, 'MCP access revoked');
  return user;
}

interface HttpTool {
  name: string;
  description: string;
  parameters: any;
  run: (args: Record<string, unknown>) => unknown;
}

// Synthetic attribution only: no device credentials, persisted session, provider or working directory.
function externalTools(row: Row) {
  const session: Row = { id: `mcp:${row.id}`, projectId: row.scope, created: row.created, updated: row.updated };
  const turn = { ...session, id: randomUUID(), authorId: row.authorId };
  const projectBound = row.scope !== GLOBAL_WORKSPACE_PROJECT_ID;
  const guardFn = () => ({ session, user: principal(get('mcpTokens', row.id)) });
  const tools: HttpTool[] = createProjectAssistantTools({
    session, turn, projectBound, mapping: undefined, selection: { connectionId: '', model: '' }, guardFn,
    wrapTool: (name, description, parameters, fn): HttpTool => ({
      name, description, parameters,
      async run(args) {
        guardFn();
        if (projectBound) {
          if (args.projectId !== undefined && args.projectId !== row.scope) throw Error('Scope mismatch');
          // These workspace tools otherwise default to all projects accessible by the author.
          if (['list_sessions', 'inspect_session', 'workspace_metrics', 'project_metrics'].includes(name)) {
            args = { ...args, projectId: row.scope };
          }
        }
        const result = await fn(args);
        guardFn();
        return result;
      }
    })
  });
  return projectTools(tools, row.capabilityProfile, 'http');
}

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const rpcRequest = z.object({
  jsonrpc: z.literal('2.0'), id: z.union([z.string().max(512), z.number().int()]).optional(),
  method: z.string(), params: z.record(z.string(), z.unknown()).optional()
});
const callParams = z.object({ name: z.string().max(128), arguments: z.record(z.string(), z.unknown()).default({}) });

export function registerMcpRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/mcp/tokens', (req, reply) => {
    const user = ctx.user(req);
    if (user.role === 'viewer') throw httpError(403, 'Operator access required');
    reply.header('Cache-Control', 'no-store');
    audit(user.id, 'mcp.token.list', user.id);
    return all('mcpTokens').filter(t => manages(user, t)).map(metadata);
  });
  app.post('/api/mcp/tokens', (req, reply) => {
    const user = ctx.user(req);
    const input = ctx.body(req, createToken);
    if (!canOperate(user, input.scope)) throw httpError(403, 'Scope not available');
    const raw = `omcp_${token()}`;
    const row = put('mcpTokens', { ...input, authorId: user.id, hash: hash(raw), prefix: raw.slice(0, 12) + '…' });
    audit(user.id, 'mcp.token.create', row.id);
    reply.header('Cache-Control', 'no-store');
    return { ...metadata(row), token: raw };
  });
  app.delete<{Params: {id: string}}>('/api/mcp/tokens/:id', (req) => {
    const row = get('mcpTokens', req.params.id);
    const user = ctx.user(req);
    if (!row || !manages(user, row)) throw httpError(404, 'Token not found');
    const updated = put('mcpTokens', { id: row.id, revokedAt: row.revokedAt || new Date().toISOString() });
    audit(user.id, 'mcp.token.revoke', row.id);
    return metadata(updated);
  });

  // Stateless Streamable HTTP: JSON responses only, no SSE listener or session to terminate.
  const authenticated = new WeakMap<object, string>();
  app.route({
    method: ['GET', 'DELETE', 'POST'], url: '/api/mcp', bodyLimit: 256 * 1024,
    errorHandler(err, _req, reply) {
      if (err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
        return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      if (err.statusCode === 401) reply.header('WWW-Authenticate', 'Bearer');
      throw err;
    },
    async onRequest(req, reply) {
      reply.header('Cache-Control', 'no-store');
      if (req.headers.origin && req.headers.origin !== `${req.protocol}://${req.host}`) throw httpError(403, 'Invalid origin');
      const raw = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
      const digest = raw && hash(raw);
      const row = digest ? all('mcpTokens').find(t => t.hash === digest) : undefined;
      if (!row) throw httpError(401, 'Invalid MCP token');
      principal(row);
      authenticated.set(req, row.id);
      if (req.method !== 'POST') return reply.header('Allow', 'POST').code(405).send();
      const version = req.headers['mcp-protocol-version'];
      if (version !== undefined && !versions.includes(String(version))) throw httpError(400, 'Unsupported MCP version');
    },
    async handler(req, reply) {
      // Recheck after body upload in case scope or credentials changed.
      const row = get('mcpTokens', authenticated.get(req)!);
      if (!row) throw httpError(401, 'Invalid MCP token');
      const user = principal(row);
      put('mcpTokens', { id: row.id, lastUsedAt: new Date().toISOString() });
      const parsed = rpcRequest.safeParse(req.body);
      const id = parsed.success ? parsed.data.id : undefined;
      const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
      const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
      if (!parsed.success) return error(-32600, 'Invalid Request');
      const { method, params } = parsed.data;
      if (id === undefined) return reply.code(202).send();
      if (method === 'initialize') return ok({
        protocolVersion: versions.find(v => v === params?.protocolVersion) ?? versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'orchestra', version: '1.0.0' }
      });
      if (method === 'ping') return ok({});
      if (method !== 'tools/list' && method !== 'tools/call') return error(-32601, 'Method not found');
      const tools = externalTools(row);
      if (method === 'tools/list') return ok({ tools: tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters })) });
      const call = callParams.safeParse(params);
      const tool = call.success && tools.find(t => t.name === call.data.name);
      audit(user.id, 'mcp.tool.call', `${row.id}:${tool ? tool.name : 'denied'}`);
      if (!call.success || !tool || !Value.Check(tool.parameters, call.data.arguments)) return error(-32602, 'Unknown tool or invalid arguments');
      try {
        const text = JSON.stringify(redact(await tool.run(call.data.arguments)) ?? null);
        if (Buffer.byteLength(text) > 512 * 1024) return ok({ isError: true, content: [{ type: 'text', text: 'Result too large; narrow the query.' }] });
        return ok({ content: [{ type: 'text', text }] });
      } catch {
        // Never forward raw domain errors (which may contain command output or credentials).
        return ok({ isError: true, content: [{ type: 'text', text: 'Tool failed or access denied.' }] });
      }
    }
  });
}
