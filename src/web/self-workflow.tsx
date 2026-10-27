import React,{useEffect,useState} from 'react';
import {api,type Item} from './lib';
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
 const [data,D]=useState<Item>({deployments:[]}),[error,E]=useState('');
 const load=()=>api('/self').then(D).catch(e=>E(e.message));useEffect(()=>{void load();const t=setInterval(load,5000);return()=>clearInterval(t)},[]);
 const action=async(path:string,b:Item={})=>{try{await api(path,'POST',b);await load()}catch(e){E((e as Error).message)}};
 return <section className="card padded stack-sm"><h3>Source and deployment state</h3><ErrorNote>{error}</ErrorNote><p>Merging does not deploy. Build the merged SHA, then approve activation explicitly.</p><pre>{JSON.stringify(data.sources,null,2)}</pre><p>Currently running: {data.runningSha||'unknown'} · selected release: {data.selection?.sha||'installation'}</p>{data.deployments.map((d:Item)=><article key={d.id}><strong>{d.sha} · {d.status}</strong>{d.status==='ready'&&<button className="btn" onClick={()=>{if(window.confirm('Activate this tested revision and restart Orchestra?'))void action('/self/activate',{id:d.id})}}>Approve activation</button>}<details><summary>Build evidence and failure output</summary><pre>{d.error||''}{d.log}</pre></details></article>)}<button className="btn" onClick={()=>{if(window.confirm('Roll back to the previous release and restart?'))void action('/self/rollback')}}>Approve rollback</button></section>;
}
