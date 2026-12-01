import React,{useCallback,useEffect,useRef,useState,useMemo} from 'react';
import {
 ArrowLeft,ArrowRight,BookOpen,FileText,FileCode,FolderGit2,GitPullRequest,Plus,
 Search,Sparkles,Zap,Image,Video,Music,Download,ExternalLink,MessageSquare,Check,
 Copy,X,ZoomIn,ZoomOut,Eye,Code,Send,CheckCircle2,AlertCircle,Settings2,Layers
} from 'lucide-react';
import {api,ago,attentionStatuses,triggerLabel,token,cx,onInvalidate,type Item} from './lib';
import {ErrorNote,Spinner,Status,useWorkspace} from './ui';
import {Markdown} from './markdown';
import {ProjectConversation} from './project-conversation';
import {PlannedChangeButton} from './planned-change';
import {NewSessionModal,ProjectModal} from './pages';
import {buildModelChoices} from './composer';
import {RepositoriesSection,SubprojectsSection} from './project-scopes';
import {UnifiedKnowledgePanel,restoreKnowledgeDrafts,validRelativePath,type Drafts} from './project-knowledge';
import type {WorkspaceProjectPayload} from './workspace/types';
import type * as _HljsTypes from 'highlight.js';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import less from 'highlight.js/lib/languages/less';
import makefile from 'highlight.js/lib/languages/makefile';
import markdown from 'highlight.js/lib/languages/markdown';
import php from 'highlight.js/lib/languages/php';
import protobuf from 'highlight.js/lib/languages/protobuf';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import './project-workspace.css';

const HLJS_LANGUAGES: Record<string, Parameters<typeof hljs.registerLanguage>[1]> = {
 bash, c, cpp, csharp, css, diff, dockerfile, go, ini, java,
 javascript, json, kotlin, less, makefile, markdown, php, protobuf, python,
 ruby, rust, scss, sql, swift, typescript, xml, yaml
};
for (const [name, langDef] of Object.entries(HLJS_LANGUAGES)) {
 hljs.registerLanguage(name, langDef);
}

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

function RepositoryExplorer({
 repos,
 selectedRepoId,
 onSelectRepoId,
 onNewRepo,
 onViewConversation
}:{
 repos:Item[];
 selectedRepoId?:string;
 onSelectRepoId?:(id:string)=>void;
 onNewRepo?:()=>void;
 onViewConversation?:()=>void;
}){
 const [internalSelection,setInternalSelection]=useState('');
 const selection=selectedRepoId||internalSelection;
 const repo=repos.find(r=>r.id===selection)||repos[0];
 return <section className="pw-panel pw-repositories" aria-label="Project repository explorer">
  <header className="pw-panel-heading"><div><h2><FolderGit2 size={16}/>Repository explorer</h2><p>Read-only committed files. Choose a repository, then a branch, tag or commit.</p></div>{onNewRepo&&<button type="button" className="btn btn-sm" onClick={onNewRepo}><Plus size={13}/>Connect repository</button>}</header>
  {repo?<><label className="pw-repo-selector">Repository <select value={repo.id} onChange={e=>{setInternalSelection(e.target.value);onSelectRepoId?.(e.target.value);}}>{repos.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></label><RepositoryBrowser key={repo.id} repo={repo} onViewConversation={onViewConversation}/></>:<p className="pw-empty-inline">No repositories linked. Project knowledge and coordinator chat work without a repository.</p>}
 </section>;
}
function formatBytes(bytes?: number): string {
 if (bytes == null || isNaN(bytes)) return '';
 if (bytes < 1024) return `${bytes} B`;
 if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
 return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const EXT_TO_LANG: Record<string, string> = {
 ts: 'typescript',
 tsx: 'typescript',
 js: 'javascript',
 jsx: 'javascript',
 mjs: 'javascript',
 cjs: 'javascript',
 json: 'json',
 md: 'markdown',
 markdown: 'markdown',
 py: 'python',
 rs: 'rust',
 go: 'go',
 java: 'java',
 c: 'c',
 h: 'c',
 cpp: 'cpp',
 cc: 'cpp',
 cxx: 'cpp',
 hpp: 'cpp',
 cs: 'csharp',
 rb: 'ruby',
 php: 'php',
 swift: 'swift',
 kt: 'kotlin',
 kts: 'kotlin',
 html: 'xml',
 htm: 'xml',
 xml: 'xml',
 svg: 'xml',
 css: 'css',
 scss: 'scss',
 less: 'less',
 yaml: 'yaml',
 yml: 'yaml',
 toml: 'ini',
 ini: 'ini',
 sh: 'bash',
 bash: 'bash',
 zsh: 'bash',
 sql: 'sql',
 dockerfile: 'dockerfile',
 diff: 'diff',
 patch: 'diff',
 graphql: 'graphql',
 gql: 'graphql',
 proto: 'protobuf',
 makefile: 'makefile',
 mk: 'makefile'
};

const ACTIVE_RAW_MIMES = new Set([
 'text/html',
 'image/svg+xml',
 'application/xhtml+xml',
 'application/xml',
 'text/xml',
 'text/javascript',
 'application/javascript'
]);

const ACTIVE_RAW_EXTS = new Set(['html', 'htm', 'xhtml', 'svg', 'xml', 'js', 'mjs', 'cjs']);

function getLanguage(path: string): string {
 const filename = path.split('/').pop()?.toLowerCase() || '';
 if (filename === 'dockerfile') return 'dockerfile';
 if (filename === 'makefile') return 'makefile';
 const ext = filename.split('.').pop() || '';
 return EXT_TO_LANG[ext] || '';
}

function getFileCategory(path: string): 'folder' | 'image' | 'video' | 'audio' | 'pdf' | 'markdown' | 'code' | 'file' {
 const ext = path.split('.').pop()?.toLowerCase() || '';
 if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'].includes(ext)) return 'image';
 if (['mp4', 'webm', 'ogv', 'ogg', 'mov'].includes(ext)) return 'video';
 if (['mp3', 'wav', 'oga', 'm4a', 'aac', 'flac'].includes(ext)) return 'audio';
 if (ext === 'pdf') return 'pdf';
 if (['md', 'markdown'].includes(ext)) return 'markdown';
 if (getLanguage(path)) return 'code';
 return 'file';
}

function escapeHtml(text: string): string {
 return text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');
}

function splitHighlightedLines(html: string): string[] {
 const lines = html.split('\n');
 const result: string[] = [];
 const openStack: string[] = [];
 const tagRegex = /<span class="([^"]+)">|<\/span>/g;

 for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  const prefix = openStack.map(cls => `<span class="${cls}">`).join('');
  let match: RegExpExecArray | null;
  tagRegex.lastIndex = 0;
  while ((match = tagRegex.exec(line)) !== null) {
   if (match[1]) {
    openStack.push(match[1]);
   } else {
    openStack.pop();
   }
  }
  const suffix = '</span>'.repeat(openStack.length);
  result.push(prefix + line + suffix);
 }
 return result;
}

function EntryIcon({ type, path }: { type: string; path: string }) {
 if (type === 'tree') return <FolderGit2 size={15} className="pw-icon-folder"/>;
 const cat = getFileCategory(path);
 switch (cat) {
  case 'image': return <Image size={15} className="pw-icon-image"/>;
  case 'video': return <Video size={15} className="pw-icon-video"/>;
  case 'audio': return <Music size={15} className="pw-icon-audio"/>;
  case 'markdown': return <BookOpen size={15} className="pw-icon-markdown"/>;
  case 'code': return <FileCode size={15} className="pw-icon-code"/>;
  default: return <FileText size={15} className="pw-icon-file"/>;
 }
}

function ImageViewer({ url, filename, size }: { url: string; filename: string; size?: number }) {
 const [zoom, setZoom] = useState(1);
 const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);

 return (
  <div className="pw-media-view">
   <div className="pw-media-toolbar">
    <button type="button" className="btn btn-xs" onClick={() => setZoom(z => Math.max(0.25, parseFloat((z - 0.25).toFixed(2))))} title="Zoom out">
     <ZoomOut size={13}/>
    </button>
    <span style={{ minWidth: 40, textAlign: 'center' }}>{Math.round(zoom * 100)}%</span>
    <button type="button" className="btn btn-xs" onClick={() => setZoom(z => Math.min(4, parseFloat((z + 0.25).toFixed(2))))} title="Zoom in">
     <ZoomIn size={13}/>
    </button>
    <button type="button" className="btn btn-xs" onClick={() => setZoom(1)} title="Fit image">
     Fit
    </button>
    {dimensions && <span>· {dimensions.width} × {dimensions.height} px</span>}
    {size ? <span>· {formatBytes(size)}</span> : null}
   </div>
   <div className="pw-checkerboard" style={{ maxHeight: 540, width: '100%', boxSizing: 'border-box' }}>
    <img
     className="pw-image-preview"
     src={url}
     alt={filename}
     style={{ transform: `scale(${zoom})`, transformOrigin: 'center center' }}
     onLoad={e => {
      const img = e.currentTarget;
      setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
     }}
    />
   </div>
  </div>
 );
}

function VideoViewer({ url, filename, size }: { url: string; filename: string; size?: number }) {
 const [meta, setMeta] = useState<{ width: number; height: number; duration: number } | null>(null);

 return (
  <div className="pw-media-view">
   <div className="pw-media-toolbar">
    <Video size={14}/>
    <strong>{filename}</strong>
    {meta && <span>· {meta.width} × {meta.height}</span>}
    {meta && meta.duration ? <span>· {Math.round(meta.duration)}s</span> : null}
    {size ? <span>· {formatBytes(size)}</span> : null}
   </div>
   <video
    className="pw-video-player"
    controls
    preload="metadata"
    src={url}
    onLoadedMetadata={e => {
     const v = e.currentTarget;
     setMeta({ width: v.videoWidth, height: v.videoHeight, duration: v.duration });
    }}
   >
    Your browser does not support HTML5 video.
   </video>
  </div>
 );
}

function AudioViewer({ url, filename, size }: { url: string; filename: string; size?: number }) {
 return (
  <div className="pw-media-view">
   <div className="pw-audio-card">
    <div className="pw-audio-icon">
     <Music size={28}/>
    </div>
    <div style={{ textAlign: 'center' }}>
     <strong style={{ display: 'block', fontSize: 13, marginBottom: 4 }}>{filename}</strong>
     <small className="muted">{formatBytes(size)}</small>
    </div>
    <audio className="pw-audio-player" controls preload="metadata" src={url}>
     Your browser does not support HTML5 audio.
    </audio>
   </div>
  </div>
 );
}

function PdfViewer({ url, filename }: { url: string; filename: string }) {
 return (
  <div style={{ padding: 16 }}>
   <iframe
    className="pw-pdf-frame"
    src={url}
    title={filename}
    sandbox=""
   />
  </div>
 );
}

function CodeViewer({
 code,
 path,
 lang,
 repo,
 selectedLine,
 onSelectLine,
 onViewConversation
}: {
 code: string;
 path: string;
 lang: string;
 repo: Item;
 selectedLine: number | null;
 onSelectLine: (line: number | null) => void;
 onViewConversation?: () => void;
}) {
 const { state, catalog, me, notify, modal, close } = useWorkspace();
 const [chatPrompt, setChatPrompt] = useState('');
 const [chatSending, setChatSending] = useState(false);
 const [chatSent, setChatSent] = useState(false);
 const [chatError, setChatError] = useState('');

 const rawLines = useMemo(() => code.split('\n'), [code]);

 const highlightedLines = useMemo(() => {
  let highlighted = '';
  try {
   if (lang && hljs.getLanguage(lang)) {
    highlighted = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
   } else {
    highlighted = hljs.highlightAuto(code).value;
   }
  } catch {
   highlighted = escapeHtml(code);
  }
  return splitHighlightedLines(highlighted);
 }, [code, lang]);

 const toggleLine = (lineNum: number) => {
  if (selectedLine === lineNum) {
   onSelectLine(null);
  } else {
   onSelectLine(lineNum);
   setChatSent(false);
   setChatError('');
   setChatPrompt('');
  }
 };

 const handleSendToCoordinator = async () => {
  if (!chatPrompt.trim() || !selectedLine || chatSending) return;
  setChatSending(true);
  setChatError('');
  try {
   const lineContent = rawLines[selectedLine - 1] || '';
   const messageText = `Regarding \`${path}\` (line ${selectedLine}):\n\`\`\`${lang || ''}\n${lineContent}\n\`\`\`\n\n${chatPrompt.trim()}`;

   const connections = (state.connections || []).filter(
    (c: Item) => c.status === 'connected' && (c.ownerId === me.id || (c.shared && c.projects?.includes(repo.projectId)))
   );
   const choices = buildModelChoices(connections, catalog);
   const connChoice = choices[0];
   if (!connChoice) {
    throw Error('No connected model provider available. Connect a provider in Settings first.');
   }

   await api(`/projects/${repo.projectId}/conversation`, 'POST', {
    message: messageText,
    connectionId: connChoice.connectionId,
    model: connChoice.model,
    thinkingLevel: 'off'
   });

   setChatSent(true);
   notify('Sent to Project Coordinator');
  } catch (err) {
   setChatError((err as Error).message);
  } finally {
   setChatSending(false);
  }
 };

 const handleStartTaskSession = () => {
  const lineContent = selectedLine ? rawLines[selectedLine - 1] || '' : '';
  const prompt = `In \`${path}\` (line ${selectedLine}):\n\`\`\`${lang || ''}\n${lineContent}\n\`\`\`\n\n${chatPrompt.trim() || 'Please inspect and improve this code.'}`;
  modal(
   <NewSessionModal
    defaultRepoId={repo.id}
    defaultTitle={`Task: ${path.split('/').pop()}:${selectedLine}`}
    defaultPrompt={prompt}
    onClose={close}
   />
  );
 };

 return (
  <div className="pw-code-container">
   <table className="pw-code-table">
    <colgroup>
     <col className="pw-code-col-num"/>
     <col className="pw-code-col-act"/>
     <col className="pw-code-col-text"/>
    </colgroup>
    <tbody>
     {highlightedLines.map((hlLine, idx) => {
      const lineNum = idx + 1;
      const isSelected = selectedLine === lineNum;
      return (
       <React.Fragment key={lineNum}>
        <tr className={`pw-code-line ${isSelected ? 'pw-line-selected' : ''}`}>
         <td
          className="pw-code-num"
          onClick={() => toggleLine(lineNum)}
          title={`Click to start chat on line ${lineNum}`}
         >
          {lineNum}
         </td>
         <td className="pw-code-act">
          <button
           type="button"
           className="pw-line-chat-btn"
           onClick={() => toggleLine(lineNum)}
           title={`Start chat on line ${lineNum}`}
           aria-label={`Start chat on line ${lineNum}`}
          >
           <MessageSquare size={12}/>
          </button>
         </td>
         <td
          className="pw-code-text"
          onClick={() => {
           if (window.getSelection()?.toString()) return;
           toggleLine(lineNum);
          }}
          dangerouslySetInnerHTML={{ __html: hlLine || '&nbsp;' }}
         />
        </tr>
        {isSelected && (
         <tr className="pw-line-chat-row">
          <td colSpan={3}>
           <div className="pw-line-chat-panel">
            <div className="pw-chat-panel-head">
             <strong><MessageSquare size={14}/> Line {lineNum}: {path.split('/').pop()}</strong>
             <button
              type="button"
              className="btn btn-xs"
              onClick={() => onSelectLine(null)}
              aria-label="Close line chat"
             >
              <X size={13}/>
             </button>
            </div>
            <pre className="pw-chat-panel-quote"><code>{lineNum}: {rawLines[idx]}</code></pre>
            <div className="pw-quick-pills">
             <button
              type="button"
              className="pw-quick-pill"
              onClick={() => { setChatPrompt('Please explain what this code does and its role.'); setChatSent(false); setChatError(''); }}
             >
              Explain line
             </button>
             <button
              type="button"
              className="pw-quick-pill"
              onClick={() => { setChatPrompt('Are there any potential bugs, null safety issues, or edge cases with this code?'); setChatSent(false); setChatError(''); }}
             >
              Find bugs / edge cases
             </button>
             <button
              type="button"
              className="pw-quick-pill"
              onClick={() => { setChatPrompt('How can this code be refactored or improved for clarity and performance?'); setChatSent(false); setChatError(''); }}
             >
              Suggest improvements
             </button>
             <button
              type="button"
              className="pw-quick-pill"
              onClick={() => { setChatPrompt('Write a unit test covering this line and its enclosing function.'); setChatSent(false); setChatError(''); }}
             >
              Write unit test
             </button>
            </div>
            <textarea
             className="pw-chat-panel-input"
             value={chatPrompt}
             onChange={e => { setChatPrompt(e.target.value); setChatSent(false); setChatError(''); }}
             placeholder="Ask project coordinator about this line or instruct an agent… (⌘Enter to send)"
             onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
               e.preventDefault();
               void handleSendToCoordinator();
              }
             }}
             autoFocus
            />
            <div className="pw-chat-panel-actions">
             <div>
              {chatSent && (
               <span className="pw-chat-success-msg">
                <CheckCircle2 size={13}/> Sent to Project Coordinator!
                <button
                 type="button"
                 className="pw-text-button"
                 style={{ marginLeft: 6 }}
                 onClick={() => onViewConversation?.()}
                >
                 View conversation →
                </button>
               </span>
              )}
              {chatError && <span style={{ color: 'var(--bad)', fontSize: 11 }}><AlertCircle size={13}/> {chatError}</span>}
             </div>
             <div className="pw-chat-buttons">
              <button
               type="button"
               className="btn btn-sm btn-primary"
               onClick={() => void handleSendToCoordinator()}
               disabled={chatSending || !chatPrompt.trim()}
               title="Send question to Project Coordinator with line context"
              >
               {chatSending ? <Spinner size={12}/> : <Send size={12}/>} Ask Coordinator
              </button>
              <button
               type="button"
               className="btn btn-sm btn-secondary"
               onClick={handleStartTaskSession}
               title="Open new task session composer for this line"
              >
               <Sparkles size={12}/> Start Task Session
              </button>
              <button
               type="button"
               className="btn btn-sm"
               onClick={() => onSelectLine(null)}
              >
               Cancel
              </button>
             </div>
            </div>
           </div>
          </td>
         </tr>
        )}
       </React.Fragment>
      );
     })}
    </tbody>
   </table>
  </div>
 );
}

function RepositoryBrowser({ repo, onViewConversation }: { repo: Item; onViewConversation?: () => void }) {
 const { notify } = useWorkspace();
 const [ref, setRef] = useState(repo.base || 'main');
 const [inputRef, setInputRef] = useState(repo.base || 'main');
 const [inputPath, setInputPath] = useState('');
 const [availableBranches, setAvailableBranches] = useState<string[]>([]);
 const [filterQuery, setFilterQuery] = useState('');
 const [copied, setCopied] = useState(false);
 const [showSource, setShowSource] = useState(false);
 const [selectedLine, setSelectedLine] = useState<number | null>(null);

 const [location, setLocation] = useState({ path: '', file: false });
 const [entries, setEntries] = useState<Item[]>([]);
 const [blob, setBlob] = useState<Item | null>(null);
 const [loading, setLoading] = useState(false);
 const [error, setError] = useState('');
 const [revision, setRevision] = useState(0);

 const [rawPreviewUrl, setRawPreviewUrl] = useState('');
 const [rawPreviewLoading, setRawPreviewLoading] = useState(false);
 const [rawPreviewError, setRawPreviewError] = useState('');
 const [rawActionBusy, setRawActionBusy] = useState(false);
 const ephemeralUrlsRef = useRef<Set<string>>(new Set());
 const ephemeralTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
 const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

 useEffect(() => {
  return () => {
   if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
   for (const timer of ephemeralTimersRef.current) {
    clearTimeout(timer);
   }
   ephemeralTimersRef.current.clear();
   for (const url of ephemeralUrlsRef.current) {
    URL.revokeObjectURL(url);
   }
   ephemeralUrlsRef.current.clear();
  };
 }, []);

 // Load available branches
 useEffect(() => {
  api(`/repos/${encodeURIComponent(repo.id)}/inspect`)
   .then(res => {
    if (Array.isArray(res?.branches) && res.branches.length) {
     setAvailableBranches(res.branches);
    }
   })
   .catch(() => {});
 }, [repo.id]);

 useEffect(() => {
  let disposed = false;
  setLoading(true);
  setError('');
  setBlob(null);
  setEntries([]);
  setSelectedLine(null);
  setShowSource(false);

  const query = new URLSearchParams({ ref, path: location.path });
  void api(`/repos/${encodeURIComponent(repo.id)}/${location.file ? 'blob' : 'tree'}?${query}`)
   .then(result => {
    if (disposed) return;
    if (location.file) {
     if (typeof result.content !== 'string' && !result.isBinary) throw Error('Invalid file response.');
     setBlob(result);
    } else {
     if (!Array.isArray(result.entries)) throw Error('Invalid directory response.');
     setEntries(result.entries);
    }
   })
   .catch(e => {
    if (!disposed) setError((e as Error).message);
   })
   .finally(() => {
    if (!disposed) setLoading(false);
   });
  return () => {
   disposed = true;
  };
 }, [repo.id, ref, location, revision]);

 function navigate(path: string, file = false) {
  setLocation({ path, file });
  setInputPath(path);
  setSelectedLine(null);
 }

 function submit(e: React.FormEvent<HTMLFormElement>) {
  e.preventDefault();
  const path = inputPath.trim().replace(/^\/+|\/+$/g, '');
  if (!inputRef.trim() || (path && !validRelativePath(path))) {
   setError('Enter a ref and a relative path without . or .. segments.');
   return;
  }
  setRef(inputRef.trim());
  navigate(path, (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'file');
 }

 const parts = location.path.split('/').filter(Boolean);
 const directories = location.file ? parts.slice(0, -1) : parts;
 const filename = parts.at(-1) || '';
 const lang = getLanguage(location.path);
 const cat = getFileCategory(location.path);
 const mediaType = blob?.mediaType || cat;
 const rawApiUrl = `/api/repos/${encodeURIComponent(repo.id)}/raw?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(location.path)}`;

 const fetchRawBlob = useCallback(async (signal?: AbortSignal): Promise<Blob> => {
  const authToken = token();
  const res = await fetch(rawApiUrl, {
   headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
   signal
  });
  if (!res.ok) {
   throw Error(`Failed to fetch raw file (${res.status})`);
  }
  return res.blob();
 }, [rawApiUrl]);

 const needsRawPreview = Boolean(
  location.file &&
  !loading &&
  !error &&
  blob &&
  !blob.isTooLarge &&
  ((mediaType === 'image' && !showSource) || mediaType === 'video' || mediaType === 'audio' || mediaType === 'pdf')
 );

 useEffect(() => {
  if (!needsRawPreview) {
   setRawPreviewUrl('');
   setRawPreviewLoading(false);
   setRawPreviewError('');
   return;
  }
  const controller = new AbortController();
  let disposed = false;
  let objectUrl = '';
  setRawPreviewUrl('');
  setRawPreviewLoading(true);
  setRawPreviewError('');

  void fetchRawBlob(controller.signal)
   .then(rawBlob => {
    if (disposed) return;
    objectUrl = URL.createObjectURL(rawBlob);
    setRawPreviewUrl(objectUrl);
   })
   .catch(err => {
    if (!disposed && !controller.signal.aborted) {
     setRawPreviewError((err as Error).message || 'Could not load preview');
    }
   })
   .finally(() => {
    if (!disposed) setRawPreviewLoading(false);
   });

  return () => {
   disposed = true;
   controller.abort();
   if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
   }
  };
 }, [needsRawPreview, fetchRawBlob]);

 const createTrackedObjectUrl = (targetBlob: Blob, revokeAfterMs: number): string => {
  const url = URL.createObjectURL(targetBlob);
  ephemeralUrlsRef.current.add(url);
  const timer = setTimeout(() => {
   ephemeralTimersRef.current.delete(timer);
   if (ephemeralUrlsRef.current.delete(url)) {
    URL.revokeObjectURL(url);
   }
  }, revokeAfterMs);
  ephemeralTimersRef.current.add(timer);
  return url;
 };

 const handleOpenRaw = async () => {
  if (rawActionBusy) return;
  setRawActionBusy(true);
  try {
   const rawBlob = await fetchRawBlob();
   const mime = (rawBlob.type || '').split(';')[0].trim().toLowerCase();
   const ext = filename.split('.').pop()?.toLowerCase() || '';
   const isActiveMime = ACTIVE_RAW_MIMES.has(mime) || mime.endsWith('+xml') || ACTIVE_RAW_EXTS.has(ext);
   const safeBlob = isActiveMime ? new Blob([rawBlob], { type: 'text/plain; charset=utf-8' }) : rawBlob;
   const url = createTrackedObjectUrl(safeBlob, 60_000);
   window.open(url, '_blank', 'noopener,noreferrer');
  } catch (err) {
   notify((err as Error).message || 'Failed to open raw file', 'bad');
  } finally {
   setRawActionBusy(false);
  }
 };

 const handleDownload = async () => {
  if (rawActionBusy) return;
  setRawActionBusy(true);
  try {
   const rawBlob = await fetchRawBlob();
   const url = createTrackedObjectUrl(rawBlob, 5_000);
   const anchor = document.createElement('a');
   anchor.href = url;
   anchor.download = filename || 'download';
   document.body.appendChild(anchor);
   anchor.click();
   anchor.remove();
  } catch (err) {
   notify((err as Error).message || 'Download failed', 'bad');
  } finally {
   setRawActionBusy(false);
  }
 };

 const handleCopy = async () => {
  if (!blob?.content) return;
  try {
   await navigator.clipboard?.writeText(blob.content);
   setCopied(true);
   if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
   copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
   notify('File content copied to clipboard');
  } catch {}
 };

 const filteredEntries = useMemo(() => {
  if (!filterQuery.trim()) return entries;
  const q = filterQuery.toLowerCase();
  return entries.filter(e => (e.name || '').toLowerCase().includes(q) || (e.path || '').toLowerCase().includes(q));
 }, [entries, filterQuery]);

 return (
  <div className="pw-browser">
   <form className="pw-browser-controls" onSubmit={submit}>
    <label>
     Ref
     {availableBranches.length > 0 ? (
      <select
       aria-label="Repository branch"
       value={inputRef}
       onChange={e => {
        setInputRef(e.target.value);
        setRef(e.target.value);
       }}
      >
       {availableBranches.map(b => (
        <option key={b} value={b}>{b}</option>
       ))}
       {!availableBranches.includes(inputRef) && (
        <option value={inputRef}>{inputRef}</option>
       )}
      </select>
     ) : (
      <input
       aria-label="Repository ref"
       value={inputRef}
       onChange={e => setInputRef(e.target.value)}
       placeholder="main, tag or commit"
      />
     )}
    </label>
    <label className="pw-path-input">
     Path
     <input
      aria-label="Repository path"
      value={inputPath}
      onChange={e => setInputPath(e.target.value)}
      placeholder="Root directory"
     />
    </label>
    <button className="btn btn-sm" type="submit" value="directory">Open folder</button>
    <button className="btn btn-sm" type="submit" value="file" disabled={!inputPath.trim()}>Read file</button>
   </form>

   <nav className="pw-breadcrumbs" aria-label="Repository path">
    <button type="button" onClick={() => navigate('')}>Root</button>
    {directories.map((part, i) => (
     <React.Fragment key={i}>
      <span>/</span>
      <button type="button" onClick={() => navigate(directories.slice(0, i + 1).join('/'))}>{part}</button>
     </React.Fragment>
    ))}
    {location.file && <span>/ {filename}</span>}
    <span className="pw-scope-tag">{ref} · Read only</span>
   </nav>

   {error ? (
    <div className="pw-error">
     <ErrorNote>{error}</ErrorNote>
     <button type="button" className="btn btn-sm" onClick={() => setRevision(n => n + 1)}>Retry</button>
    </div>
   ) : loading ? (
    <p className="pw-empty-inline"><Spinner/> Loading {location.file ? 'file' : 'directory'}…</p>
   ) : location.file ? (
    <div className="pw-file-view">
     <div className="pw-file-bar">
      <div className="pw-file-info">
       <button
        type="button"
        className="btn btn-xs"
        onClick={() => navigate(directories.join('/'), false)}
        title="Back to folder"
       >
        <ArrowLeft size={13}/>
        <span>Back</span>
       </button>
       <EntryIcon type="blob" path={location.path}/>
       <strong>{filename}</strong>
       {blob?.size != null && <span className="pw-file-badge">{formatBytes(blob.size)}</span>}
       {blob?.content && (
        <span className="pw-file-badge">
         {blob.content.split('\n').length} line{blob.content.split('\n').length === 1 ? '' : 's'}
        </span>
       )}
       {lang && <span className="pw-file-badge">{lang}</span>}
       {mediaType && mediaType !== 'code' && (
        <span className="pw-file-badge">{mediaType.toUpperCase()}</span>
       )}
      </div>

      <div className="pw-file-actions">
       {(cat === 'markdown' || location.path.endsWith('.svg')) && (
        <button
         type="button"
         className="btn btn-xs"
         onClick={() => setShowSource(s => !s)}
         title={showSource ? 'Show formatted preview' : 'Show source code'}
        >
         {showSource ? <><Eye size={12}/><span>Preview</span></> : <><Code size={12}/><span>Source</span></>}
        </button>
       )}
       {blob?.content && !blob.isBinary && (
        <button
         type="button"
         className="btn btn-xs"
         onClick={handleCopy}
         title="Copy entire file"
        >
         {copied ? <><Check size={12}/><span>Copied</span></> : <><Copy size={12}/><span>Copy</span></>}
        </button>
       )}
       {blob?.content && !blob.isBinary && (
        <button
         type="button"
         className="btn btn-xs"
         onClick={() => setSelectedLine(s => (s === 1 ? null : 1))}
         title="Start chat on line 1"
        >
         <MessageSquare size={12}/>
         <span>Chat on line</span>
        </button>
       )}
       <button
        type="button"
        className="btn btn-xs"
        disabled={rawActionBusy}
        onClick={() => void handleOpenRaw()}
        title="Open raw content in new tab"
       >
        <ExternalLink size={12}/>
        <span>Raw</span>
       </button>
       <button
        type="button"
        className="btn btn-xs"
        disabled={rawActionBusy}
        onClick={() => void handleDownload()}
        title="Download file"
       >
        <Download size={12}/>
        <span>Download</span>
       </button>
      </div>
     </div>

     {blob?.isTooLarge ? (
      <div className="pw-media-view">
       <p className="pw-empty-inline">This file exceeds the 2 MB preview limit ({formatBytes(blob.size)}).</p>
       <button type="button" className="btn btn-sm btn-primary" disabled={rawActionBusy} onClick={() => void handleDownload()}>
        <Download size={13}/> Download file
       </button>
      </div>
     ) : (mediaType === 'image' && !showSource) || mediaType === 'video' || mediaType === 'audio' || mediaType === 'pdf' ? (
      rawPreviewError ? (
       <div className="pw-error">
        <ErrorNote>{rawPreviewError}</ErrorNote>
       </div>
      ) : rawPreviewLoading || !rawPreviewUrl ? (
       <div className="pw-media-view">
        <p className="pw-empty-inline"><Spinner/> Loading preview…</p>
       </div>
      ) : mediaType === 'image' ? (
       <ImageViewer url={rawPreviewUrl} filename={filename} size={blob?.size}/>
      ) : mediaType === 'video' ? (
       <VideoViewer url={rawPreviewUrl} filename={filename} size={blob?.size}/>
      ) : mediaType === 'audio' ? (
       <AudioViewer url={rawPreviewUrl} filename={filename} size={blob?.size}/>
      ) : (
       <PdfViewer url={rawPreviewUrl} filename={filename}/>
      )
     ) : mediaType === 'markdown' && !showSource ? (
      <div className="pw-preview">
       <Markdown>{blob?.content || '(empty file)'}</Markdown>
      </div>
     ) : blob?.content != null && (!blob.isBinary || showSource) ? (
      <CodeViewer
       code={blob.content}
       path={location.path}
       lang={lang}
       repo={repo}
       selectedLine={selectedLine}
       onSelectLine={setSelectedLine}
       onViewConversation={onViewConversation}
      />
     ) : (
      <div className="pw-media-view">
       <FileText size={32} className="pw-icon-file"/>
       <p className="pw-empty-inline">Binary file — preview unavailable.</p>
       <button type="button" className="btn btn-sm btn-primary" disabled={rawActionBusy} onClick={() => void handleDownload()}>
        <Download size={13}/> Download file
       </button>
      </div>
     )}
    </div>
   ) : (
    <div className="pw-tree">
     <div className="pw-tree-header">
      <span>
       Showing {filteredEntries.length} {filteredEntries.length === 1 ? 'item' : 'items'}
       {filterQuery && ` (filtered from ${entries.length})`}
      </span>
      <input
       className="pw-search"
       placeholder="Filter files in directory…"
       value={filterQuery}
       onChange={e => setFilterQuery(e.target.value)}
      />
     </div>
     {location.path && (
      <button
       type="button"
       className="pw-tree-row"
       onClick={() => navigate(directories.slice(0, -1).join('/'))}
      >
       <span className="pw-tree-icon"><ArrowLeft size={14}/></span>
       <span className="pw-tree-name">.. (Parent directory)</span>
      </button>
     )}
     {filteredEntries.map(entry => (
      <button
       type="button"
       key={entry.path}
       className="pw-tree-row"
       onClick={() => navigate(entry.path, entry.type !== 'tree')}
      >
       <span className="pw-tree-icon">
        <EntryIcon type={entry.type} path={entry.path}/>
       </span>
       <span className="pw-tree-name">{entry.name}</span>
       <small>
        {entry.type === 'tree' ? 'Folder' : entry.type === 'commit' ? 'Submodule' : entry.size == null ? 'File' : formatBytes(entry.size)}
       </small>
      </button>
     ))}
     {!filteredEntries.length && (
      <p className="pw-empty-inline">
       {filterQuery ? `No files match “${filterQuery}”.` : 'No entries returned. This directory may be empty.'}
      </p>
     )}
    </div>
   )}
  </div>
 );
}
