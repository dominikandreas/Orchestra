import { unavailableWorkerDefault, settingsSchema, type WorkerSettings } from '../../shared/worker-models';

function key(userId: string, projectId: string) {
  return `orchestra.workerModels.v1.${JSON.stringify([userId, projectId])}`;
}

export function readWorkerDefault(userId: string | undefined, projectId: string) {
  if (!userId || !projectId) return;
  try {
    const raw = localStorage.getItem(key(userId, projectId));
    if (!raw || raw.length > 256000) return;
    const parsed = settingsSchema.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.mode === 'auto') return parsed.data;
  } catch { /* Corrupt data or disabled storage. */ }
}

export function saveWorkerDefault(userId: string | undefined, projectId: string, settings: WorkerSettings) {
  if (!userId || !projectId) return false;
  try {
    const value = settingsSchema.parse(settings);
    if (value.mode === 'inherit') localStorage.removeItem(key(userId, projectId));
    else localStorage.setItem(key(userId, projectId), JSON.stringify(value));
    return true;
  } catch { return false; }
}

export async function postWithWorkerDefault<T>(userId: string | undefined, projectId: string,
  post: (defaults: {workerModels?: WorkerSettings}) => Promise<T>): Promise<T> {
  const workerModels = readWorkerDefault(userId, projectId);
  if (!workerModels) return post({});
  try {
    return await post({ workerModels });
  } catch (error) {
    // Never replay an ambiguous POST or silently discard a restricted pool or pin.
    if (!(error instanceof Error) || (error as Error & {status?: number}).status !== 400 ||
        error.message !== unavailableWorkerDefault ||
        !window.confirm(`${unavailableWorkerDefault} Clear them and continue with Inherit, without the saved pool or pins?`)) throw error;
    if (JSON.stringify(readWorkerDefault(userId, projectId)) === JSON.stringify(workerModels)) {
      saveWorkerDefault(userId, projectId, {mode: 'inherit'});
    }
    return post({});
  }
}
