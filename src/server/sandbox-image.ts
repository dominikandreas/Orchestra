// Single source of truth for the default sandbox image. Override with
// ORCHESTRA_SANDBOX_IMAGE (RELAY_SANDBOX_IMAGE is the legacy alias).
// See docker/sandbox/Dockerfile for the image that adds Chromium + Xvfb.
export const FALLBACK_SANDBOX_IMAGE = 'node:24-bookworm';

export function defaultSandboxImage(): string {
 return process.env.ORCHESTRA_SANDBOX_IMAGE || process.env.RELAY_SANDBOX_IMAGE || FALLBACK_SANDBOX_IMAGE;
}
