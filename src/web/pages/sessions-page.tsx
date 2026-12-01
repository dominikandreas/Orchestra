import React, { useState } from 'react';
import { Plus, MessageSquare, GitFork, Bot, ArrowRight, Search, Sparkles } from 'lucide-react';
import {
  ago, short, kindLabel, cx, activeStatuses, attentionStatuses, realProjectId, thinkingLabel, type Item
} from '../lib';
import { Status, Dot, Empty, PageHeader, Segmented, useWorkspace } from '../ui';

export function SessionRow({job,repo,agent,onClick}:{job:Item,repo?:Item,agent?:Item,onClick:()=>void}){
 return (
  <button type="button" className="row-item" onClick={onClick}>
   <Dot status={job.status}/>
   <div className="row-main">
    <div className="row-title-line">
     <strong>{job.title}</strong>
     {job.forkedFrom&&<span className="tag"><GitFork size={10}/>Fork</span>}
     {agent&&<span className="tag tag-accent"><Bot size={10}/>{agent.name}</span>}
     {job.archived&&<span className="tag">Archived</span>}
    </div>
    <small>
     {repo?.name||'Repo'} · {kindLabel(job.kind)}
     {job.model?` · ${job.model}`:''}
     {job.thinkingLevel&&job.thinkingLevel!=='off'?` (${thinkingLabel[job.thinkingLevel]||job.thinkingLevel})`:''}
     {' · '}{ago(job.updated||job.created)}
    </small>
   </div>
   <Status value={job.status}/>
   <ArrowRight size={14} className="row-arrow"/>
  </button>
 );
}


export function SessionsPage({initialFilter,onNewSession}:{initialFilter?:string,onNewSession:()=>void}){
 const {state,project,go,canEdit}=useWorkspace();
 const [filter,setFilter]=useState<'all'|'ongoing'|'attention'|'idle'|'completed'|'archived'>((initialFilter as any)||'all');
 const [agentFilter,setAgentFilter]=useState('');
 const [query,setQuery]=useState('');

 const filterProject=realProjectId(project);
 const allJobs=state.jobs.filter((j:Item)=>!filterProject||j.projectId===filterProject);
 const findRepo=(id:string)=>state.repos.find((r:Item)=>r.id===id);
 const findAgent=(id?:string)=>(state.agents||[]).find((a:Item)=>a.id===id);

 const filtered=allJobs
  .filter((j:Item)=>{
   if(filter==='archived')return Boolean(j.archived);
   if(j.archived)return false;
   if(filter==='ongoing')return activeStatuses.includes(j.status);
   if(filter==='attention')return attentionStatuses.includes(j.status);
   if(filter==='idle')return j.status==='idle'||Boolean(j.forkedFrom);
   if(filter==='completed')return j.status==='completed';
   return true;
  })
  .filter((j:Item)=>!agentFilter||j.agentId===agentFilter)
  .filter((j:Item)=>!query.trim()||j.title?.toLowerCase().includes(query.toLowerCase())||j.prompt?.toLowerCase().includes(query.toLowerCase()))
  .sort((a:Item,b:Item)=>(b.updated||b.created).localeCompare(a.updated||a.created));

 return (
  <div className="page-body stack-md">
   <PageHeader
    title="Sessions"
    subtitle="Interactive agent sessions, subagent hierarchies, and branched worktree forks."
    actions={canEdit&&<button type="button" className="btn btn-primary btn-sm" onClick={onNewSession}><Plus size={14}/><span>New session</span></button>}
   >
    <div className="filter-bar">
     <Segmented
      value={filter}
      onChange={setFilter}
      options={[
       {value:'all',label:'All'},
       {value:'ongoing',label:`Ongoing (${allJobs.filter((j:Item)=>!j.archived&&activeStatuses.includes(j.status)).length})`},
       {value:'attention',label:`Attention (${allJobs.filter((j:Item)=>!j.archived&&attentionStatuses.includes(j.status)).length})`},
       {value:'idle',label:'Forks & Idle'},
       {value:'completed',label:'Done'},
       {value:'archived',label:'Archived'}
      ]}
     />
     {(state.agents||[]).length>0&&(
      <select className="filter-select" value={agentFilter} onChange={e=>setAgentFilter(e.target.value)}>
       <option value="">All agents</option>
       {(state.agents||[]).map((a:Item)=><option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
     )}
     <div className="search-box">
      <Search size={14}/>
      <input placeholder="Filter sessions…" value={query} onChange={e=>setQuery(e.target.value)}/>
     </div>
    </div>
   </PageHeader>

   <section className="card">
    {filtered.length?(
     <div className="list-divide">
      {filtered.map((j:Item)=>(
       <SessionRow key={j.id} job={j} repo={findRepo(j.repoId)} agent={findAgent(j.agentId)} onClick={()=>go('sessions',j.id)}/>
      ))}
     </div>
    ):(
     <Empty icon={Sparkles} title="No matching sessions">
      {canEdit&&<button type="button" className="btn btn-primary btn-sm" onClick={onNewSession}><Plus size={14}/><span>Start session</span></button>}
     </Empty>
    )}
   </section>
  </div>
 );
}

