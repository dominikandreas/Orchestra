import { z } from 'zod';
import { THINKING_LEVELS } from './constants.js';

export const workerPresets = {
  capable: 'Most capable',
  balanced: 'Balanced',
  economical: 'Fast & economical'
} as const;
export const workerEfforts = [...THINKING_LEVELS, 'max'] as const;
export type WorkerEffort = typeof workerEfforts[number];
export type WorkerPair = { connectionId: string; model: string };
export type WorkerChoice = WorkerPair & { thinkingLevel?: WorkerEffort };
export type WorkerRole = 'planning' | 'implementation' | 'review' | 'verification' | 'command-only';
export type WorkerSettings = { mode: 'inherit' } | {
  mode: 'auto'; preset: keyof typeof workerPresets;
  pool: { kind: 'all' } | { kind: 'subset'; connectionIds: string[] };
  pins?: Partial<Record<'implementation' | 'review', WorkerPair>>;
};
export type WorkerConnection = {
  id: string; name: string; provider: string;
  models: { id: string; name: string; efforts: WorkerEffort[] }[];
};

export const unavailableWorkerDefault = 'Saved worker defaults are unavailable.';
const id = z.string().min(1).max(200);
const pair = z.strictObject({ connectionId: id, model: id });
export const workerChoiceSchema = pair.extend({ thinkingLevel: z.enum(workerEfforts).optional() });
export const settingsSchema = z.discriminatedUnion('mode', [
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
