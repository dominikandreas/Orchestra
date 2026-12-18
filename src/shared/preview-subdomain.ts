/**
 * Shared pure preview-subdomain helpers (zero external dependencies).
 *
 * Used by both server (`src/server`) and web (`src/web`) to normalize, validate,
 * and slugify single-label preview subdomains compatible with wildcard TLS `*.<preview-domain>`.
 */

export const PREVIEW_SUBDOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const RESERVED_SYSTEM_PREVIEW_LABEL_RE = /^[dc]-[0-9a-f]{32}$/;

export type PreviewSubdomainValidationResult =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

/** Normalize a raw subdomain input by trimming whitespace and lowercasing; returns null when empty or non-string. */
export function normalizePreviewSubdomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const normalized = input.trim().toLowerCase();
  return normalized || null;
}

/** Return true iff `label` is a valid single-label DNS host label that does not use reserved `d-<uuid>` / `c-<uuid>` forms. */
export function isValidNamedPreviewLabel(label: string): boolean {
  return (
    typeof label === 'string' &&
    PREVIEW_SUBDOMAIN_LABEL_RE.test(label) &&
    !RESERVED_SYSTEM_PREVIEW_LABEL_RE.test(label)
  );
}

/**
 * Validate an explicit `previewSubdomain` input.
 *
 * - `undefined`, `null`, or `""` are valid and mean "no named subdomain / clear".
 * - Pure whitespace strings (e.g. `"   "`) are rejected so accidental blank inputs are flagged.
 * - Non-empty strings are trimmed, lowercased, and checked against single-label DNS & reserved-label rules.
 */
export function validatePreviewSubdomain(input: unknown): PreviewSubdomainValidationResult {
  if (input === undefined || input === null || input === '') {
    return { ok: true, value: null };
  }
  if (typeof input !== 'string') {
    return { ok: false, error: 'Preview subdomain must be a string or null.' };
  }
  const normalized = normalizePreviewSubdomain(input);
  if (!normalized) {
    return {
      ok: false,
      error: 'Preview subdomain cannot be blank whitespace. Pass null or "" to clear it.'
    };
  }
  if (normalized.includes('.')) {
    return { ok: false, error: 'Preview subdomain must be a single DNS label without dots.' };
  }
  if (normalized.length > 63) {
    return { ok: false, error: 'Preview subdomain must be 63 characters or fewer.' };
  }
  if (!PREVIEW_SUBDOMAIN_LABEL_RE.test(normalized)) {
    return {
      ok: false,
      error: 'Preview subdomain must use lowercase letters, digits, or hyphens, and start and end with a letter or digit.'
    };
  }
  if (RESERVED_SYSTEM_PREVIEW_LABEL_RE.test(normalized)) {
    return { ok: false, error: 'Preview subdomain uses a reserved system label format.' };
  }
  return { ok: true, value: normalized };
}

/**
 * Derive a valid, unreserved DNS label slug from a human label (e.g. `customName`),
 * returning `null` if no valid named label can be produced.
 */
export function slugifyPreviewSubdomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const ascii = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const slug = ascii
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
  if (!slug || !isValidNamedPreviewLabel(slug)) return null;
  return slug;
}
