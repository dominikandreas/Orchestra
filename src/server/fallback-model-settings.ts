import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { THINKING_LEVELS } from '../shared/constants.js';
import {
  MAX_FALLBACK_MODELS,
  fallbackTupleKey,
  type FallbackModelEntry,
  type FallbackModelSettings
} from '../shared/fallback-models.js';
import { httpError } from './http-error.js';
import { isCliModel, isCliProvider, runtime, usable } from './providers.js';
import { admin, audit, get, put, transaction, type Row } from './store.js';

const SETTINGS_ID = 'fallbackModels';

export const fallbackModelEntrySchema = z.strictObject({
  connectionId: z.string().trim().min(1).max(200),
  model: z.string().trim().min(1).max(200),
  thinkingLevel: z.enum(THINKING_LEVELS).optional()
});

export const fallbackModelChainSchema = z
  .array(fallbackModelEntrySchema)
  .max(MAX_FALLBACK_MODELS, `At most ${MAX_FALLBACK_MODELS} fallback models may be configured`)
  .refine(
    (entries) => {
      const seen = new Set<string>();
      for (const entry of entries) {
        const key = fallbackTupleKey(entry);
        if (seen.has(key)) return false;
        seen.add(key);
      }
      return true;
    },
    { message: 'Duplicate fallback model entries (same connection and model) are not allowed' }
  );

export const fallbackModelSettingsInputSchema = z.strictObject({
  entries: fallbackModelChainSchema
});

export type ValidateFallbackOptions =
  | { scope: 'global' }
  | { scope: 'repo'; projectId: string };

/**
 * Validate every entry in a fallback chain against live connections, model availability,
 * CLI/Agy admin restrictions, and supported thinking effort levels.
 */
export async function validateFallbackChainEntries(
  entries: FallbackModelEntry[],
  actorUserId: string,
  options: ValidateFallbackOptions
): Promise<FallbackModelEntry[]> {
  const actor = get('users', actorUserId);
  if (!actor || actor.disabled) {
    throw httpError(403, 'Active user account required');
  }
  if (options.scope === 'global' && !admin(actor)) {
    throw httpError(403, 'Active administrator access required');
  }
  const normalized = fallbackModelChainSchema.parse(entries);
  const out: FallbackModelEntry[] = [];

  for (let i = 0; i < normalized.length; i++) {
    const entry = normalized[i];
    const conn =
      options.scope === 'global'
        ? (() => {
            const c = get('connections', entry.connectionId);
            if (!c || c.status !== 'connected' || (c.ownerId !== actor.id && !c.shared)) return undefined;
            return c;
          })()
        : usable(entry.connectionId, actor.id, options.projectId);

    if (!conn) {
      throw httpError(400, `Fallback entry ${i + 1}: connection "${entry.connectionId}" is unavailable`);
    }
    if (conn.provider === 'agy' && !admin(actor)) {
      throw httpError(400, `Fallback entry ${i + 1}: CLI providers require administrator access`);
    }

    let mr: Awaited<ReturnType<typeof runtime>>;
    try {
      mr = await runtime(conn.id);
    } catch {
      throw httpError(400, `Fallback entry ${i + 1}: connection "${entry.connectionId}" could not be loaded`);
    }

    if (isCliProvider(mr, conn.provider) && !admin(actor)) {
      throw httpError(400, `Fallback entry ${i + 1}: CLI providers require administrator access`);
    }

    const model = mr.getModel(conn.provider, entry.model);
    if (!model) {
      throw httpError(400, `Fallback entry ${i + 1}: model "${entry.model}" is unavailable on connection "${entry.connectionId}"`);
    }
    if (isCliModel(model) && !admin(actor)) {
      throw httpError(400, `Fallback entry ${i + 1}: CLI models require administrator access`);
    }

    if (entry.thinkingLevel && entry.thinkingLevel !== 'off') {
      const supported = getSupportedThinkingLevels(model);
      if (!supported.includes(entry.thinkingLevel)) {
        throw httpError(
          400,
          `Fallback entry ${i + 1}: thinking level "${entry.thinkingLevel}" is not supported by model "${entry.model}"`
        );
      }
    }

    out.push({
      connectionId: entry.connectionId,
      model: entry.model,
      ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {})
    });
  }

  return out;
}

export function getFallbackModelSettings(): FallbackModelSettings {
  const stored = get('system', SETTINGS_ID);
  const rawEntries = Array.isArray(stored?.entries) ? stored.entries : [];
  const entries: FallbackModelEntry[] = rawEntries
    .filter(
      (e: any): e is FallbackModelEntry =>
        Boolean(e && typeof e === 'object' && typeof e.connectionId === 'string' && typeof e.model === 'string')
    )
    .map((e: FallbackModelEntry) => ({
      connectionId: e.connectionId,
      model: e.model,
      ...(e.thinkingLevel ? { thinkingLevel: e.thinkingLevel } : {})
    }));
  return {
    entries,
    ...(typeof stored?.updatedAt === 'string' ? { updatedAt: stored.updatedAt } : {}),
    ...(typeof stored?.updatedBy === 'string' ? { updatedBy: stored.updatedBy } : {})
  };
}

export async function saveFallbackModelSettings(input: unknown, user: Row): Promise<FallbackModelSettings> {
  if (!user || user.disabled || !admin(user)) {
    throw httpError(403, 'Active administrator access required');
  }
  const parsed = fallbackModelSettingsInputSchema.parse(input ?? {});
  const entries = await validateFallbackChainEntries(parsed.entries, user.id, { scope: 'global' });
  const updatedAt = new Date().toISOString();

  return transaction(() => {
    put('system', { id: SETTINGS_ID, entries, updatedAt, updatedBy: user.id });
    audit(user.id, entries.length ? 'fallback-models.configure' : 'fallback-models.clear', SETTINGS_ID);
    return getFallbackModelSettings();
  });
}

/**
 * Resolve the effective ordered fallback chain for a repository.
 * - `Array.isArray(repo.fallbackModels)` (`[]` disables; non-empty overrides)
 * - `null` / `undefined` inherits the installation-wide default chain.
 */
export function resolveFallbackChain(repo: Row | undefined): FallbackModelEntry[] {
  if (Array.isArray(repo?.fallbackModels)) {
    return repo.fallbackModels;
  }
  return getFallbackModelSettings().entries;
}
