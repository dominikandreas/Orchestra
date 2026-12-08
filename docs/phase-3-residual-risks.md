# Phase 3 Residual Risks & Scope Notes

This document records the residual risks, intentional scope boundaries, and verification invariants across Phase 3 milestones (M1–M5).

## M1 — Versioned SQLite Migrations & Additive Index
- **Idempotency & `PRAGMA user_version`:** Migrations in `src/server/migrations.ts` use `IF NOT EXISTS` and bump `user_version` per batch so partial runs can retry safely. Any future destructive migration (table/column drop or rewrite) must introduce explicit transactional backup/rollback handling rather than relying on `IF NOT EXISTS`.
- **Readonly worker opening:** Workers with `RELAY_STORE_ROLE=readonly` skip schema writes; the primary process must always run migrations before spawning readonly workers.

## M2 — Shared `api-types` & `zodToTypeBox` / `defineZodTool`
- **Loose DTO index signatures:** `src/shared/api-types.ts` preserves `[key: string]: unknown` on `ApiRow`-derived DTOs to match dynamic SQLite JSON `Row` records without breaking callers. Server-side redaction (`src/server/store/redact.ts`) remains the enforcement boundary for stripping secrets on user/device payloads.
- **Closed Zod kind set in `zodToTypeBox`:** `src/shared/tool-schema.ts` intentionally supports only `string`, `number`, `boolean`, `any`, `literal`, `enum`, `union`, `array`, `optional`, `default`, `object`, and `record` (with string keys), throwing fast on unsupported kinds (e.g. `transform`, `discriminatedUnion`, `tuple`, `lazy`) instead of silently degrading wire projections. `.default(x)` projects the inner type and marks object properties `Type.Optional` to match legacy TypeBox wire JSON byte-for-byte.

## M3 — Monolith Decomposition (Backend & Frontend Barrels)
- **Function-body-only import cycle in `store/`:** `src/server/store/records.ts`, `src/server/store/redact.ts`, and `src/server/store/caches.ts` form an import cycle. All cross-module references (`all`, `invalidateSecretsCache`, `refreshExternalCaches`) are invoked only inside function bodies, and `src/server/store.ts` evaluates `./store/runtime.js` first. Adding any top-level evaluation dependency across these three modules would break module initialization; a warning comment has been added to `src/server/store/records.ts`.
- **Intentional barrel export widening in `jobs.ts` and `deployments.ts`:**
  - `src/server/jobs.ts` re-exports `ensureOwnerIpc` (from `./jobs/runtime.js`), which was module-private before the split, so `jobs/` submodules and tests can access it cleanly.
  - `src/server/deployments.ts` re-exports internal auth/cookie helpers from `./deployments/auth.js` (`parseCookies`, `stripOrchestraCookies`, `isAuthorizedForDeploymentUser`, `authorizeDeploymentRequest`, `claimGrant`, `renderOpenPage`, `sendOpenPageResponse`, `sendPlainError`, `handleClaimRequest`) alongside `authorizeDeployment` and `claimGrantToken`. These are barrel re-exports only and do not expose new HTTP routes or weaken `authorizeDeployment`/`claimGrantToken`.
- **Frontend splits (`src/web/`):** `src/web/pages/modals.tsx`, `src/web/session-view.tsx`, and `src/web/project-workspace.tsx` keep their existing public exports via barrels/re-exports.

## M4 — CSS Token Unification
- **Exact-value aliasing invariant:** Shared color, terminal, and radius custom properties are defined identically in both `:root, [data-theme="dark"]` and `[data-theme="light"]` in `src/web/style.css` and `src/web/workspace/workspace-tokens.css` so resolved CSS values remain identical in both light and dark themes.
- **Untouched overrides & singletons:** `.hljs` syntax-highlighting rules in `src/web/project-workspace.css` and `src/web/workspace/workspace-transcript.css` are deliberately left untouched. Theme-specific `[data-theme="light"] .ws-tone-*` rules and single-use literal colors (e.g. `.pw-checkerboard`, `.pw-video-player`) remain local where they are not duplicated across components.
- **Regression guard:** `tests/css-tokens.test.ts` verifies that both theme blocks in `style.css` and `workspace-tokens.css` define identical token sets and that consolidated raw color/radius literals do not reappear outside token declarations and `.hljs` overrides.

## M5 — Build Gates, Single-Source Tool Schemas, & Lint Scope
### M5a — TypeScript Project References (`tsconfig*.json`)
- `tsconfig.json` orchestrates `tsconfig.web.json`, `tsconfig.node.json`, and `tsconfig.test.json` via `tsc --build tsconfig.json` with `strict`, `noUnusedLocals`, and `noUnusedParameters` enabled in `tsconfig.base.json`.
- `tsconfig.test.json` includes `src` alongside `tests` and `scripts` (overlapping `tsconfig.node.json`), which is redundant for type-checking `src` but keeps test-side imports self-contained.

### M5b — Remaining `Type.Object` Tool Sites
All dual TypeBox+Zod tool definitions (both inline and downstream-Zod-backed) are migrated to single-source Zod schemas via `zodToTypeBox` / `defineZodTool`, guarded by byte-identical wire-projection tests in `tests/tool-schema.test.ts` (covering `start_job`, `resume_job`, `resume_pipeline`, `repo_tree`, `repo_file`, `repo_search`, `repo_commits`, `check_jobs`, `inspect_job`, `wait_for_jobs`, `watch_jobs`, `check_subagents`, `workspace check_jobs`, `plan_change`, `create_skill`, `project_knowledge_revision`, `start_change_pipeline`, `external_deploy_action`, `propose_deployment_connection`, `request_admin_action`, `draft_pi_extension`, and `verify_docker_tests`).

The remaining 43 `Type.Object` sites across 7 files are intentionally left as-is:
- **Dynamic external MCP fallback (1 site):** `src/server/mcp.ts` (`Type.Object({})` fallback when an external MCP server omits `inputSchema`).
- **TypeBox JSON-Schema metadata not emitted by `zodToTypeBox` (3 sites in `src/server/worker.ts`):** `host_terminal` (`description` on fields), `propose_workflow` (`minimum: 5` on `intervalMinutes`), and `choose_next_stage` (`description` on fields).
- **Single-definition TypeBox tools with no duplicate Zod schema (39 sites):**
  - `src/server/workspace-tools.ts` (9): `list_files`, `read_file`, `write_file`, `read_memory`, `update_memory`, `bash`, `spawn_agent`, `message_session`, `session_tree`.
  - `src/server/workspace-project-knowledge-tools.ts` (10): `project_state`, `workspace_state`, `project_knowledge`, `save_project_knowledge`, `project_knowledge_history`, `inspect_change`, `inspect_record`, `list_skills`, `use_skill`, `deactivate_skill`.
  - `src/server/workspace-project-change-tools.ts` (7): `stop_change_pipeline`, `steer_job`, `create_change`, `refresh_change`, `merge_change`, `close_change`, `delete_change` (note: `steer_job` asserts custom runtime error messages).
  - `src/server/workspace-project-deploy-tools.ts` (5): `list_deployments`, `deploy_app`, `redeploy_app`, `stop_deployment`, `deployment_logs`.
  - `src/server/workspace-project-admin-tools.ts` (5): `self_status`, `sync_self_sources`, `prepare_release`, `request_deploy_approval`, `request_rollback`.
  - `src/server/worker.ts` (3): `propose_resource`, `use_skill`, `submit_review`.

### M5c — ESLint Gate & Deferred Formatter Churn
- **ESLint (`eslint.config.mjs`, `npm run lint`):** Enforces `eslint-plugin-react-hooks` (`react-hooks/rules-of-hooks: error`, `react-hooks/exhaustive-deps: warn`) on `src/web/**/*.{ts,tsx}` alongside TypeScript parsing and core JS/TS safety rules across `src/**/*.{ts,tsx}`.
- **Scoped rule relaxations:** `@typescript-eslint/no-explicit-any` (592 pre-existing occurrences across `Row`/TypeBox/Pi boundaries), `@typescript-eslint/no-unused-vars` (covered by `tsc --build` `noUnusedLocals`/`noUnusedParameters` without flagging unused catch bindings), `no-empty` catch blocks (`allowEmptyCatch: true`), `no-control-regex`, and `preserve-caught-error` are disabled; `no-unsafe-finally`, `no-useless-assignment`, and `prefer-const` are kept at `warn` so pre-existing code is flagged without failing CI. Resolving the 33 `react-hooks/exhaustive-deps` warnings and 15 server/web warnings is deferred to dedicated follow-up fixes to keep M3/M4/M5b behavior strictly unchanged.
- **Formatter decision (Prettier/Biome deferred):** Running a repo-wide formatter (Prettier or Biome) on existing files (`src/server/worker.ts`, `src/web/project-workspace.css`, etc.) would create massive whitespace/formatting diff churn obscuring structural review. Formatting is intentionally deferred to a dedicated format-only commit after Phase 3B merges.
