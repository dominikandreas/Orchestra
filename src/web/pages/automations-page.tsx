import React from 'react';
import { Plus, Zap, Settings2, Bot, Trash2 } from 'lucide-react';
import { resolveSetupConnectionAndModel } from '../project-setup-client';
import {
  api,
  GLOBAL_WORKSPACE_PROJECT_ID as GLOBAL,
  triggerLabel,
  kindLabel,
  autonomyLabel,
  thinkingLabel,
  realProjectId,
  type Item
} from '../lib';
import { Empty, PageHeader, Status, Switch, useWorkspace } from '../ui';
import { WorkflowModal } from './modals';

export function AutomationsPage() {
  const { state, project, modal, close, run, canEdit, isAdmin, go, notify } = useWorkspace();
  const filterProject = realProjectId(project);
  const presetScope = filterProject || (isAdmin ? GLOBAL : state.projects[0]?.id);
  const createObserver = async () => {
    const preferred: Item = await resolveSetupConnectionAndModel(api, presetScope, state.connections);
    const selection: Item = state.connections.some((c: Item) => c.id === preferred.connectionId && c.provider === 'agy')
      ? {}
      : preferred;
    await api('/workflows', 'POST', {
      ...selection,
      targetType: 'workspace_session',
      projectId: presetScope,
      name: 'Observer',
      capabilityProfile: 'observer',
      trigger: 'schedule',
      intervalMinutes: 360,
      onlyWhenActive: true,
      autonomyTier: 'propose',
      prompt:
        'Monitor high-iteration CRs, slow or flaky tests, conflict hotspots, provider routing blocks and knowledge or skill gaps. Cite evidence, prioritize actionable findings and summarize progress.'
    });
    notify(selection.model ? 'Observer created' : 'Observer created. Configure a connection and model before running.');
  };
  const workflows = state.workflows.filter((w: Item) => !filterProject || w.projectId === filterProject);
  const findRepo = (id: string) => state.repos.find((r: Item) => r.id === id);
  const findAgent = (id?: string) => (state.agents || []).find((a: Item) => a.id === id);

  return (
    <div className="page-body stack-md">
      <PageHeader
        title="Automations"
        subtitle="Event-driven triggers and scheduled agent runs."
        actions={
          canEdit && (
            <>
              {presetScope && (
                <button type="button" className="btn btn-sm" onClick={() => void run(createObserver)}>
                  <Bot size={14} />
                  Create Observer ·{' '}
                  {presetScope === GLOBAL ? 'Global' : state.projects.find((p: Item) => p.id === presetScope)?.name}
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => modal(<WorkflowModal onClose={close} />)}
              >
                <Plus size={14} />
                <span>New automation</span>
              </button>
            </>
          )
        }
      />

      <section className="card">
        {workflows.length ? (
          <div className="list-divide">
            {workflows.map((w: Item) => {
              const workspace = w.targetType === 'workspace_session';
              const ag = findAgent(w.agentId);
              return (
                <div key={w.id} className="row-item-static">
                  <Zap size={15} className={w.enabled ? 'tone-live-text' : 'muted-meta'} />
                  <div className="row-main">
                    <div className="row-title-line">
                      <strong>{w.name}</strong>
                      <span className="tag">
                        {triggerLabel(w.trigger)} → {workspace ? 'Workspace Agent' : kindLabel(w.kind)}
                      </span>
                      {ag && (
                        <span className="tag tag-accent">
                          <Bot size={10} />
                          {ag.name}
                        </span>
                      )}
                      <span className="tag">{workspace ? w.autonomyTier : autonomyLabel(w.autonomy)}</span>
                    </div>
                    <small>
                      {workspace
                        ? w.projectId === GLOBAL
                          ? 'Global'
                          : state.projects.find((p: Item) => p.id === w.projectId)?.name
                        : findRepo(w.repoId)?.name}
                      {w.thinkingLevel && w.thinkingLevel !== 'off'
                        ? ` · Thinking: ${thinkingLabel[w.thinkingLevel] || w.thinkingLevel}`
                        : ''}
                      {w.trigger === 'schedule'
                        ? ` · Every ${w.intervalMinutes}m · Next ${new Date(w.nextRun).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                        : ''}
                    </small>
                    {workspace && (
                      <div className="stack-xs">
                        <small>
                          Last run: {w.lastRunAt ? new Date(w.lastRunAt).toLocaleString() : 'never'} · Last skipped:{' '}
                          {w.lastSkippedAt
                            ? new Date(w.lastSkippedAt).toLocaleString() + ' (' + w.lastSkipReason + ')'
                            : 'never'}{' '}
                          · Activity through:{' '}
                          {w.lastActivityWatermark ? new Date(w.lastActivityWatermark).toLocaleString() : '—'}
                        </small>
                        {canEdit && (
                          <div className="toolbar-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() =>
                                void run(async () => {
                                  const result = await api('/workflows/' + w.id + '/run', 'POST');
                                  notify(result.skipped ? 'Skipped: ' + result.skipped : 'Observer queued');
                                })
                              }
                            >
                              Run Now
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() =>
                                void run(async () => {
                                  const session = await api('/workflows/' + w.id + '/session', 'POST');
                                  go('chat', session.workspaceSessionId, {
                                    project: w.projectId,
                                    inspector: 'proposals'
                                  });
                                })
                              }
                            >
                              Open Observer Chat
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    {w.error && (
                      <div className="tone-bad-text" style={{ fontSize: 12, marginTop: 2 }}>
                        {w.error}
                      </div>
                    )}
                  </div>
                  <Status value={w.enabled ? 'enabled' : 'paused'} />
                  {canEdit && (
                    <div className="toolbar-actions">
                      <Switch
                        checked={Boolean(w.enabled)}
                        onChange={(next) => void run(() => api(`/workflows/${w.id}`, 'PATCH', { enabled: next }))}
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        title="Configure"
                        onClick={() => modal(<WorkflowModal workflow={w} onClose={close} />)}
                      >
                        <Settings2 size={14} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title="Delete"
                        onClick={() => void run(() => api(`/workflows/${w.id}`, 'DELETE'), 'Automation deleted')}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <Empty icon={Zap} title="No automations configured">
            Run agents automatically when change requests are opened, tests fail, comments arrive, or on a recurring
            schedule.
          </Empty>
        )}
      </section>
    </div>
  );
}
