import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { all, admin, canOperate, get, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
import { isCliModel, isCliProvider, runtime, usable } from './providers.js';
import { httpError } from './http-error.js';
import { workerEfforts, type WorkerChoice, type WorkerConnection, type WorkerEffort, type WorkerPair, type WorkerRole, type WorkerSettings } from '../shared/worker-models.js';

const id = z.string().min(1).max(200);
const pair = z.strictObject({ connectionId: id, model: id });
export const workerChoiceSchema = pair.extend({ thinkingLevel: z.enum(workerEfforts).optional() });
const settingsSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('inherit') }),
  z.strictObject({
    mode: z.literal('auto'), preset: z.enum(['capable', 'balanced', 'economical']),
    pool: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('all') }), z.strictObject({
      kind: z.literal('subset'), connectionIds: z.array(id).min(1).max(200)
        .refine(ids => new Set(ids).size === ids.length, 'Pool contains duplicate connections')
    })]),
    pins: z.strictObject({ implementation: pair.optional(), review: pair.optional() }).optional(),
  })
]);
const inherit = { mode: 'inherit' } as const;
export function workerSettings(sessionId: string): WorkerSettings {
  return get('workspaceSessions', sessionId)?.workerModels ?? inherit;
}

type Preset = Extract<WorkerSettings, { mode: 'auto' }>['preset'];
export type RoutingPlan = {
  version: 1; authorId: string; repoId: string; projectId: string;
  allowedConnectionIds: string[]; preset: Preset;
  pins: NonNullable<Extract<WorkerSettings, { mode: 'auto' }>['pins']>;
  choices: Record<string, WorkerChoice>;
};
export type RoutingContext = {
  plan: RoutingPlan; role: WorkerRole; choiceKey: string; implementationModel?: string;
};
export type WorkerRoute =
  | { state: 'command-only' | 'blocked'; reason: string }
  | { state: 'selected'; connectionId: string; provider: string; model: string; thinkingLevel: WorkerEffort; reason: string };

function projectAccess(user: Row | undefined, projectId: string): user is Row {
  return Boolean(user && !user.disabled && get('projects', projectId) && canOperate(user, projectId));
}

function availableConnection(c: Row, userId: string, projectIds: string[]) {
  const user = get('users', userId);
  return projectIds.some(p => projectAccess(user, p) && usable(c.id, userId, p));
}

// Same runtime and CLI guard as isolated workers, not the architect catalog.
// Local discovery only: a connection marked connected is not a network health guarantee.
export async function workerCatalog(userId: string, projectIds: string[], allowed?: readonly string[]): Promise<WorkerConnection[]> {
  const ids = allowed ? new Set(allowed) : undefined;
  const discovered = await Promise.all(all('connections').filter(c => (!ids || ids.has(c.id)) && availableConnection(c, userId, projectIds)).map(async c => {
    try {
      const r = await runtime(c.id);
      const user = get('users', userId);
      const allowsCli = Boolean(user && admin(user));
      const cli = isCliProvider(r, c.provider);
      const models = (cli ? !allowsCli : !r.hasConfiguredAuth(c.provider)) ? [] : r.getModels(c.provider)
        .filter(m => m.api !== 'pi-virtual' && (allowsCli || !isCliModel(m)))
        .map(m => ({ id: m.id, name: m.name, efforts: getSupportedThinkingLevels(m).filter(l => workerEfforts.includes(l)) }))
        .filter(m => m.efforts.length > 0);
      return { c, info: { id: c.id, name: c.name, provider: c.provider, models } satisfies WorkerConnection };
    } catch { return undefined; }
  }));
  // Recheck after the asynchronous reads. Don't use a catalog loaded for old configuration.
  return discovered.flatMap(entry => {
    if (!entry) return [];
    const { c, info } = entry;
    const now = get('connections', c.id);
    return now && now.updated === c.updated && now.provider === c.provider &&
      JSON.stringify(now.config) === JSON.stringify(c.config) && availableConnection(now, userId, projectIds) ? [info] : [];
  });
}

function settingsProjects(userId: string, projectId: string): string[] {
  const user = get('users', userId);
  if (projectId !== GLOBAL_WORKSPACE_PROJECT_ID) return projectAccess(user, projectId) ? [projectId] : [];
  return user && !user.disabled && admin(user) ? all('projects').filter(p => projectAccess(user, p.id)).map(p => p.id) : [];
}
export function settingsCatalog(userId: string, projectId: string) {
  return workerCatalog(userId, settingsProjects(userId, projectId));
}
function candidates(catalog: WorkerConnection[]) {
  return catalog.flatMap(c => c.models.filter(m => m.efforts.length > 0)
    .map(m => ({ connectionId: c.id, provider: c.provider, model: m.id, efforts: m.efforts })));
}
type Candidate = ReturnType<typeof candidates>[number];
function matches(c: WorkerPair, pair: WorkerPair) { return c.connectionId === pair.connectionId && c.model === pair.model; }

export async function validateWorkerSettings(input: unknown, userId: string, projectId: string): Promise<WorkerSettings> {
  const settings = settingsSchema.parse(input);
  if (settings.mode === 'inherit') return settings;
  const projects = settingsProjects(userId, projectId);
  const pool = settings.pool;
  const allowed = pool.kind === 'subset' ? pool.connectionIds : undefined;
  for (const id of allowed ?? []) {
    const c = get('connections', id);
    if (!c || !availableConnection(c, userId, projects)) throw httpError(400, `Pool connection ${id} is not available for worker jobs in this chat.`);
  }
  if (Object.keys(settings.pins ?? {}).length) {
    const eligible = candidates(await workerCatalog(userId, projects, allowed));
    for (const [role, pin] of Object.entries(settings.pins ?? {})) {
      if (!eligible.some(c => matches(c, pin))) throw httpError(400, `${role} pin must be a worker-eligible connection/model pair in the allowed pool.`);
    }
  }
  return settings;
}

export async function prepareRoutingPlan(sessionId: string, repo: Row, userId: string, rawChoices: Record<string, unknown> = {}): Promise<RoutingPlan | undefined> {
  const settings = workerSettings(sessionId);
  if (settings.mode === 'inherit') return undefined;
  if (!projectAccess(get('users', userId), repo.projectId)) throw httpError(403, 'Worker routing: target project access denied.');
  const allowedConnectionIds = (settings.pool.kind === 'subset' ? [...settings.pool.connectionIds] : all('connections')
    .filter(c => usable(c.id, userId, repo.projectId)).map(c => c.id)).sort();
  const choices: Record<string, WorkerChoice> = {};
  const entries = Object.entries(rawChoices).filter(([, choice]) => choice !== undefined);
  if (entries.length) {
    const eligible = candidates(await workerCatalog(userId, [repo.projectId], allowedConnectionIds));
    for (const [key, raw] of entries) {
      // Legacy stage overrides can be empty, or contain nulls for inherited fields.
      const normalized = key === 'job' || key === 'reviewAfter' || !raw || typeof raw !== 'object'
        ? raw : Object.fromEntries(Object.entries(raw).filter(([, value]) => value != null));
      if (normalized && typeof normalized === 'object' && !Object.keys(normalized).length && key !== 'job' && key !== 'reviewAfter') continue;
      const choice = workerChoiceSchema.safeParse(normalized);
      if (!choice.success) throw httpError(400, `${key}: specify both connectionId and model, with optional supported thinkingLevel.`);
      const match = eligible.find(c => matches(c, choice.data));
      if (!match) throw httpError(400, `${key}: connection/model pair is unavailable for workers in this project's allowed pool.`);
      if (choice.data.thinkingLevel && !match.efforts.includes(choice.data.thinkingLevel)) throw httpError(400, `${key}: thinkingLevel is not supported by this model.`);
      choices[key] = choice.data;
    }
  }
  return { version: 1, repoId: repo.id, projectId: repo.projectId, authorId: userId, allowedConnectionIds, preset: settings.preset, pins: settings.pins ?? {}, choices };
}

export function workerRole(kind: string, stage?: string, mode?: string): WorkerRole {
  if (stage === 'design' || stage === 'research') return 'planning';
  if (kind === 'test') return mode === 'adaptive' ? 'verification' : 'command-only';
  return kind === 'review' ? 'review' : 'implementation';
}

// Conservative, versioned heuristics. Unknown/custom models remain usable, but
// are neither assumed to be light nor counted as known family diversity.
function profile(model: string) {
  const id = model.toLowerCase();
  const family = /^(?:anthropic\/)?claude[-.]/.test(id) ? 'claude'
    : /^(?:google\/)?gemini[-.]/.test(id) ? 'gemini'
    : /^(?:openai\/)?(?:gpt[-.]|o[134](?:-|$))/.test(id) ? 'openai'
    : /^(?:deepseek[/-])/.test(id) ? 'deepseek'
    : /^(?:meta\/)?(?:muse[-.]|llama[-.])/.test(id) ? 'meta'
    : /^(?:qwen\/)?qwen[\d.-]/.test(id) ? 'qwen' : undefined;
  const tier = !family ? 1 : /(?:^|[-.])(flash|mini|nano|haiku|lite)(?:[-.]|$)/.test(id) ? 0
    : /(?:^|[-.])(opus|pro|codex|contributor)(?:[-.]|$)/.test(id) ? 2 : 1;
  return { family, tier };
}
const order = (a: Candidate, b: Candidate) => {
  for (const key of ['provider', 'model', 'connectionId'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return 0;
};
const blocked = (reason: string): WorkerRoute => ({ state: 'blocked', reason });
export function selectWorkerRoute(context: RoutingContext, catalog: WorkerConnection[]): WorkerRoute {
  const { plan, role, choiceKey, implementationModel } = context;
  if (role === 'command-only') return { state: 'command-only', reason: 'Command-only verification; no model is used.' };
  const eligible = candidates(catalog).filter(c => plan.allowedConnectionIds.includes(c.connectionId));
  const pin = role === 'implementation' || role === 'review' ? plan.pins[role] : undefined;
  const choice = plan.choices[choiceKey];
  const pinned = pin && eligible.find(c => matches(c, pin));
  if (pin && !pinned) return blocked(`The saved ${role} pin (${pin.connectionId} / ${pin.model}) is unavailable. Restore access or start a new run with a different pin.`);
  const explicit = choice && eligible.find(c => matches(c, choice) && (!choice.thinkingLevel || c.efforts.includes(choice.thinkingLevel)));
  const implementationFamily = implementationModel && profile(implementationModel).family;
  const diverse = (c: Candidate) => Boolean(role === 'review' && implementationFamily && profile(c.model).family && profile(c.model).family !== implementationFamily && profile(c.model).tier > 0);
  const tierPreference = (c: Candidate) => {
    const { tier } = profile(c.model);
    if (role === 'verification') return -tier;
    if (plan.preset === 'capable') return tier;
    if (plan.preset === 'economical') return -tier;
    return tier === 1 ? 2 : tier === 2 ? 1 : 0;
  };
  const selected = pinned || explicit || eligible.sort((a, b) => Number(diverse(b)) - Number(diverse(a)) || tierPreference(b) - tierPreference(a) || order(a, b))[0];
  if (!selected) return blocked(`No eligible ${role} model remains in the saved connection pool. Restore an allowed connection or start a new run with updated Worker models settings.`);
  const target: WorkerEffort = role === 'verification' ? (plan.preset === 'economical' ? 'minimal' : 'low')
    : plan.preset === 'capable' ? 'high' : plan.preset === 'economical' ? 'low' : 'medium';
  const effort = explicit && matches(selected, explicit) ? choice.thinkingLevel : undefined;
  const thinkingLevel = effort ?? workerEfforts.slice(0, workerEfforts.indexOf(target) + 1).findLast(l => selected.efforts.includes(l)) ?? selected.efforts[0]!;
  const reason = pinned ? `Saved ${role} pin` : explicit ? 'Architect choice' :
    `${choice ? 'Architect choice unavailable; ' : ''}${role} default (${plan.preset})${diverse(selected) ? '; different model family' : role === 'review' && implementationFamily ? '; no suitable known cross-family candidate' : ''}`;
  return { state: 'selected', connectionId: selected.connectionId, provider: selected.provider, model: selected.model, thinkingLevel, reason };
}

export async function resolveWorkerRoute(job: Row, context: RoutingContext): Promise<WorkerRoute> {
  const { plan } = context;
  const accessOk = () => plan.version === 1 && job.repoId === plan.repoId && job.authorId === plan.authorId && job.projectId === plan.projectId &&
    get('repos', plan.repoId)?.projectId === plan.projectId && projectAccess(get('users', plan.authorId), plan.projectId);
  const denied = 'Saved worker plan or job owner project access is unavailable. Restore access or start a new run.';
  if (!accessOk()) return blocked(denied);
  const catalog = context.role === 'command-only' ? [] : await workerCatalog(plan.authorId, [plan.projectId], plan.allowedConnectionIds);
  if (!accessOk()) return blocked(denied);
  const route = selectWorkerRoute(context, catalog);
  const last = job.workerRoute;
  if (route.state !== 'selected' || last?.state !== 'selected') return route;
  // Retain a dispatched selection while it is still eligible. Retry may see
  // temporarily restored models, but must not silently swap a valid tuple.
  const pin = context.role === 'implementation' || context.role === 'review' ? plan.pins[context.role] : undefined;
  const available = (!pin || matches(last, pin)) && candidates(catalog).some(c =>
    matches(c, last) && c.provider === last.provider && c.efforts.includes(last.thinkingLevel));
  return available ? last : { ...route, reason: 'Previous selection unavailable; ' + route.reason };
}

export function rejectWorkerOverrides(job: Row, overrides: { connectionId?: string; model?: string; thinkingLevel?: string }) {
  if (job.workerRouting && (overrides.connectionId !== undefined || overrides.model !== undefined || overrides.thinkingLevel !== undefined)) {
    throw httpError(400, 'Worker models are controlled by this run’s saved Auto policy. Resume without model overrides, or start a new run with updated settings.');
  }
}
