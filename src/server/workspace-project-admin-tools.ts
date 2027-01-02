import { proposeProjectSetupSchema } from '../shared/project-setup.js';
import { getProjectSetupState, proposeProjectSetup } from './project-setup.js';
import { Type } from 'typebox';
import { z } from 'zod';
import { isAbsolute, join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { capabilityProfiles } from '../shared/capability-profile.js';
import { MCP_RUNTIME_TARGETS } from '../shared/mcp-catalog.js';
import { all, get, put, audit, dataDir, hash, redact, waitForStoreCondition, type Row } from './store.js';
import { syncMcpServerTools } from './mcp.js';
import { summarizeRelease, summarizeAdminAction } from './protocol.js';
import { revision } from './git.js';
import { prepareDeployment, prepareMainRelease, selfStatus } from './self.js';
import { selfAutomationState, synchronizeMergedSources } from './self-automation.js';
import { draftPlugin, draftPluginSchema, proposeAction } from './admin-control.js';
import { createProjectRecord, createProjectSchema, createOrImportRepository, importRepoSchema } from './project-creation.js';
import { repoSettingsSchema, updateRepositorySettings } from './repo-settings.js';
import { externalAccess } from './external.js';
import { createExternalDeployment, reviseExternalDeployment } from './external-onboarding.js';
import { formatActionOutcome, type ProjectToolRuntime } from './workspace-project-tool-helpers.js';
import { zodToTypeBox } from '../shared/tool-schema.js';

export const syncMcpServerSchema = z.object({
  serverId: z.string().trim().min(1)
});

export const updateMcpServerPolicySchema = z.object({
  serverId: z.string().trim().min(1),
  enabled: z.boolean().optional(),
  targets: z.array(z.enum(MCP_RUNTIME_TARGETS)).min(1).optional(),
  minProfile: z.enum(capabilityProfiles).optional(),
  toolPrefix: z.string().trim().max(40).optional(),
  disabledTools: z.array(z.string().trim().min(1)).optional(),
  excludedProjectIds: z.array(z.string().trim().min(1)).optional(),
  overridesGlobal: z.boolean().optional()
});

export const updateRepoSettingsSchema = repoSettingsSchema.extend({
  repoId: z.string().optional()
});

export const createExternalDeploymentSchema = z.object({
  repoId: z.string().optional(),
  name: z.string().trim().min(1),
  prompt: z.string().trim().min(1)
});

export const reviseExternalDeploymentSchema = z.object({
  deploymentId: z.string().trim().min(1),
  prompt: z.string().trim().min(1)
});

export const requestAdminActionSchema = z.object({
  reason: z.string(),
  action: z.union([z.string(), z.record(z.string(), z.any())])
});

export const verifyDockerTestsSchema = z.object({
  releaseId: z.string().optional(),
  changeId: z.string().optional(),
  sha: z.string().optional(),
  suite: z.enum(['docker', 'all']).optional(),
  testFiles: z.array(z.string()).optional(),
  reason: z.string(),
  timeout: z.number().optional()
});

const ADMIN_ACTION_WAIT_KINDS = [
  'adminActions',
  'users',
  'devices',
  'projects',
  'workspaceSessions',
  'workspaceTurns',
  'workspaceScopes',
  'connections'
] as const;

export function createProjectAdminTools(rt: ProjectToolRuntime) {
  const {
    turn,
    session,
    guardFn,
    wrapTool,
    isGlobal,
    projectHasSelfRepo,
    actionOrigin,
    requireAdminActor,
    resolveProjectRepo,
    resolveScopedChange,
    requireSelfAdmin
  } = rt;

  const setupProject = (id?: string) => {
    if (id === '__global__') throw Error('Setup requires a real project');
    return rt.resolveKnowledgeProject(id);
  };
  const tools = [
    wrapTool('get_project_setup', 'Read project setup readiness, settings, proposals and verification (admin only; specify projectId in global sessions).',
      zodToTypeBox(proposeProjectSetupSchema.pick({ projectId: true })), raw => {
        requireAdminActor('reading project setup');
        return getProjectSetupState(setupProject(proposeProjectSetupSchema.pick({ projectId: true }).parse(raw || {}).projectId));
      }),
    wrapTool('propose_project_setup', 'Stage setup suggestions for review without applying changes (admin only). Include file:line evidence.',
      zodToTypeBox(proposeProjectSetupSchema), raw => {
        const user = requireAdminActor('proposing project setup');
        const input = proposeProjectSetupSchema.parse(raw);
        return proposeProjectSetup(setupProject(input.projectId), input, { actorUserId: user.id, sessionId: session.id, turnId: turn.id });
      }),
    wrapTool(
      'sync_mcp_server',
      'Refresh tool list and health probe for an MCP server in scope (admin only). Never exposes server credentials or launch configuration.',
      zodToTypeBox(syncMcpServerSchema),
      async (raw) => {
        const user = requireAdminActor('syncing MCP servers');
        const input = syncMcpServerSchema.parse(raw || {});
        const s = get('mcpServers', input.serverId);
        if (!s) throw Error('MCP server not found');
        if (!isGlobal && s.projectId && s.projectId !== session.projectId) {
          throw Error('MCP server belongs to another project');
        }
        const tools = await syncMcpServerTools(s);
        audit(user.id, 'mcp_server.sync', s.id);
        const refreshed = get('mcpServers', s.id);
        return {
          ok: true,
          serverId: s.id,
          name: s.name,
          toolCount: tools.length,
          tools: tools.map((t) => ({ name: t.name, description: t.description || '' })),
          ...(refreshed?.lastTest ? { lastTest: redact(refreshed.lastTest) } : {})
        };
      }
    ),
    wrapTool(
      'update_mcp_server_policy',
      'Update governance policy fields (enabled, targets, minProfile, toolPrefix, disabledTools, excludedProjectIds, overridesGlobal) of an MCP server (admin only). Cannot modify command, args, cwd, url, or env.',
      zodToTypeBox(updateMcpServerPolicySchema),
      (raw) => {
        const user = requireAdminActor('updating MCP server policy');
        const input = updateMcpServerPolicySchema.parse(raw || {});
        const s = get('mcpServers', input.serverId);
        if (!s) throw Error('MCP server not found');
        if (!isGlobal && s.projectId && s.projectId !== session.projectId) {
          throw Error('MCP server belongs to another project');
        }
        if (!isGlobal && !s.projectId && rt.projectBound) {
          throw Error('Project-bound sessions cannot modify global MCP servers');
        }
        const patch: Record<string, any> = { id: s.id };
        if (input.enabled !== undefined) patch.enabled = input.enabled;
        if (input.targets !== undefined) patch.targets = input.targets;
        if (input.minProfile !== undefined) patch.minProfile = input.minProfile;
        if (input.toolPrefix !== undefined) patch.toolPrefix = input.toolPrefix === '' ? undefined : input.toolPrefix;
        if (input.disabledTools !== undefined) patch.disabledTools = input.disabledTools;
        if (input.excludedProjectIds !== undefined) patch.excludedProjectIds = input.excludedProjectIds;
        if (input.overridesGlobal !== undefined) patch.overridesGlobal = input.overridesGlobal;
        const updated = put('mcpServers', patch);
        audit(user.id, 'mcp_server.policy_update', s.id);
        return {
          ok: true,
          server: {
            id: updated.id,
            name: updated.name,
            description: updated.description || '',
            type: updated.type,
            enabled: Boolean(updated.enabled),
            projectId: updated.projectId,
            excludedProjectIds: updated.excludedProjectIds || [],
            overridesGlobal: Boolean(updated.overridesGlobal),
            presetId: updated.presetId,
            targets: updated.targets || ['chat', 'jobs'],
            minProfile: updated.minProfile || 'orchestrator',
            toolPrefix: updated.toolPrefix || '',
            disabledTools: updated.disabledTools || []
          }
        };
      }
    ),
    wrapTool(
      'create_project',
      'Create a project with initialized knowledge (admin only). Returns the project including its id.',
      zodToTypeBox(createProjectSchema),
      (raw) => {
        const user = requireAdminActor('creating projects');
        return createProjectRecord(createProjectSchema.parse(raw), user.id);
      }
    ),
    wrapTool(
      'import_repo',
      'Import a Git repository from a local path or remote URL (admin only). Set createLocal to initialize a local repository at source. Optionally specify the base branch. In __global__, supply projectId; otherwise only the current project is allowed.',
      zodToTypeBox(importRepoSchema),
      (raw) => {
        const user = requireAdminActor('importing repositories');
        const input = importRepoSchema.parse(raw);
        if (isGlobal && !input.projectId) throw Error('Specify projectId when importing a repository from __global__');
        if (!isGlobal && input.projectId && input.projectId !== session.projectId) throw Error('Project resource access denied');
        return createOrImportRepository({ ...input, projectId: input.projectId ?? session.projectId }, user.id);
      }
    ),
    wrapTool(
      'update_repo_settings',
      'Update repository settings (name, source, base, testCommand, previewCommand, image, port, autonomy, connectionId, model, thinkingLevel, requireReview, fallbackModels: null inherits global, [] disables, non-empty array overrides) for a repository in this project (admin only). Defaults repoId to the active or single project repository when omitted.',
      zodToTypeBox(updateRepoSettingsSchema),
      async (raw) => {
        const user = requireAdminActor('updating repository settings');
        const { repoId, ...settings } = updateRepoSettingsSchema.parse(raw || {});
        const repo = resolveProjectRepo(repoId);
        return updateRepositorySettings(repo, settings, user.id);
      }
    ),
    wrapTool(
      'create_external_deployment',
      'Create a new external deployment and start its deployment_connection onboarding job (admin only). Defaults repoId to the active or single project repository when omitted. Generated connection drafts always require exact-digest human administrator approval in Deployments -> External Deployments.',
      zodToTypeBox(createExternalDeploymentSchema),
      (raw) => {
        const user = requireAdminActor('creating external deployments');
        const a = createExternalDeploymentSchema.parse(raw || {});
        const repo = resolveProjectRepo(a.repoId);
        const deployment = createExternalDeployment(repo.id, a.name, a.prompt, user);
        return {
          ...deployment,
          approvalRequired: true,
          approvalHint: 'External deployment onboarding job started. The generated connection draft must be reviewed and approved by exact digest in Deployments -> External Deployments before any operation can run.'
        };
      }
    ),
    wrapTool(
      'revise_external_deployment',
      'Start a revision deployment_connection job for an existing external deployment (admin only). Rejects active onboarding jobs and keeps the approved connection runnable until the revision is approved. Revised drafts always require exact-digest human administrator approval in Deployments -> External Deployments.',
      zodToTypeBox(reviseExternalDeploymentSchema),
      (raw) => {
        const user = requireAdminActor('revising external deployments');
        const a = reviseExternalDeploymentSchema.parse(raw || {});
        const existing = externalAccess(user, a.deploymentId, true);
        if (!isGlobal && existing.projectId !== session.projectId) {
          throw Error('Project resource access denied');
        }
        const deployment = reviseExternalDeployment(a.deploymentId, a.prompt, user);
        return {
          ...deployment,
          approvalRequired: true,
          approvalHint: 'External deployment connection revision job started. The revised connection draft must be reviewed and approved by exact digest in Deployments -> External Deployments before the revision can run.'
        };
      }
    ),
    wrapTool(
      'request_admin_action',
      'Propose a privileged administrator action ({kind:"host",command,cwd,timeout}, {kind:"plugin_install"|"plugin_update"|"plugin_remove",source}, {kind:"extension_enable"|"extension_disable",pluginId,digest}, {kind:"deploy",deploymentId,sha}, {kind:"repo_policy",repoId,autonomy}, {kind:"merge",changeId,sourceSha,targetSha,force}, {kind:"docker_test",sha,releaseId,changeId,suite,testFiles,timeout}, or {kind:"rollback",selection}). Manual mode awaits approval; YOLO mode executes immediately except deploy, rollback, plugin_*, extension_*, and repo_policy which always require explicit approval.',
      zodToTypeBox(requestAdminActionSchema),
      (raw) => {
        const user = requireAdminActor('admin action proposal');
        const a = requestAdminActionSchema.parse(raw || {});
        const parsed = typeof a.action === 'string' ? JSON.parse(a.action) : a.action;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.kind !== 'string') {
          throw Error('Action must be a JSON object specifying kind');
        }
        if (parsed.kind === 'deploy') {
          const rel = parsed.deploymentId ? get('releases', parsed.deploymentId) : undefined;
          if (!rel) throw Error('Release not found; inspect self_status or prepare it with prepare_release first.');
          if (rel.status !== 'ready') {
            throw Error(`Release ${rel.id} is "${rel.status}", not "ready". Wait for the build or inspect failure before requesting deployment approval.`);
          }
          if (rel.sha !== parsed.sha) throw Error('Release SHA does not match the prepared release.');
          const existing = all('adminActions').find(
            (x) =>
              x.workspaceSessionId === session.id &&
              x.status === 'awaiting_approval' &&
              x.action?.kind === 'deploy' &&
              x.action?.deploymentId === parsed.deploymentId &&
              x.action?.sha === parsed.sha
          );
          if (existing) {
            return {
              ...summarizeAdminAction(existing),
              alreadyPending: true,
              approvalHint: 'Deploy approval is already pending in chat or Settings -> Approvals.'
            };
          }
        }
        if (parsed.kind === 'extension_enable' || parsed.kind === 'extension_disable') {
          const p = parsed.pluginId ? get('adminPlugins', parsed.pluginId) : undefined;
          if (!p || p.digest !== parsed.digest) throw Error('Extension not found or digest mismatch');
        }
        const act = proposeAction(user.id, a.reason, parsed, actionOrigin);
        return summarizeAdminAction(act);
      }
    ),
    wrapTool(
      'draft_pi_extension',
      'Create a TypeScript Pi extension draft. It cannot execute until an administrator approves enabling its exact content.',
      zodToTypeBox(draftPluginSchema),
      (a) => {
        const user = requireAdminActor('drafting a Pi extension');
        return draftPlugin(user.id, a, {
          workspaceSessionId: session.id,
          workspaceTurnId: turn.id,
          projectId: session.projectId
        });
      }
    )
  ];

  if (isGlobal || projectHasSelfRepo()) {
    tools.push(
      wrapTool(
        'self_status',
        'Inspect Orchestra self-repository status, running SHA, active release selection, source checkout alignment, recent releases, and self-deployment automation state (admin only).',
        Type.Object({}),
        async () => {
          requireSelfAdmin(false);
          const status = await selfStatus({ summary: true });
          const auto = selfAutomationState();
          const deployments = [...status.deployments]
            .sort((a: any, b: any) => String(b.created || '').localeCompare(String(a.created || '')))
            .slice(0, 20);
          return {
            ...status,
            deployments,
            totalDeployments: status.deployments.length,
            automation: { settings: auto.settings, recentRuns: auto.runs.slice(0, 10) }
          };
        }
      ),
      wrapTool(
        'sync_self_sources',
        'Synchronize managed Orchestra main into the installation checkout and .data/self-source mirror using safe fast-forward preflight checks.',
        Type.Object({
          sha: Type.Optional(Type.String()),
          installation: Type.Optional(Type.String())
        }),
        async (a) => {
          const { user, repo } = requireSelfAdmin(true);
          const sha = (a.sha?.trim() || (await revision(repo!, repo!.base))).trim();
          if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('Use an exact 40-character commit SHA');
          const installation =
            a.installation?.trim() ||
            process.env.ORCHESTRA_INSTALLATION ||
            get('system', 'selfDeploymentAutomation')?.installation ||
            all('sourceSyncs').at(-1)?.installation ||
            resolve('.');
          if (!isAbsolute(installation)) throw Error('Use an absolute installation path');
          const sync = await synchronizeMergedSources(repo!, sha, installation, () => {
            guardFn();
          });
          audit(user.id, 'self.sync', sha);
          return { ok: true, sync };
        }
      ),
      wrapTool(
        'prepare_release',
        'Build and test a merged Orchestra change (changeId) or managed main commit (sha) in Docker. Track build readiness with watch_jobs(releaseIds=[id]) before requesting deployment approval.',
        Type.Object({
          changeId: Type.Optional(Type.String()),
          sha: Type.Optional(Type.String())
        }),
        async (a) => {
          const { user } = requireSelfAdmin(false);
          let d: Row;
          if (a.changeId) {
            resolveScopedChange(a.changeId);
            d = await prepareDeployment(a.changeId, user.id);
          } else if (a.sha) {
            d = await prepareMainRelease(a.sha, user.id);
          } else {
            throw Error('Provide changeId or sha');
          }
          const tagged = put('releases', { id: d.id, workspaceSessionId: session.id, workspaceTurnId: turn.id });
          return summarizeRelease(tagged);
        }
      ),
      wrapTool(
        'verify_docker_tests',
        'Run SHA-pinned host Docker verification tests (ORCHESTRA_DOCKER_TEST=1) for a ready releaseId, changeId, or self main SHA. Manual mode creates an admin action awaiting approval in chat or Settings -> Approvals; YOLO mode executes immediately.',
        zodToTypeBox(verifyDockerTestsSchema),
        async (raw, signal) => {
          const { user, repo } = requireSelfAdmin(false);
          const a = verifyDockerTestsSchema.parse(raw || {});
          let sha = a.sha?.trim();
          if (a.releaseId) {
            const rel = get('releases', a.releaseId);
            if (!rel) throw Error('Release not found');
            sha = sha || rel.sha;
          } else if (a.changeId) {
            const c = resolveScopedChange(a.changeId);
            sha = sha || (c.status === 'merged' ? c.mergedSha : c.sourceSha);
          } else if (!sha) {
            if (!repo) throw Error('Self repository is not registered');
            sha = await revision(repo, repo.base);
          }
          if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw Error('Could not resolve an exact 40-character commit SHA');
          const created = proposeAction(
            user.id,
            a.reason,
            {
              kind: 'docker_test',
              sha,
              ...(a.releaseId ? { releaseId: a.releaseId } : {}),
              ...(a.changeId ? { changeId: a.changeId } : {}),
              suite: a.suite || 'docker',
              ...(a.testFiles?.length ? { testFiles: a.testFiles } : {}),
              timeout: a.timeout || 600
            },
            actionOrigin
          );
          if (created.status === 'awaiting_approval') {
            return {
              ...summarizeAdminAction(created),
              approvalHint: 'Administrator must approve this action in chat or Settings -> Approvals to run Docker verification.'
            };
          }
          const settled = await waitForStoreCondition({
            kinds: ADMIN_ACTION_WAIT_KINDS,
            fallbackIntervalMs: 2000,
            signal,
            check: () => {
              guardFn();
              const current = get('adminActions', created.id);
              if (!current || !['running', 'awaiting_approval'].includes(current.status || '')) {
                return current || created;
              }
              return false;
            }
          });
          const finished = settled || get('adminActions', created.id) || created;
          return formatActionOutcome(finished);
        }
      ),
      wrapTool(
        'request_deploy_approval',
        'Request explicit human administrator approval to activate a prepared ready Orchestra release (creates a deploy proposal in chat and Settings -> Approvals). Never activates automatically.',
        Type.Object({
          releaseId: Type.String(),
          reason: Type.String()
        }),
        (a) => {
          const { user } = requireSelfAdmin(false);
          const rel = get('releases', a.releaseId);
          if (!rel) throw Error('Release not found; call self_status or prepare_release first');
          if (rel.status !== 'ready') {
            throw Error(`Release ${rel.id} is "${rel.status}", not "ready". Wait for the build before requesting deployment approval.`);
          }
          const existing = all('adminActions').find(
            (x) =>
              x.workspaceSessionId === session.id &&
              x.status === 'awaiting_approval' &&
              x.action?.kind === 'deploy' &&
              x.action?.deploymentId === rel.id &&
              x.action?.sha === rel.sha
          );
          if (existing) {
            return {
              ...summarizeAdminAction(existing),
              alreadyPending: true,
              approvalHint: 'Deploy approval is already pending in chat or Settings -> Approvals.'
            };
          }
          const act = proposeAction(
            user.id,
            a.reason,
            {
              kind: 'deploy',
              deploymentId: rel.id,
              sha: rel.sha
            },
            actionOrigin
          );
          return {
            ...summarizeAdminAction(act),
            approvalHint: 'Deploy proposal created; an administrator must approve it in chat or Settings -> Approvals to activate.'
          };
        }
      ),
      wrapTool(
        'request_rollback',
        'Request explicit human administrator approval to roll back the active Orchestra deployment.',
        Type.Object({ reason: Type.String() }),
        async (a) => {
          const { user } = requireSelfAdmin(false);
          const activeJson = await readFile(join(dataDir, 'active-release.json'), 'utf8');
          const act = proposeAction(
            user.id,
            a.reason,
            {
              kind: 'rollback',
              selection: hash(activeJson)
            },
            actionOrigin
          );
          return {
            ...summarizeAdminAction(act),
            approvalHint: 'Rollback proposal created; an administrator must approve it in chat or Settings -> Approvals.'
          };
        }
      )
    );
  }

  return tools;
}
