/**
 * Shared wire DTO types (Phase 3, M2) — TYPES ONLY.
 *
 * Single source of truth for the JSON shapes that cross the server/web boundary.
 * Both sides import with `import type` (server via the `.js` suffix convention from
 * `src/shared/constants.ts`; web extensionless via Bundler resolution), so this module
 * adds zero runtime weight to the web bundle.
 *
 * Deliberately loose: server records are stored as JSON blobs (`Row = { id, created,
 * updated, [key: string]: any }` in src/server/store.ts) and many fields are
 * conditionally present. The core identity/timestamp fields are required; domain
 * fields are optional; the index signature preserves the existing `Row`-assignability
 * so adoption is non-breaking. Tighten per-DTO as routes gain explicit serializers.
 *
 * Security note: user/device DTOs here are REDACTED wire shapes (no password hashes,
 * no device token hashes). Never widen these to include secret material — server-side
 * redaction in src/server/redact.ts stays the enforcement point.
 */
import type { PipelineStage, ThinkingLevel } from './constants.js';
import type { FallbackModelAttempt, FallbackModelEntry, FallbackPhase } from './fallback-models.js';

export interface ApiRow {
  id: string;
  created: string;
  updated: string;
  [key: string]: unknown;
}

export interface ApiJob extends ApiRow {
  repoId?: string;
  changeId?: string;
  workflowId?: string;
  kind?: string;
  status?: string;
  stage?: string;
  title?: string;
  prompt?: string;
  autonomy?: 'prepare' | 'approve' | 'auto' | string;
  connectionId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  initialConnectionId?: string;
  initialProvider?: string;
  initialModel?: string;
  initialThinkingLevel?: ThinkingLevel;
  fallbackAttempts?: FallbackModelAttempt[];
  fallbackCount?: number;
  resumePhase?: FallbackPhase | null;
  authorId?: string;
  parentId?: string;
  reviewAfter?: boolean;
  sourceSha?: string;
  targetSha?: string;
  sourceBranch?: string;
  targetBranch?: string;
  deploymentId?: string;
  path?: string;
  worktreePruned?: boolean;
  image?: string;
  imageId?: string;
  error?: string;
  [key: string]: unknown;
}

export interface ApiChange extends ApiRow {
  repoId?: string;
  title?: string;
  description?: string;
  source?: string;
  target?: string;
  status?: string;
  authorId?: string;
  originWorkflowId?: string;
  [key: string]: unknown;
}

export interface ApiRepo extends ApiRow {
  name?: string;
  projectId?: string;
  path?: string;
  base?: string;
  self?: boolean;
  connectionId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  fallbackModels?: FallbackModelEntry[] | null;
  authorId?: string;
  [key: string]: unknown;
}

export interface ApiConsole extends ApiRow {
  projectId?: string;
  repoId?: string;
  changeId?: string;
  jobId?: string;
  userId?: string;
  branch?: string;
  sha?: string;
  customName?: string | null;
  previewSubdomain?: string | null;
  name?: string;
  path?: string;
  image?: string;
  imageId?: string;
  networkMode?: 'bridge' | 'none' | string;
  publishPort?: number | null;
  port?: number | null;
  lifetimeMinutes?: number;
  lastUsed?: number;
  status?: 'starting' | 'running' | 'stopped' | 'failed' | string;
  error?: string | null;
  lastCreatedChangeId?: string | null;
  [key: string]: unknown;
}

export interface ApiDeployment extends ApiRow {
  publicAccess?: boolean;
  projectId?: string;
  repoId?: string;
  changeId?: string;
  jobId?: string;
  branch?: string;
  sha?: string;
  customName?: string | null;
  previewSubdomain?: string | null;
  port?: number;
  lifetimeMinutes?: number;
  status?: string;
  url?: string;
  error?: string;
  lastUsed?: number;
  [key: string]: unknown;
}

export type ApiPreviewOrigin =
  | { mode: 'origin'; baseOrigin: string; suffix: string; scheme: 'http' | 'https' }
  | { mode: 'fixed' | 'invalid' | 'unconfigured' };

export interface ApiSession extends ApiRow {
  projectId?: string;
  repoId?: string;
  changeId?: string;
  parentSessionId?: string;
  kind?: string;
  title?: string;
  authorId?: string;
  connectionId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  status?: string;
  [key: string]: unknown;
}

export interface ApiTurn extends ApiRow {
  sessionId?: string;
  projectId?: string;
  allowEdits?: boolean;
  status?: string;
  authorId?: string;
  [key: string]: unknown;
}

export interface ApiApproval extends ApiRow {
  turnId?: string;
  projectId?: string;
  authorId?: string;
  deviceId?: string;
  status?: 'pending' | 'approved' | 'denied' | 'expired' | string;
  expires?: number;
  [key: string]: unknown;
}

export interface ApiMcpServer extends ApiRow {
  name?: string;
  description?: string;
  type?: 'stdio' | 'sse';
  projectId?: string;
  excludedProjectIds?: string[];
  overridesGlobal?: boolean;
  presetId?: string;
  targets?: import('./mcp-catalog.js').McpRuntimeTarget[];
  minProfile?: import('./capability-profile.js').CapabilityProfile;
  toolPrefix?: string;
  disabledTools?: string[];
  repoId?: string;
  authorId?: string;
  command?: string;
  args?: string[];
  url?: string;
  enabled?: boolean;
  lastSynced?: string;
  lastTest?: {
    ok: boolean;
    latencyMs: number;
    testedAt: string;
    toolCount: number;
    githubIdentity?: Record<string, unknown>;
    error?: string;
  };
  error?: string | null;
  [key: string]: unknown;
}

export interface ApiProject extends ApiRow {
  name?: string;
  description?: string;
  authorId?: string;
  [key: string]: unknown;
}

export interface ApiWorkflow extends ApiRow {
  targetType?: 'repo_job' | 'workspace_session';
  workspaceSessionId?: string;
  agentId?: string;
  capabilityProfile?: import('./capability-profile.js').CapabilityProfile;
  autonomyTier?: 'propose' | 'auto_safe' | 'auto_changes';
  connectionId?: string;
  model?: string;
  onlyWhenActive?: boolean;
  cooldownMinutes?: number;
  minRepairCycles?: number;
  maxOpenAutoChanges?: number;
  requireIdleRepo?: boolean;
  quietHours?: string;
  lastRunAt?: string;
  lastCheckedAt?: string;
  lastSkippedAt?: string;
  lastActivityWatermark?: string;
  name?: string;
  prompt?: string;
  kind?: string;
  trigger?: string;
  enabled?: boolean;
  autonomy?: string;
  intervalMinutes?: number;
  nextRun?: number;
  projectId?: string;
  repoId?: string;
  authorId?: string;
  jobId?: string;
  error?: string;
  [key: string]: unknown;
}

export interface ApiAgent extends ApiRow {
  capabilityProfile?: import('./capability-profile.js').CapabilityProfile;
  name?: string;
  projectId?: string;
  repoId?: string;
  authorId?: string;
  model?: string;
  prompt?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

/** REDACTED user wire shape — never carries credential material. */
export interface ApiUser {
  id: string;
  name?: string;
  role?: string;
  projects?: string[];
  created?: string;
  updated?: string;
}

/** REDACTED device wire shape — never carries token hashes. */
export interface ApiDevice {
  id: string;
  userId?: string;
  name?: string;
  created?: string;
  updated?: string;
}

/** Change pipeline stage decisions surfaced to the API/UI. */
export type ApiPipelineDecision = PipelineStage | 'done' | 'stop';

export type FindingAction =
  | { type: 'plan_change'; repoId?: string; title?: string; description?: string; target?: string; mode?: 'adaptive' | 'fixed'; initialStage?: PipelineStage }
  | { type: 'update_knowledge'; mode: 'append' | 'replace'; content: string }
  | { type: 'create_skill'; name: string; description?: string; content: string; activate?: boolean }
  | { type: 'update_repo_settings'; repoId?: string; settings: {
      name?: string; source?: string; base?: string; testCommand?: string; previewCommand?: string;
      image?: string; port?: number; autonomy?: 'approve' | 'prepare' | 'auto'; connectionId?: string;
      model?: string; thinkingLevel?: ThinkingLevel; requireReview?: boolean; fallbackModels?: FallbackModelEntry[] | null;
    } }
  | { type: 'note'; content?: string };

export interface Finding extends ApiRow {
  projectId: string;
  repoId?: string;
  sessionId?: string;
  agentId?: string;
  automationId?: string;
  category: 'pipeline_friction' | 'test_health' | 'conflict_hotspot' | 'knowledge_gap' | 'routing_config' | 'code_health' | 'other';
  confidence?: 'low' | 'medium' | 'high';
  severity: 'low' | 'medium' | 'high';
  status: 'open' | 'accepted' | 'dismissed' | 'snoozed' | 'resolved';
  fingerprint: string;
  title: string;
  summary: string;
  rationale?: string;
  evidence: {
    changeIds?: string[]; jobIds?: string[]; checkIds?: string[]; sessionIds?: string[];
    files?: string[]; metrics?: Record<string, string | number | boolean>;
  };
  action: FindingAction;
  feedback: { note?: string; decidedBy?: string; decidedAt?: string; snoozedUntil?: string };
  execution: { spawnedChangeId?: string; appliedSkillId?: string; appliedKnowledgeRevision?: string;
    appliedAt?: string; appliedBy?: string; summary?: string };
  lastSeenAt?: string;
  occurrenceCount?: number;
}
