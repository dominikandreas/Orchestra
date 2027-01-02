import { ownerLock } from './owner-boot.js';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shutdownAdminActions } from './admin-control.js';
import { createApp } from './app.js';
import { startConsoleSweeper } from './consoles.js';
import { shutdownExternalOperations } from './external.js';
import { startQueue, shutdownJobs } from './jobs.js';
import { startMaintenanceScheduler, waitForMaintenance } from './maintenance.js';
import { startModelCatalogScheduler } from './model-catalog.js';
import { serveDeployments } from './deployments.js';
import { startSelfAutomation } from './self-automation.js';
import { startUpdateChecker } from './updates.js';
import { recoverStartupState } from './startup.js';
import { ownerSocketPath } from './owner-client.js';
import { ensureCliToken, startOwnerIpc } from './owner-ipc.js';
import { dashboardListenerPort, tlsCertPath } from './env.js';
import { revokeAllJobCapabilities } from './owner-caps.js';
import { all, dataDir, issueInvite } from './store.js';
import { resumeInterruptedWorkspaceTurns, shutdownWorkspace } from './workspace-runtime.js';

const host = process.env.ORCHESTRA_HOST || process.env.RELAY_HOST || '0.0.0.0';
const port = dashboardListenerPort();

// The single-owner lock is acquired in owner-boot.ts (first import, before the
// store opens the database); a second server has already exited by this point.
const ownerSocket = ownerSocketPath(dataDir);
const ownerIpc = await startOwnerIpc(ownerSocket, ensureCliToken(dataDir));

await recoverStartupState();

const app = await createApp();
await app.listen({ host, port });
const previewServer = serveDeployments(host);

startQueue();
resumeInterruptedWorkspaceTurns();
const stopSelfAutomation = startSelfAutomation();
const stopMaintenance = startMaintenanceScheduler();
const stopModelCatalog = startModelCatalogScheduler();
const stopConsoleSweeper = startConsoleSweeper();
const stopUpdateChecker = startUpdateChecker();

const url = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL || `${tlsCertPath() ? 'https' : 'http'}://localhost:${port}`;
console.log(`Orchestra is running at ${url}`);
if (!all('users').length) {
  const path = join(dataDir, 'bootstrap-url');
  if (!existsSync(path)) {
    const inv = issueInvite(undefined, 'owner', [], 24);
    writeFileSync(path, `${url}/onboarding#${inv.token}`, { mode: 0o600 });
  }
  console.log(`Setup link saved to ${path}`);
}

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopSelfAutomation();
  stopMaintenance();
  stopModelCatalog();
  stopConsoleSweeper();
  stopUpdateChecker();
  const stoppingExternal = shutdownExternalOperations();
  await Promise.allSettled([
    stoppingExternal,
    shutdownWorkspace(),
    shutdownJobs(),
    shutdownAdminActions(),
    waitForMaintenance()
  ]);
  previewServer.close();
  await app.close();
  await ownerIpc.stop().catch(() => {});
  revokeAllJobCapabilities();
  ownerLock.release();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
