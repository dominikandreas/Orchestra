import { Type } from 'typebox';
import { z } from 'zod';
import { all, get, admin, audit, waitForStoreCondition, type Row } from './store.js';
import { revision, command } from './git.js';
import { configureDeployment, startDeployment, updateDeployment, stopDeployment } from './deployments.js';
import { effectivePreviewConfig, resolvePreviewSubdomainForCreate } from './deployment-preview-settings.js';
import { deploymentLabel, isValidNamedPreviewLabel } from './preview-origin.js';
import {
  externalAccess,
  externalDetail,
  requestRollback,
  cancelExternalOperation,
  requestExternalOperation
} from './external.js';
import type { ProjectToolRuntime } from './workspace-project-tool-helpers.js';
import { zodToTypeBox } from '../shared/tool-schema.js';

export const externalDeployActionSchema = z.object({
  deploymentId: z.string(),
  operation: z.enum(['status', 'logs', 'inspect', 'deploy', 'rollback', 'cancel']),
  operationId: z.string().min(1).optional(),
  timeoutSeconds: z.number().int().min(30).max(7200).optional(),
  revision: z.string().optional(),
  lines: z.number().optional(),
  waitSeconds: z.number().optional()
});

const DEPLOY_WAIT_KINDS = [
  'externalOperations',
  'users',
  'devices',
  'projects',
  'workspaceSessions',
  'workspaceTurns',
  'workspaceScopes',
  'connections'
] as const;

function previewOriginForDeployment(d: { id: string; previewSubdomain?: string | null }): string | undefined {
  const cfg = effectivePreviewConfig();
  if (cfg.mode !== 'origin') return undefined;
  if (typeof d.previewSubdomain === 'string' && d.previewSubdomain.length > 0) {
    if (!isValidNamedPreviewLabel(d.previewSubdomain)) return undefined;
    return `${cfg.scheme}://${d.previewSubdomain}.${cfg.suffix}`;
  }
  try {
    return `${cfg.scheme}://${deploymentLabel(d.id)}.${cfg.suffix}`;
  } catch {
    return undefined;
  }
}

function deploymentPreviewFields(d: Row) {
  const previewOrigin = previewOriginForDeployment(d);
  const publicAccess = d.publicAccess === true;
  const url = publicAccess && previewOrigin ? previewOrigin + '/' : `/deployment/${d.id}/open`;
  return {
    publicAccess,
    previewSubdomain: d.previewSubdomain ?? null,
    ...(previewOrigin ? { previewOrigin } : {}),
    url: d.status === 'running' ? url : undefined
  };
}

const publicAccessOption = Type.Optional(
  Type.Boolean({
    description:
      'Allow anyone to access the deployment without signing in (per-deployment origins only). Defaults to private on creation; omit to preserve on redeploy.'
  })
);

export function createProjectDeployTools(rt: ProjectToolRuntime) {
  const {
    session,
    turn,
    guardFn,
    wrapTool,
    isGlobal,
    projectHasSelfRepo,
    requireAdminActor,
    resolveProjectRepo,
    resolveScopedRepo,
    getProjectDeployment
  } = rt;

  return [
    wrapTool(
      'list_deployments',
      'List Docker app deployments and external deployments (plus self-repository deployment capability when applicable).',
      Type.Object({
        repoId: Type.Optional(Type.String())
      }),
      async (a) => {
        const { user } = guardFn();
        if (a?.repoId) resolveScopedRepo(a.repoId);
        if (isGlobal) requireAdminActor('global deployment listing');
        const dockerDeployments = all('deployments')
          .filter((d) => (isGlobal || d.projectId === session.projectId) && (!a?.repoId || d.repoId === a.repoId))
          .sort((x, y) => String(y.updated || y.created || '').localeCompare(String(x.updated || x.created || '')))
          .map((d) => {
            return {
              id: d.id,
              repoId: d.repoId,
              branch: d.branch,
              sha: d.sha,
              status: d.status,
              port: d.port,
              name: d.name,
              customName: d.customName,
              ...deploymentPreviewFields(d),
              error: d.error,
              updated: d.updated,
              created: d.created
            };
          });
        const externalDeployments = [];
        for (const d of all('externalDeployments').filter(
          (d) => (isGlobal || d.projectId === session.projectId) && (!a?.repoId || d.repoId === a.repoId)
        )) {
          const detail = await externalDetail(user, d.id, { summary: true, limit: 5 });
          const recentDeployOperations = detail.deployOperations;
          externalDeployments.push({
            id: d.id,
            name: d.name,
            repoId: d.repoId,
            status: d.status,
            policy: d.policy,
            approvedDigest: d.approvedDigest,
            lastDeployedRevision: d.lastDeployedRevision,
            recentOperations: recentDeployOperations,
            recentDeployOperations,
            recentReadOperations: detail.readOperations.slice(0, 3),
            git: detail.git,
            lastHealth: detail.lastHealth,
            pendingApprovalCount: detail.pendingApprovalCount,
            pendingConnectionId: d.pendingConnectionId ?? null,
            revisionStatus: d.revisionStatus ?? null
          });
        }
        guardFn();
        const hasSelf = isGlobal ? all('repos').some((r) => r.self) : projectHasSelfRepo();
        return {
          projectId: session.projectId,
          dockerDeployments,
          externalDeployments,
          selfRepositoryInProject: hasSelf && admin(user)
        };
      }
    ),
    wrapTool(
      'deploy_app',
      'Start a live Docker app deployment for a repository on the specified branch (defaults to repository base branch, e.g. after merging). Requires previewCommand/appCommand in repository settings.',
      Type.Object({
        repoId: Type.Optional(Type.String()),
        branch: Type.Optional(Type.String()),
        publicAccess: publicAccessOption,
        lifetimeMinutes: Type.Optional(Type.Number()),
        customName: Type.Optional(Type.String()),
        previewSubdomain: Type.Optional(Type.String())
      }),
      async (a) => {
        const { user } = guardFn();
        const repo = resolveProjectRepo(a?.repoId);
        const dep = await startDeployment(repo, undefined, user.id, {
          branch: a?.branch,
          publicAccess: a?.publicAccess,
          lifetimeMinutes: a?.lifetimeMinutes,
          customName: a?.customName,
          previewSubdomain: a?.previewSubdomain
        });
        audit(user.id, 'deployment.start', dep.id);
        return {
          ...dep,
          ...deploymentPreviewFields(dep)
        };
      }
    ),
    wrapTool(
      'redeploy_app',
      'Redeploy or restart an existing Docker deployment so it runs the latest merged code on its branch (or another branch). Updates running containers in-place when SHA changed, or restarts when forced/stopped/same SHA.',
      Type.Object({
        deploymentId: Type.String(),
        branch: Type.Optional(Type.String()),
        forceRestart: Type.Optional(Type.Boolean()),
        publicAccess: publicAccessOption,
        lifetimeMinutes: Type.Optional(Type.Number()),
        customName: Type.Optional(Type.String()),
        previewSubdomain: Type.Optional(Type.String())
      }),
      async (a) => {
        const { user } = guardFn();
        const { deployment: d, repo } = getProjectDeployment(a.deploymentId);
        const targetBranch = a.branch?.trim() || d.branch || repo.base || 'main';
        const currentSha = await revision(repo, targetBranch);
        if (
          !a.forceRestart &&
          d.status === 'running' &&
          d.path &&
          (!a.branch || a.branch === d.branch) &&
          currentSha !== d.sha
        ) {
          if (a.previewSubdomain !== undefined || a.publicAccess !== undefined) {
            await configureDeployment(
              d.id,
              { previewSubdomain: a.previewSubdomain, publicAccess: a.publicAccess },
              { actorId: user.id }
            );
          }
          await updateDeployment(d.id, currentSha);
          const fresh = get('deployments', d.id);
          if (!fresh || fresh.status === 'failed') {
            throw Error(fresh?.error || 'Redeployment failed');
          }
          audit(user.id, 'deployment.redeploy', fresh.id);
          return {
            mode: 'updated',
            previousDeploymentId: d.id,
            previousSha: d.sha,
            deployment: fresh,
            ...deploymentPreviewFields(fresh)
          };
        }
        const targetPreviewSubdomain =
          a.previewSubdomain !== undefined
            ? a.previewSubdomain
            : d.previewSubdomain !== undefined
              ? d.previewSubdomain
              : undefined;
        const nextCustomName = a.customName ?? d.customName;
        if (targetPreviewSubdomain !== undefined) {
          resolvePreviewSubdomainForCreate({
            previewSubdomain: targetPreviewSubdomain,
            customName: nextCustomName,
            exclude: { kind: 'deployment', id: d.id }
          });
        }
        if (d.status !== 'stopped') {
          await stopDeployment(d.id).catch(() => {});
        }
        const created = await startDeployment(repo, d.jobId ? get('jobs', d.jobId) : undefined, user.id, {
          branch: targetBranch,
          publicAccess: a?.publicAccess,
          lifetimeMinutes: a.lifetimeMinutes ?? d.lifetimeMinutes,
          customName: nextCustomName,
          previewSubdomain: targetPreviewSubdomain,
          supersedesDeploymentId: d.id
        });
        audit(user.id, 'deployment.redeploy', created.id);
        return {
          mode: 'restarted',
          previousDeploymentId: d.id,
          previousSha: d.sha,
          deployment: created,
          ...deploymentPreviewFields(created)
        };
      }
    ),
    wrapTool(
      'stop_deployment',
      'Stop a running Docker deployment.',
      Type.Object({ deploymentId: Type.String() }),
      async (a) => {
        const { user } = guardFn();
        const { deployment: d } = getProjectDeployment(a.deploymentId);
        const updated = await stopDeployment(d.id);
        audit(user.id, 'deployment.stop', d.id);
        return updated;
      }
    ),
    wrapTool(
      'deployment_logs',
      'Inspect recent container logs for a Docker deployment.',
      Type.Object({
        deploymentId: Type.String(),
        lines: Type.Optional(Type.Number())
      }),
      async (a) => {
        const { deployment: d } = getProjectDeployment(a.deploymentId);
        if (!d.name) throw Error('Deployment container has not started');
        const lines = Math.min(500, Math.max(1, Math.floor(Number(a.lines) || 100)));
        const log = await command('docker', ['logs', '--tail', String(lines), d.name]);
        return { deploymentId: d.id, name: d.name, status: d.status, lines, log };
      }
    ),
    wrapTool(
      'external_deploy_action',
      'Inspect status/logs or trigger deployment on an external deployment target. Deploy, rollback and cancelling mutations require administrator role. For cancel supply operationId; deploy revision defaults to repository base branch HEAD SHA when omitted. In manual policy deploy creates an awaiting_approval operation.',
      zodToTypeBox(externalDeployActionSchema),
      async (raw, signal) => {
        const { user } = guardFn();
        const a = externalDeployActionSchema.parse(raw || {});
        const d = externalAccess(user, a.deploymentId, ['deploy', 'rollback'].includes(a.operation));
        if (!isGlobal && d.projectId !== session.projectId) {
          throw Error('Project resource access denied');
        }
        let targetRevision = a.revision?.trim() || undefined;
        if (a.operation === 'deploy' && !targetRevision) {
          const repo = resolveScopedRepo(d.repoId);
          targetRevision = await revision(repo, repo.base || 'main');
        }
        const origin = { workspaceSessionId: session.id, workspaceTurnId: turn.id };
        let op: Row;
        if (a.operation === 'cancel') {
          if (!a.operationId || get('externalOperations', a.operationId)?.deploymentId !== d.id)
            throw Error('External operation not found');
          op = cancelExternalOperation(a.operationId, user);
        } else if (a.operation === 'rollback') {
          op = await requestRollback(d.id, user, { revision: targetRevision, timeoutSeconds: a.timeoutSeconds }, origin);
        } else {
          guardFn();
          op = await requestExternalOperation(
            d.id,
            { operation: a.operation, revision: targetRevision, timeoutSeconds: a.timeoutSeconds, lines: a.lines },
            user,
            origin
          );
        }
        const waitSec = Math.min(60, Math.max(0, Number(a.waitSeconds ?? (a.operation === 'deploy' ? 0 : 10))));
        if (op.status === 'ready' || op.status === 'running') {
          const settled = await waitForStoreCondition({
            kinds: DEPLOY_WAIT_KINDS,
            timeoutMs: waitSec * 1000,
            fallbackIntervalMs: 2000,
            signal,
            check: () => {
              guardFn();
              const current = get('externalOperations', op.id) || op;
              return !['ready', 'running', 'cancelling'].includes(current.status) ? current : false;
            }
          });
          op = settled || get('externalOperations', op.id) || op;
        }
        const detail = await externalDetail(user, d.id, { summary: true, limit: 5, operationId: op.id });
        guardFn();
        return {
          ...op,
          ...detail.operations.find((o) => o.id === op.id),
          ...(op.status === 'awaiting_approval'
            ? {
                approvalRequired: true,
                approvalHint: `Administrator approval required in Deployments -> External Deployments (operation=${op.id}, digest=${op.digest}, revision=${op.revision}).`
              }
            : {})
        };
      }
    )
  ];
}
