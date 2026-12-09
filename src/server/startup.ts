import { recoverAdminActions } from './admin-control.js';
import { clearConsoleLastUsed } from './consoles.js';
import { clearDeploymentLastUsed } from './deployments.js';
import { DATA_MIGRATIONS } from './data-migrations.js';
import { stopSandbox } from './docker.js';
import { recoverExternalOperations } from './external.js';
import { command } from './git.js';
import { recoverJobs } from './jobs.js';
import { ensureDefaultConnections } from './providers.js';
import { all, put } from './store.js';

export type StartupRecoveryOptions = {
  inspectContainerRunning?: (name: string) => Promise<boolean>;
};

// Migrated to the data-migration registry; re-exported for existing callers.
export { migrateLegacyProjectConversations } from './data-migrations.js';
async function defaultInspectContainerRunning(name: string): Promise<boolean> {
  if (!name) return false;
  try {
    const out = await command('docker', ['inspect', '-f', '{{.State.Running}}', name], undefined, 10000);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/** Reconcile persisted runtime state left behind by an abrupt process exit before opening HTTP listeners. */
export async function recoverStartupState(options?: StartupRecoveryOptions): Promise<void> {
  for (const migration of DATA_MIGRATIONS) await migration.run();

  const runningJobs = all('jobs').filter((j) => j.status === 'running');
  recoverJobs();
  if (runningJobs.length > 0) {
    await Promise.allSettled(
      runningJobs.flatMap((j) => [
        stopSandbox(`relay-job-${j.id}`).catch(() => {}),
        stopSandbox(`relay-test-${j.id}`).catch(() => {})
      ])
    );
  }

  recoverAdminActions();

  for (const r of all('repos').filter((repo) => repo.status === 'importing')) {
    put('repos', { id: r.id, status: 'error', error: 'Repository import interrupted by restart' });
  }

  const buildingReleases = all('releases').filter((rel) => rel.status === 'building');
  if (buildingReleases.length > 0) {
    await Promise.allSettled(
      buildingReleases.map(async (rel) => {
        await stopSandbox(`relay-release-${rel.id}`).catch(() => {});
        put('releases', { id: rel.id, status: 'failed', error: 'Build interrupted by restart' });
      })
    );
  }

  const startingDeployments = all('deployments').filter((d) => d.status === 'starting');
  if (startingDeployments.length > 0) {
    await Promise.allSettled(
      startingDeployments.map(async (d) => {
        await Promise.allSettled([
          stopSandbox(`relay-preview-${d.id}`).catch(() => {}),
          stopSandbox(`relay-deploy-${d.id}`).catch(() => {}),
          ...(d.name ? [stopSandbox(d.name).catch(() => {})] : [])
        ]);
        put('deployments', { id: d.id, status: 'failed', error: 'Deployment startup interrupted' });
      })
    );
  }

  const runningDeployments = all('deployments').filter((d) => d.status === 'running');
  if (runningDeployments.length > 0) {
    const inspectRunning = options?.inspectContainerRunning || defaultInspectContainerRunning;
    await Promise.allSettled(
      runningDeployments.map(async (d) => {
        const alive = await inspectRunning(d.name || '');
        if (!alive) {
          put('deployments', { id: d.id, status: 'stopped', error: 'Deployment container stopped during restart' });
          clearDeploymentLastUsed(d.id);
        }
      })
    );
  }

  const startingConsoles = all('consoles').filter((c) => c.status === 'starting');
  if (startingConsoles.length > 0) {
    await Promise.allSettled(
      startingConsoles.map(async (c) => {
        await Promise.allSettled([
          stopSandbox(`relay-console-${c.id}`).catch(() => {}),
          ...(c.name ? [stopSandbox(c.name).catch(() => {})] : [])
        ]);
        put('consoles', { id: c.id, status: 'failed', port: null, error: 'Console startup interrupted' });
        clearConsoleLastUsed(c.id);
      })
    );
  }

  const runningConsoles = all('consoles').filter((c) => c.status === 'running');
  if (runningConsoles.length > 0) {
    const inspectRunning = options?.inspectContainerRunning || defaultInspectContainerRunning;
    await Promise.allSettled(
      runningConsoles.map(async (c) => {
        const alive = await inspectRunning(c.name || '');
        if (!alive) {
          put('consoles', { id: c.id, status: 'stopped', port: null, error: 'Console container stopped during restart' });
          clearConsoleLastUsed(c.id);
        }
      })
    );
  }

  recoverExternalOperations();
  ensureDefaultConnections();
}
