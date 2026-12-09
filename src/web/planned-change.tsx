import React from 'react';
import {useState} from 'react';
import {Plus} from 'lucide-react';
import {api,autonomyModes,thinkingLevels,thinkingLabel,type Item} from './lib';
import {Field,Modal,ErrorNote,Spinner,useSubmit,useWorkspace} from './ui';
import {buildModelChoices} from './composer';

/** A reviewable change exists before code is written, so planning is not a retroactive stage. */
export function PlannedChangeButton({projectId,repos}:{projectId:string;repos:Item[]}){
 const {state,catalog,me,canEdit,go,refresh}=useWorkspace();
 const [open,setOpen]=useState(false),[repoId,setRepoId]=useState(''),[title,setTitle]=useState(''),[description,setDescription]=useState(''),[model,setModel]=useState(''),[thinking,setThinking]=useState(''),[mode,setMode]=useState(''),[initialStage,setInitialStage]=useState(''),[autonomy,setAutonomy]=useState(''),[target,setTarget]=useState(''),[stackOnto,setStackOnto]=useState(''),[maxStages,setMaxStages]=useState(''),[maxRepairCycles,setMaxRepairCycles]=useState(''),[start,setStart]=useState(true),[error,setError]=useState('');
 const {busy,submit}=useSubmit();
 const ready=repos.filter(r=>r.status==='ready');
 const activeRepoId=repoId||ready[0]?.id||'';
 const activeRepo=ready.find(r=>r.id===activeRepoId);
 const choices=buildModelChoices((state.connections||[]).filter((c:Item)=>c.status==='connected'&&(c.ownerId===me.id||c.shared&&c.projects?.includes(projectId))),catalog);
 const selected=choices.find(c=>c.value===(model||choices[0]?.value));
 const repoChanges=(state.changes||[]).filter((c:Item)=>c.status==='open'&&c.repoId===activeRepoId);
 const parent=repoChanges.find((c:Item)=>c.id===stackOnto);
 if(!canEdit||!ready.length)return null;
 const reset=()=>{setRepoId('');setTitle('');setDescription('');setModel('');setThinking('');setMode('');setInitialStage('');setAutonomy('');setTarget('');setStackOnto('');setMaxStages('');setMaxRepairCycles('');setStart(true);};
 return <><button type="button" className="btn btn-primary btn-sm" onClick={()=>{setError('');setOpen(true);}}><Plus size={13}/>New change</button>{open&&<Modal title="Start a change" onClose={()=>{if(!busy)setOpen(false);}} footer={<><button type="button" className="btn" disabled={busy} onClick={()=>setOpen(false)}>Cancel</button><button type="button" className="btn btn-primary" disabled={busy||!title.trim()} onClick={()=>void submit(async()=>{
  setError('');try{
   const stages=Number(maxStages),repairs=Number(maxRepairCycles);
   if(maxStages.trim()&&(!Number.isInteger(stages)||stages<2||stages>40))throw Error('Max stages must be a whole number from 2 to 40.');
   if(maxRepairCycles.trim()&&(!Number.isInteger(repairs)||repairs<0||repairs>40))throw Error('Max repair cycles must be a whole number from 0 to 40.');
   const change=await api(`/projects/${projectId}/changes`,'POST',{
    repoId:activeRepoId,title:title.trim(),description:description.trim(),
    startPipeline:start&&Boolean(selected),
    ...(thinking?{thinkingLevel:thinking}:{}),
    ...(start&&mode?{mode}:{}),
    ...(start&&initialStage?{initialStage}:{}),
    ...(start&&autonomy?{autonomy}:{}),
    ...(stackOnto?{baseChangeId:stackOnto}:target.trim()?{target:target.trim()}:{}),
    ...(start&&maxStages.trim()?{maxStages:stages}:{}),
    ...(start&&maxRepairCycles.trim()?{maxRepairCycles:repairs}:{}),
    connectionId:selected?.connectionId,model:selected?.model});
   await refresh();setOpen(false);reset();go('changes',change.id);}catch(e){setError((e as Error).message);}
 })}>{busy&&<Spinner/>}Create change</button></>}>
  <div className="stack-md"><p className="muted">Start with the goal, not a patch. This creates a named branch and one shared change conversation before any code is written.</p>
   <p className="muted">Triage: when the root cause file:lines and a small fix scope are already known, describe them and start at Implement; otherwise leave the start stage on Auto.</p><ErrorNote>{error}</ErrorNote>
   <Field label="Repository"><select value={activeRepoId} disabled={busy} onChange={e=>{setRepoId(e.target.value);setStackOnto('');}}>{ready.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></Field>
   <Field label="Title"><input autoFocus value={title} disabled={busy} maxLength={200} onChange={e=>setTitle(e.target.value)} placeholder="What should change?"/></Field>
   <Field label="Goal and acceptance criteria"><textarea rows={5} value={description} disabled={busy} onChange={e=>setDescription(e.target.value)} placeholder="Describe the outcome, constraints, and how we will know it works."/></Field>
   {choices.length?<><Field label="Model"><select value={model||choices[0].value} disabled={busy} onChange={e=>setModel(e.target.value)}>{choices.map(c=><option key={c.value} value={c.value}>{c.label} · {c.hint}</option>)}</select></Field>
   <Field label="Thinking effort"><select value={thinking||activeRepo?.thinkingLevel||'off'} disabled={busy} onChange={e=>setThinking(e.target.value)}>{thinkingLevels.map(t=><option key={t} value={t}>{thinkingLabel[t]||t}</option>)}</select></Field>
   <label className="check-field"><input type="checkbox" checked={start} disabled={busy} onChange={e=>setStart(e.target.checked)}/>Start pipeline on create; omit mode and stage for backend auto</label>
   {start&&<><Field label="Auto-continue mode"><select value={mode} disabled={busy} onChange={e=>setMode(e.target.value)}><option value="">Auto (backend default)</option><option value="fixed">Fixed: design → implement → review → test</option><option value="adaptive">Adaptive: each stage picks the follow-up</option></select></Field>
   <Field label="Start stage"><select value={initialStage} disabled={busy} onChange={e=>setInitialStage(e.target.value)}><option value="">Auto (backend default)</option><option value="research">Research</option><option value="design">Design</option><option value="implement">Implement (root cause known, small scope)</option></select></Field>
   <Field label="Autonomy"><select value={autonomy} disabled={busy} onChange={e=>setAutonomy(e.target.value)}><option value="">Repository default</option>{autonomyModes.map(m=><option key={m.value} value={m.value}>{m.label} — {m.description}</option>)}</select></Field>
   <Field label="Max stages (2–40)"><input value={maxStages} disabled={busy} inputMode="numeric" placeholder="16" onChange={e=>setMaxStages(e.target.value)}/></Field>
   <Field label="Max repair cycles (0–40)"><input value={maxRepairCycles} disabled={busy} inputMode="numeric" placeholder="3" onChange={e=>setMaxRepairCycles(e.target.value)}/></Field></>}
   <Field label="Stack onto open change"><select value={stackOnto} disabled={busy} onChange={e=>setStackOnto(e.target.value)}><option value="">None — target {activeRepo?.base||'main'}</option>{repoChanges.map((c:Item)=><option key={c.id} value={c.id}>{c.title} ({c.source})</option>)}</select></Field>
   {parent?<small className="muted">Stacking: target defaults to the parent source branch {parent.source}.</small>
   :<Field label="Target branch"><input value={target} disabled={busy} onChange={e=>setTarget(e.target.value)} placeholder={activeRepo?.base||'main'}/></Field>}
   </>:<p className="muted">No model provider connected. You can create the change now and start its workflow later.</p>}
   <small className="muted">Repository approvals still apply. The workflow never merges automatically. When an open change already covers the same area, continue it instead of opening a parallel change.</small>
  </div>
 </Modal>}</>;
}
