import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectSetupResponse, SetupVerificationResult, StoredKnowledgeProposal } from '../../shared/project-setup';
import { autonomyModes, emitInvalidate, onInvalidate, repoSourceMeta } from '../lib';
import type { ContextInspectorProps } from './context-inspector-parts';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import {
  buildFollowUpPrompt, buildQuestionReplyPrompt, buildReanalyzePrompt, buildVerificationFixPrompt,
  countApplicablePending, isRepoDraftDirty, mergeRepoDraft, normalizeEvidence, repoFieldDiffers,
  type Evidence, type RepoDraft, type SetupRepo
} from './setup-blueprint-helpers';
import './workspace-setup.css';

type Props = Pick<ContextInspectorProps, 'api' | 'turns' | 'canEdit' | 'isAdmin' | 'onUsePrompt' |
  'onOpenProject' | 'onOpenExternalDeployment'> & {
  projectId: string;
  onPendingCountChange: (count: number) => void;
};
const kinds = ['projectSetups', 'repos', 'deployments', 'externalDeployments', 'projects'];
const fields = {
  base: 'Base branch', image: 'Container image', testCommand: 'Test command', previewCommand: 'Preview command',
  port: 'Port', autonomy: 'Autonomy', requireReview: 'Require review'
};
const fieldNames = Object.keys(fields) as (keyof RepoDraft)[];

function EvidenceDisclosure({ evidence }: { evidence?: Evidence }) {
  const [open, setOpen] = useState(false);
  const refs = normalizeEvidence(evidence);
  if (!refs.length) return null;
  return <div className="ws-setup-evidence">
    <button aria-expanded={open} onClick={() => setOpen(!open)}>Why?</button>
    {open && <ul>{refs.map(({ label, note }, i) => <li key={i}><code>{label}</code>{note && ` — ${note}`}</li>)}</ul>}
  </div>;
}

function Status({ value }: { value: string }) {
  return <span className="ws-setup-chip" data-status={value}>{value[0].toUpperCase() + value.slice(1)}</span>;
}

function Verification({ result, draft, onFix }: { result: SetupVerificationResult; draft: RepoDraft; onFix?: () => void }) {
  const previous = result.command !== (result.kind === 'test' ? draft.testCommand : draft.previewCommand) ||
    result.branch !== draft.base || (draft.image && result.image !== draft.image) || result.port !== draft.port;
  const failed = result.status === 'failed';
  const [expanded, setExpanded] = useState(failed);
  return <div className="ws-setup-result" data-status={result.status}>
    {previous && <p>Previous settings · Run again to check this draft.</p>}
    <strong role="status">{result.status === 'running' ? 'Running…' : failed ? 'Failed' : 'Passed'}</strong>
    {result.httpStatus != null && ` · HTTP ${result.httpStatus}`}
    {result.exitCode != null && ` · exit ${result.exitCode}`}
    {result.error && <p>{result.error}</p>}
    {result.output && <>
      <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide output' : 'Show output'}</button>
      {expanded && <pre>{result.output}</pre>}
    </>}
    {failed && onFix && <button onClick={onFix}>Ask assistant to fix</button>}
  </div>;
}

// Only retain edits; untouched cards always reflect the latest server snapshot.
function useDrafts<T>() {
  const [drafts, setDrafts] = useState(new Map<string, T>());
  function update(key: string, value?: T) {
    setDrafts(previous => {
      const next = new Map(previous);
      if (value === undefined) next.delete(key);
      else next.set(key, value);
      return next;
    });
  }
  return { drafts, update };
}

export function SetupBlueprintPanel({ projectId, api, turns, canEdit, isAdmin = false, onUsePrompt,
  onOpenProject, onOpenExternalDeployment, onPendingCountChange }: Props) {
  const path = `/projects/${encodeURIComponent(projectId)}/setup`;
  const [data, setData] = useState<ProjectSetupResponse>();
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [verifying, setVerifying] = useState('');
  const repos = useDrafts<RepoDraft>();
  const knowledge = useDrafts<string>();
  const external = useDrafts<{ name: string; prompt: string }>();
  const [editing, setEditing] = useState('');
  const generation = useRef<symbol | null>(null);
  const reload = useCallback(async () => {
    const request = Symbol();
    generation.current = request;
    try {
      const response: ProjectSetupResponse = await api(path);
      if (generation.current !== request) return;
      setData(response);
      setLoadError('');
      onPendingCountChange(response.readiness.pendingProposalsCount);
    } catch (e) {
      if (generation.current === request) setLoadError(String(e));
    }
  }, [api, path, onPendingCountChange]);
  const settled = turns.filter(t => !['running', 'queued'].includes(t.status)).length;
  useEffect(() => {
    void reload();
    const unsubscribe = onInvalidate(kinds, reload);
    return () => { unsubscribe(); generation.current = null; };
  }, [reload, settled]);
  const running = data && Object.values(data.setup.verifications).some(v => v.status === 'running');
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, [running, reload]);

  const prompt = canEdit ? onUsePrompt : undefined;
  const header = <>
    <div className="ws-setup-row">
      <h3>Project Blueprint</h3>
      <button onClick={reload}>Refresh</button>
      {prompt && <button onClick={() => prompt(buildReanalyzePrompt())}>Re-analyze</button>}
    </div>
    {(error || loadError) && <div role="alert">{error || loadError}</div>}
  </>;
  if (!data) return <>{header}{!loadError && 'Loading blueprint…'}</>;
  const { setup, readiness } = data;
  const applicable = countApplicablePending(setup, { isAdmin, canEdit });
  const repoName = (id: string) => String(data.repos.find(r => r.id === id)?.name || id);
  const draftFor = (repo: SetupRepo) => repos.drafts.get(repo.id) ?? mergeRepoDraft(repo, setup.repos[repo.id]);
  const post = (action: string, body: object) => api(`${path}/${action}`, 'POST', body);

  async function mutate(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      // Also refresh after a partially successful batch.
      setBusy(false);
      emitInvalidate({ kinds });
    }
  }
  function dismiss(target: 'repo' | 'knowledge' | 'external', key: string, status: string) {
    if (status !== 'proposed' && status !== 'dismissed') return null;
    const dismissed = status === 'proposed';
    return <button onClick={() => mutate(async () => {
      await post('dismiss', { target, key, dismissed });
      if (target === 'repo') repos.update(key);
      if (target === 'external') external.update(key);
      if (target === 'knowledge') { knowledge.update(key); setEditing(''); }
    })}>{dismissed ? 'Dismiss' : target === 'repo' ? 'Restore proposal' : 'Restore'}</button>;
  }
  async function saveRepo(repo: SetupRepo) {
    const draft = draftFor(repo);
    if (!draft.image && mergeRepoDraft(repo, setup.repos[repo.id]).image) {
      throw new Error('Enter a container image for ' + repoName(repo.id));
    }
    const overrides = { ...draft, image: draft.image || undefined };
    if (setup.repos[repo.id]?.status === 'proposed') await post('apply-repo', { repoId: repo.id, overrides });
    else await api(`/repos/${encodeURIComponent(repo.id)}`, 'PATCH', overrides);
    repos.update(repo.id);
  }
  async function saveKnowledge(item: StoredKnowledgeProposal, expectedRevision: string) {
    const content = knowledge.drafts.get(item.path) ?? item.content;
    const saved = await post('apply-knowledge', { path: item.path, content, expectedRevision });
    knowledge.update(item.path);
    setEditing('');
    return saved;
  }
  async function applyAll() {
    if (!data) return;
    if (isAdmin) for (const repo of data.repos) {
      if (setup.repos[repo.id]?.status === 'proposed') await saveRepo(repo);
    }
    let latestRevision = data.knowledge.revision;
    if (canEdit) for (const item of Object.values(setup.knowledge)) {
      if (item.status !== 'proposed') continue;
      const saved = await saveKnowledge(item, latestRevision);
      latestRevision = saved?.revision || latestRevision;
    }
  }

  function renderRepo(repo: SetupRepo) {
    const proposal = setup.repos[repo.id];
    const baseline = mergeRepoDraft(repo, proposal);
    const draft = draftFor(repo);
    const update = (patch: Partial<RepoDraft>) => {
      const next = { ...draft, ...patch };
      repos.update(repo.id, isRepoDraftDirty(next, baseline) ? next : undefined);
    };
    const general = Object.entries(proposal?.evidence ?? {}).filter(([key]) => !Object.hasOwn(fields, key)).flatMap(([, refs]) => refs);
    const verify = (kind: 'test' | 'preview') => {
      const key = `${repo.id}:${kind}`;
      const command = kind === 'test' ? draft.testCommand : draft.previewCommand;
      const result = setup.verifications[key];
      return <>
        <button disabled={!isAdmin || !command.trim() || repo.status !== 'ready' || result?.status === 'running'}
          onClick={() => mutate(async () => {
            setVerifying(key);
            try {
              const result: SetupVerificationResult = await post('verify', {
                repoId: repo.id, kind, command, image: draft.image || undefined, port: draft.port, branch: draft.base
              });
              setData(current => current && ({ ...current, setup: { ...current.setup,
                verifications: { ...current.setup.verifications, [key]: result }
              } }));
            } finally { setVerifying(''); }
          })}>{kind === 'test' ? 'Test in container' : 'Test preview'}</button>
        {verifying === key ? <strong role="status">Running…</strong> : result &&
          <Verification key={`${result.runId}:${result.status}`} result={result} draft={draft}
            onFix={prompt && (() => prompt(buildVerificationFixPrompt(repoName(repo.id), result)))} />}
      </>;
    };
    return <article className="ws-setup-card" key={repo.id}>
      <div className="ws-setup-row">
        <h4>{repoName(repo.id)}</h4><span className="ws-setup-chip">{repoSourceMeta(repo).label}</span>
        <Status value={proposal?.status ?? (readiness.unconfiguredRepoIds.includes(repo.id) ? 'Needs setup' : 'Configured')} />
      </div>
      {proposal?.stack?.length ? <p>Stack: {proposal.stack.join(', ')}</p> : null}
      {proposal?.dependencies?.length ? <p>Dependencies: {proposal.dependencies.join(', ')}</p> : null}
      {proposal?.ciDetected && <p>CI: {proposal.ciDetected}</p>}
      {proposal?.summary && <p>{proposal.summary}</p>}
      {proposal?.notes?.map((note, i) => <p key={i}>{note}</p>)}
      <EvidenceDisclosure evidence={general} />
      {fieldNames.map(field => <div key={field} className="ws-setup-field" data-changed={repoFieldDiffers(field, draft, repo)}>
        <label>{fields[field]}
          {field === 'requireReview' ? <input type="checkbox" disabled={!isAdmin} checked={draft.requireReview}
            onChange={e => update({ requireReview: e.target.checked })} /> : field === 'autonomy' ?
            <select disabled={!isAdmin} value={draft.autonomy} onChange={e => update({ autonomy: e.target.value })}>
              {autonomyModes.map(mode => <option key={mode.value} value={mode.value}>{mode.label}</option>)}
            </select> : field === 'port' ?
            <input disabled={!isAdmin} type="number" min={1} max={65535} value={draft.port || ''}
              onChange={e => update({ port: Number(e.target.value) })} /> :
            <input disabled={!isAdmin} value={draft[field]} onChange={e => update({ [field]: e.target.value })} />}
        </label>
        <EvidenceDisclosure evidence={proposal?.evidence?.[field]} />
        {field === 'testCommand' && verify('test')}
        {field === 'port' && verify('preview')}
      </div>)}
      <div className="ws-setup-row">
        {isAdmin && (proposal?.status === 'proposed' || (proposal?.status !== 'dismissed' && isRepoDraftDirty(draft, baseline))) &&
          <button className="ws-setup-primary" onClick={() => mutate(() => saveRepo(repo))}>
            {proposal?.status === 'proposed' ? 'Apply settings' : 'Save settings'}
          </button>}
        {isAdmin && proposal && dismiss('repo', repo.id, proposal.status)}
        {canEdit && repo.status === 'ready' && !!String(repo.previewCommand ?? '').trim() &&
          <button onClick={() => mutate(() => api('/deployments', 'POST', { repoId: repo.id }))}>Launch preview</button>}
      </div>
    </article>;
  }

  return <>{header}
    <fieldset className="ws-setup-content" disabled={busy} aria-busy={busy}>
      <div className="ws-setup-row">
        <span className="ws-setup-chip">{readiness.configuredRepos} / {readiness.totalRepos} repos configured</span>
        <span className="ws-setup-chip">Knowledge {readiness.hasKnowledge ? 'ready' : 'empty'}</span>
        <span className="ws-setup-chip">{readiness.pendingProposalsCount} pending</span>
        {applicable > 0 && <button className="ws-setup-primary" onClick={() => mutate(applyAll)}>Apply all ({applicable})</button>}
      </div>
      {!readiness.needsSetup && readiness.totalRepos > 0 && <div className="ws-setup-card">
        <h4>Project ready</h4>
        <div className="ws-setup-row">
          {onOpenProject && <button onClick={onOpenProject}>Open project hub</button>}
          {prompt && <button onClick={() => prompt('Help me start the first task for this project: ')}>Start first task</button>}
        </div>
      </div>}
      {setup.summary && <p>{setup.summary}</p>}
      {setup.questions?.map((question, i) => prompt ? <button key={i} className="ws-setup-chip"
        onClick={() => prompt(buildQuestionReplyPrompt(question))}>{question}</button> : <p key={i}>{question}</p>)}
      <h3>Repositories</h3>
      {!data.repos.length ? <div>No repositories yet. {onOpenProject && <button onClick={onOpenProject}>Open project hub</button>}</div> :
        !isAdmin && <p>Admin access required to edit repository settings, verify commands or start onboarding.</p>}
      {data.repos.map(renderRepo)}
      <h3>Project Knowledge</h3>
      <p>{data.knowledge.hasKnowledge ? 'Ready' : 'Empty'} · {data.knowledge.files.length} files · {data.knowledge.revision.slice(0, 8)}</p>
      {Object.values(setup.knowledge).map(item => {
        const content = knowledge.drafts.get(item.path) ?? item.content;
        const editable = canEdit && item.status === 'proposed';
        return <article className="ws-setup-card" key={item.path}>
          <div className="ws-setup-row"><h4>{item.path}</h4><Status value={item.status} /></div>
          {item.summary && <p>{item.summary}</p>}
          <EvidenceDisclosure evidence={item.evidence} />
          {editable && <div className="ws-setup-row">
            <button aria-pressed={editing !== item.path} onClick={() => setEditing('')}>Preview</button>
            <button aria-pressed={editing === item.path} onClick={() => setEditing(item.path)}>Edit</button>
          </div>}
          {editable && editing === item.path ? <textarea aria-label={item.path} value={content} rows={10}
            onChange={e => knowledge.update(item.path, e.target.value === item.content ? undefined : e.target.value)} /> :
            <WorkspaceMarkdown>{content}</WorkspaceMarkdown>}
          {canEdit && <div className="ws-setup-row">
            {editable && <button className="ws-setup-primary" onClick={() => mutate(() => saveKnowledge(item, data.knowledge.revision))}>
              Save to project knowledge
            </button>}
            {dismiss('knowledge', item.path, item.status)}
          </div>}
        </article>;
      })}
      <h3>External Deployments</h3>
      {data.externalDeployments.map(d => <button key={d.id} disabled={!onOpenExternalDeployment}
        onClick={() => onOpenExternalDeployment?.(d.id)}>{String(d.name || d.id)} · {String(d.status || '')}</button>)}
      {Object.values(setup.externalDeployments).map(item => {
        const draft = external.drafts.get(item.id) ?? { name: item.name, prompt: item.prompt };
        const editable = isAdmin && item.status === 'proposed';
        const change = (next: typeof draft) => external.update(item.id,
          next.name === item.name && next.prompt === item.prompt ? undefined : next);
        return <article key={item.id} className="ws-setup-card">
          <div className="ws-setup-row"><h4>{item.name}</h4><span className="ws-setup-chip">{repoName(item.repoId)}</span>
            <Status value={item.status} /></div>
          <p>{item.reason}</p>
          <EvidenceDisclosure evidence={item.evidence} />
          {editable ? <>
            <label>Name<input value={draft.name} onChange={e => change({ ...draft, name: e.target.value })} /></label>
            <label>Prompt<textarea rows={5} value={draft.prompt} onChange={e => change({ ...draft, prompt: e.target.value })} /></label>
          </> : <p>{item.prompt}</p>}
          <div className="ws-setup-row">
            {editable && <button onClick={() => mutate(async () => {
              await post('start-external', { suggestionId: item.id, ...draft });
              external.update(item.id);
            })}>Start onboarding</button>}
            {isAdmin && dismiss('external', item.id, item.status)}
            {item.status === 'started' && item.deploymentId && onOpenExternalDeployment &&
              <button onClick={() => onOpenExternalDeployment(item.deploymentId!)}>Open external deployment</button>}
          </div>
          <small>Deployment requires exact-digest approval in Deployments.</small>
        </article>;
      })}
      <h3>Follow-up Improvements</h3>
      {setup.followUps.map(item => <article key={item.id} className="ws-setup-card">
        <div className="ws-setup-row"><h4>{item.title}</h4>{item.repoId && <span className="ws-setup-chip">{repoName(item.repoId)}</span>}</div>
        <p>{item.description}</p>
        <EvidenceDisclosure evidence={item.evidence} />
        {prompt && <button onClick={() => prompt(buildFollowUpPrompt(item, item.repoId && repoName(item.repoId)))}>Create change request</button>}
      </article>)}
    </fieldset>
  </>;
}
