import type { ThinkingLevel } from './constants.js';

export const MAX_FALLBACK_MODELS = 10;
export const MAX_FALLBACK_HOPS = 10;
export const MAX_FALLBACK_ATTEMPTS_HISTORY = 50;

export type FallbackErrorCode =
  | 'rate_limit'
  | 'quota_exceeded'
  | 'token_limit'
  | 'resource_exhausted';

export type FallbackPhase = 'prompt' | 'decision';

export interface FallbackModelEntry {
  connectionId: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
}

export interface FallbackModelSettings {
  entries: FallbackModelEntry[];
  updatedAt?: string;
  updatedBy?: string;
}

export interface FallbackModelAttempt {
  at: string;
  from: {
    connectionId: string;
    provider?: string;
    model: string;
    thinkingLevel?: ThinkingLevel;
  };
  to: {
    connectionId: string;
    provider?: string;
    model: string;
    thinkingLevel?: ThinkingLevel;
  };
  code: FallbackErrorCode;
  reason: string;
  phase: FallbackPhase;
}

/**
 * Deduplication key for fallback chains and runtime retry tracking.
 * Keyed on (connectionId, model) because rate limits, RPM/TPM, and quotas
 * are enforced per connection/account/model rather than reasoning effort.
 */
export function fallbackTupleKey(entry: { connectionId: string; model: string }): string {
  return JSON.stringify([entry.connectionId, entry.model]);
}

/** Describe the three-state per-repository fallback override semantics. */
export function describeFallbackMode(
  value: FallbackModelEntry[] | null | undefined
): 'inherit' | 'disabled' | 'override' {
  if (!Array.isArray(value)) return 'inherit';
  return value.length === 0 ? 'disabled' : 'override';
}
