import { McpClient, McpTimeoutError, StdioTransport, StreamableHttpTransport, toLlmContent, type Tool } from '@earendil-works/pi-mcp';
import { Type } from 'typebox';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { get, put, admin, dataDir, type Row } from './store.js';

const SAFE_STDIO_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TERM', 'NODE_ENV'] as const;

const RESERVED_BUILTIN_TOOL_NAMES = [
  // Pi coding-agent built-in tools
  'read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'powershell',
  // Worker tools
  'workspace', 'host_terminal', 'submit_review', 'propose_resource', 'propose_workflow',
  'propose_deployment_connection', 'use_skill', 'choose_next_stage',
  // Workspace runtime tools
  'list_files', 'read_file', 'write_file', 'read_memory', 'update_memory',
  'spawn_agent', 'message_session', 'session_tree',
  // Project & workspace management tools
  'project_state', 'workspace_state', 'project_knowledge', 'save_project_knowledge',
  'project_metrics', 'workspace_metrics', 'list_sessions', 'inspect_session',
  'project_knowledge_history', 'project_knowledge_revision', 'inspect_change', 'inspect_record',
  'list_skills', 'create_skill', 'deactivate_skill', 'plan_change',
  'start_change_pipeline', 'stop_change_pipeline', 'start_job', 'steer_job',
  'create_change', 'refresh_change', 'merge_change', 'close_change', 'delete_change',
  'create_project', 'import_repo', 'update_repo_settings', 'get_project_setup', 'propose_project_setup',
  'list_deployments', 'deploy_app', 'redeploy_app', 'stop_deployment', 'deployment_logs',
  'external_deploy_action', 'create_external_deployment', 'revise_external_deployment', 'request_admin_action', 'draft_pi_extension',
  'self_status', 'sync_self_sources', 'prepare_release', 'verify_docker_tests',
  'request_deploy_approval', 'request_rollback'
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

// Host-launched MCP configurations are administrator-owned executable code.
// Project members may discover tools, but must never receive environment/header secrets.
export function safeMcpServer(server: Row, user: Row) {
  if (admin(user)) return server;
  return { id: server.id, name: server.name, description: server.description, type: server.type, enabled: server.enabled, projectId: server.projectId, tools: server.tools, lastSynced: server.lastSynced };
}

export function selectMcpServers(servers: Row[], projectId: string, ids?: string[]) {
  return servers.filter(s => s.enabled && (!s.projectId || s.projectId === projectId) && (ids === undefined || ids.includes(s.id)));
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

export async function syncMcpServerTools(server: Row): Promise<Tool[]> {
  const transport = createTransport(server);
  const client = new McpClient({ name: 'orchestra-sync', version: '1.0.0' });
  try {
    await bounded(client.connect(transport));
    const tools = await bounded(client.listTools());
    const cleanTools = tools.map(t => ({
      name: t.name,
      description: t.description || '',
      inputSchema: (t.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} }
    }));

    if (get('mcpServers', server.id)?.updated === server.updated) {
      put('mcpServers', {
        id: server.id,
        tools: cleanTools,
        lastSynced: new Date().toISOString(),
        error: null
      });
    }

    return tools;
  } catch (err: any) {
    const errorMsg = err?.message || String(err);
    if (get('mcpServers', server.id)?.updated === server.updated) {
      put('mcpServers', {
        id: server.id,
        error: errorMsg,
        lastSynced: new Date().toISOString()
      });
    }
    throw err;
  } finally {
    try {
      await client.close();
    } catch {}
  }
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

export interface ActiveMcpSession {
  tools: any[];
  close: () => Promise<void>;
}

export async function connectMcpServers(
  servers: Row[],
  authorize?: (server: Row) => void,
  reservedNames?: Iterable<string>
): Promise<ActiveMcpSession> {
  const activeClients: McpClient[] = [];
  const piTools: any[] = [];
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
      const connected = new McpClient({ name: `orchestra-agent-${server.name.toLowerCase().replace(/[^a-z0-9]/g, '-')}`, version: '1.0.0' });
      client = connected;
      await bounded(connected.connect(transport));
      const serverTools = await bounded(connected.listTools());
      activeClients.push(connected);
      const callTool = createMcpToolCaller(connected);
      for (const t of serverTools) {
        // Namespace tool name if conflicting
        let toolName = t.name;
        if (registeredNames.has(toolName)) {
          const prefix = `mcp_${server.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}`;
          const base = `${prefix}_${t.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 60);
          toolName = base;
          let suffix = 1;
          while (registeredNames.has(toolName)) toolName = `${base}_${suffix++}`;
        }
        registeredNames.add(toolName);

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
                content: content.map(c => c.type === 'text' ? { type: 'text', text: c.text } : { type: 'image', data: c.data, mimeType: c.mimeType }),
                isError: res.isError
              };
            } catch (err: any) {
              return {
                isError: true,
                content: [{ type: 'text', text: `MCP tool execution failed: ${err?.message || String(err)}` }]
              };
            }
          }
        });
      }
    } catch (e: any) {
      await client?.close().catch(() => {});
      console.warn(`[MCP] Failed to connect to server ${server.name} (${server.id}):`, e.message);
    }
  }

  return {
    tools: piTools,
    close: async () => {
      for (const client of activeClients) {
        try {
          await client.close();
        } catch {}
      }
    }
  };
}
