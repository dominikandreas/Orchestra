import React,{useState,useEffect,useCallback,useRef} from 'react';
import {
 ArrowLeft,ArrowRight,GitBranch,GitFork,GitPullRequest,Sparkles,Bot,
 Check,AlertCircle,Square,Play,Rocket,Archive,Pencil,Terminal,
 FileCode2,CheckCheck,SlidersHorizontal,Brain,Clock,Layers,ChevronDown,Loader2,Copy
} from 'lucide-react';
import {api,ago,short,kindLabel,thinkingLevels,thinkingLabel,modelsFor,cx,subscribeSse,type Item} from './lib';
import {Status,Dot,Tabs,Modal,Field,Spinner,Empty,ErrorNote,useWorkspace} from './ui';
import {Markdown} from './markdown';
import {MessageAttachments} from './attachments';
import {isSubagent,SubagentCard,getSubagentActivityText,parseSubagentInfo,formatToolData} from './subagent';
import {SessionComposer} from './composer';
import {useChatScroll} from './chat-scroll';

export function SwitchModelModal({item,onClose,onSaved}:{item:Item,onClose:()=>void,onSaved:(model:string,resumed:boolean)=>Promise<void>}){
 const {state,catalog}=useWorkspace();
 const repo=state.repos.find((r:Item)=>r.id===item.repoId);
 const connected=state.connections.filter((c:Item)=>c.status==='connected');
 const [connectionId,setConnectionId]=useState(item.connectionId||repo?.connectionId||connected[0]?.id||'');
 const [model,setModel]=useState(item.model||repo?.model||'');
 const [thinkingLevel,setThinkingLevel]=useState(item.thinkingLevel||repo?.thinkingLevel||'off');
 const [busy,setBusy]=useState(false);
 const [err,setErr]=useState('');

 const selectedConn=state.connections.find((c:Item)=>c.id===connectionId);
 const modelOptions=modelsFor(selectedConn,catalog);

 const save=async(andResume=false)=>{
  if(!model.trim()){setErr('Select a model.');return;}
  setBusy(true);setErr('');
  try{
   await api(`/jobs/${item.id}`,'PATCH',{
    connectionId:connectionId||undefined,
    model:model.trim(),
    thinkingLevel
   });
   if(andResume){
    await api(`/jobs/${item.id}/action`,'POST',{
     action:'resume',
     connectionId:connectionId||undefined,
     model:model.trim(),
     thinkingLevel
    });
   }
   await onSaved(model.trim(),andResume);
   onClose();
  }catch(e){
   setErr((e as Error).message);
  }finally{
   setBusy(false);
  }
 };

 return (
  <Modal
   title="Model & thinking settings"
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button type="button" className={cx('btn',item.status==='running'&&'btn-primary')} disabled={busy||!model} onClick={()=>void save(false)}>
      {busy&&<Spinner/>}
      <span>{item.status==='running'?'Apply to running session':'Save'}</span>
     </button>
     {['failed','blocked','interrupted','awaiting_approval','cancelled','idle'].includes(item.status)&&(
      <button type="button" className="btn btn-primary" disabled={busy||!model} onClick={()=>void save(true)}>
       {busy?<Spinner/>:<Play size={13}/>}
       <span>Save & resume</span>
      </button>
     )}
    </>
   }
  >
   <ErrorNote>{err}</ErrorNote>
   <Field label="Provider connection">
    <select
     value={connectionId}
     onChange={e=>{
      const nextId=e.target.value;
      setConnectionId(nextId);
      const conn=state.connections.find((c:Item)=>c.id===nextId);
      const opts=modelsFor(conn,catalog);
      setModel(opts[0]?.id||'');
     }}
    >
     {connected.map((c:Item)=><option key={c.id} value={c.id}>{c.name}</option>)}
    </select>
   </Field>
   <Field label="Model">
    <select value={model} onChange={e=>{
     const nextModel=e.target.value;
     setModel(nextModel);
     const m=modelOptions.find((x:Item)=>x.id===nextModel);
     if(m?.reasoning && thinkingLevel==='off'){
      setThinkingLevel('medium');
     }
    }}>
     <option value="">Select model</option>
     {modelOptions.map((m:Item)=><option key={m.id} value={m.id}>{m.reasoning?`${m.name||m.id} (reasoning)`:(m.name||m.id)}</option>)}
    </select>
   </Field>
   <Field label="Thinking effort" hint="Applies to reasoning-capable models; can be adjusted while a session is running.">
    <select value={thinkingLevel} onChange={e=>setThinkingLevel(e.target.value)}>
     {thinkingLevels.map(v=><option key={v} value={v}>{thinkingLabel[v]} ({v})</option>)}
    </select>
   </Field>
  </Modal>
 );
}

export function ThinkingBlock({
 text,
 isLive=false,
 defaultOpen
}:{
 text:string,
 isLive?:boolean,
 defaultOpen?:boolean
}){
 const [userOpen,setUserOpen]=useState<boolean|null>(null);
 const scrollRef=useRef<HTMLDivElement>(null);
 const isAtBottomRef=useRef<boolean>(true);
 const isOpen = userOpen !== null ? userOpen : (defaultOpen !== undefined ? defaultOpen : isLive);

 const handleScroll = () => {
  if (!scrollRef.current) return;
  const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
  isAtBottomRef.current = scrollHeight - scrollTop - clientHeight <= 30;
 };

 const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
  if (e.deltaY < 0) {
   isAtBottomRef.current = false;
  }
 };

 useEffect(()=>{
  if(isLive && isOpen && scrollRef.current && isAtBottomRef.current){
   scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }
 },[text,isLive,isOpen]);

 return (
  <details
   className={cx('trace-thinking',isLive&&'trace-thinking-live')}
   open={isOpen}
   onToggle={e=>{
    const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
    setUserOpen(nextOpen);
    if(nextOpen){
     isAtBottomRef.current = true;
     if(scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
   }}
  >
   <summary>
    <Brain size={13} className={isLive?'pulse-icon tone-warn-text':''}/>
    <span className="trace-thinking-title">{isLive?'Reasoning…':'Reasoning'}</span>
    <span className="trace-meta">
     {isLive&&<span className="live-dot-mini" title="Streaming reasoning deltas"/>}
     {text.length.toLocaleString()} chars
    </span>
   </summary>
   <div className="trace-thinking-body" ref={scrollRef} onScroll={handleScroll} onWheel={handleWheel}>
    <div className="trace-thinking-stream">
     {text}
     {isLive&&<span className="streaming-cursor"/>}
    </div>
   </div>
  </details>
 );
}

export function DiffBlock({diff}:{diff?:string}){
 if(!diff||!diff.trim())return <div className="diff-empty">No diff changes between these revisions.</div>;
 const lines=diff.split('\n');
 return (
  <pre className="diff-code">
   {lines.map((line,i)=>{
    const cls=
     line.startsWith('+++')||line.startsWith('---')||line.startsWith('diff --git')?'diff-meta':
     line.startsWith('@@')?'diff-hunk':
     line.startsWith('+')?'diff-add':
     line.startsWith('-')?'diff-del':'';
    return <div key={i} className={cls}>{line||' '}</div>;
   })}
  </pre>
 );
}

export function SessionView({id}:{id:string}){
 const {state,go,setProject,notify,refresh,run,canEdit,isAdmin}=useWorkspace();
 const [item,setItem]=useState<Item|null>(null);
 const [events,setEvents]=useState<any[]>([]);
 const [tab,setTab]=useState('conversation');
 const [error,setError]=useState('');
 const [editingTitle,setEditingTitle]=useState(false);
 const [titleDraft,setTitleDraft]=useState('');
 const [modelModal,setModelModal]=useState(false);
 const [forking,setForking]=useState(false);
 const [diffData,setDiffData]=useState<Item|null>(null);
 const [loadingDiff,setLoadingDiff]=useState(false);
 const [selectedDiffPath,setSelectedDiffPath]=useState<string>('');
 const [showHiddenDiff,setShowHiddenDiff]=useState(false);
 const [fileDiff,setFileDiff]=useState<Item|null>(null);
 const [loadingFileDiff,setLoadingFileDiff]=useState(false);
 const [checkLogs,setCheckLogs]=useState<Record<string,{log?:string;loading?:boolean;error?:string}>>({});
 const [copiedId,setCopiedId]=useState<string|null>(null);
 const [sseReadyForId,setSseReadyForId]=useState<string|null>(null);
 const afterRef=useRef(0);
 const sseConnectedRef=useRef(false);

 const {
  streamWrapRef,
  streamInnerRef,
  handleStreamScroll,
  handleStreamWheel,
  scrollToBottom,
  ScrollToBottomButton
 } = useChatScroll([events.length, tab, item?.status, item?.result]);

 const refreshMeta=useCallback(async()=>{
  try{
   const x=await api(`/jobs/${id}?view=summary&includeEvents=false`);
   setItem(x);
   if(typeof x.maxSeq==='number'&&x.maxSeq>afterRef.current){
    const delta=await api(`/jobs/${id}?view=summary&coalesce=1&after=${afterRef.current}`);
    if(delta.events?.length){
     afterRef.current=Math.max(afterRef.current,delta.maxSeq||delta.events.at(-1)?.seq||0);
     setEvents(old=>{
      const known=new Set(old.map((e:any)=>e.seq));
      const added=delta.events.filter((e:any)=>!known.has(e.seq));
      return added.length?[...old,...added].sort((a:any,b:any)=>a.seq-b.seq):old;
     });
    }
   }
  }catch(e){
   setError((e as Error).message);
  }
 },[id]);

 const load=useCallback(async()=>{
  try{
   const x=await api(`/jobs/${id}?view=summary&coalesce=1`);
   setItem(x);
   const nextEvents=Array.isArray(x.events)?x.events:[];
   afterRef.current=x.maxSeq||nextEvents.at(-1)?.seq||0;
   setEvents(nextEvents);
   setSseReadyForId(id);
  }catch(e){
   setError((e as Error).message);
  }
 },[id]);

 const loadDiff=useCallback(async()=>{
  setLoadingDiff(true);
  try{
   const d=await api(`/jobs/${id}/files?includeHidden=${showHiddenDiff?'true':'false'}&offset=0&limit=100`);
   setDiffData(d);
   setSelectedDiffPath(prev=>{
    const files=d?.files||[];
    if(prev&&files.some((f:Item)=>f.path===prev))return prev;
    return files[0]?.path||'';
   });
  }catch{
   setDiffData(null);
  }finally{
   setLoadingDiff(false);
  }
 },[id,showHiddenDiff]);

 useEffect(()=>{
  if(tab!=='changes'||!selectedDiffPath){setFileDiff(null);return;}
  let alive=true;
  setLoadingFileDiff(true);
  void api(`/jobs/${id}/file?path=${encodeURIComponent(selectedDiffPath)}&includeHidden=${showHiddenDiff?'true':'false'}`)
   .then(res=>{if(alive)setFileDiff(res);})
   .catch(()=>{if(alive)setFileDiff(null);})
   .finally(()=>{if(alive)setLoadingFileDiff(false);});
  return ()=>{alive=false;};
 },[id,tab,selectedDiffPath,showHiddenDiff,diffData?.headSha]);

 const loadCheckLog=useCallback(async(checkId:string)=>{
  setCheckLogs(prev=>{
   if(prev[checkId]?.log!==undefined||prev[checkId]?.loading)return prev;
   return {...prev,[checkId]:{loading:true}};
  });
  try{
   const res=await api(`/checks/${checkId}/log`);
   setCheckLogs(prev=>({...prev,[checkId]:{log:res.log||'',loading:false}}));
  }catch(e){
   setCheckLogs(prev=>({...prev,[checkId]:{error:(e as Error).message,loading:false}}));
  }
 },[]);

 useEffect(()=>{
  setItem(null);
  setEvents([]);
  setDiffData(null);
  setSelectedDiffPath('');
  setFileDiff(null);
  setCheckLogs({});
  afterRef.current=0;
  setSseReadyForId(null);
  setTab('conversation');
  setEditingTitle(false);
  scrollToBottom(false);
  void load();
 },[load, id, scrollToBottom]);

 useEffect(()=>{
  if(tab==='checks'&&item?.checks?.length){
   for(const c of item.checks){
    if(c.status==='failed'&&c.hasLog&&!c.log)void loadCheckLog(c.id);
   }
  }
 },[tab,item?.checks,loadCheckLog]);

 useEffect(()=>{
  if(tab==='changes')void loadDiff();
 },[tab,loadDiff,item?.status]);

 // Live SSE stream for active session events and metadata changes
 useEffect(()=>{
  if(sseReadyForId!==id)return;
  let seenReady=false;
  const unsubscribe=subscribeSse(
   ()=>`/api/jobs/${id}/events?view=summary&coalesce=1&after=${afterRef.current}`,
   {
    onStatusChange:(connected)=>{sseConnectedRef.current=connected;},
    onEvent:(eventName,e)=>{
     if(eventName==='ready'){if(seenReady)void refreshMeta();seenReady=true;return;}
     if(eventName==='job_update'){
      void refreshMeta();
      return;
     }
     if(typeof e?.seq==='number'){
      if(e.seq>afterRef.current)afterRef.current=e.seq;
      setEvents(old=>old.some(x=>x.seq===e.seq)?old:[...old,e]);
     }
    }
   }
  );
  const fallbackTimer=setInterval(()=>{
   if(!sseConnectedRef.current&&document.visibilityState==='visible')void refreshMeta();
  },30000);
  return ()=>{unsubscribe();clearInterval(fallbackTimer);sseConnectedRef.current=false;};
 },[id,sseReadyForId,refreshMeta]);

 if(error){
  return (
   <div className="page-body">
    <button type="button" className="btn btn-sm" onClick={()=>go('sessions')}><ArrowLeft size={14}/><span>Sessions</span></button>
    <ErrorNote>{error}</ErrorNote>
   </div>
  );
 }
 if(!item){
  return <div className="page-loading"><Spinner size={18}/><span>Loading session…</span></div>;
 }

 const repo=state.repos.find((r:Item)=>r.id===item.repoId);
 const agent=(state.agents||[]).find((a:Item)=>a.id===item.agentId);
 const author=(state.users||[]).find((u:Item)=>u.id===item.authorId);
 const authorName=author?.name||'Operator';
 const parentFork=item.forkedFrom?state.jobs.find((j:Item)=>j.id===item.forkedFrom):null;
 const childForks=state.jobs.filter((j:Item)=>j.forkedFrom===item.id);
 const parentJob=item.parentJobId?state.jobs.find((j:Item)=>j.id===item.parentJobId):null;
 const childJobs=state.jobs.filter((j:Item)=>j.parentJobId===item.id);

 type SessionTurn =
  | {
     kind: 'user';
     id: string | number;
     text: string;
     mode?: string;
     created?: string;
     images?: any[];
     attachments?: any[];
    }
  | {
     kind: 'agent';
     id: string | number;
     created?: string;
     thinking: string;
     tools: any[];
     actions: any[];
     text: string;
     notices: string[];
     error?: string;
     status?: string;
     isRunning: boolean;
     isLiveThinking: boolean;
    };

 const turns: SessionTurn[] = [];

 let hasInitialUserTurn = false;
 const initialPromptText = (item.prompt || '').split('\n\n--- Attachment:')[0] || item.prompt;
 if (item.prompt) {
  turns.push({
   kind: 'user',
   id: 'initial-prompt',
   text: initialPromptText,
   mode: 'prompt',
   created: item.created,
   images: item.images,
   attachments: item.attachments
  });
  hasInitialUserTurn = true;
 }

 for (const e of events) {
  if (['usage', 'status', 'session', 'final_text'].includes(e.type)) {
   continue;
  }

  if (e.type === 'action_decided') {
   const actionId = e.data?.actionId;
   for (const t of turns) {
    if (t.kind === 'agent') {
     const act = t.actions.find((a: any) => a.actionId === actionId);
     if (act) act.isDecided = true;
    }
   }
   continue;
  }

  if (e.type === 'user') {
   const isFirstPromptEvent = (e.data?.mode === 'prompt' || (!e.data?.mode && e.data?.text?.trim() === initialPromptText?.trim()));
   if (hasInitialUserTurn && isFirstPromptEvent && turns.length > 0 && turns[0].kind === 'user') {
    turns[0].id = e.seq ?? turns[0].id;
    if (e.created) turns[0].created = e.created;
    if (e.data?.text) turns[0].text = e.data.text.split('\n\n--- Attachment:')[0] || e.data.text;
    if (e.data?.images) turns[0].images = e.data.images;
    if (e.data?.attachments) turns[0].attachments = e.data.attachments;
    continue;
   }
   turns.push({
    kind: 'user',
    id: e.seq ?? `user-${turns.length}`,
    text: e.data?.text || '',
    mode: e.data?.mode || 'followup',
    created: e.created,
    images: e.data?.images,
    attachments: e.data?.attachments
   });
   continue;
  }

  let lastTurn = turns.at(-1);
  if (!lastTurn || lastTurn.kind !== 'agent') {
   lastTurn = {
    kind: 'agent',
    id: `agent-${turns.length}`,
    created: e.created,
    thinking: '',
    tools: [],
    actions: [],
    text: '',
    notices: [],
    error: undefined,
    status: undefined,
    isRunning: false,
    isLiveThinking: false
   };
   turns.push(lastTurn);
  }

  const agentTurn = lastTurn as Extract<SessionTurn, { kind: 'agent' }>;
  if (!agentTurn.created && e.created) agentTurn.created = e.created;

  if (e.type === 'thinking') {
   agentTurn.thinking += (typeof e.data === 'string' ? e.data : '');
  } else if (e.type === 'tool') {
   agentTurn.tools.push({
    toolCallId: e.data?.id || e.data?.callId || e.data?.toolCallId,
    name: e.data?.name || 'tool',
    args: e.data?.args,
    partialUpdate: ''
   });
  } else if (e.type === 'tool_update') {
   const toolId = e.data?.id || e.data?.callId || e.data?.toolCallId;
   const target = agentTurn.tools.slice().reverse().find((t: any) => toolId ? t.toolCallId === toolId : true);
   if (target) {
    if (e.data?.args) target.args = e.data.args;
    target.partialUpdate = (e.data?.partialResult ? formatToolData(e.data.partialResult) : '') ||
     (target.partialUpdate || '') + (typeof e.data?.update === 'string' ? e.data.update : JSON.stringify(e.data?.update || ''));
   }
  } else if (e.type === 'tool_result') {
   const toolId = e.data?.id || e.data?.callId || e.data?.toolCallId;
   const target = agentTurn.tools.slice().reverse().find((t: any) => toolId ? t.toolCallId === toolId : !t.result);
   if (target) {
    target.result = e.data?.result;
    target.isError = e.data?.isError;
    target.durationMs = e.data?.durationMs;
   } else {
    agentTurn.tools.push({
     toolCallId: toolId,
     name: e.data?.name || 'tool',
     result: e.data?.result,
     isError: e.data?.isError,
     durationMs: e.data?.durationMs
    });
   }
  } else if (e.type === 'action_proposed') {
   agentTurn.actions.push({
    actionId: e.data?.actionId,
    command: e.data?.command,
    reason: e.data?.reason,
    isDecided: events.some(x => x.type === 'action_decided' && x.data?.actionId === e.data?.actionId)
   });
  } else if (e.type === 'text') {
   agentTurn.text += (typeof e.data === 'string' ? e.data : '');
  } else if (e.type === 'result') {
   if (!agentTurn.text && typeof e.data === 'string') {
    agentTurn.text = e.data;
   }
  } else if (e.type === 'error') {
   agentTurn.error = typeof e.data === 'string' ? e.data : JSON.stringify(e.data);
  } else if (e.type === 'notice') {
   if (typeof e.data === 'string') agentTurn.notices.push(e.data);
  }
 }

 const lastTurn = turns.at(-1);
 if (!lastTurn || lastTurn.kind !== 'agent') {
  if (item.status === 'running' || item.status === 'queued') {
   turns.push({
    kind: 'agent',
    id: `agent-${turns.length}`,
    created: item.updated || item.created,
    thinking: '',
    tools: [],
    actions: [],
    text: '',
    notices: [],
    error: item.error || undefined,
    status: item.status,
    isRunning: item.status === 'running',
    isLiveThinking: false
   });
  } else if (turns.length === 1 && turns[0].kind === 'user' && (item.result || item.error)) {
   turns.push({
    kind: 'agent',
    id: `agent-${turns.length}`,
    created: item.updated || item.created,
    thinking: '',
    tools: [],
    actions: [],
    text: item.result || '',
    notices: [],
    error: item.error || undefined,
    status: item.status,
    isRunning: false,
    isLiveThinking: false
   });
  }
 } else {
  const agentTurn = lastTurn as Extract<SessionTurn, { kind: 'agent' }>;
  agentTurn.status = item.status;
  if (item.status === 'running') {
   agentTurn.isRunning = true;
   agentTurn.isLiveThinking = events.at(-1)?.type === 'thinking';
  } else {
   agentTurn.isRunning = false;
   agentTurn.isLiveThinking = false;
   if (!agentTurn.text && item.result) {
    agentTurn.text = item.result;
   }
   if (!agentTurn.error && item.error) {
    agentTurn.error = item.error;
   }
  }
 }

 const allAgentTools = turns.flatMap(t => t.kind === 'agent' ? t.tools : []);
 const subagentCalls = allAgentTools.filter(t => isSubagent(t.name, t.args));

 let currentActivity = 'Running…';
 const lastAgentTurn = turns.slice().reverse().find((t): t is Extract<SessionTurn, { kind: 'agent' }> => t.kind === 'agent');
 if (lastAgentTurn && item.status === 'running') {
  const lastTool = lastAgentTurn.tools.at(-1);
  if (lastAgentTurn.isLiveThinking) {
   currentActivity = 'Reasoning…';
  } else if (lastTool && !lastTool.result) {
   if (isSubagent(lastTool.name, lastTool.args)) {
    const sInfo = parseSubagentInfo(lastTool, true);
    currentActivity = sInfo ? getSubagentActivityText(sInfo) : 'Subagent running…';
   } else {
    const cmd = lastTool.args?.command || lastTool.args?.cmd || '';
    currentActivity = cmd ? `Running: ${cmd.slice(0, 55)}` : `Executing ${lastTool.name}…`;
   }
  } else if (lastAgentTurn.text) {
   currentActivity = 'Streaming response…';
  }
 }

 const saveTitle=async()=>{
  setEditingTitle(false);
  const trimmed=titleDraft.trim();
  if(!trimmed||trimmed===item.title)return;
  try{
   await api(`/jobs/${item.id}`,'PATCH',{title:trimmed});
   await load();
   await refresh();
  }catch(err){
   notify((err as Error).message,'bad');
  }
 };

 const handleFork=async(customTitle?:string)=>{
  if(forking)return;
  setForking(true);
  try{
   const forked=await api(`/jobs/${item.id}/fork`,'POST',customTitle?{title:customTitle}:{});
   await refresh();
   notify(`Forked session "${forked.title}"`);
   go('sessions',forked.id);
  }catch(err){
   notify((err as Error).message,'bad');
  }finally{
   setForking(false);
  }
 };

 const hierarchyCount=subagentCalls.length+childForks.length+childJobs.length+(parentFork?1:0)+(parentJob?1:0);

 return (
  <div className="session-page">
   <header className="session-header">
    <div className="session-header-top">
     <div className="session-breadcrumb">
      <button type="button" className="crumb-btn" onClick={()=>go('sessions')}>
       <ArrowLeft size={13}/>
       <span>Sessions</span>
      </button>
      <span className="crumb-sep">/</span>
      <span className="crumb-repo">{repo?.name||'Repository'}</span>
      <span className="tag">{kindLabel(item.kind)}</span>
      {agent&&<span className="tag tag-accent" title={agent.description||agent.instructions}><Bot size={11}/>{agent.name}</span>}
      <Status value={item.status}/>
      <span className="muted-meta">{ago(item.created)}</span>
     </div>

     <div className="session-actions">
      {!item.changeId&&item.projectThreadId&&<button type="button" className="btn btn-sm" onClick={()=>{setProject(item.projectId);go('home');}}>Project conversation</button>}
      {item.changeId&&(
       <button type="button" className="btn btn-sm" onClick={()=>go('changes',item.changeId)} title="Discuss the change in its shared project-level conversation">
        <GitPullRequest size={13}/>
        <span>Change conversation</span>
       </button>
      )}
      {canEdit&&(
       <>
        <button
         type="button"
         className="btn btn-sm"
         disabled={forking}
         onClick={()=>void handleFork()}
         title="Fork session worktree and conversation history into a new independent branch"
        >
         {forking?<Spinner size={13}/>:<GitFork size={13}/>}
         <span>Fork</span>
        </button>
        <button
         type="button"
         className="btn btn-sm"
         onClick={()=>void run(async()=>{
          await api('/deployments','POST',{
           repoId:item.repoId,
           jobId:item.id,
           branch:(item.sourceBranch&&item.sourceBranch!=='auto')?item.sourceBranch:undefined
          });
         },'Deployment starting')}
         title="Deploy this session's branch in a live container"
        >
         <Rocket size={13}/>
         <span>Deploy</span>
        </button>
        <button
         type="button"
         className="btn btn-sm"
         onClick={()=>setModelModal(true)}
         title="Configure model and thinking effort"
        >
         <SlidersHorizontal size={13}/>
         <span>{item.model||repo?.model||'Model'}</span>
         {item.thinkingLevel&&item.thinkingLevel!=='off'&&<span className="pill-mini">{thinkingLabel[item.thinkingLevel]||item.thinkingLevel}</span>}
        </button>
        {canEdit&&(
         <select
          className="select-compact"
          aria-label="Thinking effort"
          value={item.thinkingLevel||repo?.thinkingLevel||'off'}
          title="Adjust thinking effort"
          onChange={e=>{
           const nextLevel=e.target.value;
           void run(async()=>{
            await api(`/jobs/${item.id}`,'PATCH',{thinkingLevel:nextLevel});
            await load();
           },`Thinking effort set to ${thinkingLabel[nextLevel]||nextLevel}`);
          }}
         >
          {thinkingLevels.map(v=><option key={v} value={v}>Thinking: {thinkingLabel[v]}</option>)}
         </select>
        )}
        <button
         type="button"
         className={cx('icon-btn',item.archived&&'active')}
         onClick={()=>void run(()=>api(`/jobs/${item.id}`,'PATCH',{archived:!item.archived}).then(load),item.archived?'Session restored':'Session archived')}
         title={item.archived?'Unarchive session':'Archive session'}
        >
         <Archive size={14}/>
        </button>
        {item.status==='running'?(
         <button type="button" className="btn btn-sm btn-danger" onClick={()=>void run(()=>api(`/jobs/${item.id}/action`,'POST',{action:'cancel'}).then(load))}>
          <Square size={12}/>
          <span>Stop</span>
         </button>
        ):['blocked','failed','interrupted','awaiting_approval'].includes(item.status)?(
         <button
          type="button"
          className="btn btn-sm btn-primary"
          onClick={()=>void run(()=>api(`/jobs/${item.id}/action`,'POST',{action:item.status==='awaiting_approval'?'approve':'resume'}).then(load))}
         >
          <Play size={13}/>
          <span>{item.status==='awaiting_approval'?'Approve':'Resume'}</span>
         </button>
        ):null}
       </>
      )}
     </div>
    </div>

    <div className="session-title-bar">
     {editingTitle?(
      <input
       autoFocus
       className="session-title-edit"
       value={titleDraft}
       onChange={e=>setTitleDraft(e.target.value)}
       onBlur={()=>void saveTitle()}
       onKeyDown={e=>{
        if(e.key==='Enter')void saveTitle();
        if(e.key==='Escape')setEditingTitle(false);
       }}
      />
     ):(
      <h1
       className="session-title"
       onClick={()=>{if(canEdit){setTitleDraft(item.title||'');setEditingTitle(true);}}}
       title={canEdit?'Click to rename session':undefined}
      >
       <span>{item.title}</span>
       {canEdit&&<Pencil size={13} className="edit-hint"/>}
      </h1>
     )}

     {(parentFork||childForks.length>0||parentJob||childJobs.length>0)&&(
      <div className="session-lineage">
       {parentFork&&(
        <button type="button" className="lineage-chip" onClick={()=>go('sessions',parentFork.id)} title="Open parent session">
         <GitFork size={11}/>
         <span>Forked from {parentFork.title}</span>
        </button>
       )}
       {childForks.map((f:Item)=>(
        <button key={f.id} type="button" className="lineage-chip" onClick={()=>go('sessions',f.id)} title="Open forked session">
         <GitFork size={11}/>
         <span>Fork: {f.title}</span>
         <Dot status={f.status}/>
        </button>
       ))}
       {parentJob&&(
        <button type="button" className="lineage-chip" onClick={()=>go('sessions',parentJob.id)}>
         <Layers size={11}/>
         <span>Parent: {parentJob.title}</span>
        </button>
       )}
       {childJobs.map((cj:Item)=>(
        <button key={cj.id} type="button" className="lineage-chip" onClick={()=>go('sessions',cj.id)}>
         <Layers size={11}/>
         <span>{kindLabel(cj.kind)}: {cj.title}</span>
         <Dot status={cj.status}/>
        </button>
       ))}
      </div>
     )}
    </div>

    {item.error&&(
     <div className="note note-bad session-error">
      <div className="session-error-text"><AlertCircle size={15}/><span>{item.error}</span></div>
      {canEdit&&<button type="button" className="btn btn-sm" onClick={()=>setModelModal(true)}><Sparkles size={12}/><span>Switch model</span></button>}
     </div>
    )}

    <Tabs
     value={tab}
     onChange={setTab}
     tabs={[
      {id:'conversation',label:'Conversation'},
      {id:'changes',label:'Working tree diff',count:diffData?.files?.length||undefined},
      ...(hierarchyCount>0?[{id:'hierarchy',label:'Hierarchy & Subagents',count:hierarchyCount}]:[]),
      {id:'checks',label:'Checks',count:item.checks?.length||undefined}
     ]}
    />
   </header>

   {tab==='conversation'&&(
    <div className="session-chat-pane">
     <div
      ref={streamWrapRef}
      className="session-stream-wrap"
      onScroll={handleStreamScroll}
      onWheel={handleStreamWheel}
     >
      <div ref={streamInnerRef} className="session-stream">
       {!turns.length && (
        <div className="card padded stack-sm" style={{ padding: '2rem 1.5rem', textAlign: 'center', maxWidth: 640, margin: '2rem auto' }}>
         <Sparkles size={24} style={{ margin: '0 auto', color: 'var(--accent)' }}/>
         <h2 style={{ fontSize: '15px', fontWeight: 650, margin: '4px 0' }}>{item.title}</h2>
         <p className="muted" style={{ fontSize: '13px', margin: '0 auto 1rem' }}>
          {repo ? `Repository: ${repo.name}` : ''} {item.model ? `· Model: ${item.model}` : ''}
         </p>
         <div className="trace-notice" style={{ maxWidth: 480, margin: '0 auto' }}>
          <span>Send an instruction below to start work in this isolated workspace.</span>
         </div>
        </div>
       )}

       {turns.map((turn, tIdx) => {
        if (turn.kind === 'user') {
         return (
          <article key={turn.id} className="turn turn-user">
           <header className="turn-meta">
            <span className="turn-author">{turn.mode === 'steer' ? 'Steer' : turn.mode === 'followup' ? 'Queued follow-up' : turn.mode === 'resume' ? 'Resume' : authorName}</span>
            {turn.created && <span className="muted-meta">{ago(turn.created)}</span>}
            <div className="turn-actions-bar">
             {turn.text && (
              <button
               type="button"
               className="turn-action-btn"
               title="Copy message"
               onClick={() => {
                void navigator.clipboard.writeText(turn.text);
                setCopiedId(String(turn.id));
                setTimeout(() => setCopiedId(null), 2000);
               }}
              >
               {copiedId === String(turn.id) ? <Check size={11} className="tone-ok-text"/> : <Copy size={11}/>}
               <span>{copiedId === String(turn.id) ? 'Copied' : 'Copy'}</span>
              </button>
             )}
             {canEdit && (
              <button
               type="button"
               className="turn-action-btn"
               onClick={() => void handleFork(`${item.title} (fork)`)}
               title="Fork session from current state"
              >
               <GitFork size={11}/>
               <span>Fork</span>
              </button>
             )}
            </div>
           </header>
           {turn.text && <Markdown>{turn.text}</Markdown>}
           <MessageAttachments images={turn.images} attachments={turn.attachments}/>
          </article>
         );
        }

        const isLastAgentTurn = tIdx === turns.length - 1 || turns.slice(tIdx + 1).every(t => t.kind !== 'agent');
        const activity = isLastAgentTurn ? currentActivity : 'Completed';

        return (
          <article key={turn.id} className="turn turn-agent">
           <header className="turn-meta">
            <span className="turn-author"><Sparkles size={12}/>{agent?.name || 'Agent'}</span>
            {turn.created && <span className="muted-meta">{ago(turn.created)}</span>}
            <span className="muted-meta">
             {turn.isRunning ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
               <Loader2 size={12} className="spin tone-live-text"/>
               <span>{activity}</span>
              </span>
             ) : turn.status ? (
              <Status value={turn.status}/>
             ) : null}
            </span>
            <div className="turn-actions-bar">
             {turn.text && (
              <button
               type="button"
               className="turn-action-btn"
               title="Copy response"
               onClick={() => {
                void navigator.clipboard.writeText(turn.text);
                setCopiedId(String(turn.id));
                setTimeout(() => setCopiedId(null), 2000);
               }}
              >
               {copiedId === String(turn.id) ? <Check size={11} className="tone-ok-text"/> : <Copy size={11}/>}
               <span>{copiedId === String(turn.id) ? 'Copied' : 'Copy'}</span>
              </button>
             )}
             {canEdit && (
              <button
               type="button"
               className="turn-action-btn"
               onClick={() => void handleFork(`${item.title} (fork)`)}
               title="Fork session from current state"
              >
               <GitFork size={11}/>
               <span>Fork</span>
              </button>
             )}
            </div>
           </header>

          {turn.thinking ? (
           <ThinkingBlock
            text={turn.thinking}
            isLive={turn.isLiveThinking}
            defaultOpen={turn.isRunning}
           />
          ) : null}

          {turn.tools.length > 0 && (
           turn.tools.length <= 2 ? (
            <div className="trace-tools-list" style={{ display: 'flex', flexDirection: 'column', gap: 6, margin: '6px 0' }}>
             {turn.tools.map((tool, idx) => {
              if (isSubagent(tool.name, tool.args)) {
               return (
                <SubagentCard
                 key={tool.toolCallId || idx}
                 tool={tool}
                 isRunning={!tool.result && turn.isRunning}
                 formatToolData={formatToolData}
                />
               );
              }
              const summaryArg = tool.args?.command || tool.args?.cmd || tool.args?.Path || tool.args?.path || tool.args?.name || '';
              return (
               <details key={tool.toolCallId || idx} className="trace-tool" open={!tool.result && turn.isRunning}>
                <summary>
                 {tool.result !== undefined ? (
                  tool.isError ? <AlertCircle size={13} className="tone-bad-text"/> : <Check size={13} className="tone-ok-text"/>
                 ) : (
                  <Spinner size={13}/>
                 )}
                 <span className="trace-tool-name">{tool.name}</span>
                 {summaryArg && <code className="trace-tool-arg">{String(summaryArg).slice(0, 95)}</code>}
                 {tool.durationMs ? <span className="trace-meta">{(tool.durationMs / 1000).toFixed(1)}s</span> : null}
                </summary>
                <div className="trace-tool-body">
                 {tool.args && Object.keys(tool.args).length > 0 && (
                  <div>
                   <div className="trace-section-label">Input</div>
                   <pre>{formatToolData(tool.args)}</pre>
                  </div>
                 )}
                 {tool.partialUpdate && !tool.result && (
                  <div>
                   <div className="trace-section-label">Live output</div>
                   <pre>{formatToolData(tool.partialUpdate)}</pre>
                  </div>
                 )}
                 {tool.result !== undefined && (
                  <div>
                   <div className={cx('trace-section-label', tool.isError && 'tone-bad-text')}>{tool.isError ? 'Error' : 'Output'}</div>
                   <pre>{formatToolData(tool.result)}</pre>
                  </div>
                 )}
                </div>
               </details>
              );
             })}
            </div>
           ) : (
            <details className="assistant-tools-disclosure" open={turn.isRunning ? true : undefined}>
             <summary className="assistant-tools-summary">
              <Terminal size={12}/>
              <span>Used {turn.tools.length} tools ({turn.tools.map(t => t.name).filter((v, i, a) => a.indexOf(v) === i).join(', ')})</span>
              <ChevronDown size={11} className="disclosure-chevron"/>
             </summary>
             <div className="assistant-tools-list">
              {turn.tools.map((tool, idx) => {
               if (isSubagent(tool.name, tool.args)) {
                return (
                 <SubagentCard
                  key={tool.toolCallId || idx}
                  tool={tool}
                  isRunning={!tool.result && turn.isRunning}
                  formatToolData={formatToolData}
                 />
                );
               }
               const summaryArg = tool.args?.command || tool.args?.cmd || tool.args?.Path || tool.args?.path || tool.args?.name || '';
               return (
                <details key={tool.toolCallId || idx} className="trace-tool" open={!tool.result && turn.isRunning}>
                 <summary>
                  {tool.result !== undefined ? (
                   tool.isError ? <AlertCircle size={13} className="tone-bad-text"/> : <Check size={13} className="tone-ok-text"/>
                  ) : (
                   <Spinner size={13}/>
                  )}
                  <span className="trace-tool-name">{tool.name}</span>
                  {summaryArg && <code className="trace-tool-arg">{String(summaryArg).slice(0, 95)}</code>}
                  {tool.durationMs ? <span className="trace-meta">{(tool.durationMs / 1000).toFixed(1)}s</span> : null}
                 </summary>
                 <div className="trace-tool-body">
                  {tool.args && Object.keys(tool.args).length > 0 && (
                   <div>
                    <div className="trace-section-label">Input</div>
                    <pre>{formatToolData(tool.args)}</pre>
                   </div>
                  )}
                  {tool.partialUpdate && !tool.result && (
                   <div>
                    <div className="trace-section-label">Live output</div>
                    <pre>{formatToolData(tool.partialUpdate)}</pre>
                   </div>
                  )}
                  {tool.result !== undefined && (
                   <div>
                    <div className={cx('trace-section-label', tool.isError && 'tone-bad-text')}>{tool.isError ? 'Error' : 'Output'}</div>
                    <pre>{formatToolData(tool.result)}</pre>
                   </div>
                  )}
                 </div>
                </details>
               );
              })}
             </div>
            </details>
           )
          )}

          {turn.actions.map(act => (
           <div key={act.actionId} className="card padded" style={{ margin: '12px 0', borderColor: 'var(--accent)', background: 'var(--accent-dim)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
             <div>
              <div style={{ fontWeight: 600, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 6 }}>
               <Terminal size={15}/>
               <span>Host Terminal Command Approval Required</span>
              </div>
              <div style={{ margin: '6px 0 4px' }}><code style={{ background: 'rgba(0,0,0,0.2)', padding: '2px 6px', borderRadius: 4 }}>{act.command}</code></div>
              {act.reason && <p className="muted" style={{ fontSize: 13, margin: 0 }}>Reason: {act.reason}</p>}
             </div>
             {isAdmin && !act.isDecided && item.status === 'running' && (
              <div style={{ display: 'flex', gap: 8 }}>
               <button type="button" className="btn btn-sm btn-primary" onClick={() => void api(`/workspace/actions/${act.actionId}/decision`, 'POST', { decision: 'approve' })}>
                Approve
               </button>
               <button type="button" className="btn btn-sm" onClick={() => void api(`/workspace/actions/${act.actionId}/decision`, 'POST', { decision: 'reject' })}>
                Reject
               </button>
              </div>
             )}
            </div>
           </div>
          ))}

          {turn.text ? <Markdown>{turn.text}</Markdown> : null}

          {turn.isRunning && !turn.text && (
           <div className="live-activity-bar">
            {turn.isLiveThinking ? (
             <Brain size={14} className="pulse-icon tone-warn-text"/>
            ) : (
             <Spinner size={14}/>
            )}
            <span>{turn.isLiveThinking ? `Reasoning through solution… (${turn.thinking.length.toLocaleString()} chars)` : activity}</span>
           </div>
          )}

          {turn.error && <div className="note note-bad">{turn.error}</div>}

          {turn.notices.map((n, ni) => (
           <div key={ni} className="trace-notice"><span>{n}</span></div>
          ))}
         </article>
        );
       })}

       {item.status==='idle'&&(
        <div className="trace-notice">
         <span>Forked session ready. Send an instruction below to continue from this worktree and conversation state.</span>
        </div>
       )}

      </div>
     </div>

     <ScrollToBottomButton />

     <div className="session-composer-wrap">
      <div className="session-composer-inner">
       <SessionComposer
        job={item}
        repo={repo}
        canOperate={canEdit}
        onReload={async () => {
         scrollToBottom(false);
         await load();
        }}
        onOpenChange={cId=>go('changes',cId)}
        onOpenModelModal={()=>setModelModal(true)}
       />
      </div>
     </div>
    </div>
   )}

   {tab==='changes'&&(
    <div className="session-tab-pane page-body">
     <div className="toolbar-row">
      <div className="diff-summary-meta">
       <GitBranch size={14}/>
       <code>{short(diffData?.base||item.baseSha||item.sourceSha)||'base'}</code>
       <ArrowRight size={13}/>
       <code>{short(diffData?.head||item.sourceSha)||'worktree'}</code>
       {diffData?.files&&(
        <span className="muted-meta">
         {diffData.files.length} changed {diffData.files.length===1?'file':'files'}
         {diffData.untracked?.length?` · ${diffData.untracked.length} untracked`:''}
        </span>
       )}
      </div>
      <div className="toolbar-actions">
       <button type="button" className="btn btn-sm" onClick={()=>void loadDiff()} disabled={loadingDiff}>
        {loadingDiff&&<Spinner size={12}/>}
        <span>Refresh diff</span>
       </button>
       {canEdit&&item.path&&(
        <button
         type="button"
         className="btn btn-sm btn-primary"
         disabled={item.status==='running'}
         onClick={()=>void run(async()=>{
          const res=await api(`/jobs/${item.id}/submit-change`,'POST',{});
          await load();
          if(res.change?.id)go('changes',res.change.id);
         },'Change request updated')}
        >
         <GitPullRequest size={13}/>
         <span>{item.changeId?'Update change request':'Create change request'}</span>
        </button>
       )}
      </div>
     </div>

     {(item.worktreePruned||diffData?.pruned)&&(
      <div className="trace-notice" style={{marginBottom:12}}>
       <span>Task worktree was pruned by storage retention. Fork this task to recreate a workspace from its saved commit and transcript.</span>
      </div>
     )}

     {(diffData?.files?.length||diffData?.counts?.hidden)?(
      <>
       <div className="toolbar" style={{padding:'0 0 8px'}}>
        <label className="muted-meta" style={{display:'inline-flex',alignItems:'center',gap:6}}>
         <input type="checkbox" checked={showHiddenDiff} onChange={e=>setShowHiddenDiff(e.target.checked)}/>
         <span>Show dependency / generated files{diffData?.counts?.hidden?` (${diffData.counts.hidden})`:''}</span>
        </label>
       </div>
       <div className="diff-file-strip">
        {diffData?.files?.map((f:Item)=>(
         <button
          type="button"
          key={f.path}
          className={cx('diff-file-chip',selectedDiffPath===f.path&&'selected')}
          onClick={()=>setSelectedDiffPath(f.path)}
          style={{cursor:'pointer'}}
         >
          <FileCode2 size={12}/>
          <span>{f.path}</span>
          {(f.additions>0||f.deletions>0)&&(
           <small>
            {f.additions>0&&<span className="tone-ok-text">+{f.additions}</span>}
            {f.deletions>0&&<span className="tone-bad-text"> -{f.deletions}</span>}
           </small>
          )}
          {f.status==='?'&&<small className="muted-meta">untracked</small>}
         </button>
        ))}
       </div>
      </>
     ):null}

     <div className="card">
      {loadingFileDiff?(
       <div className="padded"><Spinner size={14}/> <span>Loading file diff…</span></div>
      ):fileDiff?.tooLarge?(
       <div className="padded muted">File exceeds preview size limit; no text downloaded.</div>
      ):fileDiff?.file?.binary?(
       <div className="padded muted">Binary file; no text diff available.</div>
      ):(
       <DiffBlock diff={fileDiff?.patch}/>
      )}
     </div>
    </div>
   )}

   {tab==='hierarchy'&&(
    <div className="session-tab-pane page-body">
     <div className="grid-2">
      <section className="card padded">
       <h3 className="section-title"><GitFork size={14}/><span>Session Lineage & Forks</span></h3>
       <div className="stack-sm">
        {parentFork&&(
         <button type="button" className="row-item" onClick={()=>go('sessions',parentFork.id)}>
          <Dot status={parentFork.status}/>
          <div className="row-main">
           <strong>{parentFork.title}</strong>
           <small>Parent session · {ago(parentFork.created)}</small>
          </div>
          <Status value={parentFork.status}/>
         </button>
        )}
        <div className="row-item active-row">
         <Dot status={item.status}/>
         <div className="row-main">
          <strong>{item.title} (current)</strong>
          <small>{kindLabel(item.kind)} · {item.model||repo?.model||'Default model'}</small>
         </div>
         <Status value={item.status}/>
        </div>
        {childForks.map((f:Item)=>(
         <button key={f.id} type="button" className="row-item" onClick={()=>go('sessions',f.id)}>
          <Dot status={f.status}/>
          <div className="row-main">
           <strong>{f.title}</strong>
           <small>Fork · {ago(f.created)}</small>
          </div>
          <Status value={f.status}/>
         </button>
        ))}
        {childJobs.map((cj:Item)=>(
         <button key={cj.id} type="button" className="row-item" onClick={()=>go('sessions',cj.id)}>
          <Dot status={cj.status}/>
          <div className="row-main">
           <strong>{cj.title}</strong>
           <small>Child {kindLabel(cj.kind)} · {ago(cj.created)}</small>
          </div>
          <Status value={cj.status}/>
         </button>
        ))}
       </div>
      </section>

      <section className="card padded">
       <h3 className="section-title"><Bot size={14}/><span>Delegated Subagents ({subagentCalls.length})</span></h3>
       {subagentCalls.length?(
        <div className="stack-sm">
         {subagentCalls.map((call,idx)=>(
          <SubagentCard key={idx} tool={call} isRunning={!call.result&&item.status==='running'} formatToolData={formatToolData}/>
         ))}
        </div>
       ):(
        <p className="muted">No subagents were invoked during this session.</p>
       )}
      </section>
     </div>
    </div>
   )}

   {tab==='checks'&&(
    <div className="session-tab-pane page-body">
     {item.checks?.length?(
      <div className="stack-sm">
       {item.checks.map((c:Item)=>{
        const lazy=checkLogs[c.id];
        const logText=c.log!==undefined?c.log:lazy?.log;
        return (
         <details
          key={c.id}
          className="card check-card"
          open={c.status==='failed'}
          onToggle={e=>{if((e.currentTarget as HTMLDetailsElement).open&&c.hasLog&&logText===undefined)void loadCheckLog(c.id);}}
         >
          <summary>
           <Status value={c.status}/>
           <code>{short(c.sourceSha)}</code>
           <span className="muted-meta">{ago(c.created)}</span>
          </summary>
          <pre className="terminal">{lazy?.loading?'Loading output…':lazy?.error||logText||'No test output recorded.'}</pre>
         </details>
        );
       })}
      </div>
     ):(
      <Empty icon={CheckCheck} title="No checks recorded">
       Configure a test command in repository settings to run automated verification.
      </Empty>
     )}
    </div>
   )}

   {modelModal&&(
    <SwitchModelModal
     item={item}
     onClose={()=>setModelModal(false)}
     onSaved={async(m,resumed)=>{
      await load();
      await refresh();
      notify(resumed?`Switched to ${m} and resumed`:`Model set to ${m}`);
     }}
    />
   )}
  </div>
 );
}
