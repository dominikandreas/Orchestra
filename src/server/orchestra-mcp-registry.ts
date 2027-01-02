import type { CapabilityProfile } from '../shared/capability-profile.js';
import { get, type Row } from './store.js';

const inspection = [
  'propose_finding', 'list_findings', 'update_finding',
  'project_state', 'workspace_state', 'project_metrics', 'workspace_metrics', 'list_sessions', 'inspect_session',
  'repo_tree', 'repo_file', 'repo_search', 'repo_commits', 'project_knowledge', 'project_knowledge_history',
  'project_knowledge_revision', 'inspect_change', 'inspect_job', 'inspect_record', 'check_jobs',
  'list_skills', 'use_skill', 'list_deployments', 'deployment_logs', 'get_project_setup', 'list_mcp_servers'
];
const observer = new Set([...inspection, 'check_subagents', 'list_worker_models', 'list_files', 'read_file', 'read_memory', 'update_memory']);
const triage = new Set(['steer_job', 'resume_job', 'resume_pipeline', 'refresh_change', 'save_project_knowledge',
  'create_skill', 'deactivate_skill', 'propose_project_setup']);
// Only reviewed, session-independent tools may cross the HTTP boundary, even for orchestrators.
const external = new Set([...inspection, ...triage, 'create_change', 'merge_change', 'close_change', 'delete_change',
  'stop_change_pipeline', 'deploy_app', 'redeploy_app', 'stop_deployment']);
export const orchestraToolNames = new Set([...observer, ...external, 'bash', 'write_file', 'spawn_agent',
  'message_session', 'session_tree', 'wait_for_jobs', 'watch_jobs', 'plan_change', 'start_change_pipeline', 'start_job',
  'create_project', 'import_repo', 'update_repo_settings', 'external_deploy_action', 'create_external_deployment',
  'revise_external_deployment', 'request_admin_action', 'draft_pi_extension', 'self_status', 'sync_self_sources',
  'prepare_release', 'verify_docker_tests', 'request_deploy_approval', 'request_rollback',
  'sync_mcp_server', 'update_mcp_server_policy']);

export function projectTools<T extends { name: string }>(tools: T[], profile: CapabilityProfile = 'orchestrator', transport: 'workspace' | 'http' = 'workspace'): T[] {
  return tools.filter(({name}) => (transport !== 'http' || external.has(name)) &&
    (profile === 'orchestrator' || observer.has(name) || (profile === 'steward' && triage.has(name))));
}

export function workspaceProfile(session: Row): CapabilityProfile {
  // A workspace automation's tier is a ceiling, even for an orchestrator identity.
  // Additional actions go through the bounded findings executor, never raw tools.
  if (session.automationId) return 'observer';
  if (!session.agentId || session.agentId === 'orchestra') return 'orchestrator';
  const agent = get('agents', session.agentId);
  // Removing/moving an identity must not grant an existing session full access.
  if (!agent || (agent.projectId && agent.projectId !== session.projectId)) return 'observer';
  return agent.capabilityProfile ?? 'orchestrator';
}
