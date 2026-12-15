import { all, collectSecrets, redact, redactText } from './store.js';

type Row = Record<string, any>;
export type PipelineSummary = { status: string; stage?: string; reason?: string };

export const PIPELINE_SUMMARY_REASON_LIMIT = 160;
const ATTENTION_PIPELINE_STATUSES = new Set(['paused', 'blocked']);
const STAGE_RE = /^[a-z][a-z_-]{0,31}$/;

/** Redact first (so a secret cannot be split by truncation), then collapse whitespace and truncate. */
export function sanitizePipelineReason(raw: unknown, secrets: string[] = collectSecrets(), limit = PIPELINE_SUMMARY_REASON_LIMIT): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let text = redact(redactText(raw, secrets)) as string;
  text = text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(/\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization)(\s*[=:]\s*)(?:(?:Bearer|Basic)\s+)?\S+/gi, '$1$2[REDACTED]')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/**
 * Minimal, client-safe summary of the current paused/blocked pipeline for each OPEN change.
 * The pipeline record is keyed by change id; the relation is re-verified (changeId, project, repo)
 * so a stale/mismatched row can never leak onto another change or project. No prompts, settings,
 * evidence, job ids or logs are included.
 */
export function pipelineSummariesForChanges(changes: Row[]): Map<string, PipelineSummary> {
  const out = new Map<string, PipelineSummary>();
  const open = changes.filter((c) => c.status === 'open');
  if (!open.length) return out;
  const byChange = new Map<string, Row>();
  for (const p of all('changePipelines')) if (typeof p.changeId === 'string') byChange.set(p.changeId, p);
  const secrets = collectSecrets();
  for (const c of open) {
    const p = byChange.get(c.id);
    if (!p || p.id !== c.id || !ATTENTION_PIPELINE_STATUSES.has(p.status)) continue;
    if (!p.projectId || p.projectId !== c.projectId) continue;
    if (p.repoId && c.repoId && p.repoId !== c.repoId) continue;
    const stage = typeof p.stage === 'string' && STAGE_RE.test(p.stage) ? p.stage : undefined;
    const reason = sanitizePipelineReason(p.reason, secrets);
    out.set(c.id, { status: p.status, ...(stage ? { stage } : {}), ...(reason ? { reason } : {}) });
  }
  return out;
}

export function withPipelineSummaries(changes: Row[]): Row[] {
  const summaries = pipelineSummariesForChanges(changes);
  return changes.map((c) => {
    const pipeline = summaries.get(c.id);
    return pipeline ? { ...c, pipeline } : c;
  });
}
