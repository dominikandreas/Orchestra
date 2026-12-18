import React, { useEffect, useRef, useState } from 'react';
import { Check, GitPullRequest, RotateCw, ShieldAlert, Terminal } from 'lucide-react';
import { api, ago, lifetimeOptionsFor, namedPreviewTarget, previewSubdomainFieldHint, realProjectId, short, shortDigest, validatePreviewSubdomain, type Item } from '../lib';
import { ErrorNote, Field, Modal, Status, useSubmit, useWorkspace } from '../ui';
import { TerminalView } from '../terminal-view';

const DEFAULT_FALLBACK_IMAGE = 'oven/bun:1.4.5-debian';

export interface NewConsoleModalProps {
  defaultRepoId?: string;
  defaultChangeId?: string;
  defaultJobId?: string;
  defaultBranch?: string;
  defaultSha?: string;
  defaultName?: string;
  onCreated?: (consoleItem: Item) => void | Promise<void>;
  onClose: () => void;
}

export function NewConsoleModal({
  defaultRepoId,
  defaultChangeId,
  defaultJobId,
  defaultBranch,
  defaultSha,
  defaultName,
  onCreated,
  onClose
}: NewConsoleModalProps) {
  const { state, project, refresh, notify, go } = useWorkspace();
  const filterProject = realProjectId(project);
  const readyRepos = (state.repos || []).filter(
    (r: Item) => r.status === 'ready' && (!filterProject || r.projectId === filterProject)
  );
  const allReady = readyRepos.length
    ? readyRepos
    : (state.repos || []).filter((r: Item) => r.status === 'ready');

  const pinnedChange = defaultChangeId
    ? (state.changes || []).find((c: Item) => c.id === defaultChangeId)
    : undefined;
  const pinnedJob = defaultJobId
    ? (state.jobs || []).find((j: Item) => j.id === defaultJobId)
    : undefined;

  const initialRepoId =
    defaultRepoId ||
    pinnedChange?.repoId ||
    pinnedJob?.repoId ||
    allReady[0]?.id ||
    '';

  const [repoId, setRepoId] = useState(initialRepoId);
  const repo = (state.repos || []).find((r: Item) => r.id === repoId);

  const [branches, setBranches] = useState<string[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [branch, setBranch] = useState(
    defaultBranch ||
      pinnedChange?.source ||
      (pinnedJob?.sourceBranch && pinnedJob.sourceBranch !== 'auto' ? pinnedJob.sourceBranch : '') ||
      repo?.base ||
      'main'
  );
  const [sha, setSha] = useState(
    defaultSha || pinnedChange?.sourceSha || pinnedJob?.sourceSha || ''
  );
  const [customName, setCustomName] = useState(defaultName || '');
  const [previewSubdomain, setPreviewSubdomain] = useState('');
  const [networkMode, setNetworkMode] = useState<'bridge' | 'none'>('bridge');
  const [publishEnabled, setPublishEnabled] = useState(true);
  const [publishPort, setPublishPort] = useState<string>(String(repo?.port || 5173));
  const [portDirty, setPortDirty] = useState(false);
  const [lifetimeMinutes, setLifetimeMinutes] = useState<number>(60);
  const { busy, error, submit } = useSubmit();
  const subdomainMeta = previewSubdomainFieldHint(previewSubdomain, customName, state.previewOrigin, 'create', 'console');

  const isPinnedTarget = Boolean(defaultChangeId || defaultJobId);
  const reposRef = useRef(state.repos);
  reposRef.current = state.repos;
  const initialRepoRef = useRef(initialRepoId);

  useEffect(() => {
    if (!repoId || isPinnedTarget) return;
    let cancelled = false;
    setLoadingBranches(true);
    api(`/repos/${encodeURIComponent(repoId)}/inspect`)
      .then((insp) => {
        if (cancelled) return;
        const bList = Array.isArray(insp?.branches) ? insp.branches : [];
        setBranches(bList);
        const r = (reposRef.current || []).find((x: Item) => x.id === repoId);
        const keepDefaultBranch = Boolean(defaultBranch) && repoId === initialRepoRef.current;
        if (!keepDefaultBranch) {
          const preferred = r?.base || bList[0] || 'main';
          setBranch(bList.length && !bList.includes(preferred) ? bList[0] : preferred);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setBranches([]);
        const r = (reposRef.current || []).find((x: Item) => x.id === repoId);
        const keepDefaultBranch = Boolean(defaultBranch) && repoId === initialRepoRef.current;
        if (!keepDefaultBranch) {
          setBranch(r?.base || 'main');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingBranches(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId, isPinnedTarget, defaultBranch]);

  useEffect(() => {
    if (!portDirty && networkMode === 'bridge') {
      setPublishPort(String(repo?.port || 5173));
    }
  }, [repo?.port, portDirty, networkMode]);

  const resolvedImage =
    (pinnedJob?.image && String(pinnedJob.image)) ||
    (repo?.image && String(repo.image)) ||
    DEFAULT_FALLBACK_IMAGE;

  const consoleLifetimeOpts = lifetimeOptionsFor(60);

  const handleNetworkModeChange = (nextMode: 'bridge' | 'none') => {
    setNetworkMode(nextMode);
    if (nextMode === 'none') {
      setPublishEnabled(false);
      setPublishPort('');
    } else {
      setPublishEnabled(true);
      setPublishPort(String(repo?.port || 5173));
      setPortDirty(false);
    }
  };

  const handlePublishToggle = (checked: boolean) => {
    if (networkMode === 'none') return;
    setPublishEnabled(checked);
    if (checked && !publishPort.trim()) {
      setPublishPort(String(repo?.port || 5173));
    } else if (!checked) {
      setPublishPort('');
    }
  };

  const resolvedPortValue = (): number | null => {
    if (networkMode === 'none' || !publishEnabled) return null;
    const raw = Number(publishPort.trim());
    if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
      throw Error('Preview port must be an integer between 1 and 65535');
    }
    return raw;
  };

  return (
    <Modal
      title="New console"
      size="md"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !repoId}
            onClick={() =>
              void submit(async () => {
                const portPayload = resolvedPortValue();
                const trimmedSha = sha.trim();
                if (!isPinnedTarget && trimmedSha && !/^[0-9a-f]{40,64}$/i.test(trimmedSha)) {
                  throw Error('Commit SHA must be 40–64 hexadecimal characters');
                }
                const trimmedSubdomain = previewSubdomain.trim();
                let validatedSubdomain: string | undefined;
                if (trimmedSubdomain) {
                  const check = validatePreviewSubdomain(trimmedSubdomain);
                  if (!check.ok) throw Error(check.error);
                  if (check.value) validatedSubdomain = check.value;
                }
                const payload: Record<string, unknown> = {
                  repoId,
                  ...(defaultChangeId ? { changeId: defaultChangeId } : {}),
                  ...(defaultJobId ? { jobId: defaultJobId } : {}),
                  ...(!isPinnedTarget && branch.trim() ? { branch: branch.trim() } : {}),
                  ...(!isPinnedTarget && trimmedSha ? { sha: trimmedSha } : {}),
                  ...(customName.trim() ? { customName: customName.trim() } : {}),
                  ...(validatedSubdomain ? { previewSubdomain: validatedSubdomain } : {}),
                  networkMode,
                  publishPort: portPayload,
                  lifetimeMinutes
                };
                const res = await api('/consoles', 'POST', payload);
                await refresh();
                notify(res?.console?.status === 'running' ? 'Console ready' : 'Console started');
                onClose();
                if (onCreated && res?.console) {
                  await onCreated(res.console);
                } else if (res?.console?.id) {
                  go('consoles', res.console.id);
                }
              })
            }
          >
            {busy ? <RotateCw size={13} className="spin" /> : <Terminal size={13} />}
            <span>Start console</span>
          </button>
        </>
      }
    >
      <ErrorNote>{error}</ErrorNote>
      {!allReady.length && !repo && (
        <ErrorNote>No ready repositories available. Connect a repository first.</ErrorNote>
      )}

      {(defaultChangeId || defaultJobId) && (
        <div className="card padded stack-xs console-context-card">
          <div className="section-bar">
            <strong>{defaultChangeId ? 'Pinned Change Request' : 'Pinned Task Run'}</strong>
            {(defaultSha || pinnedChange?.sourceSha || pinnedJob?.sourceSha) && (
              <code>{short(defaultSha || pinnedChange?.sourceSha || pinnedJob?.sourceSha)}</code>
            )}
          </div>
          <div className="muted-meta">
            {defaultChangeId
              ? `${pinnedChange?.title || defaultChangeId} · branch ${pinnedChange?.source || defaultBranch || repo?.base || 'main'}`
              : `${pinnedJob?.title || defaultJobId} · branch ${defaultBranch || (pinnedJob?.sourceBranch && pinnedJob.sourceBranch !== 'auto' ? pinnedJob.sourceBranch : repo?.base || 'main')}`}
          </div>
          {defaultJobId && (pinnedJob?.image || pinnedJob?.imageId) && (
            <div className="muted-meta console-image-meta">
              Recorded task image: <code>{pinnedJob.image || resolvedImage}</code>
              {pinnedJob.imageId && (
                <>
                  {' · '}
                  <code title={pinnedJob.imageId}>{shortDigest(pinnedJob.imageId)}</code>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <Field label="Repository">
        <select
          aria-label="Repository"
          value={repoId}
          disabled={(!allReady.length && !repo) || isPinnedTarget}
          onChange={(e) => {
            setRepoId(e.target.value);
            setPortDirty(false);
          }}
        >
          {!allReady.some((r: Item) => r.id === repoId) && repo && (
            <option value={repo.id}>{repo.name}</option>
          )}
          {allReady.map((r: Item) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </Field>

      {!isPinnedTarget && (
        <div className="form-grid-2">
          <Field label="Branch" hint="Detached worktree starts at this branch HEAD.">
            {loadingBranches ? (
              <div className="muted-meta">Loading branches…</div>
            ) : branches.length > 0 ? (
              <select aria-label="Branch" value={branch} onChange={(e) => setBranch(e.target.value)}>
                {branch && !branches.includes(branch) && (
                  <option value={branch}>{branch}</option>
                )}
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                    {b === repo?.base ? ' (default)' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <input
                aria-label="Branch"
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                placeholder={repo?.base || 'main'}
              />
            )}
          </Field>

          <Field label="Commit SHA (optional)" hint="Pin a specific 40-char commit.">
            <input
              aria-label="Commit SHA"
              value={sha}
              onChange={(e) => setSha(e.target.value)}
              placeholder="Optional full commit SHA"
            />
          </Field>
        </div>
      )}

      <Field label="Custom label (optional)" hint="Friendly name for identifying this console.">
        <input
          aria-label="Custom label"
          value={customName}
          onChange={(e) => setCustomName(e.target.value)}
          placeholder={repo?.name ? `e.g. ${repo.name}-debug` : 'e.g. debug-shell'}
        />
      </Field>

      <Field label="Preview subdomain (optional)" hint={subdomainMeta.hint}>
        <input
          aria-label="Preview subdomain"
          value={previewSubdomain}
          onChange={(e) => setPreviewSubdomain(e.target.value)}
          placeholder="e.g. dev-preview"
          spellCheck={false}
          autoCapitalize="none"
        />
      </Field>

      <div className="form-grid-2">
        <Field label="Network mode">
          <select
            aria-label="Network mode"
            value={networkMode}
            onChange={(e) => handleNetworkModeChange(e.target.value as 'bridge' | 'none')}
          >
            <option value="bridge">Bridge (network &amp; preview)</option>
            <option value="none">None (offline / isolated)</option>
          </select>
        </Field>

        <Field label="Idle auto-stop" hint="Stops automatically after inactivity.">
          <select
            aria-label="Idle auto-stop"
            value={lifetimeMinutes}
            onChange={(e) => setLifetimeMinutes(Number(e.target.value))}
          >
            {consoleLifetimeOpts.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <div className="console-port-row">
        <label className="console-port-toggle">
          <input
            type="checkbox"
            aria-label="Expose preview port"
            checked={networkMode === 'bridge' && publishEnabled}
            disabled={networkMode === 'none'}
            onChange={(e) => handlePublishToggle(e.target.checked)}
          />
          <span>Expose preview port</span>
        </label>
        <input
          type="number"
          aria-label="Preview port"
          min={1}
          max={65535}
          disabled={networkMode === 'none' || !publishEnabled}
          value={networkMode === 'none' || !publishEnabled ? '' : publishPort}
          placeholder={networkMode === 'none' ? 'Disabled (offline)' : String(repo?.port || 5173)}
          onChange={(e) => {
            setPortDirty(true);
            setPublishPort(e.target.value);
          }}
        />
      </div>

      <div className="muted-meta console-image-preview">
        Resolved image: <code>{resolvedImage}</code>
        {pinnedJob?.imageId && (
          <>
            {' '}
            (<code title={pinnedJob.imageId}>{shortDigest(pinnedJob.imageId)}</code>)
          </>
        )}
      </div>
    </Modal>
  );
}

export function ConfigureConsoleModal({
  consoleItem,
  onSaved,
  onClose
}: {
  consoleItem: Item;
  onSaved?: (updated: Item) => void | Promise<void>;
  onClose: () => void;
}) {
  const { state, refresh, notify } = useWorkspace();
  const repo = (state.repos || []).find((r: Item) => r.id === consoleItem.repoId);
  const [customName, setCustomName] = useState(consoleItem.customName || '');
  const [previewSubdomain, setPreviewSubdomain] = useState(consoleItem.previewSubdomain || '');
  const [subdomainDirty, setSubdomainDirty] = useState(false);
  const [lifetimeMinutes, setLifetimeMinutes] = useState<number>(
    consoleItem.lifetimeMinutes ?? 60
  );
  const { busy, error, submit } = useSubmit();
  const consoleLifetimeOpts = lifetimeOptionsFor(60);
  const subdomainMeta = previewSubdomainFieldHint(previewSubdomain, customName, state.previewOrigin, 'edit', 'console');
  const currentTarget = namedPreviewTarget(consoleItem.previewSubdomain, state.previewOrigin);

  return (
    <Modal
      title="Configure console"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() =>
              void submit(async () => {
                let previewSubdomainPatch: string | null | undefined;
                if (subdomainDirty) {
                  const trimmedSubdomain = previewSubdomain.trim();
                  if (!trimmedSubdomain) {
                    if (consoleItem.previewSubdomain) previewSubdomainPatch = null;
                  } else {
                    const check = validatePreviewSubdomain(trimmedSubdomain);
                    if (!check.ok) throw Error(check.error);
                    if (check.value !== (consoleItem.previewSubdomain ?? null)) {
                      previewSubdomainPatch = check.value;
                    }
                  }
                }
                const updated = await api(`/consoles/${encodeURIComponent(consoleItem.id)}`, 'PATCH', {
                  customName: customName.trim() || null,
                  ...(previewSubdomainPatch !== undefined ? { previewSubdomain: previewSubdomainPatch } : {}),
                  lifetimeMinutes
                });
                await refresh();
                if (onSaved) await onSaved(updated);
                notify('Console updated');
                onClose();
              })
            }
          >
            {busy ? <RotateCw size={13} className="spin" /> : <Check size={13} />}
            <span>Save changes</span>
          </button>
        </>
      }
    >
      <ErrorNote>{error}</ErrorNote>
      <div className="card padded stack-xs">
        <div className="section-bar">
          <strong>{repo?.name || 'Console'}</strong>
          <Status value={consoleItem.status} />
        </div>
        <div className="muted-meta">
          Branch <code>{consoleItem.branch || repo?.base || 'main'}</code>
          {consoleItem.sha && (
            <>
              {' · '}
              Commit <code>{short(consoleItem.sha)}</code>
            </>
          )}
          {' · '}Created {ago(consoleItem.created)}
        </div>
        {consoleItem.name && (
          <div className="muted-meta">
            Container: <code>{consoleItem.name}</code>
          </div>
        )}
        {consoleItem.image && (
          <div className="muted-meta">
            Image: <code>{consoleItem.image}</code>
            {consoleItem.imageId && (
              <>
                {' · '}
                <code title={consoleItem.imageId}>{shortDigest(consoleItem.imageId)}</code>
              </>
            )}
          </div>
        )}
        {consoleItem.path && (
          <div className="muted-meta">
            Worktree: <code>{consoleItem.path}</code>
          </div>
        )}
        {currentTarget && (
          <div className="muted-meta">
            Preview host: <code>{currentTarget.host}</code>
          </div>
        )}
      </div>

      <Field label="Custom label" hint="Optional recognizable name for this console.">
        <input
          aria-label="Custom label"
          value={customName}
          onChange={(e) => setCustomName(e.target.value)}
          placeholder={repo?.name || 'Console name'}
        />
      </Field>

      <Field label="Preview subdomain (optional)" hint={subdomainMeta.hint}>
        <input
          aria-label="Preview subdomain"
          value={previewSubdomain}
          onChange={(e) => {
            setSubdomainDirty(true);
            setPreviewSubdomain(e.target.value);
          }}
          placeholder="e.g. dev-preview"
          spellCheck={false}
          autoCapitalize="none"
        />
      </Field>

      <Field
        label="Idle auto-stop"
        hint="Container stops automatically after inactivity. Choose infinite to disable auto-stop."
      >
        <select
          aria-label="Idle auto-stop"
          value={lifetimeMinutes}
          onChange={(e) => setLifetimeMinutes(Number(e.target.value))}
        >
          {consoleLifetimeOpts.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </Field>
    </Modal>
  );
}

export function CreateChangeFromConsoleModal({
  consoleItem,
  onClose
}: {
  consoleItem: Item;
  onClose: () => void;
}) {
  const { state, refresh, notify, go } = useWorkspace();
  const repo = (state.repos || []).find((r: Item) => r.id === consoleItem.repoId);
  const defaultTitle =
    consoleItem.customName ||
    `Console changes (${consoleItem.branch || repo?.base || 'main'})`;
  const [title, setTitle] = useState(defaultTitle);
  const [target, setTarget] = useState(repo?.base || 'main');
  const [branches, setBranches] = useState<string[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const { busy, error, submit } = useSubmit();
  const repoBaseRef = useRef(repo?.base);
  repoBaseRef.current = repo?.base;

  useEffect(() => {
    if (!consoleItem.repoId) return;
    let cancelled = false;
    setLoadingBranches(true);
    api(`/repos/${encodeURIComponent(consoleItem.repoId)}/inspect`)
      .then((insp) => {
        if (cancelled) return;
        const bList = Array.isArray(insp?.branches) ? insp.branches : [];
        setBranches(bList);
        if (bList.length) {
          const base = repoBaseRef.current;
          const fallback = base && bList.includes(base) ? base : bList[0];
          setTarget((prev: string) => (bList.includes(prev) ? prev : fallback));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingBranches(false);
      });
    return () => {
      cancelled = true;
    };
  }, [consoleItem.repoId]);

  return (
    <Modal
      title="Create change request"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !title.trim() || !target.trim()}
            onClick={() =>
              void submit(async () => {
                const res = await api(
                  `/consoles/${encodeURIComponent(consoleItem.id)}/create-change`,
                  'POST',
                  {
                    title: title.trim(),
                    target: target.trim()
                  }
                );
                await refresh();
                notify('Change request created');
                onClose();
                if (res?.change?.id) {
                  go('changes', res.change.id);
                }
              })
            }
          >
            {busy ? <RotateCw size={13} className="spin" /> : <GitPullRequest size={13} />}
            <span>Create change request</span>
          </button>
        </>
      }
    >
      <ErrorNote>{error}</ErrorNote>
      <Field label="Title" hint="Commits any uncommitted console changes onto a new branch.">
        <input
          aria-label="Title"
          required
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Describe your console changes"
        />
      </Field>
      <Field label="Target branch" hint="Branch this change request will merge into.">
        {loadingBranches ? (
          <div className="muted-meta">Loading branches…</div>
        ) : branches.length > 0 ? (
          <select
            aria-label="Target branch"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            {branches.map((b) => (
              <option key={b} value={b}>
                {b}
                {b === repo?.base ? ' (default)' : ''}
              </option>
            ))}
          </select>
        ) : (
          <input
            aria-label="Target branch"
            required
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder={repo?.base || 'main'}
          />
        )}
      </Field>
    </Modal>
  );
}

export function DeploymentTerminalModal({
  deployment,
  repoName,
  onClose
}: {
  deployment: Item;
  repoName?: string;
  onClose: () => void;
}) {
  const { state } = useWorkspace();
  const liveDeployment =
    (state.deployments || state.previews || []).find((d: Item) => d.id === deployment.id) ||
    deployment;
  const titleName = liveDeployment.customName || repoName || 'Deployment';
  const branch = liveDeployment.branch || 'main';

  return (
    <Modal title={`Shell: ${titleName} (${branch})`} size="xl" onClose={onClose}>
      <div className="note note-warn deployment-shell-warning" role="alert">
        <ShieldAlert size={16} />
        <div>
          <strong>Live deployment container</strong> — edits inside this shell are ephemeral and
          may reset on branch updates or container restarts.
        </div>
      </div>
      <div className="terminal-modal-wrap">
        <TerminalView
          targetKind="deployment"
          targetId={liveDeployment.id}
          targetStatus={liveDeployment.status}
        />
      </div>
    </Modal>
  );
}
