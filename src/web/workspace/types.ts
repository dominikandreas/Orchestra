export type ExecutionMode = 'host' | 'sandbox';
import type { ThinkingLevel } from '../../shared/constants';
import type { Item } from '../lib';
export type { ThinkingLevel };

export interface WorkspaceSandboxInfo {
  available: boolean;
  reason?: string;
}

export interface WorkspaceScope {
  id: string;
  projectId?: string;
  repoId?: string;
  name: string;
  directory: string;
  revision?: string;
  auto?: boolean;
}

export interface WorkspaceAgent {
  id: string;
  name: string;
  description?: string;
}

export interface WorkspaceSkill {
  id: string;
  name: string;
  description?: string;
  projectId?: string;
  active?: boolean;
  version?: number;
  content?: string;
}

export interface WorkspaceSession {
  id: string;
  projectId: string;
  parentSessionId?: string;
  forkedFromSessionId?: string;
  forkedAtTurnId?: string;
  title: string;
  titleLocked?: boolean;
  agentId?: string;
  agentName: string;
  scopeId?: string;
  scopeRevision?: string;
  mode: ExecutionMode | string;
  permissionMode?: 'manual' | 'yolo' | string;
  status: string;
  conversationScope?: 'change' | 'project' | 'setup' | string;
  changeId?: string;
  turnCount?: number;
  hasTurns?: boolean;
  connectionId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel | string;
  pinned?: boolean;
  archived?: boolean;
  pendingApprovalCount?: number;
  lastActivity?: string;
  created?: string;
  updated?: string;
}

export interface WorkspaceTurn {
  id: string;
  sessionId?: string;
  projectId?: string;
  status: string;
  model?: string;
  connectionId?: string;
  thinkingLevel?: ThinkingLevel | string;
  allowEdits?: boolean;
  allowCommands?: boolean;
  images?: any[];
  attachments?: any[];
  error?: string;
  errorDismissed?: boolean;
  created?: string;
  updated?: string;
}

export interface WorkspaceApproval {
  id: string;
  sessionId?: string;
  turnId?: string;
  projectId?: string;
  command: string;
  cwd: string;
  timeout: number;
  status?: string;
  expires?: number;
  created?: string;
}

export interface WorkspaceTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  lastInputTokens: number;
  contextWindow?: number;
}

export interface WorkspaceCompaction {
  id?: string;
  summary?: string;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  reason?: string;
  manual?: boolean;
  timestamp?: string;
  firstKeptEntryId?: string;
}

export interface WorkspaceLinkedJobs {
  jobs: Record<string, any>[];
  pipelines: Record<string, any>[];
  releases: Record<string, any>[];
}

export interface WorkspaceEvent {
  seq: number;
  job?: string;
  type: string;
  data: Record<string, any>;
  created?: string;
}

export interface WorkspaceSessionEventsPage {
  events?: WorkspaceEvent[];
  next?: number;
  hasMore?: boolean;
  before?: number;
  hasOlder?: boolean;
}

export interface WorkspaceSessionSnapshot extends WorkspaceSessionEventsPage {
  session: WorkspaceSession;
  turns: WorkspaceTurn[];
  snapshotVersion?: string;
  approvals?: WorkspaceApproval[];
  externalOperations?: Record<string, any>[];
  actions?: Record<string, any>[];
  linkedJobs?: WorkspaceLinkedJobs;
  tokens?: WorkspaceTokens;
  compactions?: WorkspaceCompaction[];
}

export interface WorkspaceMemoryFile {
  path: string;
  content: string;
  revision: string;
  missing?: boolean;
  readOnly?: boolean;
}

export interface WorkspaceFileEntry {
  name: string;
  directory: boolean;
  size?: number;
}

export interface WorkspaceFilesResponse {
  initialized: boolean;
  scope?: WorkspaceScope;
  path: string;
  entries: WorkspaceFileEntry[];
}

export interface WorkspaceFileReadResponse {
  path: string;
  content: string;
  revision: string;
  bytes: number;
}

export interface WorkspaceDiffFile {
  path: string;
  status: string;
  untracked: boolean;
}

export interface WorkspaceDiffResponse {
  initialized: boolean;
  branch: string | null;
  files: WorkspaceDiffFile[];
  diff: string;
  selectedPath: string | null;
  truncated: boolean;
}

export interface WorkspaceProjectPayload {
  project?: Record<string, any>;
  sessions: WorkspaceSession[];
  scopes: WorkspaceScope[];
  agents: WorkspaceAgent[];
  skills?: WorkspaceSkill[];
  actions?: Record<string, any>[];
  sandbox?: WorkspaceSandboxInfo;
}

export interface WorkspaceConnectionChoice {
  id: string;
  name: string;
}

export interface WorkspaceModelChoice {
  id: string;
  name?: string;
  reasoning?: boolean;
}

export type InspectorTab = 'proposals' | 'setup' | 'memory' | 'files' | 'agents' | 'activity';

export type AgentTone = 'indigo' | 'emerald' | 'violet' | 'cyan' | 'amber' | 'rose';

export interface PairedToolCall {
  id: string;
  seq: number;
  toolCallId?: string;
  name: string;
  args?: Record<string, any>;
  target?: string;
  status: 'running' | 'completed' | 'failed';
  result?: any;
  resultPreview?: string;
  isError?: boolean;
  startedAt?: string;
  finishedAt?: string;
}

export interface ContextSnapshot {
  seq: number;
  turnId?: string;
  agentName?: string;
  mode?: string;
  scopeId?: string;
  files: Array<{ path: string; revision: string; missing?: boolean }>;
  created?: string;
}

export type TranscriptItem =
  | {
      kind: 'user';
      id: string;
      seq: number;
      turnId?: string;
      text: string;
      images?: any[];
      attachments?: any[];
      created?: string;
    }
  | {
      kind: 'assistant';
      id: string;
      seq: number;
      turnId?: string;
      agentName: string;
      text: string;
      created?: string;
    }
  | {
      kind: 'thinking';
      id: string;
      seq: number;
      turnId?: string;
      agentName: string;
      text: string;
      created?: string;
    }
  | {
      kind: 'tool_group';
      id: string;
      seq: number;
      turnId?: string;
      items: PairedToolCall[];
      created?: string;
    }
  | {
      kind: 'command_block';
      id: string;
      seq: number;
      turnId?: string;
      output: string;
      lineCount: number;
      created?: string;
    }
  | {
      kind: 'child';
      id: string;
      seq: number;
      childSessionId?: string;
      agentName: string;
      title: string;
      created?: string;
      data: Record<string, any>;
    }
  | {
      kind: 'communication';
      id: string;
      seq: number;
      fromAgent: string;
      fromSessionId?: string;
      toAgent: string;
      text: string;
      created?: string;
    }
  | {
      kind: 'child_result';
      id: string;
      seq: number;
      fromAgent: string;
      fromSessionId?: string;
      text: string;
      created?: string;
    }
  | {
      kind: 'compaction';
      id: string;
      seq: number;
      summary?: string;
      tokensBefore?: number;
      estimatedTokensAfter?: number;
      manual?: boolean;
      created?: string;
    }
  | {
      kind: 'status';
      id: string;
      seq: number;
      turnId?: string;
      status: string;
      detail?: string;
      created?: string;
      data: Record<string, any>;
    };

export interface MemoryFileMeta {
  title: string;
  scopeLabel: string;
  badge: string;
  isReadOnly: boolean;
  description: string;
  bytes: number;
}

export type ChatWorkspaceProps = {
  userId?: string;
  api: (path: string, method?: string, data?: any) => Promise<any>;
  projects: Item[];
  repos: Item[];
  connections: Item[];
  resources?: Item[];
  workspaceSessions?: Item[];
  projectId: string;
  hideSidebar?: boolean;
  sessionId: string | null;
  initialInspectorTab?: InspectorTab;
  initialAgentId?: string;
  initialScopeId?: string;
  canEdit: boolean;
  isAdmin: boolean;
  onProject: (id: string) => void;
  onSession: (id: string, projectId?: string) => void;
  onOpenProject?: () => void;
  onOpenJob?: (jobId: string) => void;
  onOpenChange?: (changeId: string) => void;
  onOpenExternalDeployment?: (deployment: string, operation?: string) => void;
  onOpenApprovals?: () => void;
  onOpenSystemSettings?: () => void;
  liveStream?: boolean;
};
