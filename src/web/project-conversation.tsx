import { postWithWorkerDefault } from './workspace/worker-defaults';
import { WorkerModelsButton } from './workspace/WorkerModelsButton';
import React,{useEffect,useMemo,useState} from 'react';
import {Sparkles,Terminal,Check,AlertCircle,Brain,Loader2,ChevronRight,Search,X,ExternalLink} from 'lucide-react';

function eventText(data:any):string{return typeof data==='string'?data:(typeof data?.text==='string'?data.text:'');}
import {api,thinkingLevels,ago,cx,subscribeSse,type Item} from './lib';
import {ErrorNote,Spinner,Status,useWorkspace} from './ui';
import {Markdown} from './markdown';
import {buildModelChoices} from './composer';
import {ThinkingBlock} from './session-view';
import {isSubagent,SubagentCard,formatToolData} from './subagent';
import {useChatScroll} from './chat-scroll';
import {classifyLinkedBucket,sortDelegatedJobs} from './workspace/linked-work';
import './project-conversation.css';

function correlateRunTools(events: Item[] = []): Item[] {
 const tools: Item[] = [];
 for(const e of events){
  if(e.type==='tool'){
   tools.push({
    toolCallId: e.data?.toolCallId || e.data?.id || e.data?.callId,
    name: e.data?.name || 'tool',
    args: e.data?.args,
    partialUpdate: '',
    durationMs: undefined,
    result: undefined,
    isError: undefined
   });
  }else if(e.type==='tool_update'){
   const id=e.data?.toolCallId || e.data?.id || e.data?.callId;
   const target=tools.slice().reverse().find(t=>id?t.toolCallId===id:true);
   if(target){
    if(e.data?.args)target.args=e.data.args;
    target.partialUpdate=(e.data?.partialResult?formatToolData(e.data.partialResult):'')||
     (target.partialUpdate||'')+(typeof e.data?.update==='string'?e.data.update:JSON.stringify(e.data?.update||''));
   }
  }else if(e.type==='tool_result'){
   const id=e.data?.toolCallId || e.data?.id || e.data?.callId;
   const target=tools.slice().reverse().find(t=>id?t.toolCallId===id:!t.result);
   if(target){
    target.result=e.data?.result;
    target.isError=e.data?.isError;
    target.durationMs=e.data?.durationMs;
   }else{
    tools.push({
     toolCallId: id,
     name: e.data?.name || 'tool',
     result: e.data?.result,
     isError: e.data?.isError,
     durationMs: e.data?.durationMs
    });
   }
  }
 }
 return tools;
}

function CoordinatorToolView({tool,isRunning}:{tool:Item,isRunning?:boolean}){
 if(isSubagent(tool.name,tool.args)){
  return <SubagentCard tool={tool} isRunning={isRunning} formatToolData={formatToolData}/>;
 }

 const isCmd=['terminal','host_terminal','bash','run_command','workspace','exec'].includes(tool.name)||
  Boolean(tool.args?.command || tool.args?.cmd || tool.args?.CommandLine);
 const commandStr=tool.args?.command || tool.args?.cmd || tool.args?.CommandLine;
 const summaryArg=commandStr || tool.args?.title || tool.args?.changeId || tool.args?.jobId || tool.args?.repoId || tool.args?.path || tool.args?.name || '';

 return (
  <details className="trace-tool" open={isRunning || (!tool.result && !tool.isError)}>
   <summary>
    {tool.result!==undefined?(
     tool.isError?<AlertCircle size={13} className="tone-bad-text"/>:<Check size={13} className="tone-ok-text"/>
    ):(
     <Spinner size={13}/>
    )}
    {isCmd?<Terminal size={13} className="tone-accent-text"/>:null}
    <span className="trace-tool-name">{tool.name}</span>
    {summaryArg&&<code className="trace-tool-arg">{String(summaryArg).slice(0,95)}</code>}
    {tool.durationMs?<span className="trace-meta">{(tool.durationMs/1000).toFixed(1)}s</span>:null}
   </summary>
   <div className="trace-tool-body">
    {tool.args&&Object.keys(tool.args).length>0&&(
     <div>
      <div className="trace-section-label">{isCmd?'Command':'Input'}</div>
      {isCmd&&commandStr?(
       <pre className="terminal">$ {commandStr}{tool.args?.cwd?`\n# cwd: ${tool.args.cwd}`:''}</pre>
      ):(
       <pre>{formatToolData(tool.args)}</pre>
      )}
     </div>
    )}
    {tool.partialUpdate&&!tool.result&&(
     <div>
      <div className="trace-section-label">Live output</div>
      <pre className={isCmd?'terminal':undefined}>{formatToolData(tool.partialUpdate)}</pre>
     </div>
    )}
    {tool.result!==undefined&&(
     <div>
      <div className={cx('trace-section-label',tool.isError&&'tone-bad-text')}>
       {tool.isError?'Error':isCmd?'Terminal output':'Output'}
      </div>
      <pre className={isCmd?'terminal':undefined}>{formatToolData(tool.result)}</pre>
     </div>
    )}
   </div>
  </details>
 );
}

function getRunActivity(run:Item,tools:Item[]):string{
 const lastEvent=(run.events||[]).at(-1);
 if(lastEvent?.type==='thinking')return 'Reasoning…';
 const activeTool=tools.slice().reverse().find(t=>!t.result);
 if(activeTool){
  const isCmd=['terminal','host_terminal','bash','run_command','workspace','exec'].includes(activeTool.name)||
   Boolean(activeTool.args?.command || activeTool.args?.cmd || activeTool.args?.CommandLine);
  if(isCmd){
   const cmd=activeTool.args?.command || activeTool.args?.cmd || activeTool.args?.CommandLine || '';
   return cmd?`Running: ${cmd.slice(0,45)}`:'Running command…';
  }
  if(isSubagent(activeTool.name,activeTool.args)){
   return 'Subagent active…';
  }
  return `Executing ${activeTool.name}…`;
 }
 if(lastEvent?.type==='text')return 'Streaming response…';
 return 'Coordinating…';
}

/** A shared, persistent coordinator conversation, separate from Docker task transcripts. */
export function ProjectConversation({projectId,changeId,active=true}:{projectId:string,changeId?:string,active?:boolean}){
 return <Conversation key={`${projectId}:${changeId||''}`} projectId={projectId} changeId={changeId} active={active}/>;
}

function Conversation({projectId,changeId,active=true}:{projectId:string,changeId?:string,active?:boolean}){
 const {state,catalog,canEdit,go,me}=useWorkspace();
 const endpoint=changeId?`/changes/${changeId}/conversation`:`/projects/${projectId}/conversation`;
 const connections=(state.connections||[]).filter((c:Item)=>c.status==='connected'&&(c.ownerId===me.id||c.shared&&c.projects?.includes(projectId)));
 const choices=buildModelChoices(connections,catalog);
 const [data,setData]=useState<Item|null>(null),[draft,setDraft]=useState(''),[error,setError]=useState('');
 const [selection,setSelection]=useState(''),[thinkingLevel,setThinkingLevel]=useState('off'),[busy,setBusy]=useState(false);
 const workspaceSessionId=data?.session?.id||data?.thread?.id;
 const running=Boolean(data?.runs?.some((r:Item)=>['queued','running'].includes(r.status))||['queued','running'].includes(data?.session?.status));
 const remembered=choices.find(c=>c.connectionId===(data?.session?.connectionId||data?.thread?.connectionId)&&c.model===(data?.session?.model||data?.thread?.model))?.value;
 const modelKey=selection||remembered||choices[0]?.value||'';
 const selected=choices.find(c=>c.value===modelKey);

 const {
  streamWrapRef,
  streamInnerRef,
  handleStreamScroll,
  handleStreamWheel,
  scrollToBottom,
  ScrollToBottomButton
 } = useChatScroll([data?.messages?.length, data?.runs?.length, data?.runs?.at(-1)?.events?.length, running]);

 useEffect(()=>{
  if(!active)return;
  let disposed=false,sseConnected=false,seenReady=false;
  const load=async()=>{
   try{const result=await api(`${endpoint}?view=summary`);if(!disposed){setData(result);setError('');}}catch(e){if(!disposed)setError((e as Error).message);}
  };
  void load();
  const unsubscribe=subscribeSse(`/api${endpoint}/events`,{
   onStatusChange:(connected)=>{sseConnected=connected;},
   onEvent:(eventName,payload)=>{
    if(disposed)return;
    if(eventName==='ready'){if(seenReady)void load();seenReady=true;return;}
    if(eventName==='conversation_update'||eventName==='session_update'){void load();return;}
    if(eventName==='run_event'||eventName==='event'){
     if(['usage','status','session','user','context'].includes(payload?.type))return;
     const runId=payload?.runId||payload?.data?.turnId;
     if(!runId)return;
     setData(prev=>{
      if(!prev)return prev;
      const runs=Array.isArray(prev.runs)?prev.runs:[];
      const idx=runs.findIndex((r:Item)=>r.id===runId);
      const ev={seq:payload.seq,job:payload.job||runId,type:payload.type,data:payload.data,created:payload.created};
      if(idx===-1){
       return {...prev,runs:[...runs,{id:runId,status:'running',created:payload.created,events:[ev]}]};
      }
      const existing=runs[idx];
      const existingEvents=Array.isArray(existing.events)?existing.events:[];
      if(typeof ev.seq==='number'&&existingEvents.some((x:any)=>x.seq===ev.seq))return prev;
      const updatedRuns=[...runs];
      updatedRuns[idx]={...existing,events:[...existingEvents,ev]};
      return {...prev,runs:updatedRuns};
     });
    }
   }
  });
  const fallback=setInterval(()=>{
   if(!disposed&&!sseConnected&&document.visibilityState==='visible')void load();
  },15000);
  return ()=>{disposed=true;unsubscribe();clearInterval(fallback);};
 },[endpoint,active]);

 const send=async(e:React.FormEvent)=>{
  e.preventDefault();if(!draft.trim()||!selected||busy||running||!data)return;
  setBusy(true);setError('');
  try{
   await postWithWorkerDefault(data?.newConversation ? me.id : undefined, projectId, defaults =>
    api(endpoint,'POST',{...defaults,message:draft,connectionId:selected.connectionId,model:selected.model,thinkingLevel}));
   setDraft('');
   scrollToBottom(false);
   setData(await api(`${endpoint}?view=summary`));
  }catch(e){setError((e as Error).message);}finally{setBusy(false);}
 };

 const stop=async()=>{
  setBusy(true);setError('');try{await api(endpoint+'/stop','POST',{});setData(await api(`${endpoint}?view=summary`));}catch(e){setError((e as Error).message);}finally{setBusy(false);}
 };

 const [jobsExpanded,setJobsExpanded]=useState(false);
 const [jobsFilter,setJobsFilter]=useState<'all'|'active'|'attention'>('all');
 const [jobsSearch,setJobsSearch]=useState('');
 useEffect(()=>{setJobsExpanded(false);setJobsFilter('all');setJobsSearch('');},[endpoint,workspaceSessionId]);
 const rawJobs=(state.jobs||[]).filter((j:Item)=>j.projectId===projectId&&Boolean(workspaceSessionId)&&(j.workspaceSessionId===workspaceSessionId||j.projectThreadId===workspaceSessionId||j.parentProjectThreadId===workspaceSessionId));
 const jobs=useMemo(()=>sortDelegatedJobs(rawJobs),[rawJobs]);
 const activeJobsCount=useMemo(()=>jobs.filter((j:Item)=>classifyLinkedBucket(j.status)==='active').length,[jobs]);
 const attentionJobsCount=useMemo(()=>jobs.filter((j:Item)=>classifyLinkedBucket(j.status)==='attention').length,[jobs]);
 const DELEGATED_PREVIEW_LIMIT=6;
 const hasJobsOverflow=jobs.length>DELEGATED_PREVIEW_LIMIT;
 const filteredJobs=useMemo(()=>{
  const q=jobsSearch.trim().toLowerCase();
  return jobs.filter((j:Item)=>{
   const bucket=classifyLinkedBucket(j.status);
   if(jobsFilter==='active'&&bucket!=='active')return false;
   if(jobsFilter==='attention'&&bucket!=='attention')return false;
   if(q){
    const hay=[j.title,j.kind,j.status,j.id].filter(Boolean).join(' ').toLowerCase();
    if(!hay.includes(q))return false;
   }
   return true;
  });
 },[jobs,jobsFilter,jobsSearch]);
 const visibleJobs=jobsExpanded||!hasJobsOverflow?filteredJobs:jobs.slice(0,DELEGATED_PREVIEW_LIMIT);

 const runIds=new Set((data?.runs||[]).map((r:Item)=>r.id));
 const messages=(data?.messages||[]).filter((m:Item)=>!m.runId||!runIds.has(m.runId));
 const timeline=[
  ...messages.map((m:Item)=>({...m,entryType:'message'})),
  ...(data?.runs||[]).map((r:Item)=>({...r,entryType:'run'}))
 ].sort((a:Item,b:Item)=>{
  const ta=new Date(a.created||0).getTime();
  const tb=new Date(b.created||0).getTime();
  if(ta!==tb)return ta-tb;
  const diff=(a.created||'').localeCompare(b.created||'');
  if(diff!==0)return diff;
  if(a.role==='user'&&b.role!=='user')return -1;
  if(a.role!=='user'&&b.role==='user')return 1;
  return 0;
 });

 return <section className="project-conversation" aria-label={changeId?'Change coordinator conversation':'Project coordinator conversation'}>
  <header className="section-head">
   <div>
    <h3>{changeId?'Change conversation':'Project conversation'}</h3>
    <p className="muted">Plan here. Repository work runs in linked Docker tasks.</p>
   </div>
   <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}}>
    {running?<span className="live-activity-bar" style={{fontSize:12,padding:'4px 10px'}}><Loader2 size={12} className="spin tone-live-text"/> Coordinating…</span>:null}
    {workspaceSessionId?(
     <button type="button" className="btn btn-sm" onClick={()=>go('chat',workspaceSessionId,{project:projectId})}>
      <ExternalLink size={12}/>
      <span>Open in Workspace</span>
     </button>
    ):null}
   </div>
  </header>
  <ErrorNote>{error}</ErrorNote>
  {!data&&!error?<Spinner/>:null}
  <div
   ref={streamWrapRef}
   className="conversation-messages"
   aria-live="polite"
   aria-relevant="additions text"
   onScroll={handleStreamScroll}
   onWheel={handleStreamWheel}
  >
   <div ref={streamInnerRef} style={{display:'flex',flexDirection:'column',gap:12}}>
   {timeline.length===0?<p className="muted">Discuss requirements, ask about the project, or delegate a task. This conversation is shared with project members.</p>:null}
   {timeline.map((entry:Item)=>{
    if(entry.entryType==='message'){
     const isUser=entry.role==='user';
     return (
      <article key={entry.id} className={cx('turn',isUser?'turn-user':'turn-agent','conversation-message',`message-${entry.role}`)}>
       <header className="turn-meta">
        <span className="turn-author">{isUser?'Operator':<><Sparkles size={12}/>Coordinator</>}</span>
        {entry.created&&<span className="muted-meta">{ago(entry.created)}</span>}
       </header>
       <Markdown>{entry.text}</Markdown>
      </article>
     );
    }

    const run=entry;
    const isRunActive=['queued','running'].includes(run.status);
    const tools=correlateRunTools(run.events);
    const thinkingText=(run.events||[]).filter((e:Item)=>e.type==='thinking').map((e:Item)=>eventText(e.data)).join('');
    const isLiveThinking=isRunActive&&(run.events||[]).at(-1)?.type==='thinking';
    const activity=getRunActivity(run,tools);
    const answer=data?.messages?.find((m:Item)=>m.runId===run.id);
    const text=answer?.text||(run.events||[]).filter((e:Item)=>e.type==='text').map((e:Item)=>eventText(e.data)).join('');
    const runJobs=(state.jobs||[]).filter((j:Item)=>j.workspaceTurnId===run.id||j.projectRunId===run.id||j.parentRunId===run.id);

    return (
     <article key={run.id} className="turn turn-agent conversation-message message-assistant">
      <header className="turn-meta">
       <span className="turn-author"><Sparkles size={12}/>Coordinator</span>
       {run.created&&<span className="muted-meta">{ago(run.created)}</span>}
       <span className="muted-meta">
        {isRunActive?(
         <span style={{display:'inline-flex',alignItems:'center',gap:5}}>
          <Loader2 size={12} className="spin tone-live-text"/>
          <span>{activity}</span>
         </span>
        ):(
         <Status value={run.status}/>
        )}
       </span>
      </header>

      {thinkingText?(
       <ThinkingBlock
        text={thinkingText}
        isLive={isLiveThinking}
        defaultOpen={isRunActive}
       />
      ):null}

      {tools.length>0?(
       <div className="trace-tools-list">
        {tools.map((tool,idx)=>(
         <CoordinatorToolView
          key={tool.toolCallId||idx}
          tool={tool}
          isRunning={!tool.result&&isRunActive}
         />
        ))}
       </div>
      ):null}

      {text?(
       <Markdown>{text}</Markdown>
      ):isRunActive?(
       <div className="live-activity-bar">
        {isLiveThinking?(
         <Brain size={14} className="pulse-icon tone-warn-text"/>
        ):(
         <Spinner size={14}/>
        )}
        <span>{isLiveThinking?`Reasoning through solution… (${thinkingText.length.toLocaleString()} chars)`:activity}</span>
       </div>
      ):null}

      {run.continuedByRunId&&!run.error?<div className="muted-meta" style={{fontSize:12}}>Continued automatically after service restart.</div>:null}
      {run.error?<ErrorNote>{run.error}</ErrorNote>:null}

      {runJobs.length>0?(
       <div className="admin-session-cards stack-xs" style={{marginTop:'0.75rem'}}>
        {runJobs.map((j:Item)=>(
         <div key={j.id} className="admin-session-card">
          <div className="admin-session-card-left">
           <div className="admin-session-card-title-row">
            <Sparkles size={14} style={{color:'var(--accent)'}}/>
            <strong style={{fontSize:'13px'}}>{j.title}</strong>
            <span className="tag tag-sm" style={{textTransform:'capitalize'}}>{j.status}</span>
           </div>
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={()=>go('sessions',j.id)}>
           <span>Open Session</span>
          </button>
         </div>
        ))}
       </div>
      ):null}
     </article>
    );
   })}
   </div>
  </div>
  <ScrollToBottomButton />
  {jobs.length?(
   <div className="conversation-jobs" role="region" aria-label="Delegated tasks">
    <div className="conversation-jobs-head">
     <div className="conversation-jobs-title">
      <h4>Delegated tasks ({jobs.length})</h4>
      {activeJobsCount>0?<span className="ws-status-chip live ws-linked-summary-pill">{activeJobsCount} active</span>:null}
      {attentionJobsCount>0?<span className="ws-status-chip bad ws-linked-summary-pill">{attentionJobsCount} attention</span>:null}
     </div>
     {hasJobsOverflow?(
      <button
       type="button"
       className="conversation-jobs-toggle"
       aria-expanded={jobsExpanded}
       aria-controls="conversation-jobs-list"
       onClick={()=>setJobsExpanded(v=>!v)}
      >
       <ChevronRight size={12} className={cx(jobsExpanded&&'rotated')} aria-hidden="true"/>
       <span>{jobsExpanded?'Collapse':`Show all (${jobs.length})`}</span>
      </button>
     ):null}
    </div>
    {jobsExpanded&&hasJobsOverflow?(
     <div className="conversation-jobs-controls">
      <div className="conversation-jobs-pills" role="group" aria-label="Filter delegated tasks">
       {([['all',`All (${jobs.length})`],['active',`Active (${activeJobsCount})`],['attention',`Attention (${attentionJobsCount})`]] as const).map(([key,label])=>(
        <button key={key} type="button" aria-pressed={jobsFilter===key} className={cx('ws-filter-pill',jobsFilter===key&&'on')} onClick={()=>setJobsFilter(key)}>{label}</button>
       ))}
      </div>
      <div className="conversation-jobs-search">
       <Search size={12} aria-hidden="true"/>
       <input type="text" aria-label="Search delegated tasks" placeholder="Search tasks…" value={jobsSearch} onChange={e=>setJobsSearch(e.target.value)}/>
       {jobsSearch?(
        <button type="button" className="ws-search-clear" aria-label="Clear delegated tasks search" onClick={()=>setJobsSearch('')}>
         <X size={11} aria-hidden="true"/>
        </button>
       ):null}
      </div>
     </div>
    ):null}
    <div id="conversation-jobs-list" className={jobsExpanded?'conversation-jobs-list':'conversation-jobs-strip'}>
     {visibleJobs.length===0?(
      <div className="ws-linked-empty">
       <span>No delegated tasks match the current filter.</span>
       <button type="button" className="btn btn-sm" onClick={()=>{setJobsFilter('all');setJobsSearch('');}}>Reset filters</button>
      </div>
     ):visibleJobs.map((j:Item)=>(
      <button key={j.id} type="button" className="btn btn-sm conversation-job-chip" title={`${j.title||j.kind||j.id} (${j.status||'unknown'})`} onClick={()=>go('sessions',j.id)}>
       <span className="conversation-job-title">{j.title||j.kind||j.id}</span>
       <span>·</span>
       <Status value={j.status}/>
      </button>
     ))}
    </div>
   </div>
  ):null}
  {canEdit?<form className="composer-card" onSubmit={send}>
   <textarea aria-label="Message project coordinator" className="composer-textarea" rows={3} value={draft} onChange={e=>setDraft(e.target.value)} placeholder="Discuss or delegate project work…" onKeyDown={e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}/>
   <div className="composer-toolbar">
    <label>Model <select aria-label="Coordinator model" value={modelKey} disabled={busy||running} onChange={e=>setSelection(e.target.value)}>{choices.length===0?<option value="">Connect a model provider</option>:choices.map(c=><option key={c.value} value={c.value}>{c.label} · {c.hint}</option>)}</select></label>
    <label>Thinking <select aria-label="Coordinator thinking level" value={thinkingLevel} disabled={busy||running} onChange={e=>setThinkingLevel(e.target.value)}>{thinkingLevels.map(level=><option key={level} value={level}>{level}</option>)}</select></label>
    <WorkerModelsButton userId={me.id} projectId={projectId} endpoint={`${endpoint}/worker-models`} />
    {running?<button className="btn" type="button" disabled={busy} onClick={()=>void stop()}>Stop coordinator</button>:<button className="btn btn-primary" type="submit" disabled={busy||!selected||!draft.trim()||!data}>{busy?<Spinner/>:'Send'}</button>}
   </div>
  </form>:<p className="muted">Read-only conversation. Project operator permission is required to send messages.</p>}
 </section>;
}
