import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import {
 MessageSquare, X, Plus, Send, Square, Sparkles, Shield, Package,
 ChevronRight, ChevronDown, Loader2, ExternalLink, Terminal, Check, AlertCircle, Brain,
 Trash2, Search, SlidersHorizontal, ArrowLeft, RotateCw, CheckCircle2, Zap,
 GitFork, Pencil, BookOpen, Copy, Minimize2, Hash, PanelLeftClose, PanelLeftOpen
} from 'lucide-react';
import { useAttachmentState, AttachmentInput, MessageAttachments } from './attachments.js';
import { isSubagent, SubagentCard, getSubagentActivityText, parseSubagentInfo, formatToolData } from './subagent.js';
import { Markdown } from './markdown.js';
import { VoiceButton } from './voice.js';
import { thinkingLevels, thinkingLabel, ago, short, cx, modelsFor, subscribeSse, onInvalidate, imagePayload, type Item } from './lib.js';
import { ThinkingBlock } from './session-view.js';
import { Status, Dot, Modal, Confirm } from './ui.js';
import { AdminActionCard, PendingApprovalsDock } from './admin-approval-card.js';
import { useChatScroll } from './chat-scroll.js';

type Api = (path: string, method?: string, data?: any) => Promise<any>;
const label = (v?: string) => v ? v.replaceAll('_', ' ').replace(/^\w/, x => x.toUpperCase()) : '';

export type ThreadNode = Item & {
 children: ThreadNode[];
};

export function buildThreadTree(threads: Item[]): ThreadNode[] {
 const nodeMap = new Map<string, ThreadNode>();
 for (const t of threads) {
  nodeMap.set(t.id, { ...t, children: [] });
 }
 const roots: ThreadNode[] = [];
 for (const t of threads) {
  const node = nodeMap.get(t.id)!;
  if (t.parentThreadId && nodeMap.has(t.parentThreadId)) {
   nodeMap.get(t.parentThreadId)!.children.push(node);
  } else {
   roots.push(node);
  }
 }
 return roots;
}

export function groupThreadsByDate(threads: Item[], query = '') {
 const q = query.trim().toLowerCase();
 const roots = buildThreadTree(threads);

 const sortNodes = (nodes: ThreadNode[]) => {
  nodes.sort((a, b) => {
   const tb = new Date(b.updated || b.created || 0).getTime();
   const ta = new Date(a.updated || a.created || 0).getTime();
   return tb - ta;
  });
  for (const n of nodes) {
   if (n.children.length) sortNodes(n.children);
  }
 };
 sortNodes(roots);

 const filterNode = (node: ThreadNode): boolean => {
  if (!q) return true;
  if ((node.title || '').toLowerCase().includes(q)) return true;
  return node.children.some(child => filterNode(child));
 };

 const filteredRoots = roots.filter(filterNode);

 const now = new Date();
 const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
 const startOfYesterday = startOfToday - 86400000;
 const startOf7Days = startOfToday - 6 * 86400000;

 const today: ThreadNode[] = [];
 const yesterday: ThreadNode[] = [];
 const past7Days: ThreadNode[] = [];
 const older: ThreadNode[] = [];

 for (const t of filteredRoots) {
  const time = new Date(t.updated || t.created || 0).getTime();
  if (time >= startOfToday) today.push(t);
  else if (time >= startOfYesterday) yesterday.push(t);
  else if (time >= startOf7Days) past7Days.push(t);
  else older.push(t);
 }

 const groups: { title: string; items: ThreadNode[] }[] = [];
 if (today.length) groups.push({ title: 'Today', items: today });
 if (yesterday.length) groups.push({ title: 'Yesterday', items: yesterday });
 if (past7Days.length) groups.push({ title: 'Previous 7 days', items: past7Days });
 if (older.length) groups.push({ title: 'Older', items: older });
 return groups;
}

export function SystemAssistantPage({
 api,
 me,
 state,
 catalog,
 context = {},
 onJob,
 refresh,
 initialThreadId,
 onSelectThread
}: {
 api: Api;
 me: Item;
 state: Item;
 catalog: Item[];
 context?: Item;
 onJob: (id: string) => void;
 refresh: () => Promise<void>;
 initialThreadId?: string;
 onSelectThread?: (id: string | null) => void;
}) {
 const [tab, setTab] = useState<'chat' | 'skills' | 'approvals' | 'plugins' | 'work'>('chat');
 const [sidebarOpen, setSidebarOpen] = useState(true);
 const [data, setData] = useState<Item>({ threads: [], runs: [], actions: [], plugins: [], selfJobs: [], deployments: [], skills: [] });
 const [thread, setThread] = useState(initialThreadId || '');
 const [chat, setChat] = useState<Item>({ messages: [], runs: [], actions: [] });
 const [message, setMessage] = useState('');
 const [searchQuery, setSearchQuery] = useState('');
 const [approvalsFilter, setApprovalsFilter] = useState<'all' | 'pending' | 'completed'>('all');
 const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<string | null>(null);
 const [confirmDeleteActionId, setConfirmDeleteActionId] = useState<string | null>(null);
 const [confirmDeleteMessageId, setConfirmDeleteMessageId] = useState<string | null>(null);
 const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
 const [editingText, setEditingText] = useState('');
 const [forkModal, setForkModal] = useState<{ threadId: string; messageId?: string; title: string } | null>(null);
 const [expandedThreads, setExpandedThreads] = useState<Record<string, boolean>>({});
 const [compactModal, setCompactModal] = useState(false);
 const [compactInstructions, setCompactInstructions] = useState('');
 const [compacting, setCompacting] = useState(false);
 const [successNotice, setSuccessNotice] = useState<string | null>(null);

 const [newSkillModal, setNewSkillModal] = useState(false);
 const [skillName, setSkillName] = useState('');
 const [skillDesc, setSkillDesc] = useState('');
 const [skillContent, setSkillContent] = useState('');
 const [skillProject, setSkillProject] = useState('');
 const [skillActive, setSkillActive] = useState(true);

 const [connection, setConnection] = useState(localStorage.getItem('orchestra.admin.connection') || '');
 const [model, setModel] = useState(localStorage.getItem('orchestra.admin.model') || '');
 const [thinkingLevel, setThinkingLevel] = useState(localStorage.getItem('orchestra.admin.thinkingLevel') || 'off');
 const [error, setError] = useState('');
 const [busy, setBusy] = useState(false);
 const [decidingActionId, setDecidingActionId] = useState<string | null>(null);
 const [restartNotice, setRestartNotice] = useState<string | null>(null);
 const restartPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
 const [source, setSource] = useState('');
 const [pluginName, setPluginName] = useState('');
 const [content, setContent] = useState('');
 const [localCatalog, setLocalCatalog] = useState<Item[]>(catalog || []);
 const [actionLogs, setActionLogs] = useState<Record<string, { loading?: boolean; log?: string; error?: string }>>({});
 const [skillContents, setSkillContents] = useState<Record<string, { loading?: boolean; content?: string; error?: string }>>({});
 const attachmentState = useAttachmentState();
 const end = useRef<HTMLDivElement>(null);

 const {
  streamWrapRef,
  streamInnerRef,
  isAtBottomRef,
  handleStreamScroll,
  handleStreamWheel,
  scrollToBottom,
  ScrollToBottomButton
 } = useChatScroll([
  chat.messages.length,
  chat.runs.at(-1)?.events?.length,
  chat.actions?.length || 0,
  data.actions.length,
  tab,
  thread
 ]);

 // Sync thread only when the external initialThreadId prop actually changes
 const prevInitialThreadIdRef = useRef(initialThreadId);
 useEffect(() => {
  if (initialThreadId !== prevInitialThreadIdRef.current) {
   prevInitialThreadIdRef.current = initialThreadId;
   if (initialThreadId !== undefined && initialThreadId !== thread) {
    setThread(initialThreadId);
    scrollToBottom(false);
   }
  }
 }, [initialThreadId, thread, scrollToBottom]);

 const loadSnapshot = useCallback(async () => {
  try {
   const d = await api('/admin?view=summary');
   setData(d);
  } catch (e: any) {
   setError(e.message);
  }
 }, [api]);

 const activeThreadRef = useRef(thread);
 activeThreadRef.current = thread;

 const loadThread = useCallback(async (targetId?: string) => {
  const tid = targetId ?? thread;
  if (!tid) return;
  try {
   const c = await api(`/admin/threads/${tid}?view=summary&coalesce=1`);
   if (activeThreadRef.current && activeThreadRef.current !== tid) return;
   setChat(c);
  } catch (e: any) {
   if (!activeThreadRef.current || activeThreadRef.current === tid) {
    setError(e.message);
   }
  }
 }, [api, thread]);

 const load = useCallback(async () => {
  await Promise.all([loadSnapshot(), thread ? loadThread(thread) : Promise.resolve()]);
 }, [loadSnapshot, loadThread, thread]);

 const loadActionLog = useCallback(async (actionId: string) => {
  setActionLogs(prev => {
   if (prev[actionId]?.log !== undefined || prev[actionId]?.loading) return prev;
   return { ...prev, [actionId]: { loading: true } };
  });
  try {
   const res = await api(`/admin/actions/${actionId}/log`);
   setActionLogs(prev => ({ ...prev, [actionId]: { log: res.log || '', loading: false } }));
  } catch (e: any) {
   setActionLogs(prev => ({ ...prev, [actionId]: { error: e.message, loading: false } }));
  }
 }, [api]);

 const loadSkillContent = useCallback(async (skillId: string) => {
  setSkillContents(prev => {
   if (prev[skillId]?.content !== undefined || prev[skillId]?.loading) return prev;
   return { ...prev, [skillId]: { loading: true } };
  });
  try {
   const res = await api(`/resources/${skillId}`);
   setSkillContents(prev => ({ ...prev, [skillId]: { content: res.content || '', loading: false } }));
  } catch (e: any) {
   setSkillContents(prev => ({ ...prev, [skillId]: { error: e.message, loading: false } }));
  }
 }, [api]);

 useEffect(() => {
  void loadSnapshot();
  const offInvalidate = onInvalidate(
   ['adminThreads', 'adminRuns', 'adminActions', 'releases', 'adminPlugins', 'jobs', 'resources'],
   () => { void loadSnapshot(); }
  );
  return () => offInvalidate();
 }, [loadSnapshot]);

 useEffect(() => () => {
  if (restartPollRef.current) clearInterval(restartPollRef.current);
 }, []);

 useEffect(() => {
  if (!thread) return;
  let sseConnected = false;
  let seenReady = false;
  void loadThread(thread);
  const unsubscribe = subscribeSse(`/api/admin/threads/${thread}/events`, {
   onStatusChange: (connected) => { sseConnected = connected; },
   onEvent: (eventName, payload) => {
    if (eventName === 'ready') {
     if (seenReady) {
      void loadThread(thread);
      void loadSnapshot();
     }
     seenReady = true;
     return;
    }
    if (eventName === 'thread_update') {
     void loadThread(thread);
     if (payload?.kind === 'adminActions' || payload?.kind === 'releases') {
      void loadSnapshot();
     }
     return;
    }
    if (eventName === 'run_event' && payload?.runId) {
     setChat((prev: Item) => {
      const runs = Array.isArray(prev.runs) ? prev.runs : [];
      const idx = runs.findIndex((r: Item) => r.id === payload.runId);
      const ev = { seq: payload.seq, job: payload.runId, type: payload.type, data: payload.data, created: payload.created };
      if (idx === -1) {
       return { ...prev, runs: [...runs, { id: payload.runId, threadId: thread, status: 'running', created: payload.created, events: [ev] }] };
      }
      const existing = runs[idx];
      const existingEvents = Array.isArray(existing.events) ? existing.events : [];
      if (typeof ev.seq === 'number' && existingEvents.some((x: any) => x.seq === ev.seq)) return prev;
      const updatedRuns = [...runs];
      updatedRuns[idx] = { ...existing, events: [...existingEvents, ev] };
      return { ...prev, runs: updatedRuns };
     });
    }
   }
  });
  const fallbackTimer = setInterval(() => {
   if (!sseConnected && document.visibilityState === 'visible') {
    void load();
   }
  }, 30000);
  return () => {
   unsubscribe();
   clearInterval(fallbackTimer);
  };
 }, [thread, loadThread, load]);



 const connections = state.connections.filter((c: Item) => c.status === 'connected' && (c.ownerId === me.id || c.shared));
 const selected = connections.find((c: Item) => c.id === connection) || connections[0];

 const getJobsForRun = (runId?: string) => {
  if (!runId) return [];
  const found: Item[] = [];
  const seen = new Set<string>();
  for (const j of (state.jobs || [])) {
   if (j.adminRunId === runId && !seen.has(j.id)) {
    seen.add(j.id);
    found.push(j);
   }
  }
  for (const j of (data.selfJobs || [])) {
   if (j.adminRunId === runId && !seen.has(j.id)) {
    seen.add(j.id);
    found.push(j);
   }
  }
  return found;
 };

 useEffect(() => {
  if (connections.length > 0 && (!connection || !connections.some((c: Item) => c.id === connection))) {
   const fallback = connections[0].id;
   setConnection(fallback);
   localStorage.setItem('orchestra.admin.connection', fallback);
  }
 }, [connections, connection]);

 const syncedThreadRef = useRef<string | null>(null);
 useEffect(() => {
  if (thread && thread !== syncedThreadRef.current && data.threads?.length) {
   const found = data.threads.find((t: Item) => t.id === thread);
   if (found) {
    syncedThreadRef.current = thread;
    if (found.connectionId && connections.some((c: Item) => c.id === found.connectionId)) {
     setConnection(found.connectionId);
     localStorage.setItem('orchestra.admin.connection', found.connectionId);
    }
    if (found.model) {
     setModel(found.model);
     localStorage.setItem('orchestra.admin.model', found.model);
    }
    if (found.thinkingLevel) {
     setThinkingLevel(found.thinkingLevel);
     localStorage.setItem('orchestra.admin.thinkingLevel', found.thinkingLevel);
    }
   }
  }
 }, [thread, data.threads, connections]);

 useEffect(() => { if (catalog?.length) setLocalCatalog(catalog); }, [catalog]);
 useEffect(() => {
  if (selected?.provider && (!localCatalog.length || !localCatalog.some(p => p.id === selected.provider))) {
   void api('/providers').then(p => { if (Array.isArray(p) && p.length) setLocalCatalog(p); }).catch(() => {});
  }
 }, [api, selected?.provider]);

 const activeCatalog = localCatalog.length ? localCatalog : catalog;
 const models: Item[] = modelsFor(selected, activeCatalog);

 useEffect(() => {
  if (selected && models.length > 0 && (!model || !models.some(m => m.id === model))) {
   const first = models[0]?.id || '';
   if (first) {
    setModel(first);
    localStorage.setItem('orchestra.admin.model', first);
   }
  }
 }, [selected?.id, models.length]);

 const running = chat.runs.some((r: Item) => r.status === 'running');
 const pending = data.actions.filter((a: Item) => a.status === 'awaiting_approval');
 const threadActions = useMemo(() => {
  if (!thread) return [];
  const map = new Map<string, Item>();
  const rank = (a: Item) => {
   const ts = new Date(a.resolved || a.started || a.updated || a.created || 0).getTime() || 0;
   const terminalBonus = a.status && a.status !== 'awaiting_approval' ? 1 : 0;
   return ts * 10 + terminalBonus;
  };
  for (const a of (data.actions || [])) {
   if (a.threadId !== thread) continue;
   map.set(a.id, a);
  }
  for (const a of (chat.actions || [])) {
   if (a.threadId && a.threadId !== thread) continue;
   const prev = map.get(a.id);
   if (!prev || rank(a) >= rank(prev)) {
    map.set(a.id, { ...prev, ...a, releaseSummary: a.releaseSummary || prev?.releaseSummary });
   }
  }
  return Array.from(map.values()).sort((a: Item, b: Item) =>
   String(a.created || '').localeCompare(String(b.created || ''))
  );
 }, [thread, chat.actions, data.actions]);

 const perform = async (fn: () => Promise<any>) => {
  setBusy(true); setError('');
  try {
   await fn();
   await load();
   await refresh();
  } catch (e: any) {
   setError(e.message);
  } finally {
   setBusy(false);
  }
 };

 const selectThread = (id: string) => {
  setThread(id);
  onSelectThread?.(id || null);
  const found = data.threads.find((t: Item) => t.id === id);
  if (found?.thinkingLevel) {
   setThinkingLevel(found.thinkingLevel);
   localStorage.setItem('orchestra.admin.thinkingLevel', found.thinkingLevel);
  }
  if (found?.connectionId) {
   setConnection(found.connectionId);
   localStorage.setItem('orchestra.admin.connection', found.connectionId);
  }
  if (found?.model) {
   setModel(found.model);
   localStorage.setItem('orchestra.admin.model', found.model);
  }
  setChat({ messages: [], runs: [], actions: [] });
  scrollToBottom(false);
 };

 const createThread = async () => {
  setBusy(true); setError('');
  try {
   const t = await api('/admin/threads', 'POST', {});
   await load();
   selectThread(t.id);
  } catch (e: any) {
   setError(e.message);
  } finally {
   setBusy(false);
  }
 };

 const deleteThread = async (id: string) => {
  setBusy(true); setError('');
  try {
   await api(`/admin/threads/${id}`, 'DELETE');
   if (thread === id) {
    const remaining = data.threads.filter((t: Item) => t.id !== id);
    if (remaining.length) {
     selectThread(remaining[0].id);
    } else {
     setThread('');
     onSelectThread?.(null);
     setChat({ messages: [], runs: [] });
    }
   }
   await load();
  } catch (e: any) {
   setError(e.message);
  } finally {
   setBusy(false);
   setConfirmDeleteThreadId(null);
  }
 };

 const saveEditedMessage = async (messageId: string) => {
  if (!thread || !editingText.trim()) return;
  setBusy(true); setError('');
  try {
   await api(`/admin/threads/${thread}/messages/${messageId}`, 'PATCH', { text: editingText.trim() });
   setChat(prev => ({
    ...prev,
    messages: prev.messages.map((item: Item) => item.id === messageId ? { ...item, text: editingText.trim() } : item)
   }));
   setEditingMessageId(null);
   await load();
  } catch (e: any) {
   setError(e.message);
  } finally {
   setBusy(false);
  }
 };

 const deleteMessage = async (messageId: string) => {
  if (!thread) return;
  setBusy(true); setError('');
  try {
   await api(`/admin/threads/${thread}/messages/${messageId}`, 'DELETE');
   setChat(prev => ({
    ...prev,
    messages: prev.messages.filter((item: Item) => item.id !== messageId)
   }));
   setConfirmDeleteMessageId(null);
   await load();
  } catch (e: any) {
   setError(e.message);
  } finally {
   setBusy(false);
  }
 };

 const openForkModal = (targetThreadId: string, targetMessageId?: string) => {
  const t = data.threads.find((x: Item) => x.id === targetThreadId);
  const baseTitle = t?.title || 'Conversation';
  setForkModal({
   threadId: targetThreadId,
   messageId: targetMessageId,
   title: `Fork of ${baseTitle}`
  });
 };

 const handleForkSubmit = async () => {
  if (!forkModal) return;
  setBusy(true); setError('');
  try {
   const forked = await api(`/admin/threads/${forkModal.threadId}/fork`, 'POST', {
    title: forkModal.title.trim() || undefined,
    messageId: forkModal.messageId || undefined
   });
   setExpandedThreads(prev => ({ ...prev, [forkModal.threadId]: true }));
   setForkModal(null);
   await load();
   selectThread(forked.id);
  } catch (e: any) {
   setError(e.message);
  } finally {
   setBusy(false);
  }
 };

 const formatTokenCount = (num: number): string => {
  if (!num || num < 0) return '0';
  if (num < 1000) return String(num);
  if (num < 1000000) return (num / 1000).toFixed(num >= 10000 ? 1 : 1).replace(/\.0$/, '') + 'k';
  return (num / 1000000).toFixed(2).replace(/\.00$/, '') + 'M';
 };

 const handleCompact = async () => {
  if (!thread) return;
  setCompacting(true);
  try {
   const res = await api(`/admin/threads/${thread}/compact`, 'POST', {
    instructions: compactInstructions.trim() || undefined,
    connectionId: selected?.id || connection,
    model
   });
   setCompactModal(false);
   setCompactInstructions('');
   const beforeStr = res.tokensBefore ? `${formatTokenCount(res.tokensBefore)} tokens summarized` : 'history summarized';
   setSuccessNotice(`Context compacted: ${beforeStr}`);
   const refreshed = await api(`/admin/threads/${thread}?view=summary&coalesce=1`);
   setChat(refreshed);
   setTimeout(() => setSuccessNotice(null), 6000);
  } catch (err: any) {
   alert('Compaction failed: ' + (err?.message || err));
  } finally {
   setCompacting(false);
  }
 };

 const createSkill = async () => {
  setBusy(true); setError('');
  try {
   const res = await api('/resources', 'POST', {
    name: skillName.trim(),
    description: skillDesc.trim(),
    kind: 'skill',
    content: skillContent.trim(),
    projectId: skillProject || undefined
   });
   if (skillActive) {
    await api(`/resources/${res.id}/activate`, 'POST', {});
   }
   setNewSkillModal(false);
   setSkillName('');
   setSkillDesc('');
   setSkillContent('');
   setSkillProject('');
   setSkillActive(true);
   await load();
  } catch (e: any) {
   setError(e.message);
  } finally {
   setBusy(false);
  }
 };

 // Auto-expand ancestors of active thread
 useEffect(() => {
  if (!thread || !data.threads?.length) return;
  const threadMap = new Map<string, Item>(data.threads.map((t: Item) => [t.id, t]));
  let cur = threadMap.get(thread);
  const toExpand: Record<string, boolean> = {};
  while (cur && cur.parentThreadId) {
   toExpand[cur.parentThreadId] = true;
   cur = threadMap.get(cur.parentThreadId);
  }
  if (Object.keys(toExpand).length > 0) {
   setExpandedThreads(prev => ({ ...prev, ...toExpand }));
  }
 }, [thread, data.threads]);

 const isNodeExpanded = (nodeId: string, nodeChildren: ThreadNode[]) => {
  if (searchQuery.trim()) {
   const q = searchQuery.trim().toLowerCase();
   const hasMatchingDescendant = (n: ThreadNode): boolean => {
    if ((n.title || '').toLowerCase().includes(q)) return true;
    return n.children.some(hasMatchingDescendant);
   };
   if (nodeChildren.some(hasMatchingDescendant)) return true;
  }
  return expandedThreads[nodeId] ?? false;
 };

 const renderThreadNode = (node: ThreadNode, depth = 0): React.ReactNode => {
  const hasChildren = node.children.length > 0;
  const isExpanded = isNodeExpanded(node.id, node.children);
  const isActive = node.id === thread;

  return (
   <div key={node.id} className="assistant-thread-tree-node">
    <div
     role="button"
     tabIndex={0}
     className={`assistant-thread-btn ${isActive ? 'active' : ''}`}
     onClick={() => selectThread(node.id)}
     onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectThread(node.id); } }}
     style={{ paddingLeft: depth > 0 ? `${depth * 12 + 6}px` : undefined }}
    >
     {hasChildren ? (
      <button
       type="button"
       className="assistant-chevron-btn"
       title={isExpanded ? 'Collapse forked sessions' : 'Expand forked sessions'}
       onClick={e => {
        e.stopPropagation();
        setExpandedThreads(prev => ({ ...prev, [node.id]: !isExpanded }));
       }}
      >
       {isExpanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
      </button>
     ) : depth > 0 ? (
      <GitFork size={12} style={{ flexShrink: 0, marginTop: 2, color: 'var(--muted)', transform: 'rotate(90deg)' }}/>
     ) : (
      <MessageSquare size={13} style={{ flexShrink: 0, marginTop: 2 }}/>
     )}

     <div className="assistant-thread-info">
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
       <span className="assistant-thread-title">{node.title || 'Conversation'}</span>
       {hasChildren && (
        <span className="assistant-fork-badge" title={`${node.children.length} forked session${node.children.length === 1 ? '' : 's'}`}>
         <GitFork size={9}/>
         <span>{node.children.length}</span>
        </span>
       )}
      </div>
      <span className="assistant-thread-date">{ago(node.updated || node.created)}</span>
     </div>

     <div className="assistant-thread-actions">
      <button
       type="button"
       className="assistant-thread-action-btn"
       title="Fork conversation"
       onClick={e => {
        e.stopPropagation();
        openForkModal(node.id);
       }}
      >
       <GitFork size={12}/>
      </button>
      <button
       type="button"
       className="assistant-thread-action-btn del"
       title="Delete conversation"
       onClick={e => {
        e.stopPropagation();
        setConfirmDeleteThreadId(node.id);
       }}
      >
       <Trash2 size={12}/>
      </button>
     </div>
    </div>

    {hasChildren && isExpanded && (
     <div className="assistant-thread-children">
      {node.children.map(child => renderThreadNode(child, depth + 1))}
     </div>
    )}
   </div>
  );
 };

 const deleteAction = async (id: string) => {
  setBusy(true); setError('');
  try {
   await api(`/admin/actions/${id}`, 'DELETE');
   await load();
  } catch (e: any) {
   setError(e.message);
  } finally {
   setBusy(false);
   setConfirmDeleteActionId(null);
  }
 };

 const startRestartWatch = useCallback(() => {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return;
  if (restartPollRef.current) clearInterval(restartPollRef.current);
  let sawDown = false;
  let attempts = 0;
  restartPollRef.current = setInterval(async () => {
   attempts += 1;
   try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) {
     sawDown = true;
    } else if (sawDown) {
     if (restartPollRef.current) clearInterval(restartPollRef.current);
     restartPollRef.current = null;
     setRestartNotice(null);
     try { window.location.reload(); } catch {}
     return;
    }
   } catch {
    sawDown = true;
   }
   if (attempts >= 45) {
    if (restartPollRef.current) clearInterval(restartPollRef.current);
    restartPollRef.current = null;
   }
  }, 800);
 }, []);

 const decideAction = async (actionId: string, decision: 'approve' | 'reject') => {
  const target = threadActions.find((a: Item) => a.id === actionId) || data.actions.find((a: Item) => a.id === actionId);
  const kind = target?.action?.kind || target?.kind;
  const isRestartKind = decision === 'approve' && (kind === 'deploy' || kind === 'rollback');
  setDecidingActionId(actionId);
  setBusy(true);
  setError('');
  try {
   const result = await api(`/admin/actions/${actionId}/decision`, 'POST', { decision });
   if (result?.id) {
    setData((prev: Item) => ({
     ...prev,
     actions: (prev.actions || []).map((a: Item) => (a.id === result.id ? { ...a, ...result } : a)),
    }));
    setChat((prev: Item) => ({
     ...prev,
     actions: (prev.actions || []).map((a: Item) => (a.id === result.id ? { ...a, ...result } : a)),
    }));
   }
   if (isRestartKind && result?.status !== 'failed' && result?.status !== 'rejected') {
    setRestartNotice(
     kind === 'deploy'
      ? 'Deployment approved — activating the tested release and restarting Orchestra. This view will reload once the new build responds.'
      : 'Rollback approved — reverting active release and restarting Orchestra. This view will reload once the service responds.'
    );
    startRestartWatch();
   }
   await Promise.all([load().catch(() => {}), refresh().catch(() => {})]);
  } catch (e: any) {
   setError(e.message);
  } finally {
   setDecidingActionId(null);
   setBusy(false);
  }
 };

 const requestAction = (action: Item, reason: string) => perform(async () => {
  await api('/admin/actions', 'POST', { action, reason, ...(thread ? { threadId: thread } : {}) });
  if (tab !== 'chat') setTab('approvals');
 });

 const contextName = context.changeId
  ? state.changes.find((c: Item) => c.id === context.changeId)?.title
  : context.jobId
  ? state.jobs.find((j: Item) => j.id === context.jobId)?.title
  : context.projectId
  ? state.projects.find((p: Item) => p.id === context.projectId)?.name
  : label(context.page);

 const send = () => perform(async () => {
  let id = thread;
  if (!id) {
   const t = await api('/admin/threads', 'POST', {});
   id = t.id;
   setThread(id);
   onSelectThread?.(id);
  }
  const textMsg = message.trim() || (attachmentState.images.length || attachmentState.attachments.length ? '(Attached files)' : '');
  await api(`/admin/threads/${id}/messages`, 'POST', {
   message: textMsg,
   connectionId: selected?.id || connection,
   model,
   thinkingLevel,
   context,
   images: imagePayload(attachmentState.images),
   attachments: attachmentState.attachments
  });
  localStorage.setItem('orchestra.admin.connection', selected?.id || connection);
  localStorage.setItem('orchestra.admin.model', model);
  localStorage.setItem('orchestra.admin.thinkingLevel', thinkingLevel);
  setMessage('');
  attachmentState.clear();
  scrollToBottom(false);
  setChat(await api(`/admin/threads/${id}?view=summary&coalesce=1`));
 });

 type TimelineEntry =
  | { kind: 'message'; data: Item; created: string; role: string }
  | { kind: 'run'; data: Item; created: string; role: string }
  | { kind: 'action'; data: Item; created: string; role: string }
  | { kind: 'compaction'; data: Item; created: string; role: string };

 const timelineEntries = useMemo(() => {
  const completedAssistantRunIds = new Set(
   (chat.messages || []).filter((m: Item) => m.role === 'assistant' && m.runId).map((m: Item) => m.runId)
  );

  const unfinalizedRuns = (chat.runs || []).filter((r: Item) =>
   !completedAssistantRunIds.has(r.id) &&
   (r.status === 'running' || r.status === 'failed' || r.status === 'interrupted' || r.status === 'cancelled' ||
    r.events?.some((e: Item) => e.type === 'text' || e.type === 'result'))
  );
  const unfinalizedRunIds = new Set(unfinalizedRuns.map((r: Item) => r.id));

  const standaloneActions = threadActions.filter((a: Item) =>
   !a.runId || (!completedAssistantRunIds.has(a.runId) && !unfinalizedRunIds.has(a.runId))
  );

  const items: TimelineEntry[] = [
   ...(chat.messages || []).map((m: Item) => ({
    kind: 'message' as const,
    data: m,
    created: m.created || '',
    role: m.role || 'user'
   })),
   ...unfinalizedRuns.map((r: Item) => ({
    kind: 'run' as const,
    data: r,
    created: r.created || '',
    role: 'assistant'
   })),
   ...standaloneActions.map((a: Item) => ({
    kind: 'action' as const,
    data: a,
    created: a.created || '',
    role: 'assistant'
   })),
   ...(chat.compactions || []).map((c: Item) => ({
    kind: 'compaction' as const,
    data: c,
    created: c.timestamp || '',
    role: 'system'
   }))
  ];

  return items.sort((a, b) => {
   const ta = new Date(a.created || 0).getTime();
   const tb = new Date(b.created || 0).getTime();
   if (ta !== tb) return ta - tb;
   const diff = (a.created || '').localeCompare(b.created || '');
   if (diff !== 0) return diff;
   if (a.role === 'user' && b.role === 'assistant') return -1;
   if (a.role === 'assistant' && b.role === 'user') return 1;
   return 0;
  });
 }, [chat.messages, chat.runs, chat.compactions, threadActions]);

 const threadGroups = useMemo(() => groupThreadsByDate(data.threads, searchQuery), [data.threads, searchQuery]);

 const currentThread = data.threads.find((t: Item) => t.id === thread);

 const filteredActions = useMemo(() => {
  if (approvalsFilter === 'pending') {
   return data.actions.filter((a: Item) => a.status === 'awaiting_approval');
  }
  if (approvalsFilter === 'completed') {
   return data.actions.filter((a: Item) => a.status !== 'awaiting_approval');
  }
  return data.actions;
 }, [data.actions, approvalsFilter]);

 const renderMessageTurn = (m: Item) => {
  const linkedRun = m.runId ? chat.runs?.find((r: Item) => r.id === m.runId) : null;
  const runThinking = linkedRun?.events?.filter((e: Item) => e.type === 'thinking').map((e: Item) => e.data).join('');
  const associatedJobs = getJobsForRun(m.runId);
  const runActions = m.role === 'assistant' && m.runId
   ? threadActions.filter((a: Item) => a.runId === m.runId)
   : [];
  const isEditing = editingMessageId === m.id;
  return (
   <article key={`msg-${m.id}`} className={cx('turn', m.role === 'user' ? 'turn-user' : 'turn-agent', isEditing && 'editing')}>
    <header className="turn-meta">
     <span className="turn-author">{m.role === 'user' ? (me.name || 'Admin') : 'Assistant'}</span>
     {m.created && <span className="muted-meta">{ago(m.created)}</span>}
     <div className="turn-actions-bar">
      <button
       type="button"
       className="turn-action-btn"
       title="Fork conversation up to this message"
       onClick={() => openForkModal(thread, m.id)}
      >
       <GitFork size={11}/>
       <span>Fork</span>
      </button>
      <button
       type="button"
       className="turn-action-btn"
       title="Edit message"
       onClick={() => {
        setEditingMessageId(m.id);
        setEditingText(m.text || '');
       }}
      >
       <Pencil size={11}/>
       <span>Edit</span>
      </button>
      <button
       type="button"
       className="turn-action-btn turn-action-del"
       title="Delete message"
       onClick={() => setConfirmDeleteMessageId(m.id)}
      >
       <Trash2 size={11}/>
       <span>Delete</span>
      </button>
     </div>
    </header>
    {runThinking && <ThinkingBlock text={runThinking} isLive={false} defaultOpen={false}/>}
    {isEditing ? (
     <div className="message-edit-box">
      <textarea
       rows={4}
       value={editingText}
       onChange={e => setEditingText(e.target.value)}
       autoFocus
      />
      <div className="message-edit-actions">
       <button
        type="button"
        className="btn btn-xs btn-secondary"
        onClick={() => setEditingMessageId(null)}
       >
        Cancel
       </button>
       <button
        type="button"
        className="btn btn-xs btn-primary"
        disabled={busy || !editingText.trim()}
        onClick={() => void saveEditedMessage(m.id)}
       >
        <Send size={11}/>
        <span>Save & Send</span>
       </button>
      </div>
     </div>
    ) : (
     <>
      <Markdown>{m.text}</Markdown>
      <MessageAttachments images={m.images} attachments={m.attachments}/>
     </>
    )}
    {associatedJobs.length > 0 && (
     <div className="admin-session-cards stack-xs" style={{ marginTop: '0.75rem' }}>
      {associatedJobs.map((j: Item) => {
       const proj = state.projects?.find((p: Item) => p.id === j.projectId);
       const repo = state.repos?.find((r: Item) => r.id === j.repoId);
       return (
        <div key={j.id} className="admin-session-card">
         <div className="admin-session-card-left">
          <div className="admin-session-card-title-row">
           <Sparkles size={14} style={{ color: 'var(--accent)' }}/>
           <strong style={{ fontSize: '13px' }}>{j.title}</strong>
           <span className="tag tag-sm" style={{ textTransform: 'capitalize' }}>{j.status}</span>
          </div>
          <div className="admin-session-card-meta muted" style={{ fontSize: '12px' }}>
           <Dot status={j.status}/>
           <span>Project: <strong>{proj?.name || 'Orchestra'}</strong></span>
           {repo && <span>· Repo: <strong>{repo.name}</strong></span>}
           <span>· Kind: {j.kind}</span>
          </div>
         </div>
         <button
          type="button"
          className="btn btn-sm btn-primary"
          onClick={() => onJob(j.id)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
         >
          <span>Open Session</span>
          <ExternalLink size={12}/>
         </button>
        </div>
       );
      })}
     </div>
    )}
    {runActions.length > 0 && (
     <div className="assistant-turn-actions stack-xs">
      {runActions.map((a: Item) => (
       <AdminActionCard
        key={a.id}
        action={a}
        variant="inline"
        busy={busy}
        deciding={decidingActionId === a.id}
        actionLog={actionLogs[a.id]}
        onDecide={(id, decision) => void decideAction(id, decision)}
        onLoadLog={(id) => void loadActionLog(id)}
       />
      ))}
     </div>
    )}
   </article>
  );
 };

 const renderRunTurn = (r: Item) => {
  const thinkingText = r.events?.filter((e: Item) => e.type === 'thinking').map((e: Item) => e.data).join('');
  const textOutput = r.events?.filter((e: Item) => e.type === 'text').map((e: Item) => e.data).join('') || r.events?.find((e: Item) => e.type === 'result')?.data;
  const runActions = threadActions.filter((a: Item) => a.runId === r.id);
  const correlatedTools: Item[] = [];
  for (const e of r.events || []) {
   if (e.type === 'tool') {
    correlatedTools.push({ toolCallId: e.data?.toolCallId, name: e.data?.name || 'tool', args: e.data?.args, partialUpdate: '' });
   } else if (e.type === 'tool_update') {
    const id = e.data?.toolCallId;
    const target = correlatedTools.slice().reverse().find(t => id ? t.toolCallId === id : true);
    if (target) {
     if (e.data?.args) target.args = e.data.args;
     target.partialUpdate = e.data?.partialResult || (target.partialUpdate || '') + (typeof e.data?.update === 'string' ? e.data.update : JSON.stringify(e.data?.update || ''));
    }
   } else if (e.type === 'tool_result') {
    const id = e.data?.toolCallId;
    const target = correlatedTools.slice().reverse().find(t => id ? t.toolCallId === id : !t.result);
    if (target) {
     target.result = e.data?.result;
     target.isError = e.data?.isError;
     target.durationMs = e.data?.durationMs;
    } else {
     correlatedTools.push({ toolCallId: id, name: e.data?.name || 'tool', result: e.data?.result, isError: e.data?.isError, durationMs: e.data?.durationMs });
    }
   }
  }
  const lastEv = r.events?.at(-1);
  let activityLabel = 'Running…';
  if (lastEv?.type === 'thinking') activityLabel = 'Reasoning…';
  else if (correlatedTools.length > 0 && r.status === 'running') {
   const lastTool = correlatedTools[correlatedTools.length - 1];
   if (isSubagent(lastTool.name, lastTool.args)) {
    const subData = parseSubagentInfo(lastTool, true);
    if (subData) activityLabel = getSubagentActivityText(subData);
    else activityLabel = 'Subagent active…';
   } else {
    activityLabel = `Executing ${lastTool.name}…`;
   }
  }

  const activeRunJobs = getJobsForRun(r.id);

  return (
   <article key={`run-${r.id}`} className="turn turn-agent">
    <header className="turn-meta">
     <span className="turn-author">Assistant</span>
     {r.created && <span className="muted-meta">{ago(r.created)}</span>}
     <span className="muted-meta">
      {r.status === 'running' ? (
       <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
        <Loader2 size={12} className="spin tone-live-text"/>
        <span>{activityLabel}</span>
       </span>
      ) : (
       <Status value={r.status}/>
      )}
     </span>
    </header>

    {thinkingText && <ThinkingBlock text={thinkingText} isLive={r.status === 'running'} defaultOpen={r.status === 'running'}/>}

    {correlatedTools.length > 0 && (
     correlatedTools.length <= 2 ? (
      correlatedTools.map((tool, idx) => {
       if (isSubagent(tool.name, tool.args)) {
        return (
         <SubagentCard
          key={tool.toolCallId || idx}
          tool={tool}
          isRunning={!tool.result && r.status === 'running'}
          formatToolData={formatToolData}
         />
        );
       }
       return (
        <div key={tool.toolCallId || idx} className="admin-tool-pill">
         <Terminal size={11}/>
         <code>{tool.name}</code>
         {tool.args?.command && <small className="muted-meta">{tool.args.command}</small>}
         {tool.result && <Check size={11} className="tone-ok-text"/>}
        </div>
       );
      })
     ) : (
      <details className="assistant-tools-disclosure" open={r.status === 'running' ? true : undefined}>
       <summary className="assistant-tools-summary">
        <Terminal size={12}/>
        <span>Used {correlatedTools.length} tools ({correlatedTools.map(t => t.name).filter((v, i, a) => a.indexOf(v) === i).join(', ')})</span>
        <ChevronDown size={11} className="disclosure-chevron"/>
       </summary>
       <div className="assistant-tools-list">
        {correlatedTools.map((tool, idx) => {
         if (isSubagent(tool.name, tool.args)) {
          return (
           <SubagentCard
            key={tool.toolCallId || idx}
            tool={tool}
            isRunning={!tool.result && r.status === 'running'}
            formatToolData={formatToolData}
           />
          );
         }
         return (
          <div key={tool.toolCallId || idx} className="admin-tool-pill">
           <Terminal size={11}/>
           <code>{tool.name}</code>
           {tool.args?.command && <small className="muted-meta">{tool.args.command}</small>}
           {tool.result && <Check size={11} className="tone-ok-text"/>}
          </div>
         );
        })}
       </div>
      </details>
     )
    )}

    {textOutput && <Markdown>{textOutput}</Markdown>}
    {r.continuedByRunId && !r.error && <div className="muted-meta" style={{ fontSize: 12 }}>Continued automatically after service restart.</div>}
    {r.error && <div className="note note-bad">{r.error}</div>}
    {activeRunJobs.length > 0 && (
     <div className="admin-session-cards stack-xs" style={{ marginTop: '0.75rem' }}>
      {activeRunJobs.map((j: Item) => {
       const proj = state.projects?.find((p: Item) => p.id === j.projectId);
       const repo = state.repos?.find((r: Item) => r.id === j.repoId);
       return (
        <div key={j.id} className="admin-session-card">
         <div className="admin-session-card-left">
          <div className="admin-session-card-title-row">
           <Sparkles size={14} style={{ color: 'var(--accent)' }}/>
           <strong style={{ fontSize: '13px' }}>{j.title}</strong>
           <span className="tag tag-sm" style={{ textTransform: 'capitalize' }}>{j.status}</span>
          </div>
          <div className="admin-session-card-meta muted" style={{ fontSize: '12px' }}>
           <Dot status={j.status}/>
           <span>Project: <strong>{proj?.name || 'Orchestra'}</strong></span>
           {repo && <span>· Repo: <strong>{repo.name}</strong></span>}
           <span>· Kind: {j.kind}</span>
          </div>
         </div>
         <button
          type="button"
          className="btn btn-sm btn-primary"
          onClick={() => onJob(j.id)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
         >
          <span>Open Session</span>
          <ExternalLink size={12}/>
         </button>
        </div>
       );
      })}
     </div>
    )}
    {runActions.length > 0 && (
     <div className="assistant-turn-actions stack-xs">
      {runActions.map((a: Item) => (
       <AdminActionCard
        key={a.id}
        action={a}
        variant="inline"
        busy={busy}
        deciding={decidingActionId === a.id}
        actionLog={actionLogs[a.id]}
        onDecide={(id, decision) => void decideAction(id, decision)}
        onLoadLog={(id) => void loadActionLog(id)}
       />
      ))}
     </div>
    )}
   </article>
  );
 };

 const renderActionTurn = (a: Item) => {
  return (
   <article key={`action-${a.id}`} className="turn turn-agent turn-action">
    <header className="turn-meta">
     <span className="turn-author">Approval Request</span>
     {a.created && <span className="muted-meta">{ago(a.created)}</span>}
    </header>
    <AdminActionCard
     action={a}
     variant="inline"
     busy={busy}
     deciding={decidingActionId === a.id}
     actionLog={actionLogs[a.id]}
     onDecide={(id, decision) => void decideAction(id, decision)}
     onLoadLog={(id) => void loadActionLog(id)}
    />
   </article>
  );
 };

 const renderCompactionDivider = (c: Item) => {
  return (
   <div key={`compact-${c.id || c.timestamp}`} className="chat-compaction-divider">
    <div className="chat-compaction-divider-line"/>
    <div className="chat-compaction-badge" title={c.summary || 'Session history summarized to conserve context'}>
     <Minimize2 size={11}/>
     <span>Context compacted ({c.tokensBefore ? `${formatTokenCount(c.tokensBefore)} tokens summarized` : 'History summarized'})</span>
    </div>
    <div className="chat-compaction-divider-line"/>
   </div>
  );
 };

 return (
  <div className="assistant-page">
   {/* Left Sidebar: Past Chats ordered by date */}
   {sidebarOpen && (
    <aside className="assistant-sidebar">
     <div className="assistant-sidebar-top">
      <div className="row-title-line">
       <Sparkles size={15} className="tone-live-text"/>
       <strong style={{ fontSize: 13 }}>System Assistant</strong>
      </div>
      <button
       type="button"
       className="btn btn-primary btn-xs"
       onClick={() => void createThread()}
       disabled={busy}
       title="Start a new conversation"
       style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
      >
       <Plus size={12}/>
       <span>New</span>
      </button>
     </div>

     <div className="assistant-sidebar-search">
      <div className="search-box" style={{ width: '100%' }}>
       <Search size={12}/>
       <input
        placeholder="Search past chats…"
        value={searchQuery}
        onChange={e => setSearchQuery(e.target.value)}
        style={{ fontSize: 12 }}
       />
      </div>
     </div>

     <div className="assistant-threads-scroll">
      {threadGroups.length === 0 ? (
       <div style={{ padding: '1.5rem 1rem', textAlign: 'center' }} className="muted-meta">
        {searchQuery ? 'No matching conversations.' : 'No past conversations.'}
       </div>
      ) : (
       threadGroups.map(group => (
        <div key={group.title} className="assistant-group">
         <span className="assistant-group-title">{group.title}</span>
         {group.items.map(node => renderThreadNode(node))}
        </div>
       ))
      )}
     </div>
    </aside>
   )}

   {/* Right Main Pane */}
   <main className="assistant-main-pane">
    <header className="assistant-header">
     <div className="assistant-header-top">
      <div className="assistant-header-left">
       <button
        type="button"
        className="icon-btn"
        aria-label={sidebarOpen ? 'Hide past chats' : 'Show past chats'}
        title={sidebarOpen ? 'Hide past chats' : 'Show past chats'}
        onClick={() => setSidebarOpen(o => !o)}
       >
        {sidebarOpen ? <PanelLeftClose size={15}/> : <PanelLeftOpen size={15}/>}
       </button>

       <div className="assistant-header-title-wrap">
        <h1 className="assistant-header-title" title={currentThread?.title || 'System Assistant'}>
         {currentThread?.title || 'System Assistant'}
        </h1>
        {currentThread?.updated && (
         <span className="muted-meta assistant-header-time">
          {ago(currentThread.updated)}
         </span>
        )}
       </div>

       <button
        type="button"
        className="icon-btn"
        disabled={busy || !thread}
        title="Fork conversation into a new session"
        onClick={() => openForkModal(thread)}
       >
        <GitFork size={13}/>
       </button>
      </div>

      <nav className="assistant-header-tabs">
       {[
        { id: 'chat' as const, label: 'Chat', icon: MessageSquare },
        { id: 'skills' as const, label: 'Skills', count: data.skills?.filter((s: Item) => s.active)?.length || 0, icon: Sparkles },
        { id: 'approvals' as const, label: 'Approvals', count: pending.length, icon: Shield },
        { id: 'plugins' as const, label: 'Plugins', icon: Package },
        { id: 'work' as const, label: 'Runs', count: data.selfJobs?.length || 0, icon: Terminal }
       ].map(t => (
        <button
         key={t.id}
         type="button"
         className={cx('assistant-nav-tab', tab === t.id && 'active')}
         onClick={() => setTab(t.id)}
        >
         <t.icon size={13}/>
         <span>{t.label}</span>
         {t.count !== undefined && t.count > 0 && <span className="nav-badge">{t.count}</span>}
        </button>
       ))}
      </nav>
     </div>

     {tab === 'chat' && (
      <div className="assistant-sub-toolbar">
       <div className="assistant-sub-toolbar-left">
        <span className="muted-meta" style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
         <Sparkles size={11} style={{ color: 'var(--accent)' }}/>
         <span>System Assistant</span>
        </span>
       </div>

       <div className="assistant-sub-toolbar-right">
        <select
         aria-label="Model provider"
         className="select-compact assistant-provider-select"
         value={selected?.id || connection || ''}
         onChange={e => {
          const nextId = e.target.value;
          setConnection(nextId);
          localStorage.setItem('orchestra.admin.connection', nextId);
          const nextConn = connections.find((c: Item) => c.id === nextId);
          const nextModels = modelsFor(nextConn, activeCatalog);
          if (nextModels.length > 0) {
           const nextModel = nextModels[0]?.id || '';
           setModel(nextModel);
           localStorage.setItem('orchestra.admin.model', nextModel);
          }
         }}
         title={selected ? `Provider: ${selected.name || selected.provider}` : 'Select model provider'}
        >
         {connections.length === 0 ? (
          <option value="">No provider connected</option>
         ) : (
          connections.map((c: Item) => (
           <option key={c.id} value={c.id}>
            {c.name || c.provider}
           </option>
          ))
         )}
        </select>

        <select
         aria-label="Model"
         className="select-compact assistant-model-select"
         value={model}
         onChange={e => {
          const nextModel = e.target.value;
          setModel(nextModel);
          localStorage.setItem('orchestra.admin.model', nextModel);
         }}
         title={model ? `Model: ${models.find((m: Item) => m.id === model)?.name || model}` : 'Select model'}
        >
         {models.length === 0 ? (
          <option value="">No models available</option>
         ) : (
          models.map((m: Item) => (
           <option key={m.id} value={m.id}>
            {m.name || m.id}
           </option>
          ))
         )}
        </select>

        <select
         aria-label="Thinking effort"
         className="select-compact assistant-thinking-select"
         value={thinkingLevel}
         onChange={e => {
          const next = e.target.value;
          setThinkingLevel(next);
          localStorage.setItem('orchestra.admin.thinkingLevel', next);
         }}
         title={`Thinking effort: ${thinkingLabel[thinkingLevel] || thinkingLevel}`}
        >
         {thinkingLevels.map(v => <option key={v} value={v}>🧠 {thinkingLabel[v]}</option>)}
        </select>

        <button
         type="button"
         className={cx('assistant-mode-pill', chat.permissionMode === 'yolo' ? 'yolo' : 'manual')}
         title={chat.permissionMode === 'yolo' ? 'Auto-execution active (YOLO mode). Click to switch to manual approval.' : 'Manual approval mode. Click to switch to YOLO auto-execute.'}
         disabled={busy}
         onClick={() => {
          const nextMode = chat.permissionMode === 'yolo' ? 'manual' : 'yolo';
          void perform(async () => {
           let id = thread;
           if (!id) {
            const t = await api('/admin/threads', 'POST', {});
            id = t.id;
            setThread(id);
            onSelectThread?.(id);
           }
           await api(`/admin/threads/${id}`, 'PATCH', { permissionMode: nextMode });
           setChat(await api(`/admin/threads/${id}?view=summary&coalesce=1`));
          });
         }}
        >
         <Zap size={11}/>
         <span>{chat.permissionMode === 'yolo' ? 'YOLO' : 'Manual'}</span>
        </button>

        <button
         type="button"
         className="assistant-tokens-pill"
         disabled={busy || compacting || !thread || (chat.messages?.length || 0) === 0 || chat.runs?.some((r: Item) => r.status === 'running')}
         title={`Tokens: ${(chat.tokens?.total || 0).toLocaleString()} (Input: ${(chat.tokens?.input || 0).toLocaleString()}, Output: ${(chat.tokens?.output || 0).toLocaleString()}). Click to compact.`}
         onClick={() => setCompactModal(true)}
        >
         {compacting ? <Loader2 size={11} className="spin"/> : <Hash size={11} style={{ color: 'var(--accent)' }}/>}
         <span>{formatTokenCount(chat.tokens?.total || 0)}</span>
         <span className="assistant-tokens-compact-hint">Compact</span>
        </button>
       </div>
      </div>
     )}
    </header>

    {error && (
     <div className="note note-bad" style={{ margin: '6px 20px 0' }} role="alert">
      <AlertCircle size={14}/>
      <span style={{ flex: 1 }}>{error}</span>
      <button type="button" className="icon-btn" onClick={() => setError('')}><X size={13}/></button>
     </div>
    )}

    {successNotice && (
     <div className="note note-ok" style={{ margin: '6px 20px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }} role="status">
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
       <CheckCircle2 size={13}/>
       <span>{successNotice}</span>
      </span>
      <button type="button" className="icon-btn" onClick={() => setSuccessNotice(null)}><X size={13}/></button>
     </div>
    )}

    {restartNotice && (
     <div className="note note-warn assistant-restart-banner" role="status">
      <span className="assistant-restart-banner-text">
       <RotateCw size={13} className="spin" aria-hidden="true"/>
       <span>{restartNotice}</span>
      </span>
      <span className="assistant-restart-banner-actions">
       <button
        type="button"
        className="btn btn-xs"
        onClick={() => { try { window.location.reload(); } catch {} }}
       >
        Reload now
       </button>
       <button type="button" className="icon-btn" aria-label="Dismiss restart notice" onClick={() => setRestartNotice(null)}>
        <X size={13}/>
       </button>
      </span>
     </div>
    )}

    {/* Tab: Chat */}
    {tab === 'chat' && (
     <div className="assistant-chat-pane">
      <div className="assistant-stream-stage">
       <div
        ref={streamWrapRef}
        className="assistant-stream-wrap"
        onScroll={handleStreamScroll}
        onWheel={handleStreamWheel}
       >
        <div ref={streamInnerRef} className="assistant-stream-inner">
        {!timelineEntries.length && (
         <div className="card padded stack-sm" style={{ padding: '2rem 1.5rem', textAlign: 'center', maxWidth: 640, margin: '2rem auto' }}>
          <Sparkles size={24} style={{ margin: '0 auto', color: 'var(--accent)' }}/>
          <h2 style={{ fontSize: '15px', fontWeight: 650, margin: '4px 0' }}>How can System Assistant help you today?</h2>
          <p className="muted" style={{ fontSize: '13px', margin: '0 auto 1rem' }}>
           Orchestrate sessions across repositories, inspect host environment, adapt Orchestra, or manage agent skills.
          </p>
          <div className="admin-empty-prompts" style={{ width: '100%' }}>
           {[
            'Inspect active sessions and summarize current progress across projects.',
            'Review open change requests and check test evidence.',
            'List available agent skills and show how to use them.',
            'Create a new agent skill for deployment verification and health checks.',
            'Propose an improvement to Orchestra in a tracked session.'
           ].map(p => (
            <button key={p} type="button" className="prompt-suggestion" onClick={() => setMessage(p)}>
             <span>{p}</span><ChevronRight size={13}/>
            </button>
           ))}
          </div>
         </div>
        )}

        {timelineEntries.map((entry) => {
         if (entry.kind === 'message') {
          return renderMessageTurn(entry.data);
         } else if (entry.kind === 'run') {
          return renderRunTurn(entry.data);
         } else if (entry.kind === 'action') {
          return renderActionTurn(entry.data);
         } else if (entry.kind === 'compaction') {
          return renderCompactionDivider(entry.data);
         }
         return null;
        })}
        <div ref={end}/>
        </div>
       </div>

       <ScrollToBottomButton />
      </div>

      <PendingApprovalsDock
       pending={pending}
       currentThreadId={thread}
       decidingActionId={decidingActionId}
       busy={busy}
       onDecide={(id, decision) => void decideAction(id, decision)}
       onOpenApprovalsTab={() => setTab('approvals')}
       onOpenThread={(targetThreadId) => {
        selectThread(targetThreadId);
        setTab('chat');
       }}
      />

      <div className="assistant-composer-wrap">
       {editingMessageId && (
        <div className="assistant-composer-editing-banner">
         <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Pencil size={12} style={{ color: 'var(--accent)' }}/>
          <span>Editing previous message</span>
         </span>
         <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={() => {
           setEditingMessageId(null);
           setEditingText('');
          }}
         >
          Cancel edit
         </button>
        </div>
       )}
       <form
        className="assistant-composer-inner"
        onSubmit={e => {
         e.preventDefault();
         if (editingMessageId) {
          void saveEditedMessage(editingMessageId);
         } else {
          void send();
         }
        }}
        onDrop={attachmentState.handleDrop}
        onDragOver={e => e.preventDefault()}
       >
        <textarea
         rows={editingMessageId ? 3 : 2}
         placeholder={editingMessageId ? "Edit your message… (⌘Enter to save & send)" : "Instruct System Assistant… (⌘Enter to send)"}
         value={editingMessageId ? editingText : message}
         onChange={e => {
          if (editingMessageId) {
           setEditingText(e.target.value);
          } else {
           setMessage(e.target.value);
          }
         }}
         onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
           e.preventDefault();
           if (editingMessageId) {
            void saveEditedMessage(editingMessageId);
           } else {
            void send();
           }
          }
         }}
        />

        <div className="admin-composer-foot">
         <div className="toolbar-actions">
          {!editingMessageId && (
           <>
            <AttachmentInput
             images={attachmentState.images}
             attachments={attachmentState.attachments}
             onAdd={attachmentState.addFiles}
             onRemoveImage={attachmentState.removeImage}
             onRemoveAttachment={attachmentState.removeAttachment}
             disabled={busy}
            />
            <VoiceButton
             disabled={busy}
             onTranscript={chunk => setMessage(m => m ? `${m.trimEnd()} ${chunk}` : chunk)}
            />
           </>
          )}
         </div>
         {editingMessageId ? (
          <button
           type="submit"
           className="btn btn-sm btn-primary"
           disabled={busy || !editingText.trim()}
          >
           <Send size={12}/><span>Save & Send</span>
          </button>
         ) : running ? (
          <button
           type="button"
           className="btn btn-sm btn-danger"
           disabled={busy}
           onClick={() => void perform(() => api(`/admin/threads/${thread}/stop`, 'POST', {}))}
          >
           <Square size={12}/><span>Stop</span>
          </button>
         ) : (
          <button
           type="submit"
           className="btn btn-sm btn-primary"
           disabled={busy || (!message.trim() && !attachmentState.images.length && !attachmentState.attachments.length) || !selected || !model}
          >
           <Send size={12}/><span>Send</span>
          </button>
         )}
        </div>
       </form>
      </div>
     </div>
    )}
    {/* Tab: Approvals */}
    {tab === 'approvals' && (
     <div className="admin-scroll-pane stack-md" style={{ padding: '20px 24px', maxWidth: 960, margin: '0 auto', width: '100%' }}>
      <div className="section-bar">
       <div>
        <h2 style={{ fontSize: '15px', fontWeight: 650, margin: 0 }}>Privileged Actions & Approvals</h2>
        <small className="muted">Review, approve, or reject host commands and administrative actions proposed by assistants.</small>
       </div>
       <div className="toolbar-actions">
        <button
         type="button"
         className={`btn btn-sm ${approvalsFilter === 'all' ? 'btn-primary' : ''}`}
         onClick={() => setApprovalsFilter('all')}
        >
         All ({data.actions.length})
        </button>
        <button
         type="button"
         className={`btn btn-sm ${approvalsFilter === 'pending' ? 'btn-primary' : ''}`}
         onClick={() => setApprovalsFilter('pending')}
        >
         Pending ({pending.length})
        </button>
        <button
         type="button"
         className={`btn btn-sm ${approvalsFilter === 'completed' ? 'btn-primary' : ''}`}
         onClick={() => setApprovalsFilter('completed')}
        >
         Resolved ({data.actions.length - pending.length})
        </button>
       </div>
      </div>

      {!filteredActions.length ? (
       <div className="card padded" style={{ textAlign: 'center', padding: '2rem 1rem' }}>
        <Shield size={24} style={{ margin: '0 auto', color: 'var(--muted)' }}/>
        <p className="muted" style={{ marginTop: '0.5rem' }}>No actions found matching filter.</p>
       </div>
      ) : (
       filteredActions.map((a: Item) => (
        <AdminActionCard
         key={a.id}
         action={a}
         variant="list"
         busy={busy}
         deciding={decidingActionId === a.id}
         actionLog={actionLogs[a.id]}
         onDecide={(id, decision) => void decideAction(id, decision)}
         onDelete={(id) => setConfirmDeleteActionId(id)}
         onOpenThread={(targetThreadId) => {
          selectThread(targetThreadId);
          setTab('chat');
         }}
         onLoadLog={(id) => void loadActionLog(id)}
        />
       ))
      )}
     </div>
    )}

    {/* Tab: Plugins */}
    {tab === 'plugins' && (
     <div className="admin-scroll-pane stack-md" style={{ padding: '20px 24px', maxWidth: 960, margin: '0 auto', width: '100%' }}>
      <form className="card padded stack-xs" onSubmit={e => { e.preventDefault(); void requestAction({ kind: 'plugin_install', source }, `Install Pi package ${source}`); }}>
       <span className="field-label">Install Pi package</span>
       <input required placeholder="npm:@scope/pi-package@1.0.0" value={source} onChange={e => setSource(e.target.value)}/>
       <button type="submit" className="btn btn-sm btn-primary" disabled={busy} style={{ alignSelf: 'flex-start' }}>Request install</button>
      </form>

      <details className="card padded">
       <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>Draft custom TypeScript extension</summary>
       <form className="stack-xs" style={{ marginTop: 8 }} onSubmit={e => { e.preventDefault(); void perform(async () => { await api('/admin/plugins', 'POST', { name: pluginName, content }); setPluginName(''); setContent(''); }); }}>
        <input required placeholder="Extension name" value={pluginName} onChange={e => setPluginName(e.target.value)}/>
        <textarea required rows={5} value={content} onChange={e => setContent(e.target.value)} placeholder="export default function (pi) { … }"/>
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy} style={{ alignSelf: 'flex-start' }}>Save draft</button>
       </form>
      </details>

      <div className="stack-sm">
       <span className="field-label">Installed Pi Extensions & Packages</span>
       {!data.plugins.length && <p className="muted">No packages or extensions installed.</p>}
       {data.plugins.map((p: Item) => (
        <article key={p.id} className="card padded stack-xs">
         <div className="section-bar">
          <strong>{p.name}</strong>
          <span className="tag">{p.status}</span>
         </div>
         <div className="toolbar-actions">
          {p.name === 'npm:agy-pi' && p.status === 'enabled' && !connections.some((c: Item) => c.provider === 'agy') && (
           <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={async () => { await api('/connections', 'POST', { name: 'Agy CLI', provider: 'agy', shared: true }); await refresh(); setData(await api('/admin?view=summary')); }}>Connect Agy</button>
          )}
          {p.kind === 'extension' ? (
           <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void requestAction({ kind: p.status === 'enabled' ? 'extension_disable' : 'extension_enable', pluginId: p.id, digest: p.digest }, `${p.status === 'enabled' ? 'Disable' : 'Enable'} ${p.name}`)}>
            {p.status === 'enabled' ? 'Disable' : 'Enable'}
           </button>
          ) : p.status !== 'removed' && (
           <>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void requestAction({ kind: 'plugin_update', source: p.source }, `Update ${p.name}`)}>Update</button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void requestAction({ kind: 'plugin_remove', source: p.source }, `Remove ${p.name}`)}>Remove</button>
           </>
          )}
         </div>
        </article>
       ))}
      </div>
     </div>
    )}

    {/* Tab: Skills */}
    {tab === 'skills' && (
     <div className="admin-scroll-pane stack-md" style={{ padding: '20px 24px', maxWidth: 960, margin: '0 auto', width: '100%' }}>
      <div className="section-bar">
       <div>
        <h2 style={{ fontSize: '15px', fontWeight: 650, margin: 0 }}>Agent Skills & Guidelines</h2>
        <small className="muted">Active skills provide specialized instructions and domain workflows to System Assistant and project agents.</small>
       </div>
       <button
        type="button"
        className="btn btn-sm btn-primary"
        onClick={() => setNewSkillModal(true)}
       >
        <Plus size={13}/>
        <span>New skill</span>
       </button>
      </div>

      {(!data.skills || data.skills.length === 0) ? (
       <div className="card padded" style={{ textAlign: 'center', padding: '2rem 1rem' }}>
        <Sparkles size={24} style={{ margin: '0 auto', color: 'var(--accent)' }}/>
        <h3 style={{ fontSize: 14, fontWeight: 600, marginTop: 8 }}>No agent skills yet</h3>
        <p className="muted" style={{ maxWidth: 480, margin: '4px auto 16px', fontSize: 13 }}>
         Create reusable skills or instruct System Assistant in chat to create skills for you.
        </p>
        <button
         type="button"
         className="btn btn-sm btn-primary"
         onClick={() => setNewSkillModal(true)}
        >
         <Plus size={13}/>
         <span>Create first skill</span>
        </button>
       </div>
      ) : (
       <div className="stack-sm">
        {data.skills.map((s: Item) => (
         <article key={s.id} className="card padded stack-xs">
          <div className="section-bar">
           <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong><code>{s.name}</code></strong>
            <span className={`tag ${s.active ? 'tag-accent' : ''}`}>
             {s.active ? 'Active' : 'Draft'}
            </span>
            <span className="muted-meta" style={{ fontSize: 11 }}>v{s.version || 1}</span>
            {s.projectId ? (
             <span className="tag">
              {state.projects?.find((p: Item) => p.id === s.projectId)?.name || 'Project'}
             </span>
            ) : (
             <span className="tag">Workspace-wide</span>
            )}
           </div>
           <div className="toolbar-actions">
            <button
             type="button"
             className="btn btn-xs btn-secondary"
             onClick={() => {
              setTab('chat');
              setMessage(`Please review and apply the "${s.name}" skill.`);
             }}
             title="Ask assistant to use this skill"
            >
             <Sparkles size={11}/>
             <span>Use in chat</span>
            </button>
            <button
             type="button"
             className="btn btn-xs"
             onClick={() => void perform(async () => {
              if (s.active) {
               await api(`/resources/${s.id}`, 'PATCH', { active: false });
              } else {
               await api(`/resources/${s.id}/activate`, 'POST', {});
              }
             })}
            >
             {s.active ? 'Deactivate' : 'Activate'}
            </button>
            <button
             type="button"
             className="icon-btn"
             title="Delete skill"
             onClick={() => void perform(() => api(`/resources/${s.id}`, 'DELETE'))}
            >
             <Trash2 size={12}/>
            </button>
           </div>
          </div>

          {s.description && (
           <p style={{ margin: '2px 0', fontSize: 13, color: 'var(--text-secondary)' }}>
            {s.description}
           </p>
          )}

          <details style={{ marginTop: 4 }} onToggle={e => {
           if ((e.currentTarget as HTMLDetailsElement).open && s.contentTruncated) {
            void loadSkillContent(s.id);
           }
          }}>
           <summary className="muted-meta" style={{ cursor: 'pointer', fontSize: 12 }}>
            View skill instructions ({s.contentLength ?? s.content?.length ?? 0} chars)
           </summary>
           <pre className="code-snippet" style={{ maxHeight: 240, overflowY: 'auto', marginTop: 6, fontSize: 12 }}>
            {skillContents[s.id]?.loading ? 'Loading skill instructions…' : skillContents[s.id]?.error || skillContents[s.id]?.content || s.content}
           </pre>
          </details>
         </article>
        ))}
       </div>
      )}
     </div>
    )}

    {/* Tab: Runs */}
    {tab === 'work' && (
     <div className="admin-scroll-pane stack-md" style={{ padding: '20px 24px', maxWidth: 960, margin: '0 auto', width: '100%' }}>
      <div className="section-bar">
       <div>
        <h2 style={{ fontSize: '15px', fontWeight: 650, margin: 0 }}>Self-Modification Sessions</h2>
        <small className="muted">Jobs initiated by System Assistant to adapt or improve Orchestra.</small>
       </div>
      </div>
      {data.selfJobs.length === 0 && <p className="muted">No self-modification sessions yet.</p>}
      {[...data.selfJobs].reverse().map((j: Item) => (
       <button key={j.id} type="button" className="row-item" onClick={() => onJob(j.id)}>
        <div className="row-main"><strong>{j.title}</strong></div>
        <span className="tag">{label(j.status)}</span>
        <ExternalLink size={12}/>
       </button>
      ))}
     </div>
    )}
   </main>

   {/* Confirm delete thread modal */}
   {confirmDeleteThreadId && (
    <Confirm
     title="Delete conversation"
     body="Permanently delete this conversation and all associated message turns?"
     danger
     action="Delete"
     onConfirm={() => deleteThread(confirmDeleteThreadId)}
     onClose={() => setConfirmDeleteThreadId(null)}
    />
   )}

   {/* Confirm delete action modal */}
   {confirmDeleteActionId && (
    <Confirm
     title="Dismiss action"
     body="Permanently remove this action from the approvals log?"
     danger
     action="Dismiss"
     onConfirm={() => deleteAction(confirmDeleteActionId)}
     onClose={() => setConfirmDeleteActionId(null)}
    />
   )}

   {/* Confirm delete message modal */}
   {confirmDeleteMessageId && (
    <Confirm
     title="Delete message"
     body="Permanently remove this message from the conversation?"
     danger
     action="Delete"
     onConfirm={() => deleteMessage(confirmDeleteMessageId)}
     onClose={() => setConfirmDeleteMessageId(null)}
    />
   )}

   {/* Fork conversation modal */}
   {forkModal && (
    <Modal
     title="Fork into separate session"
     onClose={() => setForkModal(null)}
     footer={
      <>
       <button type="button" className="btn btn-secondary" onClick={() => setForkModal(null)}>
        Cancel
       </button>
       <button
        type="button"
        className="btn btn-primary"
        disabled={busy || !forkModal.title.trim()}
        onClick={() => void handleForkSubmit()}
       >
        <GitFork size={13}/>
        <span>Create Fork</span>
       </button>
      </>
     }
    >
     <div className="stack-sm">
      <p className="muted" style={{ fontSize: 13, margin: 0 }}>
       {forkModal.messageId
        ? 'Fork this conversation starting up to the selected message into a new branch.'
        : 'Fork the complete conversation into a new separate branch.'}
      </p>
      <div>
       <label className="field-label">Fork session title</label>
       <input
        type="text"
        value={forkModal.title}
        onChange={e => setForkModal({ ...forkModal, title: e.target.value })}
        autoFocus
        onKeyDown={e => {
         if (e.key === 'Enter') {
          e.preventDefault();
          void handleForkSubmit();
         }
        }}
       />
      </div>
     </div>
    </Modal>
   )}

   {/* Create new skill modal */}
   {newSkillModal && (
    <Modal
     title="Create Agent Skill"
     onClose={() => setNewSkillModal(false)}
     footer={
      <>
       <button type="button" className="btn btn-secondary" onClick={() => setNewSkillModal(false)}>
        Cancel
       </button>
       <button
        type="button"
        className="btn btn-primary"
        disabled={busy || !skillName.trim() || !skillContent.trim()}
        onClick={() => void createSkill()}
       >
        <Sparkles size={13}/>
        <span>Save Skill</span>
       </button>
      </>
     }
    >
     <div className="stack-sm">
      <div className="form-grid-2">
       <div>
        <label className="field-label">Skill Name (identifier)</label>
        <input
         required
         placeholder="e.g. deploy-verification"
         value={skillName}
         onChange={e => setSkillName(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-'))}
        />
       </div>
       <div>
        <label className="field-label">Scope</label>
        <select value={skillProject} onChange={e => setSkillProject(e.target.value)}>
         <option value="">Workspace-wide (All projects)</option>
         {state.projects?.map((p: Item) => (
          <option key={p.id} value={p.id}>{p.name}</option>
         ))}
        </select>
       </div>
      </div>
      <div>
       <label className="field-label">Description</label>
       <input
        placeholder="Brief summary of when and how this skill is used"
        value={skillDesc}
        onChange={e => setSkillDesc(e.target.value)}
       />
      </div>
      <div>
       <label className="field-label">Skill Instructions & Content</label>
       <textarea
        required
        rows={7}
        placeholder="Detailed instructions, checklist steps, guidelines, or domain rules..."
        value={skillContent}
        onChange={e => setSkillContent(e.target.value)}
       />
      </div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
       <input
        type="checkbox"
        checked={skillActive}
        onChange={e => setSkillActive(e.target.checked)}
       />
       <span>Activate skill immediately for assistant sessions</span>
      </label>
     </div>
    </Modal>
   )}

   {/* Compact session modal */}
   {compactModal && (
    <Modal
     title="Compact Session Context"
     onClose={() => setCompactModal(false)}
     footer={
      <>
       <button type="button" className="btn btn-secondary" onClick={() => setCompactModal(false)}>
        Cancel
       </button>
       <button
        type="button"
        className="btn btn-primary"
        disabled={compacting}
        onClick={() => void handleCompact()}
       >
        {compacting ? <Loader2 size={13} className="spin"/> : <Minimize2 size={13}/>}
        <span>Compact Context</span>
       </button>
      </>
     }
    >
     <div className="stack-sm">
      <p className="muted" style={{ fontSize: 13, margin: 0 }}>
       Compact earlier conversation messages into a concise summary to reduce context and token usage. Recent turns will be retained.
      </p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
       <span className="muted">Current session tokens:</span>
       <strong>{(chat.tokens?.total || 0).toLocaleString()}</strong>
      </div>
      <div>
       <label className="field-label">Focus instructions (optional)</label>
       <input
        placeholder="e.g. Keep key decisions, job IDs, and deployment instructions"
        value={compactInstructions}
        onChange={e => setCompactInstructions(e.target.value)}
        autoFocus
        onKeyDown={e => {
         if (e.key === 'Enter') {
          e.preventDefault();
          void handleCompact();
         }
        }}
       />
      </div>
     </div>
    </Modal>
   )}
  </div>
 );
}

/** Backwards-compatible drawer wrapper */
export function AdminConsole({
 api,
 me,
 state,
 catalog,
 context,
 onJob,
 refresh,
 open,
 onClose,
 onPendingCount
}: {
 api: Api;
 me: Item;
 state: Item;
 catalog: Item[];
 context: Item;
 onJob: (id: string) => void;
 refresh: () => Promise<void>;
 open?: boolean;
 onClose?: () => void;
 onPendingCount?: (count: number) => void;
}) {
 useEffect(() => {
  if (!onPendingCount) return;
  if (typeof state.adminPendingCount === 'number') {
   onPendingCount(state.adminPendingCount);
   return;
  }
  api('/admin?view=summary').then(d => {
   const pending = d.actions?.filter((a: Item) => a.status === 'awaiting_approval')?.length || 0;
   onPendingCount(pending);
  }).catch(() => {});
 }, [api, onPendingCount, state.adminPendingCount]);

 if (!open) return null;

 return (
  <aside className="admin-drawer" aria-label="System Assistant">
   <header className="admin-drawer-header">
    <div className="row-title-line">
     <Sparkles size={15}/>
     <strong>System Assistant</strong>
     <span className="tag">Admin</span>
    </div>
    {onClose && (
     <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
      <X size={16}/>
     </button>
    )}
   </header>
   <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
    <SystemAssistantPage
     api={api}
     me={me}
     state={state}
     catalog={catalog}
     context={context}
     onJob={onJob}
     refresh={refresh}
    />
   </div>
  </aside>
 );
}
