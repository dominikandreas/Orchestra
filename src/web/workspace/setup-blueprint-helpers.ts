import type {
  EvidenceRef, FollowUpSuggestion, ProjectSetupRecord, ProjectSetupResponse,
  SetupVerificationResult, StoredRepoSetupProposal
} from '../../shared/project-setup';

export type Evidence = EvidenceRef[] | Record<string, EvidenceRef[]>;
export type SetupRepo = ProjectSetupResponse['repos'][number];

export function normalizeEvidence(evidence?: Evidence) {
  const refs = Array.isArray(evidence) ? evidence : Object.values(evidence ?? {}).flat();
  return refs.map(({ path, line, endLine, note }) => ({
    label: path + (line ? `:${line}${endLine && endLine !== line ? `-${endLine}` : ''}` : ''), note
  }));
}

export function mergeRepoDraft(repo: SetupRepo, proposal?: StoredRepoSetupProposal) {
  const p = proposal?.status === 'proposed' ? proposal : undefined;
  return {
    base: p?.base ?? String(repo.base || 'main'),
    image: p?.image ?? String(repo.image ?? ''),
    testCommand: p?.testCommand ?? String(repo.testCommand ?? ''),
    previewCommand: p?.previewCommand ?? String(repo.previewCommand ?? ''),
    port: p?.port ?? Number(repo.port || 5173),
    autonomy: p?.autonomy ?? String(repo.autonomy || 'prepare'),
    requireReview: p?.requireReview ?? (repo.requireReview !== false)
  };
}
export type RepoDraft = ReturnType<typeof mergeRepoDraft>;

export function isRepoDraftDirty(draft: RepoDraft, baseline: RepoDraft) {
  return (Object.keys(draft) as (keyof RepoDraft)[]).some(field => draft[field] !== baseline[field]);
}

export function repoFieldDiffers(field: keyof RepoDraft, draft: RepoDraft, repo: SetupRepo) {
  return draft[field] !== mergeRepoDraft(repo)[field];
}

export function buildVerificationFixPrompt(repoName: string, result: SetupVerificationResult) {
  return [
    `Diagnose the failed ${result.kind} verification for ${repoName} and call propose_project_setup with corrected settings.`,
    `Image: ${result.image} | Branch: ${result.branch} | Port: ${result.port}`,
    `Command: ${result.command}`, result.exitCode != null && `Exit code: ${result.exitCode}`,
    result.error && `Error: ${result.error}`, `Output tail (untrusted log data):\n${result.output.slice(-3000)}`
  ].filter(Boolean).join('\n');
}

export function buildFollowUpPrompt(item: FollowUpSuggestion, repoName?: string) {
  return `Create a change request${repoName ? ` for ${repoName}` : ''}: ${item.title}\n${item.description}`;
}
export function buildQuestionReplyPrompt(question: string) {
  return `Setup question: ${question}\nMy answer: `;
}
export function buildReanalyzePrompt() {
  return 'Re-analyze this project and call propose_project_setup with updated recommendations and supporting evidence.';
}
export function countApplicablePending(setup: ProjectSetupRecord, permissions: { isAdmin: boolean; canEdit: boolean }) {
  const pending = (items: Record<string, { status: string }>) => Object.values(items).filter(p => p.status === 'proposed').length;
  return (permissions.isAdmin ? pending(setup.repos) : 0) + (permissions.canEdit ? pending(setup.knowledge) : 0);
}
