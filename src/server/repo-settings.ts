import { z } from 'zod';
import { THINKING_LEVELS } from '../shared/constants.js';
import { fallbackModelChainSchema, validateFallbackChainEntries } from './fallback-model-settings.js';
import { branches, updateRepositorySource } from './git.js';
import { httpError } from './http-error.js';
import { usable } from './providers.js';
import { safeRepository } from './repository-projection.js';
import { audit, put, type Row } from './store.js';

const nonEmptyStr = z.string().trim().min(1).max(20000);

export const repoSettingsSchema = z.object({
  name: nonEmptyStr.optional(),
  source: nonEmptyStr.optional(),
  base: nonEmptyStr.optional(),
  testCommand: z.string().max(5000).optional(),
  previewCommand: z.string().max(5000).optional(),
  image: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]+$/).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  autonomy: z.enum(['approve', 'prepare', 'auto']).optional(),
  connectionId: z.string().optional(),
  model: z.string().optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  requireReview: z.boolean().optional(),
  fallbackModels: fallbackModelChainSchema.nullable().optional()
});

export type RepoSettingsUpdate = z.infer<typeof repoSettingsSchema>;

/**
 * Validate and apply repository configuration updates, including branch,
 * connection usability, source relocation, and audit logging.
 */
export async function updateRepositorySettings(
  repo: Row,
  input: RepoSettingsUpdate,
  actorUserId: string,
  authorize?: () => void
): Promise<Row> {
  const b = repoSettingsSchema.parse(input);
  if (b.base && !(await branches(repo)).includes(b.base)) {
    throw httpError(400, 'Base branch does not exist');
  }
  if (b.connectionId !== undefined && b.connectionId !== '' && !usable(b.connectionId, actorUserId, repo.projectId)) {
    throw httpError(400, 'Selected connection is unavailable');
  }
  let validatedFallbacks = b.fallbackModels;
  if (Array.isArray(b.fallbackModels) && b.fallbackModels.length > 0) {
    validatedFallbacks = await validateFallbackChainEntries(b.fallbackModels, actorUserId, {
      scope: 'repo',
      projectId: repo.projectId
    });
  }
  const { source: sourceInput, fallbackModels: _rawFallbacks, ...rest } = b;
  authorize?.();
  let nextSource: string | undefined;
  if (sourceInput !== undefined) {
    nextSource = await updateRepositorySource(repo, sourceInput, authorize);
    audit(actorUserId, 'repository.source.update', repo.id);
  }
  if (Object.keys(rest).length > 0 || validatedFallbacks !== undefined || nextSource === undefined) {
    audit(actorUserId, 'repository.configure', repo.id);
  }
  return safeRepository(put('repos', { id: repo.id, ...rest, ...(validatedFallbacks !== undefined ? { fallbackModels: validatedFallbacks } : {}), ...(nextSource !== undefined ? { source: nextSource } : {}) }));
}
