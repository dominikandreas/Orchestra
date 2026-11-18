import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {Item} from './lib';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

type Props={api:(path:string,method?:string,data?:any)=>Promise<any>;projects:Item[];repos:Item[];connections:Item[];projectId:string;sessionId:string|null;initialAgentId?:string;canEdit:boolean;isAdmin:boolean;onProject:(id:string)=>void;onSession:(id:string)=>void};
export function ChatWorkspace({api,projects,repos,connections,projectId,sessionId,initialAgentId,canEdit,isAdmin,onProject,onSession}:Props){
 const project=projectId==='all'?(projects[0]?.id||''):projectId;
 const [workspace,setWorkspace]=useState<Item>({sessions:[],scopes:[],agents:[]});
 const [snapshot,setSnapshot]=useState<Item|null>(null),[stream,setStream]=useState<Item[]>([]);
 const [scope,setScope]=useState(''),[agent,setAgent]=useState('orchestra'),[mode,setMode]=useState('host');
 const [connection,setConnection]=useState(''),[model,setModel]=useState(''),[message,setMessage]=useState('');
 const [edits,setEdits]=useState(false),[commands,setCommands]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [memory,setMemory]=useState<Item[]|null>(null),[memoryPath,setMemoryPath]=useState('MEMORY.md'),[memoryDraft,setMemoryDraft]=useState('');
 const [navOpen,setNavOpen]=useState(false);
 const [projectState,setProjectState]=useState<'loading'|'ready'|'error'>('loading'),[projectError,setProjectError]=useState('');
 const [activity,setActivity]=useState('');
 const [following,setFollowing]=useState(true);
 const transcriptRef=useRef<HTMLDivElement>(null),transcriptEndRef=useRef<HTMLDivElement>(null),conversationRef=useRef<HTMLDivElement>(null),followRef=useRef(true),activityCount=useRef(0);
 const headingRef=useRef<HTMLHeadingElement>(null),navButtonRef=useRef<HTMLButtonElement>(null),pendingFocus=useRef<string|null>(null);
 const [target,setTarget]=useState(''),[communication,setCommunication]=useState('');
 const [scopeRepo,setScopeRepo]=useState(''),[scopeName,setScopeName]=useState(''),[directory,setDirectory]=useState('');
 useEffect(()=>{if(initialAgentId)setAgent(initialAgentId);},[initialAgentId]);
 const generation=useRef(0),projectGeneration=useRef(0);
 const session=snapshot?.session;
 const [providerChoices,setProviderChoices]=useState<Item[]>([]);
 const [connectionState,setConnectionState]=useState('loading'),[modelState,setModelState]=useState('idle'),[modelError,setModelError]=useState('');
 const [catalog,setCatalog]=useState<{project:string;connection:string;models:Item[]}|null>(null);
 const [retry,setRetry]=useState(0);
 const connectionRevision=JSON.stringify(connections.map(c=>[c.id,c.name,c.status,c.ownerId,c.shared,c.projects,c.config]));
 useEffect(()=>{
  let stopped=false;setProviderChoices([]);setConnectionState('loading');
  if(!project){setConnectionState('empty');return;}
  api(`/workspace/projects/${encodeURIComponent(project)}/connections`).then(list=>{if(stopped)return;setProviderChoices(list);setConnectionState(list.length?'ready':'empty');setConnection(old=>list.some((c:Item)=>c.id===old)?old:list[0]?.id||'');}).catch(()=>{if(!stopped)setConnectionState('error');});
  return()=>{stopped=true;};
 },[project,connectionRevision,retry]);
 useEffect(()=>{
  let stopped=false;setCatalog(null);setModelError('');
  if(!project||!connection){setModelState('idle');return;}
  setModelState('loading');
  api(`/workspace/projects/${encodeURIComponent(project)}/connections/${encodeURIComponent(connection)}/models`).then(result=>{if(stopped)return;const models=result.models as Item[];setCatalog({project,connection,models});setModel(old=>models.some(m=>m.id===old)?old:models[0]?.id||'');setModelState(models.length?'ready':'empty');}).catch(e=>{if(!stopped){setModelState('error');setModelError((e as Error).message||'Model discovery failed. Check the connection and retry.');}});
  return()=>{stopped=true;};
 },[project,connection,connectionRevision,retry]);
 const validModels=catalog&&catalog.project===project&&catalog.connection===connection?catalog.models:[];
 const validModel=connectionState==='ready'&&providerChoices.some(c=>c.id===connection)&&validModels.some(m=>m.id===model);
 useEffect(()=>{
  const epoch=++projectGeneration.current;setProjectState('loading');setProjectError('');setBusy(false);setWorkspace({sessions:[],scopes:[],agents:[]});setScope('');setAgent(initialAgentId||'orchestra');setScopeRepo('');setDirectory('');setScopeName('');setError('');
  if(!project){setProjectState('ready');return;}
  let stopped=false,loading=false;
  const load=async()=>{if(loading)return;loading=true;try{const next=await api(`/workspace/projects/${project}`);if(!stopped&&epoch===projectGeneration.current){setWorkspace(next);setProjectState('ready');setProjectError('');}}catch(e){if(!stopped&&epoch===projectGeneration.current){setProjectState('error');setProjectError(String(e));}}finally{loading=false;}};
  void load();const timer=setInterval(load,1800);return()=>{stopped=true;clearInterval(timer);};
 },[project]);
 useEffect(()=>{
  const epoch=++generation.current;followRef.current=true;setFollowing(true);activityCount.current=0;setActivity('');setBusy(false);setSnapshot(null);setStream([]);setMemory(null);setTarget('');setMessage('');setEdits(false);setCommands(false);setError('');
  if(!sessionId||!project)return;
  let stopped=false,cursor=0,initialized=false;const announcedTurns=new Set<string>();
  const load=async()=>{
   try{
    const notices:string[]=[];let more=true;while(more&&!stopped){const next=await api(`/workspace/sessions/${sessionId}?after=${cursor}`);if(stopped||epoch!==generation.current)return;if(next.session.projectId!==project){setError('This session belongs to another project. Select a conversation in this project.');return;}
     if(initialized){for(const event of next.events){if(event.type==='text'&&!announcedTurns.has(event.data.turnId)){announcedTurns.add(event.data.turnId);notices.push(`${next.session.agentName} is responding.`);}else if(event.type==='tool')notices.push(`Tool activity: ${event.data.name||'tool'} started.`);else if(event.type==='result')notices.push(`${next.session.agentName} completed a response.`);else if(['communication','child_result','user'].includes(event.type))notices.push('New conversation activity.');else if(event.type==='status'&&['failed','cancelled','interrupted'].includes(event.data.status))notices.push(`Turn ${event.data.status}.`);}}else{for(const event of next.events)if(event.type==='text')announcedTurns.add(event.data.turnId);}
     setSnapshot(next);setStream(old=>{const seen=new Set(old.map(e=>e.seq));const added=next.events.filter((e:Item)=>{if(seen.has(e.seq))return false;seen.add(e.seq);return true;});return added.length?[...old,...added]:old;});cursor=next.next;more=next.hasMore;}if(notices.length){const counts=new Map<string,number>();for(const notice of notices)counts.set(notice,(counts.get(notice)||0)+1);setActivity(`Update ${++activityCount.current}. ${[...counts].map(([notice,count])=>count>1?`${notice} (${count} events)` : notice).join(' ')}`);}initialized=true;
   }catch(e){if(!stopped)setError(String(e));}
  };
  let loading=false;const poll=async()=>{if(loading)return;loading=true;try{await load();}finally{loading=false;}};void poll();const timer=setInterval(poll,700);return()=>{stopped=true;clearInterval(timer);};
 },[sessionId,project]);
 // Follow the end of the output, not the end of the scrollport: controls and
 // approvals can be taller than the viewport. Users can still scroll to them.
 const scrollToLatest=()=>{const el=conversationRef.current,end=transcriptEndRef.current;if(!el||!end)return;const viewport=el.getBoundingClientRect(),marker=end.getBoundingClientRect();el.scrollTop+=marker.bottom-(viewport.top+el.clientTop+el.clientHeight)+12;};
 const composerEngaged=()=>!!conversationRef.current?.querySelector('.chat-composer')?.contains(document.activeElement);
 useLayoutEffect(()=>{if(followRef.current){if(composerEngaged()){followRef.current=false;setFollowing(false);}else scrollToLatest();}},[stream,sessionId,session?.id]);
 const onTranscriptScroll=()=>{const el=conversationRef.current,end=transcriptEndRef.current;if(!el||!end)return;const viewport=el.getBoundingClientRect(),marker=end.getBoundingClientRect(),top=viewport.top+el.clientTop,bottom=top+el.clientHeight;const visible=marker.bottom>=top&&marker.bottom<=bottom+48;followRef.current=visible;setFollowing(visible);};
 const jumpToLatest=()=>{followRef.current=true;setFollowing(true);scrollToLatest();transcriptRef.current?.focus({preventScroll:true});};
 useEffect(()=>{if(session&&pendingFocus.current===session.id){headingRef.current?.focus({preventScroll:true});pendingFocus.current=null;}},[session]);
 const navigateSession=(id:string)=>{setNavOpen(false);pendingFocus.current=id;if(session?.id===id){headingRef.current?.focus({preventScroll:true});pendingFocus.current=null;}onSession(id);};
 const action=async(fn:()=>Promise<void>)=>{const epoch=generation.current;setBusy(true);setError('');try{await fn();}catch(e){if(epoch===generation.current)setError((e as Error).message);}finally{if(epoch===generation.current)setBusy(false);}};
 const create=async(parent?:string)=>{
  const epoch=projectGeneration.current,sessionEpoch=generation.current;
  const s=await api(`/workspace/projects/${project}/sessions`,'POST',{title:parent?'Child conversation':'New conversation',scopeId:parent?session?.scopeId:scope||undefined,agentId:parent?session?.agentId:agent,mode:parent?session?.mode:mode,parentSessionId:parent});
  if(epoch!==projectGeneration.current||sessionEpoch!==generation.current)return;setWorkspace(w=>({...w,sessions:[...w.sessions,s]}));navigateSession(s.id);
 };
 const send=async()=>{
  if(!session||!validModel)return;const epoch=generation.current;followRef.current=true;setFollowing(true);if(!composerEngaged())scrollToLatest();
  await api(`/workspace/sessions/${session.id}/messages`,'POST',{message,connectionId:connection,model,allowEdits:edits,allowCommands:commands});if(epoch===generation.current){setMessage('');setEdits(false);setCommands(false);}
 };
 const loadMemory=async()=>{const epoch=generation.current;const result=await api(`/workspace/sessions/${sessionId}/memory`);if(epoch!==generation.current)return;setMemory(result);setMemoryDraft(result.find((f:Item)=>f.path===memoryPath)?.content||'');};
 const tree=(parent?:string,depth=0):React.ReactNode=>workspace.sessions.filter((s:Item)=>s.parentSessionId===parent).map((s:Item)=><React.Fragment key={s.id}><button className={`chat-tree-item ${sessionId===s.id?'selected':''}`} aria-current={sessionId===s.id?'page':undefined} aria-label={`${s.agentName}, ${s.title}${depth ? `, child conversation, level ${depth+1}` : ''}, ${s.status}, ${s.mode}`} style={{paddingLeft:12+depth*14}} onClick={()=>navigateSession(s.id)}><strong>{s.agentName}</strong> · {s.title}<small>{s.status} · {s.mode}</small></button>{depth<8&&tree(s.id,depth+1)}</React.Fragment>);
 const active=snapshot?.turns?.some((t:Item)=>['running','queued'].includes(t.status));
 const related=workspace.sessions.filter((s:Item)=>s.id===session?.parentSessionId||s.parentSessionId===session?.id);
 // Collapse text deltas by turn, while retaining attributed inter-agent messages and tool details.
 const cards:Item[]=[];
 for(const e of stream){if(e.type==='text'&&cards.at(-1)?.type==='text'&&cards.at(-1)?.data.turnId===e.data.turnId)cards[cards.length-1]={...cards.at(-1),data:{...e.data,text:cards.at(-1)!.data.text+e.data.text}};else cards.push(e);}
 return <section className="chat-workspace" aria-label="Persistent agent workspace" onKeyDown={e=>{if(e.key==='Escape'&&navOpen){setNavOpen(false);navButtonRef.current?.focus();}}}>
  <button ref={navButtonRef} className="chat-mobile-nav btn" aria-expanded={navOpen} aria-controls="chat-session-navigation" onClick={()=>setNavOpen(!navOpen)}>{navOpen?'Close conversations':'Conversations & project'}</button>
  <aside id="chat-session-navigation" className={`chat-sessions ${navOpen?'chat-sessions-open':''}`}>
   <div className="chat-brand"><span className="chat-eyebrow">ORCHESTRA</span><h1>Conversations</h1><p>Your persistent agent workspace</p></div>
   <label>Project<select aria-label="Chat project" value={project} onChange={e=>onProject(e.target.value)}>{!projects.length&&<option value="">No projects</option>}{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
   <p className="muted-meta">{projectId==='all' && project ? 'Showing the first project. Choose a project to switch context.' : 'Conversations are scoped to this project.'}</p>
   {canEdit&&<details open={!sessionId}><summary>New conversation</summary>
    <label>Subproject<select aria-label="Subproject" value={scope} onChange={e=>setScope(e.target.value)}><option value="">Project conversation (no code tools)</option>{workspace.scopes.map((s:Item)=><option key={s.id} value={s.id}>{s.name} / {s.directory}</option>)}</select></label>
    <label>Identity<select aria-label="Agent identity" value={agent} onChange={e=>setAgent(e.target.value)}><option value="orchestra">Orchestra</option>{workspace.agents.map((a:Item)=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
    <label>Execution mode<select aria-label="Execution mode" value={mode} onChange={e=>setMode(e.target.value)}><option value="host">Host (not OS-isolated)</option><option value="sandbox" disabled={!workspace.sandbox?.available}>Sandbox {workspace.sandbox?.available?'':'(unavailable)'}</option></select></label>
    <small>Identity, scope and mode stay fixed for this conversation. Host mode is not OS-isolated. {workspace.sandbox?.reason}</small>
    <button className="btn btn-primary" disabled={busy||!project||projectState!=='ready'} onClick={()=>void action(()=>create())}>New conversation</button>
   </details>}
   <nav aria-label="Session tree"><div className="chat-section-label">Your conversations</div>{!project?<p className="chat-nav-empty">Choose a project to see conversations.</p>:projectState==='loading'?<p className="chat-nav-empty" role="status">Loading conversations…</p>:projectState==='error'?<p className="chat-nav-empty" role="alert">Could not load conversations. Retrying automatically. {projectError}</p>:workspace.sessions.length?tree():<p className="chat-nav-empty">{canEdit?'No conversations yet. Start one above to begin.':'No conversations yet.'}</p>}</nav>
   {canEdit&&<details><summary>Map a subproject directory</summary><p>Directories inside a managed repository checkout. Separate repositories are mapped automatically.</p><form onSubmit={e=>{e.preventDefault();void action(async()=>{const epoch=projectGeneration.current;await api(`/workspace/projects/${project}/scopes`,'POST',{repoId:scopeRepo,name:scopeName,directory});const w=await api(`/workspace/projects/${project}`);if(epoch===projectGeneration.current)setWorkspace(w);});}}><select aria-label="Mapping repository" value={scopeRepo} onChange={e=>setScopeRepo(e.target.value)}><option value="">Choose repository</option>{repos.filter(r=>r.projectId===project).map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select><input aria-label="Subproject name" placeholder="Subproject name" value={scopeName} onChange={e=>setScopeName(e.target.value)}/><input aria-label="Relative directory" placeholder="packages/app" value={directory} onChange={e=>setDirectory(e.target.value)}/><button className="btn" disabled={busy||!scopeRepo||!scopeName||!directory}>Add mapping</button></form></details>}
   <details><summary>Legacy history</summary><p>Existing work, sessions and records are preserved separately.</p><a href={`/sessions?project=${project}`}>Inspect / continue existing work</a><br/><button className="btn" onClick={()=>void action(async()=>{const data=await api(`/workspace/projects/${project}/legacy-export`);const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download=`orchestra-legacy-${project}.json`;a.click();URL.revokeObjectURL(url);})}>Export legacy history</button></details>
  </aside>
  <div ref={conversationRef} onScroll={onTranscriptScroll} className="chat-conversation">
   <div className="chat-live-status" role="status" aria-live="polite" aria-atomic="true">{activity}</div>
   {error&&<div role="alert" className="chat-warning">{error}</div>}
   {!session?<div className="chat-welcome"><span className="chat-eyebrow">YOUR WORKSPACE</span><h2>{sessionId&&!error?'Loading conversation…':!project?'Choose a project to get started':canEdit?'Select or start a conversation':'Select a conversation'}</h2><p>{sessionId&&!error?'Retrieving your conversation and its history.':canEdit?'Choose a conversation from the list, or start a new one with an agent. Your conversations persist across visits.':'Choose a conversation from the list to read its history.'}</p></div>:<>
    <header className="chat-session-header"><div><span className="chat-eyebrow">CONVERSATION</span><h2 ref={headingRef} tabIndex={-1}>{session.agentName} · {session.title}</h2><small>{session.status} · {session.mode} · {workspace.scopes.find((s:Item)=>s.id===session.scopeId)?.name||'Project conversation'}</small></div>
     {session.parentSessionId&&<button className="btn" onClick={()=>navigateSession(session.parentSessionId)}>Return to parent</button>}
     {canEdit&&<button className="btn" disabled={busy} onClick={()=>void action(()=>create(session.id))}>New child</button>}
     <button className="btn" onClick={()=>void action(loadMemory)}>File memory</button>
     {canEdit&&active&&<><button className="btn" onClick={()=>void action(async()=>{await api(`/workspace/sessions/${session.id}/cancel`,'POST',{});})}>Stop session</button><button className="btn" onClick={()=>void action(async()=>{await api(`/workspace/sessions/${session.id}/cancel`,'POST',{subtree:true});})}>Stop subtree</button></>}
    </header>
    {session.mode==='host'&&<p className="chat-warning">Host mode is not an OS sandbox. Scoped file tools check paths; host commands have service-account authority and need separate exact administrator approval.</p>}
    {memory&&<details open className="chat-memory"><summary>Curated file memory — not the transcript</summary><select aria-label="Memory file" value={memoryPath} onChange={e=>{setMemoryPath(e.target.value);setMemoryDraft(memory.find(f=>f.path===e.target.value)?.content||'');}}>{memory.map(f=><option key={f.path}>{f.path}</option>)}</select><small>Loaded fresh each turn. Untrusted context, never permissions. SHA256: {memory.find(f=>f.path===memoryPath)?.revision}</small><textarea aria-label="Memory content" value={memoryDraft} onChange={e=>setMemoryDraft(e.target.value)} readOnly={!canEdit||memoryPath.endsWith('/IDENTITY.md')}/>{canEdit&&!memoryPath.endsWith('/IDENTITY.md')&&<button className="btn" onClick={()=>void action(async()=>{await api(`/workspace/sessions/${session.id}/memory`,'PUT',{path:memoryPath,content:memoryDraft,revision:memory.find(f=>f.path===memoryPath)?.revision});await loadMemory();})}>Save curated memory</button>}</details>}
    {!following&&<button className="btn chat-jump-latest" onClick={jumpToLatest}>Jump to latest</button>}
    <div ref={transcriptRef} tabIndex={0} className="chat-transcript" aria-label="Conversation output" role="region">
     {!cards.length&&<div className="chat-transcript-empty"><strong>Ready when you are.</strong><p>Send a message to start this conversation with {session.agentName}.</p></div>}
     {cards.filter(e=>!['approval','context','sent'].includes(e.type)&&!(e.type==='result'&&cards.some(c=>c.type==='text'&&c.data.turnId===e.data.turnId))).map(e=><article key={e.seq} className={`chat-event chat-event-${e.type}`}>
      <strong>{e.type==='user'?'You':e.type==='communication'?`${e.data.agentName} → ${session.agentName}`:e.data.agentName||session.agentName} <small>{e.type}</small></strong>
      {['text','result'].includes(e.type)?<div className="chat-message-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{img:({alt})=><span>[Image: {alt||'image'}]</span>,a:({href,children})=><a href={href} target="_blank" rel="noreferrer">{children}</a>}}>{e.data.text||''}</ReactMarkdown></div>:['user','communication','child_result','command_output'].includes(e.type)?<p className="chat-plain-message">{e.data.text}</p>:<details><summary>{e.type==='tool'?'Tool started':e.type==='tool_result'?(e.data.isError?'Tool failed':'Tool completed'):e.type==='status'?'Session status':e.type}{e.data.name?`: ${e.data.name}`:e.data.status?`: ${e.data.status}`:''}</summary><pre>{JSON.stringify(e.data,null,2)}</pre></details>}
     </article>)}
     {snapshot.turns.filter((t:Item)=>t.error).map((t:Item)=><p key={t.id} role="alert">{t.status}: {t.error}</p>)}
     <div ref={transcriptEndRef} className="chat-transcript-end" aria-hidden="true"/>
    </div>
    {snapshot.approvals?.map((a:Item)=><div key={a.id} className="chat-warning"><strong>Exact host command approval</strong><p>Not confined to the project. Approve only if you understand service-account authority. Never approve secrets exposure, unrelated host changes or deployment activation.</p><pre>{a.command}</pre><p>{a.cwd} · {a.timeout/1000}s</p>{isAdmin&&canEdit&&<><button className="btn" onClick={()=>void action(async()=>{await api(`/workspace/approvals/${a.id}`,'POST',{approve:true});})}>Approve exact host command</button><button className="btn" onClick={()=>void action(async()=>{await api(`/workspace/approvals/${a.id}`,'POST',{approve:false});})}>Deny</button></>}</div>)}
    {!!related.length&&canEdit&&<details><summary>Communicate with parent / child</summary><form onSubmit={e=>{e.preventDefault();void action(async()=>{await api(`/workspace/sessions/${session.id}/communicate`,'POST',{toSessionId:target,text:communication});setCommunication('');});}}><select aria-label="Recipient session" value={target} onChange={e=>setTarget(e.target.value)}><option value="">Choose recipient</option>{related.map((s:Item)=><option key={s.id} value={s.id}>{s.agentName} · {s.title}</option>)}</select><input aria-label="Session message" value={communication} onChange={e=>setCommunication(e.target.value)}/><button className="btn" disabled={busy||!target||!communication.trim()}>Send to session</button><small>Durably delivered as Pi context on the recipient's next turn; does not automatically run commands.</small></form></details>}
    {canEdit&&<form className="chat-composer" onSubmit={e=>{e.preventDefault();void action(send);}}>
     <div className="chat-controls"><select aria-label="Model connection" value={connection} onChange={e=>setConnection(e.target.value)}><option value="">Choose connected provider</option>{providerChoices.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select><select aria-label="Model" value={model} onChange={e=>setModel(e.target.value)}><option value="">Choose model</option>{validModels.map((m:Item)=><option key={m.id} value={m.id}>{m.name||m.id}</option>)}</select></div>
     {connectionState==='loading'&&<small>Loading connections…</small>}{connectionState==='empty'&&<small>No connected providers are available to this project. Check your connection configuration.</small>}{connectionState==='error'&&<small role="alert">Could not load project connections. Retry or check project access.</small>}
     {modelState==='loading'&&<small>Loading workspace models…</small>}{modelState==='empty'&&<small>No network models are available for this connection in the isolated workspace runtime. Check the provider configuration.</small>}{modelState==='error'&&<small role="alert">{modelError}</small>}
     {(connectionState==='error'||modelState==='error'||modelState==='empty')&&<button type="button" className="btn" onClick={()=>setRetry(n=>n+1)}>Retry model discovery</button>}
     {active&&<p className="chat-composer-hint">A turn is in progress. You can send another message when it finishes.</p>}
     {connectionState!=='loading'&&!validModel&&<p className="chat-composer-hint">Connect a provider and select a model to send a message. <a href={`/settings?project=${encodeURIComponent(project)}`}>Open connection settings</a></p>}
     <textarea aria-label="Message" placeholder={`Message ${session.agentName}…`} value={message} onChange={e=>setMessage(e.target.value)} disabled={active}/>
     <div className="chat-controls chat-permissions"><label><input type="checkbox" checked={edits} onChange={e=>{setEdits(e.target.checked);if(!e.target.checked)setCommands(false);}}/>Allow file & memory edits this turn</label><label><input type="checkbox" checked={commands} onChange={e=>setCommands(e.target.checked)} disabled={!edits||!session.scopeId||(session.mode==='host'&&!isAdmin)}/>Allow commands this turn</label><button className="btn btn-primary" disabled={busy||active||!message.trim()||!connection||!validModel}>Send</button></div>
    </form>}
   </>}
  </div>
 </section>;
}
