export type ExecutionMode = 'host' | 'sandbox';
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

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

export interface WorkspaceSession {
  id: string;
  projectId: string;
  parentSessionId?: string;
  title: string;
  titleLocked?: boolean;
  agentId?: string;
  agentName: string;
  scopeId?: string;
  scopeRevision?: string;
  mode: ExecutionMode | string;
  permissionMode?: 'manual' | 'yolo' | string;
  status: string;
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

export interface WorkspaceEvent {
  seq: number;
  job?: string;
  type: string;
  data: Record<string, any>;
  created?: string;
}

export interface WorkspaceSessionSnapshot {
  session: WorkspaceSession;
  turns: WorkspaceTurn[];
  events?: WorkspaceEvent[];
  next?: number;
  hasMore?: boolean;
  approvals?: WorkspaceApproval[];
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

export type InspectorTab = 'memory' | 'files' | 'agents' | 'activity';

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
