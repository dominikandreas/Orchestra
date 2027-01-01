import { z } from 'zod';

export const IMAGE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]+$/;
export const knowledgePathSchema = z.string().min(1).max(240).refine(path =>
  !path.includes('\\') && !/[\x00-\x1f\x7f]/.test(path) &&
  path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
'Invalid knowledge path');
const required = (max: number) => z.string().trim().min(1).max(max);
const id = required(80);
const repoId = required(300);
const notes = z.array(z.string().max(500));
export const evidenceRefSchema = z.object({
  path: required(300), line: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(), note: z.string().max(300).optional()
});
const refs = z.array(evidenceRefSchema).max(6);
const evidence = z.record(z.string(), refs).refine(v => Object.keys(v).length <= 16);
const supportingEvidence = z.union([refs, evidence]).optional();
export const repoSetupProposalSchema = z.object({
  repoId, summary: z.string().max(1000).optional(), stack: z.array(z.string()).max(12).optional(),
  dependencies: z.array(z.string()).max(16).optional(), ciDetected: z.string().max(300).optional(),
  base: required(200).optional(), image: z.string().regex(IMAGE_REGEX).optional(),
  testCommand: z.string().max(5000).optional(), previewCommand: z.string().max(5000).optional(),
  port: z.number().int().min(1).max(65535).optional(), autonomy: z.enum(['approve','prepare','auto']).optional(),
  requireReview: z.boolean().optional(), notes: notes.max(12).optional(), evidence: evidence.optional()
});
export const knowledgeProposalSchema = z.object({
  path: knowledgePathSchema.default('knowledge.md'), summary: z.string().max(500).optional(),
  content: z.string().max(128 * 1024), evidence: supportingEvidence
});
export const externalDeploymentSuggestionSchema = z.object({
  id, repoId, name: required(120), prompt: required(8000), reason: required(1000), evidence: supportingEvidence
});
export const followUpSuggestionSchema = z.object({
  id, repoId: repoId.optional(), title: required(200), description: required(4000), evidence: supportingEvidence
});
export const proposeProjectSetupSchema = z.object({
  projectId: required(300).optional(), summary: z.string().max(2000).optional(), questions: notes.max(8).optional(),
  repos: z.array(repoSetupProposalSchema).optional(), knowledge: z.array(knowledgeProposalSchema).optional(),
  externalDeployments: z.array(externalDeploymentSuggestionSchema).optional(), followUps: z.array(followUpSuggestionSchema).optional()
});
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
export type RepoSetupProposal = z.infer<typeof repoSetupProposalSchema>;
export type KnowledgeProposal = z.infer<typeof knowledgeProposalSchema>;
export type ExternalDeploymentSuggestion = z.infer<typeof externalDeploymentSuggestionSchema>;
export type FollowUpSuggestion = z.infer<typeof followUpSuggestionSchema>;
export type ProposeProjectSetup = z.infer<typeof proposeProjectSetupSchema>;
type Decision = { status: 'proposed' | 'dismissed' | 'applied'; appliedAt?: string };
export type StoredRepoSetupProposal = RepoSetupProposal & Decision;
export type StoredKnowledgeProposal = KnowledgeProposal & Decision;
export type StoredExternalDeploymentSuggestion = ExternalDeploymentSuggestion & {
  status: 'proposed' | 'dismissed' | 'started'; deploymentId?: string;
};
export interface SetupVerificationResult {
  runId: string; repoId: string; kind: 'test' | 'preview'; status: 'running' | 'passed' | 'failed';
  image: string; command: string; branch: string; port: number; timeoutSeconds: number;
  startedAt: string; finishedAt?: string; output: string; error?: string; exitCode?: number; httpStatus?: number;
}
export interface ProjectSetupRecord {
  id: string; projectId: string; goal?: string; activeSessionId?: string; summary?: string; questions?: string[];
  repos: Record<string, StoredRepoSetupProposal>; knowledge: Record<string, StoredKnowledgeProposal>;
  externalDeployments: Record<string, StoredExternalDeploymentSuggestion>; followUps: FollowUpSuggestion[];
  verifications: Record<string, SetupVerificationResult>;
}
type Entity = { id: string; [key: string]: unknown };
export interface ProjectSetupResponse {
  setup: ProjectSetupRecord; repos: Entity[]; deployments: Entity[]; externalDeployments: Entity[];
  knowledge: { revision: string; files: { path: string; size: number }[]; hasKnowledge: boolean };
  readiness: { configuredRepos: number; totalRepos: number; unconfiguredRepoIds: string[];
    hasKnowledge: boolean; pendingProposalsCount: number; needsSetup: boolean };
}
