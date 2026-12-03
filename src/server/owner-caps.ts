import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Immutable execution identity of a running job, validated when the owner starts
 * its worker. Owner-side operations derive their permissions from this capability
 * (never from worker-supplied fields) and still re-validate the live job, author
 * and project access inside the same transaction as the mutation.
 */
export interface JobCapability {
  jobId: string;
  authorId: string;
  projectId: string;
  repoId: string;
  kind: string;
  connectionId?: string;
  deploymentId?: string;
  tools: string[];
  hostTerminal: boolean;
}

const sha = (s: string) => createHash('sha256').update(s).digest();
const caps = new Map<string, { cap: JobCapability; tokenHash: Buffer }>();

export function grantJobCapability(cap: JobCapability): string {
  const token = randomBytes(32).toString('base64url');
  caps.set(cap.jobId, { cap: Object.freeze({ ...cap, tools: [...cap.tools] }), tokenHash: sha(token) });
  return token;
}

export function revokeJobCapability(jobId: string): void {
  caps.delete(jobId);
}

export function verifyJobCapability(jobId: unknown, token: unknown): JobCapability | undefined {
  if (typeof jobId !== 'string' || typeof token !== 'string') return undefined;
  const entry = caps.get(jobId);
  const given = sha(token);
  // Always compare, so an unknown job id is not distinguishable by timing.
  const expected = entry ? entry.tokenHash : sha('unknown');
  const ok = timingSafeEqual(given, expected);
  return ok && entry ? entry.cap : undefined;
}

export function activeCapabilityCount(): number {
  return caps.size;
}

/** Clears every capability (used on shutdown and in tests). */
export function revokeAllJobCapabilities(): void {
  caps.clear();
}
