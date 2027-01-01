import { z } from 'zod';
import { createLocalRepository, importRepository } from './git.js';
import { httpError } from './http-error.js';
import { ensureProjectKnowledge } from './project-metadata.js';
import { safeRepository } from './repository-projection.js';
import { audit, del, get, GLOBAL_WORKSPACE_PROJECT_ID, put } from './store.js';

const nonEmpty = z.string().trim().min(1).max(20000);
export const createProjectSchema = z.object({
  name: nonEmpty,
  description: z.string().max(2000).default('')
});

export const importRepoSchema = z.object({
  projectId: z.string().uuid().optional(),
  name: nonEmpty,
  source: nonEmpty,
  base: nonEmpty.optional(),
  createLocal: z.boolean().default(false)
});
export const importRepoRequestSchema = importRepoSchema.required({ projectId: true });

export async function createProjectRecord(input: z.infer<typeof createProjectSchema>, actorUserId: string) {
  const project = put('projects', input);
  try {
    await ensureProjectKnowledge(project);
  } catch (error) {
    del('projects', project.id);
    throw error;
  }
  audit(actorUserId, 'project.create', project.id);
  return project;
}

export async function createOrImportRepository(input: z.infer<typeof importRepoRequestSchema>, actorUserId: string) {
  const { projectId, name, source, base, createLocal } = input;
  if (projectId === GLOBAL_WORKSPACE_PROJECT_ID) throw httpError(400, '__global__ is a virtual workspace scope only');
  if (!get('projects', projectId)) throw httpError(404, 'Project not found');
  if (createLocal && /^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i.test(source)) {
    throw httpError(400, 'Local repository creation requires a filesystem path');
  }
  const location = createLocal ? await createLocalRepository(source, name, base) : source;
  const repo = await importRepository(location, name, projectId, base);
  audit(actorUserId, createLocal ? 'repository.create' : 'repository.import', repo.id);
  return safeRepository(repo);
}
