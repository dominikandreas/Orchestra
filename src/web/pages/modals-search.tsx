import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Plus, GitPullRequest, FolderGit2, Bot, Zap, Rocket, Search, ArrowRight, Layers, MessageSquare, RotateCw, Settings2, Sparkles, SlidersHorizontal, Terminal, Server, Github } from 'lucide-react';
import { McpServerModal } from './mcp-server-modal';
import { NewConsoleModal } from './modals-console';
import { launchProjectSetup } from '../project-setup-client';
import { realProjectId, api, ago, cx, GLOBAL_WORKSPACE_PROJECT_ID, type Item } from '../lib';
import { Status, Dot, Modal, useWorkspace } from '../ui';
export function SearchCommandModal({
 onNewProject,
 onClose,
 onNewConversation,
 onOpenWorkspaceSession,
 onNewSession,
 onNewAgent,
 onNewWorkflow,
 onNewDeployment,
 onNewConsole,
 onNewRepo
}:{
 onNewProject?:()=>void,
 onClose:()=>void,
 onNewConversation?:()=>void,
 onOpenWorkspaceSession?:(id:string,projectId:string)=>void,
 onNewSession:()=>void,
 onNewAgent:()=>void,
 onNewWorkflow:()=>void,
 onNewDeployment:()=>void,
 onNewConsole?:()=>void,
 onNewRepo:()=>void
}){
 const {project,refresh,notify,state,go,modal,close,theme,setTheme,canEdit,isAdmin}=useWorkspace();
 const [q,setQ]=useState('');
 const [results,setResults]=useState<{sessions:Item[],changes:Item[],workspaceSessions?:Item[]}|null>(null);
 const [loading,setLoading]=useState(false);
 const [activeIdx,setActiveIdx]=useState(0);
 const listRef=useRef<HTMLDivElement>(null);

 useEffect(()=>{
  const trimmed=q.trim();
  if(trimmed.length<2){
   setResults(null);
   setLoading(false);
   return;
  }
  setLoading(true);
  let cancelled=false;
  const timer=setTimeout(()=>{
   api(`/search?q=${encodeURIComponent(trimmed)}&limit=25`)
    .then(r=>{if(!cancelled)setResults(r);})
    .catch(()=>{if(!cancelled)setResults(null);})
    .finally(()=>{if(!cancelled)setLoading(false);});
  },140);
  return ()=>{cancelled=true;clearTimeout(timer);};
 },[q]);

 const findRepoName=React.useCallback((repoId:string)=>(state.repos||[]).find((r:Item)=>r.id===repoId)?.name||'',[state.repos]);
 const findProjectName=(projectId:string)=>projectId===GLOBAL_WORKSPACE_PROJECT_ID?'Global Admin':state.projects.find((p:Item)=>p.id===projectId)?.name||'';

 const workspaceConversations=useMemo(()=>{
  if(results)return results.workspaceSessions||[];
  return [...(state.workspaceSessions||[])]
   .filter((ws:Item)=>!ws.archived)
   .sort((a:Item,b:Item)=>{
    const appDiff=(b.pendingApprovalCount||0)-(a.pendingApprovalCount||0);
    if(appDiff!==0)return appDiff;
    const pinDiff=Number(Boolean(b.pinned))-Number(Boolean(a.pinned));
    if(pinDiff!==0)return pinDiff;
    return String(b.lastActivity||b.updated||b.created||"").localeCompare(String(a.lastActivity||a.updated||a.created||""));
   })
   .slice(0,6);
 },[results,state.workspaceSessions]);
 const quickSessions=useMemo(()=>results
  ?results.sessions
  :[...state.jobs].sort((a:Item,b:Item)=>(b.updated||b.created).localeCompare(a.updated||a.created)).slice(0,5),[results,state.jobs]);
 const quickConsoles=useMemo(()=>{
  if(!canEdit)return [];
  const trimmed=q.trim().toLowerCase();
  return [...(state.consoles||[])]
   .filter((c:Item)=>!trimmed||[c.customName,c.previewSubdomain,c.branch,findRepoName(c.repoId),c.status,c.image,c.id].filter(Boolean).some(v=>String(v).toLowerCase().includes(trimmed)))
   .sort((a:Item,b:Item)=>String(b.updated||b.created||'').localeCompare(String(a.updated||a.created||'')))
   .slice(0,trimmed.length>=2?6:4);
 },[canEdit,state.consoles,findRepoName,q]);
 const quickChanges=useMemo(()=>results
  ?results.changes
  :[...state.changes].sort((a:Item,b:Item)=>(b.updated||b.created).localeCompare(a.updated||a.created)).slice(0,4),[results,state.changes]);

 const projectId=realProjectId(project);
 const commands=useMemo(()=>[
  ...(isAdmin&&onNewProject?[{id:'new-project',label:'New project (Guided setup)',icon:Plus,action:()=>{onClose();onNewProject();}}]:[]),
  ...(isAdmin&&projectId?[{id:'setup',label:'Open setup assistant',icon:Sparkles,action:()=>{
   onClose();
   void launchProjectSetup({api,projectId,stateConnections:state.connections,refresh,
    onOpenSession:(id,project,query)=>go('chat',id,{project,...query})
   }).catch(e=>notify(e.message,'bad'));
  }}]:[]),
  ...(canEdit?[
   {id:'new-conversation',label:'New conversation',icon:MessageSquare,action:()=>{onClose();if(onNewConversation)onNewConversation();else go('chat');}},
   {id:'new-session',label:'New legacy session',icon:Plus,action:()=>{onClose();onNewSession();}},
   {id:'new-agent',label:'New identity',icon:Bot,action:()=>{onClose();onNewAgent();}},
   {id:'new-workflow',label:'New automation',icon:Zap,action:()=>{onClose();onNewWorkflow();}},
   {id:'new-deployment',label:'Start deployment',icon:Rocket,action:()=>{onClose();onNewDeployment();}},
   {id:'new-console',label:'New console',icon:Terminal,action:()=>{onClose();if(onNewConsole)onNewConsole();else modal(<NewConsoleModal onClose={close}/>);}},
   ...(isAdmin?[{id:'new-repo',label:'Connect repository',icon:FolderGit2,action:()=>{onClose();onNewRepo();}}]:[])
  ]:[]),
  {id:'go-workspace',label:'Go to Workspace',icon:MessageSquare,action:()=>{onClose();go('home');}},
  {id:'go-project',label:'Go to Project',icon:Layers,action:()=>{onClose();go('project');}},
  {id:'go-repos',label:'Go to Repositories',icon:FolderGit2,action:()=>{onClose();go('repositories');}},
  {id:'go-agents',label:'Go to Identities',icon:Bot,action:()=>{onClose();go('agents');}},
  {id:'go-mcp',label:'Go to MCP Servers',icon:Server,action:()=>{onClose();go('agents',null,{tab:'mcp'});}},
  ...(isAdmin?[
   {id:'connect-github-mcp',label:'Connect GitHub MCP',icon:Github,action:()=>{onClose();modal(<McpServerModal initialPresetId="github" onClose={close}/>);}},
   {id:'add-mcp-server',label:'Add MCP server',icon:Server,action:()=>{onClose();modal(<McpServerModal onClose={close}/>);}}
  ]:[]),
  {id:'go-settings',label:'Go to Settings',icon:Settings2,action:()=>{onClose();go('settings');}},
  {id:'go-sessions',label:'Go to Legacy Sessions',icon:Sparkles,action:()=>{onClose();go('sessions');}},
  {id:'go-changes',label:'Go to Change Requests',icon:GitPullRequest,action:()=>{onClose();go('changes');}},
  {id:'go-deployments',label:'Go to Deployments',icon:Rocket,action:()=>{onClose();go('deployments');}},
  ...(canEdit?[{id:'go-consoles',label:'Go to Consoles',icon:Terminal,action:()=>{onClose();go('consoles');}}]:[]),
  {id:'toggle-theme',label:`Switch to ${theme==='light'?'dark':'light'} theme`,icon:SlidersHorizontal,action:()=>{setTheme(theme==='light'?'dark':'light');onClose();}}
 ].filter(c=>!q.trim()||c.label.toLowerCase().includes(q.trim().toLowerCase())).slice(0,8),[projectId,refresh,notify,state.connections,onNewProject,canEdit,isAdmin,q,theme,onClose,onNewConversation,onNewSession,onNewAgent,onNewWorkflow,onNewDeployment,onNewConsole,onNewRepo,go,modal,close,setTheme]);

 const flatActions=useMemo(()=>{
  const actions:Array<()=>void>=[];
  for(const ws of workspaceConversations){
   actions.push(()=>{
    onClose();
    if(onOpenWorkspaceSession)onOpenWorkspaceSession(ws.id,ws.projectId);
    else go('chat',ws.id,ws.projectId?{project:ws.projectId}:{});
   });
  }
  for(const cmd of commands)actions.push(cmd.action);
  for(const c of quickConsoles)actions.push(()=>{onClose();go('consoles',c.id);});
  for(const s of quickSessions)actions.push(()=>{onClose();go('sessions',s.id);});
  for(const c of quickChanges)actions.push(()=>{onClose();go('changes',c.id);});
  return actions;
 },[workspaceConversations,commands,quickConsoles,quickSessions,quickChanges,onClose,onOpenWorkspaceSession,go]);

 useEffect(()=>{
  setActiveIdx(0);
 },[q,results]);

 useEffect(()=>{
  if(flatActions.length===0){
   if(activeIdx!==0)setActiveIdx(0);
  }else if(activeIdx>=flatActions.length){
   setActiveIdx(flatActions.length-1);
  }
 },[flatActions.length,activeIdx]);

 useEffect(()=>{
  const row=listRef.current?.querySelector(`[data-palette-idx="${activeIdx}"]`) as HTMLElement|null;
  row?.scrollIntoView?.({block:'nearest'});
 },[activeIdx]);

 const onPaletteKeyDown=(e:React.KeyboardEvent)=>{
  if(!flatActions.length)return;
  if(e.key==='ArrowDown'){
   e.preventDefault();
   setActiveIdx(i=>(i+1)%flatActions.length);
  }else if(e.key==='ArrowUp'){
   e.preventDefault();
   setActiveIdx(i=>(i-1+flatActions.length)%flatActions.length);
  }else if(e.key==='Enter'){
   e.preventDefault();
   const fn=flatActions[activeIdx];
   if(fn)fn();
  }
 };

 let cursor=0;

 return (
  <Modal title="Search & commands" size="lg" onClose={onClose}>
   <div>
   <div className="palette-input-wrap">
    <Search size={15} aria-hidden="true"/>
    <input
     autoFocus
     role="combobox"
     aria-label="Search conversations, sessions, changes, or commands"
     aria-expanded={true}
     aria-controls="cmdk-listbox"
     aria-autocomplete="list"
     aria-activedescendant={flatActions.length>0?`cmdk-opt-${activeIdx}`:undefined}
     className="palette-input"
     placeholder="Search conversations, sessions, transcripts, changes, or run a command…"
     value={q}
     onChange={e=>setQ(e.target.value)}
     onKeyDown={onPaletteKeyDown}
    />
    {loading&&<RotateCw size={13} className="spin" aria-hidden="true"/>}
   </div>

   <div id="cmdk-listbox" role="listbox" aria-label="Search results and commands" className="palette-results" ref={listRef}>
    {workspaceConversations.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-conversations">
      <div id="cmdk-grp-conversations" className="palette-group-title">{results?'Matching Conversations':'Recent Conversations'}</div>
      {workspaceConversations.map((ws:Item)=>{
       const idx=cursor++;
       return (
        <button
         key={`ws-${ws.id}`}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={()=>{
          onClose();
          if(onOpenWorkspaceSession)onOpenWorkspaceSession(ws.id,ws.projectId);
          else go('chat',ws.id,ws.projectId?{project:ws.projectId}:{});
         }}
        >
         <MessageSquare size={14}/>
         <div className="palette-row-main">
          <div className="palette-row-title">
           <strong>{ws.title}</strong>
           <span className="muted-meta">
            {ws.agentName}{findProjectName(ws.projectId)?` · ${findProjectName(ws.projectId)}`:''} · {ws.mode} · {ago(ws.lastActivity||ws.updated||ws.created)}
           </span>
          </div>
          {ws.snippet&&<div className="palette-snippet">{ws.snippet}</div>}
         </div>
         <Status value={ws.status}/>
        </button>
       );
      })}
     </div>
    )}

    {commands.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-commands">
      <div id="cmdk-grp-commands" className="palette-group-title">Commands</div>
      {commands.map(cmd=>{
       const idx=cursor++;
       return (
        <button
         key={cmd.id}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={cmd.action}
        >
         <cmd.icon size={14}/>
         <span className="palette-row-main">{cmd.label}</span>
         <ArrowRight size={13}/>
        </button>
       );
      })}
     </div>
    )}

    {quickConsoles.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-consoles">
      <div id="cmdk-grp-consoles" className="palette-group-title">{results?'Matching Consoles':'Consoles'}</div>
      {quickConsoles.map((c:Item)=>{
       const idx=cursor++;
       return (
        <button
         key={c.id}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={()=>{onClose();go('consoles',c.id);}}
        >
         <Terminal size={14}/>
         <div className="palette-row-main">
          <div className="palette-row-title">
           <strong>{c.customName||c.previewSubdomain||findRepoName(c.repoId)||'Console'}</strong>
           <span className="muted-meta">{findRepoName(c.repoId)}{c.branch?` · ${c.branch}`:''}</span>
          </div>
         </div>
         <Status value={c.status}/>
        </button>
       );
      })}
     </div>
    )}

    {quickSessions.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-sessions">
      <div id="cmdk-grp-sessions" className="palette-group-title">{results?'Matching Legacy Sessions':'Recent Legacy Sessions'}</div>
      {quickSessions.map((s:Item)=>{
       const idx=cursor++;
       return (
        <button
         key={s.id}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={()=>{onClose();go('sessions',s.id);}}
        >
         <Dot status={s.status}/>
         <div className="palette-row-main">
          <div className="palette-row-title">
           <strong>{s.title}</strong>
           <span className="muted-meta">{findRepoName(s.repoId)} · {ago(s.updated||s.created)}</span>
          </div>
          {s.snippet&&<div className="palette-snippet">{s.snippet}</div>}
         </div>
         <Status value={s.status}/>
        </button>
       );
      })}
     </div>
    )}

    {quickChanges.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-changes">
      <div id="cmdk-grp-changes" className="palette-group-title">{results?'Matching Change Requests':'Recent Change Requests'}</div>
      {quickChanges.map((c:Item)=>{
       const idx=cursor++;
       return (
        <button
         key={c.id}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={()=>{onClose();go('changes',c.id);}}
        >
         <GitPullRequest size={14}/>
         <div className="palette-row-main">
          <div className="palette-row-title">
           <strong>{c.title}</strong>
           <span className="muted-meta">{findRepoName(c.repoId)}</span>
          </div>
          {c.snippet&&<div className="palette-snippet">{c.snippet}</div>}
         </div>
         <Status value={c.status}/>
        </button>
       );
      })}
     </div>
    )}

    {results&&!workspaceConversations.length&&!quickConsoles.length&&!quickSessions.length&&!quickChanges.length&&!commands.length&&(
     <div className="empty-inline">No matching conversations, sessions or change requests for “{q}”.</div>
    )}
   </div>

   <div className="palette-footer" aria-hidden="true">
    <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
    <span><kbd>↵</kbd> select</span>
    <span><kbd>esc</kbd> close</span>
   </div>
   </div>
  </Modal>
 );
}

/* ============================================================================
 * Pages
 * ========================================================================== */

