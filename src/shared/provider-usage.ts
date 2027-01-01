export interface ProviderUsageBucket {
  id: string;
  label: string;
  group?: string;
  window?: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetAt?: string | null;
  resetAfterSeconds?: number | null;
  description?: string;
  limitReached?: boolean;
}

export interface ProviderUsageCredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance: number | string | null;
  overageLimitReached?: boolean;
}

export interface ProviderUsageActivity {
  window5hTokens: number;
  window5hTurns: number;
  window7dTokens: number;
  window7dTurns: number;
}

export interface ConnectionUsageSnapshot {
  connectionId: string;
  connectionName: string;
  provider: string;
  displayName: string;
  status: 'ok' | 'partial' | 'unsupported' | 'error';
  source: 'agy_cli' | 'codex_wham' | 'orchestra_activity' | 'none';
  planType?: string | null;
  authKind?: 'cli' | 'oauth_codex' | 'oauth_chatgpt' | 'api_key' | 'unknown';
  accountLabel?: string | null;
  buckets: ProviderUsageBucket[];
  credits?: ProviderUsageCredits | null;
  activity?: ProviderUsageActivity | null;
  externalUsageUrl?: string | null;
  note?: string | null;
  error?: string | null;
  fetchedAt: string;
  stale?: boolean;
}
