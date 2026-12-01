import { all, get, admin, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
import { summarizeAdminAction } from './protocol.js';
import { DEFAULT_TERMINAL_OUTPUT_LIMIT, truncateText } from './agent-context.js';
import { scoped, resolveScope } from './workspace-data.js';

export type ProjectAssistantToolContext = {
  turn: Row;
  session: Row;
  mapping: Awaited<ReturnType<typeof resolveScope>>;
  selection: { connectionId: string; model: string; thinkingLevel?: string };
  guardFn: () => { session: Row; user: Row };
  wrapTool: (name: string, description: string, parameters: any, fn: (args: any, signal?: AbortSignal) => any) => any;
};

export const PIPELINE_MODES = ['fixed', 'adaptive'] as const;
export const PIPELINE_STAGES = ['research', 'design', 'implement', 'test', 'review', 'address'] as const;
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

export function sortSkillsForLookup(skills: Row[], preferredProjectId?: string): Row[] {
  return [...skills].sort((a, b) => {
    const aProj = preferredProjectId && a.projectId === preferredProjectId ? 1 : 0;
    const bProj = preferredProjectId && b.projectId === preferredProjectId ? 1 : 0;
    if (bProj !== aProj) return bProj - aProj;
    const aAct = a.active ? 1 : 0;
    const bAct = b.active ? 1 : 0;
    if (bAct !== aAct) return bAct - aAct;
    return Number(b.version || 0) - Number(a.version || 0);
  });
}

export function formatActionOutcome(finished: Row) {
  const summary = summarizeAdminAction(finished);
  const { log, result, ...rest } = summary;
  const rawOutput =
    typeof result === 'string' && result ? result : (result !== undefined ? JSON.stringify(result) : (log || ''));
  if (rawOutput.length > DEFAULT_TERMINAL_OUTPUT_LIMIT) {
    const sliced = truncateText(rawOutput, DEFAULT_TERMINAL_OUTPUT_LIMIT, {
      fromTail: true,
      hint: `call inspect_record(kind="action", id="${finished.id}") for full output`
    });
    return { ...rest, result: sliced.text, resultTruncated: true, resultLength: rawOutput.length };
  }
  return { ...rest, ...(rawOutput ? { result: rawOutput } : {}) };
}

export function createProjectToolRuntime(ctx: ProjectAssistantToolContext) {
  const { turn, session, mapping, selection, guardFn, wrapTool } = ctx;
  const { user: initialUser } = guardFn();
  const initialIsAdmin = admin(initialUser);
  const isGlobal = session.projectId === GLOBAL_WORKSPACE_PROJECT_ID;
  const projectHasSelfRepo = () => !isGlobal && all('repos').some((r) => r.projectId === session.projectId && r.self);
  const actionOrigin = {
    workspaceSessionId: session.id,
    workspaceTurnId: turn.id,
    projectId: session.projectId
  };

  const requireAdminActor = (operation: string): Row => {
    const { user } = guardFn();
    if (!admin(user)) {
      throw Error(`Administrator access required for ${operation}`);
    }
    return user;
  };

  const assertNonSelfOrAdmin = (repo: Row, operation: string, existingUser?: Row): Row => {
    const user = existingUser || guardFn().user;
    if (repo.self && !admin(user)) {
      throw Error(`Administrator access required for Orchestra self-repository ${operation}`);
    }
    return user;
  };

  const resolveProjectRepo = (repoId?: string): Row => {
    if (isGlobal) {
      requireAdminActor('global repository operations');
      if (repoId) {
        const repo = get('repos', repoId);
        if (!repo) throw Error('Repository not found');
        return repo;
      }
      if (mapping?.repo) {
        const repo = get('repos', mapping.repo.id);
        if (repo) return repo;
      }
      const repos = all('repos');
      if (repos.length === 1) return repos[0];
      if (repos.length === 0) throw Error('No repositories configured in the workspace');
      throw Error('Specify repoId (inspect available repositories with workspace_state)');
    }
    if (repoId) return scoped('repos', repoId, session.projectId);
    if (mapping?.repo) return scoped('repos', mapping.repo.id, session.projectId);
    const repos = all('repos').filter((r) => r.projectId === session.projectId);
    if (repos.length === 1) return repos[0];
    if (repos.length === 0) throw Error('No repositories configured in this project');
    throw Error('Specify repoId (inspect available repositories with project_state)');
  };

  const resolveScopedChange = (changeId: string): Row => {
    if (isGlobal) {
      requireAdminActor('global change operations');
      const change = get('changes', changeId);
      if (!change) throw Error('Change not found');
      return change;
    }
    return scoped('changes', changeId, session.projectId);
  };

  const resolveScopedRepo = (repoId: string): Row => {
    if (isGlobal) {
      requireAdminActor('global repository operations');
      const repo = get('repos', repoId);
      if (!repo) throw Error('Repository not found');
      return repo;
    }
    return scoped('repos', repoId, session.projectId);
  };

  const resolveScopedJob = (jobId: string): Row => {
    if (isGlobal) {
      requireAdminActor('global job operations');
      const job = get('jobs', jobId);
      if (!job) throw Error('Job not found');
      return job;
    }
    return scoped('jobs', jobId, session.projectId);
  };

  const resolveKnowledgeProject = (explicitProjectId?: string): Row => {
    if (isGlobal) {
      requireAdminActor('global project knowledge access');
      if (!explicitProjectId?.trim()) {
        throw Error('Specify projectId when accessing project knowledge from __global__');
      }
      const project = get('projects', explicitProjectId.trim());
      if (!project) throw Error('Project not found');
      return project;
    }
    if (explicitProjectId?.trim() && explicitProjectId.trim() !== session.projectId) {
      throw Error('Project resource access denied');
    }
    const project = get('projects', session.projectId);
    if (!project) throw Error('Project not found');
    return project;
  };

  const requireSelfAdmin = (requireExistingRepo = false): { user: Row; repo?: Row } => {
    const user = requireAdminActor('Orchestra self-repository operations');
    const repo = isGlobal
      ? all('repos').find((r) => r.self)
      : all('repos').find((r) => r.projectId === session.projectId && r.self);
    if (requireExistingRepo && !repo) {
      throw Error(isGlobal ? 'Self repository is not registered' : 'Orchestra self-repository is not part of this project');
    }
    if (!isGlobal && !repo) {
      throw Error('Orchestra self-repository is not part of this project');
    }
    return { user, repo };
  };

  const getProjectDeployment = (deploymentId: string): { deployment: Row; repo: Row } => {
    const deployment = get('deployments', deploymentId) || get('previews', deploymentId);
    if (!deployment) throw Error('Deployment not found');
    if (isGlobal) {
      requireAdminActor('global deployment access');
      const repo = get('repos', deployment.repoId);
      if (!repo) throw Error('Repository not found');
      return { deployment, repo };
    }
    if (deployment.projectId !== session.projectId) {
      throw Error('Deployment not found in this project');
    }
    const repo = scoped('repos', deployment.repoId, session.projectId);
    return { deployment, repo };
  };

  return {
    turn,
    session,
    mapping,
    selection,
    guardFn,
    wrapTool,
    initialIsAdmin,
    isGlobal,
    projectHasSelfRepo,
    actionOrigin,
    requireAdminActor,
    assertNonSelfOrAdmin,
    resolveProjectRepo,
    resolveScopedChange,
    resolveScopedRepo,
    resolveScopedJob,
    resolveKnowledgeProject,
    requireSelfAdmin,
    getProjectDeployment
  };
}

export type ProjectToolRuntime = ReturnType<typeof createProjectToolRuntime>;
