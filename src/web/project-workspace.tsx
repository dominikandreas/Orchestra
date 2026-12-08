import React,{useCallback,useEffect,useRef,useState} from 'react';
import { ArrowRight, BookOpen, GitPullRequest, Plus, Search, Sparkles, Zap, MessageSquare, Settings2, Layers } from 'lucide-react';
import { api, ago, attentionStatuses, triggerLabel, cx, onInvalidate, type Item } from './lib';
import { Status, useWorkspace } from './ui';
import { ProjectConversation } from './project-conversation';
import { PlannedChangeButton } from './planned-change';
import { ProjectModal } from './pages';
import { RepositoriesSection, SubprojectsSection } from './project-scopes';
import { UnifiedKnowledgePanel, restoreKnowledgeDrafts, type Drafts } from './project-knowledge';
import { WorkspaceProjectPayload } from './workspace/types';
import './project-workspace.css';
import { RepositoryExplorer } from './project-workspace-code';
type ProjectTab='overview'|'code'|'activity';
const recent=(items:Item[])=>[...items].sort((a,b)=>String(b.updated||b.created||'').localeCompare(String(a.updated||a.created||'')));
const inProject=(item:Item,id:string,repos:Item[])=>item.projectId===id||(!item.projectId&&repos.some(r=>r.id===item.repoId&&r.projectId===id));

/** First-class Project Page: knowledge & workspace memory, repository sources, subprojects, code explorer, and activity. */
export function ProjectWorkspace({
 projectIdOverride,
 onNewRepo,
 onNewProject,
 onConfigureRepo,
 onOpenWorkspace
}:{
 projectIdOverride?:string;
 onNewRepo?:()=>void;
 onNewProject?:()=>void;
 onConfigureRepo?:(repo:Item)=>void;
 onOpenWorkspace?:(projectId:string,scopeId?:string)=>void;
}){
 const {state,project,setProject,go,isAdmin,modal,close}=useWorkspace();
 const [drafts]=useState<Drafts>(restoreKnowledgeDrafts);
 const projects:Item[]=state.projects||[],repos:Item[]=state.repos||[];
 const activeProjectId=projectIdOverride||project;
 const selected=projects.find(p=>p.id===activeProjectId);
 const [query,setQuery]=useState('');
 const jobs:Item[]=state.jobs||[],changes:Item[]=state.changes||[],workflows:Item[]=state.workflows||[];
 const handleNewProject=onNewProject||(()=>modal(<ProjectModal onClose={close}/>));

 if(activeProjectId==='all'||activeProjectId==='__global__'){
  return <section className="page-body pw-workspace" aria-label="Projects directory">
   <header className="pw-heading">
    <div>
     <span className="pw-eyebrow">System scope · Project directory</span>
     <h1>Your projects</h1>
     <p>Inspect project knowledge, workspace memory, repository sources, and subproject scopes across your workspace.</p>
    </div>
    {isAdmin?<button type="button" className="btn btn-primary" onClick={handleNewProject}><Plus size={14}/>New project</button>:<Layers size={28}/>}
   </header>
   <div className="pw-overview-bar">
    <span>{projects.length} project{projects.length===1?'':'s'}</span>
    <label className="pw-search"><Search size={14}/><input aria-label="Find a project" placeholder="Find a project…" value={query} onChange={e=>setQuery(e.target.value)}/></label>
   </div>
   <div className="pw-project-grid">{projects.filter(p=>`${p.name} ${p.description||''}`.toLowerCase().includes(query.toLowerCase())).map(p=>{
    const projectJobs=jobs.filter(j=>inProject(j,p.id,repos)&&!j.archived);
    return <button type="button" className="pw-project-card" key={p.id} onClick={()=>setProject(p.id)}><span className="pw-eyebrow">Project scope</span><h2>{p.name}<ArrowRight size={17}/></h2><p>{p.description||'Capture goals, decisions and working agreements in project knowledge.'}</p><div className="pw-project-counts"><span>{repos.filter(r=>r.projectId===p.id).length} repositories</span><span>{projectJobs.length} sessions</span><span>{changes.filter(c=>inProject(c,p.id,repos)&&c.status==='open').length} open changes</span></div><span className="pw-card-cta">Open project <ArrowRight size={13}/></span></button>;
   })}</div>
   {!projects.length&&<div className="pw-empty"><BookOpen size={24}/><h2>A home for your project knowledge</h2><p>Collect goals, decisions and documentation. A repository is not required to begin.</p>{isAdmin?<button type="button" className="btn btn-primary" onClick={handleNewProject}><Plus size={14}/>Create project</button>:<button type="button" className="btn" onClick={()=>go('settings')}>Open settings</button>}</div>}
   {projects.length>0&&!projects.some(p=>`${p.name} ${p.description||''}`.toLowerCase().includes(query.toLowerCase()))&&<p className="pw-empty">No projects match “{query}”.</p>}
   <ScopeNote/>
  </section>;
 }

 if(!selected){
  return <section className="page-body pw-workspace" aria-label="Project unavailable"><div className="pw-empty"><h1>Project unavailable</h1><p>This project may have been removed or you may not have access.</p><button type="button" className="btn" onClick={()=>setProject('all')}>All projects</button></div></section>;
 }

 return <SingleProjectWorkspace
  key={activeProjectId}
  projectId={activeProjectId}
  selected={selected}
  projectRepos={repos.filter(r=>r.projectId===activeProjectId)}
  projectJobs={recent(jobs.filter(j=>inProject(j,activeProjectId,repos)&&!j.archived))}
  projectChanges={recent(changes.filter(c=>inProject(c,activeProjectId,repos)))}
  projectWorkflows={workflows.filter(w=>inProject(w,activeProjectId,repos))}
  allRepos={repos}
  drafts={drafts}
  onNewRepo={onNewRepo}
  onConfigureRepo={onConfigureRepo}
  onOpenWorkspace={onOpenWorkspace}
 />;
}

function SingleProjectWorkspace({
 projectId,
 selected,
 projectRepos,
 projectJobs,
 projectChanges,
 projectWorkflows,
 allRepos,
 drafts,
 onNewRepo,
 onConfigureRepo,
 onOpenWorkspace
}:{
 projectId:string;
 selected:Item;
 projectRepos:Item[];
 projectJobs:Item[];
 projectChanges:Item[];
 projectWorkflows:Item[];
 allRepos:Item[];
 drafts:Drafts;
 onNewRepo?:()=>void;
 onConfigureRepo?:(repo:Item)=>void;
 onOpenWorkspace?:(projectId:string,scopeId?:string)=>void;
}){
 const {setProject,go,canEdit,isAdmin,modal,close}=useWorkspace();
 const [activeTab,setActiveTab]=useState<ProjectTab>('overview');
 const [explorerRepoId,setExplorerRepoId]=useState('');
 const [workspaceData,setWorkspaceData]=useState<WorkspaceProjectPayload>({sessions:[],scopes:[],agents:[]});
 const [workspaceLoading,setWorkspaceLoading]=useState(true);
 const [workspaceError,setWorkspaceError]=useState('');
 const [knowledgeDocCount,setKnowledgeDocCount]=useState(0);
 const [memoryReloadTick,setMemoryReloadTick]=useState(0);
 const loadTicket=useRef(0);

 const loadWorkspace=useCallback(async()=>{
  const ticket=++loadTicket.current;
  setWorkspaceLoading(true);
  setWorkspaceError('');
  try{
   const payload=(await api(`/workspace/projects/${encodeURIComponent(projectId)}`)) as WorkspaceProjectPayload;
   if(ticket!==loadTicket.current)return;
   setWorkspaceData({
    sessions:Array.isArray(payload?.sessions)?payload.sessions:[],
    scopes:Array.isArray(payload?.scopes)?payload.scopes:[],
    agents:Array.isArray(payload?.agents)?payload.agents:[],
    project:payload?.project,
    sandbox:payload?.sandbox
   });
  }catch(e){
   if(ticket===loadTicket.current){
    setWorkspaceError((e as Error).message||'Could not load project workspace data');
   }
  }finally{
   if(ticket===loadTicket.current)setWorkspaceLoading(false);
  }
 },[projectId]);

 useEffect(()=>{
  void loadWorkspace();
  return onInvalidate(['workspaceScopes','workspaceSessions','repos','agents'],()=>{void loadWorkspace();});
 },[loadWorkspace]);

 const reloadScopesAndMemory=useCallback(async()=>{
  await loadWorkspace();
  setMemoryReloadTick(n=>n+1);
 },[loadWorkspace]);

 const openChat=(scopeId?:string)=>{
  if(onOpenWorkspace){
   onOpenWorkspace(projectId,scopeId);
   return;
  }
  if(scopeId)go('chat',null,{scopeId});
  else go('home');
 };

 const jumpToOverviewSection=(elementId:string)=>{
  setActiveTab('overview');
  setTimeout(()=>{
   document.getElementById(elementId)?.scrollIntoView?.({behavior:'smooth',block:'start'});
  },0);
 };

 const viewCoordinatorConversation=useCallback(()=>{
  setActiveTab('activity');
  setTimeout(()=>{
   document.getElementById('pw-coordinator-section')?.scrollIntoView?.({behavior:'smooth',block:'start'});
  },0);
 },[]);

 const attention=projectJobs.filter(j=>attentionStatuses.includes(j.status));
 const openChangesCount=projectChanges.filter(c=>c.status==='open').length;

 return <section className="page-body pw-workspace" aria-label={selected.name}>
  <header className="pw-heading">
   <div>
    <span className="pw-eyebrow">Project scope · Workspace</span>
    <h1>{selected.name}</h1>
    <p>{selected.description||'Define goals, repository sources, subproject scopes, and persistent agent context.'}</p>
   </div>
   <div className="pw-editor-actions">
    <button type="button" className="btn btn-primary btn-sm" onClick={()=>openChat()}>
     <MessageSquare size={13}/>
     <span>Open Workspace</span>
    </button>
    <PlannedChangeButton projectId={projectId} repos={projectRepos}/>
    {isAdmin&&(
     <button type="button" className="btn btn-sm" onClick={()=>modal(<ProjectModal project={selected} onClose={close}/>)}>
      <Settings2 size={13}/>
      <span>Project settings</span>
     </button>
    )}
    <button type="button" className="btn btn-sm" onClick={()=>setProject('all')}>
     All projects <ArrowRight size={13}/>
    </button>
   </div>
  </header>

  <div className="pw-stats">
   <button type="button" onClick={()=>jumpToOverviewSection('pw-repos-section')}>
    <strong>{projectRepos.length}</strong> repositories
   </button>
   <button type="button" onClick={()=>jumpToOverviewSection('pw-subprojects-section')}>
    <strong>{workspaceData.scopes.length}</strong> subprojects
   </button>
   <button type="button" onClick={()=>jumpToOverviewSection('pw-knowledge-section')}>
    <strong>{knowledgeDocCount}</strong> knowledge docs
   </button>
   <button type="button" onClick={()=>go('changes')}>
    <strong>{openChangesCount}</strong> open changes
   </button>
   <button type="button" onClick={()=>go('sessions',null,{filter:'attention'})}>
    <strong>{attention.length}</strong> attention
   </button>
  </div>

  <div className="pw-tabs" role="tablist" aria-label="Project sections">
   <button
    type="button"
    role="tab"
    aria-selected={activeTab==='overview'}
    className={cx('pw-tab',activeTab==='overview'&&'on')}
    onClick={()=>setActiveTab('overview')}
   >
    Overview
   </button>
   <button
    type="button"
    role="tab"
    aria-selected={activeTab==='code'}
    className={cx('pw-tab',activeTab==='code'&&'on')}
    onClick={()=>setActiveTab('code')}
   >
    Code explorer
    {projectRepos.length>0&&<span className="count">{projectRepos.length}</span>}
   </button>
   <button
    type="button"
    role="tab"
    aria-selected={activeTab==='activity'}
    className={cx('pw-tab',activeTab==='activity'&&'on')}
    onClick={()=>setActiveTab('activity')}
   >
    Activity &amp; coordinator
    {(projectChanges.length+projectJobs.length)>0&&<span className="count">{projectChanges.length+projectJobs.length}</span>}
   </button>
  </div>

  {activeTab==='overview'&&(
   <div className="pw-overview-stack">
    <RepositoriesSection
     repos={projectRepos}
     changes={projectChanges}
     onNewRepo={isAdmin?onNewRepo:undefined}
     onConfigureRepo={onConfigureRepo}
     onBrowseRepo={repoId=>{setExplorerRepoId(repoId);setActiveTab('code');}}
    />
    <SubprojectsSection
     projectId={projectId}
     repos={projectRepos}
     scopes={workspaceData.scopes}
     sessions={workspaceData.sessions}
     loading={workspaceLoading}
     error={workspaceError}
     canEdit={canEdit}
     onReload={reloadScopesAndMemory}
     onOpenChat={scopeId=>openChat(scopeId)}
    />
    <UnifiedKnowledgePanel
     projectId={projectId}
     drafts={drafts}
     scopes={workspaceData.scopes}
     agents={workspaceData.agents}
     memoryReloadTick={memoryReloadTick}
     onCountChange={setKnowledgeDocCount}
    />
   </div>
  )}

  {activeTab==='code'&&(
   <RepositoryExplorer
    key={projectId}
    repos={projectRepos}
    selectedRepoId={explorerRepoId}
    onSelectRepoId={setExplorerRepoId}
    onNewRepo={isAdmin?onNewRepo:undefined}
    onViewConversation={viewCoordinatorConversation}
   />
  )}

  {activeTab==='activity'&&(
   <div className="pw-overview-stack">
    <section id="pw-coordinator-section" className="pw-panel pw-coordinator">
     <header className="pw-panel-heading">
      <div>
       <h2><Sparkles size={16}/>Project coordinator</h2>
       <p>Shared planning and delegation chat — not a task execution transcript. Follow delegated work in Task runs below.</p>
      </div>
      <span className="pw-scope-tag">Project scope</span>
     </header>
     <ProjectConversation projectId={projectId}/>
    </section>
    <div className="pw-activity-grid">
     <Activity title="Changes" icon={<GitPullRequest size={16}/>} count={projectChanges.length} onAll={()=>go('changes')}>
      {projectChanges.slice(0,5).map(c=><ActivityRow key={c.id} item={c} subtitle={allRepos.find(r=>r.id===c.repoId)?.name||'Project change'} onClick={()=>go('changes',c.id)}/>)}
      {!projectChanges.length&&<p className="pw-empty-inline">No changes yet. Reviewable code changes will be linked here.</p>}
     </Activity>
     <Activity title="Task runs" icon={<Sparkles size={16}/>} count={projectJobs.length} onAll={()=>go('sessions')}>
      {projectJobs.slice(0,5).map(j=><ActivityRow key={j.id} item={j} subtitle={`Task scope · ${allRepos.find(r=>r.id===j.repoId)?.name||'Session'}`} onClick={()=>go('sessions',j.id)}/>)}
      {!projectJobs.length&&<p className="pw-empty-inline">No task sessions yet. Sessions track individual agent tasks and their results.</p>}
     </Activity>
     <Activity title="Automations" icon={<Zap size={16}/>} count={projectWorkflows.length} onAll={()=>go('automations')}>
      {projectWorkflows.slice(0,5).map(w=><ActivityRow key={w.id} item={{...w,title:w.name,status:w.enabled?'enabled':'paused'}} subtitle={`${triggerLabel(w.trigger)} · ${allRepos.find(r=>r.id===w.repoId)?.name||'Project'}`} onClick={()=>go('automations')}/>)}
      {!projectWorkflows.length&&<p className="pw-empty-inline">No automations configured. Configured workflows can run tasks on events or schedules.</p>}
     </Activity>
    </div>
   </div>
  )}

  <ScopeNote/>
 </section>;
}

function ScopeNote(){return <footer className="pw-scope-note"><span><b>System</b> · Shared administration and project directory</span><span><b>Project</b> · Knowledge, repositories, subprojects and workflows</span><span><b>Task</b> · Individual agent sessions and changes</span><p>Canonical knowledge is Git-versioned project metadata. Workspace memory files are loaded into every workspace chat turn.</p></footer>;}
function Activity({title,icon,count,onAll,children}:{title:string,icon:React.ReactNode,count:number,onAll:()=>void,children:React.ReactNode}){return <section className="pw-panel"><header className="pw-panel-heading"><h2>{icon}{title}<span>{count}</span></h2><button type="button" className="pw-text-button" onClick={onAll}>View all <ArrowRight size={12}/></button></header>{children}</section>;}
function ActivityRow({item,subtitle,onClick}:{item:Item,subtitle:string,onClick:()=>void}){return <button type="button" className="pw-activity-row" onClick={onClick}><div><strong>{item.title||'Untitled'}</strong><small>{subtitle}{(item.updated||item.created)&&` · ${ago(item.updated||item.created)}`}</small></div><Status value={item.status}/></button>;}

