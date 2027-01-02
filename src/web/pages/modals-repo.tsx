import React, { useState, useEffect } from 'react';
import { Sparkles, Plus, Trash2, RotateCw } from 'lucide-react';
import { api, ago, autonomyModes, thinkingLevels, thinkingLabel, modelsFor, realProjectId, repoSourceMeta, type Item } from '../lib';
import { Modal, Field, ErrorNote, Switch, Segmented, CopyButton, useWorkspace, useSubmit } from '../ui';
import { describeFallbackMode, type FallbackModelEntry } from '../../shared/fallback-models';
import { FallbackChainEditor, findFallbackDuplicates } from './fallback-model-settings';
import { GuidedProjectModal, ProjectMode } from './modals-project-setup';
import { launchProjectSetup } from '../project-setup-client';
import { GitHubRepoPicker } from './github-repo-picker';
import { McpServerModal } from './mcp-server-modal';
export function NewRepoModal({defaultProjectId,onNewProject,onDone,onClose}:{defaultProjectId?:string,onNewProject:()=>void,onDone:(repo:Item)=>Promise<void>,onClose:()=>void}){
 const {state}=useWorkspace();
 const [tab,setTab]=useState<'create'|'connect'>('create');
 const [projectId,setProjectId]=useState(realProjectId(defaultProjectId)||state.projects[0]?.id||'');
 const [name,setName]=useState('');
 const [source,setSource]=useState('');
 const [customSource,setCustomSource]=useState(false);
 const [base,setBase]=useState('main');
 const [connectGhOpen,setConnectGhOpen]=useState(false);
 const {busy,error,submit}=useSubmit();

 const onNameChange=(val:string)=>{
  setName(val);
  if(!customSource&&tab==='create'){
   const slug=val.trim().toLowerCase().replace(/[^a-z0-9._-]/g,'-');
   setSource(slug?`~/dev/${slug}`:'');
  }
 };

 return (
  <>
  <Modal
   title={tab==='create'?'Create repository':'Connect repository'}
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!projectId||!name.trim()||!source.trim()}
      onClick={()=>void submit(async()=>{
       const r=await api('/repos','POST',{
        projectId,
        name:name.trim(),
        source:source.trim(),
        base:base.trim()||'main',
        createLocal:tab==='create'
       });
       await onDone(r);
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>{tab==='create'?'Create repository':'Import repository'}</span>
     </button>
    </>
   }
  >
   <div style={{marginBottom:12}}>
    <Segmented
     value={tab}
     onChange={next=>{
      setTab(next);
      if(next==='create'&&!customSource){
       const slug=name.trim().toLowerCase().replace(/[^a-z0-9._-]/g,'-');
       setSource(slug?`~/dev/${slug}`:'');
      }else if(next==='connect'&&source.startsWith('~/dev/')){
       setSource('');
       setCustomSource(false);
      }
     }}
     options={[
      {value:'create',label:'Create new local repository'},
      {value:'connect',label:'Connect existing path or URL'}
     ]}
    />
   </div>
   <ErrorNote>{error}</ErrorNote>
   <Field label="Project">
    <div style={{display:'flex',gap:8}}>
     <select style={{flex:1}} value={projectId} onChange={e=>setProjectId(e.target.value)} required>
      {state.projects.map((p:Item)=><option key={p.id} value={p.id}>{p.name}</option>)}
     </select>
     <button type="button" className="btn btn-sm" onClick={onNewProject}><Plus size={13}/><span>New project</span></button>
    </div>
   </Field>
   {tab==='connect'&&(
    <GitHubRepoPicker
     projectId={projectId}
     onSelect={picked=>{
      setSource(picked.url);
      setCustomSource(true);
      setName(picked.name);
      setBase(picked.defaultBranch||'main');
     }}
     onConnectGitHub={()=>setConnectGhOpen(true)}
     disabled={busy}
    />
   )}
   <Field label="Repository name">
    <input required value={name} onChange={e=>onNameChange(e.target.value)} placeholder="my-service"/>
   </Field>
   <Field label={tab==='create'?'Local directory':'Local path or Git URL'}>
    <input
     required
     value={source}
     onChange={e=>{setSource(e.target.value);setCustomSource(true);}}
     placeholder={tab==='create'?'~/dev/my-service':'/path/to/repo or https://...'}
    />
   </Field>
   <Field label="Default branch">
    <input value={base} onChange={e=>setBase(e.target.value)} placeholder="main"/>
   </Field>
  </Modal>
  {connectGhOpen&&(
   <McpServerModal
    initialPresetId="github"
    defaultProjectId={projectId}
    onSaved={()=>setConnectGhOpen(false)}
    onClose={()=>setConnectGhOpen(false)}
   />
  )}
  </>
 );
}

export function ConfigureRepoModal({repo,onboarding=false,onClose}:{repo:Item,onboarding?:boolean,onClose:()=>void}){
 const {state,catalog,refresh,notify,isAdmin}=useWorkspace();
 const [branches,setBranches]=useState<string[]>([repo.base||'main']);
 const [source,setSource]=useState(repo.source||'');
 const [base,setBase]=useState(repo.base||'main');
 const [connectionId,setConnectionId]=useState(repo.connectionId||'');
 const [model,setModel]=useState(repo.model||'');
 const [thinkingLevel,setThinkingLevel]=useState(repo.thinkingLevel||'off');
 const [autonomy,setAutonomy]=useState(repo.autonomy||'prepare');
 const [testCommand,setTestCommand]=useState(repo.testCommand||'');
 const [previewCommand,setPreviewCommand]=useState(repo.previewCommand||'');
 const [port,setPort]=useState(repo.port||5173);
 const [image,setImage]=useState(repo.image||'oven/bun:1.4.5-debian');
 const [requireReview,setRequireReview]=useState(repo.requireReview??true);
 const [fallbackMode,setFallbackMode]=useState<'inherit'|'disabled'|'override'>(()=>describeFallbackMode(repo.fallbackModels));
 const [fallbackEntries,setFallbackEntries]=useState<FallbackModelEntry[]>(()=>Array.isArray(repo.fallbackModels)?repo.fallbackModels:[]);
 const [fallbackDirty,setFallbackDirty]=useState(false);
 const [globalFallbackCount,setGlobalFallbackCount]=useState<number|null>(null);
 const [connectGhOpen,setConnectGhOpen]=useState(false);
 const {busy,error,submit}=useSubmit();

 useEffect(()=>{
  api(`/repos/${repo.id}/inspect`).then(insp=>{
   if(Array.isArray(insp?.branches)&&insp.branches.length)setBranches(insp.branches);
   if(!repo.testCommand&&insp?.suggestions?.testCommand)setTestCommand(insp.suggestions.testCommand);
   if(!repo.previewCommand&&insp?.suggestions?.previewCommand)setPreviewCommand(insp.suggestions.previewCommand);
  }).catch(()=>{});
 },[repo.id]);
 useEffect(()=>{
  if(!isAdmin)return;
  let active=true;
  api('/settings/fallback-models').then((res:any)=>{
   if(active&&Array.isArray(res?.entries))setGlobalFallbackCount(res.entries.length);
  }).catch(()=>{});
  return ()=>{active=false;};
 },[isAdmin]);

 const connected=state.connections.filter((c:Item)=>c.status==='connected');
 const selectedConn=state.connections.find((c:Item)=>c.id===connectionId);
 const modelOptions=modelsFor(selectedConn,catalog);

 return (
  <>
  <Modal
   title={onboarding?`Configure ${repo.name}`:`Repository settings: ${repo.name}`}
   size="lg"
   onClose={onClose}
   footer={
    <>
     {!onboarding&&isAdmin&&!repo.self&&(
      <button
       type="button"
       className="btn btn-danger"
       style={{marginRight:'auto'}}
       onClick={async()=>{
        if(!confirm(`Remove "${repo.name}" from Orchestra? Your source checkout on disk will not be modified.`))return;
        try{
         await api(`/repos/${repo.id}`,'DELETE');
         await refresh();
         notify(`Removed ${repo.name}`);
         onClose();
        }catch(e){
         notify((e as Error).message,'bad');
        }
       }}
      >
       <Trash2 size={13}/><span>Remove</span>
      </button>
     )}
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy}
      onClick={()=>void submit(async()=>{
       const trimmedSource=source.trim();
       const sourceModified=isAdmin&&!repo.self&&trimmedSource!==String(repo.source||'').trim();
       if(sourceModified&&!trimmedSource)throw Error('Repository source cannot be empty');
       let fallbackPatch: { fallbackModels?: FallbackModelEntry[] | null } = {};
       if(isAdmin&&fallbackDirty){
        if(fallbackMode==='inherit'){
         fallbackPatch={fallbackModels:null};
        }else if(fallbackMode==='disabled'){
         fallbackPatch={fallbackModels:[]};
        }else{
         if(fallbackEntries.length===0){
          throw Error('Add at least one fallback model, or select Disable to turn off fallbacks for this repository.');
         }
         if(fallbackEntries.some(e=>!e.connectionId||!e.model)){
          throw Error('Every fallback model entry must select a connection and model.');
         }
         if(findFallbackDuplicates(fallbackEntries).size>0){
          throw Error('Duplicate fallback model entries (same connection and model) are not allowed.');
         }
         fallbackPatch={
          fallbackModels:fallbackEntries.map(e=>({
           connectionId:e.connectionId,
           model:e.model,
           ...(e.thinkingLevel?{thinkingLevel:e.thinkingLevel}:{})
          }))
         };
        }
       }
       await api(`/repos/${repo.id}`,'PATCH',{
        ...(sourceModified?{source:trimmedSource}:{}),
        base,
        connectionId,
        model,
        thinkingLevel,
        autonomy,
        testCommand,
        previewCommand,
        port:Number(port)||5173,
        image,
        requireReview,
        ...fallbackPatch
       });
       await refresh();
       notify(`${repo.name} saved`);
       onClose();
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>Save settings</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   <Field
    label="Repository source"
    hint={
     repo.self
      ?'Orchestra self-repository source is managed automatically.'
      :isAdmin
       ?'Local filesystem path or remote Git URL (verified via git ls-remote when modified).'
       :'Read-only repository origin source.'
    }
   >
    <div style={{display:'flex',gap:8,alignItems:'center'}}>
     <input
      aria-label="Repository source"
      style={{flex:1,fontFamily:'var(--font-mono)',fontSize:12}}
      value={source}
      readOnly={!isAdmin||Boolean(repo.self)}
      onChange={e=>setSource(e.target.value)}
      placeholder="/path/to/repo or https://..."
     />
     {(source||repo.source)&&<CopyButton text={source||repo.source}/>}
    </div>
   </Field>
   {isAdmin&&!repo.self&&(
    <GitHubRepoPicker
     projectId={repo.projectId}
     onSelect={picked=>{
      setSource(picked.url);
      if(picked.defaultBranch)setBase(picked.defaultBranch);
     }}
     onConnectGitHub={()=>setConnectGhOpen(true)}
     disabled={busy}
    />
   )}
   <div className="repo-sync-summary" style={{display:'flex',flexWrap:'wrap',gap:10,alignItems:'center',fontSize:12,color:'var(--text-secondary)',marginBottom:8}}>
    <span>Source type: <strong>{repoSourceMeta(repo).label}</strong></span>
    <span>·</span>
    <span>Last synced: <strong>{repo.lastSync?ago(repo.lastSync):'Never'}</strong></span>
    {Array.isArray(repo.diverged)&&repo.diverged.length>0&&(
     <span className="tag tone-warn">Diverged: {repo.diverged.join(', ')}</span>
    )}
   </div>
   <div className="form-grid-2">
    <Field label="Default branch">
     <select value={base} onChange={e=>setBase(e.target.value)}>
      {branches.map(b=><option key={b} value={b}>{b}</option>)}
     </select>
    </Field>
    <Field label="Maximum autonomy">
     <select value={autonomy} onChange={e=>setAutonomy(e.target.value)}>
      {autonomyModes.map(m=><option key={m.value} value={m.value}>{m.label} — {m.description}</option>)}
     </select>
    </Field>
   </div>
   <div className="form-grid-3">
    <Field label="Default connection">
     <select
      value={connectionId}
      onChange={e=>{
       const next=e.target.value;
       setConnectionId(next);
       const conn=state.connections.find((c:Item)=>c.id===next);
       const opts=modelsFor(conn,catalog);
       setModel(opts[0]?.id||'');
      }}
     >
      <option value="">None</option>
      {connected.map((c:Item)=><option key={c.id} value={c.id}>{c.name}</option>)}
     </select>
    </Field>
    <Field label="Default model">
     <select value={model} onChange={e=>setModel(e.target.value)}>
      <option value="">Choose model</option>
      {modelOptions.map((m:Item)=><option key={m.id} value={m.id}>{m.name||m.id}</option>)}
     </select>
    </Field>
    <Field label="Default thinking effort">
     <select value={thinkingLevel} onChange={e=>setThinkingLevel(e.target.value)}>
      {thinkingLevels.map(v=><option key={v} value={v}>{thinkingLabel[v]} ({v})</option>)}
     </select>
    </Field>
   </div>
   <div className="form-grid-2">
    <Field label="Test command">
     <input value={testCommand} onChange={e=>setTestCommand(e.target.value)} placeholder="bun install --frozen-lockfile && bun run test"/>
    </Field>
    <Field label="Deployment command">
     <input value={previewCommand} onChange={e=>setPreviewCommand(e.target.value)} placeholder="bun install --frozen-lockfile && bun run dev -- --host 0.0.0.0"/>
    </Field>
   </div>
   <div className="form-grid-2">
    <Field label="Container image">
     <input value={image} onChange={e=>setImage(e.target.value)} placeholder="oven/bun:1.4.5-debian"/>
    </Field>
    <Field label="Container port">
     <input type="number" value={port} onChange={e=>setPort(Number(e.target.value))}/>
    </Field>
   </div>
   <Field label="Require approved review before merge" inline>
    <Switch checked={requireReview} onChange={setRequireReview}/>
   </Field>
   {isAdmin&&(
    <Field
     label="Fallback models"
     hint="Automatically continue standard jobs on rate, quota, or token-limit errors. Auto worker-routed jobs are unaffected."
    >
     <div className="stack-sm">
      <Segmented
       value={fallbackMode}
       onChange={next=>{
        setFallbackMode(next as 'inherit'|'disabled'|'override');
        setFallbackDirty(true);
       }}
       options={[
        {value:'inherit',label:'Inherit global'},
        {value:'disabled',label:'Disable'},
        {value:'override',label:'Custom override'}
       ]}
      />
      {fallbackMode==='inherit'&&(
       <small className="muted">
        {globalFallbackCount===null
         ?'Uses the installation-wide fallback model chain.'
         :globalFallbackCount===0
          ?'Global default: no fallback models configured.'
          :`Global default: ${globalFallbackCount} fallback ${globalFallbackCount===1?'model':'models'}.`}
       </small>
      )}
      {fallbackMode==='disabled'&&(
       <small className="muted">Automatic fallback continuation is disabled for this repository.</small>
      )}
      {fallbackMode==='override'&&(
       <div className="stack-xs">
        <FallbackChainEditor
         entries={fallbackEntries}
         onChange={next=>{
          setFallbackEntries(next);
          setFallbackDirty(true);
         }}
         connections={state.connections||[]}
         catalog={catalog||[]}
         disabled={busy}
        />
        {fallbackEntries.length===0&&(
         <small style={{color:'var(--danger,#c00)'}}>
          Add at least one fallback model, or select Disable to turn off fallbacks.
         </small>
        )}
       </div>
      )}
     </div>
    </Field>
   )}
  </Modal>
  {connectGhOpen&&(
   <McpServerModal
    initialPresetId="github"
    defaultProjectId={repo.projectId}
    onSaved={()=>setConnectGhOpen(false)}
    onClose={()=>setConnectGhOpen(false)}
   />
  )}
  </>
 );
}

export function ProjectModal({project:existing,onClose}:{project?:Item,onClose:()=>void}){
 const {isAdmin,state,setProject,refresh,notify,go}=useWorkspace();
 const [guided,setGuided]=useState(!existing);
 const [name,setName]=useState(existing?.name||'');
 const [description,setDescription]=useState(existing?.description||'');
 const {busy,error,submit}=useSubmit();
 const projectRepos=existing?state.repos.filter((r:Item)=>r.projectId===existing.id):[];
 if(guided)return <GuidedProjectModal onClose={onClose} onManual={()=>setGuided(false)}/>;

 return (
  <Modal
   title={existing?`Project settings: ${existing.name}`:'New project'}
   onClose={onClose}
   footer={
    <>
     {existing&&(
      <button
       type="button"
       className="btn btn-danger"
       style={{marginRight:'auto'}}
       disabled={busy||projectRepos.length>0}
       title={projectRepos.length>0?'Remove repositories in this project first':'Delete project'}
       onClick={async()=>{
        if(!confirm(`Delete project "${existing.name}"?`))return;
        try{
         await api(`/projects/${existing.id}`,'DELETE');
         setProject('all');
         await refresh();
         notify(`Deleted project "${existing.name}"`);
         onClose();
        }catch(e){
         notify((e as Error).message,'bad');
        }
       }}
      >
       <Trash2 size={13}/><span>Delete</span>
      </button>
     )}
     {existing&&isAdmin&&<button type="button" className="btn" disabled={busy} onClick={()=>void submit(()=>launchProjectSetup({
      api,projectId:existing.id,stateConnections:state.connections,refresh,
      onOpenSession:(id,project,query)=>{onClose();go('chat',id,{project,...query});}
     }))}><Sparkles size={13}/>Setup assistant</button>}
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!name.trim()}
      onClick={()=>void submit(async()=>{
       if(existing){
        await api(`/projects/${existing.id}`,'PATCH',{name:name.trim(),description:description.trim()});
        await refresh();
        notify('Project updated');
        onClose();
       }else{
        const created=await api('/projects','POST',{name:name.trim(),description:description.trim()});
        await refresh();
        setProject(created.id);
        notify(`Created project "${created.name}"`);
        onClose();
        go('home');
       }
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>{existing?'Save':'Create project'}</span>
     </button>
    </>
   }
  >
   {!existing&&<ProjectMode guided={false} locked={busy} onChange={setGuided}/>}
   <ErrorNote>{error}</ErrorNote>
   <Field label="Project name">
    <input required value={name} onChange={e=>setName(e.target.value)} placeholder="Core Platform"/>
   </Field>
   <Field label="Description">
    <textarea rows={3} value={description} onChange={e=>setDescription(e.target.value)} placeholder="Optional project summary…"/>
   </Field>
   {existing&&projectRepos.length>0&&(
    <small className="field-hint">Contains {projectRepos.length} {projectRepos.length===1?'repository':'repositories'}. Remove them before deleting this project.</small>
   )}
  </Modal>
 );
}

/* ============================================================================
 * Command & Full-Text Search Palette (⌘K)
 * ========================================================================== */

