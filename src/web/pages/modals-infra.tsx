import React, { useState } from 'react';
import { RotateCw } from 'lucide-react';
import { capabilityProfiles } from '../../shared/capability-profile';
import { api, modelsFor, GLOBAL_WORKSPACE_PROJECT_ID as GLOBAL, autonomyModes, jobKinds, isPromptOptionalKind, triggers, thinkingLevels, thinkingLabel, realProjectId, type Item } from '../lib';
import { Modal, Field, ErrorNote, useWorkspace, useSubmit } from '../ui';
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

export function WorkflowModal({ workflow, onClose }: { workflow?: Item; onClose: () => void }) {
  const { state, project, refresh, notify, isAdmin, catalog, me } = useWorkspace();
  const filterProject = realProjectId(project);
  const [workspace, setWorkspace] = useState(workflow?.targetType === 'workspace_session');
  const [scope, setScope] = useState(
    workflow?.projectId || filterProject || (isAdmin ? GLOBAL : state.projects[0]?.id || '')
  );
  const [profile, setProfile] = useState(workflow?.capabilityProfile || 'observer');
  const [tier, setTier] = useState(workflow?.autonomyTier || 'propose');
  const [onlyActive, setOnlyActive] = useState(workflow?.onlyWhenActive ?? true);
  const [idle, setIdle] = useState(workflow?.requireIdleRepo ?? true);
  const [limit, setLimit] = useState(workflow?.maxOpenAutoChanges ?? 1);
  const [quiet, setQuiet] = useState(workflow?.quietHours || '');
  const [cycles, setCycles] = useState(workflow?.minRepairCycles ?? 2);
  const [cooldown, setCooldown] = useState(workflow?.cooldownMinutes ?? 15);
  const [connectionId, setConnection] = useState(workflow?.connectionId || '');
  const [model, setModel] = useState(workflow?.model || '');
  const connections = state.connections.filter(
    (c: Item) =>
      c.status === 'connected' &&
      c.provider !== 'agy' &&
      (c.ownerId === me.id || (c.shared && (scope === GLOBAL || c.projects?.includes(scope))))
  );
  const options = (id: string) =>
    modelsFor(
      connections.find((c: Item) => c.id === id),
      catalog
    );
  const readyRepos = state.repos.filter(
    (r: Item) => r.status === 'ready' && (!filterProject || r.projectId === filterProject)
  );
  const allReady = readyRepos.length ? readyRepos : state.repos.filter((r: Item) => r.status === 'ready');
  const [name, setName] = useState(workflow?.name || '');
  const [repoId, setRepoId] = useState(workflow?.repoId || allReady[0]?.id || '');
  const repo = state.repos.find((r: Item) => r.id === repoId);
  const visibleAgents = (state.agents || []).filter(
    (a: Item) => !a.projectId || a.projectId === (workspace ? scope : repo?.projectId)
  );
  const [agentId, setAgentId] = useState(workflow?.agentId || '');
  const [trigger, setTrigger] = useState(workflow?.trigger || 'change_created');
  const [kind, setKind] = useState(workflow?.kind || 'review');
  const [prompt, setPrompt] = useState(workflow?.prompt || '');
  const [intervalMinutes, setIntervalMinutes] = useState(workflow?.intervalMinutes || 60);
  const [thinkingLevel, setThinkingLevel] = useState(workflow?.thinkingLevel || 'off');
  const [autonomy, setAutonomy] = useState(workflow?.autonomy || 'prepare');
  const [enabled] = useState(workflow?.enabled ?? true);
  const { busy, error, submit } = useSubmit();
  const isPromptOptional = workspace || isPromptOptionalKind(kind);

  return (
    <Modal
      title={workflow ? `Configure automation: ${workflow.name}` : 'New automation'}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !name.trim() || (!isPromptOptional && !prompt.trim()) || (workspace ? !scope : !repoId)}
            onClick={() =>
              void submit(async () => {
                if (workspace) {
                  await api(workflow ? '/workflows/' + workflow.id : '/workflows', workflow ? 'PATCH' : 'POST', {
                    targetType: 'workspace_session',
                    projectId: scope,
                    name,
                    trigger,
                    prompt,
                    intervalMinutes,
                    thinkingLevel,
                    agentId: agentId || null,
                    capabilityProfile: profile,
                    autonomyTier: tier,
                    onlyWhenActive: onlyActive,
                    requireIdleRepo: idle,
                    maxOpenAutoChanges: limit,
                    quietHours: quiet || null,
                    minRepairCycles: cycles,
                    cooldownMinutes: cooldown,
                    connectionId: connectionId || null,
                    model: model || null
                  });
                  notify('Saved workspace automation');
                } else if (workflow) {
                  await api(`/workflows/${workflow.id}`, 'PATCH', {
                    name: name.trim(),
                    agentId: agentId || null,
                    trigger,
                    kind,
                    prompt: prompt.trim(),
                    intervalMinutes: Number(intervalMinutes) || 60,
                    thinkingLevel,
                    autonomy,
                    enabled
                  });
                  notify(`Updated "${name.trim()}"`);
                } else {
                  await api('/workflows', 'POST', {
                    name: name.trim(),
                    repoId,
                    agentId: agentId || undefined,
                    trigger,
                    kind,
                    prompt: prompt.trim(),
                    intervalMinutes: Number(intervalMinutes) || 60,
                    thinkingLevel,
                    autonomy
                  });
                  notify(`Created automation "${name.trim()}"`);
                }
                await refresh();
                onClose();
              })
            }
          >
            {busy && <RotateCw size={13} className="spin" />}
            <span>{workflow ? 'Save' : 'Create automation'}</span>
          </button>
        </>
      }
    >
      <ErrorNote>{error}</ErrorNote>
      {!workflow && (
        <Field label="Target">
          <select
            value={workspace ? 'workspace_session' : 'repo_job'}
            onChange={(e) => {
              const next = e.target.value === 'workspace_session';
              setWorkspace(next);
              setTrigger(next ? 'schedule' : 'change_created');
              setAgentId('');
            }}
          >
            <option value="repo_job">Repo Job</option>
            <option value="workspace_session">Workspace Agent (Observer)</option>
          </select>
        </Field>
      )}
      <div className="form-grid-2">
        <Field label="Name">
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Review every new CR"
          />
        </Field>
        {workspace ? (
          <Field label="Scope">
            <select
              disabled={!!workflow}
              value={scope}
              onChange={(e) => {
                setScope(e.target.value);
                setAgentId('');
                setTier('propose');
                setConnection('');
                setModel('');
              }}
            >
              {isAdmin && <option value={GLOBAL}>Global workspace</option>}
              {state.projects.map((p: Item) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <Field label="Repository">
            <select value={repoId} disabled={Boolean(workflow)} onChange={(e) => setRepoId(e.target.value)}>
              {allReady.map((r: Item) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      <div className="form-grid-3">
        <Field label="Trigger">
          <select value={trigger} onChange={(e) => setTrigger(e.target.value)}>
            {workspace &&
              [
                'manual',
                'change_merged',
                'pipeline_settled',
                'pipeline_repair_threshold',
                'job_blocked',
                'check_regression'
              ].map((t) => (
                <option key={t} value={t}>
                  {t.replaceAll('_', ' ')}
                </option>
              ))}
            {triggers.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Agent definition">
          <select
            value={agentId}
            onChange={(e) => {
              setAgentId(e.target.value);
              setProfile(visibleAgents.find((a: Item) => a.id === e.target.value)?.capabilityProfile || 'observer');
            }}
          >
            <option value="">Default agent</option>
            {visibleAgents.map((a: Item) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </Field>
        {workspace ? (
          <Field label="Profile" hint="Automation tools are always capped by the Observer tier.">
            <select value={profile} onChange={(e) => setProfile(e.target.value)}>
              {capabilityProfiles.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </Field>
        ) : (
          <Field label="Mode">
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              {jobKinds.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.label}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      {workspace && (
        <>
          <div className="form-grid-2">
            <Field label="Connection">
              <select
                value={connectionId}
                onChange={(e) => {
                  setConnection(e.target.value);
                  setModel(options(e.target.value)[0]?.id || '');
                }}
              >
                <option value="">Agent or chat default</option>
                {connections.map((c: Item) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Model">
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                <option value="">Agent or chat default</option>
                {options(connectionId).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name || m.id}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Cooldown (minutes)">
              <input type="number" min={0} value={cooldown} onChange={(e) => setCooldown(Number(e.target.value))} />
            </Field>
            {trigger === 'pipeline_repair_threshold' && (
              <Field label="Minimum repair cycles">
                <input type="number" min={1} value={cycles} onChange={(e) => setCycles(Number(e.target.value))} />
              </Field>
            )}
            {trigger === 'schedule' && (
              <label>
                <input type="checkbox" checked={onlyActive} onChange={(e) => setOnlyActive(e.target.checked)} /> Only
                when active
              </label>
            )}
            {tier === 'auto_changes' && (
              <>
                <Field label="Max open changes per repo">
                  <input type="number" min={1} value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
                </Field>
                <Field label="Quiet hours (UTC)">
                  <input placeholder="22:00-06:00" value={quiet} onChange={(e) => setQuiet(e.target.value)} />
                </Field>
                <label>
                  <input type="checkbox" checked={idle} onChange={(e) => setIdle(e.target.checked)} /> Require idle repo
                </label>
              </>
            )}
          </div>
        </>
      )}
      {trigger === 'schedule' && (
        <Field label="Interval (minutes)" hint="Minimum 5 minutes.">
          <input
            type="number"
            min={5}
            value={intervalMinutes}
            onChange={(e) => setIntervalMinutes(Number(e.target.value))}
          />
        </Field>
      )}
      <Field label="Instructions">
        <textarea
          rows={4}
          required={!isPromptOptional}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={
            isPromptOptional
              ? 'Optional instructions executed when this trigger fires…'
              : 'Instructions executed when this trigger fires…'
          }
        />
      </Field>
      <div className="form-grid-2">
        <Field label="Thinking effort">
          <select value={thinkingLevel} onChange={(e) => setThinkingLevel(e.target.value)}>
            {thinkingLevels.map((v) => (
              <option key={v} value={v}>
                {thinkingLabel[v]} ({v})
              </option>
            ))}
          </select>
        </Field>
        {workspace ? (
          <Field label="Autonomy tier">
            <select value={tier} onChange={(e) => setTier(e.target.value)}>
              <option value="propose">Staged only</option>
              <option value="auto_safe">Auto-curate drafts and knowledge</option>
              {scope !== GLOBAL && <option value="auto_changes">Bounded change requests</option>}
            </select>
          </Field>
        ) : (
          <Field label="Autonomy">
            <select value={autonomy} onChange={(e) => setAutonomy(e.target.value)}>
              {autonomyModes.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
    </Modal>
  );
}

