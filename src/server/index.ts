import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shutdownAdminActions } from './admin-control.js';
import { createApp } from './app.js';
import { shutdownExternalOperations } from './external.js';
import { startQueue, shutdownJobs } from './jobs.js';
import { startMaintenanceScheduler, waitForMaintenance } from './maintenance.js';
import { serveDeployments } from './deployments.js';
import { resumeInterruptedProjectRuns, shutdownProjectAgent } from './project-agent.js';
import { startSelfAutomation } from './self-automation.js';
import { recoverStartupState } from './startup.js';
import { all, dataDir, issueInvite } from './store.js';
import { resumeInterruptedWorkspaceTurns, shutdownWorkspace } from './workspace-runtime.js';

const host = process.env.RELAY_HOST || '0.0.0.0';
const port = Number(process.env.PORT || 4310);

await recoverStartupState();

const app = await createApp();
await app.listen({ host, port });
const previewServer = serveDeployments(host);

startQueue();
resumeInterruptedProjectRuns();
resumeInterruptedWorkspaceTurns();
const stopSelfAutomation = startSelfAutomation();
const stopMaintenance = startMaintenanceScheduler();

const url = process.env.RELAY_BASE_URL || `${process.env.RELAY_TLS_CERT ? 'https' : 'http'}://localhost:${port}`;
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
  shutdownExternalOperations();
  await Promise.allSettled([
    shutdownProjectAgent(),
    shutdownWorkspace(),
    shutdownJobs(),
    shutdownAdminActions(),
    waitForMaintenance()
  ]);
  previewServer.close();
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
