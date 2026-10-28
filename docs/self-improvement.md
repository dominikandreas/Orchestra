# Self-improvement and release workflow

System Assistant `start_job(self=true)` creates a named change and an adaptive pipeline starting with one research stage. It does not edit installation files. The current stage produces an artifact; Orchestra then restricts its tools and explicitly asks for one justified follow-up decision. Tests execute the configured command before a fresh test-stage agent assesses evidence. Review uses an independent job/session. Stage history, outputs, decisions, model selection and revision-bound tests/reviews are persisted on the change.

Missing decisions, unavailable explicit models, interrupted jobs and absent evidence block/pause the pipeline. Resume explicitly from the change page; restart creates a new run without deleting earlier evidence. Runs allow 16 stages by default (configurable up to 40) and at most three repair cycles. Repeated polls do not duplicate scheduled jobs. Readiness requires current tests and independent review; it does not merge. Existing merge policy and stale-revision checks remain in force.

Settings → system releases includes stage model defaults. Resolution: per-pipeline stage override, installation stage default, pipeline selection, repository defaults. Connection/model pairs are validated; explicit model IDs are never guessed or substituted. Tests have a model for assessment, not for executing the test command. Evidence shows the model recorded on each job.

## Build, approve, activate

A merged Orchestra change has a `mergedSha`; it is not automatically running. Select it under system releases or use the merged change's build action. A reconciled managed-main revision can also be prepared with **Build and test managed main** (`POST /api/self/build-revision` with its exact `sha`); the server requires that commit to be an ancestor of managed main. The release worktree is pinned to that SHA. Docker runs `npm ci && npm run build && ORCHESTRA_TEST_CONCURRENCY=2 npm test` and an HTTP health probe with isolated data. Build output/errors remain in the release record. Only successful evidence bound to that SHA permits activation; source changes invalidate it.

Activation and rollback require explicit approval even in a YOLO assistant conversation. Choose **Approve activation** explicitly to select that release and restart. Until then the old process keeps running. The dashboard distinguishes source tips, prepared releases, selected release and the running process's startup revision. Rollback selects the previous checkout and restarts after explicit approval. The launcher also restores the previous checkout on early startup failure. No operation claims a merge activated code.

## Source synchronization

Run from the installation, with the service's data-directory environment:

```
node --import tsx scripts/sync-self.ts
node --import tsx scripts/sync-self.ts --apply
```

Inspection prints installation, mirror and managed tips plus local changes. Apply exports **committed** installation history only, fetches without force, requires both destination tips to be ancestors, refuses dirty mirror/tracked installation changes, fast-forwards the mirror and uses compare-and-swap for managed main. Untracked installation configuration stays local and is listed, never exported. Successful synchronization is recorded under `sourceSyncs`. If another writer changes a tip, stop and inspect; never hard-reset or force-push. A partial fast-forward is safe to rerun after inspection. Synchronization does not activate a deployment.

## Reconciliation on 2026-10-27

The mirror was clean at `965e8ea` (the original Relay snapshot). Managed main `a2e81be` descended from that snapshot; the scanner incorrectly called a locally-ahead branch diverged. The installation was at `e2ba9a5` with a separate history, three pre-existing tracked edits, and untracked `models.json`. Those edits were retained and completed; local model configuration was not committed.

A three-way comparison using the original snapshot exposed overlapping old/new application implementations, not a safe automatic merge. The newer project/session/agent architecture was retained while reviewing every managed change since the snapshot. Managed external-deployment and thinking-level features already existed in the installation. Missing changes were explicitly integrated: Git subprocess environment isolation (including the newer structured-diff helper), exact checkout SHA verification, serialized external mutations, transactional connection versions, and the external-deployment UI refresh/digest race protection with its regression test. Existing newer malformed-record handling and external-runner exit behavior were retained. Both histories are preserved by a reconciliation merge; subsequent synchronization is fast-forward only.

## Verification

`ORCHESTRA_DOCKER_TEST=1 npm test` exercises actual `fork(worker.ts)` + tsx + Pi + Docker for fixed and adaptive pipelines using a deterministic model endpoint; it does not simulate successful jobs by database edits. The production-provider verification task is separately recorded in the dashboard. `npm run build` verifies TypeScript and builds the browser app. Deployment activation remains a separate approval.

### Recorded verification (2026-10-28)

- `ORCHESTRA_DOCKER_TEST=1 npm test`: **148 passed, 0 failed, 0 skipped**, including real worker forks, fixed/adaptive Docker pipelines and read-only Git metadata checks.
- `npm run build`: **passed** (TypeScript and Vite); Vite reports a large-bundle warning.
- `git diff --check`: passed.
- Production-provider task `934a0311-e517-468d-ba0f-4fe7de05f09e`: **completed**, verified `/workspace`, Git HEAD `a2e81befc33b8c2bad2d3078d43f897a9f21012b` and `package.json`, no edits. It used the existing OpenAI connection and `gpt-6-astra` selection through the actual runner.
- Earlier verification `c5aab30f-a3d4-4b5d-8196-8ed322791294` reached the model but was cancelled during the old snapshot's automatic test command. `59ac15d5-5137-4a0b-a168-ac162d220d2c` completed and exposed the Git metadata layout defect; its reported failure was retained. No failed history was rewritten.
- Independent review completed; all reported blockers were addressed and the final review found none. This is session review evidence, not a fabricated Orchestra review record.

The original startup failure was an absent shared `pipeline-stages.ts` source module referenced by an incomplete local edit. The intentional `.js` TypeScript import specifiers were retained. Real-job testing also found that mounting the worktree gitdir outside its common repository broke `commondir` resolution on container Git 2.39; the mount now preserves that relative layout and remains read-only.

Clean release validation additionally exposed and fixed tests depending on untracked model configuration and pre-existing browser assets. Fixtures now provide their own inputs; release tests run with bounded concurrency. The installation model configuration remains local and discoverable from an activated release through the stable installation path.

## Automatic preparation after self-change merges

Settings → system releases → **After an Orchestra merge, synchronize sources and prepare a release** enables the native post-merge automation. The first enable records existing merged changes as a baseline; it processes subsequent merges targeting the self repository's main branch. Disabling pauses new work; release status remains visible. Re-enabling includes merges since that initial baseline.

The durable run history shows synchronization, build, approval, blocked and superseded states, linked change/release IDs, errors and explicit retries. Work waits while jobs or another release build are active. If several merges arrive, older revisions are superseded; the latest managed-main snapshot is prepared. Restart reuses the release associated with the same run attempt. A failed build requires an explicit retry, not an unbounded repair loop.

This direction is **managed main → original installation and self-source mirror**. Both destinations must be clean on main and fast-forward ancestors. Hidden index changes, dirty tracked files, divergent histories and incoming paths overlapping untracked or ignored files block synchronization. Unrelated local configuration remains untouched. Both destinations are checked before either moves; a partial fast-forward caused by a concurrent change is safe to inspect and retry. The service must run from a prepared release so synchronization cannot mutate its live source checkout. The administrator who enabled automation must remain active.

A synchronized revision is built/tested and health-checked in its own pinned release worktree. **It is not activated automatically.** Use **Approve activation** after inspecting its evidence. Existing explicit rollback remains available. This automation does not push GitHub remotes; the manual export command above remains the workflow for committed changes made directly in the original installation.

Automation verification (2026-10-28): `node --import tsx --test tests/self-automation.test.ts` passed all 8 tests; `ORCHESTRA_DOCKER_TEST=1 npm test` passed all 156 tests with no skips; `npm run build` passed (existing bundle-size warning); `git diff --check` passed. Independent read-only review found no remaining blocking issues after the canonical-path guard fix. Tests cover safe real-Git synchronization, dirty/divergent/untracked/ignored preservation, administrator revocation, symlink protection, deduplication, restart reuse, superseded revisions and disabled-state monitoring.
