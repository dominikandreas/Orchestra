import { capabilityProfiles } from '../../shared/capability-profile.js';
import type { FastifyInstance } from 'fastify';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import { z } from 'zod';
import { createProjectRecord, createProjectSchema } from '../project-creation.js';
import { deleteProjectCascade } from '../cleanup.js';
import { MCP_RUNTIME_TARGETS, inspectGitHubMcpServer } from '../../shared/mcp-catalog.js';
import { probeMcpServer, safeMcpServer, syncMcpServerTools } from '../mcp.js';
import { extractGitHubCredentialsFromServer, listGitHubRepositories, resolveScopedGitHubServer, verifyGitHubToken } from '../github-integration.js';
import { ensureProjectKnowledge, projectKnowledge, projectMetadataHistory, readProjectMetadata, saveProjectKnowledge, updateProjectMetadata } from '../project-metadata.js';
import { makeEtag, sendNotModifiedIfMatch } from '../protocol.js';
import { admin, all, audit, canProject, dataDir, del, get, put } from '../store.js';
import { httpError } from '../http-error.js';
import { assertNoActiveExecution, id, isHttpUrl, kind, optId, optMode, optThinking, str, type AppContext } from './context.js';

async function syncExtensionFile(resourceId: string, content: string): Promise<string> {
  const parsed = ts.transpileModule(content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true
  });
  if (parsed.diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error)) {
    throw Object.assign(Error('Extension has TypeScript syntax errors. Fix the draft before activation.'), { statusCode: 400 });
  }
  await mkdir(join(dataDir, 'extensions'), { recursive: true });
  const filePath = join(dataDir, 'extensions', `${resourceId}.ts`);
  await writeFile(filePath, content, { mode: 0o600 });
  return filePath;
}

export function registerProjectRoutes(app: FastifyInstance, ctx: AppContext): void {
  // Projects & Knowledge
  app.post('/api/projects', async (req) => {
    ctx.needAdmin(req);
    return createProjectRecord(ctx.body(req, createProjectSchema), ctx.user(req).id);
  });

  app.get('/api/projects/:id/knowledge', async (req: any, reply) => {
    const p = ctx.entity(req, 'projects', req.params.id);
    const includeContent = req.query?.includeContent !== 'false';
    const path = typeof req.query?.path === 'string' ? req.query.path : undefined;
    const result = await projectKnowledge(p, { includeContent, path });
    const etag = makeEtag('knowledge', p.id, result.revision, includeContent ? 'c1' : 'c0', path || '');
    if (sendNotModifiedIfMatch(req, reply, etag)) return;
    return result;
  });

  app.put('/api/projects/:id/knowledge', async (req: any) => {
    const p = ctx.entity(req, 'projects', req.params.id, true);
    const b = ctx.body(req, z.object({ path: z.string().min(1).max(240), content: z.string().max(256 * 1024), revision: z.string().trim().min(1) }));
    return saveProjectKnowledge(p, b.path, b.content, ctx.user(req), b.revision, () => ctx.guardProjectWrite(req, p.id));
  });

  app.get('/api/projects/:id/knowledge/history', async (req: any) => {
    const p = ctx.entity(req, 'projects', req.params.id);
    await ensureProjectKnowledge(p);
    return { history: await projectMetadataHistory(p.id) };
  });

  app.get('/api/projects/:id/knowledge/revision/:revision', async (req: any) => {
    const p = ctx.entity(req, 'projects', req.params.id);
    await ensureProjectKnowledge(p);
    return readProjectMetadata(p.id, req.params.revision);
  });

  app.patch('/api/projects/:id', async (req) => {
    ctx.needAdmin(req);
    const p = ctx.entity(req, 'projects', (req.params as any).id, true);
    const b = ctx.body(req, z.object({ name: str.optional(), description: z.string().max(2000).optional() }));
    const metadata = await ensureProjectKnowledge(p);
    await updateProjectMetadata(p.id, b, metadata.revision, ctx.user(req), () => {
      ctx.guardProjectWrite(req, p.id);
      const actor = get('users', ctx.user(req).id)!;
      if (!admin(actor)) throw httpError(403, 'Administrator access required');
    });
    audit(ctx.user(req).id, 'project.update', p.id);
    return put('projects', { id: p.id, ...b });
  });

  app.delete('/api/projects/:id', async (req) => {
    ctx.needAdmin(req);
    const p = ctx.entity(req, 'projects', (req.params as any).id, true);
    const reposInProject = all('repos').filter((r) => r.projectId === p.id);
    if (reposInProject.length > 0) {
      throw Object.assign(Error(`Cannot delete project "${p.name}". It contains ${reposInProject.length} repository/repositories. Please remove or delete them first.`), { statusCode: 400 });
    }
    assertNoActiveExecution({ projectId: p.id });
    await deleteProjectCascade(p);
    audit(ctx.user(req).id, 'project.delete', p.id);
    return { ok: true, id: p.id };
  });

  // Agents
  app.post('/api/agents', (req) => {
    const b = ctx.body(
      req,
      z.object({
        name: z.string().trim().min(1).max(200),
        description: z.string().max(2000).default(''),
        instructions: str,
        projectId: optId,
        connectionId: z.string().nullable().optional(),
        model: z.string().nullable().optional(),
        thinkingLevel: optThinking,
        autonomy: optMode,
        kind: kind.default('implement'),
        tools: z.array(z.enum(['workspace', 'propose_resource', 'propose_workflow', 'host_terminal'])).optional(),
        capabilityProfile: z.enum(capabilityProfiles).optional(),
        mcpServers: z.array(z.string()).nullable().optional()
      })
    );
    if (b.kind === 'system' || b.tools?.includes('host_terminal')) ctx.needAdmin(req);
    const projectId = b.projectId || undefined;
    if (projectId) ctx.entity(req, 'projects', projectId, true);
    else ctx.needAdmin(req);
    const agent = put('agents', {
      name: b.name,
      description: b.description,
      instructions: b.instructions,
      projectId,
      connectionId: b.connectionId || undefined,
      model: b.model || undefined,
      thinkingLevel: b.thinkingLevel || undefined,
      autonomy: b.autonomy || undefined,
      kind: b.kind || 'implement',
      tools: b.tools,
      capabilityProfile: b.capabilityProfile,
      mcpServers: b.mcpServers ?? undefined,
      authorId: ctx.user(req).id
    });
    audit(ctx.user(req).id, 'agent.create', agent.id);
    return agent;
  });

  app.patch('/api/agents/:id', (req: any) => {
    const a = get('agents', req.params.id);
    if (!a) throw httpError(404, 'Not found');
    if (a.projectId) ctx.entity(req, 'projects', a.projectId, true);
    else ctx.needAdmin(req);
    const b = ctx.body(
      req,
      z.object({
        name: z.string().trim().min(1).max(200).optional(),
        description: z.string().max(2000).optional(),
        instructions: str.optional(),
        projectId: optId,
        connectionId: z.string().nullable().optional(),
        model: z.string().nullable().optional(),
        thinkingLevel: optThinking,
        autonomy: optMode,
        kind: kind.optional(),
        tools: z.array(z.enum(['workspace', 'propose_resource', 'propose_workflow', 'host_terminal'])).optional(),
        capabilityProfile: z.enum(capabilityProfiles).optional(),
        mcpServers: z.array(z.string()).nullable().optional()
      })
    );
    if ((b.kind ?? a.kind) === 'system' || (b.tools ?? a.tools)?.includes('host_terminal')) ctx.needAdmin(req);
    if (b.projectId !== undefined) {
      if (b.projectId) ctx.entity(req, 'projects', b.projectId, true);
      else ctx.needAdmin(req);
    }
    const patch: Record<string, any> = { id: a.id };
    for (const [k, v] of Object.entries(b)) {
      if (v !== undefined) patch[k] = v === null || (v === '' && k !== 'description') ? undefined : v;
    }
    const updated = put('agents', patch);
    audit(ctx.user(req).id, 'agent.update', a.id);
    return updated;
  });

  app.delete('/api/agents/:id', (req: any) => {
    const a = get('agents', req.params.id);
    if (!a) throw httpError(404, 'Not found');
    if (a.projectId) ctx.entity(req, 'projects', a.projectId, true);
    else ctx.needAdmin(req);
    del('agents', a.id);
    audit(ctx.user(req).id, 'agent.delete', a.id);
    return { ok: true, id: a.id };
  });

  // MCP Servers
  app.get('/api/mcp-servers', (req) => {
    const u = ctx.user(req);
    return all('mcpServers').filter((s) => !s.projectId || canProject(u, s.projectId)).map((s) => safeMcpServer(s, u));
  });

  app.post('/api/mcp-servers', async (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(
      req,
      z.object({
        name: z.string().trim().min(1).max(100),
        description: z.string().max(2000).default(''),
        type: z.enum(['stdio', 'sse']).default('stdio'),
        command: z.string().trim().optional(),
        args: z.array(z.string()).or(z.string().transform((s) => s.split(/\s+/).filter(Boolean))).optional(),
        cwd: z.string().optional(),
        env: z.record(z.string(), z.string()).optional(),
        url: z.string().refine(isHttpUrl, 'Use an http:// or https:// URL').optional(),
        enabled: z.boolean().default(true),
        projectId: optId,
        presetId: z.string().trim().max(64).optional(),
        targets: z.array(z.enum(MCP_RUNTIME_TARGETS)).min(1).optional(),
        minProfile: z.enum(capabilityProfiles).optional(),
        toolPrefix: z.string().trim().max(40).optional(),
        disabledTools: z.array(z.string().trim().min(1)).optional(),
        excludedProjectIds: z.array(id).optional(),
        overridesGlobal: z.boolean().optional()
      })
    );
    const projectId = b.projectId || undefined;
    if (projectId) ctx.entity(req, 'projects', projectId, true);
    else ctx.needAdmin(req);
    if (b.type === 'sse' && !b.url) throw httpError(400, 'SSE MCP servers require an HTTP(S) URL');
    if (b.type === 'stdio' && !b.command) throw httpError(400, 'Stdio MCP servers require a command');
    const server = put('mcpServers', {
      name: b.name,
      description: b.description,
      type: b.type,
      command: b.command,
      args: b.args || [],
      cwd: b.cwd,
      env: b.env,
      url: b.url,
      enabled: b.enabled,
      projectId,
      ...(b.presetId ? { presetId: b.presetId } : {}),
      ...(b.targets ? { targets: b.targets } : {}),
      ...(b.minProfile ? { minProfile: b.minProfile } : {}),
      ...(b.toolPrefix ? { toolPrefix: b.toolPrefix } : {}),
      ...(b.disabledTools ? { disabledTools: b.disabledTools } : {}),
      ...(b.excludedProjectIds ? { excludedProjectIds: b.excludedProjectIds } : {}),
      ...(b.overridesGlobal !== undefined ? { overridesGlobal: b.overridesGlobal } : {}),
      authorId: ctx.user(req).id
    });
    audit(ctx.user(req).id, 'mcp_server.create', server.id);
    if (server.enabled) void syncMcpServerTools(server).catch(() => {});
    return server;
  });

  app.post('/api/mcp-servers/test', async (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(
      req,
      z.object({
        serverId: id.optional(),
        name: z.string().trim().min(1).max(100).optional(),
        type: z.enum(['stdio', 'sse']).optional(),
        command: z.string().trim().nullable().optional(),
        args: z.array(z.string()).or(z.string().transform((v) => v.split(/\s+/).filter(Boolean))).optional(),
        cwd: z.string().nullable().optional(),
        env: z.record(z.string(), z.string()).optional(),
        envPatch: z.record(z.string(), z.string().nullable()).optional(),
        url: z.string().refine((v) => v === '' || isHttpUrl(v), 'Use an http:// or https:// URL').nullable().optional(),
        presetId: z.string().trim().max(64).nullable().optional(),
        verifyGitHub: z.boolean().optional()
      })
    );
    const existing = b.serverId ? get('mcpServers', b.serverId) : undefined;
    if (b.serverId && !existing) throw httpError(404, 'MCP server not found');
    if (existing?.projectId) ctx.entity(req, 'projects', existing.projectId, true);

    const baseEnv: Record<string, string> = {
      ...(existing?.env && typeof existing.env === 'object' ? existing.env : {}),
      ...(b.env !== undefined ? b.env : {})
    };
    if (b.env !== undefined && !b.envPatch) {
      for (const k of Object.keys(baseEnv)) {
        if (!(k in b.env)) delete baseEnv[k];
      }
    }
    if (b.envPatch) {
      for (const [k, v] of Object.entries(b.envPatch)) {
        if (v === null) delete baseEnv[k];
        else baseEnv[k] = v;
      }
    }

    const candidate: Record<string, any> = {
      ...(existing || {}),
      ...(b.name !== undefined ? { name: b.name } : {}),
      ...(b.type !== undefined ? { type: b.type } : { type: existing?.type || 'stdio' }),
      ...(b.command !== undefined ? { command: b.command || undefined } : {}),
      ...(b.args !== undefined ? { args: b.args } : {}),
      ...(b.cwd !== undefined ? { cwd: b.cwd || undefined } : {}),
      ...(b.url !== undefined ? { url: b.url || undefined } : {}),
      ...(b.presetId !== undefined ? { presetId: b.presetId || undefined } : {}),
      env: baseEnv
    };
    if (candidate.type === 'sse' && !candidate.url) throw httpError(400, 'SSE MCP servers require an HTTP(S) URL');
    if (candidate.type === 'stdio' && !candidate.command) throw httpError(400, 'Stdio MCP servers require a command');

    return await probeMcpServer(candidate, { verifyGitHub: b.verifyGitHub !== false });
  });

  app.patch('/api/mcp-servers/:id', async (req: any) => {
    ctx.needAdmin(req);
    const s = get('mcpServers', req.params.id);
    if (!s) throw httpError(404, 'MCP server not found');
    if (s.projectId) ctx.entity(req, 'projects', s.projectId, true);
    else ctx.needAdmin(req);
    const b = ctx.body(
      req,
      z.object({
        name: z.string().trim().min(1).max(100).optional(),
        description: z.string().max(2000).optional(),
        type: z.enum(['stdio', 'sse']).optional(),
        command: z.string().trim().nullable().optional(),
        args: z.array(z.string()).or(z.string().transform((v) => v.split(/\s+/).filter(Boolean))).optional(),
        cwd: z.string().nullable().optional(),
        env: z.record(z.string(), z.string()).optional(),
        envPatch: z.record(z.string(), z.string().nullable()).optional(),
        url: z.string().refine((v) => v === '' || isHttpUrl(v), 'Use an http:// or https:// URL').nullable().optional(),
        enabled: z.boolean().optional(),
        projectId: optId,
        presetId: z.string().trim().max(64).nullable().optional(),
        targets: z.array(z.enum(MCP_RUNTIME_TARGETS)).min(1).optional(),
        minProfile: z.enum(capabilityProfiles).optional(),
        toolPrefix: z.string().trim().max(40).nullable().optional(),
        disabledTools: z.array(z.string().trim().min(1)).optional(),
        excludedProjectIds: z.array(id).optional(),
        overridesGlobal: z.boolean().optional()
      })
    );
    if (b.projectId !== undefined) {
      if (b.projectId) ctx.entity(req, 'projects', b.projectId, true);
      else ctx.needAdmin(req);
    }
    const patch: Record<string, any> = { id: s.id };
    for (const [k, v] of Object.entries(b)) {
      if (k === 'envPatch') continue;
      if (v !== undefined) patch[k] = v === null || (v === '' && k !== 'description') ? undefined : v;
    }
    if (b.envPatch) {
      const mergedEnv: Record<string, string> = {
        ...(b.env !== undefined ? b.env : (s.env && typeof s.env === 'object' ? s.env : {}))
      };
      for (const [k, v] of Object.entries(b.envPatch)) {
        if (v === null) delete mergedEnv[k];
        else mergedEnv[k] = v;
      }
      patch.env = mergedEnv;
    }
    const nextType = patch.type !== undefined ? patch.type : s.type;
    const nextCommand = 'command' in patch ? patch.command : s.command;
    const nextUrl = 'url' in patch ? patch.url : s.url;
    if (nextType === 'sse' && !nextUrl) throw httpError(400, 'SSE MCP servers require an HTTP(S) URL');
    if (nextType === 'stdio' && !nextCommand) throw httpError(400, 'Stdio MCP servers require a command');
    const updated = put('mcpServers', patch);
    audit(ctx.user(req).id, 'mcp_server.update', s.id);
    if (updated.enabled) void syncMcpServerTools(updated).catch(() => {});
    return updated;
  });

  app.delete('/api/mcp-servers/:id', (req: any) => {
    ctx.needAdmin(req);
    const s = get('mcpServers', req.params.id);
    if (!s) throw httpError(404, 'MCP server not found');
    if (s.projectId) ctx.entity(req, 'projects', s.projectId, true);
    else ctx.needAdmin(req);
    del('mcpServers', s.id);
    audit(ctx.user(req).id, 'mcp_server.delete', s.id);
    return { ok: true, id: s.id };
  });

  app.post('/api/mcp-servers/:id/sync', async (req: any) => {
    ctx.needAdmin(req);
    const s = get('mcpServers', req.params.id);
    if (!s) throw httpError(404, 'MCP server not found');
    if (s.projectId) ctx.entity(req, 'projects', s.projectId, true);
    else ctx.needAdmin(req);
    const tools = await syncMcpServerTools(s);
    audit(ctx.user(req).id, 'mcp_server.sync', s.id);
    return { ok: true, tools };
  });

  // GitHub Integration (backed by scoped GitHub MCP server)
  app.get('/api/integrations/github/status', async (req: any) => {
    ctx.needAdmin(req);
    const q = (req.query || {}) as Record<string, string | undefined>;
    const projectId = q.projectId?.trim() || undefined;
    const mcpServerId = q.mcpServerId?.trim() || undefined;
    if (projectId && projectId !== '__global__') ctx.entity(req, 'projects', projectId, true);
    const server = resolveScopedGitHubServer(projectId, mcpServerId);
    if (!server) return { configured: false };
    const creds = extractGitHubCredentialsFromServer(server);
    if (!creds) return { configured: false };
    const inspection = inspectGitHubMcpServer(server);
    const identity = await verifyGitHubToken(creds.token, creds.apiBaseUrl);
    return {
      configured: true,
      serverId: server.id,
      serverName: server.name,
      scope: server.projectId ? 'project' : 'global',
      projectId: server.projectId,
      mode: inspection.mode,
      readOnly: inspection.readOnly,
      toolsets: inspection.toolsets,
      gitHost: creds.gitHost,
      identity
    };
  });

  app.get('/api/integrations/github/repos', async (req: any) => {
    ctx.needAdmin(req);
    const q = (req.query || {}) as Record<string, string | undefined>;
    const projectId = q.projectId?.trim() || undefined;
    const mcpServerId = q.mcpServerId?.trim() || undefined;
    if (projectId && projectId !== '__global__') ctx.entity(req, 'projects', projectId, true);
    const server = resolveScopedGitHubServer(projectId, mcpServerId);
    if (!server) throw httpError(400, 'No enabled GitHub MCP server configured for this scope');
    const creds = extractGitHubCredentialsFromServer(server);
    if (!creds) throw httpError(400, 'GitHub MCP server is missing credentials');
    const query = q.query ?? q.q ?? undefined;
    const page = q.page ? Number(q.page) : undefined;
    const perPage = q.perPage ? Number(q.perPage) : undefined;
    const repos = await listGitHubRepositories({
      token: creds.token,
      apiBaseUrl: creds.apiBaseUrl,
      query,
      page: Number.isFinite(page) ? page : undefined,
      perPage: Number.isFinite(perPage) ? perPage : undefined
    });
    return {
      serverId: server.id,
      serverName: server.name,
      gitHost: creds.gitHost,
      repos
    };
  });

  // Resources
  app.get('/api/resources/:id', (req: any, reply) => {
    const r = ctx.entity(req, 'resources', req.params.id);
    if (sendNotModifiedIfMatch(req, reply, makeEtag('resource', r.id, r.updated))) return;
    return r;
  });

  app.post('/api/resources', (req) => {
    const b = ctx.body(req, z.object({ projectId: id.optional(), name: str, kind: z.enum(['prompt', 'skill', 'extension']), content: z.string().min(1).max(200000), parentId: id.optional() }));
    if (b.projectId) ctx.entity(req, 'projects', b.projectId, true);
    else ctx.needAdmin(req);
    return put('resources', {
      ...b,
      authorId: ctx.user(req).id,
      active: false,
      version: all('resources').filter((r) => (r.projectId || undefined) === (b.projectId || undefined) && r.name === b.name).length + 1
    });
  });

  app.post('/api/resources/:id/activate', async (req: any) => {
    const r = ctx.entity(req, 'resources', req.params.id, true);
    if (r.kind === 'extension' || !r.projectId) ctx.needAdmin(req);
    if (r.kind === 'extension') {
      const filePath = await syncExtensionFile(r.id, r.content);
      put('resources', { id: r.id, path: filePath });
    }
    for (const old of all('resources').filter((x) => (x.projectId || undefined) === (r.projectId || undefined) && x.name === r.name)) {
      put('resources', { id: old.id, active: false });
    }
    audit(ctx.user(req).id, 'resource.activate', r.id);
    return put('resources', { id: r.id, active: true });
  });

  app.post('/api/resources/:id/deactivate', async (req: any) => {
    const r = ctx.entity(req, 'resources', req.params.id, true);
    if (r.kind === 'extension' || !r.projectId) ctx.needAdmin(req);
    audit(ctx.user(req).id, 'resource.deactivate', r.id);
    return put('resources', { id: r.id, active: false });
  });

  app.patch('/api/resources/:id', async (req: any) => {
    const r = ctx.entity(req, 'resources', req.params.id, true);
    if (r.kind === 'extension' || !r.projectId) ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ active: z.boolean().optional(), name: str.optional(), description: z.string().max(1000).optional(), content: z.string().min(1).max(200000).optional() }));
    const effectiveActive = b.active ?? r.active;
    const effectiveContent = b.content ?? r.content;
    let extPath: string | undefined;
    if (r.kind === 'extension' && (effectiveActive || (b.content !== undefined && r.active))) {
      extPath = await syncExtensionFile(r.id, effectiveContent);
    }
    if (b.active === true) {
      for (const old of all('resources').filter((x) => (x.projectId || undefined) === (r.projectId || undefined) && x.name === (b.name || r.name))) {
        put('resources', { id: old.id, active: false });
      }
      audit(ctx.user(req).id, 'resource.activate', r.id);
    } else if (b.active === false) {
      audit(ctx.user(req).id, 'resource.deactivate', r.id);
    } else {
      audit(ctx.user(req).id, 'resource.update', r.id);
    }
    return put('resources', { id: r.id, ...b, ...(extPath ? { path: extPath } : {}) });
  });

  app.delete('/api/resources/:id', async (req: any) => {
    const r = ctx.entity(req, 'resources', req.params.id, true);
    if (r.kind === 'extension' || !r.projectId) ctx.needAdmin(req);
    if (r.path) {
      try {
        await rm(r.path, { force: true });
      } catch {}
    }
    del('resources', r.id);
    audit(ctx.user(req).id, 'resource.delete', r.id);
    return { ok: true, id: r.id };
  });
}
