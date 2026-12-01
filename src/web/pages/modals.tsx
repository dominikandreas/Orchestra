import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Plus, GitPullRequest, GitBranch, FolderGit2, Bot, Zap, Rocket,
  Search, ArrowRight, Trash2, KeyRound, Shield, Check, CheckCircle2,
  Layers, MessageSquare, X, RotateCw, Settings2, Sparkles, SlidersHorizontal
} from 'lucide-react';
import {
  api, ago, short, label, cx, autonomyModes, jobKinds, isPromptOptionalKind,
  triggers, thinkingLevels, thinkingLabel, modelsFor, lifetimeOptions,
  realProjectId, repoSourceMeta, GLOBAL_WORKSPACE_PROJECT_ID, type Item
} from '../lib';
import {
  Status, Dot, Modal, Field, ErrorNote, Switch, Segmented, CopyButton, useWorkspace, useSubmit
} from '../ui';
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
 const [selectedMcp,setSelectedMcp]=useState<string[]>(agent?.mcpServers||[]);
 const {busy,error,submit}=useSubmit();

 const connected=state.connections.filter((c:Item)=>c.status==='connected');
 const selectedConn=state.connections.find((c:Item)=>c.id===connectionId);
 const modelOptions=modelsFor(selectedConn,catalog);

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
        mcpServers:selectedMcp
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
   <details><summary>Legacy job defaults & integrations</summary><p className="muted">Preserved for existing work only. Chat does not inherit these tools, autonomy, MCP servers or workflow settings; execution permission is explicit each turn.</p>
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

   {((state.mcpServers||[]).length>0)&&(
    <div className="stack-sm" style={{marginTop:12}}>
     <label className="field-label"><strong>Model Context Protocol (MCP) Servers</strong></label>
     <div style={{display:'flex',flexDirection:'column',gap:8,background:'var(--bg-card)',padding:12,borderRadius:8,border:'1px solid var(--border)'}}>
      <div className="muted" style={{fontSize:12,marginBottom:4}}>Select which MCP servers this agent can invoke tools from:</div>
      {(state.mcpServers||[]).map((s:Item)=>(
       <label key={s.id} style={{display:'flex',alignItems:'center',gap:8,cursor:'pointer'}}>
        <input
         type="checkbox"
         checked={selectedMcp.includes(s.id)}
         onChange={e=>{
          if(e.target.checked) setSelectedMcp([...selectedMcp,s.id]);
          else setSelectedMcp(selectedMcp.filter(id=>id!==s.id));
         }}
        />
        <span><strong>{s.name}</strong> ({s.type}) {!s.enabled&&<span className="tag" style={{marginLeft:6}}>Disabled globally</span>}</span>
       </label>
      ))}
     </div>
    </div>
   )}
   </details>
  </Modal>
 );
}

export function McpServerModal({server,onClose}:{server?:Item,onClose:()=>void}){
 const {state,project,refresh,notify,isAdmin}=useWorkspace();
 const [name,setName]=useState(server?.name||'');
 const [description,setDescription]=useState(server?.description||'');
 const [type,setType]=useState<'stdio'|'sse'>(server?.type||'stdio');
 const [command,setCommand]=useState(server?.command||'');
 const [args,setArgs]=useState(Array.isArray(server?.args)?server.args.join(' '):(server?.args||''));
 const [cwd,setCwd]=useState(server?.cwd||'');
 const [url,setUrl]=useState(server?.url||'');
 const [envText,setEnvText]=useState(server?.env?Object.entries(server.env).map(([k,v])=>`${k}=${v}`).join('\n'):'');
 const [enabled,setEnabled]=useState(server?server.enabled!==false:true);
 const [projectId,setProjectId]=useState(server?server.projectId||'':(realProjectId(project)||(isAdmin?'':state.projects[0]?.id||'')));
 const {busy,error,submit}=useSubmit();

 return (
  <Modal
   title={server?`Edit MCP Server: ${server.name}`:'Add Model Context Protocol (MCP) Server'}
   size="lg"
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!name.trim()||(type==='stdio'?!command.trim():!url.trim())}
      onClick={()=>void submit(async()=>{
       const env:Record<string,string>={};
       for(const line of envText.split('\n')){
        const eq=line.indexOf('=');
        if(eq>0){
         env[line.slice(0,eq).trim()]=line.slice(eq+1).trim();
        }
       }
       const payload:Item={
        name:name.trim(),
        description:description.trim(),
        type,
        command:type==='stdio'?command.trim():undefined,
        args:type==='stdio'?args.split(/\s+/).filter(Boolean):undefined,
        cwd:cwd.trim()||undefined,
        url:type==='sse'?url.trim():undefined,
        env:Object.keys(env).length?env:undefined,
        enabled,
        projectId:realProjectId(projectId)||undefined
       };
       if(server){
        await api(`/mcp-servers/${server.id}`,'PATCH',payload);
        notify(`Updated MCP Server "${name.trim()}"`);
       }else{
        await api('/mcp-servers','POST',payload);
        notify(`Added MCP Server "${name.trim()}"`);
       }
       await refresh();
       onClose();
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>{server?'Save changes':'Add MCP server'}</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   <div className="form-grid-2">
    <Field label="Server name">
     <input required value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Filesystem MCP, Git MCP, SQLite MCP"/>
    </Field>
    <Field label="Transport Type">
     <select value={type} onChange={e=>setType(e.target.value as any)}>
      <option value="stdio">stdio (Subprocess command)</option>
      <option value="sse">sse / HTTP (Remote Streamable HTTP)</option>
     </select>
    </Field>
   </div>
   <Field label="Description">
    <input value={description} onChange={e=>setDescription(e.target.value)} placeholder="Available tools and purpose for agents…"/>
   </Field>

   {type==='stdio'?(
    <>
     <div className="form-grid-2">
      <Field label="Executable command" hint="e.g. npx, uvx, node, python3, or binary path">
       <input required value={command} onChange={e=>setCommand(e.target.value)} placeholder="npx, uvx, or /path/to/binary"/>
      </Field>
      <Field label="Command arguments" hint="Space-separated arguments">
       <input value={args} onChange={e=>setArgs(e.target.value)} placeholder="-y @modelcontextprotocol/server-filesystem /tmp"/>
      </Field>
     </div>
     <Field label="Working directory (optional)">
      <input value={cwd} onChange={e=>setCwd(e.target.value)} placeholder="Defaults to server root directory"/>
     </Field>
    </>
   ):(
    <Field label="Server SSE URL" hint="Streamable HTTP / SSE endpoint">
     <input required type="url" value={url} onChange={e=>setUrl(e.target.value)} placeholder="http://localhost:8000/sse"/>
    </Field>
   )}

   <Field label="Environment variables" hint="KEY=VALUE pairs, one per line (optional)">
    <textarea rows={3} value={envText} onChange={e=>setEnvText(e.target.value)} placeholder="API_KEY=xyz&#10;DEBUG=1"/>
   </Field>

   <div className="form-grid-2">
    <Field label="Scope">
     <select value={projectId} onChange={e=>setProjectId(e.target.value)}>
      {isAdmin&&<option value="">All projects (workspace-wide)</option>}
      {state.projects.map((p:Item)=><option key={p.id} value={p.id}>{p.name}</option>)}
     </select>
    </Field>
    <Field label="Status">
     <label style={{display:'flex',alignItems:'center',gap:8,marginTop:8,cursor:'pointer'}}>
      <input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/>
      <span>Enable this MCP server for agents</span>
     </label>
    </Field>
   </div>
  </Modal>
 );
}

export function WorkflowModal({workflow,onClose}:{workflow?:Item,onClose:()=>void}){
 const {state,project,refresh,notify}=useWorkspace();
 const filterProject=realProjectId(project);
 const readyRepos=state.repos.filter((r:Item)=>r.status==='ready'&&(!filterProject||r.projectId===filterProject));
 const allReady=readyRepos.length?readyRepos:state.repos.filter((r:Item)=>r.status==='ready');
 const [name,setName]=useState(workflow?.name||'');
 const [repoId,setRepoId]=useState(workflow?.repoId||allReady[0]?.id||'');
 const repo=state.repos.find((r:Item)=>r.id===repoId);
 const visibleAgents=(state.agents||[]).filter((a:Item)=>!a.projectId||a.projectId===repo?.projectId);
 const [agentId,setAgentId]=useState(workflow?.agentId||'');
 const [trigger,setTrigger]=useState(workflow?.trigger||'change_created');
 const [kind,setKind]=useState(workflow?.kind||'review');
 const [prompt,setPrompt]=useState(workflow?.prompt||'');
 const [intervalMinutes,setIntervalMinutes]=useState(workflow?.intervalMinutes||60);
 const [thinkingLevel,setThinkingLevel]=useState(workflow?.thinkingLevel||'off');
 const [autonomy,setAutonomy]=useState(workflow?.autonomy||'prepare');
 const [enabled,setEnabled]=useState(workflow?.enabled??true);
 const {busy,error,submit}=useSubmit();
 const isPromptOptional=isPromptOptionalKind(kind);

 return (
  <Modal
   title={workflow?`Configure automation: ${workflow.name}`:'New automation'}
   size="lg"
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!name.trim()||(!isPromptOptional&&!prompt.trim())||!repoId}
      onClick={()=>void submit(async()=>{
       if(workflow){
        await api(`/workflows/${workflow.id}`,'PATCH',{
         name:name.trim(),
         agentId:agentId||undefined,
         kind,
         prompt:prompt.trim(),
         intervalMinutes:Number(intervalMinutes)||60,
         thinkingLevel,
         autonomy,
         enabled
        });
        notify(`Updated "${name.trim()}"`);
       }else{
        await api('/workflows','POST',{
         name:name.trim(),
         repoId,
         agentId:agentId||undefined,
         trigger,
         kind,
         prompt:prompt.trim(),
         intervalMinutes:Number(intervalMinutes)||60,
         thinkingLevel,
         autonomy
        });
        notify(`Created automation "${name.trim()}"`);
       }
       await refresh();
       onClose();
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>{workflow?'Save':'Create automation'}</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   <div className="form-grid-2">
    <Field label="Name">
     <input required value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Review every new CR"/>
    </Field>
    <Field label="Repository">
     <select value={repoId} disabled={Boolean(workflow)} onChange={e=>setRepoId(e.target.value)}>
      {allReady.map((r:Item)=><option key={r.id} value={r.id}>{r.name}</option>)}
     </select>
    </Field>
   </div>
   <div className="form-grid-3">
    <Field label="Trigger">
     <select value={trigger} disabled={Boolean(workflow)} onChange={e=>setTrigger(e.target.value)}>
      {triggers.map(t=><option key={t.value} value={t.value}>{t.label}</option>)}
     </select>
    </Field>
    <Field label="Agent definition">
     <select value={agentId} onChange={e=>setAgentId(e.target.value)}>
      <option value="">Default agent</option>
      {visibleAgents.map((a:Item)=><option key={a.id} value={a.id}>{a.name}</option>)}
     </select>
    </Field>
    <Field label="Mode">
     <select value={kind} onChange={e=>setKind(e.target.value)}>
      {jobKinds.map(k=><option key={k.value} value={k.value}>{k.label}</option>)}
     </select>
    </Field>
   </div>
   {trigger==='schedule'&&(
    <Field label="Interval (minutes)" hint="Minimum 5 minutes.">
     <input type="number" min={5} value={intervalMinutes} onChange={e=>setIntervalMinutes(Number(e.target.value))}/>
    </Field>
   )}
   <Field label="Instructions">
    <textarea rows={4} required={!isPromptOptional} value={prompt} onChange={e=>setPrompt(e.target.value)} placeholder={isPromptOptional?"Optional instructions executed when this trigger fires…":"Instructions executed when this trigger fires…"}/>
   </Field>
   <div className="form-grid-2">
    <Field label="Thinking effort">
     <select value={thinkingLevel} onChange={e=>setThinkingLevel(e.target.value)}>
      {thinkingLevels.map(v=><option key={v} value={v}>{thinkingLabel[v]} ({v})</option>)}
     </select>
    </Field>
    <Field label="Autonomy">
     <select value={autonomy} onChange={e=>setAutonomy(e.target.value)}>
      {autonomyModes.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}
     </select>
    </Field>
   </div>
  </Modal>
 );
}

export function NewDeploymentModal({defaultRepoId,defaultBranch,onClose}:{defaultRepoId?:string,defaultBranch?:string,onClose:()=>void}){
 const {state,project,refresh,notify,modal,close,isAdmin}=useWorkspace();
 const filterProject=realProjectId(project);
 const readyRepos=state.repos.filter((r:Item)=>r.status==='ready'&&(!filterProject||r.projectId===filterProject));
 const allReady=readyRepos.length?readyRepos:state.repos.filter((r:Item)=>r.status==='ready');
 const [repoId,setRepoId]=useState(defaultRepoId||allReady[0]?.id||'');
 const repo=state.repos.find((r:Item)=>r.id===repoId);
 const [branches,setBranches]=useState<string[]>([]);
 const [branch,setBranch]=useState(defaultBranch||repo?.base||'main');
 const [customName,setCustomName]=useState('');
 const [lifetimeMinutes,setLifetimeMinutes]=useState<number>(30);
 const [loadingBranches,setLoadingBranches]=useState(false);
 const {busy,error,submit}=useSubmit();

 useEffect(()=>{
  if(!repoId)return;
  setLoadingBranches(true);
  api(`/repos/${repoId}/inspect`).then(insp=>{
   const bList=insp?.branches||[];
   setBranches(bList);
   const r=state.repos.find((x:Item)=>x.id===repoId);
   if(!defaultBranch||repoId!==defaultRepoId){
    setBranch(r?.base||bList[0]||'main');
   }
  }).catch(()=>{
   const r=state.repos.find((x:Item)=>x.id===repoId);
   setBranch(r?.base||'main');
  }).finally(()=>setLoadingBranches(false));
 },[repoId]);

 return (
  <Modal
   title="New deployment"
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!repoId||!repo?.previewCommand}
      onClick={()=>void submit(async()=>{
       await api('/deployments','POST',{
        repoId,
        branch:branch.trim()||undefined,
        customName:customName.trim()||undefined,
        lifetimeMinutes
       });
       await refresh();
       notify('Deployment starting');
       onClose();
      })}
     >
      {busy?<RotateCw size={13} className="spin"/>:<Rocket size={13}/>}
      <span>Start deployment</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   {!allReady.length&&<ErrorNote>No ready repositories available. Connect a repository first.</ErrorNote>}
   <Field label="Repository">
    <select value={repoId} onChange={e=>setRepoId(e.target.value)} disabled={!allReady.length}>
     {allReady.map((r:Item)=><option key={r.id} value={r.id}>{r.name}</option>)}
    </select>
   </Field>
   {repo&&!repo.previewCommand&&(
    <div className="note note-warn" style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8,marginBottom:12}}>
     <span>Set a deployment command in repository settings before starting a deployment.</span>
     {isAdmin&&(
      <button type="button" className="btn btn-sm" onClick={()=>modal(<ConfigureRepoModal repo={repo} onClose={close}/>)}>
       Configure repository
      </button>
     )}
    </div>
   )}
   {repo?.previewCommand&&(
    <small className="field-hint" style={{display:'block',marginBottom:12}}>
     Runs <code>{repo.previewCommand}</code> on container port <code>:{repo.port||5173}</code>.
    </small>
   )}
   <Field label="Custom label (optional)" hint="Give this deployment a recognizable name.">
    <input
     value={customName}
     onChange={e=>setCustomName(e.target.value)}
     placeholder={repo?.name?`e.g. ${repo.name}-staging`:'e.g. staging'}
    />
   </Field>
   <Field label="Branch" hint="Automatically redeploys when this branch receives new commits.">
    {loadingBranches?(
     <div className="muted-meta">Loading branches…</div>
    ):branches.length>0?(
     <select value={branch} onChange={e=>setBranch(e.target.value)}>
      {branches.map(b=><option key={b} value={b}>{b}{b===repo?.base?' (default)':''}</option>)}
     </select>
    ):(
     <input value={branch} onChange={e=>setBranch(e.target.value)} placeholder="main" required/>
    )}
   </Field>
   <Field label="Lifetime / auto-stop" hint="Container is automatically stopped when idle. Choose infinite to keep it running.">
    <select value={lifetimeMinutes} onChange={e=>setLifetimeMinutes(Number(e.target.value))}>
     {lifetimeOptions.map(opt=><option key={opt.value} value={opt.value}>{opt.label}</option>)}
    </select>
   </Field>
  </Modal>
 );
}

export function ConfigureDeploymentModal({deployment,onClose}:{deployment:Item,onClose:()=>void}){
 const {state,refresh,notify}=useWorkspace();
 const repo=state.repos.find((r:Item)=>r.id===deployment.repoId);
 const [customName,setCustomName]=useState(deployment.customName||'');
 const [branch,setBranch]=useState(deployment.branch||repo?.base||'main');
 const [lifetimeMinutes,setLifetimeMinutes]=useState<number>(deployment.lifetimeMinutes??30);
 const [branches,setBranches]=useState<string[]>([]);
 const [loadingBranches,setLoadingBranches]=useState(false);
 const {busy,error,submit}=useSubmit();

 useEffect(()=>{
  if(!deployment.repoId)return;
  setLoadingBranches(true);
  api(`/repos/${deployment.repoId}/inspect`).then(insp=>{
   setBranches(insp?.branches||[]);
  }).catch(()=>{}).finally(()=>setLoadingBranches(false));
 },[deployment.repoId]);

 return (
  <Modal
   title="Configure deployment"
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy}
      onClick={()=>void submit(async()=>{
       await api(`/deployments/${deployment.id}`,'PATCH',{
        customName:customName.trim()||null,
        branch:branch.trim()||undefined,
        lifetimeMinutes
       });
       await refresh();
       notify('Deployment updated');
       onClose();
      })}
     >
      {busy?<RotateCw size={13} className="spin"/>:<Check size={13}/>}
      <span>Save changes</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   <div className="card padded stack-xs" style={{marginBottom:'1rem'}}>
    <div className="section-bar">
     <strong>{repo?.name||'Deployment'}</strong>
     <Status value={deployment.status}/>
    </div>
    <div className="muted-meta">
     {deployment.port?`Port :${deployment.port} · `:''}
     {deployment.sha?`Commit ${short(deployment.sha)} · `:''}
     Started {ago(deployment.created)}
    </div>
   </div>
   <Field label="Custom label" hint="Optional friendly name for this deployment.">
    <input
     value={customName}
     onChange={e=>setCustomName(e.target.value)}
     placeholder={repo?.name||'Deployment name'}
    />
   </Field>
   <Field label="Tracked branch" hint="Switching branch updates the git worktree and restarts the container.">
    {loadingBranches?(
     <div className="muted-meta">Loading branches…</div>
    ):branches.length>0?(
     <select value={branch} onChange={e=>setBranch(e.target.value)}>
      {branches.map(b=><option key={b} value={b}>{b}{b===repo?.base?' (default)':''}</option>)}
     </select>
    ):(
     <input value={branch} onChange={e=>setBranch(e.target.value)} placeholder="main" required/>
    )}
   </Field>
   <Field label="Lifetime / auto-stop" hint="Container is automatically stopped when idle. Choose infinite to keep it running.">
    <select value={lifetimeMinutes} onChange={e=>setLifetimeMinutes(Number(e.target.value))}>
     {lifetimeOptions.map(opt=><option key={opt.value} value={opt.value}>{opt.label}</option>)}
    </select>
   </Field>
  </Modal>
 );
}

export function NewRepoModal({defaultProjectId,onNewProject,onDone,onClose}:{defaultProjectId?:string,onNewProject:()=>void,onDone:(repo:Item)=>Promise<void>,onClose:()=>void}){
 const {state}=useWorkspace();
 const [tab,setTab]=useState<'create'|'connect'>('create');
 const [projectId,setProjectId]=useState(realProjectId(defaultProjectId)||state.projects[0]?.id||'');
 const [name,setName]=useState('');
 const [source,setSource]=useState('');
 const [customSource,setCustomSource]=useState(false);
 const [base,setBase]=useState('main');
 const {busy,error,submit}=useSubmit();

 const onNameChange=(val:string)=>{
  setName(val);
  if(!customSource&&tab==='create'){
   const slug=val.trim().toLowerCase().replace(/[^a-z0-9._-]/g,'-');
   setSource(slug?`~/dev/${slug}`:'');
  }
 };

 return (
  <Modal
   title={tab==='create'?'Create repository':'Connect repository'}
   onClose={onClose}
   footer={
    <>
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!projectId||!name.trim()||!source.trim()}
      onClick={()=>void submit(async()=>{
       const r=await api('/repos','POST',{
        projectId,
        name:name.trim(),
        source:source.trim(),
        base:base.trim()||'main',
        createLocal:tab==='create'
       });
       await onDone(r);
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>{tab==='create'?'Create repository':'Import repository'}</span>
     </button>
    </>
   }
  >
   <div style={{marginBottom:12}}>
    <Segmented
     value={tab}
     onChange={next=>{
      setTab(next);
      if(next==='create'&&!customSource){
       const slug=name.trim().toLowerCase().replace(/[^a-z0-9._-]/g,'-');
       setSource(slug?`~/dev/${slug}`:'');
      }else if(next==='connect'&&source.startsWith('~/dev/')){
       setSource('');
       setCustomSource(false);
      }
     }}
     options={[
      {value:'create',label:'Create new local repository'},
      {value:'connect',label:'Connect existing path or URL'}
     ]}
    />
   </div>
   <ErrorNote>{error}</ErrorNote>
   <Field label="Project">
    <div style={{display:'flex',gap:8}}>
     <select style={{flex:1}} value={projectId} onChange={e=>setProjectId(e.target.value)} required>
      {state.projects.map((p:Item)=><option key={p.id} value={p.id}>{p.name}</option>)}
     </select>
     <button type="button" className="btn btn-sm" onClick={onNewProject}><Plus size={13}/><span>New project</span></button>
    </div>
   </Field>
   <Field label="Repository name">
    <input required value={name} onChange={e=>onNameChange(e.target.value)} placeholder="my-service"/>
   </Field>
   <Field label={tab==='create'?'Local directory':'Local path or Git URL'}>
    <input
     required
     value={source}
     onChange={e=>{setSource(e.target.value);setCustomSource(true);}}
     placeholder={tab==='create'?'~/dev/my-service':'/path/to/repo or https://...'}
    />
   </Field>
   <Field label="Default branch">
    <input value={base} onChange={e=>setBase(e.target.value)} placeholder="main"/>
   </Field>
  </Modal>
 );
}

export function ConfigureRepoModal({repo,onboarding=false,onClose}:{repo:Item,onboarding?:boolean,onClose:()=>void}){
 const {state,catalog,refresh,notify,isAdmin}=useWorkspace();
 const [branches,setBranches]=useState<string[]>([repo.base||'main']);
 const [source,setSource]=useState(repo.source||'');
 const [base,setBase]=useState(repo.base||'main');
 const [connectionId,setConnectionId]=useState(repo.connectionId||'');
 const [model,setModel]=useState(repo.model||'');
 const [thinkingLevel,setThinkingLevel]=useState(repo.thinkingLevel||'off');
 const [autonomy,setAutonomy]=useState(repo.autonomy||'prepare');
 const [testCommand,setTestCommand]=useState(repo.testCommand||'');
 const [previewCommand,setPreviewCommand]=useState(repo.previewCommand||'');
 const [port,setPort]=useState(repo.port||5173);
 const [image,setImage]=useState(repo.image||'node:24-bookworm');
 const [requireReview,setRequireReview]=useState(repo.requireReview??true);
 const {busy,error,submit}=useSubmit();

 useEffect(()=>{
  api(`/repos/${repo.id}/inspect`).then(insp=>{
   if(Array.isArray(insp?.branches)&&insp.branches.length)setBranches(insp.branches);
   if(!repo.testCommand&&insp?.suggestions?.testCommand)setTestCommand(insp.suggestions.testCommand);
   if(!repo.previewCommand&&insp?.suggestions?.previewCommand)setPreviewCommand(insp.suggestions.previewCommand);
  }).catch(()=>{});
 },[repo.id]);

 const connected=state.connections.filter((c:Item)=>c.status==='connected');
 const selectedConn=state.connections.find((c:Item)=>c.id===connectionId);
 const modelOptions=modelsFor(selectedConn,catalog);

 return (
  <Modal
   title={onboarding?`Configure ${repo.name}`:`Repository settings: ${repo.name}`}
   size="lg"
   onClose={onClose}
   footer={
    <>
     {!onboarding&&isAdmin&&!repo.self&&(
      <button
       type="button"
       className="btn btn-danger"
       style={{marginRight:'auto'}}
       onClick={async()=>{
        if(!confirm(`Remove "${repo.name}" from Orchestra? Your source checkout on disk will not be modified.`))return;
        try{
         await api(`/repos/${repo.id}`,'DELETE');
         await refresh();
         notify(`Removed ${repo.name}`);
         onClose();
        }catch(e){
         notify((e as Error).message,'bad');
        }
       }}
      >
       <Trash2 size={13}/><span>Remove</span>
      </button>
     )}
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy}
      onClick={()=>void submit(async()=>{
       const trimmedSource=source.trim();
       const sourceModified=isAdmin&&!repo.self&&trimmedSource!==String(repo.source||'').trim();
       if(sourceModified&&!trimmedSource)throw Error('Repository source cannot be empty');
       await api(`/repos/${repo.id}`,'PATCH',{
        ...(sourceModified?{source:trimmedSource}:{}),
        base,
        connectionId,
        model,
        thinkingLevel,
        autonomy,
        testCommand,
        previewCommand,
        port:Number(port)||5173,
        image,
        requireReview
       });
       await refresh();
       notify(`${repo.name} saved`);
       onClose();
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>Save settings</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   <Field
    label="Repository source"
    hint={
     repo.self
      ?'Orchestra self-repository source is managed automatically.'
      :isAdmin
       ?'Local filesystem path or remote Git URL (verified via git ls-remote when modified).'
       :'Read-only repository origin source.'
    }
   >
    <div style={{display:'flex',gap:8,alignItems:'center'}}>
     <input
      aria-label="Repository source"
      style={{flex:1,fontFamily:'var(--font-mono)',fontSize:12}}
      value={source}
      readOnly={!isAdmin||Boolean(repo.self)}
      onChange={e=>setSource(e.target.value)}
      placeholder="/path/to/repo or https://..."
     />
     {(source||repo.source)&&<CopyButton text={source||repo.source}/>}
    </div>
   </Field>
   <div className="repo-sync-summary" style={{display:'flex',flexWrap:'wrap',gap:10,alignItems:'center',fontSize:12,color:'var(--text-secondary)',marginBottom:8}}>
    <span>Source type: <strong>{repoSourceMeta(repo).label}</strong></span>
    <span>·</span>
    <span>Last synced: <strong>{repo.lastSync?ago(repo.lastSync):'Never'}</strong></span>
    {Array.isArray(repo.diverged)&&repo.diverged.length>0&&(
     <span className="tag tone-warn">Diverged: {repo.diverged.join(', ')}</span>
    )}
   </div>
   <div className="form-grid-2">
    <Field label="Default branch">
     <select value={base} onChange={e=>setBase(e.target.value)}>
      {branches.map(b=><option key={b} value={b}>{b}</option>)}
     </select>
    </Field>
    <Field label="Maximum autonomy">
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
      <option value="">None</option>
      {connected.map((c:Item)=><option key={c.id} value={c.id}>{c.name}</option>)}
     </select>
    </Field>
    <Field label="Default model">
     <select value={model} onChange={e=>setModel(e.target.value)}>
      <option value="">Choose model</option>
      {modelOptions.map((m:Item)=><option key={m.id} value={m.id}>{m.name||m.id}</option>)}
     </select>
    </Field>
    <Field label="Default thinking effort">
     <select value={thinkingLevel} onChange={e=>setThinkingLevel(e.target.value)}>
      {thinkingLevels.map(v=><option key={v} value={v}>{thinkingLabel[v]} ({v})</option>)}
     </select>
    </Field>
   </div>
   <div className="form-grid-2">
    <Field label="Test command">
     <input value={testCommand} onChange={e=>setTestCommand(e.target.value)} placeholder="npm ci && npm test"/>
    </Field>
    <Field label="Deployment command">
     <input value={previewCommand} onChange={e=>setPreviewCommand(e.target.value)} placeholder="npm ci && npm run dev -- --host 0.0.0.0"/>
    </Field>
   </div>
   <div className="form-grid-2">
    <Field label="Container image">
     <input value={image} onChange={e=>setImage(e.target.value)} placeholder="node:24-bookworm"/>
    </Field>
    <Field label="Container port">
     <input type="number" value={port} onChange={e=>setPort(Number(e.target.value))}/>
    </Field>
   </div>
   <Field label="Require approved review before merge" inline>
    <Switch checked={requireReview} onChange={setRequireReview}/>
   </Field>
  </Modal>
 );
}

export function ProjectModal({project:existing,onClose}:{project?:Item,onClose:()=>void}){
 const {state,setProject,refresh,notify,go}=useWorkspace();
 const [name,setName]=useState(existing?.name||'');
 const [description,setDescription]=useState(existing?.description||'');
 const {busy,error,submit}=useSubmit();
 const projectRepos=existing?state.repos.filter((r:Item)=>r.projectId===existing.id):[];

 return (
  <Modal
   title={existing?`Project settings: ${existing.name}`:'New project'}
   onClose={onClose}
   footer={
    <>
     {existing&&(
      <button
       type="button"
       className="btn btn-danger"
       style={{marginRight:'auto'}}
       disabled={busy||projectRepos.length>0}
       title={projectRepos.length>0?'Remove repositories in this project first':'Delete project'}
       onClick={async()=>{
        if(!confirm(`Delete project "${existing.name}"?`))return;
        try{
         await api(`/projects/${existing.id}`,'DELETE');
         setProject('all');
         await refresh();
         notify(`Deleted project "${existing.name}"`);
         onClose();
        }catch(e){
         notify((e as Error).message,'bad');
        }
       }}
      >
       <Trash2 size={13}/><span>Delete</span>
      </button>
     )}
     <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
     <button
      type="button"
      className="btn btn-primary"
      disabled={busy||!name.trim()}
      onClick={()=>void submit(async()=>{
       if(existing){
        await api(`/projects/${existing.id}`,'PATCH',{name:name.trim(),description:description.trim()});
        await refresh();
        notify('Project updated');
        onClose();
       }else{
        const created=await api('/projects','POST',{name:name.trim(),description:description.trim()});
        await refresh();
        setProject(created.id);
        notify(`Created project "${created.name}"`);
        onClose();
        go('home');
       }
      })}
     >
      {busy&&<RotateCw size={13} className="spin"/>}
      <span>{existing?'Save':'Create project'}</span>
     </button>
    </>
   }
  >
   <ErrorNote>{error}</ErrorNote>
   <Field label="Project name">
    <input required value={name} onChange={e=>setName(e.target.value)} placeholder="Core Platform"/>
   </Field>
   <Field label="Description">
    <textarea rows={3} value={description} onChange={e=>setDescription(e.target.value)} placeholder="Optional project summary…"/>
   </Field>
   {existing&&projectRepos.length>0&&(
    <small className="field-hint">Contains {projectRepos.length} {projectRepos.length===1?'repository':'repositories'}. Remove them before deleting this project.</small>
   )}
  </Modal>
 );
}

/* ============================================================================
 * Command & Full-Text Search Palette (⌘K)
 * ========================================================================== */

export function SearchCommandModal({
 onClose,
 onNewConversation,
 onOpenWorkspaceSession,
 onNewSession,
 onNewAgent,
 onNewWorkflow,
 onNewDeployment,
 onNewRepo
}:{
 onClose:()=>void,
 onNewConversation?:()=>void,
 onOpenWorkspaceSession?:(id:string,projectId:string)=>void,
 onNewSession:()=>void,
 onNewAgent:()=>void,
 onNewWorkflow:()=>void,
 onNewDeployment:()=>void,
 onNewRepo:()=>void
}){
 const {state,go,theme,setTheme,canEdit,isAdmin}=useWorkspace();
 const [q,setQ]=useState('');
 const [results,setResults]=useState<{sessions:Item[],changes:Item[],workspaceSessions?:Item[]}|null>(null);
 const [loading,setLoading]=useState(false);
 const [activeIdx,setActiveIdx]=useState(0);
 const listRef=useRef<HTMLDivElement>(null);

 useEffect(()=>{
  const trimmed=q.trim();
  if(trimmed.length<2){
   setResults(null);
   setLoading(false);
   return;
  }
  setLoading(true);
  let cancelled=false;
  const timer=setTimeout(()=>{
   api(`/search?q=${encodeURIComponent(trimmed)}&limit=25`)
    .then(r=>{if(!cancelled)setResults(r);})
    .catch(()=>{if(!cancelled)setResults(null);})
    .finally(()=>{if(!cancelled)setLoading(false);});
  },140);
  return ()=>{cancelled=true;clearTimeout(timer);};
 },[q]);

 const findRepoName=(repoId:string)=>state.repos.find((r:Item)=>r.id===repoId)?.name||'';
 const findProjectName=(projectId:string)=>projectId===GLOBAL_WORKSPACE_PROJECT_ID?'Global Admin':state.projects.find((p:Item)=>p.id===projectId)?.name||'';

 const workspaceConversations=useMemo(()=>results?.workspaceSessions||[],[results]);
 const quickSessions=useMemo(()=>results
  ?results.sessions
  :[...state.jobs].sort((a:Item,b:Item)=>(b.updated||b.created).localeCompare(a.updated||a.created)).slice(0,5),[results,state.jobs]);
 const quickChanges=useMemo(()=>results
  ?results.changes
  :[...state.changes].sort((a:Item,b:Item)=>(b.updated||b.created).localeCompare(a.updated||a.created)).slice(0,4),[results,state.changes]);

 const commands=useMemo(()=>[
  ...(canEdit?[
   {id:'new-conversation',label:'New conversation',icon:MessageSquare,action:()=>{onClose();if(onNewConversation)onNewConversation();else go('chat');}},
   {id:'new-session',label:'New legacy session',icon:Plus,action:()=>{onClose();onNewSession();}},
   {id:'new-agent',label:'New identity',icon:Bot,action:()=>{onClose();onNewAgent();}},
   {id:'new-workflow',label:'New automation',icon:Zap,action:()=>{onClose();onNewWorkflow();}},
   {id:'new-deployment',label:'Start deployment',icon:Rocket,action:()=>{onClose();onNewDeployment();}},
   ...(isAdmin?[{id:'new-repo',label:'Connect repository',icon:FolderGit2,action:()=>{onClose();onNewRepo();}}]:[])
  ]:[]),
  {id:'go-workspace',label:'Go to Workspace',icon:MessageSquare,action:()=>{onClose();go('home');}},
  {id:'go-project',label:'Go to Project',icon:Layers,action:()=>{onClose();go('project');}},
  {id:'go-repos',label:'Go to Repositories',icon:FolderGit2,action:()=>{onClose();go('repositories');}},
  {id:'go-agents',label:'Go to Identities',icon:Bot,action:()=>{onClose();go('agents');}},
  {id:'go-settings',label:'Go to Settings',icon:Settings2,action:()=>{onClose();go('settings');}},
  {id:'go-sessions',label:'Go to Legacy Sessions',icon:Sparkles,action:()=>{onClose();go('sessions');}},
  {id:'go-changes',label:'Go to Change Requests',icon:GitPullRequest,action:()=>{onClose();go('changes');}},
  {id:'go-deployments',label:'Go to Deployments',icon:Rocket,action:()=>{onClose();go('deployments');}},
  {id:'toggle-theme',label:`Switch to ${theme==='light'?'dark':'light'} theme`,icon:SlidersHorizontal,action:()=>{setTheme(theme==='light'?'dark':'light');onClose();}}
 ].filter(c=>!q.trim()||c.label.toLowerCase().includes(q.trim().toLowerCase())).slice(0,6),[canEdit,isAdmin,q,theme,onClose,onNewConversation,onNewSession,onNewAgent,onNewWorkflow,onNewDeployment,onNewRepo,go,setTheme]);

 const flatActions=useMemo(()=>{
  const actions:Array<()=>void>=[];
  for(const ws of workspaceConversations){
   actions.push(()=>{
    onClose();
    if(onOpenWorkspaceSession)onOpenWorkspaceSession(ws.id,ws.projectId);
    else go('chat',ws.id);
   });
  }
  for(const cmd of commands)actions.push(cmd.action);
  for(const s of quickSessions)actions.push(()=>{onClose();go('sessions',s.id);});
  for(const c of quickChanges)actions.push(()=>{onClose();go('changes',c.id);});
  return actions;
 },[workspaceConversations,commands,quickSessions,quickChanges,onClose,onOpenWorkspaceSession,go]);

 useEffect(()=>{
  setActiveIdx(0);
 },[q,results]);

 useEffect(()=>{
  if(flatActions.length===0){
   if(activeIdx!==0)setActiveIdx(0);
  }else if(activeIdx>=flatActions.length){
   setActiveIdx(flatActions.length-1);
  }
 },[flatActions.length,activeIdx]);

 useEffect(()=>{
  const row=listRef.current?.querySelector(`[data-palette-idx="${activeIdx}"]`) as HTMLElement|null;
  row?.scrollIntoView?.({block:'nearest'});
 },[activeIdx]);

 const onPaletteKeyDown=(e:React.KeyboardEvent)=>{
  if(!flatActions.length)return;
  if(e.key==='ArrowDown'){
   e.preventDefault();
   setActiveIdx(i=>(i+1)%flatActions.length);
  }else if(e.key==='ArrowUp'){
   e.preventDefault();
   setActiveIdx(i=>(i-1+flatActions.length)%flatActions.length);
  }else if(e.key==='Enter'){
   e.preventDefault();
   const fn=flatActions[activeIdx];
   if(fn)fn();
  }
 };

 let cursor=0;

 return (
  <Modal title="Search & commands" size="lg" onClose={onClose}>
   <div>
   <div className="palette-input-wrap">
    <Search size={15} aria-hidden="true"/>
    <input
     autoFocus
     role="combobox"
     aria-label="Search conversations, sessions, changes, or commands"
     aria-expanded={true}
     aria-controls="cmdk-listbox"
     aria-autocomplete="list"
     aria-activedescendant={flatActions.length>0?`cmdk-opt-${activeIdx}`:undefined}
     className="palette-input"
     placeholder="Search conversations, sessions, transcripts, changes, or run a command…"
     value={q}
     onChange={e=>setQ(e.target.value)}
     onKeyDown={onPaletteKeyDown}
    />
    {loading&&<RotateCw size={13} className="spin" aria-hidden="true"/>}
   </div>

   <div id="cmdk-listbox" role="listbox" aria-label="Search results and commands" className="palette-results" ref={listRef}>
    {workspaceConversations.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-conversations">
      <div id="cmdk-grp-conversations" className="palette-group-title">Matching Conversations</div>
      {workspaceConversations.map((ws:Item)=>{
       const idx=cursor++;
       return (
        <button
         key={`ws-${ws.id}`}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={()=>{
          onClose();
          if(onOpenWorkspaceSession)onOpenWorkspaceSession(ws.id,ws.projectId);
          else go('chat',ws.id,ws.projectId?{project:ws.projectId}:{});
         }}
        >
         <MessageSquare size={14}/>
         <div className="palette-row-main">
          <div className="palette-row-title">
           <strong>{ws.title}</strong>
           <span className="muted-meta">
            {ws.agentName}{findProjectName(ws.projectId)?` · ${findProjectName(ws.projectId)}`:''} · {ws.mode} · {ago(ws.updated||ws.created)}
           </span>
          </div>
          {ws.snippet&&<div className="palette-snippet">{ws.snippet}</div>}
         </div>
         <Status value={ws.status}/>
        </button>
       );
      })}
     </div>
    )}

    {commands.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-commands">
      <div id="cmdk-grp-commands" className="palette-group-title">Commands</div>
      {commands.map(cmd=>{
       const idx=cursor++;
       return (
        <button
         key={cmd.id}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={cmd.action}
        >
         <cmd.icon size={14}/>
         <span className="palette-row-main">{cmd.label}</span>
         <ArrowRight size={13}/>
        </button>
       );
      })}
     </div>
    )}

    {quickSessions.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-sessions">
      <div id="cmdk-grp-sessions" className="palette-group-title">{results?'Matching Legacy Sessions':'Recent Legacy Sessions'}</div>
      {quickSessions.map((s:Item)=>{
       const idx=cursor++;
       return (
        <button
         key={s.id}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={()=>{onClose();go('sessions',s.id);}}
        >
         <Dot status={s.status}/>
         <div className="palette-row-main">
          <div className="palette-row-title">
           <strong>{s.title}</strong>
           <span className="muted-meta">{findRepoName(s.repoId)} · {ago(s.updated||s.created)}</span>
          </div>
          {s.snippet&&<div className="palette-snippet">{s.snippet}</div>}
         </div>
         <Status value={s.status}/>
        </button>
       );
      })}
     </div>
    )}

    {quickChanges.length>0&&(
     <div className="palette-group" role="group" aria-labelledby="cmdk-grp-changes">
      <div id="cmdk-grp-changes" className="palette-group-title">{results?'Matching Change Requests':'Recent Change Requests'}</div>
      {quickChanges.map((c:Item)=>{
       const idx=cursor++;
       return (
        <button
         key={c.id}
         id={`cmdk-opt-${idx}`}
         type="button"
         tabIndex={-1}
         role="option"
         aria-selected={activeIdx===idx}
         data-palette-idx={idx}
         className={cx('palette-row',activeIdx===idx&&'active')}
         onMouseEnter={()=>setActiveIdx(idx)}
         onClick={()=>{onClose();go('changes',c.id);}}
        >
         <GitPullRequest size={14}/>
         <div className="palette-row-main">
          <div className="palette-row-title">
           <strong>{c.title}</strong>
           <span className="muted-meta">{findRepoName(c.repoId)}</span>
          </div>
          {c.snippet&&<div className="palette-snippet">{c.snippet}</div>}
         </div>
         <Status value={c.status}/>
        </button>
       );
      })}
     </div>
    )}

    {results&&!workspaceConversations.length&&!quickSessions.length&&!quickChanges.length&&!commands.length&&(
     <div className="empty-inline">No matching conversations, sessions or change requests for “{q}”.</div>
    )}
   </div>

   <div className="palette-footer" aria-hidden="true">
    <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
    <span><kbd>↵</kbd> select</span>
    <span><kbd>esc</kbd> close</span>
   </div>
   </div>
  </Modal>
 );
}

/* ============================================================================
 * Pages
 * ========================================================================== */

