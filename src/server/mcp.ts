import { orchestraToolNames } from './orchestra-mcp-registry.js';
import type { CapabilityProfile } from '../shared/capability-profile.js';
import type { McpRuntimeTarget } from '../shared/mcp-catalog.js';
import { McpClient, McpTimeoutError, StdioTransport, StreamableHttpTransport, toLlmContent, type Tool } from '@earendil-works/pi-mcp';
import { Type } from 'typebox';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { get, put, admin, dataDir, redact, type Row } from './store.js';
import { extractGitHubCredentialsFromServer, verifyGitHubToken, type GitHubVerificationResult } from './github-integration.js';

const SAFE_STDIO_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TERM', 'NODE_ENV'] as const;

const PROFILE_RANK: Record<CapabilityProfile, number> = {
  observer: 0,
  steward: 1,
  orchestrator: 2
};

const RESERVED_BUILTIN_TOOL_NAMES = [
  // Pi coding-agent built-in tools
  'read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'powershell',
  // Worker tools
  'workspace', 'host_terminal', 'submit_review', 'propose_resource', 'propose_workflow',
  'propose_deployment_connection', 'use_skill', 'choose_next_stage',
  ...orchestraToolNames
] as const;

function buildStdioEnv(serverEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_STDIO_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  if (serverEnv && typeof serverEnv === 'object') {
    for (const [key, val] of Object.entries(serverEnv)) {
      if (val !== undefined && val !== null) env[key] = String(val);
    }
  }
  return env;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'server';
}

// Host-launched MCP configurations are administrator-owned executable code.
// Project members may discover tools, but must never receive environment/header secrets.
export function safeMcpServer(server: Row, user: Row) {
  if (admin(user)) return server;
  return {
    id: server.id,
    name: server.name,
    description: server.description,
    type: server.type,
    enabled: server.enabled,
    projectId: server.projectId,
    excludedProjectIds: server.excludedProjectIds,
    overridesGlobal: server.overridesGlobal,
    presetId: server.presetId,
    targets: server.targets,
    minProfile: server.minProfile,
    toolPrefix: server.toolPrefix,
    disabledTools: server.disabledTools,
    tools: server.tools,
    lastSynced: server.lastSynced,
    lastTest: server.lastTest ? redact(server.lastTest) : server.lastTest,
    error: server.error ? String(redact(server.error)) : server.error
  };
}

export function selectMcpServers(servers: Row[], projectId: string, ids?: string[]) {
  return servers.filter(
    (s) =>
      s.enabled &&
      (!s.projectId
        ? !(Array.isArray(s.excludedProjectIds) && s.excludedProjectIds.includes(projectId))
        : s.projectId === projectId) &&
      (ids === undefined || ids.includes(s.id))
  );
}

export interface SelectRuntimeMcpServersOptions {
  projectId: string;
  target: McpRuntimeTarget;
  capabilityProfile?: CapabilityProfile;
  ids?: string[];
  isAutomation?: boolean;
}

export function selectRuntimeMcpServers(servers: Row[], opts: SelectRuntimeMcpServersOptions): Row[] {
  if (opts.isAutomation) return [];
  const scoped = selectMcpServers(servers, opts.projectId, opts.ids);
  const filtered = scoped.filter((s) => {
    const targets: string[] = Array.isArray(s.targets) && s.targets.length ? s.targets : ['chat', 'jobs'];
    if (!targets.includes(opts.target)) return false;
    if (opts.target === 'chat') {
      const effectiveProfile: CapabilityProfile = opts.capabilityProfile ?? 'orchestrator';
      const requiredProfile: CapabilityProfile = (s.minProfile as CapabilityProfile) ?? 'orchestrator';
      const effectiveRank = PROFILE_RANK[effectiveProfile] ?? PROFILE_RANK.orchestrator;
      const requiredRank = PROFILE_RANK[requiredProfile] ?? PROFILE_RANK.orchestrator;
      if (effectiveRank < requiredRank) return false;
    }
    return true;
  });

  if (opts.projectId !== '__global__' && opts.ids === undefined) {
    const overriddenPresets = new Set<string>();
    for (const s of filtered) {
      if (s.projectId === opts.projectId && s.overridesGlobal && s.presetId) {
        overriddenPresets.add(String(s.presetId));
      }
    }
    if (overriddenPresets.size > 0) {
      return filtered.filter((s) => Boolean(s.projectId) || !s.presetId || !overriddenPresets.has(String(s.presetId)));
    }
  }

  return filtered;
}

async function bounded<T>(work: Promise<T>, timeoutMs = 15000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('MCP operation timed out')), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function createTransport(server: Row) {
  if (server.type === 'sse') {
    if (!server.url) throw Error('SSE MCP server requires a url');
    return new StreamableHttpTransport({
      url: server.url,
      headers: server.env
    });
  }

  if (!server.command) throw Error('stdio MCP server requires a command');
  const defaultCwd = join(dataDir, 'mcp-cwd');
  mkdirSync(defaultCwd, { recursive: true, mode: 0o700 });
  return new StdioTransport({
    command: server.command,
    args: Array.isArray(server.args) ? server.args : (server.args ? String(server.args).split(/\s+/).filter(Boolean) : []),
    cwd: server.cwd || defaultCwd,
    env: buildStdioEnv(server.env),
    inheritEnv: false
  });
}

export interface McpProbeResult {
  ok: boolean;
  latencyMs: number;
  testedAt: string;
  toolCount: number;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  githubIdentity?: GitHubVerificationResult;
  error?: string;
}

export async function probeMcpServer(
  serverConfig: Row | Record<string, any>,
  opts?: { verifyGitHub?: boolean; fetchImpl?: typeof fetch }
): Promise<McpProbeResult> {
  const startedAt = Date.now();
  const testedAt = new Date().toISOString();
  let client: McpClient | undefined;
  let githubIdentity: GitHubVerificationResult | undefined;
  const creds = opts?.verifyGitHub !== false ? extractGitHubCredentialsFromServer(serverConfig) : null;

  try {
    const transport = createTransport(serverConfig as Row);
    client = new McpClient({ name: 'orchestra-probe', version: '1.0.0' });
    await bounded(client.connect(transport));
    const tools = await bounded(client.listTools());
    const cleanTools = tools.map((t) => ({
      name: t.name,
      description: t.description || '',
      inputSchema: (t.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} }
    }));
    if (creds) {
      githubIdentity = await verifyGitHubToken(creds.token, creds.apiBaseUrl, opts?.fetchImpl);
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      ok: true,
      latencyMs,
      testedAt,
      toolCount: cleanTools.length,
      tools: cleanTools,
      ...(githubIdentity ? { githubIdentity } : {})
    };
  } catch (err: any) {
    if (creds && !githubIdentity) {
      githubIdentity = await verifyGitHubToken(creds.token, creds.apiBaseUrl, opts?.fetchImpl).catch(() => undefined);
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const errorMsg = String(redact(err?.message || String(err)));
    return {
      ok: false,
      latencyMs,
      testedAt,
      toolCount: 0,
      tools: [],
      ...(githubIdentity ? { githubIdentity } : {}),
      error: errorMsg
    };
  } finally {
    try {
      await client?.close();
    } catch {}
  }
}

export async function syncMcpServerTools(
  server: Row,
  opts?: { verifyGitHub?: boolean; fetchImpl?: typeof fetch }
): Promise<Tool[]> {
  const result = await probeMcpServer(server, opts);
  const lastTest = redact({
    ok: result.ok,
    latencyMs: result.latencyMs,
    testedAt: result.testedAt,
    toolCount: result.toolCount,
    ...(result.githubIdentity ? { githubIdentity: result.githubIdentity } : {}),
    ...(result.error ? { error: result.error } : {})
  });

  if (result.ok) {
    if (get('mcpServers', server.id)?.updated === server.updated) {
      put('mcpServers', {
        id: server.id,
        tools: result.tools,
        lastSynced: result.testedAt,
        lastTest,
        error: null
      });
    }
    return result.tools as unknown as Tool[];
  }

  if (get('mcpServers', server.id)?.updated === server.updated) {
    put('mcpServers', {
      id: server.id,
      error: result.error || 'MCP sync failed',
      lastSynced: result.testedAt,
      lastTest
    });
  }
  throw Error(result.error || 'MCP sync failed');
}

// A timeout is not proof that the server stopped executing. Quarantine this
// connection so the agent cannot blindly retry an operation with unknown outcome.
export function createMcpToolCaller(client: McpClient, timeoutMs = 120000) {
  let uncertain = false;
  return async (name: string, args: Record<string, unknown>) => {
    if (uncertain) throw Error('MCP session disabled after a timed-out tool call; outcome is unknown. Verify the operation before retrying.');
    try {
      return await client.callTool(name, args, { timeoutMs });
    } catch (err) {
      if (err instanceof McpTimeoutError) {
        uncertain = true;
        // SDK sends notifications/cancelled, but remote cancellation is advisory.
        void client.close().catch(() => {});
        throw Error('MCP tool timed out; its outcome is unknown and it may still complete. Verify before retrying.');
      }
      if (uncertain) throw Error('MCP session closed after another tool timed out; this operation may also have an unknown outcome. Verify before retrying.');
      throw err;
    }
  };
}

export interface ConnectedMcpServerInfo {
  id: string;
  name: string;
  presetId?: string;
  toolNames: string[];
}

export interface ActiveMcpSession {
  tools: any[];
  connectedServers: ConnectedMcpServerInfo[];
  close: () => Promise<void>;
}

export async function connectMcpServers(
  servers: Row[],
  authorize?: (server: Row) => void,
  reservedNames?: Iterable<string>
): Promise<ActiveMcpSession> {
  const activeClients: McpClient[] = [];
  const piTools: any[] = [];
  const connectedServers: ConnectedMcpServerInfo[] = [];
  const registeredNames = new Set<string>(RESERVED_BUILTIN_TOOL_NAMES);
  if (reservedNames) {
    for (const name of reservedNames) {
      if (name) registeredNames.add(name);
    }
  }

  for (const server of servers) {
    if (!server.enabled) continue;
    let client: McpClient | undefined;
    try {
      authorize?.(server);
      const transport = createTransport(server);
      const connected = new McpClient({ name: `orchestra-agent-${(server.name || server.id).toLowerCase().replace(/[^a-z0-9]/g, '-')}`, version: '1.0.0' });
      client = connected;
      await bounded(connected.connect(transport));
      const serverTools = await bounded(connected.listTools());
      activeClients.push(connected);
      const callTool = createMcpToolCaller(connected);
      const disabledSet = new Set<string>(Array.isArray(server.disabledTools) ? server.disabledTools.map(String) : []);
      const cleanPrefix = typeof server.toolPrefix === 'string' && server.toolPrefix.trim()
        ? server.toolPrefix.trim().replace(/[^a-zA-Z0-9_]/g, '_').replace(/^_+|_+$/g, '')
        : '';
      const serverToolNames: string[] = [];

      for (const t of serverTools) {
        if (disabledSet.has(t.name)) continue;

        let toolName = cleanPrefix ? `${cleanPrefix}_${t.name}` : t.name;
        if (registeredNames.has(toolName)) {
          const slug = slugify(server.name || server.id).slice(0, 16);
          const sanitizedTool = t.name.replace(/[^a-zA-Z0-9_-]/g, '_');
          const base = `mcp_${slug}_${sanitizedTool}`.slice(0, 60);
          toolName = base;
          let suffix = 1;
          while (registeredNames.has(toolName)) toolName = `${base}_${suffix++}`;
        }
        registeredNames.add(toolName);
        serverToolNames.push(toolName);

        const schema = t.inputSchema && typeof t.inputSchema === 'object' && Object.keys(t.inputSchema).length > 0
          ? t.inputSchema
          : Type.Object({});

        piTools.push({
          name: toolName,
          label: `${server.name}: ${t.name}`,
          description: t.description || `Tool ${t.name} from ${server.name} MCP server`,
          parameters: schema,
          execute: async (_callId: string, args: any) => {
            try {
              authorize?.(server);
              const res = await callTool(t.name, args || {});
              authorize?.(server);
              const content = toLlmContent(res);
              return {
                content: content.map((c) =>
                  c.type === 'text'
                    ? { type: 'text', text: String(redact(c.text)) }
                    : { type: 'image', data: c.data, mimeType: c.mimeType }
                ),
                isError: res.isError
              };
            } catch (err: any) {
              return {
                isError: true,
                content: [{ type: 'text', text: `MCP tool execution failed: ${String(redact(err?.message || String(err)))}` }]
              };
            }
          }
        });
      }

      connectedServers.push({
        id: server.id,
        name: server.name,
        ...(server.presetId ? { presetId: server.presetId } : {}),
        toolNames: serverToolNames
      });
    } catch (e: any) {
      await client?.close().catch(() => {});
      console.warn(`[MCP] Failed to connect to server ${server.name} (${server.id}):`, String(redact(e?.message || String(e))));
    }
  }

  return {
    tools: piTools,
    connectedServers,
    close: async () => {
      for (const client of activeClients) {
        try {
          await client.close();
        } catch {}
      }
    }
  };
}
