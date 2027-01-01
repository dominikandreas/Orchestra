import { McpTokensPanel } from './mcp-tokens-panel';
import { ProviderUsagePanel } from '../usage/ProviderUsagePanel';
import React from 'react';
import { useState, useEffect, useMemo, useRef } from 'react';
import {
  Plus, KeyRound, Shield, Check, CheckCircle2, Copy,
  ShieldAlert, Loader2, X, ExternalLink, RotateCw, Trash2
} from 'lucide-react';
import { api, label, onInvalidate, type Item } from '../lib';
import {
  Status, Empty, PageHeader, Modal, Field, ErrorNote, Segmented,
  Tabs, useWorkspace
} from '../ui';
import { SystemSettingsPanel } from '../self-workflow';
import { DeploymentPreviewSettingsPanel } from './deployment-preview-settings';
import { FallbackModelSettingsPanel } from './fallback-model-settings';
import { AdminActionCard } from '../workspace/AdminActionCard';
import { startRestartWatch } from '../workspace/restart-watch';

function ModelCatalogPanel(props:{onProviders:(p:Item[])=>void}){
 const ws=useWorkspace();
 const notify=(ws as Item).notify as ((m:string,k?:string)=>void)|undefined;
 const isAdmin=(ws as Item).isAdmin as boolean;
 const [status,setStatus]=useState<Item|null>(null);
 const [busy,setBusy]=useState(false);
 useEffect(()=>{
  let alive=true;
  api('/model-catalog/status').then(v=>{if(alive)setStatus(v);}).catch(()=>{});
  return ()=>{alive=false;};
 },[]);
 const refreshNow=async(force:boolean)=>{
  setBusy(true);
  try{
   const next=await api('/model-catalog/refresh','POST',{force});
   setStatus(next);
   try{props.onProviders(await api('/providers'));}catch{}
   if(notify)notify(force?'Model catalog refresh requested':'Model catalog refreshed');
  }catch(e){ if(notify)notify((e as Error).message,'bad'); }
  finally{ setBusy(false); }
 };
 if(!status)return null;
 const when=status.lastSuccessAt?new Date(status.lastSuccessAt).toLocaleString():'never';
 return (
  <section className="card padded" aria-label="Model catalog freshness">
   <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8,flexWrap:'wrap'}}> 
    <div>
     <strong>Model catalog</strong>
     <div className="muted-meta" style={{fontSize:12}}>
      Source {status.source||'pi.dev'} {' · '} last success {when}{' · '}{status.modelCount||0} models across {status.providerCount||0} providers
      {status.stale?' · stale':''}{status.refreshing?' · refreshing…':''}{status.offline?' · offline':''}
     </div>
     {status.lastError?<div style={{fontSize:12,color:'var(--danger,#c00)'}}>Last error: {String(status.lastError).slice(0,300)}</div>:null}
    </div>
    {isAdmin&&(
     <div className="toolbar-actions">
      <button type="button" className="btn btn-sm" disabled={busy} onClick={()=>void refreshNow(false)}><RotateCw size={14}/><span>{busy?'Working…':'Refresh'}</span></button>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={()=>void refreshNow(true)} title="Bypass caches and refetch every provider">Force</button>
     </div>
    )}
   </div>
  </section>
 );
}

function ProviderLoginModal({connection,provider,isNew=false,onClose}:{connection:Item,provider?:Item,isNew?:boolean,onClose:()=>void}){
 const {refresh}=useWorkspace();
 const [loginState,setLoginState]=useState<Item>({status:'idle'});
 const [answer,setAnswer]=useState('');
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');

 useEffect(()=>{
  let alive=true;
  const t=setInterval(()=>{
   if(typeof document!=='undefined'&&document.visibilityState!=='visible')return;
   api(`/connections/${connection.id}/login`).then(s=>{
    if(!alive)return;
    setLoginState(s);
    if(s.status==='connected'){
     clearInterval(t);
     void refresh();
    }
   }).catch(()=>{});
  },1000);
  return ()=>{alive=false;clearInterval(t);};
 },[connection.id,refresh]);

 const methods=provider?.methods||[];
 const isAmbient=methods.length===0;

 const dismiss=async()=>{
  if(busy)return;
  setBusy(true);
  try{
   await api(`/connections/${connection.id}/cancel-login`,'POST',{discard:isNew});
   await refresh();
   onClose();
  }catch(e){
   setError((e as Error).message);
  }finally{
   setBusy(false);
  }
 };

 return (
  <Modal title={`Authenticate ${provider?.name||connection.provider}`} onClose={()=>void dismiss()}>
   <ErrorNote>{error||loginState.error}</ErrorNote>
   {(loginState.status==='idle'||loginState.status==='error')&&(
    <div className="stack-sm">
     {isAmbient?(
      <button
       type="button"
       className="btn btn-primary"
       disabled={busy}
       onClick={async()=>{
        setBusy(true);setError('');
        try{
         await api(`/connections/${connection.id}/login`,'POST',{method:'ambient'});
         await refresh();
         onClose();
        }catch(e){
         setError((e as Error).message);
        }finally{
         setBusy(false);
        }
       }}
      >
       <span>Connect with host CLI / ambient credentials</span>
      </button>
     ):(
      methods.map((m:string)=>(
       <button
        key={m}
        type="button"
        className="btn btn-primary"
        disabled={busy}
        onClick={async()=>{
         setBusy(true);setError('');
         try{
          await api(`/connections/${connection.id}/login`,'POST',{method:m});
          setLoginState({status:'pending'});
         }catch(e){
          setError((e as Error).message);
         }finally{
          setBusy(false);
         }
        }}
       >
        {m==='oauth'?<ExternalLink size={14}/>:<KeyRound size={14}/>}
        <span>{m==='oauth'?'Sign in with provider':'Enter API key'}</span>
       </button>
      ))
     )}
    </div>
   )}

   {loginState.events?.map((e:Item,i:number)=>{
    const url=e.url||e.verificationUri||e.verificationUrl;
    return (
     <div key={i} className="card padded stack-xs" style={{marginTop:10}}>
      {e.message&&<p>{e.message}</p>}
      {e.instructions&&<p className="muted">{e.instructions}</p>}
      {e.userCode&&<code>{e.userCode}</code>}
      {url&&/^https?:\/\//.test(url)&&(
       <a className="btn btn-sm btn-primary" href={url} target="_blank" rel="noreferrer">
        <span>Open authorization page</span><ExternalLink size={13}/>
       </a>
      )}
     </div>
    );
   })}

   {loginState.prompt&&(
    <form
     className="stack-sm"
     style={{marginTop:12}}
     onSubmit={async e=>{
      e.preventDefault();
      if(!answer.trim())return;
      await api(`/connections/${connection.id}/answer`,'POST',{answer:answer.trim()});
      setAnswer('');
      setLoginState({...loginState,prompt:null});
     }}
    >
     <Field label={loginState.prompt.message||loginState.prompt.label||'Credential'}>
      {loginState.prompt.options?(
       <select value={answer} onChange={e=>setAnswer(e.target.value)} required>
        <option value="">Select…</option>
        {loginState.prompt.options.map((o:Item)=><option key={o.id||o.value} value={o.id||o.value}>{o.label||o.name||o.id}</option>)}
       </select>
      ):(
       <input
        type={loginState.prompt.type==='secret'?'password':'text'}
        required
        value={answer}
        onChange={e=>setAnswer(e.target.value)}
       />
      )}
     </Field>
     <button type="submit" className="btn btn-primary btn-sm">Continue</button>
    </form>
   )}

   {loginState.status==='pending'&&!loginState.prompt&&(
    <div className="live-activity-bar" style={{marginTop:12}}>
     <RotateCw size={14} className="spin"/><span>Waiting for provider authentication…</span>
    </div>
   )}

   {loginState.status==='connected'&&(
    <div className="stack-sm" style={{marginTop:12}}>
     <div className="tone-ok-text" style={{display:'flex',alignItems:'center',gap:6}}>
      <CheckCircle2 size={16}/><strong>Connected</strong>
     </div>
     <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>Done</button>
    </div>
   )}
  </Modal>
 );
}

type ApprovalCategory = 'pending' | 'all' | 'host' | 'deploy' | 'plugins' | 'docker';

function matchesApprovalCategory(a:Item,cat:ApprovalCategory):boolean{
 const kind=a.action?.kind||a.kind;
 if(cat==='pending')return a.status==='awaiting_approval';
 if(cat==='all')return true;
 if(cat==='host')return kind==='host'||kind==='merge'||kind==='repo_policy';
 if(cat==='deploy')return kind==='deploy'||kind==='rollback';
 if(cat==='plugins')return ['plugin_install','plugin_update','plugin_remove','extension_enable','extension_disable'].includes(kind);
 if(cat==='docker')return kind==='docker_test';
 return true;
}

export function SettingsPage({initialTab,onTriggerReload,reloading}:{initialTab?:string,onTriggerReload:()=>void,reloading:boolean}){
 const {me,state,catalog,modal,close,refresh,notify,run,go,isAdmin}=useWorkspace();
 const resolveTab=(candidate?:string)=>{
  if(candidate==='system'&&isAdmin)return 'system';
  if(candidate==='deployment-previews'&&isAdmin)return 'deployment-previews';
  if(candidate==='fallback-models'&&isAdmin)return 'fallback-models';
  if(candidate==='approvals'&&isAdmin)return 'approvals';
  if(candidate==='mcp'&&me.role!=='viewer')return 'mcp';
  if(candidate==='usage'||candidate==='access'||candidate==='devices'||candidate==='connections')return candidate;
  return null;
 };
 const [tab,setTab]=useState(()=>{
  const fromProp=resolveTab(initialTab);
  if(fromProp)return fromProp;
  try{
   const search=typeof window!=='undefined'?window.location.search:'';
   const t=new URLSearchParams(search).get('tab')||undefined;
   return resolveTab(t)||'connections';
  }catch{}
  return 'connections';
 });
 const [providers,setProviders]=useState<Item[]>(catalog||[]);
 const [access,setAccess]=useState<Item|null>(null);

 const [actions,setActions]=useState<Item[]>(()=>state.admin?.actions||[]);
 const [actionsLoaded,setActionsLoaded]=useState(false);
 const [actionsLoading,setActionsLoading]=useState(false);
 const [approvalCat,setApprovalCat]=useState<ApprovalCategory>('pending');
 const [decidingId,setDecidingId]=useState<string|null>(null);
 const [actionLogs,setActionLogs]=useState<Record<string,{loading?:boolean;log?:string;error?:string}>>({});
 const [restartNotice,setRestartNotice]=useState<string|null>(null);
 const stopRestartRef=useRef<(() => void) | null>(null);

 useEffect(()=>{
  const next=resolveTab(initialTab);
  if(next)setTab(next);
 },[initialTab,isAdmin]);

 useEffect(()=>{
  return ()=>{stopRestartRef.current?.();stopRestartRef.current=null;};
 },[]);

 const loadActions=async()=>{
  if(!isAdmin)return;
  setActionsLoading(true);
  try{
   const res=await api('/workspace/actions');
   if(Array.isArray(res?.actions)){
    setActions(res.actions);
    setActionsLoaded(true);
   }
  }catch{}finally{
   setActionsLoading(false);
  }
 };

 useEffect(()=>{
  api('/providers').then(setProviders).catch(()=>{});
  api('/access').then(setAccess).catch(()=>{});
 },[isAdmin]);

 useEffect(()=>{
  if(!isAdmin)return;
  void loadActions();
  return onInvalidate(['adminActions','releases'],()=>{void loadActions();});
 },[isAdmin]);

 const pendingApprovalsCount=useMemo(()=>{
  if(actionsLoaded){
   return actions.filter((a:Item)=>a.status==='awaiting_approval').length;
  }
  const list=actions.length?actions:(state.admin?.actions||[]);
  if(list.length>0){
   return list.filter((a:Item)=>a.status==='awaiting_approval').length;
  }
  return typeof state.adminPendingCount==='number'?state.adminPendingCount:0;
 },[actionsLoaded,actions,state.admin?.actions,state.adminPendingCount]);

 const filteredApprovals=useMemo(
  ()=>actions.filter((a:Item)=>matchesApprovalCategory(a,approvalCat)),
  [actions,approvalCat]
 );

 const decideApproval=async(actionId:string,decision:'approve'|'reject')=>{
  const target=actions.find((a:Item)=>a.id===actionId);
  const kind=target?.action?.kind||target?.kind;
  const isRestartKind=decision==='approve'&&(kind==='deploy'||kind==='rollback');
  setDecidingId(actionId);
  try{
   const updated=await api(`/workspace/actions/${encodeURIComponent(actionId)}/decision`,'POST',{decision});
   if(updated?.id){
    setActions(prev=>prev.map(a=>a.id===updated.id?{...a,...updated}:a));
    setActionsLoaded(true);
   }
   if(isRestartKind&&updated?.status!=='failed'&&updated?.status!=='rejected'){
    setRestartNotice(
     kind==='deploy'
      ?'Deployment approved — activating release and restarting Orchestra. This page will reload once the service responds.'
      :'Rollback approved — reverting active release and restarting Orchestra. This page will reload once the service responds.'
    );
    stopRestartRef.current?.();
    stopRestartRef.current=startRestartWatch(()=>setRestartNotice(null));
   }
   await Promise.all([loadActions().catch(()=>{}),refresh().catch(()=>{})]);
  }catch(e){
   notify((e as Error).message,'bad');
  }finally{
   setDecidingId(null);
  }
 };

 const deleteApproval=async(actionId:string)=>{
  try{
   await api(`/workspace/actions/${encodeURIComponent(actionId)}`,'DELETE');
   setActions(prev=>prev.filter(a=>a.id!==actionId));
   setActionsLoaded(true);
   await refresh().catch(()=>{});
  }catch(e){
   notify((e as Error).message,'bad');
  }
 };

 const loadApprovalLog=async(actionId:string)=>{
  setActionLogs(prev=>({...prev,[actionId]:{...prev[actionId],loading:true,error:''}}));
  try{
   const res=await api(`/workspace/actions/${encodeURIComponent(actionId)}/log`);
   setActionLogs(prev=>({...prev,[actionId]:{loading:false,log:res?.log||'',error:res?.error||''}}));
  }catch(e){
   setActionLogs(prev=>({...prev,[actionId]:{loading:false,error:(e as Error).message||'Failed to load log'}}));
  }
 };

 const openLogin=(c:Item,isNew=false)=>{
  modal(<ProviderLoginModal connection={c} provider={providers.find(p=>p.id===c.provider)} isNew={isNew} onClose={close}/>);
 };

 const openAddConnection=()=>{
  let name='';
  let provider=providers[0]?.id||'';
  let shared=false;
  let projectId='';
  modal(
   <Modal title="Add model connection" onClose={close}>
    <form
     className="stack-sm"
     onSubmit={async e=>{
      e.preventDefault();
      try{
       const c=await api('/connections','POST',{
        name:name.trim()||provider,
        provider,
        shared,
        projects:shared&&projectId?[projectId]:[]
       });
       await refresh();
       if(c.status==='connected'){
        notify(`${c.name} connected`);
        close();
       }else{
        openLogin(c,true);
       }
      }catch(err){
       notify((err as Error).message,'bad');
      }
     }}
    >
     <Field label="Connection name">
      <input required placeholder="Anthropic / OpenAI / Agy" onChange={e=>{name=e.target.value;}}/>
     </Field>
     <Field label="Provider">
      <select defaultValue={provider} onChange={e=>{provider=e.target.value;}}>
       {providers.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
     </Field>
     {isAdmin&&(
      <>
       <Field label="Share with project">
        <select defaultValue="" onChange={e=>{projectId=e.target.value;shared=Boolean(projectId);}}>
         <option value="">Personal only</option>
         {state.projects.map((p:Item)=><option key={p.id} value={p.id}>Share with {p.name}</option>)}
        </select>
       </Field>
      </>
     )}
     <div className="form-actions">
      <button type="button" className="btn" onClick={close}>Cancel</button>
      <button type="submit" className="btn btn-primary">Continue</button>
     </div>
    </form>
   </Modal>
  );
 };

 const createInvite=async(forSelfDevice=false)=>{
  if(forSelfDevice){
   await run(async()=>{
    const v=await api('/invites','POST',{userId:me.id});
    modal(<InviteLinkModal title="Add device" url={v.url} onClose={close}/>);
   });
   return;
  }
  let role='operator';
  let projectId=state.projects[0]?.id||'';
  modal(
   <Modal title="Invite member" onClose={close}>
    <form
     className="stack-sm"
     onSubmit={async e=>{
      e.preventDefault();
      const v=await api('/invites','POST',{role,projects:projectId?[projectId]:[]});
      modal(<InviteLinkModal title="Invitation link" url={v.url} onClose={close}/>);
     }}
    >
     <Field label="Role">
      <select defaultValue={role} onChange={e=>{role=e.target.value;}}>
       <option value="viewer">Viewer</option>
       <option value="operator">Operator</option>
       <option value="admin">Admin</option>
      </select>
     </Field>
     <Field label="Project access">
      <select defaultValue={projectId} onChange={e=>{projectId=e.target.value;}}>
       <option value="">None</option>
       {state.projects.map((p:Item)=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
     </Field>
     <div className="form-actions">
      <button type="button" className="btn" onClick={close}>Cancel</button>
      <button type="submit" className="btn btn-primary">Generate link</button>
     </div>
    </form>
   </Modal>
  );
 };

 return (
  <div className="page-body stack-md">
   <PageHeader
    title="Settings"
    subtitle="Model connections, workspace members, trusted devices, privileged approvals, and system releases."
   >
    <Tabs
     value={tab}
     onChange={setTab}
     tabs={[
      {id:'connections',label:'Connections',count:state.connections.length},
      {id:'usage',label:'Usage'},
      {id:'access',label:'Members'},
      {id:'devices',label:'Devices'},
      ...(me.role!=='viewer'?[{id:'mcp',label:'Orchestra MCP'}]:[]),
      ...(isAdmin?[
       {id:'approvals',label:'Approvals',count:pendingApprovalsCount},
       {id:'fallback-models',label:'Fallback Models'},
       {id:'deployment-previews',label:'Deployment Previews'},
       {id:'system',label:'System'}
      ]:[])
     ]}
    />
   </PageHeader>

   {tab==='mcp'&&me.role!=='viewer'&&<McpTokensPanel key={me.id}/>}
   {tab==='usage'&&<ProviderUsagePanel/>}
   {tab==='connections'&&(
    <div className="stack-md">
     <div className="section-bar">
      <h2 className="section-title">Configured Connections</h2>
      <button type="button" className="btn btn-primary btn-sm" onClick={openAddConnection}>
       <Plus size={14}/><span>Add connection</span>
      </button>
     </div>
     <section className="card">
      {state.connections.length?(
       <div className="list-divide">
        {state.connections.map((c:Item)=>(
         <div key={c.id} className="row-item-static">
          <KeyRound size={15}/>
          <div className="row-main">
           <strong>{c.name}</strong>
           <small>{c.provider} · {c.shared?'Shared':'Personal'}</small>
          </div>
          <Status value={c.status}/>
          {(isAdmin||c.ownerId===me.id)&&(
           <div className="toolbar-actions">
            <button type="button" className="btn btn-sm" onClick={()=>openLogin(c)}>Authenticate</button>
            <button type="button" className="icon-btn" title="Remove" onClick={()=>void run(()=>api(`/connections/${c.id}`,'DELETE'))}>
             <Trash2 size={14}/>
            </button>
           </div>
          )}
         </div>
        ))}
       </div>
      ):(
       <Empty icon={KeyRound} title="No provider connections">Add a provider connection to run AI sessions.</Empty>
      )}
     </section>

     <div className="section-bar">
      <ModelCatalogPanel onProviders={setProviders}/>
      <h2 className="section-title">Available Providers ({providers.length})</h2>
     </div>
     <div className="card-grid">
      {providers.map((p:Item)=>(
       <details key={p.id} className="card padded">
        <summary style={{cursor:'pointer',display:'flex',alignItems:'center',justifyContent:'space-between',fontWeight:600}}>
         <span>{p.name} <span className="muted-meta">({p.models?.length||0} models)</span></span>
        </summary>
        <div className="stack-xs" style={{marginTop:10,maxHeight:200,overflow:'auto'}}>
         {p.models?.map((m:Item)=>(
          <div key={m.id} style={{display:'flex',justifyContent:'space-between',fontSize:12}}>
           <span>{m.name}</span>
           <code className="muted-meta">{m.id}</code>
          </div>
         ))}
        </div>
       </details>
      ))}
     </div>
    </div>
   )}

   {tab==='access'&&(
    <div className="stack-md">
     <div className="section-bar">
      <h2 className="section-title">Workspace Members</h2>
      {isAdmin&&<button type="button" className="btn btn-primary btn-sm" onClick={()=>void createInvite(false)}><Plus size={14}/><span>Invite member</span></button>}
     </div>
     <section className="card">
      <div className="list-divide">
       {access?.users?.map((u:Item)=>(
        <div key={u.id} className="row-item-static">
         <div className="row-main">
          <strong>{u.name}{u.id===me.id?' (you)':''}</strong>
          <small>{label(u.role)}</small>
         </div>
         <span className="tag">{label(u.role)}</span>
        </div>
       ))}
      </div>
     </section>
    </div>
   )}

   {tab==='devices'&&(
    <div className="stack-md">
     <div className="section-bar">
      <h2 className="section-title">Trusted Devices</h2>
      <button type="button" className="btn btn-primary btn-sm" onClick={()=>void createInvite(true)}><Plus size={14}/><span>Add device</span></button>
     </div>
     <section className="card">
      <div className="list-divide">
       {access?.devices?.map((d:Item)=>(
        <div key={d.id} className="row-item-static">
         <Shield size={15}/>
         <div className="row-main">
          <strong>{d.name}</strong>
          <small>Added {new Date(d.created).toLocaleString()}</small>
         </div>
         <button
          type="button"
          className="btn btn-sm"
          onClick={()=>void run(async()=>{
           await api(`/devices/${d.id}`,'DELETE');
           setAccess(await api('/access'));
          })}
         >
          Revoke
         </button>
        </div>
       ))}
      </div>
     </section>
    </div>
   )}

   {tab==='approvals'&&isAdmin&&(
    <div className="stack-md">
     {restartNotice&&(
      <div className="note note-warn" role="status">
       <span style={{display:'inline-flex',alignItems:'center',gap:8}}>
        <Loader2 size={14} className="spin"/>
        <span>{restartNotice}</span>
       </span>
       <div className="toolbar-actions">
        <button type="button" className="btn btn-xs" onClick={()=>window.location.reload()}>
         <RotateCw size={12}/><span>Reload now</span>
        </button>
        <button
         type="button"
         className="icon-btn"
         aria-label="Dismiss restart notice"
         onClick={()=>{stopRestartRef.current?.();stopRestartRef.current=null;setRestartNotice(null);}}
        >
         <X size={13}/>
        </button>
       </div>
      </div>
     )}

     <div className="section-bar" style={{flexWrap:'wrap',gap:8}}>
      <div>
       <h2 className="section-title"><ShieldAlert size={14}/><span>Approvals Center</span></h2>
       <p className="muted" style={{fontSize:12,margin:'2px 0 0'}}>
        Review and approve privileged host commands, release activations, rollbacks, Pi extensions/packages, and Docker test verifications.
       </p>
      </div>
      <button type="button" className="btn btn-sm" disabled={actionsLoading} onClick={()=>void loadActions()}>
       <RotateCw size={12} className={actionsLoading?'spin':''}/><span>Refresh</span>
      </button>
     </div>

     <Segmented
      value={approvalCat}
      onChange={v=>setApprovalCat(v as ApprovalCategory)}
      options={[
       {value:'pending',label:`Pending (${actions.filter((a:Item)=>a.status==='awaiting_approval').length})`},
       {value:'all',label:`All (${actions.length})`},
       {value:'host',label:'Host'},
       {value:'deploy',label:'Deploys & Rollbacks'},
       {value:'plugins',label:'Extensions & Plugins'},
       {value:'docker',label:'Docker Tests'}
      ]}
     />

     {filteredApprovals.length?(
      <div className="stack-sm">
       {filteredApprovals.map((a:Item)=>(
        <AdminActionCard
         key={a.id}
         action={a}
         variant="list"
         isAdmin={isAdmin}
         busy={actionsLoading}
         deciding={decidingId===a.id}
         actionLog={actionLogs[a.id]}
         onDecide={(id,dec)=>void decideApproval(id,dec)}
         onDelete={id=>void deleteApproval(id)}
         onOpenSession={(sid,pid)=>go('chat',sid,{...(pid?{project:pid}:{})})}
         onLoadLog={id=>void loadApprovalLog(id)}
        />
       ))}
      </div>
     ):(
      <Empty icon={CheckCircle2} title={approvalCat==='pending'?'No pending approvals':'No matching approvals'}>
       Privileged actions proposed in Project Assistant or Agents will appear here for review.
      </Empty>
     )}
    </div>
   )}

   {tab==='fallback-models'&&isAdmin&&<FallbackModelSettingsPanel/>}
   {tab==='deployment-previews'&&isAdmin&&<DeploymentPreviewSettingsPanel/>}

   {tab==='system'&&isAdmin&&(
    <SystemSettingsPanel onTriggerReload={onTriggerReload} reloading={reloading}/>
   )}
  </div>
 );
}

function InviteLinkModal({title,url,onClose}:{title:string,url:string,onClose:()=>void}){
 const [copied,setCopied]=useState(false);
 return (
  <Modal title={title} onClose={onClose}>
   <p className="muted">Single-use invitation link (expires in 24 hours):</p>
   <textarea readOnly rows={3} value={url} style={{marginTop:8}}/>
   <div className="form-actions" style={{marginTop:12}}>
    <button
     type="button"
     className="btn btn-primary"
     onClick={async()=>{
      try{await navigator.clipboard.writeText(url);setCopied(true);}catch{}
     }}
    >
     {copied?<Check size={14}/>:<Copy size={14}/>}
     <span>{copied?'Copied':'Copy link'}</span>
    </button>
   </div>
  </Modal>
 );
}

