import React, { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api, type Item } from '../lib';
import { ErrorNote, Field, Modal, Segmented, Spinner, useSubmit, useWorkspace } from '../ui';
import { deriveProjectNameFromRepo, deriveRepoNameFromSource, launchProjectSetup } from '../project-setup-client';
import { GitHubRepoPicker } from './github-repo-picker';
import { McpServerModal } from './mcp-server-modal';

type RepoRow = {
  mode: 'connect' | 'create';
  source: string;
  name: string;
  base: string;
  customName?: boolean;
  customSource?: boolean;
  status: 'pending' | 'importing' | 'ready' | 'error';
  error?: string;
};
const blank = (): RepoRow => ({ mode: 'connect', name: '', source: '', base: '', status: 'pending' });
const populated = (row: RepoRow) => row.source.trim() || row.name.trim() || row.base.trim();

export function ProjectMode({ guided, locked, onChange }: {
  guided: boolean; locked: boolean; onChange: (guided: boolean) => void;
}) {
  return <fieldset className="setup-mode" disabled={locked}>
    <Segmented value={guided ? 'guided' : 'manual'} onChange={v => onChange(v === 'guided')}
      options={[{ value: 'guided', label: 'Guided setup' }, { value: 'manual', label: 'Quick manual' }]} />
  </fieldset>;
}

export function GuidedProjectModal({ onClose, onManual }: { onClose: () => void; onManual: () => void }) {
  const { state, refresh, setProject, go } = useWorkspace();
  const { busy, error, submit } = useSubmit();
  const [rows, setRows] = useState([blank()]);
  const [customName, setCustomName] = useState<string>();
  const [goal, setGoal] = useState('');
  const [createdProject, setCreatedProject] = useState<Item>();
  const [pickerRow, setPickerRow] = useState<number | null>(null);
  const [connectGhOpen, setConnectGhOpen] = useState(false);
  const name = createdProject?.name ?? customName ?? deriveProjectNameFromRepo(rows[0].name);
  const targets = rows.filter(row => createdProject ? row.status === 'error' : populated(row));
  const invalid = targets.some(row => !row.name.trim() || !row.source.trim());

  function patch(index: number, values: Partial<RepoRow>) {
    setRows(prev => prev.map((row, i) => i === index ? { ...row, ...values } : row));
  }

  function close() {
    if (busy) return;
    if (!createdProject) return onClose();
    void submit(async () => {
      await refresh();
      setProject(createdProject.id);
      onClose();
    });
  }

  function launch(projectId: string) {
    return launchProjectSetup({ api, projectId, goal: goal.trim(), stateConnections: state.connections, refresh,
      onOpenSession: (id, project, query) => {
        setProject(project);
        onClose();
        go('chat', id, { project, ...query });
      }
    });
  }

  async function createAndImport() {
    const project = createdProject ?? await api('/projects', 'POST', { name: name.trim() });
    setCreatedProject(project);
    let failed = false;
    for (const row of targets) {
      const index = rows.indexOf(row);
      patch(index, { status: 'importing', error: undefined });
      try {
        const base = row.base.trim();
        await api('/repos', 'POST', { projectId: project.id, source: row.source.trim(), name: row.name.trim(),
          ...(base ? { base } : {}), createLocal: row.mode === 'create' });
        patch(index, { status: 'ready' });
      } catch (e) {
        failed = true;
        patch(index, { status: 'error', error: (e as Error).message });
      }
    }
    if (!failed) await launch(project.id);
  }

  return <><Modal title="New project" size="lg" onClose={close} footer={
    <div className="setup-actions">
      <button className="btn" disabled={busy} onClick={close}>Cancel</button>
      {busy && <span role="status"><Spinner/> Setting up project…</span>}
      {createdProject && !busy && <button className="btn" onClick={() => void submit(() => launch(createdProject.id))}>
        Continue to setup assistant
      </button>}
      {(!createdProject || targets.length > 0) && <button className="btn btn-primary" disabled={busy || !name.trim() || invalid}
        onClick={() => void submit(createAndImport)}>
        {createdProject ? 'Retry failed' : targets.length ? 'Create & analyze' : 'Create & start setup'}
      </button>}
    </div>
  }>
    <ProjectMode guided locked={busy || !!createdProject} onChange={guided => { if (!guided) onManual(); }} />
    <ErrorNote>{error}</ErrorNote>
    <div className="setup-actions">
      <strong>Repositories</strong>
      {!createdProject && <button className="btn btn-sm" disabled={busy} onClick={() => setRows([...rows, blank()])}>
        <Plus size={13}/>Add repository
      </button>}
    </div>
    <small className="field-hint">Leave repositories blank to start without code and connect repositories later.</small>
    {rows.map((row, i) => {
      const create = row.mode === 'create';
      const canPickRepo = !create && (!createdProject || row.status === 'error');
      const nameField = <Field label="Repository name"><input placeholder="my-service" value={row.name} onChange={e => {
        const name = e.target.value;
        const slug = name.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-');
        patch(i, { name, customName: true, ...(create && !row.customSource ? { source: slug ? `~/dev/${slug}` : '' } : {}) });
      }}/></Field>;
      return <fieldset className="setup-row" key={i} disabled={busy || (!!createdProject && row.status !== 'error')}>
        <div className="setup-actions">
          <Segmented size="sm" value={row.mode} options={[{ value: 'connect', label: 'Connect' }, { value: 'create', label: 'Create' }]}
            onChange={mode => { if (mode !== row.mode) { if (pickerRow === i) setPickerRow(null); patch(i, { ...blank(), mode, status: row.status, customName: false, customSource: false }); } }}/>
          {canPickRepo && (
            <GitHubRepoPicker
              projectId={createdProject?.id}
              part="trigger"
              open={pickerRow === i}
              onOpenChange={open => setPickerRow(open ? i : null)}
              onSelect={() => {}}
              onConnectGitHub={() => setConnectGhOpen(true)}
              disabled={busy}
            />
          )}
          <span role="status" className={`setup-chip ${row.status}`}>{row.status}</span>
          {!createdProject && <button className="icon-btn" aria-label={rows.length === 1 ? 'Clear repository' : 'Remove repository'}
            onClick={() => { if (pickerRow === i) setPickerRow(null); setRows(rows.length === 1 ? [blank()] : rows.filter((_, n) => n !== i)); }}><Trash2 size={14}/></button>}
        </div>
        {canPickRepo && (
          <GitHubRepoPicker
            projectId={createdProject?.id}
            part="panel"
            open={pickerRow === i}
            onOpenChange={open => setPickerRow(open ? i : null)}
            onSelect={repo => {
              patch(i, {
                source: repo.url,
                name: repo.name,
                base: repo.defaultBranch || 'main',
                customSource: true,
                customName: true
              });
              setPickerRow(null);
            }}
          />
        )}
        <div className="setup-fields">
          {create && nameField}
          <Field label={create ? 'Local directory' : 'Local path or Git URL'}>
            <input placeholder={create ? '~/dev/my-service' : '/path/to/repo or https://...'} value={row.source} onChange={e => {
              const source = e.target.value;
              patch(i, { source, customSource: true, ...(!create && !row.customName ? { name: deriveRepoNameFromSource(source) } : {}) });
            }}/>
          </Field>
          {!create && nameField}
          <Field label="Default branch"><input placeholder="main" value={row.base} onChange={e => patch(i, { base: e.target.value })}/></Field>
        </div>
        <ErrorNote>{row.error}</ErrorNote>
      </fieldset>;
    })}
    <Field label="Project name"><input required disabled={busy || !!createdProject} placeholder="Core Platform" value={name} onChange={e => setCustomName(e.target.value)}/></Field>
    <Field label="Anything specific Orchestra should know?"><textarea disabled={busy} rows={3} maxLength={5000} value={goal} onChange={e => setGoal(e.target.value)}/></Field>
  </Modal>
  {connectGhOpen && <McpServerModal
    initialPresetId="github"
    defaultProjectId={createdProject?.id ?? ''}
    onClose={() => setConnectGhOpen(false)}
  />}</>;
}
