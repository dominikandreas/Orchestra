import React from 'react';
import { useState } from 'react';
import { Plus, GitPullRequest, Search, ArrowRight } from 'lucide-react';
import { ago, realProjectId, type Item } from '../lib';
import { Status, Empty, PageHeader, Segmented, useWorkspace } from '../ui';

export function ChangesPage({onNewSession}:{onNewSession:()=>void}){
 const {state,project,go,canEdit}=useWorkspace();
 const [filter,setFilter]=useState<'open'|'merged'|'closed'|'all'>('open');
 const [query,setQuery]=useState('');
 const filterProject=realProjectId(project);
 const allChanges=state.changes.filter((c:Item)=>!filterProject||c.projectId===filterProject);
 const findRepo=(id:string)=>state.repos.find((r:Item)=>r.id===id);

 const filtered=allChanges
  .filter((c:Item)=>filter==='all'||c.status===filter)
  .filter((c:Item)=>!query.trim()||c.title?.toLowerCase().includes(query.toLowerCase())||c.source?.toLowerCase().includes(query.toLowerCase()))
  .sort((a:Item,b:Item)=>(b.updated||b.created).localeCompare(a.updated||a.created));

 return (
  <div className="page-body stack-md">
   <PageHeader
    title="Change Requests"
    subtitle="Pinned source and target branch diffs, automated checks, and reviews."
    actions={canEdit&&<button type="button" className="btn btn-primary btn-sm" onClick={onNewSession}><Plus size={14}/><span>New change request</span></button>}
   >
    <div className="filter-bar">
     <Segmented
      value={filter}
      onChange={setFilter}
      options={[
       {value:'open',label:`Open (${allChanges.filter((c:Item)=>c.status==='open').length})`},
       {value:'merged',label:`Merged (${allChanges.filter((c:Item)=>c.status==='merged').length})`},
       {value:'closed',label:'Closed'},
       {value:'all',label:'All'}
      ]}
     />
     <div className="search-box">
      <Search size={14}/>
      <input placeholder="Filter change requests…" value={query} onChange={e=>setQuery(e.target.value)}/>
     </div>
    </div>
   </PageHeader>

   <section className="card">
    {filtered.length?(
     <div className="list-divide">
      {filtered.map((c:Item)=>(
       <button key={c.id} type="button" className="row-item" onClick={()=>go('changes',c.id)}>
        <GitPullRequest size={15} className={c.status==='merged'?'tone-ok-text':c.status==='open'?'tone-open-text':'muted-meta'}/>
        <div className="row-main">
         <div className="row-title-line">
          <strong>{c.title}</strong>
          <code className="branch-pill">{c.source} → {c.target}</code>
         </div>
         <small>{findRepo(c.repoId)?.name} · {ago(c.updated||c.created)}</small>
        </div>
        {c.conflict&&<span className="status tone-bad">Conflict</span>}
        <Status value={c.status}/>
        <ArrowRight size={14} className="row-arrow"/>
       </button>
      ))}
     </div>
    ):(
     <Empty icon={GitPullRequest} title="No matching change requests"/>
    )}
   </section>
  </div>
 );
}

