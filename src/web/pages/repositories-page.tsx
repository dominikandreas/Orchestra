import React from 'react';
import { useState } from 'react';
import {
  Plus, Sparkles, GitBranch, FolderGit2, Rocket, Settings2,
  RotateCw, Play, Shield, Clock, AlertCircle, Terminal
} from 'lucide-react';
import {
  api, ago, cx, autonomyLabel, repoSourceMeta, thinkingLabel, realProjectId, type Item
} from '../lib';
import { Status, Empty, PageHeader, CopyButton, useWorkspace } from '../ui';
import { NewConsoleModal, NewDeploymentModal, ProjectModal } from './modals';

export function RepositoriesPage({
 onNewRepo,
 onConfigureRepo,
 onStartJob
}:{
 onNewRepo:()=>void,
 onConfigureRepo:(repo:Item)=>void,
 onStartJob:(repoId:string)=>void
}){
 const {state,project,modal,close,refresh,notify,isAdmin,canEdit}=useWorkspace();
 const [syncingId,setSyncingId]=useState<string|null>(null);
 const filterProject=realProjectId(project);
 const repos=state.repos.filter((r:Item)=>!filterProject||r.projectId===filterProject);
 const currentProject=filterProject?state.projects.find((p:Item)=>p.id===filterProject):null;

 const handleSync=async(r:Item)=>{
  if(syncingId)return;
  setSyncingId(r.id);
  try{
   const res=await api(`/repos/${r.id}/sync`,'POST',{});
   await refresh();
   if(Array.isArray(res?.diverged)&&res.diverged.length>0){
    notify(`Synced ${r.name} (diverged: ${res.diverged.join(', ')})`,'bad');
   }else{
    notify(`Synced ${r.name}`);
   }
  }catch(e){
   notify((e as Error).message,'bad');
  }finally{
   setSyncingId(null);
  }
 };

 return (
  <div className="page-body stack-md">
   <PageHeader
    title={currentProject?currentProject.name:'Repositories'}
    subtitle={currentProject?.description||'Connected Git repositories, container environments, and autonomy limits.'}
    actions={
     isAdmin&&(
      <div className="toolbar-actions">
       {currentProject&&(
        <button type="button" className="btn btn-sm" onClick={()=>modal(<ProjectModal project={currentProject} onClose={close}/>)}>
         <Settings2 size={13}/><span>Project settings</span>
        </button>
       )}
       <button type="button" className="btn btn-primary btn-sm" onClick={onNewRepo}>
        <Plus size={14}/><span>Add repository</span>
       </button>
      </div>
     )
    }
   />

   {repos.length?(
    <div className="card-grid">
     {repos.map((r:Item)=>{
      const proj=state.projects.find((p:Item)=>p.id===r.projectId);
      const openCrCount=state.changes.filter((c:Item)=>c.repoId===r.id&&c.status==='open').length;
      const srcMeta=repoSourceMeta(r);
      const diverged=Array.isArray(r.diverged)?r.diverged:[];
      return (
       <article key={r.id} className="card padded repo-card-clean">
        <div className="agent-card-top">
         <div className="row-title-line">
          <FolderGit2 size={16}/>
          <strong>{r.name}</strong>
          {proj&&<span className="tag">{proj.name}</span>}
          {r.self&&<span className="tag tag-accent">Self-repository</span>}
         </div>
         <Status value={r.status}/>
        </div>
        <div className="repo-meta-list">
         <span><GitBranch size={12}/><code>{r.base||'main'}</code> · {openCrCount} open {openCrCount===1?'CR':'CRs'}</span>
         <span className="repo-source-line">
          <span className={cx('tag',srcMeta.tone!=='neutral'&&`tone-${srcMeta.tone}`)}>{srcMeta.label}</span>
          <code className="repo-source-code" title={r.source||''}>{r.source||'Not configured'}</code>
          {r.source&&<CopyButton text={r.source}/>}
         </span>
         <span><Clock size={12}/>Last synced: {r.lastSync?ago(r.lastSync):'Never'}</span>
         {diverged.length>0&&(
          <span className="tag tone-warn"><AlertCircle size={12}/>Diverged: {diverged.join(', ')}</span>
         )}
         <span><Sparkles size={12}/>{r.model||'No default model'}{r.thinkingLevel&&r.thinkingLevel!=='off'?` (${thinkingLabel[r.thinkingLevel]||r.thinkingLevel})`:''}</span>
         <span><Shield size={12}/>Autonomy: {autonomyLabel(r.autonomy)}</span>
        </div>
        {r.error&&<div className="tone-bad-text" style={{fontSize:12}}>{r.error}</div>}
        <div className="agent-card-foot">
         {canEdit&&(
          <button type="button" className="btn btn-sm btn-primary" onClick={()=>onStartJob(r.id)}>
           <Play size={12}/><span>New session</span>
          </button>
         )}
         {isAdmin&&r.status==='ready'&&(
          <button type="button" className="btn btn-sm" disabled={syncingId===r.id} onClick={()=>void handleSync(r)}>
           <RotateCw size={12} className={syncingId===r.id?'spin':''}/><span>{syncingId===r.id?'Syncing…':'Sync'}</span>
          </button>
         )}
         {canEdit&&r.status==='ready'&&(
          <>
           <button type="button" className="btn btn-sm" onClick={()=>modal(<NewDeploymentModal defaultRepoId={r.id} onClose={close}/>)}>
            <Rocket size={12}/><span>Deploy</span>
           </button>
           <button type="button" className="btn btn-sm" onClick={()=>modal(<NewConsoleModal defaultRepoId={r.id} onClose={close}/>)}>
            <Terminal size={12}/><span>Console</span>
           </button>
          </>
         )}
         {isAdmin&&(
          <button type="button" className="btn btn-sm" onClick={()=>onConfigureRepo(r)}>
           <Settings2 size={13}/><span>Configure</span>
          </button>
         )}
        </div>
       </article>
      );
     })}
    </div>
   ):(
    <Empty icon={FolderGit2} title="No repositories in this view">
     {isAdmin&&<button type="button" className="btn btn-primary btn-sm" onClick={onNewRepo}><Plus size={14}/><span>Add repository</span></button>}
    </Empty>
   )}
  </div>
 );
}

/* ============================================================================
 * Settings Page
 * ========================================================================== */

