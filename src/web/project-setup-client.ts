import { emitInvalidate, type api as request, type Item } from './lib';
import { writePendingQuickPrompt } from './activity';
import { readStoredModelPref } from './workspace/utils';

export function deriveRepoNameFromSource(source: string): string {
  const path = source.trim().split(/[?#]/)[0].replace(/[\\/]+$/, '');
  return (path.split(/[\\/:]/).pop() || '').replace(/\.git$/i, '');
}

export function deriveProjectNameFromRepo(repoName: string): string {
  return repoName.split(/[\s._-]+/).filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
}

export async function resolveSetupConnectionAndModel(api: typeof request, projectId: string, stateConnections: Item[] = []) {
  try {
    const stored = readStoredModelPref(projectId);
    const path = `/workspace/projects/${encodeURIComponent(projectId)}/connections`;
    const connections: Item[] = await api(path);
    const preferred = connections.find(c => c.id === stored?.connectionId);
    const canDispatch = (c: Item) => (stateConnections.find(item => item.id === c.id)?.provider ?? c.provider) !== 'agy';
    const chosen = preferred && canDispatch(preferred) ? preferred : connections.find(canDispatch) || preferred || connections[0];
    if (!chosen?.id) return {};
    const { models } = await api(`${path}/${encodeURIComponent(chosen.id)}/models`);
    const model = models.find((m: Item) => m.id === stored?.model)?.id || models[0]?.id;
    if (!model) return {};
    return { connectionId: chosen.id, model, ...(stored?.thinkingLevel ? { thinkingLevel: stored.thinkingLevel } : {}) };
  } catch {
    return {};
  }
}

export async function launchProjectSetup({ api, projectId, goal, forceNew, stateConnections, refresh, onOpenSession }: {
  api: typeof request;
  projectId: string;
  goal?: string;
  forceNew?: boolean;
  stateConnections?: Item[];
  refresh?: () => Promise<unknown>;
  onOpenSession: (sessionId: string, projectId: string, query: Record<string, string>) => void;
}) {
  const selection = await resolveSetupConnectionAndModel(api, projectId, stateConnections);
  const res = await api(`/projects/${encodeURIComponent(projectId)}/setup/start`, 'POST', {
    ...selection, ...(goal !== undefined ? { goal } : {}), ...(forceNew !== undefined ? { forceNew } : {})
  });
  const id = res.session.id;
  if (!res.dispatched && res.kickoffPrompt) writePendingQuickPrompt(id, res.kickoffPrompt);
  emitInvalidate({ kinds: ['workspaceSessions', 'projectSetups'], ids: [id, projectId] });
  await refresh?.();
  onOpenSession(id, projectId, { inspector: 'setup' });
}
