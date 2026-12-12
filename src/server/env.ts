// User-facing environment variables follow the Phase 1A contract documented in
// README.md: ORCHESTRA_* is the public name and takes precedence; legacy RELAY_*
// remains supported as a fallback. Readers that need the pair before the store's
// compat shim runs (or that read lazily per request) should use these helpers so
// the precedence is stated once instead of per call site.
export function tlsCertPath(): string | undefined {
  return process.env.ORCHESTRA_TLS_CERT || process.env.RELAY_TLS_CERT || undefined;
}

export function tlsKeyPath(): string | undefined {
  return process.env.ORCHESTRA_TLS_KEY || process.env.RELAY_TLS_KEY || undefined;
}

export function dashboardListenerPort(): number {
  return Number(process.env.PORT || 4310);
}

export function previewListenerPort(): number {
  return Number(process.env.ORCHESTRA_PREVIEW_PORT || process.env.RELAY_PREVIEW_PORT || 4311);
}
