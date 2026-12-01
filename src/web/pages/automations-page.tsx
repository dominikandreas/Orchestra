import React from 'react';
import { Plus, Zap, Settings2, Bot, Trash2 } from 'lucide-react';
import { api, ago, triggerLabel, kindLabel, autonomyLabel, thinkingLabel, realProjectId, type Item } from '../lib';
import { Dot, Empty, PageHeader, Status, Switch, useWorkspace } from '../ui';
import { WorkflowModal } from './modals';

export function AutomationsPage(){
 const {state,project,modal,close,run,canEdit}=useWorkspace();
 const filterProject=realProjectId(project);
 const workflows=state.workflows.filter((w:Item)=>!filterProject||w.projectId===filterProject);
 const findRepo=(id:string)=>state.repos.find((r:Item)=>r.id===id);
 const findAgent=(id?:string)=>(state.agents||[]).find((a:Item)=>a.id===id);

 return (
  <div className="page-body stack-md">
   <PageHeader
    title="Automations"
    subtitle="Event-driven triggers and scheduled agent runs."
    actions={
     canEdit&&(
      <button type="button" className="btn btn-primary btn-sm" onClick={()=>modal(<WorkflowModal onClose={close}/>)}>
       <Plus size={14}/><span>New automation</span>
      </button>
     )
    }
   />

   <section className="card">
    {workflows.length?(
     <div className="list-divide">
      {workflows.map((w:Item)=>{
       const ag=findAgent(w.agentId);
       return (
        <div key={w.id} className="row-item-static">
         <Zap size={15} className={w.enabled?'tone-live-text':'muted-meta'}/>
         <div className="row-main">
          <div className="row-title-line">
           <strong>{w.name}</strong>
           <span className="tag">{triggerLabel(w.trigger)} → {kindLabel(w.kind)}</span>
           {ag&&<span className="tag tag-accent"><Bot size={10}/>{ag.name}</span>}
           <span className="tag">{autonomyLabel(w.autonomy)}</span>
          </div>
          <small>
           {findRepo(w.repoId)?.name}
           {w.thinkingLevel&&w.thinkingLevel!=='off'?` · Thinking: ${thinkingLabel[w.thinkingLevel]||w.thinkingLevel}`:''}
           {w.trigger==='schedule'?` · Every ${w.intervalMinutes}m · Next ${new Date(w.nextRun).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}`:''}
          </small>
          {w.error&&<div className="tone-bad-text" style={{fontSize:12,marginTop:2}}>{w.error}</div>}
         </div>
         <Status value={w.enabled?'enabled':'paused'}/>
         {canEdit&&(
          <div className="toolbar-actions">
           <Switch
            checked={Boolean(w.enabled)}
            onChange={next=>void run(()=>api(`/workflows/${w.id}`,'PATCH',{enabled:next}))}
           />
           <button type="button" className="icon-btn" title="Configure" onClick={()=>modal(<WorkflowModal workflow={w} onClose={close}/>)}>
            <Settings2 size={14}/>
           </button>
           <button
            type="button"
            className="icon-btn"
            title="Delete"
            onClick={()=>void run(()=>api(`/workflows/${w.id}`,'DELETE'),'Automation deleted')}
           >
            <Trash2 size={14}/>
           </button>
          </div>
         )}
        </div>
       );
      })}
     </div>
    ):(
     <Empty icon={Zap} title="No automations configured">
      Run agents automatically when change requests are opened, tests fail, comments arrive, or on a recurring schedule.
     </Empty>
    )}
   </section>
  </div>
 );
}

