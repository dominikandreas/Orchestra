import { capabilityProfiles } from '../../shared/capability-profile';
import React, { useState } from 'react';
import { RotateCw } from 'lucide-react';
import { api, autonomyModes, jobKinds, thinkingLevels, thinkingLabel, modelsFor, realProjectId, type Item } from '../lib';
import { Modal, Field, ErrorNote, Segmented, useWorkspace, useSubmit } from '../ui';
import { NewSessionComposer } from '../composer';
export function NewSessionModal({
 defaultRepoId,
 defaultChangeId,
 defaultKind='implement',
 defaultAgentId='',
 defaultTitle='',
 defaultPrompt='',
 onClose
}:{
 defaultRepoId?:string,
 defaultChangeId?:string,
 defaultKind?:string,
 defaultAgentId?:string,
 defaultTitle?:string,
 defaultPrompt?:string,
 onClose:()=>void
}){
 const {go,refresh}=useWorkspace();
 return (
  <Modal title="New session" size="lg" onClose={onClose}>
   <NewSessionComposer
    defaultRepoId={defaultRepoId}
    defaultChangeId={defaultChangeId}
    defaultKind={defaultKind}
    defaultAgentId={defaultAgentId}
    defaultTitle={defaultTitle}
    defaultPrompt={defaultPrompt}
    autoFocus
    onCancel={onClose}
    onCreated={async jobId=>{
     await refresh();
     onClose();
     go('sessions',jobId);
    }}
   />
  </Modal>
 );
}

export function AgentModal({agent,onClose}:{agent?:Item,onClose:()=>void}){
 const {state,catalog,project,refresh,notify,isAdmin}=useWorkspace();
 const [name,setName]=useState(agent?.name||'');
 const [description,setDescription]=useState(agent?.description||'');
 const [instructions,setInstructions]=useState(agent?.instructions||'');
 const [projectId,setProjectId]=useState(agent?agent.projectId||'':(realProjectId(project)||(isAdmin?'':state.projects[0]?.id||'')));
 const [capabilityProfile,setCapabilityProfile]=useState(agent?.capabilityProfile||'orchestrator');
 const [kind,setKind]=useState(agent?.kind||'implement');
 const [connectionId,setConnectionId]=useState(agent?.connectionId||'');
 const [model,setModel]=useState(agent?.model||'');
 const [thinkingLevel,setThinkingLevel]=useState(agent?.thinkingLevel||'off');
 const [autonomy,setAutonomy]=useState(agent?.autonomy||'prepare');
 const defaultTools=agent?.tools||['workspace'];
 const [enableDocker,setEnableDocker]=useState(defaultTools.includes('workspace'));
 const [enableHostTerminal,setEnableHostTerminal]=useState(agent?.kind==='system'||defaultTools.includes('host_terminal'));
 const [enableResources,setEnableResources]=useState(defaultTools.includes('propose_resource'));
 const [enableWorkflows,setEnableWorkflows]=useState(defaultTools.includes('propose_workflow'));
 const [mcpMode,setMcpMode]=useState<'inherit'|'custom'>(Array.isArray(agent?.mcpServers)?'custom':'inherit');
 const [selectedMcp,setSelectedMcp]=useState<string[]>(Array.isArray(agent?.mcpServers)?agent.mcpServers:[]);
 const {busy,error,submit}=useSubmit();

 const connected=state.connections.filter((c:Item)=>c.status==='connected');
 const selectedConn=state.connections.find((c:Item)=>c.id===connectionId);
 const modelOptions=modelsFor(selectedConn,catalog);
 const scopedProjectId=realProjectId(projectId);
 const scopedMcpServers=(state.mcpServers||[]).filter((s:Item)=>{
  if(!scopedProjectId)return true;
  if(!s.projectId)return !(Array.isArray(s.excludedProjectIds)&&s.excludedProjectIds.includes(scopedProjectId));
  return s.projectId===scopedProjectId;
 });

 return (
  <Modal
   title={agent?`Edit agent: ${agent.name}`:'New chat identity'}
   size="lg"
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!name.trim()||!instructions.trim()}
      onClick={()=>void submit(async()=>{
       const tools:string[]=[];
       if(enableDocker)tools.push('workspace');
       if(enableHostTerminal)tools.push('host_terminal');
       if(enableResources)tools.push('propose_resource');
       if(enableWorkflows)tools.push('propose_workflow');
       const payload:Item={
        name:name.trim(),
        description:description.trim(),
        instructions:instructions.trim(),
        projectId:realProjectId(projectId)||undefined,
        kind,
        connectionId:connectionId||undefined,
        model:model||undefined,
        thinkingLevel,
        autonomy,
        tools,
        capabilityProfile,
        mcpServers:mcpMode==='inherit'?(agent?null:undefined):selectedMcp
       };
       if(agent){
        await api(`/agents/${agent.id}`,'PATCH',payload);
        notify(`Updated agent "${name.trim()}"`);
       }else{
        await api('/agents','POST',payload);
        notify(`Created agent "${name.trim()}"`);
       }
       await refresh();
       onClose();
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>{agent?'Save changes':'Create agent'}</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   <div className="form-grid-2">
    <Field label="Agent name">
     <input required value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Principal Reviewer, Security Auditor, UI Architect"/>
    </Field>
    <Field label="Scope">
     <select value={projectId} onChange={e=>setProjectId(e.target.value)}>
      {isAdmin&&<option value="">All projects (workspace-wide)</option>}
      {state.projects.map((p:Item)=><option key={p.id} value={p.id}>{p.name}</option>)}
     </select>
    </Field>
   </div>
   <Field label="Short description">
    <input value={description} onChange={e=>setDescription(e.target.value)} placeholder="Character, specialties and working style…"/>
   </Field>
   <Field label="System instructions" hint="Snapshotted into new chat sessions. Persona text is context, never an execution permission. Private file memory is isolated by project and identity.">
    <textarea rows={5} required value={instructions} onChange={e=>setInstructions(e.target.value)} placeholder="Specify coding standards, verification steps, architectural constraints, or subagent delegation rules…"/>
   </Field>
   <Field label="Workspace capability profile" hint="Observer inspects, steward also triages and curates, orchestrator has full tools subject to your permissions.">
    <select value={capabilityProfile} onChange={e=>setCapabilityProfile(e.target.value)}>
     {capabilityProfiles.map(p=><option key={p}>{p}</option>)}
    </select>
   </Field>
   <div className="stack-sm" style={{marginTop:12}}>
    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',flexWrap:'wrap',gap:8}}>
     <label className="field-label" style={{margin:0}}><strong>External MCP Server Access</strong></label>
     <Segmented
      size="sm"
      value={mcpMode}
      onChange={v=>setMcpMode(v as 'inherit'|'custom')}
      options={[
       {value:'inherit',label:'All enabled in scope'},
       {value:'custom',label:'Selected servers only'}
      ]}
     />
    </div>
    {mcpMode==='inherit'?(
     <p className="muted" style={{fontSize:12,margin:0}}>
      Automatically inherits all enabled MCP servers available in this agent's scope (respecting each server's runtime target and capability profile).
     </p>
    ):(
     <div className="mcp-check-panel">
      {scopedMcpServers.length===0?(
       <div className="muted" style={{fontSize:12}}>No MCP servers configured in this scope.</div>
      ):(
       <>
        <div className="muted" style={{fontSize:12,marginBottom:4}}>Select which MCP servers this agent can invoke tools from:</div>
        {scopedMcpServers.map((s:Item)=>(
         <label key={s.id} style={{display:'flex',alignItems:'center',gap:8,cursor:'pointer'}}>
          <input
           type="checkbox"
           checked={selectedMcp.includes(s.id)}
           onChange={e=>{
            if(e.target.checked)setSelectedMcp(prev=>prev.includes(s.id)?prev:[...prev,s.id]);
            else setSelectedMcp(prev=>prev.filter(id=>id!==s.id));
           }}
          />
          <span>
           <strong>{s.name}</strong> ({s.type})
           {!s.enabled&&<span className="tag" style={{marginLeft:6}}>Disabled globally</span>}
          </span>
         </label>
        ))}
       </>
      )}
     </div>
    )}
   </div>
   <details><summary>Legacy job defaults & integrations</summary><p className="muted">Preserved for existing work only. Chat does not inherit these tools, autonomy, or workflow settings; execution permission is explicit each turn.</p>
   <div className="form-grid-2">
    <Field label="Default mode">
     <select value={kind} onChange={e=>{
      setKind(e.target.value);
      if(e.target.value==='system')setEnableHostTerminal(true);
     }}>
      {jobKinds.map(k=><option key={k.value} value={k.value}>{k.label}</option>)}
     </select>
    </Field>
    <Field label="Default autonomy">
     <select value={autonomy} onChange={e=>setAutonomy(e.target.value)}>
      {autonomyModes.map(m=><option key={m.value} value={m.value}>{m.label} — {m.description}</option>)}
     </select>
    </Field>
   </div>
   <div className="form-grid-3">
    <Field label="Default connection">
     <select
      value={connectionId}
      onChange={e=>{
       const next=e.target.value;
       setConnectionId(next);
       const conn=state.connections.find((c:Item)=>c.id===next);
       const opts=modelsFor(conn,catalog);
       setModel(opts[0]?.id||'');
      }}
     >
      <option value="">Use repository default</option>
      {connected.map((c:Item)=><option key={c.id} value={c.id}>{c.name}</option>)}
     </select>
    </Field>
    <Field label="Default model">
     <select value={model} onChange={e=>setModel(e.target.value)}>
      <option value="">Use repository default</option>
      {modelOptions.map((m:Item)=><option key={m.id} value={m.id}>{m.name||m.id}</option>)}
     </select>
    </Field>
    <Field label="Thinking effort">
     <select value={thinkingLevel} onChange={e=>setThinkingLevel(e.target.value)}>
      {thinkingLevels.map(v=><option key={v} value={v}>{thinkingLabel[v]} ({v})</option>)}
     </select>
    </Field>
   </div>

   <div className="stack-sm" style={{marginTop:12}}>
    <label className="field-label"><strong>Configured Agent Tools & Execution Privileges</strong></label>
    <div style={{display:'flex',flexDirection:'column',gap:8,background:'var(--bg-card)',padding:12,borderRadius:8,border:'1px solid var(--border)'}}>
     <label style={{display:'flex',alignItems:'flex-start',gap:8,cursor:'pointer'}}>
      <input type="checkbox" checked={enableDocker} onChange={e=>setEnableDocker(e.target.checked)}/>
      <div>
       <strong>Docker Container Workspace Shell (<code>workspace</code>)</strong>
       <div className="muted" style={{fontSize:12}}>Default. Allows the agent to run terminal commands freely inside its isolated Docker container.</div>
      </div>
     </label>
     <label style={{display:'flex',alignItems:'flex-start',gap:8,cursor:'pointer'}}>
      <input type="checkbox" checked={enableHostTerminal} onChange={e=>setEnableHostTerminal(e.target.checked)}/>
      <div>
       <strong>Host Terminal Commands (<code>host_terminal</code> / System mode)</strong>
       <div className="muted" style={{fontSize:12}}>Allows running commands directly on the host machine. Every host command is paused and requires administrator approval.</div>
      </div>
     </label>
     <label style={{display:'flex',alignItems:'flex-start',gap:8,cursor:'pointer'}}>
      <input type="checkbox" checked={enableResources} onChange={e=>setEnableResources(e.target.checked)}/>
      <div>
       <strong>Propose Prompts & Extensions (<code>propose_resource</code>)</strong>
       <div className="muted" style={{fontSize:12}}>Allows proposing drafts for project prompts, skills, or TypeScript extensions.</div>
      </div>
     </label>
     <label style={{display:'flex',alignItems:'flex-start',gap:8,cursor:'pointer'}}>
      <input type="checkbox" checked={enableWorkflows} onChange={e=>setEnableWorkflows(e.target.checked)}/>
      <div>
       <strong>Propose Workflows (<code>propose_workflow</code>)</strong>
       <div className="muted" style={{fontSize:12}}>Allows proposing automated background workflow drafts.</div>
      </div>
     </label>
    </div>
   </div>


   </details>
  </Modal>
 );
}

