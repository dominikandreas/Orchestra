import React,{useEffect,useState,useCallback} from 'react';
import {api,onInvalidate,type Item} from './lib';
import {useWorkspace,Field,ErrorNote} from './ui';
import {buildModelChoices} from './composer';
export function PipelineDefaults(){
 const {state,catalog,me}=useWorkspace();const [stages,S]=useState<Item>({}),[error,E]=useState('');
 const order=['research','design','implement','test','review','address'];
 const choices=buildModelChoices(state.connections.filter((c:Item)=>c.status==='connected'&&(c.ownerId===me.id||c.shared)),catalog);
 useEffect(()=>{api('/pipeline-stage-defaults').then(x=>S(x.stages)).catch(e=>E(e.message))},[]);
 return <section className="card padded stack-sm"><h3>Pipeline stage models</h3><p className="muted">Per-pipeline stage override → these defaults → pipeline model → repository model. Tests run the repository command, then the test-stage agent assesses evidence and chooses the follow-up. An unavailable explicit model blocks the stage.</p><ErrorNote>{error}</ErrorNote>{order.map(stage=><Field label={stage} key={stage}><select value={stages[stage]?.connectionId?JSON.stringify([stages[stage].connectionId,stages[stage].model]):''} onChange={e=>{const v=e.target.value?JSON.parse(e.target.value):[];S({...stages,[stage]:{connectionId:v[0]||null,model:v[1]||null}})}}><option value="">Inherit pipeline / repository</option>{stages[stage]?.connectionId&&!choices.some(c=>c.connectionId===stages[stage].connectionId&&c.model===stages[stage].model)&&<option value={JSON.stringify([stages[stage].connectionId,stages[stage].model])}>Unavailable: {stages[stage].model}</option>}{choices.map(c=><option key={c.value} value={JSON.stringify([c.connectionId,c.model])}>{c.label} · {c.hint}</option>)}</select></Field>)}<button className="btn" onClick={async()=>{try{const x=await api('/pipeline-stage-defaults','PUT',{stages});S(x.stages);E('')}catch(e){E((e as Error).message)}}}>Save stage defaults</button></section>;
}
export function SelfReleaseStatus(){
 const [automation,A]=useState<Item>({settings:{},runs:[]});
 const [data,D]=useState<Item>({deployments:[]}),[error,E]=useState('');
 const [logs,setLogs]=useState<Record<string,{loading?:boolean;log?:string;error?:string}>>({});
 const load=useCallback(()=>Promise.all([api('/self?view=summary').then(D),api('/self/automation').then(A)]).catch(e=>E(e.message)),[]);
 const loadReleaseLog=async(id:string)=>{
  setLogs(prev=>prev[id]?.log!==undefined||prev[id]?.loading?prev:{...prev,[id]:{loading:true}});
  try{const res=await api(`/self/releases/${id}/log`);setLogs(prev=>({...prev,[id]:{log:res.log||'',loading:false}}));}
  catch(e){setLogs(prev=>({...prev,[id]:{error:(e as Error).message,loading:false}}));}
 };
 useEffect(()=>{
  void load();
  const off=onInvalidate(['releases','selfAutomation','repos'],()=>void load());
  const t=setInterval(()=>{if(document.visibilityState==='visible')void load();},30000);
  return()=>{off();clearInterval(t);};
 },[load]);
 const action=async(path:string,b:Item={})=>{try{await api(path,'POST',b);await load()}catch(e){E((e as Error).message)}};
 return <section className="card padded stack-sm"><h3>Source and deployment state</h3><label><input type="checkbox" checked={!!automation.settings.enabled} onChange={async e=>{try{await api('/self/automation','PUT',{enabled:e.target.checked});await load()}catch(e){E((e as Error).message)}}}/> After an Orchestra merge, synchronize sources and prepare a release</label><p className="muted">Fast-forward only. Local changes and conflicts block the automation. Builds and health checks run automatically; activation still needs your approval. Existing merges are excluded when first enabled.</p>{automation.runs.map((r:Item)=><details key={r.id}><summary>{r.sha?.slice(0,8)} · {r.status.replaceAll('_',' ')}</summary><p>Change: {r.changeId} · release: {r.releaseId||'not prepared'}</p>{r.error&&<p>{r.error}</p>}{r.status==='blocked'&&<button className="btn" onClick={()=>void action(`/self/automation/${r.id}/retry`)}>Retry after resolving blocker</button>}</details>)}<ErrorNote>{error}</ErrorNote><p>Merging does not deploy. Build the merged SHA, then approve activation explicitly.</p><pre>{JSON.stringify(data.sources,null,2)}</pre>{data.sources?.managed?.sha&&<button className="btn" onClick={()=>void action('/self/build-revision',{sha:data.sources.managed.sha})}>Build and test managed main {data.sources.managed.sha.slice(0,8)}</button>}<p>Currently running: {data.runningSha||'unknown'} · selected release: {data.selection?.sha||'installation'}</p>{data.deployments.map((d:Item)=>{const lazy=logs[d.id];const logText=d.log!==undefined?d.log:lazy?.log;return <article key={d.id}><strong>{d.sha} · {d.status}</strong>{d.status==='ready'&&<button className="btn" onClick={()=>{if(window.confirm('Activate this tested revision and restart Orchestra?'))void action('/self/activate',{id:d.id})}}>Approve activation</button>}<details onToggle={e=>{if((e.currentTarget as HTMLDetailsElement).open&&d.hasLog&&logText===undefined)void loadReleaseLog(d.id);}}><summary>Build evidence and failure output</summary><pre>{d.error||''}{lazy?.loading?'Loading output…':lazy?.error||logText||''}</pre></details></article>;})}<button className="btn" onClick={()=>{if(window.confirm('Roll back to the previous release and restart?'))void action('/self/rollback')}}>Approve rollback</button></section>;
}
