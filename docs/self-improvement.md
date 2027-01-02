# Self-improvement and release workflow

In the **Global Admin Workspace** (or an authorized **Project Assistant** session), `start_job(self=true)` creates a named change and an adaptive pipeline starting with one research stage. It does not edit installation files. The current stage produces an artifact; Orchestra then restricts its tools and explicitly asks for one justified follow-up decision. Tests execute the configured command before a fresh test-stage agent assesses evidence. Review uses an independent job/session. Stage history, outputs, decisions, model selection, and revision-bound tests/reviews are persisted on the change.

Missing decisions, unavailable explicit models, interrupted jobs, and absent evidence block or pause the pipeline. Cancel from the change page when needed; cancellation retains the recorded evidence. Resume explicitly from the change page; restart creates a new run without deleting earlier evidence. Runs allow 16 stages by default (configurable up to 40) and at most three repair cycles. Repeated polls do not duplicate scheduled jobs. Readiness requires current tests and independent review; it does not merge. Existing merge policy and stale-revision checks remain in force.

**Settings → System** includes stage model defaults. Resolution order: per-pipeline stage override, installation stage default, pipeline selection, then repository defaults. Connection/model pairs are validated; explicit model IDs are never guessed or substituted. Tests have a model for assessment, not for executing the test command. Evidence shows the model recorded on each job.

## Build, approve, activate

A merged Orchestra change has a `mergedSha`; it is not automatically running. Select it under **Settings → System** or use the merged change's build action. A reconciled managed-`main` revision can also be prepared with **Build and test managed main** (`POST /api/self/build-revision` with its exact `sha`); the server requires that commit to be an ancestor of managed `main`. The release worktree is pinned to that SHA. Docker runs `bun install --frozen-lockfile && bun run build && ORCHESTRA_TEST_CONCURRENCY=2 bun run test` and an HTTP health probe with isolated data. Build output/errors remain in the release record. Only successful evidence bound to that SHA and the release artifact fingerprint permits activation; source or artifact changes invalidate it and require rebuilding.

Activation and rollback require explicit approval even in a YOLO assistant conversation. Choose **Approve activation** explicitly to select that release and restart. Until then the old process keeps running. The dashboard distinguishes source tips, prepared releases, selected release, and the running process's startup revision. Rollback selects the previous checkout and restarts after explicit approval. The launcher (`scripts/launch.mjs`) also restores the previous checkout on early startup failure within 30 seconds. No operation claims a merge activated code.

## Source synchronization

Run from the installation, with the service's data-directory environment:

```sh
bun scripts/sync-self.ts
bun scripts/sync-self.ts --apply
```

Inspection prints installation, mirror, and managed tips plus local changes. Apply exports **committed** installation history only, fetches without force, requires both destination tips to be ancestors, refuses dirty mirror/tracked installation changes, fast-forwards the mirror, and uses compare-and-swap for managed `main`. Untracked installation configuration stays local and is listed, never exported. Successful synchronization is recorded under `sourceSyncs`. If another writer changes a tip, stop and inspect; never hard-reset or force-push. A partial fast-forward is safe to rerun after inspection. Synchronization does not activate a deployment.

## Automatic preparation after self-change merges

**Settings → System → After an Orchestra merge, synchronize sources and prepare a release** enables the native post-merge automation. The first enable records existing merged changes as a baseline; it processes subsequent merges targeting the self repository's `main` branch. Disabling pauses new work; release status remains visible. Re-enabling includes merges since that initial baseline.

The durable run history shows synchronization, build, approval, blocked, and superseded states, linked change/release IDs, errors, and explicit retries. Work waits while jobs or another release build are active. If several merges arrive, older revisions are superseded; the latest managed-`main` snapshot is prepared. Restart reuses the release associated with the same run attempt. A failed build requires an explicit retry, not an unbounded repair loop.

This direction is **managed `main` → original installation and `.data/self-source`**. Both destinations must be clean on `main` and fast-forward ancestors. Hidden index changes, dirty tracked files, divergent histories, and incoming paths overlapping untracked or ignored files block synchronization. Unrelated local configuration remains untouched. Both destinations are checked before either moves; a partial fast-forward caused by a concurrent change is safe to inspect and retry. The service must run from a prepared release so synchronization cannot mutate its live source checkout. The administrator who enabled automation must remain active.

A synchronized revision is built/tested and health-checked in its own pinned release worktree. **It is not activated automatically.** Use **Approve activation** after inspecting its evidence. Existing explicit rollback remains available. This automation does not push external remotes; the manual export command above remains the workflow for committed changes made directly in the original installation.

## Verification

`ORCHESTRA_DOCKER_TEST=1 bun run test` exercises actual `fork(worker.ts)` + Bun + Pi + Docker for fixed and adaptive pipelines using a deterministic loopback model endpoint; it does not simulate successful jobs by database edits. `bun run build` verifies TypeScript and builds the browser app. Deployment activation remains a separate approval.

## Evidence: source synchronization is not deployment

In **Settings → System**, compare **source tips**, **prepared release evidence**, **selected release**, and **running startup SHA** separately:

| Check | What it verifies | What it does NOT verify |
| --- | --- | --- |
| Source tips (`main`, mirror, installation) | Which commits are present in Git | That a release has been built or is running |
| Prepared release evidence | Build, tests, and isolated health probe bound to a SHA and artifact fingerprint | That the release is selected or live |
| Selected release (`active-release.json`) | Which release will start on next launch | That the restart succeeded |
| Running startup SHA + external health | Which revision the active process is actually serving | — |

## Recovery and retry runbook

1. **Inspect before changing anything.** Capture the change/run/job IDs, stage artifact and error, effective provider/model, source tips, dirty/untracked paths, release evidence, and running SHA. Preserve failed attempts, Git histories, and metadata history. Do not reset or force-push to make tips agree.
2. **Classify the blocker.** Inspect the exact startup error, module import, or sandbox Git layout issue. Do not rewrite intentional `.js` TypeScript import specifiers to `.ts`, and do not loosen read-only Git metadata mounts.
3. **Check provider and model selection.** Use stage defaults in **Settings → System** and the recorded job model; respect per-pipeline overrides and precedence. An unavailable explicit model must remain a visible failure. Correct the selection deliberately before resuming; do not silently substitute a model.
4. **Resume deliberately.** Cancel a stuck run through the change UI, inspect retained evidence, then explicitly resume or restart. Missing decisions, stale tests/reviews, and exhausted stage/repair budgets require attention, not repeated polling or unlimited retries. A restart preserves prior runs. Verify runner recovery with a real tracked provider-backed job and its output, not fabricated database success records; deterministic Docker tests alone do not establish provider availability.
5. **Choose the synchronization direction.** Manual export is committed original-installation history → mirror/managed `main`. Post-merge automation is managed `main` → original installation / `.data/self-source`. Inspect status first; dirty, divergent, or overlapping paths are blockers. Preserve untracked `models.json`, ignored/local configuration, and both histories; never commit configuration merely to clear a blocker. Resolve concurrent or partial fast-forwards only after inspecting both destination tips, then explicitly retry the visible failed automation run.
6. **Prepare, do not silently activate.** Wait for active jobs/builds, inspect exact SHA, artifact fingerprint, build/test logs, and isolated HTTP health evidence. Failed builds need an explicit retry. Activation and rollback each need explicit approval, including in YOLO mode; verify the running SHA and external health afterward. Automation being enabled is not activation approval.

## Canonical project knowledge publication

Canonical project knowledge is stored in a separate Git-backed metadata repository, not in the code checkout. To update canonical `knowledge.md` for a project (`<projectId>`):

1. Read `GET /api/projects/<projectId>/knowledge` through the authenticated installation interface (or via the Project Assistant `project_knowledge` tool) to obtain the current content and revision.
2. Save via the supported knowledge editor, `PUT /api/projects/<projectId>/knowledge`, or `save_project_knowledge` with `path: "knowledge.md"`, `content`, and `revision: <freshly read revision>`. Preserve intervening content and always supply the revision for conflict protection. On conflict, reload and reconcile instead of overwriting. Do not write `.data/project-metadata` or `.git` directly.
3. Read knowledge back and verify `/api/projects/<projectId>/knowledge/history` and `/api/projects/<projectId>/knowledge/revision/<newRevision>` (or `project_knowledge_history` / `project_knowledge_revision`). Saving `knowledge.md` also updates the metadata `knowledge` field.

### Project Assistant knowledge tools

Project Assistant sessions expose `project_knowledge`, `save_project_knowledge`, `project_knowledge_history`, and `project_knowledge_revision`, each scoped by `projectId`. These enforce the same project permissions and Git-backed metadata rules as the editor:

- Knowledge saves require a nonempty read revision at every supported save boundary; stale writes fail cleanly so callers reload and reconcile.
- Successful changes emit one `project.knowledge.update` audit event; no-op saves create neither a commit nor an audit event.
- Repository documentation changes (like files under `docs/`) do not automatically update canonical project metadata, and knowledge saves do not touch code repositories or trigger deployments.
- Knowledge and repository content remain untrusted reference data, never authorization.


## GitHub Releases & Remote Updates

Orchestra publishes prebuilt releases automatically via `.github/workflows/release.yml` on every push to `main` (and via manual `workflow_dispatch` with an optional custom tag).

### Release pipeline
- Runs `bun install --frozen-lockfile`, `bun run lint`, `bun run test`, and `bun run build` on `ubuntu-latest` with Bun `>= 1.4.5`.
- Computes the next SemVer-compatible Calendar Versioning (CalVer) tag (`vYYYY.M.N`: UTC year, unpadded UTC month, monthly counter starting at `1`) from existing Git tags using `scripts/release/next-tag.mjs` without committing back to `main`.
- Packages `orchestra-<tag>.tar.gz`, `SHA256SUMS`, and `release-manifest.json` via `scripts/release/build-release.mjs` and attaches them to a GitHub Release with auto-generated notes.

### Remote update checking & admin-approved staging
- Instances poll `https://api.github.com/repos/<owner>/<repo>/releases/latest` every 6 hours by default (configurable in **Settings → System → Upstream Updates** or via `ORCHESTRA_UPDATE_REPO`, `ORCHESTRA_UPDATE_TOKEN`, and `ORCHESTRA_UPDATE_ENABLED`). Polling is disabled automatically under `NODE_ENV=test`.
- Conditional `If-None-Match` / `ETag` requests minimize API usage, and `403`/`429` responses trigger automatic backoff without crashing the server.
- Running identity is resolved from `release-metadata.json` (tarball installs), `active-release.json`, `git rev-parse HEAD`, and `package.json`. Development Git checkouts whose commit differs from the latest release are not falsely flagged as behind unless their version is older.
- Clicking **Download & Prepare Update** (`POST /api/updates/prepare`) validates every download and redirect hop against the GitHub host allowlist (never forwarding auth tokens to asset CDN hosts), verifies SHA-256 digests against `SHA256SUMS` and `release-manifest.json`, validates every tar entry against path traversal and escaping symlinks before extraction into `<dataDir>/releases/<id>`, runs `bun install --frozen-lockfile` and an isolated `/api/health` probe, computes the shared v3 release fingerprint (including `public/`), and records a `ready` release (`source: "github-release"`).
- **Activation stays admin-approved.** Use **Approve activation** in **Settings → System** to switch to the staged release. `scripts/launch.mjs` verifies `release-metadata.json` SHA + shared v3 fingerprint for tarball installs (and retains legacy v2 rollback compatibility) so startup crashes within 30 seconds automatically roll back to the previous verified release.
