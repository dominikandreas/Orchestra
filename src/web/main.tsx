import React,{Suspense,lazy,useState,useEffect,useCallback,useMemo,useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {
 Layers,GitPullRequest,Bot,Zap,Rocket,FolderGit2,
 Settings2,MessageSquare,Search,Plus,GitBranch,GitFork,Sun,Moon,
 RotateCw,CheckCircle2,AlertCircle,X,PanelLeftClose,PanelLeftOpen
} from 'lucide-react';
import '@fontsource-variable/inter';
import '@fontsource-variable/manrope';
import '@fontsource-variable/jetbrains-mono';
import 'katex/dist/katex.min.css';
import './style.css';
import './workspace/workspace.css';
import './self-workflow.css';
import {parseRoute,buildUrl} from './routes';
import {api,token,label,cx,activeStatuses,attentionStatuses,subscribeSse,emitInvalidate,realProjectId,clearStoredTokenIfUnauthorized,GLOBAL_WORKSPACE_PROJECT_ID,type Item} from './lib';
import {ErrorBoundary} from './error-boundary';
import {WorkspaceContext,Dot,Spinner} from './ui';
import {ChatWorkspace} from './chat-workspace';

const SessionView=lazy(()=>import('./session-view').then(x=>({default:x.SessionView})));
const ChangeView=lazy(()=>import('./change-view').then(x=>({default:x.ChangeView})));
const ProjectWorkspace=lazy(()=>import('./project-workspace').then(x=>({default:x.ProjectWorkspace})));
const SessionsPage=lazy(()=>import('./pages/sessions-page').then(x=>({default:x.SessionsPage})));
const ChangesPage=lazy(()=>import('./pages/changes-page').then(x=>({default:x.ChangesPage})));
const AgentsPage=lazy(()=>import('./pages/agents-page').then(x=>({default:x.AgentsPage})));
const AutomationsPage=lazy(()=>import('./pages/automations-page').then(x=>({default:x.AutomationsPage})));
const DeploymentsPage=lazy(()=>import('./pages/deployments-page').then(x=>({default:x.DeploymentsPage})));
const RepositoriesPage=lazy(()=>import('./pages/repositories-page').then(x=>({default:x.RepositoriesPage})));
const SettingsPage=lazy(()=>import('./pages/settings-page').then(x=>({default:x.SettingsPage})));
const WelcomeScreen=lazy(()=>import('./pages/welcome').then(x=>({default:x.WelcomeScreen})));

const NewSessionModal=lazy(()=>import('./pages/modals').then(x=>({default:x.NewSessionModal})));
const AgentModal=lazy(()=>import('./pages/modals').then(x=>({default:x.AgentModal})));
const WorkflowModal=lazy(()=>import('./pages/modals').then(x=>({default:x.WorkflowModal})));
const NewDeploymentModal=lazy(()=>import('./pages/modals').then(x=>({default:x.NewDeploymentModal})));
const NewRepoModal=lazy(()=>import('./pages/modals').then(x=>({default:x.NewRepoModal})));
const ConfigureRepoModal=lazy(()=>import('./pages/modals').then(x=>({default:x.ConfigureRepoModal})));
const ProjectModal=lazy(()=>import('./pages/modals').then(x=>({default:x.ProjectModal})));
const SearchCommandModal=lazy(()=>import('./pages/modals').then(x=>({default:x.SearchCommandModal})));

export type PrimaryNavItem={
 id:string;
 name:string;
 icon:typeof MessageSquare;
 active:boolean;
};

export function buildPrimaryNav(opts:{
 page:string;
 entityId:string|null;
 project:string;
 isStudioView?:boolean;
}):PrimaryNavItem[]{
 const {page,entityId,project}=opts;
 const isStudioView=opts.isStudioView??['home','chat'].includes(page);
 return [
  {id:'home',name:'Workspace',icon:MessageSquare,active:isStudioView},
  {id:'project',name:!project||project==='all'||project===GLOBAL_WORKSPACE_PROJECT_ID?'Projects':'Project',icon:Layers,active:page==='project'},
  {id:'changes',name:'Change Requests',icon:GitPullRequest,active:page==='changes'},
  {id:'automations',name:'Automations',icon:Zap,active:page==='automations'},
  {id:'repositories',name:'Repositories',icon:FolderGit2,active:page==='repositories'&&!entityId},
  {id:'deployments',name:'Deployments',icon:Rocket,active:page==='deployments'},
  {id:'agents',name:'Identities',icon:Bot,active:page==='agents'&&!entityId},
  {id:'settings',name:'Settings',icon:Settings2,active:page==='settings'&&!entityId}
 ];
}

export function App(){
 const initialRoute=useRef(parseRoute(window.location.pathname,window.location.search)).current;
 const [me,setMe]=useState<Item|null>(null);
 const [loading,setLoading]=useState(true);
 const [state,setState]=useState<Item>({
  projects:[],repos:[],changes:[],jobs:[],workflows:[],
  connections:[],deployments:[],previews:[],resources:[],agents:[],mcpServers:[],admin:{actions:[],plugins:[]}
 });
 const [catalog,setCatalog]=useState<Item[]>([]);
 const [page,setPageState]=useState(initialRoute.page);
 const [entityId,setEntityIdState]=useState<string|null>(initialRoute.id);
 const [project,setProjectState]=useState(initialRoute.project);
 const [routeQuery,setRouteQueryState]=useState<Record<string,string>>(initialRoute.query);
 const [modalNode,setModalNode]=useState<React.ReactNode>(null);
 const [toast,setToast]=useState<{text:string,tone:'ok'|'bad'}|null>(null);
 const [theme,setTheme]=useState(()=>{try{return localStorage.getItem('relay.theme')||'dark';}catch{return 'dark';}});
 const [isDesktop,setIsDesktop]=useState(()=>typeof window!=='undefined'?window.innerWidth>820:true);
 const [sidebarOpen,setSidebarOpen]=useState(()=>typeof window!=='undefined'?window.innerWidth>820:true);
 const [railExpanded,setRailExpanded]=useState(false);
 const [adminPending,setAdminPending]=useState(0);
 const [reloading,setReloading]=useState(false);
 const wasDesktopRef=useRef(isDesktop);

 useEffect(()=>{
  if(typeof window==='undefined')return;
  const onResize=()=>{
   const nextDesktop=window.innerWidth>820;
   if(wasDesktopRef.current&&!nextDesktop){
    setSidebarOpen(false);
   }
   wasDesktopRef.current=nextDesktop;
   setIsDesktop(nextDesktop);
  };
  window.addEventListener('resize',onResize);
  return ()=>window.removeEventListener('resize',onResize);
 },[]);

 const historyIdx=useRef(0);
 const pageRef=useRef(initialRoute.page);pageRef.current=page;
 const idRef=useRef(initialRoute.id);idRef.current=entityId;
 const projectRef=useRef(initialRoute.project);projectRef.current=project;

 const notify=useCallback((text:string,tone:'ok'|'bad'='ok')=>{
  setToast({text,tone});
  setTimeout(()=>setToast(prev=>prev?.text===text?null:prev),4500);
 },[]);

 const STATE_KINDS=new Set([
  'projects','repos','changes','jobs','workflows','agents',
  'adminActions','adminPlugins','deployments','previews',
  'externalDeployments','resources','mcpServers','connections','users'
 ]);
 const stateRevisionRef=useRef<number>(0);

 const refresh=useCallback(async()=>{
  try{
   const st=await api('/state?view=summary');
   if(typeof st?.revision==='number')stateRevisionRef.current=st.revision;
   setState(prev=>prev===st?prev:st);
   if(typeof st?.adminPendingCount==='number')setAdminPending(st.adminPendingCount);
   else setAdminPending(0);
   if(Array.isArray(st.providers)&&st.providers.length>0)setCatalog(st.providers);
  }catch{}
 },[]);

 useEffect(()=>{
  document.documentElement.dataset.theme=theme;
  try{localStorage.setItem('relay.theme',theme);}catch{}
 },[theme]);

 useEffect(()=>{
  if(token()){
   api('/me')
    .then(x=>{setMe(x.user);void refresh();})
    .catch((err)=>{clearStoredTokenIfUnauthorized(err);})
    .finally(()=>setLoading(false));
  }else{
   setLoading(false);
  }
 },[]);

 useEffect(()=>{
  if(!me)return;
  void api('/providers').then(setCatalog).catch(()=>{});
  let streamConnected=false;
  const unsubscribe=subscribeSse('/api/stream',{
   onStatusChange:(connected)=>{streamConnected=connected;},
   onEvent:(eventName,detail)=>{
    if(eventName==='ready'){
     if(typeof detail?.revision==='number'&&stateRevisionRef.current!==0&&detail.revision!==stateRevisionRef.current){
      void refresh();
     }
     return;
    }
    if(eventName==='invalidate'){
     emitInvalidate(detail||{});
     const kinds:string[]=Array.isArray(detail?.kinds)?detail.kinds:[];
     if(!kinds.length||kinds.some(k=>STATE_KINDS.has(k))){
      void refresh();
     }
    }
   }
  });
  const onVisible=()=>{if(document.visibilityState==='visible')void refresh();};
  document.addEventListener('visibilitychange',onVisible);
  const fallbackTimer=setInterval(()=>{
   if(!streamConnected&&document.visibilityState==='visible')void refresh();
  },30000);
  return ()=>{
   unsubscribe();
   document.removeEventListener('visibilitychange',onVisible);
   clearInterval(fallbackTimer);
  };
 },[me,refresh]);

 const navigate=useCallback((
  nextPage:string,
  nextId:string|null=null,
  nextProject:string=projectRef.current,
  nextQuery:Record<string,string>={},
  replace=false
 )=>{
  setPageState(nextPage);
  setEntityIdState(nextId);
  setProjectState(nextProject);
  setRouteQueryState(nextQuery);
  if(typeof window!=='undefined'&&window.innerWidth<=820)setSidebarOpen(false);
  pageRef.current=nextPage;
  idRef.current=nextId;
  projectRef.current=nextProject;
  const targetUrl=buildUrl(nextPage,nextId,nextProject,nextQuery);
  const currentUrl=window.location.pathname+window.location.search;
  if(targetUrl!==currentUrl){
   if(replace){
    window.history.replaceState({orchestra:true,idx:historyIdx.current},'',targetUrl);
   }else{
    historyIdx.current++;
    window.history.pushState({orchestra:true,idx:historyIdx.current},'',targetUrl);
   }
  }
 },[]);

 const go=useCallback((nextPage:string,nextId:string|null=null,nextQuery:Record<string,string>={})=>{
  const {project:explicitProject,...restQuery}=nextQuery;
  if(explicitProject){
   navigate(nextPage,nextId,explicitProject,restQuery);
   return;
  }
  if((nextPage==='sessions'||nextPage==='changes')&&nextId){
   const target=(nextPage==='sessions'?state.jobs:state.changes)?.find((j:Item)=>j.id===nextId);
   if(target&&target.projectId&&projectRef.current!=='all'&&target.projectId!==projectRef.current){
    navigate(nextPage,nextId,target.projectId,restQuery);
    return;
   }
  }
  navigate(nextPage,nextId,projectRef.current,restQuery);
 },[navigate,state.jobs,state.changes]);

 const setProject=useCallback((nextProject:string)=>{
  navigate(pageRef.current,['home','chat','project'].includes(pageRef.current)?null:idRef.current,nextProject);
 },[navigate]);

 useEffect(()=>{
  if(!window.history.state?.orchestra){
   window.history.replaceState({orchestra:true,idx:0},'',window.location.href);
  }else if(typeof window.history.state?.idx==='number'){
   historyIdx.current=window.history.state.idx;
  }
 },[]);

 useEffect(()=>{
  const onPopState=()=>{
   const r=parseRoute(window.location.pathname,window.location.search);
   setPageState(r.page);
   setEntityIdState(r.id);
   setProjectState(r.project);
   setRouteQueryState(r.query);
   pageRef.current=r.page;
   idRef.current=r.id;
   projectRef.current=r.project;
   if(typeof window.history.state?.idx==='number'){
    historyIdx.current=window.history.state.idx;
   }
   setModalNode(null);
  };
  window.addEventListener('popstate',onPopState);
  return ()=>window.removeEventListener('popstate',onPopState);
 },[]);

 useEffect(()=>{
  const title=entityId
   ?(page==='sessions'?'Session':page==='changes'?'Change Request':label(page))
   :page==='home'?'Orchestra':`${label(page)} · Orchestra`;
  document.title=title;
 },[page,entityId]);

 const close=useCallback(()=>setModalNode(null),[]);
 const isAdmin=Boolean(me&&['owner','admin'].includes(me.role));
 const canEdit=Boolean(me&&me.role!=='viewer');

 const run=useCallback(async(fn:()=>Promise<any>,okMsg?:string)=>{
  try{
   await fn();
   await refresh();
   if(okMsg)notify(okMsg,'ok');
   return true;
  }catch(e){
   notify((e as Error).message,'bad');
   return false;
  }
 },[refresh,notify]);

 const openNewProject=useCallback(()=>{
  setModalNode(<ProjectModal onClose={close}/>);
 },[close]);

 const openConfigureRepo=useCallback((r:Item,onboarding=false)=>{
  setModalNode(<ConfigureRepoModal repo={r} onboarding={onboarding} onClose={close}/>);
 },[close]);

 const openNewRepo=useCallback((defaultProjectId?:string)=>{
  if(!state.projects.length&&!defaultProjectId){
   openNewProject();
   return;
  }
  setModalNode(
   <NewRepoModal
    defaultProjectId={realProjectId(defaultProjectId)||realProjectId(project)||undefined}
    onNewProject={openNewProject}
    onClose={close}
    onDone={async(r:Item)=>{
     await refresh();
     openConfigureRepo(r,true);
    }}
   />
  );
 },[state.projects.length,project,openNewProject,close,refresh,openConfigureRepo]);

 const openNewSession=useCallback((repoId?:string,changeId?:string,kind='implement',agentId='')=>{
  if(!state.repos.some((r:Item)=>r.status==='ready')){
   openNewRepo();
   return;
  }
  setModalNode(
   <NewSessionModal
    defaultRepoId={repoId}
    defaultChangeId={changeId}
    defaultKind={kind}
    defaultAgentId={agentId}
    onClose={close}
   />
  );
 },[state.repos,openNewRepo,close]);

 const openSearchPalette=useCallback(()=>{
  setModalNode(
   <SearchCommandModal
    onClose={close}
    onNewConversation={()=>navigate('chat',null,projectRef.current==='all'?(state.projects[0]?.id||(isAdmin?GLOBAL_WORKSPACE_PROJECT_ID:'all')):projectRef.current)}
    onOpenWorkspaceSession={(sessionId,sessionProjectId)=>navigate('chat',sessionId,sessionProjectId||projectRef.current)}
    onNewSession={()=>openNewSession()}
    onNewAgent={()=>setModalNode(<AgentModal onClose={close}/>)}
    onNewWorkflow={()=>setModalNode(<WorkflowModal onClose={close}/>)}
    onNewDeployment={()=>setModalNode(<NewDeploymentModal onClose={close}/>)}
    onNewRepo={()=>openNewRepo()}
   />
  );
 },[close,navigate,state.projects,openNewSession,openNewRepo]);

 useEffect(()=>{
  const handler=(e:KeyboardEvent)=>{
   if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){
    e.preventDefault();
    openSearchPalette();
   }else if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='b'){
    e.preventDefault();
    if(['home','chat'].includes(pageRef.current)&&window.innerWidth>820){
     setRailExpanded(prev=>!prev);
     setSidebarOpen(true);
    }else{
     setSidebarOpen(o=>!o);
    }
   }
  };
  window.addEventListener('keydown',handler);
  return ()=>window.removeEventListener('keydown',handler);
 },[openSearchPalette]);

 const triggerReload=useCallback(async()=>{
  if(reloading)return;
  setReloading(true);
  notify('Restarting service…');
  try{if(isAdmin)await api('/self/restart','POST',{}).catch(()=>{});}catch{}
  let attempts=0;
  const poll=setInterval(async()=>{
   attempts++;
   try{
    const res=await fetch('/api/health');
    if(res.ok&&attempts>1){clearInterval(poll);window.location.reload();}
   }catch{}
   if(attempts>30){clearInterval(poll);window.location.reload();}
  },800);
 },[reloading,isAdmin,notify]);

 const handleOpenJob=useCallback((jobId:string)=>{
  const target=state.jobs.find((j:Item)=>j.id===jobId);
  const nextQuery:Record<string,string>=target?.projectId&&project!=='all'&&target.projectId!==project?{project:String(target.projectId)}:{};
  go('sessions',jobId,nextQuery);
 },[state.jobs,project,go]);

 const workspaceValue=useMemo(()=>({
  me:me as Item,state,catalog,refresh,
  project,setProject,
  go,notify,
  modal:setModalNode,close,
  run,isAdmin,canEdit,
  theme,setTheme
 }),[me,state,catalog,refresh,project,setProject,go,notify,close,run,isAdmin,canEdit,theme]);

 if(loading){
  return <div className="auth-screen"><Spinner size={20}/><span>Loading Orchestra…</span></div>;
 }
 if(!me){
  return (
   <Suspense fallback={<div className="auth-screen"><Spinner size={20}/><span>Loading…</span></div>}>
    <WelcomeScreen
     onLogin={async u=>{
      setMe(u);
      await refresh();
      navigate(pageRef.current,idRef.current,projectRef.current,{},true);
     }}
    />
   </Suspense>
  );
 }

 const filterProject=realProjectId(project);
 const visibleJobs=state.jobs.filter((j:Item)=>(!filterProject||j.projectId===filterProject)&&!j.archived);
 const visibleWorkflows=state.workflows.filter((w:Item)=>!filterProject||w.projectId===filterProject);
 const visibleDeployments=(state.deployments||state.previews||[]).filter((d:Item)=>!filterProject||d.projectId===filterProject);
 const visibleAgents=(state.agents||[]).filter((a:Item)=>!filterProject||!a.projectId||a.projectId===filterProject);

 const ongoingSessions=visibleJobs.filter((j:Item)=>activeStatuses.includes(j.status)||attentionStatuses.includes(j.status));
 const allOngoingJobs=state.jobs.filter((j:Item)=>(activeStatuses.includes(j.status)||attentionStatuses.includes(j.status))&&!j.archived);
 const otherOngoingJobs=!filterProject?[]:allOngoingJobs.filter((j:Item)=>j.projectId!==filterProject);
 const recentSidebarSessions=[...visibleJobs]
  .sort((a:Item,b:Item)=>(b.updated||b.created).localeCompare(a.updated||a.created))
  .slice(0,10);
 const runningDeploymentsCount=visibleDeployments.filter((d:Item)=>d.status==='running').length;

 const isStudioView=['home','chat'].includes(page);
 const useIconRail=isStudioView&&isDesktop&&!railExpanded;

 const primaryNav=buildPrimaryNav({page,entityId,project,isStudioView});

 return (
  <WorkspaceContext.Provider value={workspaceValue}>
   <div className={cx('shell',useIconRail&&'shell-rail',!useIconRail&&!sidebarOpen&&'sidebar-collapsed')}>
    {!useIconRail&&sidebarOpen&&(
     <div
      className="sidebar-backdrop"
      aria-hidden="true"
      onClick={()=>setSidebarOpen(false)}
     />
    )}
    {useIconRail?(
     <aside className="sidebar sidebar-rail" aria-label="Primary navigation">
      <button
       type="button"
       className="rail-brand"
       title="Orchestra Studio"
       aria-label="Orchestra Studio home"
       onClick={()=>go('home')}
      >
       <span className="brand-mark"><GitBranch size={15}/></span>
      </button>

      <nav className="rail-nav" aria-label="Workspace navigation">
       {primaryNav.map(n=>{
        const pendingTitle=isAdmin&&adminPending>0&&(n.id==='settings'||n.id==='home')
         ?`${n.name} (${adminPending} pending approval${adminPending===1?'':'s'})`
         :n.id==='deployments'&&runningDeploymentsCount>0
          ?`Deployments (${runningDeploymentsCount} running)`
          :n.name;
        const showDot=(n.id==='deployments'&&runningDeploymentsCount>0)||(isAdmin&&adminPending>0&&(n.id==='settings'||n.id==='home'));
        return (
         <button
          key={n.id}
          type="button"
          className={cx('rail-btn',n.active&&'active')}
          title={pendingTitle}
          aria-label={n.name}
          aria-current={n.active?'page':undefined}
          onClick={()=>go(n.id,null,n.id==='settings'&&isAdmin&&adminPending>0?{tab:'approvals'}:{})}
         >
          <n.icon size={17}/>
          {showDot&&<span className="rail-dot" aria-hidden="true"/>}
         </button>
        );
       })}
      </nav>

      <div className="rail-spacer"/>

      <div className="rail-footer">
       <button
        type="button"
        className="rail-btn"
        title="Search & commands (⌘K)"
        aria-label="Search and commands"
        onClick={openSearchPalette}
       >
        <Search size={16}/>
       </button>
       <button
        type="button"
        className="rail-btn"
        title="Expand navigation (⌘B)"
        aria-label="Expand navigation sidebar"
        onClick={()=>{setRailExpanded(true);setSidebarOpen(true);}}
       >
        <PanelLeftOpen size={16}/>
       </button>
       <button
        type="button"
        className="rail-btn"
        title={isAdmin?'Restart service & reload':'Reload'}
        aria-label={isAdmin?'Restart service and reload':'Reload'}
        onClick={triggerReload}
        disabled={reloading}
       >
        <RotateCw size={15} className={reloading?'spin':''}/>
       </button>
       <button
        type="button"
        className="rail-btn"
        aria-label="Toggle theme"
        title={`Switch to ${theme==='light'?'dark':'light'} theme`}
        onClick={()=>setTheme(theme==='light'?'dark':'light')}
       >
        {theme==='light'?<Moon size={16}/>:<Sun size={16}/>}
       </button>
       <div className="rail-avatar" title={`${me.name} · ${label(me.role)}`}>
        <span className="user-avatar">{me.name?.[0]?.toUpperCase()||'U'}</span>
       </div>
      </div>
     </aside>
    ):(
     <aside className="sidebar" aria-hidden={!sidebarOpen} inert={!sidebarOpen}>
      <div className="sidebar-top">
       <button type="button" className="brand-btn" onClick={()=>go('home')}>
        <span className="brand-mark"><GitBranch size={15}/></span>
        <span className="brand-name">Orchestra</span>
       </button>
       <div className="toolbar-actions">
        {canEdit&&!isStudioView&&(
         <button type="button" className="icon-btn" aria-label="New session" title="New session" onClick={()=>openNewSession()}>
          <Plus size={15}/>
         </button>
        )}
        <button
         type="button"
         className="icon-btn"
         aria-label={isStudioView&&isDesktop?'Collapse to icon rail':'Hide sidebar'}
         title={isStudioView&&isDesktop?'Collapse to icon rail (⌘B)':'Hide sidebar (⌘B)'}
         onClick={()=>{
          if(isStudioView&&isDesktop)setRailExpanded(false);
          else setSidebarOpen(false);
         }}
        >
         <PanelLeftClose size={15}/>
        </button>
       </div>
      </div>

      <button type="button" className="sidebar-search" onClick={openSearchPalette}>
       <Search size={13}/>
       <span>Search & commands</span>
       <kbd>⌘K</kbd>
      </button>

      <div className="sidebar-project-row">
       <select
        aria-label="Project filter"
        className="project-select"
        value={isAdmin?project:(realProjectId(project)||'all')}
        onChange={e=>setProject(e.target.value)}
       >
        <option value="all">All projects ({state.projects.length})</option>
        {isAdmin&&<option value={GLOBAL_WORKSPACE_PROJECT_ID}>Global Admin Workspace</option>}
        {state.projects.map((p:Item)=><option key={p.id} value={p.id}>{p.name}</option>)}
       </select>
       {isAdmin&&(
        <button type="button" className="icon-btn" aria-label="New project" title="New project" onClick={openNewProject}>
         <Plus size={13}/>
        </button>
       )}
      </div>

      <nav className="sidebar-nav">
       {primaryNav.map(n=>(
        <button
         key={n.id}
         type="button"
         className={cx('nav-item',n.active&&'active')}
         title={n.id==='deployments'&&runningDeploymentsCount>0?`Deployments (${runningDeploymentsCount} running)`:n.name}
         onClick={()=>go(n.id,null,n.id==='settings'&&isAdmin&&adminPending>0?{tab:'approvals'}:{})}
        >
         <n.icon size={15}/>
         <span>{n.name}</span>
         {n.id==='deployments'&&runningDeploymentsCount>0&&<span className="nav-badge">{runningDeploymentsCount}</span>}
         {isAdmin&&adminPending>0&&(n.id==='settings'||n.id==='home')&&<span className="nav-badge tone-warn" title={`${adminPending} pending approval${adminPending===1?'':'s'}`}>{adminPending}</span>}
        </button>
       ))}
      </nav>

      {!isStudioView&&<>     {ongoingSessions.length>0?(
       <div className="sidebar-section">
        <div className="sidebar-section-header">
         <span>Ongoing ({ongoingSessions.length})</span>
        </div>
        <div className="sidebar-session-list">
         {ongoingSessions.slice(0,6).map((j:Item)=>(
          <button
           key={j.id}
           type="button"
           className={cx('sidebar-session-item',page==='sessions'&&entityId===j.id&&'active')}
           onClick={()=>{handleOpenJob(j.id);}}
          >
           <Dot status={j.status}/>
           <span className="sidebar-session-title">{j.title}</span>
          </button>
         ))}
        </div>
       </div>
      ):otherOngoingJobs.length>0&&(
       <div className="sidebar-section">
        <div className="sidebar-section-header" style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
         <span>Ongoing (other projects)</span>
         <button type="button" className="btn btn-xs" style={{fontSize:'10px',padding:'1px 5px'}} onClick={()=>setProject('all')}>All ({otherOngoingJobs.length})</button>
        </div>
        <div className="sidebar-session-list">
         {otherOngoingJobs.slice(0,3).map((j:Item)=>(
          <button
           key={j.id}
           type="button"
           className={cx('sidebar-session-item',page==='sessions'&&entityId===j.id&&'active')}
           onClick={()=>{handleOpenJob(j.id);}}
           title={`${j.title} (in ${state.projects?.find((p:Item)=>p.id===j.projectId)?.name||'Orchestra'})`}
          >
           <Dot status={j.status}/>
           <span className="sidebar-session-title">{j.title}</span>
          </button>
         ))}
        </div>
       </div>
      )}

      <div className="sidebar-section sidebar-section-grow">
       <div className="sidebar-section-header">
        <span>Sessions</span>
        {canEdit&&!isStudioView&&(
         <button type="button" className="icon-btn" title="New session" onClick={()=>openNewSession()}>
          <Plus size={12}/>
         </button>
        )}
       </div>
       <div className="sidebar-session-list">
        {recentSidebarSessions.map((j:Item)=>(
         <button
          key={j.id}
          type="button"
          className={cx('sidebar-session-item',page==='sessions'&&entityId===j.id&&'active')}
          onClick={()=>{go('sessions',j.id);}}
          title={j.title}
         >
          <Dot status={j.status}/>
          {j.forkedFrom&&<GitFork size={11} className="muted-meta"/>}
          <span className="sidebar-session-title">{j.title}</span>
         </button>
        ))}
        {!recentSidebarSessions.length&&<div className="sidebar-empty">No sessions</div>}
       </div>
      </div>
 </>}

      <footer className="sidebar-footer">
       <div className="user-pill">
        <span className="user-avatar">{me.name?.[0]?.toUpperCase()||'U'}</span>
        <div className="user-meta">
         <strong>{me.name}</strong>
         <small>{label(me.role)}</small>
        </div>
       </div>
       <div className="toolbar-actions">
        <button
         type="button"
         className="icon-btn"
         aria-label={isAdmin?'Restart service and reload':'Reload'}
         title={isAdmin?'Restart service & reload':'Reload'}
         onClick={triggerReload}
         disabled={reloading}
        >
         <RotateCw size={14} className={reloading?'spin':''}/>
        </button>
        <button
         type="button"
         className="icon-btn"
         aria-label="Toggle theme"
         title={`Switch to ${theme==='light'?'dark':'light'} theme`}
         onClick={()=>setTheme(theme==='light'?'dark':'light')}
        >
         {theme==='light'?<Moon size={14}/>:<Sun size={14}/>}
        </button>
       </div>
      </footer>
     </aside>
    )}

    <main className={cx('workspace-main',(['home','chat'].includes(page)||(page==='sessions'&&entityId))&&'workspace-main-fill')}>
     <header className="topbar-compact">
      <div className="topbar-compact-left">
       <button
        type="button"
        className="icon-btn"
        aria-label="Toggle sidebar"
        title="Toggle sidebar (⌘B)"
        onClick={()=>setSidebarOpen(o=>!o)}
       >
        <PanelLeftOpen size={16}/>
       </button>
       <button type="button" className="topbar-brand" onClick={()=>go('home')}>
        <span className="brand-mark" style={{width:20,height:20}}><GitBranch size={13}/></span>
        <strong>Orchestra</strong>
       </button>
       <span className="crumb-sep">/</span>
       <span className="topbar-section">{label(page)}</span>
       {ongoingSessions.length>0?(
        <button
         type="button"
         className="tag"
         onClick={()=>go('sessions',null,{filter:'ongoing'})}
         title="Ongoing sessions"
        >
         <Dot status="running"/>
         <span>{ongoingSessions.length} active</span>
        </button>
       ):otherOngoingJobs.length>0&&(
        <button
         type="button"
         className="tag tone-warn"
         onClick={()=>setProject('all')}
         title="Ongoing sessions in other projects"
        >
         <Dot status="running"/>
         <span>{otherOngoingJobs.length} active in other projects</span>
        </button>
       )}
      </div>
      <div className="toolbar-actions">
       <button type="button" className="icon-btn" aria-label="Search and commands" title="Search & commands (⌘K)" onClick={openSearchPalette}>
        <Search size={15}/>
       </button>
       {canEdit&&!['home','chat'].includes(page)&&(
        <button type="button" className="icon-btn" aria-label="New session" title="New session" onClick={()=>openNewSession()}>
         <Plus size={15}/>
        </button>
       )}
      </div>
     </header>
     {page==='home'||page==='chat'?(
      <ChatWorkspace api={api} projects={state.projects} repos={state.repos} connections={state.connections} resources={state.resources} projectId={project} sessionId={entityId} initialAgentId={routeQuery.agentId} initialScopeId={routeQuery.scopeId} canEdit={canEdit} isAdmin={isAdmin} onProject={p=>navigate('chat',null,p)} onSession={(id,targetProjectId)=>navigate('chat',id||null,targetProjectId||(projectRef.current==='all'?(state.projects[0]?.id||(isAdmin?GLOBAL_WORKSPACE_PROJECT_ID:'all')):projectRef.current))} onOpenProject={()=>go('project')} onOpenJob={handleOpenJob} onOpenChange={id=>go('changes',id)} onOpenApprovals={()=>go('settings',null,{tab:'approvals'})} onOpenSystemSettings={()=>go('settings',null,{tab:'system'})} liveStream/>
     ):(
      <Suspense fallback={<div className="auth-screen"><Spinner size={20}/><span>Loading…</span></div>}>
       {page==='sessions'&&entityId?(
        <SessionView id={entityId}/>
       ):page==='changes'&&entityId?(
        <ChangeView
         id={entityId}
         onStartJob={(repoId,changeId,kind)=>openNewSession(repoId,changeId,kind)}
         onTriggerReload={triggerReload}
         reloading={reloading}
        />
       ):page==='sessions'?(
      <SessionsPage initialFilter={routeQuery.filter} onNewSession={()=>openNewSession()}/>
     ):page==='changes'?(
      <ChangesPage onNewSession={()=>openNewSession()}/>
     ):page==='agents'?(
      <AgentsPage onStartWithAgent={agentId=>navigate('home',null,project,{agentId})}/>
     ):page==='automations'?(
      <AutomationsPage/>
     ):page==='deployments'?(
      <DeploymentsPage initialCategory={(routeQuery.category==='external'||routeQuery.tab==='external')?'external':undefined}/>
     ):page==='repositories'?(
      <RepositoriesPage
       onNewRepo={()=>openNewRepo()}
       onConfigureRepo={r=>openConfigureRepo(r,false)}
       onStartJob={rId=>openNewSession(rId)}
      />
     ):page==='settings'?(
      <SettingsPage initialTab={routeQuery.tab} onTriggerReload={triggerReload} reloading={reloading}/>
     ):(
        <ProjectWorkspace
         projectIdOverride={page==='project'?entityId||undefined:undefined}
         onNewRepo={()=>openNewRepo((page==='project'&&realProjectId(entityId))||realProjectId(project)||undefined)}
         onNewProject={openNewProject}
         onConfigureRepo={r=>openConfigureRepo(r,false)}
         onOpenWorkspace={(targetProjectId,scopeId)=>navigate(scopeId?'chat':'home',null,targetProjectId,scopeId?{scopeId}:{})}
        />
       )}
      </Suspense>
     )}
    </main>

    <Suspense fallback={null}>{modalNode}</Suspense>

    {toast&&(
     <div className={cx('toast',toast.tone==='bad'&&'toast-bad')} role="status">
      {toast.tone==='bad'?<AlertCircle size={15}/>:<CheckCircle2 size={15}/>}
      <span>{toast.text}</span>
      <button type="button" className="icon-btn" aria-label="Dismiss notification" onClick={()=>setToast(null)}><X size={13}/></button>
     </div>
    )}
   </div>
  </WorkspaceContext.Provider>
 );
}

const rootEl=typeof document!=='undefined'?document.getElementById('root'):null;
if(rootEl)createRoot(rootEl).render(<ErrorBoundary><App/></ErrorBoundary>);
