import type { CapabilityProfile } from './capability-profile.js';

export const MCP_RUNTIME_TARGETS = ['chat', 'jobs'] as const;
export type McpRuntimeTarget = (typeof MCP_RUNTIME_TARGETS)[number];

export interface GitHubToolsetDefinition {
  id: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
}

export const GITHUB_TOOLSETS: readonly GitHubToolsetDefinition[] = [
  { id: 'context', label: 'Context', description: 'Authenticated user, teams, and GitHub context tools', defaultEnabled: true },
  { id: 'repos', label: 'Repositories', description: 'Browse files, branches, commits, and repository metadata', defaultEnabled: true },
  { id: 'issues', label: 'Issues', description: 'Read, create, label, and comment on GitHub issues', defaultEnabled: true },
  { id: 'pull_requests', label: 'Pull Requests', description: 'Inspect, review, create, and manage pull requests', defaultEnabled: true },
  { id: 'actions', label: 'Actions', description: 'Inspect GitHub Actions workflows, runs, and job logs', defaultEnabled: false },
  { id: 'code_security', label: 'Code Security', description: 'Code scanning, Dependabot, and secret scanning alerts', defaultEnabled: false },
  { id: 'users', label: 'Users', description: 'Look up GitHub user profiles and activity', defaultEnabled: true },
  { id: 'orgs', label: 'Organizations', description: 'Inspect organization teams, members, and repositories', defaultEnabled: false },
  { id: 'discussions', label: 'Discussions', description: 'Read and participate in repository discussions', defaultEnabled: false },
  { id: 'projects', label: 'Projects', description: 'Read and update GitHub Projects boards and items', defaultEnabled: false },
  { id: 'notifications', label: 'Notifications', description: 'List and manage GitHub inbox notifications', defaultEnabled: false },
  { id: 'gists', label: 'Gists', description: 'Read and create GitHub Gists', defaultEnabled: false }
] as const;

export interface GitHubToolsetPreset {
  id: 'engineering' | 'triage_readonly' | 'devops_full';
  label: string;
  description: string;
  toolsets: readonly string[];
  readOnly: boolean;
}

export const GITHUB_TOOLSET_PRESETS: readonly GitHubToolsetPreset[] = [
  {
    id: 'engineering',
    label: 'Engineering',
    description: 'Repositories, issues, pull requests, actions, and code security for day-to-day development',
    toolsets: ['context', 'repos', 'issues', 'pull_requests', 'actions', 'code_security'],
    readOnly: false
  },
  {
    id: 'triage_readonly',
    label: 'Triage (Read-Only)',
    description: 'Safe read-only access for inspecting repositories, issues, PRs, CI runs, and alerts',
    toolsets: ['context', 'repos', 'issues', 'pull_requests', 'actions', 'code_security', 'users', 'orgs'],
    readOnly: true
  },
  {
    id: 'devops_full',
    label: 'DevOps Full',
    description: 'All official GitHub MCP toolsets enabled for full platform automation',
    toolsets: GITHUB_TOOLSETS.map((t) => t.id),
    readOnly: false
  }
] as const;

export interface McpPresetDefinition {
  id: string;
  name: string;
  description: string;
  featured?: boolean;
  category: 'vcs' | 'browser' | 'data' | 'productivity' | 'observability' | 'docs';
  defaultType: 'sse' | 'stdio';
  supportedTypes: readonly ('sse' | 'stdio')[];
  defaultUrl?: string;
  defaultCommand?: string;
  defaultArgs?: readonly string[];
  defaultEnv?: Record<string, string>;
  defaultTargets: readonly McpRuntimeTarget[];
  defaultMinProfile: CapabilityProfile;
  docsUrl?: string;
}

export const MCP_PRESET_CATALOG: readonly McpPresetDefinition[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'Official GitHub MCP server for repositories, pull requests, issues, Actions, and HTTPS Git integration',
    featured: true,
    category: 'vcs',
    defaultType: 'sse',
    supportedTypes: ['sse', 'stdio'],
    defaultUrl: 'https://api.githubcopilot.com/mcp/',
    defaultCommand: 'docker',
    defaultArgs: ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'ghcr.io/github/github-mcp-server'],
    defaultTargets: ['chat', 'jobs'],
    defaultMinProfile: 'steward',
    docsUrl: 'https://github.com/github/github-mcp-server'
  },
  {
    id: 'playwright',
    name: 'Playwright',
    description: 'Browser automation and end-to-end UI inspection via Playwright MCP',
    category: 'browser',
    defaultType: 'stdio',
    supportedTypes: ['stdio'],
    defaultCommand: 'npx',
    defaultArgs: ['-y', '@playwright/mcp@latest'],
    defaultTargets: ['chat', 'jobs'],
    defaultMinProfile: 'orchestrator',
    docsUrl: 'https://github.com/microsoft/playwright-mcp'
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Scoped local filesystem access via the official MCP filesystem server',
    category: 'data',
    defaultType: 'stdio',
    supportedTypes: ['stdio'],
    defaultCommand: 'npx',
    defaultArgs: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
    defaultTargets: ['chat', 'jobs'],
    defaultMinProfile: 'orchestrator',
    docsUrl: 'https://github.com/modelcontextprotocol/servers'
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Read-only schema inspection and SQL querying against PostgreSQL databases',
    category: 'data',
    defaultType: 'stdio',
    supportedTypes: ['stdio'],
    defaultCommand: 'npx',
    defaultArgs: ['-y', '@modelcontextprotocol/server-postgres'],
    defaultTargets: ['chat', 'jobs'],
    defaultMinProfile: 'steward',
    docsUrl: 'https://github.com/modelcontextprotocol/servers'
  },
  {
    id: 'linear',
    name: 'Linear',
    description: 'Issue tracking, cycles, and project management via Linear remote MCP',
    category: 'productivity',
    defaultType: 'sse',
    supportedTypes: ['sse'],
    defaultUrl: 'https://mcp.linear.app/mcp',
    defaultTargets: ['chat', 'jobs'],
    defaultMinProfile: 'steward',
    docsUrl: 'https://linear.app/docs/mcp'
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: 'Error tracking, issue triage, and release diagnostics via Sentry MCP',
    category: 'observability',
    defaultType: 'sse',
    supportedTypes: ['sse'],
    defaultUrl: 'https://mcp.sentry.dev/mcp',
    defaultTargets: ['chat', 'jobs'],
    defaultMinProfile: 'observer',
    docsUrl: 'https://docs.sentry.io/product/sentry-mcp/'
  },
  {
    id: 'context7',
    name: 'Context7',
    description: 'Up-to-date library documentation and code examples via Context7 MCP',
    category: 'docs',
    defaultType: 'stdio',
    supportedTypes: ['stdio', 'sse'],
    defaultCommand: 'npx',
    defaultArgs: ['-y', '@upstash/context7-mcp'],
    defaultTargets: ['chat', 'jobs'],
    defaultMinProfile: 'observer',
    docsUrl: 'https://github.com/upstash/context7'
  }
] as const;

export interface BuildGitHubMcpConfigOptions {
  mode: 'remote' | 'docker' | 'binary';
  token?: string;
  url?: string;
  githubHost?: string;
  toolsets?: string[];
  readOnly?: boolean;
  lockdown?: boolean;
}

export interface BuiltGitHubMcpConfig {
  type: 'sse' | 'stdio';
  url?: string;
  command?: string;
  args?: string[];
  env: Record<string, string>;
}

export function buildGitHubMcpConfig(opts: BuildGitHubMcpConfigOptions): BuiltGitHubMcpConfig {
  const token = opts.token?.trim() || '';
  const githubHost = opts.githubHost?.trim() || '';
  const toolsets = Array.isArray(opts.toolsets)
    ? [...new Set(opts.toolsets.map((t) => String(t).trim()).filter(Boolean))]
    : [];

  if (opts.mode === 'remote') {
    const env: Record<string, string> = {};
    if (token) env.Authorization = `Bearer ${token}`;
    if (toolsets.length) env['X-MCP-Toolsets'] = toolsets.join(',');
    if (opts.readOnly) env['X-MCP-Readonly'] = 'true';
    if (opts.lockdown) env['X-MCP-Lockdown'] = 'true';
    if (githubHost) env.GITHUB_HOST = githubHost;
    return {
      type: 'sse',
      url: opts.url?.trim() || 'https://api.githubcopilot.com/mcp/',
      env
    };
  }

  const env: Record<string, string> = {};
  if (token) env.GITHUB_PERSONAL_ACCESS_TOKEN = token;
  if (githubHost) env.GITHUB_HOST = githubHost;

  const extraFlags: string[] = [];
  if (toolsets.length) extraFlags.push(`--toolsets=${toolsets.join(',')}`);
  if (opts.readOnly) extraFlags.push('--read-only');
  if (opts.lockdown) extraFlags.push('--lockdown-mode');

  if (opts.mode === 'docker') {
    const args = ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN'];
    if (githubHost) args.push('-e', 'GITHUB_HOST');
    args.push('ghcr.io/github/github-mcp-server', ...extraFlags);
    return {
      type: 'stdio',
      command: 'docker',
      args,
      env
    };
  }

  return {
    type: 'stdio',
    command: 'github-mcp-server',
    args: ['stdio', ...extraFlags],
    env
  };
}

export interface GitHubMcpInspection {
  isGitHub: boolean;
  mode?: 'remote' | 'docker' | 'binary';
  readOnly: boolean;
  toolsets: string[];
  hasToken: boolean;
  githubHost?: string;
}

function getEnvCaseInsensitive(env: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

export function inspectGitHubMcpServer(server: Record<string, any> | null | undefined): GitHubMcpInspection {
  if (!server || typeof server !== 'object') {
    return { isGitHub: false, readOnly: false, toolsets: [], hasToken: false };
  }
  const env = server.env && typeof server.env === 'object' && !Array.isArray(server.env) ? server.env : undefined;
  const args: string[] = Array.isArray(server.args)
    ? server.args.map(String)
    : typeof server.args === 'string'
      ? server.args.split(/\s+/).filter(Boolean)
      : [];
  const command = typeof server.command === 'string' ? server.command.trim() : '';
  const url = typeof server.url === 'string' ? server.url.trim() : '';
  const presetId = typeof server.presetId === 'string' ? server.presetId.trim().toLowerCase() : '';

  const isGitHub =
    presetId === 'github' ||
    /api\.githubcopilot\.com\/mcp/i.test(url) ||
    /github-mcp-server/i.test(command) ||
    args.some((a) => /github-mcp-server/i.test(a)) ||
    Boolean(getEnvCaseInsensitive(env, 'GITHUB_PERSONAL_ACCESS_TOKEN'));

  if (!isGitHub) {
    return { isGitHub: false, readOnly: false, toolsets: [], hasToken: false };
  }

  let mode: 'remote' | 'docker' | 'binary';
  if (server.type === 'sse' || (!command && url)) {
    mode = 'remote';
  } else if (/(^|\/)docker(\.exe)?$/i.test(command) || args.some((a) => /ghcr\.io\/github\/github-mcp-server/i.test(a))) {
    mode = 'docker';
  } else {
    mode = 'binary';
  }

  const readOnlyHeader = getEnvCaseInsensitive(env, 'X-MCP-Readonly') || getEnvCaseInsensitive(env, 'GITHUB_READ_ONLY');
  const readOnly =
    readOnlyHeader === 'true' ||
    readOnlyHeader === '1' ||
    args.some((a) => a === '--read-only' || a === '--read-only=true');

  let rawToolsets =
    getEnvCaseInsensitive(env, 'X-MCP-Toolsets') ||
    getEnvCaseInsensitive(env, 'GITHUB_TOOLSETS') ||
    '';
  if (!rawToolsets) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith('--toolsets=')) {
        rawToolsets = arg.slice('--toolsets='.length);
        break;
      }
      if (arg === '--toolsets' && i + 1 < args.length) {
        rawToolsets = args[i + 1];
        break;
      }
    }
  }
  const toolsets = rawToolsets
    ? [...new Set(rawToolsets.split(',').map((t) => t.trim()).filter(Boolean))]
    : [];

  const hasToken = Boolean(
    getEnvCaseInsensitive(env, 'GITHUB_PERSONAL_ACCESS_TOKEN') ||
      getEnvCaseInsensitive(env, 'GITHUB_TOKEN') ||
      getEnvCaseInsensitive(env, 'Authorization')
  );

  let githubHost = getEnvCaseInsensitive(env, 'GITHUB_HOST');
  if (!githubHost) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith('--gh-host=')) {
        githubHost = arg.slice('--gh-host='.length).trim();
        break;
      }
      if (arg === '--gh-host' && i + 1 < args.length) {
        githubHost = args[i + 1].trim();
        break;
      }
    }
  }

  return {
    isGitHub: true,
    mode,
    readOnly,
    toolsets,
    hasToken,
    ...(githubHost ? { githubHost } : {})
  };
}

export interface ParsedMcpServerDraft {
  name: string;
  type: 'sse' | 'stdio';
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  env?: Record<string, string>;
  presetId?: string;
}

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    out[k] = String(v);
  }
  return Object.keys(out).length ? out : undefined;
}

export function parseMcpConfigJson(jsonText: string): ParsedMcpServerDraft[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err: any) {
    throw Error(`Invalid MCP JSON: ${err?.message || String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('MCP JSON must be an object containing mcpServers or a map of server definitions');
  }
  const obj = parsed as Record<string, unknown>;
  const mapSource =
    obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : obj.servers && typeof obj.servers === 'object' && !Array.isArray(obj.servers)
        ? (obj.servers as Record<string, unknown>)
        : obj;

  const drafts: ParsedMcpServerDraft[] = [];
  for (const [name, rawEntry] of Object.entries(mapSource)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const rawUrl = typeof entry.url === 'string'
      ? entry.url.trim()
      : typeof entry.serverUrl === 'string'
        ? entry.serverUrl.trim()
        : '';
    const rawCommand = typeof entry.command === 'string' ? entry.command.trim() : '';
    const rawType = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
    const isRemote =
      rawType === 'sse' ||
      rawType === 'http' ||
      rawType === 'streamable-http' ||
      rawType === 'streamable_http' ||
      (Boolean(rawUrl) && !rawCommand);

    const envFromHeaders = normalizeStringRecord(entry.headers);
    const envFromEnv = normalizeStringRecord(entry.env);
    const mergedEnv =
      envFromHeaders || envFromEnv
        ? { ...(envFromEnv || {}), ...(envFromHeaders || {}) }
        : undefined;

    if (isRemote) {
      if (!rawUrl) continue;
      const draft: ParsedMcpServerDraft = {
        name: name.trim() || 'mcp-server',
        type: 'sse',
        url: rawUrl,
        ...(mergedEnv ? { env: mergedEnv } : {})
      };
      if (inspectGitHubMcpServer(draft).isGitHub) draft.presetId = 'github';
      drafts.push(draft);
    } else if (rawCommand) {
      const args = Array.isArray(entry.args)
        ? entry.args.map(String)
        : typeof entry.args === 'string'
          ? entry.args.split(/\s+/).filter(Boolean)
          : [];
      const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : undefined;
      const draft: ParsedMcpServerDraft = {
        name: name.trim() || 'mcp-server',
        type: 'stdio',
        command: rawCommand,
        args,
        ...(cwd ? { cwd } : {}),
        ...(mergedEnv ? { env: mergedEnv } : {})
      };
      if (inspectGitHubMcpServer(draft).isGitHub) draft.presetId = 'github';
      drafts.push(draft);
    }
  }

  if (!drafts.length) {
    throw Error('No valid MCP server definitions found in JSON');
  }
  return drafts;
}
