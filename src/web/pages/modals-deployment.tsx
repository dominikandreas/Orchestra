import React, { useState, useEffect } from 'react';
import { Rocket, Check, RotateCw } from 'lucide-react';
import { api, ago, short, lifetimeOptions, realProjectId, namedPreviewTarget, previewSubdomainFieldHint, validatePreviewSubdomain, type Item } from '../lib';
import { Status, Modal, Field, ErrorNote, useWorkspace, useSubmit } from '../ui';
import { ConfigureRepoModal } from './modals-repo';
function PublicAccessField({checked,onChange}:{checked:boolean,onChange:(value:boolean)=>void}){
 return <Field label="Public access" hint="Anyone with the URL can access this deployment without signing in. Direct public URLs require per-deployment origin mode. Fixed-host mode always requires an access link.">
  <input type="checkbox" aria-label="Public access" checked={checked} onChange={event=>onChange(event.target.checked)}/>
 </Field>;
}

export function NewDeploymentModal({defaultRepoId,defaultBranch,onClose}:{defaultRepoId?:string,defaultBranch?:string,onClose:()=>void}){
 const {state,project,refresh,notify,modal,close,isAdmin}=useWorkspace();
 const filterProject=realProjectId(project);
 const readyRepos=state.repos.filter((r:Item)=>r.status==='ready'&&(!filterProject||r.projectId===filterProject));
 const allReady=readyRepos.length?readyRepos:state.repos.filter((r:Item)=>r.status==='ready');
 const [repoId,setRepoId]=useState(defaultRepoId||allReady[0]?.id||'');
 const repo=state.repos.find((r:Item)=>r.id===repoId);
 const [branches,setBranches]=useState<string[]>([]);
 const [branch,setBranch]=useState(defaultBranch||repo?.base||'main');
 const [customName,setCustomName]=useState('');
 const [publicAccess,setPublicAccess]=useState(false);
 const [previewSubdomain,setPreviewSubdomain]=useState('');
 const [lifetimeMinutes,setLifetimeMinutes]=useState<number>(30);
 const [loadingBranches,setLoadingBranches]=useState(false);
 const {busy,error,submit}=useSubmit();
 const subdomainMeta=previewSubdomainFieldHint(previewSubdomain,customName,state.previewOrigin,'create','deployment');

 useEffect(()=>{
  if(!repoId)return;
  setLoadingBranches(true);
  api(`/repos/${repoId}/inspect`).then(insp=>{
   const bList=insp?.branches||[];
   setBranches(bList);
   const r=state.repos.find((x:Item)=>x.id===repoId);
   if(!defaultBranch||repoId!==defaultRepoId){
    setBranch(r?.base||bList[0]||'main');
   }
  }).catch(()=>{
   const r=state.repos.find((x:Item)=>x.id===repoId);
   setBranch(r?.base||'main');
  }).finally(()=>setLoadingBranches(false));
 },[repoId]);

 return (
  <Modal
   title="New deployment"
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!repoId||!repo?.previewCommand}
      onClick={()=>void submit(async()=>{
       const trimmedSubdomain=previewSubdomain.trim();
       let validatedSubdomain:string|undefined;
       if(trimmedSubdomain){
        const check=validatePreviewSubdomain(trimmedSubdomain);
        if(!check.ok)throw Error(check.error);
        if(check.value)validatedSubdomain=check.value;
       }
       await api('/deployments','POST',{
        repoId,
        branch:branch.trim()||undefined,
        customName:customName.trim()||undefined,
        publicAccess,
        ...(validatedSubdomain?{previewSubdomain:validatedSubdomain}:{}),
        lifetimeMinutes
       });
       await refresh();
       notify('Deployment starting');
       onClose();
      })}
     >
      {busy?<RotateCw size={13} className="spin"/>:<Rocket size={13}/>}
      <span>Start deployment</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   {!allReady.length&&<ErrorNote>No ready repositories available. Connect a repository first.</ErrorNote>}
   <Field label="Repository">
    <select value={repoId} onChange={e=>setRepoId(e.target.value)} disabled={!allReady.length}>
     {allReady.map((r:Item)=><option key={r.id} value={r.id}>{r.name}</option>)}
    </select>
   </Field>
   {repo&&!repo.previewCommand&&(
    <div className="note note-warn" style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8,marginBottom:12}}>
     <span>Set a deployment command in repository settings before starting a deployment.</span>
     {isAdmin&&(
      <button type="button" className="btn btn-sm" onClick={()=>modal(<ConfigureRepoModal repo={repo} onClose={close}/>)}>
       Configure repository
      </button>
     )}
    </div>
   )}
   {repo?.previewCommand&&(
    <small className="field-hint" style={{display:'block',marginBottom:12}}>
     Runs <code>{repo.previewCommand}</code> on container port <code>:{repo.port||5173}</code>.
    </small>
   )}
   <Field label="Custom label (optional)" hint="Give this deployment a recognizable name.">
    <input
     value={customName}
     onChange={e=>setCustomName(e.target.value)}
     placeholder={repo?.name?`e.g. ${repo.name}-staging`:'e.g. staging'}
    />
   </Field>
   <Field label="Preview subdomain (optional)" hint={subdomainMeta.hint}>
    <input
     aria-label="Preview subdomain"
     value={previewSubdomain}
     onChange={e=>setPreviewSubdomain(e.target.value)}
     placeholder="e.g. web-preview"
     spellCheck={false}
     autoCapitalize="none"
    />
   </Field>
   <Field label="Branch" hint="Automatically redeploys when this branch receives new commits.">
    {loadingBranches?(
     <div className="muted-meta">Loading branches…</div>
    ):branches.length>0?(
     <select value={branch} onChange={e=>setBranch(e.target.value)}>
      {branches.map(b=><option key={b} value={b}>{b}{b===repo?.base?' (default)':''}</option>)}
     </select>
    ):(
     <input value={branch} onChange={e=>setBranch(e.target.value)} placeholder="main" required/>
    )}
   </Field>
   <PublicAccessField checked={publicAccess} onChange={setPublicAccess}/>
   <Field label="Lifetime / auto-stop" hint="Container is automatically stopped when idle. Choose infinite to keep it running.">
    <select value={lifetimeMinutes} onChange={e=>setLifetimeMinutes(Number(e.target.value))}>
     {lifetimeOptions.map(opt=><option key={opt.value} value={opt.value}>{opt.label}</option>)}
    </select>
   </Field>
  </Modal>
 );
}

export function ConfigureDeploymentModal({deployment,onClose}:{deployment:Item,onClose:()=>void}){
 const {state,refresh,notify}=useWorkspace();
 const repo=state.repos.find((r:Item)=>r.id===deployment.repoId);
 const [customName,setCustomName]=useState(deployment.customName||'');
 const [publicAccess,setPublicAccess]=useState(deployment.publicAccess===true);
 const [previewSubdomain,setPreviewSubdomain]=useState(deployment.previewSubdomain||'');
 const [subdomainDirty,setSubdomainDirty]=useState(false);
 const [branch,setBranch]=useState(deployment.branch||repo?.base||'main');
 const [lifetimeMinutes,setLifetimeMinutes]=useState<number>(deployment.lifetimeMinutes??30);
 const [branches,setBranches]=useState<string[]>([]);
 const [loadingBranches,setLoadingBranches]=useState(false);
 const {busy,error,submit}=useSubmit();
 const subdomainMeta=previewSubdomainFieldHint(previewSubdomain,customName,state.previewOrigin,'edit','deployment');
 const currentTarget=namedPreviewTarget(deployment.previewSubdomain,state.previewOrigin);

 useEffect(()=>{
  if(!deployment.repoId)return;
  setLoadingBranches(true);
  api(`/repos/${deployment.repoId}/inspect`).then(insp=>{
   setBranches(insp?.branches||[]);
  }).catch(()=>{}).finally(()=>setLoadingBranches(false));
 },[deployment.repoId]);

 return (
  <Modal
   title="Configure deployment"
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy}
      onClick={()=>void submit(async()=>{
       let previewSubdomainPatch:string|null|undefined;
       if(subdomainDirty){
        const trimmedSubdomain=previewSubdomain.trim();
        if(!trimmedSubdomain){
         if(deployment.previewSubdomain)previewSubdomainPatch=null;
        }else{
         const check=validatePreviewSubdomain(trimmedSubdomain);
         if(!check.ok)throw Error(check.error);
         if(check.value!==(deployment.previewSubdomain??null))previewSubdomainPatch=check.value;
        }
       }
       await api(`/deployments/${deployment.id}`,'PATCH',{
        customName:customName.trim()||null,
        ...(publicAccess!==(deployment.publicAccess===true)?{publicAccess}:{}),
        ...(previewSubdomainPatch!==undefined?{previewSubdomain:previewSubdomainPatch}:{}),
        branch:branch.trim()||undefined,
        lifetimeMinutes
       });
       await refresh();
       notify('Deployment updated');
       onClose();
      })}
     >
      {busy?<RotateCw size={13} className="spin"/>:<Check size={13}/>}
      <span>Save changes</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   <div className="card padded stack-xs" style={{marginBottom:'1rem'}}>
    <div className="section-bar">
     <strong>{repo?.name||'Deployment'}</strong>
     <Status value={deployment.status}/>
    </div>
    <div className="muted-meta">
     {deployment.port?`Port :${deployment.port} · `:''}
     {deployment.sha?`Commit ${short(deployment.sha)} · `:''}
     Started {ago(deployment.created)}
    </div>
    {currentTarget&&(
     <div className="muted-meta">
      Preview host: <code>{currentTarget.host}</code>
     </div>
    )}
   </div>
   <Field label="Custom label" hint="Optional friendly name for this deployment.">
    <input
     value={customName}
     onChange={e=>setCustomName(e.target.value)}
     placeholder={repo?.name||'Deployment name'}
    />
   </Field>
   <Field label="Preview subdomain (optional)" hint={subdomainMeta.hint}>
    <input
     aria-label="Preview subdomain"
     value={previewSubdomain}
     onChange={e=>{setSubdomainDirty(true);setPreviewSubdomain(e.target.value);}}
     placeholder="e.g. web-preview"
     spellCheck={false}
     autoCapitalize="none"
    />
   </Field>
   <Field label="Tracked branch" hint="Switching branch updates the git worktree and restarts the container.">
    {loadingBranches?(
     <div className="muted-meta">Loading branches…</div>
    ):branches.length>0?(
     <select value={branch} onChange={e=>setBranch(e.target.value)}>
      {branches.map(b=><option key={b} value={b}>{b}{b===repo?.base?' (default)':''}</option>)}
     </select>
    ):(
     <input value={branch} onChange={e=>setBranch(e.target.value)} placeholder="main" required/>
    )}
   </Field>
   <PublicAccessField checked={publicAccess} onChange={setPublicAccess}/>
   <Field label="Lifetime / auto-stop" hint="Container is automatically stopped when idle. Choose infinite to keep it running.">
    <select value={lifetimeMinutes} onChange={e=>setLifetimeMinutes(Number(e.target.value))}>
     {lifetimeOptions.map(opt=><option key={opt.value} value={opt.value}>{opt.label}</option>)}
    </select>
   </Field>
  </Modal>
 );
}

