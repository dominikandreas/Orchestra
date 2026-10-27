import React,{useEffect,useRef,useState} from 'react';
type Item=Record<string,any>;
type Props={api:(path:string,method?:string,data?:any)=>Promise<any>;deployments:Item[];repos:Item[];jobs:Item[];admin:boolean;refresh:()=>Promise<void>;openJob:(id:string)=>void};
export function ExternalDeployments({api,deployments,repos,jobs,admin,refresh,openJob}:Props){
 const [selected,select]=useState(''),[detail,setDetail]=useState<Item|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[repo,setRepo]=useState(''),[name,setName]=useState(''),[prompt,setPrompt]=useState(''),[revision,setRevision]=useState(''),[lines,setLines]=useState(100),[revisionPrompt,setRevisionPrompt]=useState(''),[reviewedDigest,setReviewedDigest]=useState<string|null>(null);
 // Polls and post-action refreshes share one generation-checked loader. A response
 // from an old selection (or an older poll) must never replace the reviewed target.
 const reload=useRef<()=>Promise<void>>(async()=>{});
 useEffect(()=>{
  let alive=true,sequence=0;
  setDetail(null);setReviewedDigest(null);setError('');setRevision('');setRevisionPrompt('');
  const update=async()=>{
   const request=++sequence;
   try{const d=await api(`/external-deployments/${selected}`);if(alive&&request===sequence)setDetail(d)}
   catch(e){if(alive&&request===sequence){setDetail(null);setError((e as Error).message)}}
  };
  reload.current=selected?update:async()=>{};
  if(selected)void update();
  const timer=selected?setInterval(update,3000):undefined;
  return()=>{alive=false;clearInterval(timer);reload.current=async()=>{}};
 },[selected,api]);
 useEffect(()=>setReviewedDigest(null),[detail?.connection?.digest]);
 const run=async(fn:()=>Promise<void>)=>{setBusy(true);setError('');try{await fn();await refresh();await reload.current()}catch(e){setError((e as Error).message)}finally{setBusy(false)}};
 const connection=detail?.connection,approved=!!connection&&detail?.approvedDigest===connection.digest;
 const job=jobs.find(j=>j.id===detail?.jobId);
 const operation=(operation:string)=>run(async()=>{await api(`/external-deployments/${selected}/operations`,'POST',{operation,lines,...(operation==='deploy'?{revision}:{})})});
 return <><div className="page-heading"><div><h1>External deployments</h1><p>Describe a connection. Review the agent's code. Link first; deploy only when explicitly requested.</p></div></div>
 {error&&<p role="alert" className="error">{error}</p>}
 {admin&&<details className="panel padded"><summary>Connect an existing deployment with a prompt</summary><form onSubmit={e=>{e.preventDefault();void run(async()=>{const d=await api('/external-deployments','POST',{repoId:repo||repos[0]?.id,name,prompt});select(d.id);setName('');setPrompt('')})}}>
 <label className="field">Managed repository<select required value={repo||repos[0]?.id||''} onChange={e=>setRepo(e.target.value)}>{repos.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
 <label className="field">Deployment name<input required value={name} maxLength={20000} onChange={e=>setName(e.target.value)}/></label>
 <label className="field">Connection instructions<textarea required rows={5} maxLength={20000} value={prompt} onChange={e=>setPrompt(e.target.value)} placeholder="Describe the existing service or platform, location, permissions, read-only inspection and safe update procedure. Do not include secrets."/></label>
 <p className="muted">Creates a tracked agent job, not a deployment or restart. Generated host code cannot run before exact-content administrator approval.</p><button className="primary" disabled={busy||!repos.length}>Ask agent to connect</button></form></details>}
 <div className="section-heading"><h2>Linked deployments</h2></div>
 {!deployments.length&&<p>No external deployments in this project.</p>}
 <div className="panel">{deployments.map(d=><button className="list-row" key={d.id} onClick={()=>select(d.id)} aria-pressed={selected===d.id}><strong>{d.name}</strong><span>{d.status.replaceAll('_',' ')}</span><small>{repos.find(r=>r.id===d.repoId)?.name}</small></button>)}</div>
 {detail?.id===selected&&<section className="panel padded" aria-label="Deployment detail"><h2>{detail.name}</h2><p>Link state: {detail.status}. This is not a live health check.</p>
 {detail.jobId&&<button className="secondary" onClick={()=>openJob(detail.jobId)}>Onboarding job · {job?.status||'View'}</button>}{job?.error&&<p role="alert">{job.error}</p>}
 {connection&&<><h3>Connection version {connection.version}</h3><p>Trusted host JavaScript — review all code, imports, read-only behavior and deployment safety. Approval does not execute it.</p><p>Contract v{connection.contractVersion} · SHA-256 <code>{connection.digest}</code></p><p>Declared checkouts: {connection.checkoutPaths.join(', ')||'None (review remote/staged update safety)'}</p><pre className="terminal">{connection.notes}</pre><pre className="terminal">{connection.content}</pre>
 {admin&&!approved&&<><label className="field"><span><input type="checkbox" checked={reviewedDigest===connection.digest} onChange={e=>setReviewedDigest(e.target.checked?connection.digest:null)}/> I reviewed this exact code and manifest for trusted host execution.</span></label><button className="primary" disabled={busy||reviewedDigest!==connection.digest} onClick={()=>void run(async()=>{await api(`/external-deployments/${selected}/approve`,'POST',{digest:connection.digest})})}>Approve exact connection</button></>}
 <p>{approved?'Exact connection approved. Read operations are available.':'Host execution blocked pending approval.'}</p></>}
 <h3>Read-only operations</h3><label className="field">Log lines (1–500)<input type="number" min={1} max={500} value={lines} onChange={e=>setLines(Number(e.target.value))}/></label><div className="button-group">{['status','logs','inspect'].map(op=><button className="secondary" key={op} disabled={busy||!approved} onClick={()=>void operation(op)}>{op==='inspect'?'Inspect':op==='logs'?'Logs':'Status'}</button>)}</div>
 {admin&&<><h3>Deploy repository changes</h3><p>Separate from linking. Runs approved host code and may build/restart the service. Use a full commit SHA present in the managed repository. Local checkout changes are never discarded by the updater.</p><label className="field">Explicit repository commit SHA<input value={revision} pattern="([0-9a-f]{40}|[0-9a-f]{64})" onChange={e=>setRevision(e.target.value)}/></label><button className="primary" disabled={busy||!approved||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)} onClick={()=>void operation('deploy')}>Request deployment</button>
 <h3>Propose revision</h3><form onSubmit={e=>{e.preventDefault();void run(async()=>{const d=await api(`/external-deployments/${selected}/revise`,'POST',{prompt:revisionPrompt});setName('');setRevisionPrompt('');setDetail(d)})}}>
 <label className="field">Instruction<textarea required rows={4} maxLength={20000} value={revisionPrompt} onChange={e=>setRevisionPrompt(e.target.value)} placeholder="Explain the needed update or connection adaptation."/></label>
 <button className="primary" disabled={busy}>Ask agent for revision</button></form></>}
 <h3>Connection history</h3><ul>{(detail.versions||[]).map((v:any)=><li key={v.id}>{v.created} — {v.notes||'Version'} · SHA <code>{v.digest.slice(0,8)}</code></li>)}</ul>
 <h3>Operations log</h3><ul>{(detail.operations||[]).map((o:any)=><li key={o.id}><div><strong>{o.operation}</strong> — {o.status.replaceAll('_',' ')} · {o.created}</div>
 {admin&&o.status==='awaiting_approval'&&<button className="primary" disabled={busy} onClick={()=>void run(async()=>{await api(`/external-operations/${o.id}/approve`,'POST',{digest:o.digest,revision:o.revision})})}>Approve deployment of <code>{o.revision?.slice(0,8)||o.digest.slice(0,8)}</code></button>}
 {o.log&&<pre className="terminal">{o.log}</pre>}</li>)}</ul>
 </section>}</>;
}
