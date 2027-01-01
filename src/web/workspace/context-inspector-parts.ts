// Pure types, constants, and helpers for ContextInspector (Phase 3B M3d split).
// The component itself remains in ./ContextInspector; this module keeps the
// inspector's prop contract and pure utilities in one place.
import type {
  ContextSnapshot,
  InspectorTab,
  WorkspaceAgent,
  WorkspaceLinkedJobs,
  WorkspaceMemoryFile,
  WorkspaceScope,
  WorkspaceSession,
  WorkspaceTurn
} from './types';

export const MAX_MEMORY_BYTES = 65536;
export const INSPECTOR_LINKED_PREVIEW_LIMIT = 5;

export interface ContextInspectorProps {
  isAdmin?: boolean;
  isGlobalProject?: boolean;
  onOpenProject?: () => void;
  onOpenExternalDeployment?: (deployment: string, operation?: string) => void;
  onUsePrompt?: (text: string) => void;
  api: (path: string, method?: string, data?: any) => Promise<any>;
  session: WorkspaceSession;
  sessions: WorkspaceSession[];
  scopes: WorkspaceScope[];
  agents: WorkspaceAgent[];
  turns: WorkspaceTurn[];
  linkedJobs?: WorkspaceLinkedJobs;
  contextSnapshots: ContextSnapshot[];
  onOpenJob?: (jobId: string) => void;
  onOpenChange?: (changeId: string) => void;
  onOpenSystemSettings?: () => void;
  open: boolean;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  onClose: () => void;
  canEdit: boolean;
  busy: boolean;
  memory: WorkspaceMemoryFile[] | null;
  memoryPath: string;
  memoryDraft: string;
  memoryLoading: boolean;
  memoryError?: string;
  onSelectMemoryPath: (path: string) => void;
  onMemoryDraftChange: (draft: string) => void;
  onReloadMemory: () => void;
  onSaveMemory: () => void;
  onSelectSession: (id: string) => void;
  onCreateChild: () => void;
  target: string;
  onTargetChange: (id: string) => void;
  communication: string;
  onCommunicationChange: (text: string) => void;
  onCommunicate: () => void;
}

export function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) {
    return 'ws-diff-meta';
  }
  if (line.startsWith('@@')) return 'ws-diff-hunk';
  if (line.startsWith('+')) return 'ws-diff-add';
  if (line.startsWith('-')) return 'ws-diff-del';
  return 'ws-diff-ctx';
}

export function statusBadgeMeta(status: string): { label: string; tone: string } {
  const s = status.trim();
  if (s === '??' || s.includes('A')) return { label: s === '??' ? '?' : 'A', tone: 'add' };
  if (s.includes('D')) return { label: 'D', tone: 'del' };
  if (s.includes('R')) return { label: 'R', tone: 'mod' };
  return { label: s || 'M', tone: 'mod' };
}
