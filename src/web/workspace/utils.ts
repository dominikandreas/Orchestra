import { thinkingLevels } from '../lib';
import type {
  AgentTone,
  ContextSnapshot,
  MemoryFileMeta,
  PairedToolCall,
  ThinkingLevel,
  TranscriptItem,
  WorkspaceAgent,
  WorkspaceEvent,
  WorkspaceScope,
  WorkspaceSession,
  WorkspaceTurn
} from './types';

export function isValidThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (thinkingLevels as readonly string[]).includes(value);
}

const TONES: AgentTone[] = ['indigo', 'emerald', 'violet', 'cyan', 'amber', 'rose'];

export function agentTone(name?: string): { tone: AgentTone; initials: string } {
  const clean = (name || 'Agent').trim() || 'Agent';
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  }
  const tone = clean.toLowerCase() === 'orchestra' ? 'indigo' : TONES[hash % TONES.length];
  const parts = clean.split(/[\s_-]+/).filter(Boolean);
  const initials =
    parts.length >= 2
      ? (parts[0][0] + parts[1][0]).toUpperCase()
      : clean.slice(0, 2).toUpperCase();
  return { tone, initials };
}

export function utf8ByteLength(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

export function formatTokenCount(n?: number): string {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(num));
}

export type SessionDateGroup = "Pinned" | "Today" | "Yesterday" | "Previous 7 days" | "Older";

export function sessionGroupKey(iso?: string, pinned?: boolean): SessionDateGroup {
  if (pinned) return "Pinned";
  const ts = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ts)) return "Older";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const startOf7Days = startOfToday - 6 * 86_400_000;
  if (ts >= startOfToday) return "Today";
  if (ts >= startOfYesterday) return "Yesterday";
  if (ts >= startOf7Days) return "Previous 7 days";
  return "Older";
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function formatCountdown(expiresMs: number, nowMs: number): { label: string; urgent: boolean; expired: boolean } {
  const remainingSec = Math.ceil((expiresMs - nowMs) / 1000);
  if (remainingSec <= 0) {
    return { label: 'Expired', urgent: true, expired: true };
  }
  if (remainingSec < 15) {
    return { label: `Expiring soon (${remainingSec}s)`, urgent: true, expired: false };
  }
  if (remainingSec < 60) {
    return { label: `Expires in ${remainingSec}s`, urgent: remainingSec < 30, expired: false };
  }
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return {
    label: `Expires in ${mins}m ${secs.toString().padStart(2, '0')}s`,
    urgent: false,
    expired: false
  };
}

function truncateLine(value: string, maxLen = 76): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

export function extractToolTarget(name: string, args?: Record<string, any>): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const tool = (name || '').toLowerCase();
  if (
    tool.includes('file') ||
    tool.includes('memory') ||
    tool === 'read' ||
    tool === 'write' ||
    tool === 'edit' ||
    tool === 'ls'
  ) {
    const p = args.path ?? args.file ?? args.filePath;
    if (typeof p === 'string' && p.trim()) return truncateLine(p, 72);
  }
  if (tool.includes('bash') || tool.includes('command') || tool.includes('exec')) {
    if (typeof args.command === 'string' && args.command.trim()) {
      return truncateLine(args.command, 72);
    }
  }
  if (tool.includes('spawn')) {
    const t = args.title || args.agentId || args.task;
    if (typeof t === 'string' && t.trim()) return truncateLine(t, 64);
  }
  if (tool.includes('message') || tool.includes('communicate')) {
    const sid = args.toSessionId || args.sessionId;
    if (typeof sid === 'string' && sid.trim()) return truncateLine(sid, 40);
  }
  for (const key of ['path', 'command', 'title', 'query', 'pattern', 'changeId', 'deploymentId', 'jobId', 'branch', 'operation', 'nameOrId', 'sessionId', 'url']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return truncateLine(args[key], 64);
    }
  }
  return undefined;
}

export function formatToolPayload(value: any): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if (Array.isArray(value.content)) {
      const texts = value.content
        .filter((part: any) => part && typeof part.text === 'string')
        .map((part: any) => part.text);
      if (texts.length > 0) return texts.join('\n');
    }
    if (typeof value.text === 'string' && Object.keys(value).length <= 2) {
      return value.text;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function extractToolResultPreview(result: any): string | undefined {
  const formatted = formatToolPayload(result);
  if (!formatted.trim()) return undefined;
  return truncateLine(formatted, 120);
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\n$/, '').split('\n').length;
}

function findPendingToolCall(
  items: TranscriptItem[],
  turnId: string | undefined,
  toolCallId: string | undefined,
  name: string
): { groupIndex: number; callIndex: number } | null {
  if (toolCallId) {
    for (let g = items.length - 1; g >= 0; g--) {
      const item = items[g];
      if (item.kind !== 'tool_group') continue;
      const idx = item.items.findIndex((c) => c.toolCallId === toolCallId && c.status === 'running');
      if (idx !== -1) return { groupIndex: g, callIndex: idx };
    }
  }

  for (let g = items.length - 1; g >= 0; g--) {
    const item = items[g];
    if (item.kind !== 'tool_group') continue;
    if (turnId && item.turnId && item.turnId !== turnId) continue;
    const idx = item.items.findIndex((c) => c.status === 'running' && c.name === name);
    if (idx !== -1) return { groupIndex: g, callIndex: idx };
  }

  for (let g = items.length - 1; g >= 0; g--) {
    const item = items[g];
    if (item.kind !== 'tool_group') continue;
    const idx = item.items.findIndex((c) => c.status === 'running' && c.name === name);
    if (idx !== -1) return { groupIndex: g, callIndex: idx };
  }

  return null;
}

export function groupTranscriptEvents(
  stream: WorkspaceEvent[],
  sessions: WorkspaceSession[],
  currentAgentName: string,
  turns: WorkspaceTurn[] = [],
  sessionActive = false
): { items: TranscriptItem[]; contextSnapshots: ContextSnapshot[] } {
  const items: TranscriptItem[] = [];
  const contextSnapshots: ContextSnapshot[] = [];
  const turnsWithText = new Set<string>();

  for (const ev of stream) {
    if (ev.type === 'text' && ev.data?.turnId) {
      turnsWithText.add(String(ev.data.turnId));
    }
  }

  const sessionMap = new Map<string, WorkspaceSession>();
  for (const s of sessions) {
    sessionMap.set(s.id, s);
  }

  for (const ev of stream) {
    const data = ev.data || {};
    const turnId = typeof data.turnId === 'string' ? data.turnId : undefined;

    if (ev.type === 'approval' || ev.type === 'sent') {
      continue;
    }

    if (ev.type === 'context') {
      contextSnapshots.push({
        seq: ev.seq,
        turnId,
        agentName: data.agentName,
        mode: data.mode,
        scopeId: data.scopeId,
        files: Array.isArray(data.files) ? data.files : [],
        created: ev.created
      });
      continue;
    }

    if (ev.type === 'user') {
      items.push({
        kind: 'user',
        id: `user-${ev.seq}`,
        seq: ev.seq,
        turnId,
        text: String(data.text || ''),
        ...(Array.isArray(data.images) && data.images.length ? { images: data.images } : {}),
        ...(Array.isArray(data.attachments) && data.attachments.length ? { attachments: data.attachments } : {}),
        created: ev.created
      });
      continue;
    }

    if (ev.type === 'compaction') {
      items.push({
        kind: 'compaction',
        id: `cmp-${ev.seq}`,
        seq: ev.seq,
        summary: typeof data.summary === 'string' ? data.summary : undefined,
        tokensBefore: typeof data.tokensBefore === 'number' ? data.tokensBefore : undefined,
        estimatedTokensAfter: typeof data.estimatedTokensAfter === 'number' ? data.estimatedTokensAfter : undefined,
        manual: Boolean(data.manual),
        created: ev.created
      });
      continue;
    }

    if (ev.type === 'text') {
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'assistant' && prev.turnId && prev.turnId === turnId) {
        items[items.length - 1] = {
          ...prev,
          text: prev.text + String(data.text || '')
        };
      } else {
        items.push({
          kind: 'assistant',
          id: `msg-${ev.seq}`,
          seq: ev.seq,
          turnId,
          agentName: data.agentName || currentAgentName,
          text: String(data.text || ''),
          created: ev.created
        });
      }
      continue;
    }

    if (ev.type === 'thinking') {
      const chunk = String(data.text || '');
      if (!chunk) continue;
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'thinking' && prev.turnId && prev.turnId === turnId) {
        items[items.length - 1] = {
          ...prev,
          text: prev.text + chunk
        };
      } else {
        items.push({
          kind: 'thinking',
          id: `think-${ev.seq}`,
          seq: ev.seq,
          turnId,
          agentName: data.agentName || currentAgentName,
          text: chunk,
          created: ev.created
        });
      }
      continue;
    }

    if (ev.type === 'result') {
      if (turnId && turnsWithText.has(turnId)) {
        continue;
      }
      items.push({
        kind: 'assistant',
        id: `res-${ev.seq}`,
        seq: ev.seq,
        turnId,
        agentName: data.agentName || currentAgentName,
        text: String(data.text || ''),
        created: ev.created
      });
      continue;
    }

    if (ev.type === 'tool') {
      const name = String(data.name || 'tool');
      const call: PairedToolCall = {
        id: `tool-${ev.seq}`,
        seq: ev.seq,
        toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : undefined,
        name,
        args: data.args && typeof data.args === 'object' ? data.args : undefined,
        target: extractToolTarget(name, data.args),
        status: 'running',
        startedAt: ev.created
      };
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'tool_group' && (!turnId || !prev.turnId || prev.turnId === turnId)) {
        items[items.length - 1] = {
          ...prev,
          items: [...prev.items, call]
        };
      } else {
        items.push({
          kind: 'tool_group',
          id: `tg-${ev.seq}`,
          seq: ev.seq,
          turnId,
          items: [call],
          created: ev.created
        });
      }
      continue;
    }

    if (ev.type === 'tool_result') {
      const name = String(data.name || 'tool');
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : undefined;
      const isError = Boolean(data.isError);
      const match = findPendingToolCall(items, turnId, toolCallId, name);
      if (match) {
        const group = items[match.groupIndex];
        if (group.kind === 'tool_group') {
          const updatedCalls = group.items.slice();
          updatedCalls[match.callIndex] = {
            ...updatedCalls[match.callIndex],
            status: isError ? 'failed' : 'completed',
            isError,
            result: data.result,
            resultPreview: extractToolResultPreview(data.result),
            finishedAt: ev.created
          };
          items[match.groupIndex] = { ...group, items: updatedCalls };
        }
      } else {
        const orphan: PairedToolCall = {
          id: `tool-res-${ev.seq}`,
          seq: ev.seq,
          toolCallId,
          name,
          status: isError ? 'failed' : 'completed',
          isError,
          result: data.result,
          resultPreview: extractToolResultPreview(data.result),
          finishedAt: ev.created
        };
        const prev = items[items.length - 1];
        if (prev && prev.kind === 'tool_group' && (!turnId || !prev.turnId || prev.turnId === turnId)) {
          items[items.length - 1] = {
            ...prev,
            items: [...prev.items, orphan]
          };
        } else {
          items.push({
            kind: 'tool_group',
            id: `tg-${ev.seq}`,
            seq: ev.seq,
            turnId,
            items: [orphan],
            created: ev.created
          });
        }
      }
      continue;
    }

    if (ev.type === 'command_output') {
      const chunk = String(data.text || '');
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'command_block' && (!turnId || !prev.turnId || prev.turnId === turnId)) {
        const combined = prev.output + chunk;
        items[items.length - 1] = {
          ...prev,
          output: combined,
          lineCount: countLines(combined)
        };
      } else {
        items.push({
          kind: 'command_block',
          id: `cmd-${ev.seq}`,
          seq: ev.seq,
          turnId,
          output: chunk,
          lineCount: countLines(chunk),
          created: ev.created
        });
      }
      continue;
    }

    if (ev.type === 'child') {
      const childMeta = data.session && typeof data.session === 'object' ? data.session : {};
      const childId = childMeta.id || data.sessionId;
      const liveChild = childId ? sessionMap.get(childId) : undefined;
      items.push({
        kind: 'child',
        id: `child-${ev.seq}`,
        seq: ev.seq,
        childSessionId: childId,
        agentName: liveChild?.agentName || childMeta.agentName || data.agentName || 'Agent',
        title: liveChild?.title || childMeta.title || data.title || 'Child conversation',
        created: ev.created,
        data
      });
      continue;
    }

    if (ev.type === 'communication') {
      items.push({
        kind: 'communication',
        id: `comm-${ev.seq}`,
        seq: ev.seq,
        fromAgent: data.agentName || 'Agent',
        fromSessionId: data.fromSessionId,
        toAgent: currentAgentName,
        text: String(data.text || ''),
        created: ev.created
      });
      continue;
    }

    if (ev.type === 'child_result') {
      items.push({
        kind: 'child_result',
        id: `cres-${ev.seq}`,
        seq: ev.seq,
        fromAgent: data.agentName || 'Child agent',
        fromSessionId: data.sessionId,
        text: String(data.text || ''),
        created: ev.created
      });
      continue;
    }

    if (ev.type === 'status') {
      const st = String(data.status || '');
      if (['failed', 'cancelled', 'interrupted', 'error', 'blocked'].includes(st) || data.error) {
        items.push({
          kind: 'status',
          id: `status-${ev.seq}`,
          seq: ev.seq,
          turnId,
          status: st || 'status',
          detail: typeof data.error === 'string' ? data.error : undefined,
          created: ev.created,
          data
        });
      }
    }
  }

  // Never leave unmatched historical tool calls spinning as "running" once their turn has ended.
  if (turns.length > 0 || !sessionActive) {
    const turnStatusMap = new Map<string, string>();
    for (const t of turns) turnStatusMap.set(t.id, t.status);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind !== 'tool_group') continue;
      const turnStatus = item.turnId ? turnStatusMap.get(item.turnId) : undefined;
      const turnEnded = turnStatus
        ? !['running', 'queued'].includes(turnStatus)
        : turns.length > 0 && !sessionActive;
      if (!turnEnded) continue;
      if (item.items.some((c) => c.status === 'running')) {
        items[i] = {
          ...item,
          items: item.items.map((c) =>
            c.status === 'running'
              ? {
                  ...c,
                  status: 'failed',
                  isError: true,
                  result: c.result ?? `Interrupted (${turnStatus || 'ended'})`
                }
              : c
          )
        };
      }
    }
  }

  return { items, contextSnapshots };
}

export function parseMemoryMeta(
  path: string,
  content: string,
  scopes: WorkspaceScope[],
  agents: WorkspaceAgent[]
): MemoryFileMeta {
  const bytes = utf8ByteLength(content);
  const isReadOnly = path === 'LEGACY-KNOWLEDGE.md' || path.endsWith('/IDENTITY.md');

  const resolveAgentName = (id: string) => {
    if (id === 'orchestra') return 'Orchestra';
    return agents.find((a) => a.id === id)?.name || id;
  };

  const resolveScopeName = (id: string) => {
    return scopes.find((s) => s.id === id)?.name || id;
  };

  if (path === 'INSTRUCTIONS.md') {
    return {
      title: 'Project Instructions',
      scopeLabel: 'Project',
      badge: 'Instructions',
      isReadOnly: false,
      description: 'Standing instructions loaded fresh at the start of every project turn.',
      bytes
    };
  }

  if (path === 'MEMORY.md') {
    return {
      title: 'Project Memory',
      scopeLabel: 'Project',
      badge: 'Curated',
      isReadOnly: false,
      description: 'Curated project decisions shared across agents and conversations.',
      bytes
    };
  }

  if (path === 'LEGACY-KNOWLEDGE.md') {
    return {
      title: 'Legacy Knowledge Archive',
      scopeLabel: 'Project · Archive',
      badge: 'Read-only',
      isReadOnly: true,
      description: 'Read-only snapshot imported from project.json during workspace migration.',
      bytes
    };
  }

  const subAgentMatch = /^subprojects\/([^/]+)\/agents\/([^/]+)\/MEMORY\.md$/.exec(path);
  if (subAgentMatch) {
    const scopeName = resolveScopeName(subAgentMatch[1]);
    const agentName = resolveAgentName(subAgentMatch[2]);
    return {
      title: 'Scoped Agent Memory',
      scopeLabel: `${scopeName} · ${agentName}`,
      badge: 'Scoped',
      isReadOnly: false,
      description: `Memory private to ${agentName} when working in ${scopeName}.`,
      bytes
    };
  }

  const subMatch = /^subprojects\/([^/]+)\/(INSTRUCTIONS|MEMORY)\.md$/.exec(path);
  if (subMatch) {
    const scopeName = resolveScopeName(subMatch[1]);
    const isInstructions = subMatch[2] === 'INSTRUCTIONS';
    return {
      title: isInstructions ? 'Subproject Instructions' : 'Subproject Memory',
      scopeLabel: scopeName,
      badge: 'Subproject',
      isReadOnly: false,
      description: isInstructions
        ? `Standing instructions scoped to ${scopeName}.`
        : `Curated decisions scoped to ${scopeName}.`,
      bytes
    };
  }

  const agentMatch = /^agents\/([^/]+)\/(IDENTITY|MEMORY)\.md$/.exec(path);
  if (agentMatch) {
    const agentName = resolveAgentName(agentMatch[1]);
    if (agentMatch[2] === 'IDENTITY') {
      return {
        title: 'Agent Identity',
        scopeLabel: `${agentName} · Snapshotted`,
        badge: 'Read-only',
        isReadOnly: true,
        description: 'Identity snapshot captured when this conversation was created.',
        bytes
      };
    }
    return {
      title: 'Agent Private Memory',
      scopeLabel: agentName,
      badge: 'Agent',
      isReadOnly: false,
      description: `Durable notes private to ${agentName} in this project.`,
      bytes
    };
  }

  return {
    title: path,
    scopeLabel: 'Workspace',
    badge: isReadOnly ? 'Read-only' : 'Memory',
    isReadOnly,
    description: 'Workspace curated file memory.',
    bytes
  };
}

export function readStoredModelPref(
  projectId: string
): { connectionId?: string; model?: string; thinkingLevel?: ThinkingLevel } | null {
  try {
    if (!projectId || typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(`orchestra.workspace.model.${projectId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const out: { connectionId?: string; model?: string; thinkingLevel?: ThinkingLevel } = {};
    if (typeof parsed.connectionId === 'string') out.connectionId = parsed.connectionId;
    if (typeof parsed.model === 'string') out.model = parsed.model;
    if (isValidThinkingLevel(parsed.thinkingLevel)) out.thinkingLevel = parsed.thinkingLevel;
    return out;
  } catch {
    return null;
  }
}

export function writeStoredModelPref(
  projectId: string,
  connectionId: string,
  model: string,
  thinkingLevel?: ThinkingLevel
): void {
  try {
    if (!projectId || typeof window === 'undefined' || !window.localStorage) return;
    const existing = thinkingLevel === undefined ? readStoredModelPref(projectId) : null;
    const effectiveThinking = thinkingLevel ?? existing?.thinkingLevel;
    window.localStorage.setItem(
      `orchestra.workspace.model.${projectId}`,
      JSON.stringify({
        connectionId,
        model,
        ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {})
      })
    );
  } catch {
    // Ignore storage quota / security errors
  }
}

export function scheduleFrame(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(fn);
  } else {
    setTimeout(fn, 0);
  }
}

export function readStoredPermissions(projectId: string): { allowEdits: boolean; allowCommands: boolean } {
  try {
    if (!projectId || typeof window === 'undefined' || !window.localStorage) {
      return { allowEdits: false, allowCommands: false };
    }
    const raw = window.localStorage.getItem(`orchestra.workspace.permissions.${projectId}`);
    if (!raw) return { allowEdits: false, allowCommands: false };
    const parsed = JSON.parse(raw);
    return {
      allowEdits: parsed?.allowEdits === true,
      allowCommands: parsed?.allowEdits === true && parsed?.allowCommands === true
    };
  } catch {
    return { allowEdits: false, allowCommands: false };
  }
}

export function writeStoredPermissions(
  projectId: string,
  perms: { allowEdits: boolean; allowCommands: boolean }
): void {
  try {
    if (!projectId || typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      `orchestra.workspace.permissions.${projectId}`,
      JSON.stringify({
        allowEdits: Boolean(perms.allowEdits),
        allowCommands: Boolean(perms.allowEdits && perms.allowCommands)
      })
    );
  } catch {
    // Ignore storage quota / security errors
  }
}

export function readDismissedHostNotice(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem('orchestra.workspace.dismissedHostNotice') === '1';
  } catch {
    return false;
  }
}

export function writeDismissedHostNotice(dismissed: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (dismissed) {
      window.localStorage.setItem('orchestra.workspace.dismissedHostNotice', '1');
    } else {
      window.localStorage.removeItem('orchestra.workspace.dismissedHostNotice');
    }
  } catch {
    // Ignore storage quota / security errors
  }
}

export function readDismissedTurnErrors(sessionId: string): string[] {
  try {
    if (!sessionId || typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(`orchestra.workspace.dismissedErrors.${sessionId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function writeDismissedTurnErrors(sessionId: string, ids: string[]): void {
  try {
    if (!sessionId || typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      `orchestra.workspace.dismissedErrors.${sessionId}`,
      JSON.stringify(ids.slice(-100))
    );
  } catch {
    // Ignore storage quota / security errors
  }
}
