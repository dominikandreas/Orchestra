# Model catalog freshness

Pi ships static builtin model data, but the live catalog (new models,
corrected limits/pricing) is served overlay-style by pi.dev per provider
(`withRemoteCatalog` in `@earendil-works/pi-coding-agent`). Owner `runtime()`
instances never fetch on their own (`refreshOnCreate: false`), so this service
owns the only network refresh path.

## How it works (`src/server/model-catalog.ts`)

- Centralized + deduplicated: concurrent `refreshModelCatalog()` callers share
- Auth-gated fetch without user credentials: Pi only fetches a provider's public
  shard when auth resolves for it (`refreshModelsAuth: "configured"`), so the
  refresh runs with in-memory gate-pass placeholders (never persisted, never
  transmitted — catalog requests carry no auth headers). Radius and OpenRouter
  are excluded from the shared pass because their refresh transmits credentials
  (org gateway config / per-key personalization); their overlays keep whatever
  user sessions persist. OpenAI-Codex (OAuth-only) uses an OAuth-flavored
  placeholder. Verified: 39 providers fetched, zero errors, overlay merged over
  builtins.
  one in-flight promise (`inFlight`).
- Non-blocking: the scheduler (`startModelCatalogScheduler()`, wired in
  `src/server/index.ts`, stopped on shutdown) fires a stale-at-startup refresh
  in the background and then runs every 24h by default
  (`ORCHESTRA_MODEL_CATALOG_INTERVAL_MS` / `RELAY_MODEL_CATALOG_INTERVAL_MS`,
  minimum 10s). Request paths only do a local stored-overlay restore
  (`runtime()` / `workspaceModelRuntime()` call `refresh({allowNetwork:false})`
  after creation), so model requests never wait on the network.
- Bounded: Pi's 4s per-provider attempt timeout plus a 60s overall refresh
  timeout (`MODEL_CATALOG_REFRESH_TIMEOUT_MS`).
- Failure-safe: per-provider errors are recorded in the persisted status row
  (`system/modelCatalogStatus`) with bounded exponential backoff
  (`nextRetryDelayMs()`: 60s base, 1h max, deterministic for tests); a provider
  shard that decodes to an empty model list while a non-empty last-known-good
  entry exists is restored from the pre-refresh snapshot instead of wiping
  usable metadata. Network validation errors are thrown after persistence so
  the scheduler backs off via `nextScheduleDelayMs()`.
- Owner-only writes: `refreshModelCatalog()` throws `StoreReadOnlyError` on
  read-only workers; the scheduler no-ops there. `PI_OFFLINE` set means
  stored-only refresh (no network).
- Workspace isolation: `workspaceModelRuntime()` builds an in-memory store
  seeded from the persisted overlay file (`createSeededWorkspaceModelsStore()`)
  — isolated execution sees the same validated metadata without sharing
  credentials or touching the network. Seeding never throws.

## Admin control

- `GET /api/model-catalog/status` (any authenticated user): source (`pi.dev`),
  base URL, interval, last success/attempt, last error, per-provider errors,
  provider/model counts, `refreshing` / `stale` / `offline` flags.
- `POST /api/model-catalog/refresh` (admin only, `{force?: boolean}`):
  manual refresh; `force: true` bypasses Pi's 4h per-provider throttle.
- Settings → Connections shows a Model catalog panel with freshness and
  Refresh/Force buttons (admin only).

## Override precedence (unchanged)

Explicit connection `config.models` > pi.dev remote overlay > static builtin.
Local `models.json`, connection-specific config, and approved extension
providers keep precedence; the overlay only fills in provider metadata.

## Stage default

All pipeline stages default to `meta / muse-spark-1.3-contributor`
(`RECOMMENDED_PIPELINE_MODEL`, re-exported by `change-pipeline.ts` and in
`src/shared/constants.ts` for the UI). Unavailable explicit models block the
stage instead of silently substituting.

## Metadata refresh vs SDK updates

- Catalog refresh (this service): safe, automatic, overlay-only. Never changes
  code or dependencies; failures keep serving last-known-good data.
- SDK/provider dependency updates (`@earendil-works/pi-*`): reviewed upgrades
  that change static builtin data and runtime code. These go through Dependabot
  (see `.github/dependabot.yml`: weekly `bun` updates for `@earendil-works/*`,
  labelled `dependencies` + `pi-sdk`) and require normal review + test runs —
  never silent auto-merge.

## Freshness vs the separate credential-owner-IPC fix

Possible overlap area `src/server/providers.ts` with the open
credential-owner-IPC fix is limited to adjacent `runtime()` lines; this change
only adds a stored-overlay restore plus seeded workspace stores and does not
alter credential storage, IPC, or transport isolation.
