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
