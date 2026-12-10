// Modals barrel (Phase 3B M3d). Each modal lives in its own domain module;
// this file re-exports every name so existing './pages/modals' import paths
// (main.tsx lazy imports, pages.tsx re-exports) stay valid.
export { NewSessionModal, AgentModal } from './modals-session';
export { McpServerModal, WorkflowModal } from './modals-infra';
export { NewDeploymentModal, ConfigureDeploymentModal } from './modals-deployment';
export { NewRepoModal, ConfigureRepoModal, ProjectModal } from './modals-repo';
export { SearchCommandModal } from './modals-search';
export { NewConsoleModal, ConfigureConsoleModal, CreateChangeFromConsoleModal, DeploymentTerminalModal } from './modals-console';
