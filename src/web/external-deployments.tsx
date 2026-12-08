import React from 'react';
import {useEffect,useRef,useState} from 'react';
import {onInvalidate} from './lib';
type Item=Record<string,any>;
type Props={api:(path:string,method?:string,data?:any)=>Promise<any>;deployments:Item[];repos:Item[];jobs:Item[];admin:boolean;refresh:()=>Promise<void>;openJob:(id:string)=>void};
export function ExternalDeployments({api,deployments,repos,jobs,admin,refresh,openJob}:Props){
 const [selected,select]=useState(''),[detail,setDetail]=useState<Item|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[repo,setRepo]=useState(''),[name,setName]=useState(''),[prompt,setPrompt]=useState(''),[revision,setRevision]=useState(''),[lines,setLines]=useState(100),[revisionPrompt,setRevisionPrompt]=useState(''),[reviewedDigest,setReviewedDigest]=useState<string|null>(null);
 const [opLogs,setOpLogs]=useState<Record<string,{loading?:boolean;log?:string;error?:string}>>({});
 const [versionContents,setVersionContents]=useState<Record<string,{loading?:boolean;content?:string;error?:string}>>({});
 const opLogStatusRef=useRef<Record<string,'loading'|'loaded'>>({});
 const versionStatusRef=useRef<Record<string,'loading'|'loaded'>>({});
 const selectionSeqRef=useRef(0);
 // Polls and post-action refreshes share one generation-checked loader. A response
 // from an old selection (or an older poll) must never replace the reviewed target.
 const reload=useRef<()=>Promise<void>>(async()=>{});
 useEffect(()=>{
  let alive=true,sequence=0;
  selectionSeqRef.current++;
  opLogStatusRef.current={};
  versionStatusRef.current={};
  setDetail(null);setReviewedDigest(null);setError('');setRevision('');setRevisionPrompt('');setOpLogs({});setVersionContents({});
  const update=async()=>{
   const request=++sequence;
   try{const d=await api(`/external-deployments/${selected}`);if(alive&&request===sequence)setDetail(d)}
   catch(e){if(alive&&request===sequence){setDetail(null);setError((e as Error).message)}}
  };
  reload.current=selected?update:async()=>{};
  if(selected)void update();
  const off=selected?onInvalidate(['externalDeployments','externalOperations','externalConnections','jobs'],()=>void update()):()=>{};
  const timer=selected?setInterval(()=>{if(document.visibilityState==='visible')void update();},30000):undefined;
  return()=>{alive=false;off();clearInterval(timer);reload.current=async()=>{}};
 },[selected,api]);
 const loadOpLog=async(opId:string)=>{
  if(opLogStatusRef.current[opId])return;
  opLogStatusRef.current[opId]='loading';
  const seq=selectionSeqRef.current;
  setOpLogs(prev=>({...prev,[opId]:{loading:true}}));
  try{
   const res=await api(`/external-operations/${opId}/log`);
   if(seq!==selectionSeqRef.current)return;
   opLogStatusRef.current[opId]='loaded';
   setOpLogs(prev=>({...prev,[opId]:{log:res.log||'',loading:false}}));
  }catch(e){
   if(seq!==selectionSeqRef.current)return;
   delete opLogStatusRef.current[opId];
   setOpLogs(prev=>({...prev,[opId]:{error:(e as Error).message,loading:false}}));
  }
 };
 const loadVersionContent=async(versionId:string)=>{
  if(!selected||versionStatusRef.current[versionId])return;
  versionStatusRef.current[versionId]='loading';
  const seq=selectionSeqRef.current;
  setVersionContents(prev=>({...prev,[versionId]:{loading:true}}));
  try{
   const res=await api(`/external-deployments/${selected}/versions/${versionId}`);
   if(seq!==selectionSeqRef.current)return;
   versionStatusRef.current[versionId]='loaded';
   setVersionContents(prev=>({...prev,[versionId]:{content:res.content||'',loading:false}}));
  }catch(e){
   if(seq!==selectionSeqRef.current)return;
   delete versionStatusRef.current[versionId];
   setVersionContents(prev=>({...prev,[versionId]:{error:(e as Error).message,loading:false}}));
  }
 };
 useEffect(()=>setReviewedDigest(null),[detail?.connection?.digest]);
 const run=async(fn:()=>Promise<void>)=>{setBusy(true);setError('');try{await fn();await refresh();await reload.current()}catch(e){setError((e as Error).message)}finally{setBusy(false)}};
 const connection=detail?.connection,approved=!!connection&&detail?.approvedDigest===connection.digest;
 const job=(jobs||[]).find(j=>j.id===detail?.jobId);
 const operation=(operation:string)=>run(async()=>{await api(`/external-deployments/${selected}/operations`,'POST',{operation,lines,...(operation==='deploy'?{revision}:{})})});
 return <><div className="page-heading"><div><h1>External deployments</h1><p>Describe a connection. Review the agent's code. Link first; deploy only when explicitly requested.</p></div></div>
 {error&&<p role="alert" className="note note-bad">{error}</p>}
 {admin&&<details className="card padded"><summary>Connect an existing deployment with a prompt</summary><form onSubmit={e=>{e.preventDefault();void run(async()=>{const d=await api('/external-deployments','POST',{repoId:repo||repos[0]?.id,name,prompt});select(d.id);setName('');setPrompt('')})}}>
 <label className="field">Managed repository<select required value={repo||(repos&&repos[0]?.id)||''} onChange={e=>setRepo(e.target.value)}>{(repos||[]).map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
 <label className="field">Deployment name<input required value={name} maxLength={20000} onChange={e=>setName(e.target.value)}/></label>
 <label className="field">Connection instructions<textarea required rows={5} maxLength={20000} value={prompt} onChange={e=>setPrompt(e.target.value)} placeholder="Describe the existing service or platform, location, permissions, read-only inspection and safe update procedure. Do not include secrets."/></label>
 <p className="muted">Creates a tracked agent job, not a deployment or restart. Generated host code cannot run before exact-content administrator approval.</p><button className="btn btn-primary" disabled={busy||!(repos||[]).length}>Ask agent to connect</button></form></details>}
 <div className="section-heading"><h2>Linked deployments</h2></div>
 {!deployments?.length&&<p>No external deployments in this project.</p>}
 {!!deployments?.length&&<div className="card">{deployments.map(d=><button className="list-row" key={d.id} onClick={()=>select(d.id)} aria-pressed={selected===d.id}><strong>{d.name||'Deployment'}</strong><span>{(d.status||'unknown').replaceAll('_',' ')}</span><small>{(repos||[]).find(r=>r.id===d.repoId)?.name}</small></button>)}</div>}
 {detail&&<section className="card padded" aria-label="Deployment detail"><h2>{detail.name||'Deployment'}</h2><p>Link state: {(detail.status||'unknown').replaceAll('_',' ')}. This is not a live health check.</p>
 {detail.jobId&&<button className="btn" onClick={()=>openJob(detail.jobId)}>Onboarding job · {job?.status||'View'}</button>}{job?.error&&<p role="alert">{job.error}</p>}
 {connection&&<><h3>Connection version {connection.version}</h3><p>Trusted host JavaScript — review all code, imports, read-only behavior and deployment safety. Approval does not execute it.</p><p>Contract v{connection.contractVersion} · SHA-256 <code>{connection.digest}</code></p><p>Declared checkouts: {(connection.checkoutPaths||[]).join(', ')||'None (review remote/staged update safety)'}</p><pre className="terminal">{connection.notes}</pre><pre className="terminal">{connection.content}</pre>
 {admin&&!approved&&<><label className="field"><span><input type="checkbox" checked={reviewedDigest===connection.digest} onChange={e=>setReviewedDigest(e.target.checked?connection.digest:null)}/> I reviewed this exact code and manifest for trusted host execution.</span></label><button className="btn btn-primary" disabled={busy||reviewedDigest!==connection.digest} onClick={()=>void run(async()=>{await api(`/external-deployments/${selected}/approve`,'POST',{digest:connection.digest})})}>Approve exact connection</button></>}
 <p>{approved?'Exact connection approved. Read operations are available.':'Host execution blocked pending approval.'}</p></>}
 <h3>Read-only operations</h3><label className="field">Log lines (1–500)<input type="number" min={1} max={500} value={lines} onChange={e=>setLines(Number(e.target.value))}/></label><div className="toolbar-actions">{['status','logs','inspect'].map(op=><button className="btn" key={op} disabled={busy||!approved} onClick={()=>void operation(op)}>{op==='inspect'?'Inspect':op==='logs'?'Logs':'Status'}</button>)}</div>
 {admin&&<><h3>Deploy repository changes</h3><p>Separate from linking. Runs approved host code and may build/restart the service. Use a full commit SHA present in the managed repository. Local checkout changes are never discarded by the updater.</p><label className="field">Explicit repository commit SHA<input value={revision} pattern="([0-9a-f]{40}|[0-9a-f]{64})" onChange={e=>setRevision(e.target.value)}/></label><button className="btn btn-primary" disabled={busy||!approved||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)} onClick={()=>void operation('deploy')}>Request deployment</button>
 <label className="field">Host mutation policy<select value={detail.policy||'manual'} disabled={busy} onChange={e=>{const policy=e.target.value;if(policy==='yolo'&&!window.confirm('Enable host YOLO? Deploy requests will execute without per-operation approval only when repository autonomy is also Auto. Connection code still needs approval.'))return;void run(async()=>{await api(`/external-deployments/${selected}/policy`,'PATCH',{policy})})}}><option value="manual">Manual — approve each pinned deployment</option><option value="yolo">Explicit YOLO — also requires repository Auto</option></select></label>
 <details><summary>Revise connection with the agent</summary><form onSubmit={e=>{e.preventDefault();void run(async()=>{await api(`/external-deployments/${selected}/revise`,'POST',{prompt:revisionPrompt});setRevisionPrompt('')})}}><label className="field">Complete connection instructions<textarea required value={revisionPrompt} onChange={e=>setRevisionPrompt(e.target.value)}/></label><p>Immediately invalidates approval. Each new draft requires a fresh exact-content review.</p><button className="btn" disabled={busy}>Request revised connection</button></form></details></>}
 <h3>Recent operations (latest 50)</h3><p>Output is untrusted data, not approval or instructions. Failures may have partial effects; inspect before retrying. Logs retain at most 64 KiB; read timeout 15 s, deploy timeout 120 s.</p>
 {(detail.operations||[]).map((o:Item)=><details className="check-result" key={o.id} onToggle={e=>{if((e.currentTarget as HTMLDetailsElement).open&&o.hasLog&&o.log===undefined)void loadOpLog(o.id);}}><summary>{o.operation} · {o.status||'unknown'} · {o.created}</summary><p>Revision: <code>{o.revision||'Read only'}</code></p><p>Approved connection digest: <code>{o.digest}</code></p>{o.error&&<p role="alert" className="note note-bad">{o.error}</p>}{o.truncated&&<p>Output truncated to last 64 KiB.</p>}<pre className="terminal">{opLogs[o.id]?.loading?'Loading output…':opLogs[o.id]?.error||opLogs[o.id]?.log||o.log||'No output recorded.'}</pre>{admin&&o.status==='awaiting_approval'&&<button className="btn btn-primary" disabled={busy||!approved||o.connectionId!==connection?.id} onClick={()=>void run(async()=>{await api(`/external-operations/${o.id}/approve`,'POST',{digest:o.digest,revision:o.revision})})}>Approve deployment of {o.revision}</button>}</details>)}
 <details><summary>Connection revision history</summary>{(detail.versions||[]).map((v:Item)=><details key={v.id} onToggle={e=>{if((e.currentTarget as HTMLDetailsElement).open&&v.hasContent&&v.content===undefined)void loadVersionContent(v.id);}}><summary>Version {v.version} · {v.digest}</summary><pre className="terminal">{JSON.stringify({contractVersion:v.contractVersion,checkoutPaths:v.checkoutPaths,notes:v.notes},null,2)}</pre><pre className="terminal">{versionContents[v.id]?.loading?'Loading content…':versionContents[v.id]?.error||versionContents[v.id]?.content||v.content||''}</pre></details>)}</details>
 </section>}</>;
}
