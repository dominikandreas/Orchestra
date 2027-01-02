import React from 'react';
import { useState, useEffect, useMemo } from 'react';
import {
  Plus, Sparkles, Bot, Play, Trash2, FileCode2, Pencil,
  Server, Eye, X, RotateCw, ShieldAlert, Package, Loader2, Github, FileJson
} from 'lucide-react';
import { MCP_PRESET_CATALOG, inspectGitHubMcpServer } from '../../shared/mcp-catalog';
import { api, ago, short, label, cx, onInvalidate, realProjectId, type Item } from '../lib';
import { Status, Empty, PageHeader, Modal, Field, ErrorNote, Tabs, Segmented, useWorkspace, useSubmit } from '../ui';
import { Markdown } from '../markdown';
import { AgentModal, McpServerModal } from './modals';

export function AgentsPage({initialTab,navKey,onStartWithAgent}:{initialTab?:string,navKey?:unknown,onStartWithAgent:(agentId:string)=>void}){
 const {state,project,modal,close,run,notify,go,refresh,canEdit,isAdmin}=useWorkspace();
 const requestedTab=initialTab??(typeof window!=='undefined'?new URLSearchParams(window.location.search).get('tab'):null);
 const routeTab=requestedTab==='skills'||requestedTab==='mcp'||(requestedTab==='plugins'&&isAdmin)?requestedTab:'identities';
 const [tab,setTab]=useState<string>(routeTab);
 // Repeated palette commands can target the same URL after a local tab change.
 useEffect(()=>setTab(routeTab),[routeTab,navKey]);
 const [resourceModal,setResourceModal]=useState(false);
 const defaultResProject=realProjectId(project)||(isAdmin?'':state.projects[0]?.id||'');
 const [resProjectId,setResProjectId]=useState(defaultResProject);
 const openResourceModal=()=>{
  setResProjectId(realProjectId(project)||(isAdmin?'':state.projects[0]?.id||''));
  setResourceModal(true);
 };
 const [resName,setResName]=useState('');
 const [resKind,setResKind]=useState('skill');
 const [resDesc,setResDesc]=useState('');
 const [resContent,setResContent]=useState('');
 const [resActivate,setResActivate]=useState(true);
 const [resFilter,setResFilter]=useState<'all'|'skill'|'prompt'|'extension'>('all');
 const [resQuery,setResQuery]=useState('');
 const [mcpFilter,setMcpFilter]=useState<'all'|'global'|'project'|'chat'|'jobs'>('all');
 const [mcpQuery,setMcpQuery]=useState('');
 const [toolSearchByServer,setToolSearchByServer]=useState<Record<string,string>>({});
 const [previewResource,setPreviewResource]=useState<Item|null>(null);
 const [previewLoading,setPreviewLoading]=useState(false);
 const {busy:resBusy,error:resErr,submit:submitRes}=useSubmit();

 const [plugins,setPlugins]=useState<Item[]>(()=>state.admin?.plugins||[]);
 const [pluginsLoading,setPluginsLoading]=useState(false);
 const [pkgSource,setPkgSource]=useState('');
 const [extName,setExtName]=useState('');
 const [extContent,setExtContent]=useState('');
 const [pluginProposalNotice,setPluginProposalNotice]=useState<string>('');
 const [pluginBusy,setPluginBusy]=useState(false);

 const loadPlugins=async()=>{
  if(!isAdmin)return;
  setPluginsLoading(true);
  try{
   const res=await api('/workspace/plugins');
   if(Array.isArray(res?.plugins))setPlugins(res.plugins);
  }catch{}finally{
   setPluginsLoading(false);
  }
 };

 useEffect(()=>{
  if(!isAdmin)return;
  void loadPlugins();
  return onInvalidate(['adminPlugins','adminActions'],()=>{void loadPlugins();});
 },[isAdmin]);

 const openResourcePreview=async(r:Item)=>{
  setPreviewResource(r);
  if(r.contentTruncated){
   setPreviewLoading(true);
   try{
    const full=await api(`/resources/${encodeURIComponent(r.id)}`);
    setPreviewResource(full);
   }catch{}finally{
    setPreviewLoading(false);
   }
  }
 };

 const proposePluginAction=async(action:Item,reason:string)=>{
  setPluginBusy(true);
  try{
   const created=await api('/workspace/actions','POST',{action,reason});
   await refresh();
   if(created?.status==='awaiting_approval'){
    setPluginProposalNotice(`Approval required: "${reason}". Review and approve in Settings → Approvals.`);
    notify('Action proposed — approve in Settings → Approvals');
   }else{
    notify('Action executed');
   }
   await loadPlugins();
  }catch(e){
   notify((e as Error).message,'bad');
  }finally{
   setPluginBusy(false);
  }
 };

 const filterProject=realProjectId(project);
 const agents=(state.agents||[]).filter((a:Item)=>!filterProject||!a.projectId||a.projectId===filterProject);
 const resources=(state.resources||[]).filter((r:Item)=>!filterProject||!r.projectId||r.projectId===filterProject);
 const filteredResources=useMemo(()=>{
  const q=resQuery.trim().toLowerCase();
  return resources.filter((r:Item)=>{
   if(resFilter!=='all'&&r.kind!==resFilter)return false;
   if(q){
    const hay=`${r.name} ${r.description||''} ${r.content||''}`.toLowerCase();
    if(!hay.includes(q))return false;
   }
   return true;
  });
 },[resources,resFilter,resQuery]);
 const mcpServers=(state.mcpServers||[]).filter((s:Item)=>!filterProject||!s.projectId||s.projectId===filterProject);
 const hasGitHubMcp=useMemo(()=>mcpServers.some((s:Item)=>inspectGitHubMcpServer(s).isGitHub),[mcpServers]);
 const filteredMcpServers=useMemo(()=>{
  const q=mcpQuery.trim().toLowerCase();
  return mcpServers.filter((s:Item)=>{
   if(mcpFilter==='global'&&s.projectId)return false;
   if(mcpFilter==='project'&&!s.projectId)return false;
   const targets:string[]=Array.isArray(s.targets)&&s.targets.length?s.targets:['chat','jobs'];
   if(mcpFilter==='chat'&&!targets.includes('chat'))return false;
   if(mcpFilter==='jobs'&&!targets.includes('jobs'))return false;
   if(q){
    const toolNames=Array.isArray(s.tools)?s.tools.map((t:Item)=>t.name).join(' '):'';
    const hay=`${s.name} ${s.description||''} ${s.command||''} ${s.url||''} ${s.presetId||''} ${toolNames}`.toLowerCase();
    if(!hay.includes(q))return false;
   }
   return true;
  });
 },[mcpServers,mcpFilter,mcpQuery]);
 const updateDisabledTools=(s:Item,nextDisabled:string[])=>{
  void run(()=>api(`/mcp-servers/${s.id}`,'PATCH',{disabledTools:nextDisabled}),`Updated tool access for ${s.name}`);
 };
 const findProjectName=(id?:string)=>id?state.projects.find((p:Item)=>p.id===id)?.name||'Project':'Workspace-wide';

 return (
  <div className="page-body stack-lg">
   <PageHeader
    title="Agents, Skills & Integrations"
    subtitle="Collaborator identities, active skills and prompts loaded into chat turns, MCP servers, and administrator Pi extensions & packages."
    actions={
     canEdit&&(
      <div className="toolbar-actions">
       {tab==='identities'&&(
        <button type="button" className="btn btn-primary btn-sm" onClick={()=>modal(<AgentModal onClose={close}/>)}>
         <Plus size={14}/><span>New identity</span>
        </button>
       )}
       {tab==='skills'&&(
        <button type="button" className="btn btn-primary btn-sm" onClick={openResourceModal}>
         <Plus size={14}/><span>New skill / prompt</span>
        </button>
       )}
       {tab==='mcp'&&isAdmin&&(
        <>
         <button type="button" className="btn btn-sm" onClick={()=>modal(<McpServerModal initialPresetId="github" onClose={close}/>)}>
          <Github size={14}/><span>Connect GitHub</span>
         </button>
         <button type="button" className="btn btn-sm" onClick={()=>modal(<McpServerModal initialImportJson onClose={close}/>)}>
          <FileJson size={14}/><span>Import JSON</span>
         </button>
         <button type="button" className="btn btn-primary btn-sm" onClick={()=>modal(<McpServerModal onClose={close}/>)}>
          <Plus size={14}/><span>Add MCP server</span>
         </button>
        </>
       )}
      </div>
     )
    }
   >
    <Tabs
     value={tab}
     onChange={setTab}
     tabs={[
      {id:'identities',label:'Agent Identities',count:agents.length},
      {id:'skills',label:'Skills & Prompts',count:resources.length},
      {id:'mcp',label:'MCP Servers',count:mcpServers.length},
      ...(isAdmin?[{id:'plugins',label:'Pi Extensions & Packages',count:plugins.length}]:[])
     ]}
    />
   </PageHeader>

   {tab==='identities'&&(
    <section className="stack-sm">
     <div className="section-bar">
      <h2 className="section-title"><Bot size={14}/><span>Agent Identities ({agents.length})</span></h2>
      {canEdit&&(
       <button type="button" className="btn btn-sm" onClick={()=>modal(<AgentModal onClose={close}/>)}>
        <Plus size={13}/><span>New identity</span>
       </button>
      )}
     </div>
     {agents.length?(
      <div className="card-grid">
       {agents.map((a:Item)=>(
        <article key={a.id} className="card padded agent-card">
         <div className="agent-card-top">
          <div>
           <div className="row-title-line">
            <Bot size={15}/>
            <strong>{a.name}</strong>
            <span className="tag">{a.capabilityProfile||'orchestrator'}</span>
            <span className="tag">{findProjectName(a.projectId)}</span>
           </div>
           {a.description&&<p className="muted" style={{marginTop:4}}>{a.description}</p>}
          </div>
          {canEdit&&(a.projectId||isAdmin)&&(
           <div className="toolbar-actions">
            <button type="button" className="icon-btn" title="Edit agent" onClick={()=>modal(<AgentModal agent={a} onClose={close}/>)}>
             <Pencil size={13}/>
            </button>
            <button
             type="button"
             className="icon-btn"
             title="Delete agent"
             onClick={()=>void run(()=>api(`/agents/${a.id}`,'DELETE'),'Agent deleted')}
            >
             <Trash2 size={13}/>
            </button>
           </div>
          )}
         </div>
         <pre className="code-snippet">{a.instructions}</pre>
         <div className="agent-card-foot">
          <small className="muted">Project-scoped file memory · explicit chat permissions</small>
          {canEdit&&(
           <button type="button" className="btn btn-sm btn-primary" onClick={()=>onStartWithAgent(a.id)}>
            <Play size={12}/><span>Start chat</span>
           </button>
          )}
         </div>
        </article>
       ))}
      </div>
     ):(
      <Empty icon={Bot} title="No custom agents defined">
       Create a named collaborator with stable instructions. The built-in Orchestra identity is always available in chat.
      </Empty>
     )}
    </section>
   )}

   {tab==='skills'&&(
    <section className="stack-md">
     <div className="section-bar" style={{flexWrap:'wrap',gap:8}}>
      <div className="toolbar-actions" style={{flexWrap:'wrap'}}>
       <Segmented
        value={resFilter}
        onChange={v=>setResFilter(v as any)}
        options={[
         {value:'all',label:`All (${resources.length})`},
         {value:'skill',label:'Skills'},
         {value:'prompt',label:'Prompts'},
         {value:'extension',label:'Extensions'}
        ]}
       />
       <input
        className="filter-input"
        aria-label="Filter skills and prompts"
        placeholder="Search skills & prompts…"
        value={resQuery}
        onChange={e=>setResQuery(e.target.value)}
       />
      </div>
      {canEdit&&(
       <button type="button" className="btn btn-primary btn-sm" onClick={openResourceModal}>
        <Plus size={13}/><span>New skill / prompt</span>
       </button>
      )}
     </div>

     {filteredResources.length?(
      <div className="card-grid">
       {filteredResources.map((r:Item)=>(
        <article key={r.id} className="card padded agent-card">
         <div className="agent-card-top">
          <div>
           <div className="row-title-line">
            <FileCode2 size={14}/>
            <strong>{r.name}</strong>
            <span className="tag">{label(r.kind)} · v{r.version}</span>
            <span className="tag">{findProjectName(r.projectId)}</span>
           </div>
           {r.description&&<p className="muted" style={{marginTop:4,fontSize:12}}>{r.description}</p>}
          </div>
          <Status value={r.active?'active':'draft'}/>
         </div>
         <pre className="code-snippet">{r.content.slice(0,260)}{r.contentTruncated?'…':''}</pre>
         <div className="agent-card-foot">
          <div className="toolbar-actions">
           <button type="button" className="btn btn-xs" onClick={()=>void openResourcePreview(r)}>
            <Eye size={11}/><span>Preview</span>
           </button>
          </div>
          {canEdit&&(r.projectId||isAdmin)&&(
           <div className="toolbar-actions">
            {r.active?(
             <button
              type="button"
              className="btn btn-xs"
              onClick={()=>void run(()=>api(`/resources/${r.id}/deactivate`,'POST',{}),'Resource deactivated')}
             >
              Deactivate
             </button>
            ):(
             <button
              type="button"
              className="btn btn-xs btn-primary"
              onClick={()=>void run(()=>api(`/resources/${r.id}/activate`,'POST',{}),'Resource activated')}
             >
              Activate v{r.version}
             </button>
            )}
            <button
             type="button"
             className="icon-btn"
             title="Delete resource"
             aria-label={`Delete ${r.name}`}
             onClick={()=>void run(()=>api(`/resources/${r.id}`,'DELETE'),'Resource deleted')}
            >
             <Trash2 size={13}/>
            </button>
           </div>
          )}
         </div>
        </article>
       ))}
      </div>
     ):(
      <Empty icon={FileCode2} title="No matching skills or prompts">
       Active skills and prompts are injected into persistent chat turns and available in the composer Skills picker.
      </Empty>
     )}
    </section>
   )}

   {tab==='mcp'&&(
    <section className="stack-md">
     <div className="section-bar" style={{flexWrap:'wrap',gap:8}}>
      <div className="toolbar-actions" style={{flexWrap:'wrap'}}>
       <Segmented
        value={mcpFilter}
        onChange={v=>setMcpFilter(v as any)}
        options={[
         {value:'all',label:`All (${mcpServers.length})`},
         {value:'global',label:'Global'},
         {value:'project',label:'Project'},
         {value:'chat',label:'Chat'},
         {value:'jobs',label:'Workers'}
        ]}
       />
       <input
        className="filter-input"
        aria-label="Filter MCP servers"
        placeholder="Search MCP servers…"
        value={mcpQuery}
        onChange={e=>setMcpQuery(e.target.value)}
       />
      </div>
      {isAdmin&&(
       <div className="toolbar-actions" style={{flexWrap:'wrap'}}>
        <button type="button" className="btn btn-sm" onClick={()=>modal(<McpServerModal initialPresetId="github" onClose={close}/>)}>
         <Github size={13}/><span>Connect GitHub</span>
        </button>
        <button type="button" className="btn btn-sm" onClick={()=>modal(<McpServerModal initialImportJson onClose={close}/>)}>
         <FileJson size={13}/><span>Import JSON</span>
        </button>
        <button type="button" className="btn btn-primary btn-sm" onClick={()=>modal(<McpServerModal onClose={close}/>)}>
         <Plus size={13}/><span>Add MCP server</span>
        </button>
       </div>
      )}
     </div>

     {!hasGitHubMcp&&(
      <div className="card padded mcp-hero-card">
       <div className="mcp-hero-main">
        <div className="row-title-line">
         <Github size={18}/>
         <strong>Connect GitHub MCP</strong>
         <span className="tag tag-accent">Recommended</span>
        </div>
        <p className="muted" style={{margin:'6px 0 10px'}}>
         Give chat and worker agents first-class access to repositories, pull requests, issues, Actions, and automatic private HTTPS Git authentication — plus browse GitHub repos directly during project &amp; repo onboarding.
        </p>
        {isAdmin&&(
         <div className="toolbar-actions" style={{flexWrap:'wrap'}}>
          <button type="button" className="btn btn-primary btn-sm" onClick={()=>modal(<McpServerModal initialPresetId="github" onClose={close}/>)}>
           <Github size={13}/><span>Set up GitHub MCP</span>
          </button>
          {MCP_PRESET_CATALOG.filter(p=>p.id!=='github').map(preset=>(
           <button
            key={preset.id}
            type="button"
            className="btn btn-xs"
            title={preset.description}
            onClick={()=>modal(<McpServerModal initialPresetId={preset.id} onClose={close}/>)}
           >
            <span>+ {preset.name}</span>
           </button>
          ))}
         </div>
        )}
       </div>
      </div>
     )}

     {filteredMcpServers.length?(
      <div className="card-grid">
       {filteredMcpServers.map((s:Item)=>{
        const gh=inspectGitHubMcpServer(s);
        const targets:string[]=Array.isArray(s.targets)&&s.targets.length?s.targets:['chat','jobs'];
        const disabledList:string[]=Array.isArray(s.disabledTools)?s.disabledTools:[];
        const allTools:Item[]=Array.isArray(s.tools)?s.tools:[];
        const toolQuery=(toolSearchByServer[s.id]||'').trim().toLowerCase();
        const visibleTools=toolQuery
         ?allTools.filter((t:Item)=>`${t.name} ${t.description||''}`.toLowerCase().includes(toolQuery))
         :allTools;
        const enabledToolCount=allTools.filter((t:Item)=>!disabledList.includes(t.name)).length;
        return (
        <article key={s.id} className="card padded agent-card">
         <div className="agent-card-top">
          <div>
           <div className="row-title-line">
            {gh.isGitHub?<Github size={15}/>:<Server size={15}/>}
            <strong>{s.name}</strong>
            <span className="tag">{s.type}</span>
            <span className="tag">{findProjectName(s.projectId)}</span>
            {gh.isGitHub&&gh.mode&&<span className="tag tag-accent">GitHub · {gh.mode}</span>}
            {gh.isGitHub&&gh.readOnly&&<span className="tag">Read-Only</span>}
            {s.overridesGlobal&&s.projectId&&<span className="tag">Overrides global</span>}
           </div>
           {s.description&&<p className="muted" style={{marginTop:4}}>{s.description}</p>}
          </div>
          {isAdmin&&(
           <div className="toolbar-actions">
            <button
             type="button"
             className="btn btn-xs"
             onClick={()=>void run(()=>api(`/mcp-servers/${s.id}/sync`,'POST',{}),`Refreshed tools for ${s.name}`)}
             title="Test connection and refresh tool list"
            >
             <RotateCw size={11}/><span>Sync</span>
            </button>
            <button
             type="button"
             className={cx('btn btn-xs',s.enabled?'btn-secondary':'btn-primary')}
             onClick={()=>void run(()=>api(`/mcp-servers/${s.id}`,'PATCH',{enabled:!s.enabled}),s.enabled?'Disabled server':'Enabled server')}
            >
             {s.enabled?'Disable':'Enable'}
            </button>
            <button type="button" className="icon-btn" title="Edit server" onClick={()=>modal(<McpServerModal server={s} onClose={close}/>)}>
             <Pencil size={13}/>
            </button>
            <button
             type="button"
             className="icon-btn"
             title="Delete server"
             onClick={()=>void run(()=>api(`/mcp-servers/${s.id}`,'DELETE'),'MCP server removed')}
            >
             <Trash2 size={13}/>
            </button>
           </div>
          )}
         </div>
         <div style={{fontSize:12,margin:'8px 0'}}>
          {!isAdmin?<span className="muted">Administrator-managed connection</span>:s.type==='stdio'?(
           <code>{s.command} {Array.isArray(s.args)?s.args.join(' '):s.args}</code>
          ):(
           <code>{s.url}</code>
          )}
         </div>
         {s.error&&<div className="tone-bad-text" style={{fontSize:12,margin:'4px 0'}}>Connection error: {s.error}</div>}
         <div className="agent-card-foot">
          <div className="agent-badges">
           <span className={cx('tag',s.enabled?'tag-accent':'')}>{s.enabled?'Enabled':'Disabled'}</span>
           {targets.includes('chat')&&<span className="tag">Chat</span>}
           {targets.includes('jobs')&&<span className="tag">Jobs</span>}
           <span className="tag">&ge; {s.minProfile||'orchestrator'}</span>
           {s.toolPrefix&&<span className="tag">prefix: {s.toolPrefix}</span>}
           {!s.projectId&&Array.isArray(s.excludedProjectIds)&&s.excludedProjectIds.length>0&&(
            <span className="tag">Excludes {s.excludedProjectIds.length} project{s.excludedProjectIds.length===1?'':'s'}</span>
           )}
           {gh.isGitHub&&gh.toolsets.length>0&&(
            <span className="tag">{gh.toolsets.length} toolset{gh.toolsets.length===1?'':'s'}</span>
           )}
           {allTools.length>0&&(
            <span className="tag">{enabledToolCount}/{allTools.length} tools</span>
           )}
           {typeof s.lastTest?.latencyMs==='number'&&(
            <span className="tag">{s.lastTest.latencyMs}ms</span>
           )}
           {s.lastTest?.githubIdentity?.ok&&s.lastTest.githubIdentity.login&&(
            <span className="tag tag-accent">@{s.lastTest.githubIdentity.login}</span>
           )}
           {s.lastSynced&&<span className="muted-meta">Synced {ago(s.lastSynced)}</span>}
          </div>
         </div>
         {allTools.length>0&&(
          <details className="mcp-tools-details">
           <summary>Discovered tools ({enabledToolCount}/{allTools.length} enabled)</summary>
           <div className="mcp-tools-controls">
            <input
             type="text"
             className="filter-input"
             aria-label={`Filter tools for ${s.name}`}
             placeholder="Filter tools…"
             value={toolSearchByServer[s.id]||''}
             onChange={e=>setToolSearchByServer(prev=>({...prev,[s.id]:e.target.value}))}
            />
            {isAdmin&&(
             <div className="toolbar-actions">
              <button
               type="button"
               className="btn btn-xs"
               disabled={disabledList.length===0}
               onClick={()=>updateDisabledTools(s,[])}
              >
               Enable all
              </button>
              <button
               type="button"
               className="btn btn-xs"
               disabled={disabledList.length>=allTools.length}
               onClick={()=>updateDisabledTools(s,allTools.map((t:Item)=>t.name))}
              >
               Disable all
              </button>
             </div>
            )}
           </div>
           <div className="mcp-tool-list">
            {visibleTools.map((t:Item)=>{
             const isToolEnabled=!disabledList.includes(t.name);
             return isAdmin?(
              <label key={t.name} className="mcp-tool-item">
               <input
                type="checkbox"
                checked={isToolEnabled}
                onChange={()=>{
                 const next=isToolEnabled
                  ?[...disabledList,t.name]
                  :disabledList.filter(n=>n!==t.name);
                 updateDisabledTools(s,next);
                }}
               />
               <span>
                <strong><code>{t.name}</code></strong>
                {t.description&&<span className="muted"> — {t.description}</span>}
               </span>
              </label>
             ):(
              <div key={t.name} className="mcp-tool-item">
               <strong><code>{t.name}</code></strong>: <span className="muted">{t.description||'No description'}</span>
               {!isToolEnabled&&<span className="tag">Disabled</span>}
              </div>
             );
            })}
           </div>
          </details>
         )}
        </article>
        );
       })}
      </div>
     ):(
      <Empty icon={Server} title={mcpServers.length?'No matching MCP servers':'No MCP servers configured'}>
       {mcpServers.length
        ?'Try clearing the search query or switching the filter tab.'
        :'Connect Model Context Protocol (MCP) servers (e.g. GitHub, Playwright, Linear, PostgreSQL) to provide custom tools to your agents.'}
      </Empty>
     )}
    </section>
   )}

   {tab==='plugins'&&isAdmin&&(
    <section className="stack-md">
     {pluginProposalNotice&&(
      <div className="note note-warn" role="status">
       <span>{pluginProposalNotice}</span>
       <div className="toolbar-actions">
        <button type="button" className="btn btn-xs btn-primary" onClick={()=>go('settings',null,{tab:'approvals'})}>
         <ShieldAlert size={12}/><span>Open Approvals</span>
        </button>
        <button type="button" className="icon-btn" aria-label="Dismiss notice" onClick={()=>setPluginProposalNotice('')}>
         <X size={13}/>
        </button>
       </div>
      </div>
     )}

     <div className="form-grid-2">
      <form
       className="card padded stack-xs"
       onSubmit={e=>{
        e.preventDefault();
        if(!pkgSource.trim())return;
        const src=pkgSource.trim();
        setPkgSource('');
        void proposePluginAction({kind:'plugin_install',source:src},`Install Pi package ${src}`);
       }}
      >
       <h3 className="section-title"><Package size={14}/><span>Install Pi package</span></h3>
       <p className="muted" style={{fontSize:12}}>Install an npm or git Pi package into the admin extension directory (approval required).</p>
       <Field label="Package source">
        <input required placeholder="npm:@scope/pkg or git:https://…" value={pkgSource} onChange={e=>setPkgSource(e.target.value)}/>
       </Field>
       <div>
        <button type="submit" className="btn btn-primary btn-sm" disabled={pluginBusy||!pkgSource.trim()}>
         <Plus size={13}/><span>Propose package install</span>
        </button>
       </div>
      </form>

      <form
       className="card padded stack-xs"
       onSubmit={async e=>{
        e.preventDefault();
        if(!extName.trim()||!extContent.trim())return;
        setPluginBusy(true);
        try{
         await api('/workspace/plugins','POST',{name:extName.trim(),content:extContent});
         setExtName('');
         setExtContent('');
         notify('Extension draft saved — enable via approval below');
         await refresh();
         await loadPlugins();
        }catch(err){
         notify((err as Error).message,'bad');
        }finally{
         setPluginBusy(false);
        }
       }}
      >
       <h3 className="section-title"><Sparkles size={14}/><span>Draft Pi TypeScript extension</span></h3>
       <Field label="Extension name">
        <input required placeholder="custom-provider-extension" value={extName} onChange={e=>setExtName(e.target.value)}/>
       </Field>
       <Field label="TypeScript source">
        <textarea rows={3} required placeholder="export default function(pi) { … }" value={extContent} onChange={e=>setExtContent(e.target.value)}/>
       </Field>
       <div>
        <button type="submit" className="btn btn-sm" disabled={pluginBusy||!extName.trim()||!extContent.trim()}>
         <Plus size={13}/><span>Save extension draft</span>
        </button>
       </div>
      </form>
     </div>

     <div className="section-bar">
      <h2 className="section-title"><Package size={14}/><span>Installed Packages &amp; Extensions ({plugins.length})</span></h2>
      <button type="button" className="btn btn-sm" disabled={pluginsLoading} onClick={()=>void loadPlugins()}>
       <RotateCw size={12} className={pluginsLoading?'spin':''}/><span>Refresh</span>
      </button>
     </div>

     {plugins.length?(
      <div className="card">
       <div className="list-divide">
        {plugins.map((p:Item)=>(
         <div key={p.id} className="row-item-static">
          {p.kind==='package'?<Package size={15}/>:<Sparkles size={15}/>}
          <div className="row-main">
           <div className="row-title-line">
            <strong>{p.name}</strong>
            <span className="tag">{label(p.kind)}</span>
            <Status value={p.status}/>
           </div>
           <small className="muted">
            {p.source||`Digest ${short(p.digest)}`}
            {p.contentLength?` · ${p.contentLength} chars`:''}
           </small>
          </div>
          <div className="toolbar-actions">
           {p.kind==='extension'?(
            <button
             type="button"
             className={cx('btn btn-xs',p.status!=='enabled'&&'btn-primary')}
             disabled={pluginBusy}
             onClick={()=>void proposePluginAction(
              {kind:p.status==='enabled'?'extension_disable':'extension_enable',pluginId:p.id,digest:p.digest},
              `${p.status==='enabled'?'Disable':'Enable'} Pi extension ${p.name}`
             )}
            >
             {p.status==='enabled'?'Propose disable':'Propose enable'}
            </button>
           ):(
            <>
             <button
              type="button"
              className="btn btn-xs"
              disabled={pluginBusy||!p.source}
              onClick={()=>void proposePluginAction({kind:'plugin_update',source:p.source},`Update Pi package ${p.name}`)}
             >
              Update
             </button>
             <button
              type="button"
              className="btn btn-xs"
              disabled={pluginBusy||!p.source}
              onClick={()=>void proposePluginAction({kind:'plugin_remove',source:p.source},`Remove Pi package ${p.name}`)}
             >
              Remove
             </button>
            </>
           )}
          </div>
         </div>
        ))}
       </div>
      </div>
     ):(
      <Empty icon={Package} title="No Pi packages or extensions yet">
       Install a Pi package or draft a TypeScript extension above. Enabling, updating, or removing requires approval in Settings → Approvals.
      </Empty>
     )}
    </section>
   )}

   {previewResource&&(
    <Modal title={`${previewResource.name} · ${label(previewResource.kind)} v${previewResource.version}`} size="lg" onClose={()=>setPreviewResource(null)}>
     {previewLoading?(
      <div className="row-title-line"><Loader2 size={14} className="spin"/><span>Loading full content…</span></div>
     ):previewResource.kind==='extension'?(
      <pre className="code-snippet" style={{maxHeight:420,overflow:'auto'}}>{previewResource.content}</pre>
     ):(
      <div style={{maxHeight:420,overflow:'auto'}}>
       <Markdown>{previewResource.content||''}</Markdown>
      </div>
     )}
    </Modal>
   )}

   {resourceModal&&(
    <Modal
     title="New skill or prompt"
     onClose={()=>setResourceModal(false)}
     footer={
      <>
       <button type="button" className="btn" onClick={()=>setResourceModal(false)}>Cancel</button>
       <button
        type="button"
        className="btn btn-primary"
        disabled={resBusy||!resName.trim()||!resContent.trim()||(!isAdmin&&!resProjectId)}
        onClick={()=>void submitRes(async()=>{
         const created=await api('/resources','POST',{
          projectId:realProjectId(resProjectId)||undefined,
          name:resName.trim(),
          description:resDesc.trim()||undefined,
          kind:resKind,
          content:resContent
         });
         if(resActivate&&created?.id&&(resKind!=='extension'||isAdmin)){
          await api(`/resources/${encodeURIComponent(created.id)}/activate`,'POST',{});
         }
         await refresh();
         setResourceModal(false);
         setResName('');
         setResDesc('');
         setResContent('');
        })}
       >
        {resBusy&&<RotateCw size={13} className="spin"/>}
        <span>{resActivate?'Create & activate':'Save draft'}</span>
       </button>
      </>
     }
    >
     <ErrorNote>{resErr}</ErrorNote>
     <div className="form-grid-2">
      <Field label="Scope">
       <select value={resProjectId} onChange={e=>setResProjectId(e.target.value)}>
        {isAdmin&&<option value="">All projects (workspace-wide)</option>}
        {state.projects.map((p:Item)=><option key={p.id} value={p.id}>{p.name}</option>)}
       </select>
      </Field>
      <Field label="Type">
       <select value={resKind} onChange={e=>setResKind(e.target.value)}>
        <option value="skill">Skill</option>
        <option value="prompt">Prompt</option>
        {isAdmin&&<option value="extension">Pi TypeScript Extension</option>}
       </select>
      </Field>
     </div>
     <Field label="Name">
      <input required value={resName} onChange={e=>setResName(e.target.value)} placeholder="review-checklist"/>
     </Field>
     <Field label="Description (optional)">
      <input value={resDesc} onChange={e=>setResDesc(e.target.value)} placeholder="Short summary shown in skill picker"/>
     </Field>
     <Field label="Content">
      <textarea rows={6} required value={resContent} onChange={e=>setResContent(e.target.value)} placeholder="Markdown instructions or TypeScript source…"/>
     </Field>
     <label style={{display:'inline-flex',alignItems:'center',gap:8,fontSize:13}}>
      <input type="checkbox" checked={resActivate} onChange={e=>setResActivate(e.target.checked)}/>
      <span>Activate immediately after saving</span>
     </label>
    </Modal>
   )}
  </div>
 );
}

