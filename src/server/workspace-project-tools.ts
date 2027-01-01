import { createFindingTools } from './findings.js';
import { createObserverTools } from './workspace-observer-tools.js';
import {
  createProjectToolRuntime,
  type ProjectAssistantToolContext
} from './workspace-project-tool-helpers.js';
import { createProjectKnowledgeTools } from './workspace-project-knowledge-tools.js';
import { createProjectChangeTools } from './workspace-project-change-tools.js';
import { createProjectDeployTools } from './workspace-project-deploy-tools.js';
import { createProjectAdminTools } from './workspace-project-admin-tools.js';

export type { ProjectAssistantToolContext } from './workspace-project-tool-helpers.js';

/**
 * Resolve all project-level orchestration, change management, merge, deployment,
 * knowledge/skills, and admin-control tools for top-level Project Assistant sessions.
 * Withheld from child subagent sessions.
 */
export function createProjectAssistantTools(ctx: ProjectAssistantToolContext) {
  const rt = createProjectToolRuntime(ctx);
  return [
    ...createProjectKnowledgeTools(rt),
    ...createObserverTools(ctx),
    ...createFindingTools(ctx),
    ...createProjectChangeTools(rt),
    ...createProjectDeployTools(rt),
    ...(rt.initialIsAdmin ? createProjectAdminTools(rt) : [])
  ];
}
