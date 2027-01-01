import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { OAuthCredential } from '@earendil-works/pi-ai';
import type { ConnectionUsageSnapshot as Snapshot, ProviderUsageBucket } from '../shared/provider-usage.js';
import { credentialStore, usable } from './providers.js';
import { activity } from './provider-activity.js';
import { admin, all, canProject, get, redact, type Row } from './store.js';
import { httpError } from './http-error.js';

const timeout = 10000;
const supported = ['agy', 'openai-codex', 'openai'];
const text = (value: unknown) => typeof value === 'string' ? value : undefined;
const clamp = (n: number) => Math.min(1, Math.max(0, n));

async function runAgy() {
  const { stdout } = await promisify(execFile)('agy', ['usage', '--json'], {
    timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8'
  });
  return stdout;
}

export function parseAgy(stdout: string): ProviderUsageBucket[] {
  const result = JSON.parse(stdout);
  const groups = result.command?.data?.groups;
  if (result.status !== 'SUCCESS' || !Array.isArray(groups)) throw Error('Invalid usage response');
  const buckets: ProviderUsageBucket[] = [];
  for (const item of groups) {
    const group = item.name.replace(/\s+models$/i, '');
    const order = (b: any) => b.window === '5h' ? 0 : 1;
    for (const b of item.buckets.sort((a: any, b: any) => order(a) - order(b))) {
      const window = text(b.window);
      const used = Number.isFinite(b.remaining_fraction) ? Math.round((1 - clamp(b.remaining_fraction)) * 100) : null;
      buckets.push({
        id: text(b.id) || `${group}-${window}`, group, window,
        label: `${group} · ${window === 'weekly' ? 'Weekly' : window || text(b.name) || 'Limit'}`,
        usedPercent: used, remainingPercent: used === null ? null : 100 - used,
        resetAt: text(b.reset_time), description: text(b.description), limitReached: b.remaining_fraction === 0
      });
    }
  }
  if (!buckets.length) throw Error('Missing limits');
  return buckets;
}

function parseWham(data: any): Partial<Snapshot> {
  const buckets: ProviderUsageBucket[] = [];
  function add(rate: any, prefix: string, group?: string) {
    for (const [key, label] of [['primary_window', '5-hour'], ['secondary_window', 'Weekly']]) {
      const w = rate?.[key];
      if (!w) continue;
      const used = Number.isFinite(w.used_percent) ? Math.round(clamp(w.used_percent / 100) * 100) : null;
      buckets.push({
        id: `${prefix}-${key}`, group, window: label, label: group ? `${group} · ${label}` : label,
        usedPercent: used, remainingPercent: used === null ? null : 100 - used,
        resetAt: Number.isFinite(w.reset_at) ? new Date(w.reset_at * 1000).toISOString() : text(w.reset_at),
        resetAfterSeconds: Number.isFinite(w.reset_after_seconds) ? w.reset_after_seconds : null,
        limitReached: rate.limit_reached === true || used === 100
      });
    }
  }
  add(data.rate_limit, 'codex');
  for (const extra of data.additional_rate_limits ?? []) {
    const name = text(extra.limit_name) || text(extra.metered_feature) || 'Additional';
    add(extra.rate_limit, name, name);
  }
  const credits = data.credits;
  if (!buckets.length && !credits) throw Error('Missing limits');
  return {
    status: 'ok', source: 'codex_wham', buckets, planType: text(data.plan_type), accountLabel: text(data.email),
    credits: credits ? {
      hasCredits: credits.has_credits === true, unlimited: credits.unlimited === true,
      balance: Number.isFinite(credits.balance) ? credits.balance : text(credits.balance) ?? null,
      overageLimitReached: credits.overage_limit_reached === true
    } : null
  };
}

function accountId(credential: OAuthCredential) {
  try {
    const payload = JSON.parse(Buffer.from(credential.access.split('.')[1], 'base64url').toString());
    return text(payload['https://api.openai.com/auth']?.chatgpt_account_id);
  } catch { return undefined; }
}

async function refreshOAuth(provider: string, credential: OAuthCredential, connectionId: string) {
  // Use built-in pi-ai OAuth only, without host model config or extension overrides.
  const models = await ModelRuntime.create({ credentials: credentialStore(connectionId), modelsPath: null, refreshOnCreate: false });
  const oauth = models.getProviders().find(p => p.id === provider)?.auth.oauth;
  if (!oauth) throw Error('OAuth unavailable');
  return oauth.refresh(credential, AbortSignal.timeout(timeout));
}

interface Dependencies {
  cli?: typeof runAgy;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  refreshOAuth?: typeof refreshOAuth;
  now?: () => number;
}

export function createProviderUsage(deps: Dependencies = {}) {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { until: number; version: string; snapshot: Snapshot }>();
  const pending = new Map<string, Promise<Snapshot>>();

  async function load(c: Row): Promise<Snapshot> {
    const direct = c.provider === 'openai';
    const base: Snapshot = {
      connectionId: c.id, connectionName: c.name, provider: c.provider,
      displayName: c.provider === 'agy' ? 'Agy CLI' : direct ? 'OpenAI' : c.provider === 'openai-codex' ? 'OpenAI Codex' : c.provider,
      fetchedAt: new Date(now()).toISOString(), status: 'unsupported', source: 'none', buckets: []
    };
    if (!supported.includes(c.provider)) return base;
    try {
      if (c.provider === 'agy') {
        base.authKind = 'cli';
        return { ...base, status: 'ok', source: 'agy_cli', buckets: parseAgy(await (deps.cli ?? runAgy)()) };
      }
      if (direct) {
        base.activity = activity(c.id, now());
        base.status = 'partial';
        base.source = 'orchestra_activity';
        base.note = 'Recorded Orchestra activity only. Connect OpenAI Codex for live 5-hour and weekly ChatGPT quotas.';
      }
      const store = credentialStore(c.id);
      let cred = await store.read(c.provider);
      base.authKind = cred?.type === 'oauth' ? direct ? 'oauth_chatgpt' : 'oauth_codex' : cred?.type ?? 'unknown';
      if (direct) base.externalUsageUrl = cred?.type === 'oauth' ? 'https://chatgpt.com/settings/usage' : 'https://platform.openai.com/usage';
      if (cred?.type === 'oauth' && cred.expires <= now()) {
        cred = await store.modify(c.provider, async current => {
          if (current?.type !== 'oauth' || current.expires > now()) return undefined;
          const before = get('connections', c.id);
          const next = await (deps.refreshOAuth ?? refreshOAuth)(c.provider, current, c.id);
          if (!before || get('connections', c.id)?.updated !== before.updated) throw Error('Connection changed');
          return next;
        });
        c.updated = get('connections', c.id)?.updated ?? c.updated;
      }
      if (cred?.type !== 'oauth' || !cred.access) {
        if (direct) return base;
        throw Error('Missing OAuth');
      }
      const account = (!direct && text(cred.accountId)) || accountId(cred);
      if (direct && !account) return base;
      const response = await (deps.fetch ?? fetch)('https://chatgpt.com/backend-api/wham/usage', {
        method: 'GET', signal: AbortSignal.timeout(timeout), redirect: 'error',
        headers: { Authorization: `Bearer ${cred.access}`, ...(account ? { 'ChatGPT-Account-Id': account } : {}) }
      });
      if (direct && [401, 403].includes(response.status)) return base;
      if (!response.ok) throw Error('Usage unavailable');
      return { ...base, ...parseWham(await response.json()), note: direct ? 'View full ChatGPT plan quotas in usage settings.' : undefined };
    } catch {
      // Never forward CLI stderr, refresh exceptions or network response bodies.
      if (direct && base.activity) return base;
      return { ...base, status: 'error', error: redact(`Unable to load ${base.displayName} usage. Check the connection and retry.`) };
    }
  }

  function snapshot(c: Row, refresh: boolean) {
    const existing = pending.get(c.id);
    if (existing) return existing;
    const hit = cache.get(c.id);
    if (!refresh && hit && hit.until > now() && hit.version === c.updated) return hit.snapshot;
    const request = load(c).then(snapshot => {
      cache.set(c.id, { snapshot, until: now() + 60000, version: c.updated });
      return snapshot;
    }).finally(() => pending.delete(c.id));
    pending.set(c.id, request);
    return request;
  }

  return async (user: Row, { projectId, connectionId, refresh }: { projectId?: string; connectionId?: string; refresh?: boolean } = {}): Promise<Snapshot[]> => {
    if (user.disabled || (projectId !== undefined && !canProject(user, projectId))) throw httpError(403, 'Project access denied');
    for (const [id, entry] of cache) if (entry.until <= now()) cache.delete(id);
    const visible = all('connections').filter(c => {
      if (connectionId !== undefined ? c.id !== connectionId : !supported.includes(c.provider)) return false;
      if (c.status !== 'connected' || (c.provider === 'agy' && !admin(user))) return false;
      if (projectId !== undefined) return !!usable(c.id, user.id, projectId);
      return c.ownerId === user.id || (c.shared && (admin(user) || c.projects?.some((p: string) => canProject(user, p))));
    });
    return Promise.all(visible.map(async c => {
      const result = { ...await snapshot(c, !!refresh) };
      // Apply after both cache hits and in-flight sharing, never on the cached object.
      if (c.ownerId !== user.id) delete result.accountLabel;
      return redact(result);
    }));
  };
}
