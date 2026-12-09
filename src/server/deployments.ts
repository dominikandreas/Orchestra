// Deployments barrel (Phase 3B M3c). Implementation split by concern into
// ./deployments/ submodules (lifecycle, links, auth, ingress, isolated); this
// file re-exports every public name so all existing `./deployments.js` import
// paths (routes, tools, startup, cleanup, tests) stay valid. Security-critical
// sections (authorizeDeployment/claimGrantToken, isolated request authorization
// and grant claiming) moved verbatim into deployments/auth.ts and
// deployments/isolated.ts.
export {
  IMAGE_REGEX,
  UUID_REGEX,
  type DeploymentOptions,
  clearDeploymentLastUsed,
  touchDeploymentLastUsed,
  prepareDeploymentStart,
  launchDeploymentContainer,
  startDeployment,
  updateDeployment,
  notifyBranchUpdated,
  syncDeployments,
  stopDeployment,
  prepareDeploymentRestart,
  restartDeployment,
  configureDeployment,
  removeDeployment,
  onDeploymentClosed,
  cleanupStoppedDeployments
} from './deployments/lifecycle.js';
export { deploymentLink, previewLink, consolePreviewLink } from './deployments/links.js';
export {
  authorizeDeployment,
  claimGrantToken,
  parseCookies,
  stripOrchestraCookies,
  isAuthorizedForDeploymentUser,
  isAuthorizedForConsoleUser,
  authorizeDeploymentRequest,
  authorizeConsoleRequest,
  claimGrant,
  renderOpenPage,
  sendOpenPageResponse,
  sendPlainError,
  handleClaimRequest
} from './deployments/auth.js';
export {
  createDeploymentProxy,
  validDeploymentWebSocketOrigin,
  registerDeploymentIngress
} from './deployments/ingress.js';
export { serveDeployments } from './deployments/isolated.js';
export { migratePreviewsToDeployments } from './data-migrations.js';
