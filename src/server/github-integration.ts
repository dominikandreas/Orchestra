import { inspectGitHubMcpServer } from '../shared/mcp-catalog.js';
import { all, redact, type Row } from './store.js';

export interface GitHubCredentials {
  token: string;
  apiBaseUrl: string;
  gitHost: string;
}

export interface GitHubIdentity {
  ok: true;
  login: string;
  name: string;
  htmlUrl: string;
  scopes: string[];
  rateLimitRemaining?: number;
}

export interface GitHubVerificationFailure {
  ok: false;
  error: string;
}

export type GitHubVerificationResult = GitHubIdentity | GitHubVerificationFailure;

export interface GitHubRepositorySummary {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  htmlUrl: string;
  cloneUrl: string;
  sshUrl: string;
  defaultBranch: string;
  description: string;
  language: string | null;
  updatedAt: string;
  archived: boolean;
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

function normalizeHost(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (!trimmed) return 'github.com';
  try {
    const url = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return url.hostname.toLowerCase();
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase() || 'github.com';
  }
}

export function extractGitHubCredentialsFromServer(server: Row | Record<string, any> | null | undefined): GitHubCredentials | null {
  if (!server || typeof server !== 'object') return null;
  const env = server.env && typeof server.env === 'object' && !Array.isArray(server.env) ? server.env : undefined;
  if (!env) return null;

  const inspection = inspectGitHubMcpServer(server);
  const explicitPat =
    getEnvCaseInsensitive(env, 'GITHUB_PERSONAL_ACCESS_TOKEN') ||
    getEnvCaseInsensitive(env, 'GITHUB_TOKEN');
  if (!inspection.isGitHub && !explicitPat) return null;

  let token = explicitPat;
  if (!token) {
    const authHeader = getEnvCaseInsensitive(env, 'Authorization');
    if (authHeader) {
      const match = /^(?:Bearer|token)\s+(\S+)$/i.exec(authHeader);
      if (match?.[1]) token = match[1];
    }
  }
  if (!token) return null;

  const rawApiUrl = getEnvCaseInsensitive(env, 'GITHUB_API_URL');
  const rawHost = getEnvCaseInsensitive(env, 'GITHUB_HOST') || inspection.githubHost;

  let gitHost = 'github.com';
  let apiBaseUrl = 'https://api.github.com';

  if (rawHost) {
    gitHost = normalizeHost(rawHost);
    if (gitHost !== 'github.com') {
      apiBaseUrl = `https://${gitHost}/api/v3`;
    }
  }

  if (rawApiUrl) {
    apiBaseUrl = rawApiUrl.replace(/\/+$/, '');
    if (!rawHost) {
      try {
        const parsed = new URL(apiBaseUrl);
        if (parsed.hostname.toLowerCase() !== 'api.github.com') {
          gitHost = parsed.hostname.toLowerCase();
        }
      } catch {}
    }
  }

  return { token, apiBaseUrl, gitHost };
}

export function resolveScopedGitHubServer(projectId?: string, mcpServerId?: string): Row | undefined {
  const servers = all('mcpServers').filter((s) => s.enabled);
  const isScopedGlobal = (s: Row) =>
    !s.projectId &&
    (!projectId || projectId === '__global__' || !(Array.isArray(s.excludedProjectIds) && s.excludedProjectIds.includes(projectId)));

  if (mcpServerId) {
    const found = servers.find((s) => s.id === mcpServerId);
    if (!found) return undefined;
    if (projectId && projectId !== '__global__') {
      if (found.projectId && found.projectId !== projectId) return undefined;
      if (!found.projectId && !isScopedGlobal(found)) return undefined;
    } else if (found.projectId) {
      return undefined;
    }
    return extractGitHubCredentialsFromServer(found) ? found : undefined;
  }

  const githubServers = servers.filter((s) => inspectGitHubMcpServer(s).isGitHub && extractGitHubCredentialsFromServer(s));
  if (projectId && projectId !== '__global__') {
    const projectScoped = githubServers.find((s) => s.projectId === projectId);
    if (projectScoped) return projectScoped;
    return githubServers.find((s) => isScopedGlobal(s));
  }
  return githubServers.find((s) => !s.projectId);
}

export async function verifyGitHubToken(
  token: string,
  apiBaseUrl = 'https://api.github.com',
  fetchImpl: typeof fetch = fetch
): Promise<GitHubVerificationResult> {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10000);
  try {
    const res = await fetchImpl(`${base}/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Orchestra-MCP',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      signal: ac.signal
    });
    if (!res.ok) {
      let detail = `GitHub API returned HTTP ${res.status}`;
      try {
        const body = (await res.json()) as any;
        if (body?.message) detail = `${detail}: ${body.message}`;
      } catch {}
      return { ok: false, error: String(redact(detail)) };
    }
    const data = (await res.json()) as any;
    const rawScopes = res.headers.get('x-oauth-scopes') || '';
    const scopes = rawScopes
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const rawRemaining = res.headers.get('x-ratelimit-remaining');
    const parsedRemaining = rawRemaining !== null && rawRemaining !== '' ? Number(rawRemaining) : undefined;
    const rateLimitRemaining = Number.isFinite(parsedRemaining) ? parsedRemaining : undefined;
    return {
      ok: true,
      login: String(data?.login || ''),
      name: String(data?.name || data?.login || ''),
      htmlUrl: String(data?.html_url || ''),
      scopes,
      ...(rateLimitRemaining !== undefined ? { rateLimitRemaining } : {})
    };
  } catch (err: any) {
    const msg = err?.name === 'AbortError' ? 'GitHub API request timed out' : err?.message || String(err);
    return { ok: false, error: String(redact(msg)) };
  } finally {
    clearTimeout(timer);
  }
}

export async function listGitHubRepositories(
  opts: { token: string; apiBaseUrl?: string; query?: string; page?: number; perPage?: number },
  fetchImpl: typeof fetch = fetch
): Promise<GitHubRepositorySummary[]> {
  const base = (opts.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
  const perPage = Math.max(1, Math.min(100, Math.floor(opts.perPage || 50)));
  const page = Math.max(1, Math.floor(opts.page || 1));
  const url = `${base}/user/repos?sort=updated&direction=desc&affiliation=owner,collaborator,organization_member&per_page=${perPage}&page=${page}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10000);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${opts.token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Orchestra-MCP',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      signal: ac.signal
    });
    if (!res.ok) {
      let detail = `GitHub API returned HTTP ${res.status}`;
      try {
        const body = (await res.json()) as any;
        if (body?.message) detail = `${detail}: ${body.message}`;
      } catch {}
      throw Error(String(redact(detail)));
    }
    const items = (await res.json()) as any[];
    const mapped: GitHubRepositorySummary[] = (Array.isArray(items) ? items : []).map((r) => ({
      id: Number(r.id),
      name: String(r.name || ''),
      fullName: String(r.full_name || r.name || ''),
      owner: String(r.owner?.login || ''),
      private: Boolean(r.private),
      htmlUrl: String(r.html_url || ''),
      cloneUrl: String(r.clone_url || ''),
      sshUrl: String(r.ssh_url || ''),
      defaultBranch: String(r.default_branch || 'main'),
      description: String(r.description || ''),
      language: typeof r.language === 'string' ? r.language : null,
      updatedAt: String(r.updated_at || ''),
      archived: Boolean(r.archived)
    }));

    const q = opts.query?.trim().toLowerCase();
    if (!q) return mapped;
    return mapped.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.fullName.toLowerCase().includes(q) ||
        r.owner.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q)
    );
  } catch (err: any) {
    const msg = err?.name === 'AbortError' ? 'GitHub API request timed out' : err?.message || String(err);
    throw Error(String(redact(msg)));
  } finally {
    clearTimeout(timer);
  }
}

export function resolveGitExtraEnvForRemote(remoteUrl: string, projectId?: string): Record<string, string> | undefined {
  if (typeof remoteUrl !== 'string' || !/^https:\/\//i.test(remoteUrl.trim())) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  const server = resolveScopedGitHubServer(projectId);
  if (!server) return undefined;
  const creds = extractGitHubCredentialsFromServer(server);
  if (!creds) return undefined;
  if (parsed.hostname.toLowerCase() !== creds.gitHost.toLowerCase()) return undefined;
  const basic = Buffer.from(`x-access-token:${creds.token}`, 'utf8').toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.https://${creds.gitHost}/.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`
  };
}
