import type { FallbackErrorCode, FallbackPhase } from '../shared/fallback-models.js';

export type WorkerFailureSource =
  | 'provider'
  | 'provider_decision'
  | 'aborted'
  | 'auth'
  | 'route'
  | 'model'
  | 'sandbox'
  | 'mcp'
  | 'tool'
  | 'unknown';

export interface WorkerFailureDetail {
  source: WorkerFailureSource;
  phase: 'startup' | 'prompt' | 'decision' | 'finalize';
  message: string;
  stopReason?: string;
  statusCode?: number;
  errorCode?: string;
  fromProvider: boolean;
}

/** Symbol attached to errors originating inside tools/sandbox/MCP boundaries so they fail closed. */
export const NON_PROVIDER_ERROR = Symbol('orchestra.nonProviderError');

export function markNonProviderError<T extends Error>(err: T): T {
  Object.defineProperty(err, NON_PROVIDER_ERROR, { value: true, enumerable: false, configurable: true });
  return err;
}

export function isNonProviderError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as Record<symbol, unknown>)[NON_PROVIDER_ERROR]);
}

export class WorkerClassifiedError extends Error {
  readonly detail: WorkerFailureDetail;

  constructor(message: string, detail: WorkerFailureDetail) {
    super(message);
    this.name = 'WorkerClassifiedError';
    this.detail = detail;
  }
}

export interface ProviderErrorMetadata {
  statusCode?: number;
  errorCode?: string;
  message: string;
}

/** Best-effort extraction of structured HTTP status and provider error code from a Pi assistant message. */
export function extractProviderErrorMetadata(msg: any, fallbackMessage: string): ProviderErrorMetadata {
  const errObj = msg?.error && typeof msg.error === 'object' ? msg.error : undefined;
  const rawStatus = msg?.statusCode ?? msg?.status ?? errObj?.statusCode ?? errObj?.status;
  const statusCode =
    typeof rawStatus === 'number' && Number.isFinite(rawStatus)
      ? rawStatus
      : typeof rawStatus === 'string' && /^\d{3}$/.test(rawStatus)
        ? Number(rawStatus)
        : undefined;
  const rawCode = msg?.errorCode ?? msg?.code ?? errObj?.code ?? errObj?.type ?? errObj?.status;
  const errorCode =
    typeof rawCode === 'string' && rawCode.trim() && !/^\d{3}$/.test(rawCode.trim())
      ? rawCode.trim().slice(0, 120)
      : undefined;
  const message =
    (typeof msg?.errorMessage === 'string' && msg.errorMessage.trim()) ||
    (typeof errObj?.message === 'string' && errObj.message.trim()) ||
    fallbackMessage;
  return {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    message
  };
}

export type FallbackClassification =
  | { eligible: true; code: FallbackErrorCode; reason: string; phase: FallbackPhase }
  | { eligible: false };

const AUTH_ERROR_CODES = /invalid_api_key|authentication|unauthorized|forbidden|permission_denied|access_denied|token_expired|revoked/i;
const AUTH_MESSAGES = /\b(unauthorized|forbidden|invalid api key|authentication failed|access revoked|permission denied|account disabled|invalid_api_key|bad credentials)\b/i;
const CONTEXT_ERROR_CODES = /context_length_exceeded|prompt_too_long|max_tokens_exceeded|context_window_exceeded/i;
const CONTEXT_MESSAGES = /context[ _-]?(?:length|window)|prompt is too long|input token count exceeds|maximum input tokens|exceeds (?:the )?(?:max(?:imum)? )?(?:context|token) (?:length|window)|too many tokens in (?:the )?prompt|prompt exceeds/i;
const OVERLOAD_ERROR_CODES = /^(?:overloaded_error|overloaded|server_error|service_unavailable|internal_error|bad_gateway|gateway_timeout)$/i;
const CANCELLATION_MESSAGES = /\b(cancelled|canceled|aborted)\b/i;
const EXPLICIT_LIMIT_CODES = /^(?:insufficient_quota|quota_exceeded|billing_hard_limit_reached|rate_limit_exceeded|rate_limit_error|rate_limit|resource_exhausted|too_many_requests|tokens_per_minute|tokens_per_day|token_limit_exceeded|requests_per_minute|requests_per_day|throttling|throttlingexception)$/i;

const QUOTA_CODES = /^(?:insufficient_quota|quota_exceeded|billing_hard_limit_reached)$/i;
const QUOTA_MESSAGES = /insufficient_quota|exceeded your current quota|quota exceeded|out of quota|billing hard limit|credit balance is too low|usage limit reached/i;
const RESOURCE_EXHAUSTED_CODES = /^resource_exhausted$/i;
const RESOURCE_EXHAUSTED_MESSAGES = /resource(?:[_ ]| has been )exhausted/i;
const TOKEN_LIMIT_CODES = /^(?:tokens_per_minute|tokens_per_day|token_limit_exceeded)$/i;
const TOKEN_LIMIT_MESSAGES = /\b(?:TPM|TPD)\b|tokens? per (?:minute|day)|token (?:rate )?limit(?: exceeded)?/i;
const RATE_LIMIT_CODES = /^(?:rate_limit_exceeded|rate_limit_error|rate_limit|too_many_requests|requests_per_minute|requests_per_day|throttling|throttlingexception)$/i;
const RATE_LIMIT_MESSAGES = /\b(?:http|status(?:\s+code)?)\s*[:=]?\s*429\b|\b429\s+(?:status(?:\s+code)?|too many requests)\b|too many requests|rate[ _-]?limit|\b(?:RPM|RPD)\b|requests? per (?:minute|day)/i;

function shortenReason(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 300 ? `${clean.slice(0, 297)}...` : clean;
}

/**
 * Pure, fail-closed classifier determining whether a worker failure qualifies for
 * automatic fallback model continuation.
 *
 * Non-provider failures (tool, sandbox, MCP, auth, routing, model loading, aborted,
 * unknown, or missing detail) are ALWAYS rejected even if their text mentions 429/quota.
 */
export function classifyFallbackError(
  detail: WorkerFailureDetail | undefined
): FallbackClassification {
  if (!detail || !detail.fromProvider) return { eligible: false };
  if (detail.stopReason === 'aborted') return { eligible: false };
  if (detail.source !== 'provider' && detail.source !== 'provider_decision') {
    return { eligible: false };
  }

  const phase: FallbackPhase = detail.source === 'provider_decision' ? 'decision' : 'prompt';
  const msg = String(detail.message || '');
  const code = String(detail.errorCode || '');
  const status = detail.statusCode;

  // Explicit exclusions evaluated BEFORE limit triggers.
  if (status === 401 || status === 403) return { eligible: false };
  if (code && AUTH_ERROR_CODES.test(code)) return { eligible: false };
  if (AUTH_MESSAGES.test(msg)) return { eligible: false };

  if (code && CONTEXT_ERROR_CODES.test(code)) return { eligible: false };
  if (CONTEXT_MESSAGES.test(msg)) return { eligible: false };

  if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return { eligible: false };
  }
  if (code && OVERLOAD_ERROR_CODES.test(code)) return { eligible: false };
  if (/\b(?:http|status(?:\s+code)?)\s*[:=]?\s*529\b|\boverloaded_error\b/i.test(msg)) {
    return { eligible: false };
  }

  if ((status === 400 || status === 404 || status === 422) && (!code || !EXPLICIT_LIMIT_CODES.test(code))) {
    return { eligible: false };
  }

  if (CANCELLATION_MESSAGES.test(msg)) return { eligible: false };

  const reason = shortenReason(msg || code || (status ? `HTTP ${status}` : 'Provider limit error'));

  // 1. Quota / billing / usage exhaustion
  if ((code && QUOTA_CODES.test(code)) || QUOTA_MESSAGES.test(msg)) {
    return { eligible: true, code: 'quota_exceeded', reason, phase };
  }
  if ((code && RESOURCE_EXHAUSTED_CODES.test(code)) || RESOURCE_EXHAUSTED_MESSAGES.test(msg)) {
    return { eligible: true, code: 'resource_exhausted', reason, phase };
  }

  // 2. Token throughput limits (TPM / TPD)
  if ((code && TOKEN_LIMIT_CODES.test(code)) || TOKEN_LIMIT_MESSAGES.test(msg)) {
    return { eligible: true, code: 'token_limit', reason, phase };
  }

  // 3. Rate limits (HTTP 429, RPM / RPD, throttling)
  if (status === 429 || (code && RATE_LIMIT_CODES.test(code)) || RATE_LIMIT_MESSAGES.test(msg)) {
    return { eligible: true, code: 'rate_limit', reason, phase };
  }

  return { eligible: false };
}
